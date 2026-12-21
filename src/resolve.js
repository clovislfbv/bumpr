// Réparation déterministe des conflits npm (ERESOLVE), sans LLM :
//   1. lecture structurée du message d'erreur (qui exige quoi, de qui) ;
//   2. familles de paquets publiés ensemble (@angular/*, @nestjs/*…) : alignées sur une même version ;
//   3. dépendance paire hors plage : montée du paquet exigé, ou du paquet qui l'exige.
// Les métadonnées du registre (versions + peerDependencies) sont injectables pour les tests.
import { satisfiesRange } from "./expo.js";
import {
  cleanVersion,
  compareVersions,
  isPrerelease,
  parseVersion,
} from "./versions.js";

const NAME = String.raw`(?:@[^@\s"/]+\/)?[^@\s"/]+`;

/** Retire les préfixes « npm error » / « npm ERR! » et les codes couleur. */
function cleanNpmOutput(text) {
  return String(text || "")
    .replace(new RegExp(String.fromCharCode(27) + "\\[[0-9;]*m", "g"), "")
    .split("\n")
    .map((l) => l.replace(/^npm (?:error|ERR!)\s?/, ""))
    .join("\n");
}

const fromOf = (s) => {
  if (!s || /^the root project$/i.test(s.trim())) return { root: true };
  const m = s.trim().match(new RegExp(`^(${NAME})@(\\S+)$`));
  return m ? { name: m[1], version: m[2] } : { name: s.trim() };
};

const REQ_RE = new RegExp(
  `^\\s*(peerOptional|peer|dev|optional)?\\s*(${NAME})@"([^"]*)" from (.+?)\\s*$`,
);

/** Analyse d'une sortie npm contenant ERESOLVE. Renvoie null si ce n'en est pas une. */
export function parseEresolve(output) {
  const text = cleanNpmOutput(output);
  if (!/ERESOLVE/.test(text)) return null;
  const pick = (re) => {
    const m = text.match(re);
    return m ? { name: m[1], version: m[2] } : null;
  };
  const res = {
    whileResolving: pick(new RegExp(`While resolving: (${NAME})@(\\S+)`)),
    found: pick(new RegExp(`Found: (${NAME})@(\\S+)`)),
    conflicting: pick(
      new RegExp(`Conflicting peer dependency: (${NAME})@(\\S+)`),
    ),
    requirement: null,
    requirements: [],
  };
  const lines = text.split("\n");
  lines.forEach((line, i) => {
    const m = line.match(REQ_RE);
    if (!m) return;
    const r = {
      kind: m[1] || "prod",
      name: m[2],
      range: m[3],
      from: fromOf(m[4]),
    };
    res.requirements.push(r);
    if (
      !res.requirement &&
      /Could not resolve dependency:/.test(lines[i - 1] || "")
    )
      res.requirement = r;
  });
  if (!res.requirement)
    res.requirement =
      res.requirements.find((r) => /^peer/.test(r.kind)) ||
      res.requirements[0] ||
      null;
  return res;
}

/** Résumé lisible d'un conflit. */
export function describeConflict(c) {
  if (!c) return "conflit de dépendances (détail illisible)";
  const r = c.requirement;
  const found = c.found ? `${c.found.name}@${c.found.version} installé` : "";
  if (!r) return found || "conflit de dépendances";
  const by = r.from.root
    ? "le projet"
    : `${r.from.name}${r.from.version ? "@" + r.from.version : ""}`;
  return `${by} exige ${r.name}@${r.range}${found ? `, mais ${found}` : ""}`;
}

// ------------------------------------------------------------------------------- familles

/**
 * Paquets publiés ensemble : leurs versions doivent rester alignées.
 * anchor : paquet de référence pour choisir la version cible.
 */
