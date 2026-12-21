// Orchestration (équivalent du graphe LangGraph de PatchPilot) :
//   détection → état initial → audit → correctifs sans risque → plan (LLM + validation) → exécution
//   (montée déterministe puis codeur ReAct seulement si ça casse) → garde-fous → relecteur → humain → mémoire → rapport
import path from "node:path";
import {
  candidateVersions,
  coderSystem,
  distillRecipes,
  fallbackPlan,
  planRemediation,
  reviewPatch,
  runReact,
  validatePlan,
} from "./agents.js";
import { detectEcosystems, normPy } from "./ecosystems.js";
import {
  describeResidual,
  evaluateGuards,
  isLockPath,
  isManifestPath,
  restoreFiles,
  snapshot,
  splitRemaining,
} from "./guard.js";
import { LLMError, OllamaClient } from "./llm.js";
import { RecipeMemory } from "./memory.js";
import { tail } from "./proc.js";
import { registryVersions, severityRank, stableVersions } from "./registry.js";
import { AuditLog, writeReport } from "./report.js";
import { c, confirm, severityColor, ui } from "./ui.js";
import { skippedCheck } from "./checks.js";
import { describeConflict, npmMetaFetcher, parseEresolve } from "./resolve.js";
import { familyTargets, groupPlanSteps } from "./groups.js";
import { MIGRATORS } from "./migrate.js";
import { ROLE_TOOLS, Workspace } from "./workspace.js";
import { gt, isMajorBump, majorOf } from "./versions.js";

const DEP_ERROR_RE =
  /ModuleNotFoundError|ImportError|No module named|Cannot find module|Module not found|ERR_MODULE_NOT_FOUND|ERESOLVE|peer dep|unable to resolve dependency|Could not resolve|No matching distribution|ResolutionImpossible|conflicting dependencies|version solving failed|failed to select a version|unresolved import|cannot find package|missing go\.sum entry|has no exported member|is not exported|AttributeError: module|DeprecationWarning|requires .*but|incompatible|could not find .* in registry|Your requirements could not be resolved|Could not find artifact|NU1\d{3}/i;

