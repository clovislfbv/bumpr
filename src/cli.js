// Ligne de commande. Une seule commande suffit : « bumpr » dans le dossier du projet.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.js";
import { detectEcosystems } from "./ecosystems.js";
import { OllamaClient } from "./llm.js";
import { runBumpr } from "./pipeline.js";
import { which } from "./proc.js";
import { c, setMode, ui } from "./ui.js";

const VERSION = JSON.parse(
  fs.readFileSync(
    path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      "..",
      "package.json",
    ),
    "utf8",
  ),
).version;

const HELP = `${c.bold("bumpr")} ${VERSION} — corrige les problèmes de dépendances de n'importe quel projet, avec un modèle local (Ollama).

${c.bold("Usage")}
  bumpr           audit + correction complète du projet courant
  bumpr "npm install échoue avec ERESOLVE"   décrit un problème : l'agent s'en charge
  bumpr doctor           diagnostic seul (aucune modification, sans LLM)
  bumpr check     vérifie Ollama, le modèle et les outils installés
  bumpr memory [--clear] recettes de migration apprises

${c.bold("Options")}
  -C, --path <dossier>          projet à traiter (défaut : dossier courant)
  -y, --yes       garde les modifications sans demander
      --dry-run          montre le correctif puis remet le projet en l'état
      --outdated         traite aussi les dépendances en retard d'une version majeure
      --only <éco>       limite à un écosystème : npm, pip, cargo, go… ou un sous-dossier
      --install   relance l'installation avant l'état initial
      --repair-all       tente de réparer toute vérification en échec, même sans lien évident
      --no-autofix       pas de « npm audit fix » préalable
      --no-review        pas de relecteur LLM (garde-fous seuls)
      --keep      conserve les modifications même si les garde-fous échouent
      --no-lock-regen    ne régénère jamais le verrou pour réparer l'installation
      --expo-sdk-upgrade autorise le changement de SDK Expo (expo install expo@… puis --fix)
      --expo-export <p>  Expo : vérifie aussi que le bundle se construit (web, android ou ios)
      --no-expo-doctor   Expo : ne lance pas expo-doctor
  -m, --model <nom>      modèle Ollama (défaut : qwen3:8b ; BUMPR_MODEL)
      --steps <n>        budget de tours de l'agent par étape (défaut : 20)
      --think     active le raisonnement de Qwen3 (plus lent)
  -v, --verbose          détails
  -q, --quiet     n'affiche que le résultat final
  -h, --help · --version

${c.bold("Écosystèmes")}  npm · pnpm · yarn · bun · expo · pip · uv · poetry · cargo · go · composer · bundler · maven · gradle · dotnet
${c.bold("Codes de sortie")}  0 corrigé ou rien à faire · 2 partiel / escalade / problèmes (doctor) · 3 annulé ou rejeté · 1 erreur`;

export function parseArgs(argv) {
  const o = { cmd: "fix", positional: [], flags: {} };
  const need = (i, name) => {
    if (i + 1 >= argv.length)
      throw new Error(`l'option ${name} attend une valeur`);
    return argv[i + 1];
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case "-h":
      case "--help":
        o.cmd = "help";
        break;
      case "--version":
        o.cmd = "version";
        break;
      case "-y":
      case "--yes":
        o.flags.yes = true;
        break;
      case "--dry-run":
        o.flags.dryRun = true;
        break;
      case "--outdated":
        o.flags.outdated = true;
        break;
      case "--install":
        o.flags.install = true;
        break;
      case "--repair-all":
        o.flags.repairAll = true;
        break;
      case "--no-autofix":
        o.flags.autoFix = false;
        break;
      case "--no-review":
        o.flags.review = false;
        break;
      case "--keep":
        o.flags.keep = true;
        break;
      case "--think":
        o.flags.think = true;
        break;
      case "--clear":
        o.flags.clear = true;
        break;
      case "--doctor":
        o.cmd = "doctor";
        break;
      case "-v":
      case "--verbose":
        o.flags.verbose = true;
        break;
      case "-q":
      case "--quiet":
        o.flags.quiet = true;
        break;
      case "-C":
      case "--path":
        o.flags.path = need(i++, a);
        break;
      case "-m":
      case "--model":
        o.flags.model = need(i++, a);
        break;
      case "--no-lock-regen":
        o.flags.regenLock = false;
        break;
      case "--expo-sdk-upgrade":
        o.flags.expoSdkUpgrade = true;
        break;
      case "--no-expo-doctor":
        o.flags.expoDoctor = false;
        break;
      case "--expo-export":
        o.flags.expoExport = need(i++, a);
        if (!["web", "android", "ios"].includes(o.flags.expoExport))
          throw new Error("--expo-export attend web, android ou ios");
        break;
      case "--only":
        o.flags.only = need(i++, a);
        break;
      case "--steps":
        o.flags.maxReactSteps = parseInt(need(i++, a), 10);
        break;
      default:
        if (a.startsWith("-") && a.length > 1)
          throw new Error(`option inconnue : ${a} (bumpr --help)`);
        o.positional.push(a);
    }
  }
  const first = o.positional[0];
  if (
    o.cmd === "fix" &&
    ["doctor", "check", "memory", "help", "version"].includes(first)
  ) {
    o.cmd = first;
    o.positional.shift();
  }
  if (
    !o.flags.path &&
    o.positional.length &&
    fs.existsSync(o.positional[0]) &&
    fs.statSync(o.positional[0]).isDirectory()
  )
    o.flags.path = o.positional.shift();
  o.request = o.positional.join(" ").trim();
  return o;
}

