// Montées groupées : les paquets publiés ensemble (@angular/*, @nestjs/*…) doivent changer de version
// dans UNE SEULE installation. Les monter un par un provoque des conflits ERESOLVE à chaque étape
// (chacun exige que les autres soient déjà alignés).
//   - groupPlanSteps : regroupe les étapes « upgrade » d'un plan par famille de paquets ;
//   - familyTargets  : complète le groupe avec les autres membres déclarés de la famille (alignés sur la même mineure) ;
//   - incompatibleParents : un override forcé hors des plages exigées par les parents casserait l'installation.
import { satisfiesRange } from "./expo.js";
import { familyOf } from "./resolve.js";
import {
  cleanVersion,
  compareVersions,
  gt,
  isPrerelease,
  parseVersion,
} from "./versions.js";

/**
 * Regroupe les étapes d'un plan.
 * canGroup(step) : l'écosystème de l'étape sait-il faire une montée groupée ?
 * Renvoie [{ type: 'single', step } | { type: 'group', family, steps }] ; un groupe est placé à la position de son premier membre.
 */
export function groupPlanSteps(
  steps,
  canGroup = () => true,
  familyFn = familyOf,
) {
  const units = [];
  const groups = new Map();
  for (const step of steps) {
    const fam =
      step.action === "upgrade" && step.target_version && canGroup(step)
        ? familyFn(step.package)
        : null;
    if (!fam) {
      units.push({ type: "single", step });
      continue;
    }
    const key = `${step.ecosystem}::${fam.id}`;
    let unit = groups.get(key);
    if (!unit) {
      unit = { type: "group", family: fam, steps: [] };
      groups.set(key, unit);
      units.push(unit);
    }
    unit.steps.push(step);
  }
  return units;
}

const stableVersionsOf = (meta) =>
  Object.keys(meta?.versions || {})
    .filter((v) => !isPrerelease(v))
    .sort(compareVersions);

const majorMinor = (v) => parseVersion(v).nums.slice(0, 2);

/**
 * Liste complète des montées d'un groupe : les cibles du plan + les autres membres déclarés de la famille,
 * alignés sur la mineure du paquet de référence (sinon sur la même majeure). Jamais de descente de version.
 * pkg : package.json ; meta(name) → { versions: { v: … } } (injectable pour les tests).
 * Renvoie { items: [{ name, version }], added: [noms ajoutés], skipped: [{ name, reason }] }.
 */
export async function familyTargets(family, steps, pkg, meta) {
  const items = steps.map((s) => ({
    name: s.package,
    version: cleanVersion(s.target_version),
  }));
  const anchorStep =
    steps.find((s) => s.package === family.anchor) ||
    [...steps].sort((a, b) =>
      compareVersions(b.target_version, a.target_version),
    )[0];
  const anchor = cleanVersion(anchorStep.target_version);
  const [M, m] = majorMinor(anchor);
  const declared = {
    ...pkg.dependencies,
    ...pkg.devDependencies,
    ...pkg.optionalDependencies,
  };
  const added = [];
  const skipped = [];
  for (const [name, spec] of Object.entries(declared)) {
    if (!family.test(name) || items.some((i) => i.name === name)) continue;
    const current = cleanVersion(spec);
    const list = stableVersionsOf(await meta(name));
    const pick =
      [...list].reverse().find((v) => {
        const [a, b] = majorMinor(v);
        return a === M && b === m;
      }) || [...list].reverse().find((v) => majorMinor(v)[0] === M);
    if (!pick) {
      skipped.push({ name, reason: `aucune version ${M}.x publiée` });
      continue;
    }
    if (current && !gt(pick, current)) continue; // déjà au niveau (ou au-dessus) : rien à faire
    items.push({ name, version: pick });
    added.push(name);
  }
  return { items, added, skipped };
}

/**
 * Paquets du verrou npm dont la plage pour `name` n'accepte pas `version`.
 * Sert à refuser un « override » qui forcerait une version hors des plages exigées par les parents.
 * lock : contenu de package-lock.json (lockfileVersion 2/3). Renvoie ["parent@1.0.0 exige name@^6"].
 */
export function incompatibleParents(lock, name, version) {
  const out = [];
  for (const [p, entry] of Object.entries(lock?.packages || {})) {
    if (!p) continue; // paquet racine : géré par package.json
    const ranges = {
      ...entry.dependencies,
      ...entry.peerDependencies,
      ...entry.optionalDependencies,
    };
    const range = ranges[name];
    if (range === undefined || /^(npm:|git|file:|https?:)/.test(range))
      continue;
    if (!satisfiesRange(version, range)) {
      const label = p.split("node_modules/").pop();
      out.push(`${label}@${entry.version || "?"} exige ${name}@${range}`);
    }
  }
  return [...new Set(out)];
}