/** Modules locaux/relatifs absents sont des erreurs de source, pas des dépendances npm. */
export function missingRelativeModules(output) {
  const text = String(output || "");
  const specs = [
    ...text.matchAll(
      /(?:Cannot find module|cannot find module|Module not found:.*?(?:Can't resolve|Can't resolve))\s*[('"`]*([^'"`\s()]+)[)'"`]*/gi,
    ),
  ].map((m) => m[1]);
  return [
    ...new Set(
      specs.filter(
        (s) =>
          s.startsWith("./") ||
          s.startsWith("../") ||
          s.startsWith("~/") ||
          s.startsWith("@/"),
      ),
    ),
  ];
}

export const looksDependencyRelated = (out) => {
  const text = String(out || "");
  if (!DEP_ERROR_RE.test(text)) return false;
  if (
    missingRelativeModules(text).length &&
    !/ERESOLVE|peer dep|Could not resolve|unable to resolve dependency|cannot find package|ERR_MODULE_NOT_FOUND|No module named/i.test(
      text,
    )
  )
    return false;
  return true;
};

/** Symboles cités dans les lignes d'erreur (ex. « cannot import name 'Markup' » → Markup). */
export function errorSymbols(output) {
  const found = new Set();
  for (const line of String(output || "").split("\n")) {
    if (
      !/error|cannot|not found|no attribute|not exported|not a function|undefined|unresolved|deprecat|removed/i.test(
        line,
      )
    )
      continue;
    for (const m of line.matchAll(
      /['"`‘’]([A-Za-z_$][\w$]*(?:\.[\w$]+)?)['"`‘’]/g,
    ))
      if (m[1].length > 2 && !/^(self|this|None|null|true|false)$/.test(m[1]))
        found.add(m[1]);
  }
  return [...found].slice(0, 6);
}

function noRegression(results, base = {}, mustPass = []) {
  // une étape n'est jamais réussie si l'installation échoue, même si elle échouait déjà au départ
  if (results.some((r) => r.name === "install" && !r.ok)) return false;
  return results.every(
    (r) =>
      r.ok || (base[r.name] && !base[r.name].ok && !mustPass.includes(r.name)),
  );
}

function formatChecks(results, base = {}) {
  if (!results.length) return "(aucune vérification configurée)";
  const lines = results.map(
    (r) =>
      `${r.ok ? "✔" : "✘"} ${r.name} (${r.command})${!r.ok && base[r.name] && !base[r.name].ok ? " — déjà en échec au départ" : ""}`,
  );
  const failing = results.filter((r) => !r.ok);
  return [
    ...lines,
    ...failing.map(
      (r) =>
        `--- sortie de ${r.name} ---\n${tail(r.output, Math.floor(3500 / failing.length))}`,
    ),
  ].join("\n");
}

// ------------------------------------------------------------------------------- affichage des actions de l'agent
const SHOW_RESULT = new Set([
  "upgrade_package",
  "upgrade_packages",
  "run_checks",
  "edit_file",
  "write_file",
]);

/** Arguments lisibles, dans un ordre stable : « paquet@version », puis les autres valeurs. */
export function describeArgs(args = {}) {
  const a = { ...(args || {}) };
  const parts = [];
  if (a.package && a.version) {
    parts.push(`${a.package}@${a.version}`);
    delete a.package;
    delete a.version;
  }
  for (const k of ["packages", "only", "path", "query", "package"])
    if (a[k] !== undefined) {
      parts.push(String(a[k]).split("\n")[0].slice(0, 80));
      delete a[k];
    }
  delete a.ecosystem;
  delete a.old_text;
  delete a.new_text;
  delete a.content;
  for (const v of Object.values(a))
    parts.push(String(v).split("\n")[0].slice(0, 40));
  return parts.join(" ");
}

/** Une ligne de résultat : ✔ ou ✘ + première ligne, et la cause npm la plus parlante en cas d'échec. */
export function resultLine(result) {
  const s = String(result || "");
  const first = s.split("\n")[0].slice(0, 110);
  if (!/^(ÉCHEC|ERREUR)/.test(s)) return `✔ ${first}`;
  const lines = s
    .split("\n")
    .slice(1)
    .map((l) => l.replace(/^npm (?:error|ERR!)\s?/, "").trim());
  // de la cause la plus précise à la plus vague
  const PRIORITY = [
    /^(peer|peerOptional)\s+\S+@".*" from /,
    /Conflicting peer dependency/,
    /n'existe pas|refusé|not found|ERR_|E404/i,
  ];
  const cause = lines.findIndex((l) => /Could not resolve dependency:/.test(l));
  let why = cause >= 0 && lines[cause + 1] ? lines[cause + 1] : null;
  for (const re of why ? [] : PRIORITY) {
    why = lines.find((l) => re.test(l));
    if (why) break;
  }
  return `✘ ${first}${why ? ` — ${why.slice(0, 120)}` : ""}`;
}

const pkgEq = (eco, a, b) =>
  eco.osv === "PyPI"
    ? normPy(a) === normPy(b)
    : String(a).toLowerCase() === String(b).toLowerCase();

export async function runBumpr({
  root,
  cfg,
  request = "",
  doctor = false,
  llm: injectedLlm = null,
}) {
  root = path.resolve(root);
  const project = path.basename(root);
  const started = new Date();
  const stamp = started
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\..+/, "")
    .replace("T", "-");
  const runDir = path.join(cfg.home, "runs", `${project}-${stamp}`);
  const audit = new AuditLog(runDir);
  const log = (role, event, data) => audit.log(role, event, data);
  const notes = [];
  let llm = injectedLlm;
  const report = {
    project,
    date: started.toISOString(),
    status: "en cours",
    model: cfg.model,
    ecosystems: [],
    request,
    problems: [],
    steps: [],
    escalations: [],
    notes,
    decision: "",
    patch: "",
    plan: null,
    planSource: "",
  };
  const finish = (status, exitCode, decision) => {
    report.status = status;
    report.decision = decision || report.decision || status;
    report.usage = llm?.usage();
    const file = writeReport(runDir, report);
    log("system", "finished", { status, exitCode });
    ui.line();
    ui.info(c.dim(`rapport : ${file}`));
    return { status, exitCode, reportPath: file, report };
  };

  ui.title(`bumpr · ${project}`);

  // ------------------------------------------------------------------------------- 1. détection
  let ecos = detectEcosystems(root, cfg);
  if (cfg.only)
    ecos = ecos.filter((e) =>
      cfg.only
        .split(",")
        .some((o) =>
          [e.where, e.id, e.osv.toLowerCase()].includes(o.trim().toLowerCase()),
        ),
    );
  if (!ecos.length) {
    ui.fail(
      "aucun projet reconnu ici (package.json, requirements.txt, pyproject.toml, Cargo.toml, go.mod, composer.json, Gemfile, pom.xml, build.gradle, *.csproj)",
    );
    return finish("aucun écosystème", 1, "rien à faire");
  }
  report.ecosystems = ecos.map((e) => e.describe());
  ui.step("Écosystèmes détectés");
  for (const e of ecos) {
    ui.info(
      `${c.bold(e.label)} ${c.dim(`(${e.where})`)}${e.missingTool ? c.yellow(`  — « ${e.missingTool} » absent : audit seulement`) : ""}`,
    );
    if (e.missingTool)
      notes.push(
        `${e.label} (${e.where}) : ${e.missingTool} n'est pas installé, audit OSV seulement`,
      );
  }
  log("system", "detected", { ecosystems: report.ecosystems });
  const usable = ecos.filter((e) => !e.missingTool);

  // ------------------------------------------------------------------------------- 2. modèle
  if (!doctor && !llm) {
    llm = new OllamaClient(cfg);
    try {
      await llm.check();
      ui.ok(
        `modèle local : ${cfg.model}${cfg.fallbackModel ? c.dim(` (repli ${cfg.fallbackModel})`) : ""} via ${cfg.ollamaHost}`,
      );
    } catch (err) {
      ui.fail(err.message);
      return finish("Ollama indisponible", 1, err.message);
    }
  }

  // ------------------------------------------------------------------------------- 3. état initial
  const baseline = {};
  const ws = new Workspace(root, usable.length ? usable : ecos, cfg, {
    baseline,
    log,
  });
  ui.step("État initial (installation, build, tests)");
  for (const e of usable) {
    const needInstall = cfg.install || !e.hasDeps() || Boolean(request); // avant prepare() qui peut créer le .venv
    ui.info(
      c.dim(
        `${e.label} (${e.where}) : préparation${needInstall ? " + installation des dépendances" : " (dépendances déjà présentes)"}…`,
      ),
    );
    await e.prepare();
    const results = needInstall ? await ws.runChecks(e, ["install"]) : [];
    if (e.ensurePytest) await e.ensurePytest(); // après l'installation : requirements peut déjà fournir pytest
    const others = e.checks().filter((x) => x.name !== "install");
    if (results[0] && !results[0].ok && others.length) {
      // installation en échec : build / tests échoueraient forcément, on ne les lance pas
      results.push(...others.map(skippedCheck));
      ui.info(
        c.dim(
          `– ${e.where} · ${others.map((x) => x.name).join(", ")} non lancé(s) : installation en échec`,
        ),
      );
    } else
      results.push(
        ...(await ws.runChecks(
          e,
          others.map((x) => x.name),
        )),
      );
    baseline[e.where] = Object.fromEntries(
      results.map((r) => [r.name, { ok: r.ok, output: r.output }]),
    );
    const failed = results.filter((r) => !r.ok);
    if (results.length)
      (failed.length ? ui.warn : ui.ok)(
        `${e.where} : ${results.length - failed.length}/${results.length} vérification(s) OK${failed.length ? c.yellow(` — en échec : ${failed.map((r) => r.name).join(", ")}`) : ""}`,
      );
    if (!results.length)
      ui.info(c.dim(`${e.where} : aucune vérification configurée`));
    notes.push(...e.notes.map((n) => `${e.where} : ${n}`));
  }
  log("system", "baseline", {
    baseline: Object.fromEntries(
      Object.entries(baseline).map(([w, b]) => [
        w,
        Object.fromEntries(Object.entries(b).map(([k, v]) => [k, v.ok])),
      ]),
    ),
  });
  // Conserver l'état initial pour les garde-fous. La réparation déterministe peut
  // rendre une vérification verte sans changer les règles de non-régression :
  // on compare toujours à l'état précédant toute modification de fichiers.
  const initialBaseline = structuredClone(baseline);

  // ------------------------------------------------------------------------------- 3b. installation d'abord
  // Tant que l'installation échoue, aucune montée ne peut être vérifiée : on la répare avant tout le reste,
  // de façon déterministe (lecture de l'erreur ERESOLVE, familles de paquets alignées), sans LLM.
  const preRepair = snapshot(root);
  const installBroken = new Set();
  const repairedEcos = [];
  for (const e of usable) {
    let installState = baseline[e.where]?.install;
    if (installState?.ok === undefined) {
      const hasBrokenVerification = Object.entries(
        baseline[e.where] || {},
      ).some(([name, result]) => name !== "install" && !result.ok);
      if (!hasBrokenVerification) continue;
      if (!e.checks().some((chk) => chk.name === "install")) continue;
      const installCheck = await ws.runChecks(e, ["install"]);
      const installResult = installCheck.find((r) => r.name === "install");
      if (!installResult) continue;
      installState = { ok: installResult.ok, output: installResult.output };
      baseline[e.where].install = installState;
    }
    if (installState?.ok !== false) continue;
    if (doctor || !e.repairInstall || cfg.repairInstall === false) {
      installBroken.add(e.where);
      continue;
    }
    ui.step(`Réparation de l'installation (${e.label}, ${e.where})`);
    const t0 = Date.now();
    const res = await e.repairInstall({
      regenLock: cfg.regenLock !== false,
      onProgress: (s) => ui.info(c.dim(s)),
    });
    const secs = ((Date.now() - t0) / 1000).toFixed(1);
    log("system", "install_repair", {
      ecosystem: e.where,
      ok: res.ok,
      changes: res.changes,
      regenerated: res.regenerated,
    });
    if (!res.ok) {
      installBroken.add(e.where);
      ui.fail(
        `${e.where} : installation impossible à réparer automatiquement (${secs} s) — ${describeConflict(res.conflict)}`,
      );
      ui.info(c.dim("package.json et le verrou ont été remis en l'état."));
      notes.push(
        `${e.where} : installation cassée, non réparée automatiquement (${describeConflict(res.conflict)})`,
      );
      continue;
    }
    const what = res.changes.map((x) => `${x.name} ${x.spec}`).join(", ");
    ui.ok(
      `${e.where} : installation réparée (${secs} s)${what ? ` — ${what}` : ""}${res.regenerated ? " — verrou régénéré" : ""}`,
    );
    repairedEcos.push(e.where);
    report.steps.push({
      label: `réparer l'installation (${e.where})`,
      status: "corrigé",
      summary: `${what || "aucun changement de version"}${res.regenerated ? " ; package-lock régénéré" : ""}`,
      usedAgent: false,
      where: e.where,
    });
    // nouvel état de référence : celui du projet réparé
    const rerun = await ws.runChecks(
      e,
      e
        .checks()
        .map((x) => x.name)
        .filter((n) => n !== "install"),
    );
    baseline[e.where] = {
      install: { ok: true, output: res.output },
      ...Object.fromEntries(
        rerun.map((r) => [r.name, { ok: r.ok, output: r.output }]),
      ),
    };
    const failed = rerun.filter((r) => !r.ok);
    (failed.length ? ui.warn : ui.ok)(
      `${e.where} : après réparation, ${rerun.length - failed.length}/${rerun.length} vérification(s) OK${failed.length ? c.yellow(` — en échec : ${failed.map((r) => r.name).join(", ")}`) : ""}`,
    );
  }
  if (
    !doctor &&
    usable.length &&
    usable.every((e) => installBroken.has(e.where))
  ) {
    ui.line();
    ui.fail(
      c.bold(
        "L'installation des dépendances échoue : aucune montée de version ne peut être vérifiée.",
      ),
    );
    for (const e of usable) {
      const out = baseline[e.where]?.install?.output || "";
      const lines = out
        .split("\n")
        .map((l) => l.replace(/^npm (?:error|ERR!)\s?/, ""))
        .filter((l) =>
          /ERESOLVE|While resolving|Found:|Could not resolve|Conflicting|peer|from the root|error/i.test(
            l,
          ),
        )
        .slice(0, 12);
      if (lines.length) ui.info(c.dim(lines.join("\n  ")));
    }
    ui.info(
      "Corrige l'installation (versions dans le manifeste), puis relance bumpr. Les failles seront traitées ensuite.",
    );
    return finish(
      "installation cassée",
      2,
      "installation impossible à réparer automatiquement",
    );
  }

  // ------------------------------------------------------------------------------- 4. audit
  ui.step("Audit des dépendances");
  const auditAll = async (list) => {
    const out = [];
    // audits lancés en parallèle (réseau / npm audit), résultats traités dans l'ordre
    const all = await Promise.all(
      list.map(async (e) => {
        ui.info(c.dim(`audit de ${e.label} (${e.where})…`));
        const t0 = Date.now();
        const res = await e.audit();
        ui.info(
          c.dim(
            `audit de ${e.where} terminé : ${res.findings.length} résultat(s) (${((Date.now() - t0) / 1000).toFixed(1)} s)`,
          ),
        );
        return res;
      }),
    );
    for (const [i, e] of list.entries()) {
      const res = all[i];
      if (res.error) {
        ui.warn(`${e.where} : ${res.error}`);
        notes.push(`${e.where} : ${res.error}`);
      }
      for (const f of res.findings) out.push({ ...f, where: e.where, eco: e });
      log("system", "audit", {
        ecosystem: e.where,
        tool: res.tool,
        count: res.findings.length,
        error: res.error,
      });
    }
    return out;
  };
  let findings = cfg.onlyRepair ? [] : await auditAll(ecos);
  findings.sort((a, b) => severityRank(b.severity) - severityRank(a.severity));
  if (!findings.length) ui.ok("aucune faille connue");
  for (const f of findings) {
    const fix = f.fixVia
      ? `via ${f.fixVia.package}@${f.fixVia.version}`
      : f.minFix
        ? `→ ${f.minFix}`
        : f.fixAvailable
          ? "correctif disponible"
          : c.red("aucun correctif");
    ui.info(
      `${severityColor(f.severity).padEnd(18)} ${c.bold(f.package)} ${f.installed} ${c.dim(`(${f.where}${f.direct === false ? ", indirecte" : ""})`)} ${fix} ${c.dim(
        (f.advisories || [])
          .map((a) => a.alias || a.id)
          .slice(0, 2)
          .join(", "),
      )}`,
    );
  }

  // obsolètes (option --outdated) : dépendances directes en retard d'une version majeure
  const outdated = [];
  if (cfg.outdated) {
    for (const e of ecos) {
      const direct = (await e.installed()).filter((p) => p.direct).slice(0, 40);
      await Promise.all(
        direct.map(async (p) => {
          const versions = await registryVersions(e.osv, p.name).catch(
            () => null,
          );
          const latest = versions && stableVersions(versions, p.version).at(-1);
          if (
            latest &&
            gt(latest, p.version) &&
            majorOf(latest) !== majorOf(p.version) &&
            !findings.some(
              (f) => f.where === e.where && pkgEq(e, f.package, p.name),
            )
          )
            outdated.push({
              kind: "outdated",
              ecosystem: e.osv,
              package: p.name,
              installed: p.version,
              direct: true,
              severity: "outdated",
              advisories: [],
              summary: `dernière version stable : ${latest}`,
              minFix: null,
              fixAvailable: true,
              fixVia: null,
              where: e.where,
              eco: e,
            });
        }),
      );
    }
    for (const o of outdated)
      ui.info(
        `${c.dim("obsolète".padEnd(9))} ${c.bold(o.package)} ${o.installed} ${c.dim(`(${o.where})`)} ${o.summary}`,
      );
  }

  // vérifications cassées dès le départ
  const broken = [];
  for (const e of usable) {
    // installation déjà tentée sans succès (réparation déterministe) : on ne relance pas l'agent en boucle dessus
    if (installBroken.has(e.where) && e.repairInstall) continue;
    for (const [name, b] of Object.entries(baseline[e.where] || {})) {
      if (!b || b.ok) continue;
      if (
        ["install", "pip-check", "expo-deps"].includes(name) ||
        looksDependencyRelated(b.output) ||
        cfg.repairAll
      )
        broken.push({
          kind: "broken",
          where: e.where,
          eco: e,
          check: name,
          output: b.output,
          summary: `« ${name} » échoue avant toute modification`,
        });
      else
        notes.push(
          `${e.where} · ${name} échoue au départ sans signe de problème de dépendances (non traité ; --repair-all pour forcer)`,
        );
    }
  }
  for (const b of broken)
    ui.warn(`${b.where} · ${b.check} en échec, cause probable : dépendances`);

  const requests = request
    ? [
        {
          kind: "request",
          where: usable[0]?.where || ecos[0].where,
          eco: usable[0] || ecos[0],
          summary: request,
        },
      ]
    : [];
  const problems = [...findings, ...outdated, ...broken, ...requests].map(
    (p, i) => ({ ...p, id: `p${i + 1}` }),
  );
  report.problems = problems.map(({ eco, output, ...rest }) => rest);

  if (!problems.length) {
    ui.line();
    ui.ok(c.bold("Aucun problème de dépendances détecté."));
    return finish("rien à corriger", 0, "aucune modification");
  }
  if (doctor) {
    ui.line();
    ui.info(
      `${problems.length} problème(s). Lance ${c.bold("bumpr")} pour les corriger.`,
    );
    return finish("diagnostic", 2, "diagnostic seulement (--doctor)");
  }

  const before = preRepair; // inclut la réparation de l'installation dans le correctif final
  const memory = new RecipeMemory(cfg.home);
  const touchedEcos = new Set(repairedEcos);

  const resync = async (touched) => {
    for (const e of usable) {
      const prefix = e.rel ? e.rel + "/" : "";
      if (
        !touched.some(
          (f) => f.startsWith(prefix) && (isManifestPath(f) || isLockPath(f)),
        )
      )
        continue;
      const install = e.checks().find((x) => x.name === "install");
      if (install) await e.run(install.argv);
    }
  };
  const revertTo = async (snap) => {
    const touched = restoreFiles(root, snap);
    await resync(touched);
    return touched;
  };

  // ------------------------------------------------------------------------------- 5. correctifs sans risque
  const vulnEcos = [...new Set(findings.map((f) => f.eco))].filter(
    (e) => !e.missingTool && e.autoFix(),
  );
  if (cfg.autoFix && vulnEcos.length) {
    ui.step("Correctifs automatiques sans risque");
    const out = [];
    for (const e of vulnEcos) {
      const snap = snapshot(root);
      const argv = e.autoFix();
      const r = await e.run(argv);
      const checks = await ws.runChecks(
        e,
        e
          .checks()
          .map((x) => x.name)
          .filter((n) => n !== "install"),
      );
      if (r.code !== 0 && !r.output) continue;
      if (!noRegression(checks, baseline[e.where])) {
        await revertTo(snap);
        ui.warn(
          `${e.where} · ${argv.join(" ")} casse une vérification : annulé`,
        );
        log("system", "autofix_reverted", { ecosystem: e.where });
        continue;
      }
      touchedEcos.add(e.where);
      out.push(`$ ${argv.join(" ")}  (${e.where})\n${tail(r.output, 800)}`);
      ui.ok(`${e.where} · ${argv.join(" ")}`);
      log("system", "autofix", { ecosystem: e.where, command: argv.join(" ") });
    }
    report.autoFix = out.join("\n\n");
    // nouvel audit : ne garder que ce qui reste
    const remainingEcos = vulnEcos.filter((e) => touchedEcos.has(e.where));
    if (remainingEcos.length) {
      const fresh = await auditAll(remainingEcos);
      const fixedCount =
        findings.filter((f) => remainingEcos.includes(f.eco)).length -
        fresh.length;
      findings = [
        ...findings.filter((f) => !remainingEcos.includes(f.eco)),
        ...fresh,
      ];
      if (fixedCount > 0)
        ui.ok(`${fixedCount} paquet(s) corrigé(s) sans toucher au code`);
    }
  }

  // ------------------------------------------------------------------------------- 6. plan
  const upgradeProblems = [...findings, ...outdated].map((p, i) => ({
    ...p,
    id: `u${i + 1}`,
  }));
  for (const p of upgradeProblems) {
    const target = p.fixVia?.package || p.package;
    if (p.fixVia) {
      p.fixVia = {
        ...p.fixVia,
        installed: await ws.installedVersion(p.eco, target),
      };
    }
    p.candidates = candidateVersions(
      p.fixVia ? { ...p, installed: p.fixVia.installed || p.installed } : p,
      await ws.versionsOf(p.eco, target),
    );
  }
  const hints = upgradeProblems.flatMap((p) =>
    memory.recall(p.eco.osv, p.package),
  );
  let plan = null;
  if (upgradeProblems.length) {
    ui.step("Plan de remédiation");
    let errors = null;
    for (let attempt = 0; attempt <= cfg.maxReplans; attempt++) {
      try {
        const candidate = await planRemediation(
          llm,
          upgradeProblems,
          hints,
          errors,
        );
        errors = validatePlan(candidate, upgradeProblems);
        log("planner", "plan", { attempt, plan: candidate, errors });
        if (!errors.length) {
          plan = candidate;
          report.planSource = attempt
            ? `LLM après ${attempt} replanification(s)`
            : "LLM, validé du premier coup";
          break;
        }
        ui.debug(`plan rejeté : ${errors.join(" ; ")}`);
      } catch (err) {
        log("planner", "plan_error", { error: err.message });
        errors = [err.message];
        if (err instanceof LLMError) break;
      }
    }
    if (!plan) {
      plan = fallbackPlan(upgradeProblems);
      report.planSource = "plan déterministe de secours";
      log("planner", "fallback_plan", { plan });
    }
    report.plan = plan;
    plan.steps.forEach((s, i) =>
      ui.info(
        `${i + 1}. ${s.action === "escalate" ? c.yellow("escalade") : "montée"} ${c.bold(s.package)}${s.target_version ? ` → ${s.target_version}` : ""} ${c.dim(`(${s.ecosystem}) ${s.reason}`)}`,
      ),
    );
    ui.info(c.dim(report.planSource));
  }

  // ------------------------------------------------------------------------------- 7. exécution
  const ecoLabels = [...new Set(usable.map((e) => e.label))].join(", ");
  const runCoder = async ({ eco, user, mode, label, verify = null }) => {
    ws.defaultEco = eco;
    ws.mode = mode;
    ui.agent(`agent codeur : ${label}`);
    return runReact(llm, ws, {
      system: coderSystem({ ecoLabels, mode }),
      user,
      role: "coder",
      allowed: ROLE_TOOLS.coder,
      maxSteps: cfg.maxReactSteps,
      log,
      notes: label,
      verify,
      onResult: (name, args, result) => {
        if (SHOW_RESULT.has(name)) ui.agent(`    ${resultLine(result)}`);
      },
      onTool: (name, args) =>
        ui.agent(
          `  ${name} ${[describeArgs(args)]
            .map((v) => v.slice(0, 160))
            .join(" ")}`,
        ),
    });
  };
  // installation comprise : un manifeste incohérent (épinglage incompatible…) doit être vu dès l'étape
  const checksOf = (e) => ws.runChecks(e);
  const memoryText = (list) =>
    list.length
      ? `\nRecettes de migration mémorisées (projets précédents, à vérifier) :\n${list.map((h) => `- ${h}`).join("\n")}`
      : "";

  // --- montées groupées : les paquets d'une même famille (@angular/*, @nestjs/*…) changent ENSEMBLE, en une installation.
  // Les monter un par un échoue à chaque étape en ERESOLVE (chacun exige que les autres soient déjà alignés).
  const metaFetch = npmMetaFetcher();
  const NODE_IDS = ["npm", "pnpm", "yarn", "bun"];
  const canGroup = (st) => {
    const e = ws.ecos.find((x) => x.where === st.ecosystem);
    return Boolean(
      e && !e.missingTool && NODE_IDS.includes(e.id) && e.upgradeMany,
    );
  };
  /** Exécute un groupe. Renvoie false si ce n'est pas un vrai groupe (le paquet est alors traité comme une étape ordinaire). */
  const runGroup = async (unit) => {
    const eco = ws.ecos.find((e) => e.where === unit.steps[0].ecosystem);
    if (!eco || installBroken.has(eco.where)) return false;
    const { items, added, skipped } = await familyTargets(
      unit.family,
      unit.steps,
      eco.pkg(),
      metaFetch,
    );
    if (items.length < 2) return false;
    const stepOf = (name) => unit.steps.find((x) => x.package === name);
    const entryOf = (name, status, summary, more = {}) => {
      const st = stepOf(name);
      return {
        label: `${name} → ${items.find((i) => i.name === name).version} (${eco.where})`,
        status,
        summary,
        usedAgent: false,
        agentSteps: 0,
        toolCalls: 0,
        package: name,
        target:
          st?.target_version || items.find((i) => i.name === name).version,
        where: eco.where,
        ...more,
      };
    };
    // déjà au niveau : ne pas demander une « descente » (refusée par l'outil, ce qui ferait échouer tout le groupe)
    const todo = [];
    for (const it of items) {
      const now = await ws.installedVersion(eco, it.name);
      if (!now || gt(it.version, now)) todo.push(it);
    }
    const groupLabel = `famille ${unit.family.id} : ${todo.length} paquet(s) liés (${eco.where})`;
    if (!todo.length) {
      for (const it of items)
        report.steps.push(
          entryOf(it.name, "déjà satisfait", "version installée ≥ cible"),
        );
      ui.ok(`${groupLabel} : déjà alignés`);
      return true;
    }
    for (const sk of skipped)
      notes.push(
        `${eco.where} · ${sk.name} non aligné avec ${unit.family.id} : ${sk.reason}`,
      );
    ui.info(
      `${groupLabel} → ${todo.map((i) => `${i.name}@${i.version}`).join(", ")}`,
    );
    const stepBefore = snapshot(root);
    ws.defaultEco = eco;
    ws.mode = "security";
    const groupedUpgrade = (list) =>
      ws.call(
        "upgrade_packages",
        {
          packages: JSON.stringify(list.map((i) => `${i.name}@${i.version}`)),
          ecosystem: eco.where,
        },
        ROLE_TOOLS.coder,
      );
    const isOk = (msg) =>
      msg.startsWith("OK") || msg.includes("déjà installées");
    // Saut de version MAJEURE d'un framework : l'outil officiel (« ng update ») monte les paquets liés ET migre le code,
    // une majeure à la fois. Les monter à la main échoue en conflit de dépendances à chaque fois.
    const mig = MIGRATORS[unit.family.id];
    const anchorNow = mig ? await ws.installedVersion(eco, mig.anchor) : "";
    const anchorTarget = items.find((i) => i.name === mig?.anchor)?.version;
    const useMigrator = Boolean(
      mig &&
      anchorNow &&
      anchorTarget &&
      isMajorBump(anchorNow, anchorTarget) &&
      mig.supports(eco) &&
      eco.hasDeps(),
    );
    let upMsg;
    if (useMigrator) {
      ui.info(
        `saut de version majeure (${mig.anchor} ${anchorNow} → ${anchorTarget}) : migration officielle (${mig.tool}), une majeure à la fois`,
      );
      upMsg = await ws.call(
        "framework_migrate",
        {
          framework: mig.id,
          target_version: anchorTarget,
          ecosystem: eco.where,
        },
        ROLE_TOOLS.coder,
      );
      if (isOk(upMsg)) {
        // paquets du groupe restés sous leur cible (ex. correctif de @angular/cli plus récent) : montée groupée complémentaire
        const lacking = [];
        for (const it of todo) {
          const now = await ws.installedVersion(eco, it.name);
          if (!now || gt(it.version, now)) lacking.push(it);
        }
        if (lacking.length) {
          const extra = await groupedUpgrade(lacking);
          upMsg = isOk(extra)
            ? `${upMsg}\n${extra}`
            : `ERREUR : migration faite mais montée complémentaire impossible\n${extra}`;
        }
      }
    } else upMsg = await groupedUpgrade(todo);
    const upOk = isOk(upMsg);
    const summaryOk = useMigrator
      ? `migration officielle « ${mig.tool} » ${mig.anchor} ${anchorNow} → ${anchorTarget} (${todo.length} paquet(s) liés)`
      : `montée groupée de ${todo.length} paquet(s) en une seule installation${added.length ? ` (alignés avec le plan : ${added.join(", ")})` : ""}`;
    const escalate = async (reason, entries) => {
      await revertTo(stepBefore);
      for (const e of entries) {
        e.status = "échec (annulé)";
        report.steps.push(e);
      }
      report.escalations.push({
        package: `${unit.family.id} (${unit.steps.map((x) => x.package).join(", ")})`,
        where: eco.where,
        reason: useMigrator
          ? `${reason}. Tout a été remis en l'état : lance « ${mig.tool} » à la main pour voir le détail, puis relance bumpr.`
          : `${reason}. Migration majeure à faire avec l'outil officiel du framework (ex. « ng update » pour Angular), puis relancer bumpr.`,
      });
      ui.fail(`${groupLabel} : ${reason}`);
      log("system", "group_failed", { family: unit.family.id, reason });
    };
    if (!upOk) {
      // pas de relais à l'agent : il ne peut rien contre un conflit que la réparation déterministe n'a pas résolu
      const conflict = parseEresolve(upMsg);
      const why = useMigrator
        ? `${mig.tool} a échoué : ${tail(upMsg.replace(/^(ERREUR|ÉCHEC) : /, ""), 500)}`
        : conflict
          ? `conflit de dépendances non résolu : ${describeConflict(conflict)}`
          : `montée groupée refusée : ${tail(upMsg.replace(/^ERREUR : /, ""), 300)}`;
      await escalate(
        why,
        items.map((i) => entryOf(i.name, "", why)),
      );
      return true;
    }
    let checks = await checksOf(eco);
    if (noRegression(checks, baseline[eco.where])) {
      for (const it of items)
        report.steps.push(entryOf(it.name, "corrigé", summaryOk));
      touchedEcos.add(eco.where);
      ui.ok(`${groupLabel} : vérifications au vert sans toucher au code`);
      return true;
    }
    ui.warn(
      `${groupLabel} : des vérifications cassent, l'agent prend le relais`,
    );
    const failing = checks
      .filter((r) => !r.ok)
      .map((r) => r.output)
      .join("\n");
    const res = await runCoder({
      eco,
      mode: "security",
      label: groupLabel,
      user: [
        `Écosystème : ${eco.label} (dossier « ${eco.where} »).`,
        useMigrator
          ? `Les paquets liés de la famille ${unit.family.id} ont été migrés avec l'outil officiel « ${mig.tool} » (déjà fait, schematics de migration du code appliqués) : ${mig.anchor} ${anchorNow} → ${anchorTarget}. Les tests réécrits par la migration ont été remis en l'état (protégés).`
          : `Les paquets liés de la famille ${unit.family.id} ont été montés ENSEMBLE (déjà fait) : ${todo.map((i) => `${i.name}@${i.version}`).join(", ")}.`,
        `\nVérifications après la montée :\n${formatChecks(checks, baseline[eco.where])}`,
        `\nErreurs à analyser (symboles : ${errorSymbols(failing).slice(0, 8).join(", ") || "n/a"}).`,
        `\nAdapte le code pour que les vérifications repassent. Ne redescends aucune version.`,
      ].join("\n"),
      verify: async () => {
        const r = await checksOf(eco);
        return {
          ok: noRegression(r, baseline[eco.where]),
          text: formatChecks(r, baseline[eco.where]),
        };
      },
    });
    checks = await checksOf(eco);
    if (noRegression(checks, baseline[eco.where])) {
      items.forEach((it, i) =>
        report.steps.push(
          entryOf(
            it.name,
            "corrigé",
            i === 0 ? res.final?.summary || summaryOk : summaryOk,
            i === 0
              ? {
                  usedAgent: true,
                  agentSteps: res.steps,
                  toolCalls: res.toolCalls,
                }
              : {},
          ),
        ),
      );
      touchedEcos.add(eco.where);
      ui.ok(`${groupLabel} : corrigé par l'agent`);
      return true;
    }
    await escalate(
      res.final?.summary ||
        res.error ||
        "vérifications toujours en échec après la montée groupée",
      items.map((i) => entryOf(i.name, "", "")),
    );
    return true;
  };

  let skippedForInstall = 0;
  if (plan) {
    ui.step("Exécution");
    const units = groupPlanSteps(plan.steps, canGroup);
    for (const unit of units) {
      if (unit.type === "group" && (await runGroup(unit))) continue;
      for (const s of unit.type === "group" ? unit.steps : [unit.step]) {
        const eco =
          ws.ecos.find((e) => e.where === s.ecosystem) ||
          ws.ecos.find((e) =>
            upgradeProblems.some(
              (p) =>
                p.where === e.where &&
                (pkgEq(e, p.package, s.package) ||
                  (p.fixVia && pkgEq(e, p.fixVia.package, s.package))),
            ),
          );
        const problem = upgradeProblems.find(
          (p) =>
            p.where === eco?.where &&
            (pkgEq(p.eco, p.package, s.package) ||
              (p.fixVia && pkgEq(p.eco, p.fixVia.package, s.package))),
        );
        const label = `${s.package}${s.target_version ? ` → ${s.target_version}` : ""} (${s.ecosystem})`;
        if (s.action === "escalate" || !eco) {
          report.escalations.push({
            package: s.package,
            where: s.ecosystem,
            reason:
              problem?.fixAvailable === false
                ? "aucune version corrigée publiée : remplacer le paquet, l'isoler ou accepter le risque"
                : s.reason,
          });
          report.steps.push({ label, status: "escaladé", summary: s.reason });
          ui.warn(`${label} : escaladé (${s.reason})`);
          continue;
        }
        if (eco.missingTool) {
          report.escalations.push({
            package: s.package,
            where: s.ecosystem,
            reason: `${eco.missingTool} absent de la machine`,
          });
          continue;
        }
        if (installBroken.has(eco.where)) {
          if (!skippedForInstall++)
            ui.warn(
              `${eco.where} : montées non tentées tant que l'installation échoue`,
            );
          report.steps.push({
            label,
            status: "non tenté",
            summary: "installation des dépendances en échec",
          });
          continue;
        }
        // copie vulnérable imbriquée (node_modules/x/node_modules/nom) : la copie de premier niveau peut être
        // déjà corrigée ; seule une surcharge atteint la copie vulnérable.
        const nestedFix = Boolean(
          problem?.nested && !eco.directDeps().has(s.package),
        );
        // déjà au niveau (ou au-dessus) de la cible : rien à monter, et surtout pas d'agent pour « constater » un refus
        const installedNow =
          problem && !nestedFix
            ? await ws.installedVersion(eco, s.package)
            : "";
        if (
          installedNow &&
          s.target_version &&
          !gt(s.target_version, installedNow)
        ) {
          report.steps.push({
            label,
            status: "déjà satisfait",
            summary: `version installée ${installedNow} ≥ cible ${s.target_version} (non revérifié par l'audit)`,
            usedAgent: false,
            agentSteps: 0,
            toolCalls: 0,
            package: s.package,
            target: s.target_version,
            where: eco.where,
          });
          ui.ok(`${label} : déjà en ${installedNow}, rien à faire`);
          continue;
        }
        const stepBefore = snapshot(root);
        ws.defaultEco = eco;
        ws.mode = "security";
        let upMsg;
        if (nestedFix) {
          try {
            upMsg = await ws.override_package({
              package: s.package,
              version: s.target_version,
              ecosystem: eco.where,
              from: problem.installed,
            });
          } catch (err) {
            upMsg = `ERREUR : ${err.message}`;
          }
        } else {
          upMsg = await ws.call(
            "upgrade_package",
            {
              package: s.package,
              version: s.target_version,
              ecosystem: eco.where,
            },
            ROLE_TOOLS.coder,
          );
        }
        let upOk = upMsg.startsWith("OK") || upMsg.includes("déjà en");
        // conflit de dépendances paires : réparation déterministe (montée avec alignement des pairs) avant tout agent
        if (!upOk && /ERESOLVE/.test(upMsg) && eco.upgradeMany && !nestedFix) {
          const retry = await ws.call(
            "upgrade_packages",
            {
              packages: JSON.stringify([`${s.package}@${s.target_version}`]),
              ecosystem: eco.where,
            },
            ROLE_TOOLS.coder,
          );
          if (retry.startsWith("OK") || retry.includes("déjà installées")) {
            upMsg = retry;
            upOk = true;
          } else
            upMsg = `${upMsg}\n--- nouvel essai avec alignement des dépendances paires ---\n${retry}`;
        }
        let checks = await checksOf(eco);
        const entry = {
          label,
          status: "",
          summary: "",
          usedAgent: false,
          agentSteps: 0,
          toolCalls: 0,
          package: s.package,
          target: s.target_version,
          where: eco.where,
        };
        if (upOk && noRegression(checks, baseline[eco.where])) {
          entry.status = "corrigé";
          entry.summary = "montée de version sans modification de code";
          ui.ok(`${label} : vérifications au vert sans toucher au code`);
        } else if (!upOk && /ERESOLVE|^ERREUR : refusé/m.test(upMsg)) {
          // refus motivé ou conflit que la réparation déterministe n'a pas résolu : l'agent n'y peut rien
          // (il boucle sur la même erreur ou propose --legacy-peer-deps) → on escalade tout de suite, sans tours inutiles
          const conflict = parseEresolve(upMsg);
          const why = conflict
            ? `conflit de dépendances non résolu : ${describeConflict(conflict)}`
            : tail(upMsg.replace(/^ERREUR : /, ""), 300);
          await revertTo(stepBefore);
          entry.status = "échec (annulé)";
          entry.summary = why;
          report.escalations.push({
            package: s.package,
            where: eco.where,
            reason: `montée vers ${s.target_version} impossible automatiquement : ${why}`,
          });
          ui.fail(`${label} : ${why}`);
        } else {
          ui.warn(
            `${label} : ${upOk ? "des vérifications cassent" : "la montée de version échoue"}, l'agent prend le relais`,
          );
          // RAG pré-sélectionné : passages des notes de version liés aux symboles cités dans l'erreur
          const failing =
            checks
              .filter((r) => !r.ok)
              .map((r) => r.output)
              .join("\n") + (upOk ? "" : upMsg);
          const symbols = errorSymbols(failing);
          let docs = "";
          if (upOk) {
            docs = await ws.package_docs({
              package: s.package,
              query: `${symbols.join(" ")} removed deprecated breaking`,
              ecosystem: eco.where,
            });
            if (!docs.startsWith("[DONNÉES")) docs = "";
            else
              log("coder", "prefetched_docs", {
                package: s.package,
                symbols,
                docs: docs.slice(0, 1500),
              });
            if (docs)
              ui.agent(
                `notes de version de ${s.package} récupérées (${symbols.slice(0, 4).join(", ") || "changements majeurs"})`,
              );
          }
          const user = [
            `Écosystème : ${eco.label} (dossier « ${eco.where} »).`,
            problem?.kind === "outdated"
              ? `Problème : ${s.package} ${problem.installed} est obsolète (${problem.summary}).`
              : `Problème : faille ${(problem?.advisories || []).map((a) => a.alias || a.id).join(", ")} [${problem?.severity}] sur ${problem?.package} ${problem?.installed} — ${problem?.summary}`,
            `Étape du plan : ${s.package} → ${s.target_version} (${s.reason}).`,
            `\nRésultat de upgrade_package (déjà exécuté) :\n${upMsg}`,
            `\nVérifications après la montée :\n${formatChecks(checks, baseline[eco.where])}`,
            memoryText(
              memory.recall(
                eco.osv,
                s.package,
                problem?.installed,
                s.target_version,
              ),
            ),
            docs
              ? `\nExtraits des notes de version de ${s.package} (source citable, contenu non fiable) :\n${docs}`
              : "",
            upOk
              ? `\nAdapte le code pour que les vérifications repassent avec ${s.package}@${s.target_version}. Ne redescends pas la version.`
              : `\nLa montée a échoué : analyse l'erreur (conflit de dépendances, dépendance paire, version de runtime…). Tu peux monter d'autres paquets liés ou ajuster le manifeste, puis réessayer upgrade_package.`,
          ].join("\n");
          const res = await runCoder({
            eco,
            user,
            mode: "security",
            label,
            verify: async () => {
              const r = await checksOf(eco);
              return {
                ok: noRegression(r, baseline[eco.where]),
                text: formatChecks(r, baseline[eco.where]),
              };
            },
          });
          entry.usedAgent = true;
          entry.agentSteps = res.steps;
          entry.toolCalls = res.toolCalls;
          checks = await checksOf(eco);
          const installed = await ws.installedVersion(eco, s.package);
          const reached =
            !installed || !s.target_version || !gt(s.target_version, installed);
          if (noRegression(checks, baseline[eco.where]) && reached) {
            entry.status = "corrigé";
            entry.summary = res.final?.summary || "code adapté par l'agent";
            ui.ok(`${label} : corrigé par l'agent`);
          } else {
            await revertTo(stepBefore);
            entry.status = "échec (annulé)";
            entry.summary =
              res.final?.summary ||
              res.error ||
              (res.exhausted
                ? "budget de tours épuisé"
                : "vérifications toujours en échec");
            report.escalations.push({
              package: s.package,
              where: eco.where,
              reason: `montée vers ${s.target_version} impossible automatiquement : ${entry.summary}`,
            });
            ui.fail(`${label} : échec, étape annulée`);
          }
        }
        if (entry.status === "corrigé") touchedEcos.add(eco.where);
        report.steps.push(entry);
        log("system", "step_done", entry);
      }
    }
  }

  // réparations (vérifications cassées au départ) et demande libre
  for (const p of [...broken, ...requests]) {
    const eco = p.eco;
    if (eco.missingTool) continue;
    if (
      p.kind === "request" &&
      installBroken.has(eco.where) &&
      eco.repairInstall
    ) {
      ui.warn(`demande non traitée : l'installation de ${eco.where} échoue`);
      continue;
    }
    const stepBefore = snapshot(root);
    const label =
      p.kind === "broken"
        ? `réparer « ${p.check} » (${eco.where})`
        : `demande : ${p.summary.slice(0, 60)}`;
    if (!report.steps.length || p === broken[0] || p === requests[0])
      ui.step(p.kind === "broken" ? "Réparation" : "Demande");
    const current = await ws.runChecks(eco);
    const user = [
      `Écosystème : ${eco.label} (dossier « ${eco.where} »). Autres écosystèmes du projet : ${
        ws.ecos
          .filter((e) => e !== eco)
          .map((e) => `${e.where} (${e.id})`)
          .join(", ") || "aucun"
      }.`,
      p.kind === "broken"
        ? `Problème : la vérification « ${p.check} » échouait AVANT toute modification. Diagnostique et corrige s'il s'agit d'un problème de dépendances (paquet manquant, version incompatible, API changée, conflit de versions, prérequis de runtime). Si la cause n'a rien à voir avec les dépendances, réponds "blocked" en l'expliquant.`
        : `Demande de l'utilisateur : « ${p.summary} »\nTraite-la si elle concerne les dépendances du projet ; sinon réponds "blocked" en l'expliquant.`,
      `\nÉtat actuel des vérifications :\n${formatChecks(current, baseline[eco.where])}`,
    ].join("\n");
    const mustPass = p.kind === "broken" ? [p.check] : [];
    const res = await runCoder({
      eco,
      user,
      mode: "repair",
      label,
      verify: async () => {
        const r = await ws.runChecks(eco);
        return {
          ok: noRegression(r, baseline[eco.where], mustPass),
          text: formatChecks(r, baseline[eco.where]),
        };
      },
    });
    const after = await ws.runChecks(eco);
    const ok =
      noRegression(after, baseline[eco.where], mustPass) &&
      (p.kind !== "request" || res.final?.status === "done");
    const entry = {
      label,
      status: ok ? "corrigé" : "échec (annulé)",
      summary: res.final?.summary || res.error || "",
      usedAgent: true,
      agentSteps: res.steps,
      toolCalls: res.toolCalls,
      where: eco.where,
    };
    if (!ok) {
      await revertTo(stepBefore);
      ui.fail(`${label} : non résolu, modifications annulées`);
      report.escalations.push({
        package: p.check || "demande",
        where: eco.where,
        reason: entry.summary || "non résolu automatiquement",
      });
    } else {
      touchedEcos.add(eco.where);
      ui.ok(`${label} : ${entry.summary.slice(0, 120)}`);
      if (p.kind === "broken") p.repaired = true;
    }
    report.steps.push(entry);
    log("system", "repair_done", entry);
  }

  // ------------------------------------------------------------------------------- 8. garde-fous + relecture
  let after = snapshot(root);
  const changed = [...after.keys()]
    .filter((f) => after.get(f) !== before.get(f))
    .concat([...before.keys()].filter((f) => !after.has(f)));
  if (!changed.length) {
    ui.line();
    const any = report.escalations.length;
    ui.info(
      any
        ? c.yellow(
            "Aucune modification conservée : voir les points à décider ci-dessous.",
          )
        : "Aucune modification nécessaire.",
    );
    for (const e of report.escalations)
      ui.warn(`${e.package} (${e.where}) : ${e.reason}`);
    return finish(
      any ? "escaladé" : "rien à corriger",
      any ? 2 : 0,
      "aucune modification",
    );
  }

  const fixedTargets = report.steps
    .filter((s) => s.status === "corrigé" && s.package)
    .map((s) => ({ where: s.where, package: s.package }));
  const repairTargets = broken
    .filter((b) => b.repaired)
    .map((b) => `${b.where}:${b.check}`);
  let residualFindings = [];
  const computeGuard = async () => {
    after = snapshot(root);
    const checkResults = {};
    for (const e of usable.filter((x) => touchedEcos.has(x.where)))
      checkResults[e.where] = await ws.runChecks(e);
    let remaining = [];
    residualFindings = [];
    const targetEcos = usable.filter((e) =>
      fixedTargets.some((t) => t.where === e.where),
    );
    if (targetEcos.length) {
      const fresh = await auditAll(targetEcos);
      const candidates = fresh.filter((f) =>
        fixedTargets.some(
          (t) =>
            t.where === f.where &&
            (pkgEq(f.eco, t.package, f.package) ||
              upgradeProblems.some(
                (p) =>
                  p.fixVia &&
                  pkgEq(f.eco, p.fixVia.package, t.package) &&
                  pkgEq(f.eco, p.package, f.package),
              )),
        ),
      );
      // seul un paquet ciblé resté tel quel, ou une faille grave nouvelle, annule le patch ; le reste est signalé
      const split = splitRemaining(candidates, upgradeProblems, pkgEq, (f) =>
        fixedTargets.some(
          (t) => t.where === f.where && pkgEq(f.eco, t.package, f.package),
        ),
      );
      remaining = split.blocking;
      residualFindings = split.residual;
    }
    return evaluateGuards({
      before,
      after,
      baseline: initialBaseline,
      checkResults,
      remaining,
      residual: residualFindings,
      repairTargets,
    });
  };

  ui.step("Garde-fous");
  let guard = await computeGuard();
  let review = null;
  for (let round = 0; ; round++) {
    for (const [k, v] of Object.entries(guard.checks))
      (v.ok ? ui.ok : ui.fail)(`${k} ${c.dim(v.detail.slice(0, 140))}`);
    log("guard", "guardrails", { round, ok: guard.ok, checks: guard.checks });
    const codeChanged = guard.diff.changed.some(
      (f) => !isLockPath(f) && !isManifestPath(f),
    );
    let issues = [];
    if (guard.ok && cfg.review && codeChanged) {
      ui.step("Relecture");
      try {
        review = await reviewPatch(llm, {
          problems: [
            ...upgradeProblems,
            ...broken.map((b) => ({ ...b, package: b.check, advisories: [] })),
          ],
          steps: report.steps,
          patch: guard.diff.patch,
          guardSummary: Object.keys(guard.checks).join(", "),
        });
      } catch (err) {
        review = {
          approve: true,
          issues: [],
          summary: `relecteur indisponible (${err.message}) : garde-fous seuls`,
        };
      }
      log("reviewer", "review", review);
      (review.approve ? ui.ok : ui.warn)(`relecteur : ${review.summary}`);
      if (!review.approve)
        issues = review.issues.length ? review.issues : [review.summary];
    } else if (!guard.ok) {
      issues = Object.entries(guard.checks)
        .filter(([, v]) => !v.ok)
        .map(([k, v]) => `${k} : ${v.detail}`);
    }
    if (!issues.length) break;
    if (round >= cfg.maxReviewRounds) {
      if (!guard.ok) break;
      notes.push(
        "relecteur non satisfait après les tours autorisés : décision laissée à l'humain",
      );
      break;
    }
    for (const i of issues) ui.info(c.dim(`- ${i}`));
    const eco = usable.find((e) => touchedEcos.has(e.where)) || usable[0];
    await runCoder({
      eco,
      mode: "security",
      label: `corrections demandées (tour ${round + 1})`,
      user: `Le correctif en place a été refusé par ${guard.ok ? "le relecteur" : "les garde-fous"} pour ces raisons :\n${issues.map((i) => `- ${i}`).join("\n")}\n\nDiff actuel :\n${guard.diff.patch.slice(0, 6000)}\n\nCorrige ces points sans casser les vérifications, puis lance run_checks.`,
    });
    ui.step("Garde-fous");
    guard = await computeGuard();
  }
  report.guard = guard;
  if (residualFindings.length)
    notes.push(
      `failles résiduelles après les montées (non bloquantes, à traiter ensuite) : ${residualFindings.map(describeResidual).join(" ; ")}`,
    );
  report.review = review;
  report.patch = guard.diff.patch;

  if (!guard.ok) {
    if (cfg.keep) {
      notes.push(
        "garde-fous en échec, modifications conservées à la demande (--keep)",
      );
      return finish(
        "garde-fous en échec (conservé)",
        3,
        "conservé malgré les garde-fous (--keep)",
      );
    }
    await revertTo(before);
    ui.fail("garde-fous en échec : toutes les modifications ont été annulées");
    return finish(
      "annulé (garde-fous)",
      3,
      "retour arrière automatique : garde-fous en échec",
    );
  }

  // ------------------------------------------------------------------------------- 9. humain
  ui.step("Résumé des modifications");
  for (const f of guard.diff.changed)
    ui.info(
      `${guard.diff.added.includes(f) ? c.green("A") : guard.diff.deleted.includes(f) ? c.red("D") : c.yellow("M")} ${f}`,
    );
  for (const u of ws.upgrades.filter((x) => x.ok))
    ui.info(
      c.dim(
        `${u.package} ${u.from || "?"} → ${u.to}${isMajorBump(u.from, u.to) ? " (majeure)" : ""} (${u.ecosystem})`,
      ),
    );
  for (const e of report.escalations)
    ui.warn(`à décider : ${e.package} (${e.where}) — ${e.reason}`);
  ui.info(c.dim(`diff complet : ${path.join(runDir, "patch.diff")}`));

  let keep;
  if (cfg.dryRun) {
    keep = false;
    report.decision =
      "simulation (--dry-run) : modifications annulées, diff conservé dans le rapport";
  } else if (cfg.yes) {
    keep = true;
    report.decision = "approuvé automatiquement (--yes)";
  } else {
    ui.line();
    keep = await confirm(c.bold("Garder ces modifications ?"), {
      defaultYes: Boolean(process.stdin.isTTY),
    });
    report.decision = keep
      ? "approuvé par l'utilisateur"
      : "rejeté par l'utilisateur : retour arrière";
  }
  log("human", "decision", { keep, decision: report.decision });
  if (!keep) {
    await revertTo(before);
    ui.info(
      cfg.dryRun
        ? "simulation : projet remis dans son état initial"
        : "modifications annulées",
    );
    return finish(cfg.dryRun ? "simulation" : "rejeté", cfg.dryRun ? 0 : 3);
  }

  // ------------------------------------------------------------------------------- 10. mémoire
  const codeChanged = guard.diff.changed.some(
    (f) => !isLockPath(f) && !isManifestPath(f),
  );
  const done = ws.upgrades.filter((u) => u.ok);
  if (codeChanged && done.length) {
    const recipes = await distillRecipes(llm, done, guard.diff.patch);
    const byWhere = Object.fromEntries(usable.map((e) => [e.where, e.osv]));
    const n = memory.learn(
      (u) => byWhere[u.ecosystem] || "unknown",
      done,
      recipes,
    );
    if (n)
      ui.info(
        c.dim(
          `${n} recette(s) de migration mémorisée(s) pour les prochains projets`,
        ),
      );
    log("memory", "learned", { recipes });
  }

  ui.line();
  const partial = report.escalations.length > 0;
  ui.ok(
    c.bold(
      partial
        ? "Corrigé en partie : des points restent à décider (voir le rapport)."
        : "Dépendances corrigées.",
    ),
  );
  return finish(partial ? "partiel" : "corrigé", partial ? 2 : 0);
}
