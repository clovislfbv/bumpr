// Outils pour les projets Expo (React Native) : détection, version du SDK, versions imposées par le SDK,
// lancement des binaires du projet selon le gestionnaire de paquets.
// Expo ≥ 50 : la version majeure du paquet « expo » est le numéro du SDK (expo 52.x = SDK 52).
import fs from "node:fs";
import path from "node:path";
import { cleanVersion, compareVersions, parseVersion } from "./versions.js";

const readJson = (p) => {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return null;
  }
};

/** Le package.json déclare-t-il « expo » ? */
export function isExpoPackage(pkg) {
  return Boolean(pkg && (pkg.dependencies?.expo || pkg.devDependencies?.expo));
}

export function isExpoDir(dir) {
  return isExpoPackage(readJson(path.join(dir, "package.json")));
}

/** Version du SDK : celle installée si node_modules existe, sinon déduite de la plage du package.json. */
export function expoSdkVersion(dir) {
  const installed = readJson(
    path.join(dir, "node_modules", "expo", "package.json"),
  )?.version;
  const pkg = readJson(path.join(dir, "package.json")) || {};
  const range = pkg.dependencies?.expo || pkg.devDependencies?.expo || "";
  const v = installed || cleanVersion(range);
  const major = parseVersion(v).nums[0];
  return Number.isFinite(major) ? major : null;
}

/** Versions imposées par le SDK installé (nom → plage), ou null si expo n'est pas installé. */
export function expoBundledModules(dir) {
  return readJson(
    path.join(dir, "node_modules", "expo", "bundledNativeModules.json"),
  );
}

// ------------------------------------------------------------------ plages semver (sous-ensemble utile)

function expandPartial(v) {
  const parts = String(v).split(".");
  const nums = parts.map((p) =>
    /^(x|\*|X)$/.test(p) ? null : parseInt(p, 10),
  );
  return { nums, wild: nums.findIndex((n) => n === null || Number.isNaN(n)) };
}

function comparatorOk(version, op, ref) {
  const cmp = compareVersions(version, ref);
  switch (op) {
    case ">":
      return cmp > 0;
    case ">=":
      return cmp >= 0;
    case "<":
      return cmp < 0;
    case "<=":
      return cmp <= 0;
    default:
      return cmp === 0;
  }
}

/** Une alternative de plage (sans « || ») : liste de conditions toutes vraies. */
function partOk(version, part) {
  // npm écrit parfois les plages sans espace (">=22.0.0<23.0.0") ou avec (">= 1.0.0") : on normalise
  const tokens = part
    .trim()
    .replace(/(\d|x|\*)(?=[<>])/gi, "$1 ")
    .replace(/([<>=^~]+)\s+(?=v?\d)/g, "$1")
    .split(/\s+/)
    .filter(Boolean);
  if (!tokens.length) return true;
  // forme « a - b »
  if (tokens.length === 3 && tokens[1] === "-")
    return (
      comparatorOk(version, ">=", tokens[0]) &&
      comparatorOk(version, "<=", tokens[2])
    );
  return tokens.every((tok) => {
    if (tok === "*" || /^(x|X)$/.test(tok)) return true;
    const m = tok.match(/^(\^|~|>=|<=|>|<|=)?v?(.+)$/);
    if (!m) return false;
    const [, op = "", raw] = m;
    const { nums, wild } = expandPartial(raw);
    const fixed = wild === -1 ? nums : nums.slice(0, wild);
    const base =
      [...fixed, 0, 0, 0].slice(0, 3).join(".") +
      (wild === -1 ? raw.replace(/^[\d.]+/, "") : "");
    if (op === "^") {
      const [a = 0, b = 0, c = 0] = fixed;
      const upper =
        a > 0
          ? `${a + 1}.0.0`
          : b > 0 || fixed.length < 3
            ? fixed.length < 2
              ? "1.0.0"
              : `0.${b + 1}.0`
            : `0.0.${c + 1}`;
      return (
        comparatorOk(version, ">=", base) && comparatorOk(version, "<", upper)
      );
    }
    if (op === "~") {
      const [a = 0, b = 0] = fixed;
      const upper = fixed.length >= 2 ? `${a}.${b + 1}.0` : `${a + 1}.0.0`;
      return (
        comparatorOk(version, ">=", base) && comparatorOk(version, "<", upper)
      );
    }
    if (!op || op === "=") {
      if (wild !== -1) {
        // « 1.2.x » ou « 1 » : même préfixe
        const v = parseVersion(version).nums;
        return fixed.every((n, i) => v[i] === n);
      }
      return comparatorOk(version, "=", base);
    }
    return comparatorOk(version, op, base);
  });
}

/** La version respecte-t-elle la plage ? (^, ~, >=, <, x, *, a - b, ||) */
export function satisfiesRange(version, range) {
  const r = String(range ?? "").trim();
  if (!r || r === "*" || r === "latest") return true;
  return r
    .split("||")
    .some((alt) => partOk(cleanVersion(version) || version, alt));
}

// ------------------------------------------------------------------ commandes selon le gestionnaire

/** Lance un binaire installé dans le projet (expo, tsc…). */
export function execArgv(pm, bin, args = []) {
  return {
    npm: ["npx", "--no-install", bin, ...args],
    pnpm: ["pnpm", "exec", bin, ...args],
    yarn: ["yarn", bin, ...args],
    bun: ["bunx", bin, ...args],
  }[pm];
}

/** Lance un outil téléchargé à la volée (expo-doctor). */
export function dlxArgv(pm, pkg, args = []) {
  return {
    npm: ["npx", "--yes", pkg, ...args],
    pnpm: ["pnpm", "dlx", pkg, ...args],
    yarn: ["npx", "--yes", pkg, ...args], // yarn classique n'a pas de dlx
    bun: ["bunx", pkg, ...args],
  }[pm];
}

/** Option « dépendance de développement » du gestionnaire, transmise après « -- » à expo install. */
export function devFlag(pm) {
  return { npm: "--save-dev", pnpm: "--save-dev", yarn: "--dev", bun: "--dev" }[
    pm
  ];
}

/** Les dossiers natifs sont-ils générés par « expo prebuild » (ignorés par git) ? */
export function nativeDirsStatus(dir) {
  const gi = (() => {
    try {
      return fs.readFileSync(path.join(dir, ".gitignore"), "utf8");
    } catch {
      return "";
    }
  })();
  const out = {};
  for (const d of ["android", "ios"]) {
    if (!fs.existsSync(path.join(dir, d))) continue;
    const ignored = new RegExp(`^\\s*/?${d}/?\\s*$`, "m").test(gi);
    out[d] = ignored ? "générés" : "versionnés";
  }
  return out;
}