async function checkCommand(cfg, root) {
  ui.title("bumpr check");
  let ok = true;
  const llm = new OllamaClient(cfg);
  try {
    const models = await llm.check();
    ui.ok(`Ollama joignable sur ${cfg.ollamaHost}`);
    ui.ok(
      `modèle ${cfg.model} installé${cfg.fallbackModel ? `, repli ${cfg.fallbackModel}` : " (pas de modèle de repli)"}`,
    );
    ui.debug(`modèles : ${models.join(", ")}`);
    const t0 = Date.now();
    const r = await llm.chat(
      [{ role: "user", content: "Réponds uniquement : ok" }],
      { role: "check" },
    );
    ui.ok(
      `réponse du modèle en ${((Date.now() - t0) / 1000).toFixed(1)} s : « ${r.content.slice(0, 40)} »`,
    );
  } catch (err) {
    ok = false;
    ui.fail(err.message);
  }
  ui.step("Outils disponibles");
  const tools = [
    "git",
    "npm",
    "pnpm",
    "yarn",
    "bun",
    "python3",
    "uv",
    "poetry",
    "pip-audit",
    "cargo",
    "go",
    "composer",
    "bundle",
    "mvn",
    "gradle",
    "dotnet",
  ];
  ui.info(tools.map((t) => (which(t) ? c.green(t) : c.dim(t))).join("  "));
  try {
    const r = await fetch("https://api.osv.dev/v1/query", {
      method: "POST",
      body: JSON.stringify({
        package: { name: "lodash", ecosystem: "npm" },
        version: "4.17.20",
      }),
      signal: AbortSignal.timeout(8000),
    });
    (r.ok ? ui.ok : ui.warn)(
      `OSV.dev (base de failles) : ${r.ok ? "joignable" : `HTTP ${r.status}`}`,
    );
  } catch (err) {
    ui.warn(
      `OSV.dev injoignable (${err.message}) : l'audit se limitera aux outils natifs`,
    );
  }
  const ecos = detectEcosystems(root, cfg);
  ui.step(`Projet : ${root}`);
  if (!ecos.length) ui.info(c.dim("aucun écosystème reconnu ici"));
  for (const e of ecos) {
    const d = e.describe();
    ui.info(
      `${c.bold(d.label)} (${d.where}) ${d.missingTool ? c.yellow(`— ${d.missingTool} absent`) : ""}`,
    );
    for (const chk of d.checks) ui.info(c.dim(`  ${chk}`));
  }
  return ok ? 0 : 1;
}

function memoryCommand(cfg, clear) {
  const file = path.join(cfg.home, "memory.json");
  if (clear) {
    fs.rmSync(file, { force: true });
    ui.ok("mémoire effacée");
    return 0;
  }
  let data = { recipes: {} };
  try {
    data = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    /* vide */
  }
  const entries = Object.entries(data.recipes || {});
  ui.title(`Recettes mémorisées (${entries.length}) — ${file}`);
  for (const [k, v] of entries) {
    ui.step(k);
    for (const r of v.rules) ui.info(`- ${r}`);
  }
  return 0;
}

export async function main(argv) {
  let o;
  try {
    o = parseArgs(argv);
  } catch (err) {
    console.error(`bumpr : ${err.message}`);
    return 1;
  }
  if (o.cmd === "help") {
    console.log(HELP);
    return 0;
  }
  if (o.cmd === "version") {
    console.log(VERSION);
    return 0;
  }
  const { path: p, quiet, verbose, clear, ...rest } = o.flags;
  setMode({ quiet, verbose });
  const cfg = loadConfig({ ...rest, verbose });
  const root = path.resolve(p || process.cwd());
  if (!fs.existsSync(root)) {
    console.error(`bumpr : dossier introuvable : ${root}`);
    return 1;
  }
  if (o.cmd === "check") return checkCommand(cfg, root);
  if (o.cmd === "memory") return memoryCommand(cfg, clear);
  const result = await runBumpr({
    root,
    cfg,
    request: o.request,
    doctor: o.cmd === "doctor",
  });
  if (quiet) console.log(`${result.status} — ${result.reportPath}`);
  return result.exitCode;
}
