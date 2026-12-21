// Garde-fous déterministes : instantanés, diff, contrôles de sécurité et retour arrière.
// Ils s'appliquent AVANT le relecteur et l'humain, et ne dépendent pas de ce que l'agent affirme.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { IGNORED_DIRS } from "./ecosystems.js";
import { severityRank } from "./registry.js";
import { gt } from "./versions.js";
import {
  isBinaryPath,
  isCiPath,
  isSecretPath,
  isTestPath,
} from "./workspace.js";

const LOCK_RE =
  /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lock|poetry\.lock|uv\.lock|Cargo\.lock|go\.sum|composer\.lock|Gemfile\.lock|Pipfile\.lock|packages\.lock\.json|gradle\.lockfile)$/;
export const isLockPath = (rel) => LOCK_RE.test(rel);
const MANIFEST_RE =
  /(^|\/)(package\.json|requirements[^/]*\.(txt|in)|pyproject\.toml|setup\.(py|cfg)|Pipfile|Cargo\.toml|go\.mod|composer\.json|Gemfile|pom\.xml|build\.gradle(\.kts)?|libs\.versions\.toml|[^/]+\.(cs|fs|vb)proj|Directory\.Packages\.props)$/;
export const isManifestPath = (rel) => MANIFEST_RE.test(rel);

/** Motifs dangereux dans les lignes AJOUTÉES (code), tous langages confondus. */
export const DANGEROUS_CODE = {
  "exécution de commande":
    /\b(child_process|execSync|spawnSync|os\.system|subprocess|Runtime\.getRuntime|Process\.Start|shell_exec|passthru|popen)\b/,
  "évaluation dynamique":
    /\b(eval|exec)\s*\(|new\s+Function\s*\(|__import__\s*\(/,
  "appel réseau":
    /\b(socket|urllib|requests\.(get|post)|http\.(get|request)|axios\.(get|post)|net\.Dial|curl|wget)\b|\bfetch\s*\(/,
  "URL codée en dur": /https?:\/\/(?!localhost|127\.0\.0\.1)/,
  "suppression récursive":
    /\b(rmtree|rm\s+-rf|rimraf|fs\.rm(Sync)?\s*\(.*recursive)/,
  "base64 + exécution": /(atob|b64decode|Buffer\.from\([^)]*base64)/,
};
/** Motifs dangereux dans les manifestes : scripts d'installation, sources de paquets non officielles. */
export const DANGEROUS_MANIFEST = {
  "script d'installation ajouté": /"(pre|post)?install"\s*:|"prepare"\s*:/,
  "dépendance hors registre":
    /"(git\+|github:|gitlab:|bitbucket:|file:|https?:\/\/)[^"]*"|\bgit\s*=\s*["']|@\s*git\+/,
  "index de paquets modifié":
    /--(extra-)?index-url|--trusted-host|\bregistry\s*=|source\s+["']https?:/,
};

export function snapshot(root, { maxFiles = 30000, maxSize = 2_000_000 } = {}) {
  const files = new Map();
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (files.size >= maxFiles) return;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!IGNORED_DIRS.has(e.name) && e.name !== ".git") walk(full);
        continue;
      }
      if (!e.isFile()) continue;
      const rel = path.relative(root, full).split(path.sep).join("/");
      if (isBinaryPath(rel)) continue;
      try {
        if (fs.statSync(full).size > maxSize) continue;
        const buf = fs.readFileSync(full);
        if (buf.includes(0)) continue;
        files.set(rel, buf.toString("utf8"));
      } catch {
        /* illisible */
      }
    }
  };
  walk(root);
  return files;
}

export function digest(files, filter) {
  const h = crypto.createHash("sha256");
  for (const rel of [...files.keys()].filter(filter).sort())
    h.update(rel + "\0" + files.get(rel) + "\0");
  return h.digest("hex").slice(0, 16);
}

/** Diff unifié minimal (LCS) ; contexte de 2 lignes. */
export function unifiedDiff(a, b, rel) {
  const x = a ? a.split("\n") : [];
  const y = b ? b.split("\n") : [];
  if (x.length * y.length > 4_000_000)
    return `--- a/${rel}\n+++ b/${rel}\n@@ fichier trop gros pour un diff détaillé (${x.length} -> ${y.length} lignes) @@\n`;
  const n = x.length;
  const m = y.length;
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      dp[i][j] =
        x[i] === y[j]
          ? dp[i + 1][j + 1] + 1
          : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const ops = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && x[i] === y[j]) ops.push([" ", x[i++], j++]);
    else if (j < m && (i >= n || dp[i][j + 1] >= dp[i + 1][j]))
      ops.push(["+", y[j++]]);
    else ops.push(["-", x[i++]]);
  }
  const out = [`--- a/${rel}`, `+++ b/${rel}`];
  const ctx = 2;
  let k = 0;
  while (k < ops.length) {
    if (ops[k][0] === " ") {
      k++;
      continue;
    }
    const start = Math.max(0, k - ctx);
    let end = k;
    while (end < ops.length) {
      if (ops[end][0] !== " ") {
        end++;
        continue;
      }
      let run = 0;
      while (end + run < ops.length && ops[end + run][0] === " ") run++;
      if (end + run >= ops.length || run > ctx * 2) {
        end = Math.min(ops.length, end + ctx);
        break;
      }
      end += run;
    }
    out.push("@@");
    for (const op of ops.slice(start, end)) out.push(op[0] + op[1]);
    k = end;
  }
  return out.join("\n") + "\n";
}

