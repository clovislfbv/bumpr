// Migrations officielles de frameworks : quand un correctif impose un saut de version MAJEURE, monter les paquets
// ne suffit pas (conflits de peer deps, API changées). L'outil officiel du framework monte les paquets liés
// ET migre le code (schematics). Liste blanche : seules les commandes construites ici sont exécutables,
// jamais une commande fournie par le modèle ou par un fichier du projet.
//   - Angular : « ng update », UNE majeure à la fois (Angular refuse de sauter des versions majeures).
import fs from "node:fs";
import path from "node:path";
import { execArgv } from "./expo.js";
import { cleanVersion, compareVersions, parseVersion } from "./versions.js";

const majorOf = (v) => parseVersion(v).nums[0];

/**
 * Étapes « ng update » pour passer de `from` à `to` : une par version majeure.
 * `to` peut être une majeure seule (« 22 ») ou une version complète (« 22.3.4 », retenue pour la dernière étape).
 * Renvoie [{ major, packages: ["@angular/core@20", "@angular/cli@20"] }], vide si rien à faire.
 */
export function angularUpdatePlan(from, to) {
  const target = cleanVersion(to);
  const fromMajor = majorOf(from);
  const toMajor = majorOf(target);
  if (!Number.isFinite(fromMajor) || !Number.isFinite(toMajor)) return [];
  if (toMajor < fromMajor) return [];
  if (toMajor === fromMajor && compareVersions(target, from) <= 0) return [];
  const full = /^\d+\.\d+\.\d+/.test(target);
  const steps = [];
  const first = toMajor === fromMajor ? toMajor : fromMajor + 1;
  for (let m = first; m <= toMajor; m++) {
    const last = m === toMajor;
    steps.push({
      major: m,
      packages: [
        `@angular/core@${last && full ? target : m}`,
        `@angular/cli@${m}`,
      ],
    });
  }
  return steps;
}

export const MIGRATORS = {
  angular: {
    id: "angular",
    label: "Angular (ng update)",
    family: "angular",
    anchor: "@angular/core",
    tool: "ng update",
    plan: angularUpdatePlan,
    /** Applicable si le dossier est un projet Angular géré par npm/pnpm/yarn/bun. */
    supports: (eco) =>
      Boolean(
        eco?.pkg &&
        (fs.existsSync(eco.file("angular.json")) ||
          eco.directDeps().has("@angular/cli")),
      ),
    argv: (eco, packages, { force = false } = {}) =>
      execArgv(eco.pm, "ng", [
        "update",
        ...packages,
        "--allow-dirty", // bumpr a déjà modifié l'arbre de travail ; le retour arrière est assuré par ses instantanés
        ...(force ? ["--force"] : []),
      ]),
  },
};

const installedVersion = (eco, name) => {
  try {
    return JSON.parse(
      fs.readFileSync(
        path.join(eco.dir, "node_modules", name, "package.json"),
        "utf8",
      ),
    ).version;
  } catch {
    return "";
  }
};

/**
 * Exécute les étapes d'un migrateur, une majeure à la fois, et vérifie après chacune que la majeure est atteinte.
 * Une étape échouée sur un conflit de dépendances paires est retentée une fois avec --force (les paquets tiers
 * non encore compatibles sont signalés par npm ; les vérifications du projet décident ensuite).
 * Renvoie { ok, reached, steps: [{ major, ok, forced, output }], output }.
 */
export async function runMigration(
  eco,
  migrator,
  { from, target, onProgress = () => {} } = {},
) {
  const plan = migrator.plan(from, target);
  const steps = [];
  let output = "";
  const timeoutMs = Math.max(eco.cfg?.cmdTimeoutMs || 0, 900000);
  for (const step of plan) {
    onProgress(`${migrator.tool} ${step.packages.join(" ")}`);
    let forced = false;
    let r = await eco.run(migrator.argv(eco, step.packages), { timeoutMs });
    if (r.code !== 0 && /peer|--force|ERESOLVE|unmet/i.test(r.output)) {
      onProgress(
        `${migrator.tool} : conflit de peer deps, nouvel essai avec --force`,
      );
      forced = true;
      r = await eco.run(migrator.argv(eco, step.packages, { force: true }), {
        timeoutMs,
      });
    }
    const reached = installedVersion(eco, migrator.anchor);
    const ok = r.code === 0 && majorOf(reached) >= step.major;
    steps.push({ major: step.major, ok, forced, output: r.output });
    output = r.output;
    if (!ok) {
      return {
        ok: false,
        reached,
        steps,
        output:
          r.code === 0
            ? `${migrator.tool} s'est terminé sans atteindre la version ${step.major} (installée : ${reached || "?"})\n${r.output}`
            : r.output,
      };
    }
  }
  return {
    ok: true,
    reached: installedVersion(eco, migrator.anchor),
    steps,
    output,
  };
}