export const FAMILIES = [
  {
    id: "angular",
    anchor: "@angular/core",
    // cdk / material / google-maps ont leur propre numérotation (proche mais pas identique) : exclus
    test: (n) =>
      /^@angular\/(?!cdk$|material|google-maps$|fire$|pwa$)/.test(n) ||
      /^@angular-devkit\//.test(n) ||
      n === "@schematics/angular",
  },
  {
    id: "nestjs",
    anchor: "@nestjs/core",
    test: (n) =>
      /^@nestjs\/(common|core|platform-[\w-]+|testing|microservices|websockets)$/.test(
        n,
      ),
  },
  {
    id: "storybook",
    anchor: "storybook",
    test: (n) => n === "storybook" || /^@storybook\//.test(n),
  },
  { id: "nx", anchor: "nx", test: (n) => n === "nx" || /^@nx\//.test(n) },
  {
    id: "vitest",
    anchor: "vitest",
    test: (n) => n === "vitest" || /^@vitest\//.test(n),
  },
  {
    id: "react",
    anchor: "react",
    test: (n) =>
      n === "react" || n === "react-dom" || n === "react-test-renderer",
  },
  {
    id: "vue",
    anchor: "vue",
    test: (n) =>
      n === "vue" || n === "@vue/compiler-sfc" || n === "@vue/server-renderer",
  },
];

export const familyOf = (name) => FAMILIES.find((f) => f.test(name)) || null;

// ------------------------------------------------------------------------------- choix de versions

const stableOf = (meta) =>
  Object.keys(meta?.versions || {})
    .filter((v) => !isPrerelease(v))
    .sort(compareVersions);

/** Plus haute version stable publiée qui respecte le filtre. */
function highest(meta, keep = () => true) {
  const list = stableOf(meta).filter(keep);
  return list.length ? list[list.length - 1] : null;
}

const majorMinor = (v) => parseVersion(v).nums.slice(0, 2);
const majorOfV = (v) => parseVersion(v).nums[0];

/** Préfixe de plage existant dans le package.json (^, ~ ou exact). */
function prefixOf(spec) {
  const m = String(spec || "").match(/^\s*([\^~])/);
  return m ? m[1] : "";
}

function depSection(pkg, name) {
  for (const s of ["dependencies", "devDependencies", "optionalDependencies"])
    if (pkg[s]?.[name] !== undefined) return s;
  return null;
}

/**
 * Propose des changements de package.json pour résoudre un conflit ERESOLVE.
 * ctx : { pkg (package.json), meta(name) → Promise<{versions:{v:{peerDependencies}}}>, planned (Map nom → spec déjà proposée) }
 * Renvoie [{ name, spec, reason }] (vide si rien de sûr à proposer).
 */
export async function proposeFix(conflict, { pkg, meta, planned = new Map() }) {
  if (!conflict) return [];
  const direct = (n) => Boolean(n && depSection(pkg, n));
  const changes = new Map();
  const current = (n) =>
    changes.get(n)?.spec ||
    planned.get(n) ||
    (depSection(pkg, n) && pkg[depSection(pkg, n)][n]);
  const set = (name, spec, reason) => {
    if (current(name) === spec) return;
    changes.set(name, { name, spec, reason });
  };
  const versionOfSpec = (n) => cleanVersion(current(n) || "");

  const r = conflict.requirement;
  const involved = [
    conflict.found?.name,
    conflict.conflicting?.name,
    r?.name,
  ].filter(Boolean);

  // 1. le paquet en conflit fait partie d'une famille : on aligne toute la famille déclarée
  const fam = involved.map(familyOf).find(Boolean);
  let famTarget = null;
  if (fam) {
    const members = Object.keys({
      ...pkg.dependencies,
      ...pkg.devDependencies,
      ...pkg.optionalDependencies,
    }).filter((n) => fam.test(n));
    const anchor = members.includes(fam.anchor) ? fam.anchor : members[0];
    const majors = [
      ...members.map((n) => majorOfV(versionOfSpec(n))),
      ...[conflict.found, conflict.conflicting, conflict.whileResolving]
        .filter((x) => x && fam.test(x.name))
        .map((x) => majorOfV(x.version)),
    ].filter(Number.isFinite);
    const anchorMeta = anchor && (await meta(anchor));
    if (anchorMeta && majors.length) {
      const major = Math.max(...majors);
      famTarget = highest(anchorMeta, (v) => majorOfV(v) === major);
    }
    if (famTarget) {
      const [M, m] = majorMinor(famTarget);
      for (const n of members) {
        const md = await meta(n);
        const v =
          highest(
            md,
            (x) => majorMinor(x)[0] === M && majorMinor(x)[1] === m,
          ) || highest(md, (x) => majorOfV(x) === M);
        if (v) set(n, `~${v}`, `famille ${fam.id} alignée sur ${M}.${m}`);
      }
    }
  }

  // 2. dépendance paire hors plage, hors famille : monter le paquet exigé (s'il est direct)…
  if (r && !r.from.root) {
    const exigé = r.name;
    const famHandled = fam && fam.test(exigé);
    if (!famHandled && direct(exigé)) {
      const md = await meta(exigé);
      const v = highest(md, (x) => satisfiesRange(x, r.range));
      if (v) {
        const [M, m] = majorMinor(v);
        // garder « ^ » seulement si la plage exigée accepte aussi la mineure suivante
        const prefix =
          prefixOf(current(exigé)) === "^" &&
          satisfiesRange(`${M}.${m + 1}.0`, r.range)
            ? "^"
            : "~";
        set(
          exigé,
          `${prefix}${v}`,
          `${r.from.name}${r.from.version ? "@" + r.from.version : ""} exige ${exigé}@${r.range}`,
        );
      }
    }
    // … sinon (ou si la version exigée est fixée par la famille) : monter le paquet qui exige
    const exigéVersion = changes.has(exigé)
      ? cleanVersion(changes.get(exigé).spec)
      : famHandled && famTarget
        ? famTarget
        : null;
    const stillBad =
      !changes.has(exigé) ||
      (exigéVersion && !satisfiesRange(exigéVersion, r.range));
    const requirer = r.from.name;
    if (stillBad && direct(requirer) && !(fam && fam.test(requirer))) {
      const target = exigéVersion || conflict.found?.version;
      const md = await meta(requirer);
      const v =
        target &&
        highest(md, (x) => {
          const peer = md.versions[x]?.peerDependencies?.[exigé];
          return peer !== undefined && satisfiesRange(target, peer);
        });
      if (v) set(requirer, `^${v}`, `compatible avec ${exigé}@${target}`);
    }
  }
  return [...changes.values()];
}

// ------------------------------------------------------------------------------- registre npm

/** Métadonnées allégées d'un paquet (versions + peerDependencies), avec cache. */
export function npmMetaFetcher({
  registry = process.env.npm_config_registry || "https://registry.npmjs.org",
  timeoutMs = 15000,
} = {}) {
  const cache = new Map();
  return (name) => {
    if (!cache.has(name))
      cache.set(
        name,
        fetch(`${registry.replace(/\/+$/, "")}/${name.replace("/", "%2F")}`, {
          headers: { accept: "application/vnd.npm.install-v1+json" },
          signal: AbortSignal.timeout(timeoutMs),
        })
          .then((r) => (r.ok ? r.json() : null))
          .catch(() => null),
      );
    return cache.get(name);
  };
}