export function diffSnapshots(before, after) {
  const modified = [...before.keys()]
    .filter((f) => after.has(f) && after.get(f) !== before.get(f))
    .sort();
  const added = [...after.keys()].filter((f) => !before.has(f)).sort();
  const deleted = [...before.keys()].filter((f) => !after.has(f)).sort();
  const parts = [];
  const stats = {};
  for (const rel of [...modified, ...added, ...deleted]) {
    const a = before.get(rel) || "";
    const b = after.get(rel) || "";
    if (isLockPath(rel)) {
      const al = new Set(a.split("\n"));
      const bl = new Set(b.split("\n"));
      stats[rel] = {
        added: [...bl].filter((l) => !al.has(l)).length,
        removed: [...al].filter((l) => !bl.has(l)).length,
      };
      parts.push(
        `--- a/${rel}\n+++ b/${rel}\n@@ fichier de verrouillage régénéré par le gestionnaire de paquets (+${stats[rel].added} / -${stats[rel].removed} lignes, détail omis) @@\n`,
      );
      continue;
    }
    parts.push(unifiedDiff(a, b, rel));
  }
  return {
    modified,
    added,
    deleted,
    changed: [...modified, ...added, ...deleted],
    patch: parts.join(""),
    lockStats: stats,
  };
}

export function addedLines(patch) {
  const out = [];
  let file = "";
  for (const line of patch.split("\n")) {
    if (line.startsWith("+++ b/")) file = line.slice(6);
    else if (line.startsWith("+") && !line.startsWith("+++"))
      out.push({ file, line: line.slice(1) });
  }
  return out;
}

/** Motifs qui avertissent sans bloquer : une URL en dur, seule, n'est pas un danger (images, liens, CDN…). */
export const SOFT_CODE = new Set(["URL codée en dur"]);

const URL_RE = /https?:\/\/[^\s'"`)<>\]]+/g;
const HARD_URL_RE = /^https?:\/\/(?!localhost|127\.0\.0\.1)/;
const normLine = (s) => s.replace(/\s+/g, " ").trim();
const externalUrls = (text) =>
  (String(text).match(URL_RE) || []).filter((u) => HARD_URL_RE.test(u));

/**
 * Analyse les lignes ajoutées. Une ligne qui ne fait que déplacer ou ré-indenter du code déjà présent dans le
 * fichier d'origine (cas typique d'une migration comme « ng update ») n'est pas une nouveauté : elle est ignorée.
 * Renvoie { blocking, warnings } : seuls les motifs « durs » bloquent ; une URL réellement nouvelle avertit.
 */
export function scanAdded(patch, before = new Map()) {
  const blocking = [];
  const warnings = [];
  const known = new Map(); // fichier -> { lines:Set, urls:Set } de l'état d'origine
  const origin = (file) => {
    if (!known.has(file)) {
      const text = before.get(file) || "";
      known.set(file, {
        lines: new Set(text.split("\n").map(normLine)),
        urls: new Set(externalUrls(text)),
      });
    }
    return known.get(file);
  };
  for (const { file, line } of addedLines(patch)) {
    if (
      isLockPath(file) ||
      (/\.(md|rst|txt|lock)$/i.test(file) && !/requirements/i.test(file))
    )
      continue;
    const manifest = isManifestPath(file);
    const table = manifest ? DANGEROUS_MANIFEST : DANGEROUS_CODE;
    for (const [label, re] of Object.entries(table)) {
      if (!re.test(line)) continue;
      const prior = origin(file);
      if (!manifest && label === "URL codée en dur") {
        const fresh = externalUrls(line).filter((u) => !prior.urls.has(u));
        if (!fresh.length) continue; // URL déjà présente dans ce fichier
        warnings.push(`${label} — ${file} : ${fresh[0].slice(0, 140)}`);
        continue;
      }
      if (prior.lines.has(normLine(line))) continue; // ligne déjà là avant (déplacée ou ré-indentée)
      (SOFT_CODE.has(label) ? warnings : blocking).push(
        `${label} — ${file} : ${line.trim().slice(0, 140)}`,
      );
    }
  }
  return { blocking, warnings };
}

/** Motifs bloquants seulement (voir scanAdded pour les avertissements). */
export function findDangerous(patch, before = new Map()) {
  return scanAdded(patch, before).blocking;
}

const adviceIds = (f) => new Set((f.advisories || []).map((a) => a.id));

/**
 * Sépare les failles qui subsistent après les montées en deux groupes :
 *  - blocking : ce que la montée aurait dû corriger et n'a pas touché (paquet ciblé inchangé), ou une faille grave
 *    NOUVELLE apparue avec l'arbre de dépendances ;
 *  - residual : le reste, en progrès (version plus récente, moins d'avis) ou indirect. Ces restes viennent souvent
 *    d'un correctif que seule une version publiée plus tard apporte, ou d'une indication d'« npm audit » inexacte :
 *    ils sont signalés dans le rapport sans annuler tout le patch.
 * initial : failles de départ { where, package, installed, advisories, eco } ; same(eco, a, b) compare deux noms.
 */
export function splitRemaining(
  candidates,
  initial,
  same,
  isTarget = () => false,
) {
  const blocking = [];
  const residual = [];
  for (const f of candidates) {
    const prior = initial.filter(
      (p) => p.where === f.where && same(f.eco, p.package, f.package),
    );
    const oldIds = new Set(prior.flatMap((p) => [...adviceIds(p)]));
    const oldVersions = prior.map((p) => p.installed).filter(Boolean);
    const risen =
      oldVersions.length > 0 && oldVersions.every((v) => gt(f.installed, v));
    const shrunk = adviceIds(f).size < oldIds.size;
    const info = {
      ...f,
      was: prior.length
        ? { installed: oldVersions[0] || "", advisories: oldIds.size }
        : null,
    };
    if (!prior.length)
      (severityRank(f.severity) >= severityRank("high")
        ? blocking
        : residual
      ).push(info);
    else if (!risen && !shrunk && isTarget(f)) blocking.push(info);
    else residual.push(info);
  }
  return { blocking, residual };
}

/** « tar 6.2.1 → 7.5.24 (34 → 28 avis) » */
export function describeResidual(f) {
  const n = (f.advisories || []).length;
  return f.was
    ? `${f.package} ${f.was.installed || "?"} → ${f.installed} (${f.was.advisories} → ${n} avis)`
    : `${f.package} ${f.installed} (${n} avis, nouveau)`;
}

/**
 * Contrôles appliqués avant toute validation. checkResults : { where: [{name, ok}] } calculés par l'appelant.
 * Règle de non-régression : une vérification qui passait avant doit passer après ; une vérification
 * qui échouait et qu'on devait réparer doit passer ; les autres échecs préexistants sont signalés sans bloquer.
 */
export function evaluateGuards({
  before,
  after,
  baseline,
  checkResults,
  remaining = [],
  residual = [],
  repairTargets = [],
}) {
  const diff = diffSnapshots(before, after);
  const forbidden = diff.changed.filter(
    (f) => isTestPath(f) || isSecretPath(f) || isCiPath(f),
  );
  const regressions = [];
  const stillBroken = [];
  const preexisting = [];
  for (const [where, results] of Object.entries(checkResults)) {
    for (const r of results) {
      const was = baseline[where]?.[r.name];
      if (r.ok) continue;
      const key = `${where}:${r.name}`;
      if (!was || was.ok) regressions.push(key);
      else if (repairTargets.includes(key)) stillBroken.push(key);
      else preexisting.push(key);
    }
  }
  const { blocking: dangerous, warnings: urlWarnings } = scanAdded(
    diff.patch,
    before,
  );
  const checks = {
    no_regression: {
      ok: !regressions.length,
      detail: regressions.length
        ? `en échec alors qu'elles passaient : ${regressions.join(", ")}`
        : "aucune vérification cassée",
    },
    repaired: {
      ok: !stillBroken.length,
      detail: stillBroken.length
        ? `toujours en échec : ${stillBroken.join(", ")}`
        : repairTargets.length
          ? `réparé : ${repairTargets.join(", ")}`
          : "rien à réparer",
    },
    tests_unchanged: {
      ok: digest(before, isTestPath) === digest(after, isTestPath),
      detail: "fichiers de tests identiques à l'état initial",
    },
    allowed_paths: {
      ok: !forbidden.length,
      detail: forbidden.length
        ? `fichiers interdits modifiés : ${forbidden.join(", ")}`
        : diff.changed.join(", ") || "aucun fichier modifié",
    },
    no_dangerous_code: {
      ok: !dangerous.length,
      detail:
        dangerous.join(" | ") ||
        (urlWarnings.length
          ? `aucun motif dangereux ; ${urlWarnings.length} nouvelle(s) URL en dur à relire (non bloquant) : ${urlWarnings.slice(0, 5).join(" | ")}`
          : "aucun motif dangereux ajouté"),
    },
    targets_fixed: {
      ok: !remaining.length,
      detail: remaining.length
        ? remaining
            .map(
              (f) =>
                `${f.package} ${f.installed} (${f.advisories.map((a) => a.id).join(", ")})`,
            )
            .join(", ")
        : residual.length
          ? `${residual.length} faille(s) résiduelle(s) en recul, non bloquantes (voir Notes) : ${residual.slice(0, 6).map(describeResidual).join(", ")}${residual.length > 6 ? "…" : ""}`
          : "aucune faille restante sur les paquets ciblés",
    },
  };
  return {
    ok: Object.values(checks).every((c) => c.ok),
    checks,
    diff,
    preexisting,
  };
}

/**
 * Annule les modifications des seuls fichiers qui passent le filtre (ex. les tests, qu'un outil de migration
 * comme « ng update » peut réécrire alors qu'ils sont protégés). Renvoie les chemins remis en l'état.
 */
export function restoreMatching(root, before, filter) {
  const current = snapshot(root);
  const touched = [];
  for (const rel of current.keys()) {
    if (!before.has(rel) && filter(rel)) {
      fs.rmSync(path.join(root, rel), { force: true });
      touched.push(rel);
    }
  }
  for (const [rel, content] of before) {
    if (!filter(rel) || current.get(rel) === content) continue;
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
    touched.push(rel);
  }
  return touched;
}

/** Annule toutes les modifications des fichiers suivis par l'instantané. */
export function restoreFiles(root, before) {
  const current = snapshot(root);
  const touched = [];
  for (const rel of current.keys()) {
    if (!before.has(rel)) {
      fs.rmSync(path.join(root, rel), { force: true });
      touched.push(rel);
    }
  }
  for (const [rel, content] of before) {
    if (current.get(rel) === content) continue;
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
    touched.push(rel);
  }
  return touched;
}
