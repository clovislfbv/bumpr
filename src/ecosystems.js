// Détection des écosystèmes d'un projet et adaptateurs par gestionnaire de paquets.
// Chaque adaptateur expose la même interface, utilisée par les outils de l'agent :
//   checks() · installed() · audit() · upgrade(pkg, version) · autoFix() · docsDirs(pkg) · prepare()
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { osvAudit, makeFinding } from "./registry.js";
import { run, which } from "./proc.js";
import {
  describeConflict,
  npmMetaFetcher,
  parseEresolve,
  proposeFix,
} from "./resolve.js";
import {
  devFlag,
  dlxArgv,
  execArgv,
  expoBundledModules,
  expoSdkVersion,
  isExpoPackage,
  nativeDirsStatus,
  satisfiesRange,
} from "./expo.js";
import {
  cleanVersion,
  compareVersions,
  gt,
  maxVersion,
  minFixFromRange,
} from "./versions.js";

export const IGNORED_DIRS = new Set([
  "node_modules",
  ".git",
  ".hg",
  ".svn",
  ".venv",
  "venv",
  "env",
  ".env",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".tox",
  "target",
  "vendor",
  "dist",
  "build",
  "out",
  ".next",
  ".nuxt",
  ".turbo",
  ".cache",
  "coverage",
  "bin",
  "obj",
  ".gradle",
  ".idea",
  ".bumpr",
]);

const exists = (p) => fs.existsSync(p);
const readText = (p) => {
  try {
    return fs.readFileSync(p, "utf8");
  } catch {
    return "";
  }
};
const readJson = (p) => {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return null;
  }
};
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
export const normPy = (n) =>
  String(n)
    .toLowerCase()
    .replace(/[-_.]+/g, "-");

function writeJsonPreserving(file, data, original) {
  const indent = original.match(/^[ \t]+(?=")/m)?.[0] || "  ";
  fs.writeFileSync(
    file,
    JSON.stringify(data, null, indent) + (original.endsWith("\n") ? "\n" : ""),
  );
}

// =============================================================================================== base

class Ecosystem {
  constructor(root, dir, cfg) {
    this.root = root;
    this.dir = dir;
    this.rel = path.relative(root, dir).split(path.sep).join("/");
    this.cfg = cfg;
    this.notes = [];
    this.missingTool = null;
  }
  get where() {
    return this.rel || ".";
  }
  file(name) {
    return path.join(this.dir, name);
  }
  run(argv, opts = {}) {
    return run(argv, {
      cwd: this.dir,
      timeoutMs: this.cfg.cmdTimeoutMs,
      ...opts,
    });
  }
  /** Chemins (relatifs au projet) gérés uniquement par les outils, jamais édités à la main. */
  lockPaths() {
    return this.lockfiles.map((f) => (this.rel ? `${this.rel}/${f}` : f));
  }
  manifestPaths() {
    return this.manifests
      .filter((f) => exists(this.file(f)))
      .map((f) => (this.rel ? `${this.rel}/${f}` : f));
  }
  async prepare() {}
  hasDeps() {
    return true;
  }
  autoFix() {
    return null;
  }
  docsDirs() {
    return [];
  }
  directDeps() {
    return new Set();
  }
  async audit() {
    const pkgs = await this.installed();
    if (!pkgs.length)
      return {
        tool: "osv.dev",
        findings: [],
        error: "aucune version installée ou épinglée trouvée",
      };
    try {
      return { tool: "osv.dev", findings: await osvAudit(this.osv, pkgs) };
    } catch (err) {
      return {
        tool: "osv.dev",
        findings: [],
        error: `OSV.dev injoignable : ${err.message}`,
      };
    }
  }
  describe() {
    return {
      id: this.id,
      label: this.label,
      where: this.where,
      manifests: this.manifestPaths(),
      checks: this.checks().map((c) => `${c.name}: ${c.argv.join(" ")}`),
      missingTool: this.missingTool,
    };
  }
}

// =============================================================================================== Node

class NodeEco extends Ecosystem {
  constructor(root, dir, cfg) {
    super(root, dir, cfg);
    this.osv = "npm";
    this.pm = exists(this.file("pnpm-lock.yaml"))
      ? "pnpm"
      : exists(this.file("yarn.lock"))
        ? "yarn"
        : exists(this.file("bun.lockb")) || exists(this.file("bun.lock"))
          ? "bun"
          : "npm";
    this.id = this.pm;
    this.label = `Node.js · ${this.pm}`;
    this.manifests = ["package.json"];
    this.lockfiles = {
      npm: ["package-lock.json"],
      pnpm: ["pnpm-lock.yaml"],
      yarn: ["yarn.lock"],
      bun: ["bun.lockb", "bun.lock"],
    }[this.pm];
    this.nameRe = /^(@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/i;
    if (!which(this.pm)) this.missingTool = this.pm;
  }
  pkg() {
    return readJson(this.file("package.json")) || {};
  }
  directDeps() {
    const p = this.pkg();
    return new Set([
      ...Object.keys(p.dependencies || {}),
      ...Object.keys(p.devDependencies || {}),
      ...Object.keys(p.optionalDependencies || {}),
    ]);
  }
  hasDeps() {
    return exists(this.file("node_modules"));
  }
  checks() {
    const scripts = this.pkg().scripts || {};
    const list = [
      {
        name: "install",
        argv: {
          npm: ["npm", "install", "--no-audit", "--no-fund"],
          pnpm: ["pnpm", "install"],
          yarn: ["yarn", "install"],
          bun: ["bun", "install"],
        }[this.pm],
      },
    ];
    for (const s of ["typecheck", "build"])
      if (scripts[s]) list.push({ name: s, argv: [this.pm, "run", s] });
    if (scripts.test && !/no test specified/.test(scripts.test)) {
      // Les lanceurs en mode « surveillance » (ng test / karma, jest --watch…) ne se terminent jamais : on force une seule passe.
      const extra = /\bng\s+test\b/.test(scripts.test)
        ? [
            "--watch=false",
            ...(this.cfg.headlessBrowser
              ? [`--browsers=${this.cfg.headlessBrowser}`]
              : []),
          ]
        : /\bkarma\s+start\b/.test(scripts.test)
          ? ["--single-run"]
          : /\bjest\b.*--watch/.test(scripts.test)
            ? ["--watchAll=false"]
            : [];
      const argv = [
        this.pm,
        "run",
        "test",
        ...(extra.length
          ? this.pm === "yarn"
            ? extra
            : ["--", ...extra]
          : []),
      ];
      list.push({ name: "test", argv, timeoutMs: this.cfg.testTimeoutMs });
    }
    return list;
  }
  async installed() {
    const direct = this.directDeps();
    const out = new Map();
    const add = (name, version) => {
      if (name && version && !out.has(`${name}@${version}`))
        out.set(`${name}@${version}`, {
          name,
          version,
          direct: direct.has(name),
        });
    };
    const lock = readJson(this.file("package-lock.json"));
    if (lock?.packages) {
      for (const [key, v] of Object.entries(lock.packages)) {
        if (!key.includes("node_modules/") || v.link) continue;
        add(key.slice(key.lastIndexOf("node_modules/") + 13), v.version);
      }
    } else if (exists(this.file("pnpm-lock.yaml"))) {
      for (const m of readText(this.file("pnpm-lock.yaml")).matchAll(
        /^ {2}'?\/?((?:@[^@/\s']+\/)?[^@/\s':]+)@(\d[^:'(\s]*)/gm,
      ))
        add(m[1], m[2]);
    } else if (exists(this.file("yarn.lock"))) {
      for (const block of readText(this.file("yarn.lock")).split(/\n(?=\S)/)) {
        const name = block.match(/^"?((?:@[^@/\s"]+\/)?[^@\s",]+)@/)?.[1];
        const version = block.match(/^\s+version:?\s+"?([^"\s]+)"?/m)?.[1];
        add(name, version);
      }
    } else {
      for (const name of direct)
        add(
          name,
          readJson(this.file(`node_modules/${name}/package.json`))?.version,
        );
    }
    return [...out.values()];
  }
  async audit() {
    if (
      this.pm === "npm" &&
      exists(this.file("package-lock.json")) &&
      !this.missingTool
    ) {
      const r = await this.run(["npm", "audit", "--json"], {
        timeoutMs: 120000,
      });
      try {
        return {
          tool: "npm audit",
          findings: parseNpmAudit(
            JSON.parse(r.stdout),
            readJson(this.file("package-lock.json")),
          ),
        };
      } catch {
        /* repli OSV */
      }
    }
    if (this.pm === "pnpm" && !this.missingTool) {
      const r = await this.run(["pnpm", "audit", "--json"], {
        timeoutMs: 120000,
      });
      try {
        return {
          tool: "pnpm audit",
          findings: parseV6Advisories(
            Object.values(JSON.parse(r.stdout).advisories || {}),
            this.directDeps(),
          ),
        };
      } catch {
        /* repli OSV */
      }
    }
    return super.audit();
  }
  autoFix() {
    return this.pm === "npm" && exists(this.file("package-lock.json"))
      ? ["npm", "audit", "fix", "--no-fund"]
      : null;
  }
  async upgrade(name, version) {
    const p = this.pkg();
    const isDev = Boolean(p.devDependencies?.[name]);
    if (this.directDeps().has(name)) {
      const spec = `${name}@${version}`;
      const argv = {
        npm: ["npm", "install", spec, "--no-audit", "--no-fund"],
        pnpm: ["pnpm", "add", spec, ...(isDev ? ["-D"] : [])],
        yarn: ["yarn", "add", spec, ...(isDev ? ["--dev"] : [])],
        bun: ["bun", "add", spec, ...(isDev ? ["-d"] : [])],
      }[this.pm];
      return this.run(argv);
    }
    // dépendance indirecte : surcharge de version dans package.json puis réinstallation
    const file = this.file("package.json");
    const original = readText(file);
    const data = JSON.parse(original);
    if (this.pm === "npm") (data.overrides ||= {})[name] = version;
    else if (this.pm === "pnpm")
      ((data.pnpm ||= {}).overrides ||= {})[name] = version;
    else (data.resolutions ||= {})[name] = version;
    writeJsonPreserving(file, data, original);
    const r = await this.run(this.checks()[0].argv);
    return {
      ...r,
      output: `surcharge ajoutée dans package.json (${this.pm === "npm" ? "overrides" : this.pm === "pnpm" ? "pnpm.overrides" : "resolutions"}) : ${name} -> ${version}\n${r.output}`,
    };
  }
  docsDirs(name) {
    return [this.file(`node_modules/${name}`)];
  }

  // --------------------------------------------------------------------- montées groupées et réparation

  /** Écrit des plages dans package.json (section existante conservée ; sinon surcharge). Renvoie le texte d'origine. */
  setManifestSpecs(changes) {
    const file = this.file("package.json");
    const original = readText(file);
    const data = JSON.parse(original);
    for (const { name, spec } of changes) {
      const section = DEP_SECTIONS.find((s) => data[s]?.[name] !== undefined);
      if (section) data[section][name] = spec;
      else if (this.pm === "npm") (data.overrides ||= {})[name] = spec;
      else if (this.pm === "pnpm")
        ((data.pnpm ||= {}).overrides ||= {})[name] = spec;
      else (data.resolutions ||= {})[name] = spec;
    }
    writeJsonPreserving(file, data, original);
    return original;
  }

  /** Contenu des fichiers de verrouillage, pour pouvoir les remettre en place. */
  saveLocks() {
    return this.lockfiles
      .filter((f) => exists(this.file(f)))
      .map((f) => ({ f, content: fs.readFileSync(this.file(f)) }));
  }

  restoreManifest(original, locks) {
    fs.writeFileSync(this.file("package.json"), original);
    for (const f of this.lockfiles)
      if (!locks.some((l) => l.f === f) && exists(this.file(f)))
        fs.rmSync(this.file(f));
    for (const { f, content } of locks) fs.writeFileSync(this.file(f), content);
  }

  /**
   * Plusieurs paquets en une seule installation (indispensable pour les paquets liés, ex. @angular/*).
   * list : [{ name, version }]. En cas d'échec, package.json et le verrou sont remis en l'état.
   */
  async upgradeMany(list, { meta, maxRounds = 4, onProgress = () => {} } = {}) {
    const pkg = this.pkg();
    const changes = list.map(({ name, version }) => {
      const section = DEP_SECTIONS.find((s) => pkg[s]?.[name] !== undefined);
      const prefix = section
        ? (String(pkg[section][name]).match(/^\s*([\^~])/)?.[1] ?? "")
        : "";
      // une version déjà préfixée (« ^1.2.3 », utilisée pour les surcharges) est conservée telle quelle
      return {
        name,
        spec: /^[\^~]/.test(String(version)) ? version : `${prefix}${version}`,
      };
    });
    const locks = this.saveLocks();
    const original = this.setManifestSpecs(changes);
    const install = this.checks()[0].argv;
    let r = await this.run(install);
    // conflit de dépendances paires (typescript, zone.js, rxjs…) : on aligne ce qui manque,
    // sans toucher aux cibles demandées et sans jamais redescendre une version
    const extra = [];
    if (r.code !== 0 && process.env.BUMPR_REPAIR_INSTALL !== "false") {
      const fetchMeta = meta || npmMetaFetcher();
      const asked = new Set(changes.map((c) => c.name));
      const tried = new Map();
      for (let round = 1; r.code !== 0 && round <= maxRounds; round++) {
        const conflict = parseEresolve(r.output);
        if (!conflict) break;
        const current = this.pkg();
        const proposals = await proposeFix(conflict, {
          pkg: current,
          meta: fetchMeta,
        });
        const fresh = proposals.filter((p) => {
          if (asked.has(p.name) || tried.get(p.name) === p.spec) return false;
          const section = DEP_SECTIONS.find(
            (s) => current[s]?.[p.name] !== undefined,
          );
          const now = section ? cleanVersion(current[section][p.name]) : "";
          return !now || compareVersions(cleanVersion(p.spec), now) >= 0;
        });
        if (!fresh.length) break;
        for (const p of fresh) {
          tried.set(p.name, p.spec);
          extra.push(p);
          onProgress(`${p.name} → ${p.spec} (${p.reason})`);
        }
        this.setManifestSpecs(fresh);
        r = await this.run(install);
      }
    }
    const all = [
      ...changes,
      ...extra.map(({ name, spec }) => ({ name, spec })),
    ];
    const summary = all.map((c) => `${c.name} → ${c.spec}`).join(", ");
    if (r.code !== 0) {
      this.restoreManifest(original, locks);
      return {
        ...r,
        conflict: parseEresolve(r.output),
        output: `montée groupée annulée (package.json et verrou remis en l'état) : ${summary}\n${r.output}`,
      };
    }
    return {
      ...r,
      extra,
      output: `montée groupée en une seule installation : ${summary}\n${r.output}`,
    };
  }

  /** Contenu de package-lock.json (npm seulement), pour examiner les plages exigées par les parents. */
  lockData() {
    return this.pm === "npm" ? readJson(this.file("package-lock.json")) : null;
  }

  /**
   * Répare une installation qui échoue sur un conflit ERESOLVE, sans LLM :
   * lecture de l'erreur → alignement des familles / montée des dépendances paires → nouvelle installation,
   * jusqu'à maxRounds ; en dernier recours, verrou régénéré. Tout est remis en l'état si rien ne marche.
   * Renvoie { ok, changes, regenerated, output, conflict }.
   */
  async repairInstall({
    meta = npmMetaFetcher(),
    maxRounds = 6,
    regenLock = true,
    onProgress = () => {},
  } = {}) {
    const install = this.checks()[0].argv;
    const locks = this.saveLocks();
    const original = readText(this.file("package.json"));
    const applied = new Map();
    let r = await this.run(install);
    let conflict = parseEresolve(r.output);
    // tours de réparation : lire le conflit, appliquer les changements sûrs, réinstaller
    const rounds = async () => {
      for (
        let round = 1;
        r.code !== 0 && conflict && round <= maxRounds;
        round++
      ) {
        onProgress(`conflit : ${describeConflict(conflict)}`);
        const changes = await proposeFix(conflict, { pkg: this.pkg(), meta });
        const fresh = changes.filter((c) => applied.get(c.name) !== c.spec);
        if (!fresh.length) {
          onProgress("aucun changement sûr à proposer pour ce conflit");
          break;
        }
        for (const c of fresh) {
          applied.set(c.name, c.spec);
          onProgress(`${c.name} → ${c.spec} (${c.reason})`);
        }
        this.setManifestSpecs(fresh);
        r = await this.run(install);
        conflict = parseEresolve(r.output);
      }
    };
    await rounds();
    let regenerated = false;
    if (r.code !== 0 && regenLock && locks.length) {
      onProgress(
        "dernier recours : verrou supprimé puis régénéré depuis package.json",
      );
      for (const { f } of locks) fs.rmSync(this.file(f), { force: true });
      r = await this.run(install);
      // un verrou périmé peut masquer le vrai conflit : on relit l'erreur et on repart pour des tours
      conflict = parseEresolve(r.output);
      await rounds();
      regenerated = r.code === 0;
      // (le conflit restant, s'il y en a un, est dans `conflict`)
    }
    const changes = [...applied].map(([name, spec]) => ({ name, spec }));
    if (r.code !== 0) {
      this.restoreManifest(original, locks);
      return {
        ok: false,
        changes,
        regenerated: false,
        output: r.output,
        conflict,
      };
    }
    return { ok: true, changes, regenerated, output: r.output, conflict: null };
  }
}

const DEP_SECTIONS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
];

// =============================================================================================== Expo

/**
 * Projet Expo (React Native) : un projet Node dont les versions de react, react-native, expo-*… sont imposées
 * par le SDK. Les montées passent par « expo install » (qui choisit la version compatible), les versions
 * incompatibles avec le SDK sont refusées, et un changement de SDK n'est fait que sur demande (--expo-sdk-upgrade).
 */
class ExpoEco extends NodeEco {
  constructor(root, dir, cfg) {
    super(root, dir, cfg);
    this.sdk = expoSdkVersion(dir);
    this.id = "expo";
    this.label = `Expo${this.sdk ? ` SDK ${this.sdk}` : ""} · ${this.pm}`;
    this.manifests = [
      "package.json",
      "app.json",
      "app.config.js",
      "app.config.ts",
    ];
    this.native = nativeDirsStatus(dir);
    for (const [d, status] of Object.entries(this.native))
      this.notes.push(
        status === "générés"
          ? `dossier ${d}/ généré par « expo prebuild » : ignoré (régénéré depuis app.json)`
          : `dossier ${d}/ versionné (workflow « bare ») : ses dépendances natives (Gradle/CocoaPods) ne sont pas gérées par bumpr`,
      );
  }
  exec(bin, args = []) {
    return execArgv(this.pm, bin, args);
  }
  checks() {
    const base = super.checks();
    const install = base.find((x) => x.name === "install");
    const rest = base.filter((x) => x !== install);
    const expoChecks = [
      // versions compatibles avec le SDK (code ≠ 0 si un paquet est hors plage)
      {
        name: "expo-deps",
        argv: this.exec("expo", ["install", "--check"]),
        timeoutMs: 120000,
      },
    ];
    if (this.cfg.expoDoctor !== false)
      expoChecks.push({
        name: "expo-doctor",
        argv: dlxArgv(this.pm, "expo-doctor"),
        timeoutMs: 180000,
      });
    if (
      !rest.some((x) => x.name === "typecheck") &&
      exists(this.file("tsconfig.json"))
    )
      expoChecks.push({
        name: "typecheck",
        argv: this.exec("tsc", ["--noEmit"]),
        timeoutMs: 300000,
      });
    if (this.cfg.expoExport)
      expoChecks.push({
        name: "export",
        argv: this.exec("expo", [
          "export",
          "--platform",
          this.cfg.expoExport,
          "--output-dir",
          path.join(os.tmpdir(), `bumpr-expo-export-${process.pid}`),
        ]),
        timeoutMs: this.cfg.cmdTimeoutMs,
      });
    return [...(install ? [install] : []), ...expoChecks, ...rest];
  }
  /** Refus motivé, au même format qu'un résultat de commande. */
  refuse(msg) {
    return {
      code: 1,
      stdout: "",
      stderr: msg,
      output: msg,
      timedOut: false,
      missing: false,
      durationMs: 0,
    };
  }
  /** Motif de refus d'une version (changement de SDK non autorisé, hors plage du SDK), ou null. */
  refusal(name, version) {
    const targetSdk = parseInt(String(version).split(".")[0], 10);
    if (
      name === "expo" &&
      this.sdk &&
      targetSdk !== this.sdk &&
      !this.cfg.expoSdkUpgrade
    )
      return (
        `refusé : expo@${version} change le SDK Expo (${this.sdk} → ${targetSdk}). ` +
        `C'est une migration complète (react-native, expo-*, configuration native) : relance bumpr avec --expo-sdk-upgrade pour l'autoriser, ` +
        `ou choisis une version ${this.sdk}.x.`
      );
    const bundled = name === "expo" ? null : expoBundledModules(this.dir);
    if (bundled?.[name] && !satisfiesRange(version, bundled[name]))
      return (
        `refusé : le SDK Expo ${this.sdk} impose ${name}@${bundled[name]} et ${version} est hors de cette plage. ` +
        `Choisis une version compatible, ou monte le SDK (expo) avec --expo-sdk-upgrade si le correctif n'existe que dans un SDK plus récent.`
      );
    return null;
  }
  async upgradeMany(list) {
    if (this.hasDeps())
      for (const { name, version } of list) {
        const why = this.directDeps().has(name) && this.refusal(name, version);
        if (why) return this.refuse(why);
      }
    const r = await super.upgradeMany(list);
    if (r.code !== 0 || !this.hasDeps()) return r;
    // réaligner les autres paquets gérés par le SDK
    const fix = await this.run(this.exec("expo", ["install", "--fix"]));
    return {
      ...r,
      code: fix.code,
      output: `${r.output}\n--- expo install --fix ---\n${fix.output}`,
    };
  }
  async upgrade(name, version) {
    // dépendance indirecte ou expo pas encore installé : mécanisme Node classique (surcharges)
    if (!this.directDeps().has(name) || !this.hasDeps())
      return super.upgrade(name, version);

    const targetSdk = parseInt(String(version).split(".")[0], 10);
    if (
      name === "expo" &&
      this.sdk &&
      targetSdk !== this.sdk &&
      !this.cfg.expoSdkUpgrade
    )
      return this.refuse(
        `refusé : expo@${version} change le SDK Expo (${this.sdk} → ${targetSdk}). ` +
          `C'est une migration complète (react-native, expo-*, configuration native) : relance bumpr avec --expo-sdk-upgrade pour l'autoriser, ` +
          `ou choisis une version ${this.sdk}.x.`,
      );

    const bundled = name === "expo" ? null : expoBundledModules(this.dir);
    if (bundled?.[name] && !satisfiesRange(version, bundled[name]))
      return this.refuse(
        `refusé : le SDK Expo ${this.sdk} impose ${name}@${bundled[name]} et ${version} est hors de cette plage. ` +
          `Choisis une version compatible, ou monte le SDK (expo) avec --expo-sdk-upgrade si le correctif n'existe que dans un SDK plus récent.`,
      );

    const isDev = Boolean(this.pkg().devDependencies?.[name]);
    const argv = this.exec("expo", [
      "install",
      `${name}@${version}`,
      ...(isDev ? ["--", devFlag(this.pm)] : []),
    ]);
    const r = await this.run(argv);
    if (r.code !== 0 || name !== "expo") return r;

    // nouveau SDK : réaligner toutes les dépendances gérées par Expo
    this.sdk = targetSdk;
    const fix = await this.run(this.exec("expo", ["install", "--fix"]));
    return {
      ...fix,
      output: `${r.output}\n--- expo install --fix (alignement sur le SDK ${targetSdk}) ---\n${fix.output}`,
    };
  }
}

export function parseNpmAudit(data, lock) {
  const findings = [];
  for (const [name, v] of Object.entries(data.vulnerabilities || {})) {
    const advisories = (v.via || []).filter((x) => typeof x === "object");
    if (!advisories.length) continue; // simple conséquence d'une autre faille : corrigée avec elle
    // `nodes` : emplacements des copies vulnérables. La copie de premier niveau peut déjà être corrigée
    // alors qu'une copie imbriquée (node_modules/x/node_modules/name) ne l'est pas : c'est CELLE-LÀ qu'il faut suivre.
    const top = `node_modules/${name}`;
    const nodes = Array.isArray(v.nodes) ? v.nodes : [];
    const nodeVersions = nodes
      .map((n) => lock?.packages?.[n]?.version)
      .filter(Boolean)
      .sort(compareVersions);
    const nested = nodes.length > 0 && !nodes.includes(top);
    const installed = nodeVersions[0] || lock?.packages?.[top]?.version || "";
    const minFix =
      advisories
        .map((a) => minFixFromRange({ vulnerable: a.range }, installed))
        .filter(Boolean)
        .sort(compareVersions)
        .pop() || null;
    const fix = v.fixAvailable;
    const finding = makeFinding({
      ecosystem: "npm",
      package: name,
      installed,
      direct: v.isDirect,
      severity: v.severity,
      advisories: advisories.map((a) => ({
        id: String(a.url || a.source)
          .split("/")
          .pop(),
        severity: a.severity,
        summary: a.title,
        range: a.range,
      })),
      minFix,
      fixAvailable: fix !== false,
      fixVia:
        fix && typeof fix === "object"
          ? {
              package: fix.name,
              version: fix.version,
              major: Boolean(fix.isSemVerMajor),
            }
          : null,
      source: "npm audit",
    });
    // copie vulnérable imbriquée : un « npm install nom@version » ne la touche pas, il faut une surcharge
    findings.push({ ...finding, nested });
  }
  return findings;
}

export function parseV6Advisories(advisories, direct = new Set()) {
  const byPkg = new Map();
  for (const a of advisories) {
    const installed = a.findings?.[0]?.version || "";
    const entry = byPkg.get(a.module_name) || {
      installed,
      advisories: [],
      minFix: null,
    };
    const fix = minFixFromRange(
      { vulnerable: a.vulnerable_versions, patched: a.patched_versions },
      installed,
    );
    entry.advisories.push({
      id: String(a.github_advisory_id || a.id),
      severity: a.severity,
      summary: a.title,
      fix,
    });
    if (fix && (!entry.minFix || gt(fix, entry.minFix))) entry.minFix = fix;
    entry.noFix ||= !a.patched_versions || a.patched_versions === "<0.0.0";
    byPkg.set(a.module_name, entry);
  }
  return [...byPkg].map(([name, e]) =>
    makeFinding({
      ecosystem: "npm",
      package: name,
      installed: e.installed,
      direct: direct.has(name),
      advisories: e.advisories,
      minFix: e.minFix,
      fixAvailable: !e.noFix,
      source: "pnpm audit",
    }),
  );
}

// =============================================================================================== Python

export function bumpRequirement(text, name, version) {
  const n = name
    .split(/[-_.]+/)
    .map(escapeRe)
    .join("[-_.]+");
  const re = new RegExp(
    `^(\\s*)(${n})(\\s*\\[[^\\]]*\\])?(?=\\s*(?:[<>=!~;#\\[]|$))\\s*([<>=!~][^;#\\n]*)?(.*)$`,
    "im",
  );
  const m = text.match(re);
  if (!m) {
    const line = `${name}>=${version}  # bumpr : version minimale corrigée (dépendance indirecte)`;
    return {
      text: text.replace(/\n*$/, "\n") + line + "\n",
      changed: true,
      added: true,
    };
  }
  const op = (m[4] || "").trim().startsWith("==") ? "==" : ">=";
  const rest = m[5].trim() ? `  ${m[5].trim()}` : "";
  const line = `${m[1]}${m[2]}${m[3] || ""}${op}${version}${rest}`;
  return { text: text.replace(re, line), changed: line !== m[0], added: false };
}

export function bumpPyproject(text, name, version) {
  const n = name
    .split(/[-_.]+/)
    .map(escapeRe)
    .join("[-_.]+");
  const re = new RegExp(
    `(["'])(${n})(\\s*\\[[^\\]]*\\])?(?=\\s*(?:[<>=!~;\\[]|\\1))\\s*([<>=!~][^;"']*)?(\\s*;[^"']*)?\\1`,
    "i",
  );
  const m = text.match(re);
  if (!m) return { text, changed: false };
  const op = (m[4] || "").trim().startsWith("==") ? "==" : ">=";
  return {
    text: text.replace(
      re,
      `${m[1]}${m[2]}${m[3] || ""}${op}${version}${m[5] || ""}${m[1]}`,
    ),
    changed: true,
  };
}

class PythonEco extends Ecosystem {
  constructor(root, dir, cfg) {
    super(root, dir, cfg);
    this.osv = "PyPI";
    this.pm =
      exists(this.file("uv.lock")) && which("uv")
        ? "uv"
        : exists(this.file("poetry.lock"))
          ? "poetry"
          : "pip";
    this.id = this.pm;
    this.label = `Python · ${this.pm}`;
    this.reqFiles = fs
      .readdirSync(dir)
      .filter((f) => /^(dev-)?requirements([-_.][\w-]+)?\.(txt|in)$/i.test(f))
      .sort((a, b) => a.length - b.length);
    this.manifests = [
      ...this.reqFiles,
      "pyproject.toml",
      "setup.py",
      "setup.cfg",
      "Pipfile",
    ];
    this.lockfiles = {
      uv: ["uv.lock"],
      poetry: ["poetry.lock"],
      pip: ["Pipfile.lock"],
    }[this.pm];
    this.nameRe = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
    if (this.pm === "poetry" && !which("poetry")) this.missingTool = "poetry";
    this.python = this.findPython();
  }
  findPython() {
    for (const v of [".venv", "venv", "env"]) {
      const p =
        process.platform === "win32"
          ? this.file(`${v}/Scripts/python.exe`)
          : this.file(`${v}/bin/python`);
      if (exists(p)) return p;
    }
    return null;
  }
  py() {
    return this.python || "python3";
  }
  hasDeps() {
    return this.pm !== "pip" || Boolean(this.python);
  }
  usesPytest() {
    const pyproject = readText(this.file("pyproject.toml"));
    return (
      exists(this.file("pytest.ini")) ||
      exists(this.file("conftest.py")) ||
      /\[tool\.pytest/.test(pyproject) ||
      exists(this.file("tests")) ||
      exists(this.file("test")) ||
      fs.readdirSync(this.dir).some((f) => /^test_.*\.py$|_test\.py$/.test(f))
    );
  }
  async prepare() {
    if (this.pm !== "pip" || this.python) return;
    const r = await this.run(["python3", "-m", "venv", ".venv"]);
    if (r.code === 0) {
      this.python = this.findPython();
      this.notes.push("environnement virtuel .venv créé (aucun n'existait)");
    } else
      this.notes.push(`impossible de créer .venv : ${r.output.slice(0, 200)}`);
  }
  async ensurePytest() {
    if (this.pm !== "pip" || !this.python || !this.usesPytest()) return;
    const r = await this.run([this.python, "-c", "import pytest"]);
    if (r.code !== 0) {
      const i = await this.run([
        this.python,
        "-m",
        "pip",
        "install",
        "-q",
        "pytest",
      ]);
      if (i.code === 0)
        this.notes.push("pytest installé dans .venv pour lancer les tests");
    }
  }
  checks() {
    const list = [];
    if (this.pm === "uv") list.push({ name: "install", argv: ["uv", "sync"] });
    else if (this.pm === "poetry")
      list.push({
        name: "install",
        argv: ["poetry", "install", "--no-interaction"],
      });
    else if (this.reqFiles.length)
      list.push({
        name: "install",
        argv: [
          this.py(),
          "-m",
          "pip",
          "install",
          "-q",
          ...this.reqFiles
            .filter((f) => f.endsWith(".txt"))
            .flatMap((f) => ["-r", f]),
        ],
      });
    else if (
      exists(this.file("pyproject.toml")) ||
      exists(this.file("setup.py"))
    )
      list.push({
        name: "install",
        argv: [this.py(), "-m", "pip", "install", "-q", "-e", "."],
      });
    if (this.pm === "pip")
      list.push({ name: "pip-check", argv: [this.py(), "-m", "pip", "check"] });
    if (this.usesPytest()) {
      const pytest = ["pytest", "-q", "--tb=short", "-p", "no:cacheprovider"];
      list.push({
        name: "test",
        argv:
          this.pm === "uv"
            ? ["uv", "run", ...pytest]
            : this.pm === "poetry"
              ? ["poetry", "run", ...pytest]
              : [this.py(), "-m", ...pytest],
      });
    }
    return list;
  }
  directDeps() {
    const names = new Set();
    for (const f of this.reqFiles) {
      for (const line of readText(this.file(f)).split("\n")) {
        const m = line.match(/^\s*([A-Za-z0-9][A-Za-z0-9._-]*)/);
        if (m && !line.trim().startsWith("-")) names.add(normPy(m[1]));
      }
    }
    const py = readText(this.file("pyproject.toml"));
    for (const m of py.matchAll(
      /["']([A-Za-z0-9][A-Za-z0-9._-]*)\s*(?:\[[^\]]*\])?\s*(?:[<>=!~;][^"']*)?["']/g,
    ))
      names.add(normPy(m[1]));
    for (const m of py.matchAll(
      /^([A-Za-z0-9][A-Za-z0-9._-]*)\s*=\s*(?:["'{])/gm,
    ))
      names.add(normPy(m[1]));
    return names;
  }
  async installed() {
    const direct = this.directDeps();
    if (this.python || this.pm !== "pip") {
      const argv =
        this.pm === "uv"
          ? ["uv", "pip", "list", "--format=json"]
          : this.pm === "poetry"
            ? ["poetry", "run", "pip", "list", "--format=json"]
            : [this.python, "-m", "pip", "list", "--format=json"];
      const r = await this.run(argv, { timeoutMs: 60000 });
      try {
        const list = JSON.parse(r.stdout.slice(r.stdout.indexOf("[")));
        if (list.length)
          return list
            .filter(
              (p) =>
                !["pip", "setuptools", "wheel"].includes(p.name.toLowerCase()),
            )
            .map((p) => ({
              name: p.name,
              version: p.version,
              direct: direct.has(normPy(p.name)),
            }));
      } catch {
        /* versions épinglées ci-dessous */
      }
    }
    const pins = [];
    for (const f of this.reqFiles)
      for (const m of readText(this.file(f)).matchAll(
        /^\s*([A-Za-z0-9][\w.-]*)\s*(?:\[[^\]]*\])?\s*==\s*([\w.+-]+)/gm,
      ))
        pins.push({ name: m[1], version: m[2], direct: true });
    return pins;
  }
  async audit() {
    if (
      this.python &&
      (await this.run([this.python, "-c", "import pip_audit"])).code === 0
    ) {
      const r = await this.run(
        [
          this.python,
          "-m",
          "pip_audit",
          "-f",
          "json",
          "--progress-spinner",
          "off",
        ],
        { timeoutMs: 180000 },
      );
      try {
        const data = JSON.parse(r.stdout);
        const deps = Array.isArray(data) ? data : data.dependencies || [];
        const direct = this.directDeps();
        const findings = deps
          .filter((d) => d.vulns?.length)
          .map((d) => {
            const fixes = d.vulns
              .map((v) => [...(v.fix_versions || [])].sort(compareVersions)[0])
              .filter(Boolean);
            return makeFinding({
              ecosystem: "PyPI",
              package: d.name,
              installed: d.version,
              direct: direct.has(normPy(d.name)),
              advisories: d.vulns.map((v) => ({
                id: v.id,
                alias: (v.aliases || [])[0],
                severity: "unknown",
                summary: (v.description || "").slice(0, 200),
              })),
              minFix: maxVersion(fixes),
              fixAvailable: d.vulns.every((v) => v.fix_versions?.length),
              source: "pip-audit",
            });
          });
        return { tool: "pip-audit", findings };
      } catch {
        /* repli OSV */
      }
    }
    return super.audit();
  }
  async upgrade(name, version) {
    const direct = this.directDeps().has(normPy(name));
    if (this.pm === "uv") {
      return direct
        ? this.run(["uv", "add", `${name}>=${version}`])
        : this.run([
            "uv",
            "lock",
            "--upgrade-package",
            `${name}==${version}`,
          ]).then(async (r) => (r.code ? r : this.run(["uv", "sync"])));
    }
    if (this.pm === "poetry")
      return direct
        ? this.run(["poetry", "add", `${name}>=${version}`, "--no-interaction"])
        : this.run(["poetry", "update", name, "--no-interaction"]);
    const edits = [];
    const req = this.reqFiles.find((f) => f.endsWith(".txt"));
    const pyFile = this.file("pyproject.toml");
    const pyText = readText(pyFile);
    const inPyproject = pyText && bumpPyproject(pyText, name, version);
    if (inPyproject?.changed) {
      fs.writeFileSync(pyFile, inPyproject.text);
      edits.push("pyproject.toml");
    }
    if (req) {
      const res = bumpRequirement(readText(this.file(req)), name, version);
      if (!inPyproject?.changed || !res.added) {
        fs.writeFileSync(this.file(req), res.text);
        edits.push(res.added ? `${req} (ligne ajoutée)` : req);
      }
    }
    const beforeList = await this.installed();
    const r = await this.run([
      this.py(),
      "-m",
      "pip",
      "install",
      "-q",
      `${name}==${version}`,
    ]);
    // pip a pu monter des prérequis (ex. jinja2 3.x -> markupsafe 2.x) : on resynchronise leurs épinglages « == »
    if (r.code === 0 && req) {
      const was = new Map(beforeList.map((p) => [normPy(p.name), p.version]));
      let text = readText(this.file(req));
      const synced = [];
      for (const p of await this.installed()) {
        const old = was.get(normPy(p.name));
        if (!old || old === p.version || normPy(p.name) === normPy(name))
          continue;
        const pin = new RegExp(
          `^\\s*${p.name
            .split(/[-_.]+/)
            .map(escapeRe)
            .join("[-_.]+")}\\s*(\\[[^\\]]*\\])?\\s*==`,
          "im",
        );
        if (!pin.test(text)) continue;
        text = bumpRequirement(text, p.name, p.version).text;
        synced.push(`${p.name} ${old} -> ${p.version}`);
      }
      if (synced.length) {
        fs.writeFileSync(this.file(req), text);
        edits.push(`${req} (prérequis resynchronisés : ${synced.join(", ")})`);
      }
    }
    const check = await this.run([this.py(), "-m", "pip", "check"]);
    return {
      ...r,
      output: `fichiers mis à jour : ${edits.join(", ") || "aucun"}\n${r.output}\n--- pip check ---\n${check.output}`,
    };
  }
  docsDirs(name) {
    const dirs = [];
    const base = this.python ? path.dirname(path.dirname(this.python)) : null;
    if (!base) return dirs;
    const lib = path.join(base, "lib");
    for (const py of exists(lib) ? fs.readdirSync(lib) : []) {
      const sp = path.join(lib, py, "site-packages");
      if (!exists(sp)) continue;
      for (const entry of fs.readdirSync(sp)) {
        const stem = normPy(
          entry
            .replace(/-[\d.]+.*\.dist-info$/, "")
            .replace(/\.dist-info$/, ""),
        );
        if (stem === normPy(name)) dirs.push(path.join(sp, entry));
      }
    }
    return dirs;
  }
}

// =============================================================================================== Rust, Go

class CargoEco extends Ecosystem {
  id = "cargo";
  label = "Rust · cargo";
  osv = "crates.io";
  manifests = ["Cargo.toml"];
  lockfiles = ["Cargo.lock"];
  nameRe = /^[A-Za-z0-9_-]+$/;
  constructor(...a) {
    super(...a);
    if (!which("cargo")) this.missingTool = "cargo";
  }
  checks() {
    return [
      { name: "build", argv: ["cargo", "build", "--quiet"] },
      { name: "test", argv: ["cargo", "test", "--quiet"] },
    ];
  }
  directDeps() {
    const names = new Set();
    let inDeps = false;
    for (const line of readText(this.file("Cargo.toml")).split("\n")) {
      const sec = line.match(/^\s*\[([^\]]+)\]/);
      if (sec) {
        inDeps = /(^|\.)(dev-|build-)?dependencies$/.test(sec[1]);
        const dotted = sec[1].match(/dependencies\.([\w-]+)$/);
        if (dotted) names.add(dotted[1]);
        continue;
      }
      const m = inDeps && line.match(/^\s*([\w-]+)\s*=/);
      if (m) names.add(m[1]);
    }
    return names;
  }
  async installed() {
    const direct = this.directDeps();
    return [
      ...readText(this.file("Cargo.lock")).matchAll(
        /\[\[package\]\]\s*\nname = "([^"]+)"\s*\nversion = "([^"]+)"/g,
      ),
    ].map((m) => ({
      name: m[1],
      version: m[2],
      direct: direct.has(m[1]),
    }));
  }
  async upgrade(name, version) {
    return this.directDeps().has(name)
      ? this.run(["cargo", "add", `${name}@${version}`])
      : this.run(["cargo", "update", "-p", name, "--precise", version]);
  }
  docsDirs(name) {
    const reg = path.join(
      process.env.CARGO_HOME || path.join(os.homedir(), ".cargo"),
      "registry",
      "src",
    );
    const out = [];
    for (const idx of exists(reg) ? fs.readdirSync(reg) : [])
      for (const d of fs.readdirSync(path.join(reg, idx)))
        if (d.startsWith(`${name}-`)) out.push(path.join(reg, idx, d));
    return out.slice(-2);
  }
}

class GoEco extends Ecosystem {
  id = "go";
  label = "Go · modules";
  osv = "Go";
  manifests = ["go.mod"];
  lockfiles = ["go.sum"];
  nameRe = /^[\w.~-]+(\/[\w.~-]+)*$/;
  constructor(...a) {
    super(...a);
    if (!which("go")) this.missingTool = "go";
  }
  checks() {
    return [
      { name: "install", argv: ["go", "mod", "download"] },
      { name: "build", argv: ["go", "build", "./..."] },
      { name: "test", argv: ["go", "test", "./..."] },
    ];
  }
  async installed() {
    const text = readText(this.file("go.mod"));
    const out = [];
    for (const m of text.matchAll(
      /^\s*(?:require\s+)?([\w.~-]+(?:\/[\w.~-]+)+)\s+(v[\w.+-]+)(\s*\/\/\s*indirect)?/gm,
    ))
      out.push({ name: m[1], version: m[2].replace(/^v/, ""), direct: !m[3] });
    return out;
  }
  directDeps() {
    return new Set(
      readText(this.file("go.mod"))
        .match(/^\s*(?:require\s+)?([\w.~-]+(?:\/[\w.~-]+)+)\s+v\S+\s*$/gm)
        ?.map(
          (l) =>
            l
              .trim()
              .replace(/^require\s+/, "")
              .split(/\s+/)[0],
        ) || [],
    );
  }
  async upgrade(name, version) {
    const r = await this.run([
      "go",
      "get",
      `${name}@v${cleanVersion(version)}`,
    ]);
    if (r.code !== 0) return r;
    const t = await this.run(["go", "mod", "tidy"]);
    return { ...t, output: `${r.output}\n--- go mod tidy ---\n${t.output}` };
  }
}

// =============================================================================================== PHP, Ruby

class ComposerEco extends Ecosystem {
  id = "composer";
  label = "PHP · composer";
  osv = "Packagist";
  manifests = ["composer.json"];
  lockfiles = ["composer.lock"];
  nameRe = /^[a-z0-9][\w.-]*\/[a-z0-9][\w.-]*$/i;
  constructor(...a) {
    super(...a);
    if (!which("composer")) this.missingTool = "composer";
  }
  hasDeps() {
    return exists(this.file("vendor"));
  }
  checks() {
    const list = [
      {
        name: "install",
        argv: ["composer", "install", "--no-interaction", "--no-progress"],
      },
    ];
    const scripts = readJson(this.file("composer.json"))?.scripts || {};
    if (scripts.test) list.push({ name: "test", argv: ["composer", "test"] });
    else if (exists(this.file("vendor/bin/phpunit")))
      list.push({ name: "test", argv: ["vendor/bin/phpunit"] });
    return list;
  }
  directDeps() {
    const j = readJson(this.file("composer.json")) || {};
    return new Set(
      [
        ...Object.keys(j.require || {}),
        ...Object.keys(j["require-dev"] || {}),
      ].filter((n) => n.includes("/")),
    );
  }
  async installed() {
    const lock = readJson(this.file("composer.lock")) || {};
    const direct = this.directDeps();
    return [...(lock.packages || []), ...(lock["packages-dev"] || [])].map(
      (p) => ({
        name: p.name,
        version: cleanVersion(p.version),
        direct: direct.has(p.name),
      }),
    );
  }
  async upgrade(name, version) {
    const dev = Boolean(
      readJson(this.file("composer.json"))?.["require-dev"]?.[name],
    );
    if (!this.directDeps().has(name))
      return this.run([
        "composer",
        "update",
        name,
        "--with-dependencies",
        "--no-interaction",
      ]);
    return this.run([
      "composer",
      "require",
      `${name}:^${version}`,
      "-W",
      "--no-interaction",
      ...(dev ? ["--dev"] : []),
    ]);
  }
  docsDirs(name) {
    return [this.file(`vendor/${name}`)];
  }
}

export function bumpGemfile(text, name, version) {
  const re = new RegExp(
    `^(\\s*gem\\s+["']${escapeRe(name)}["'])(\\s*,\\s*["'][^"']*["'])*`,
    "m",
  );
  if (!re.test(text)) return { text, changed: false };
  return { text: text.replace(re, `$1, ">= ${version}"`), changed: true };
}

class BundlerEco extends Ecosystem {
  id = "bundler";
  label = "Ruby · bundler";
  osv = "RubyGems";
  manifests = ["Gemfile"];
  lockfiles = ["Gemfile.lock"];
  nameRe = /^[A-Za-z0-9][\w.-]*$/;
  constructor(...a) {
    super(...a);
    if (!which("bundle")) this.missingTool = "bundle";
  }
  checks() {
    const list = [{ name: "install", argv: ["bundle", "install"] }];
    if (exists(this.file("spec")))
      list.push({ name: "test", argv: ["bundle", "exec", "rspec"] });
    else if (exists(this.file("test")))
      list.push({ name: "test", argv: ["bundle", "exec", "rake", "test"] });
    return list;
  }
  directDeps() {
    const deps =
      readText(this.file("Gemfile.lock")).split(/\nDEPENDENCIES\n/)[1] || "";
    return new Set([...deps.matchAll(/^ {2}([\w.-]+)/gm)].map((m) => m[1]));
  }
  async installed() {
    const direct = this.directDeps();
    return [
      ...readText(this.file("Gemfile.lock")).matchAll(
        /^ {4}([\w.-]+) \(([\d][\w.]*)\)$/gm,
      ),
    ].map((m) => ({
      name: m[1],
      version: m[2],
      direct: direct.has(m[1]),
    }));
  }
  async upgrade(name, version) {
    const res = bumpGemfile(readText(this.file("Gemfile")), name, version);
    if (res.changed) fs.writeFileSync(this.file("Gemfile"), res.text);
    return this.run(["bundle", "update", name, "--conservative"]);
  }
}

// =============================================================================================== JVM, .NET

export function bumpPom(text, name, version) {
  const [g, a] = name.split(":");
  const re = new RegExp(
    `(<groupId>\\s*${escapeRe(g)}\\s*</groupId>\\s*<artifactId>\\s*${escapeRe(a)}\\s*</artifactId>\\s*<version>)([^<]+)(</version>)`,
  );
  const m = text.match(re);
  if (!m) return { text, changed: false };
  const prop = m[2].trim().match(/^\$\{(.+)\}$/);
  if (prop) {
    const pre = new RegExp(
      `(<${escapeRe(prop[1])}>)([^<]+)(</${escapeRe(prop[1])}>)`,
    );
    return pre.test(text)
      ? { text: text.replace(pre, `$1${version}$3`), changed: true }
      : { text, changed: false };
  }
  return { text: text.replace(re, `$1${version}$3`), changed: true };
}

function pomDeps(text) {
  const props = Object.fromEntries(
    [
      ...(
        text.match(/<properties>([\s\S]*?)<\/properties>/)?.[1] || ""
      ).matchAll(/<([\w.-]+)>([^<]+)<\/\1>/g),
    ].map((m) => [m[1], m[2].trim()]),
  );
  return [
    ...text.matchAll(
      /<dependency>\s*<groupId>([^<]+)<\/groupId>\s*<artifactId>([^<]+)<\/artifactId>\s*<version>([^<]+)<\/version>/g,
    ),
  ].map((m) => {
    const v = m[3].trim().replace(/^\$\{(.+)\}$/, (_, k) => props[k] || "");
    return { name: `${m[1].trim()}:${m[2].trim()}`, version: v, direct: true };
  });
}

class MavenEco extends Ecosystem {
  id = "maven";
  label = "Java · maven";
  osv = "Maven";
  manifests = ["pom.xml"];
  lockfiles = [];
  nameRe = /^[\w.-]+:[\w.-]+$/;
  constructor(...a) {
    super(...a);
    this.mvn = exists(this.file("mvnw")) ? "./mvnw" : "mvn";
    if (this.mvn === "mvn" && !which("mvn")) this.missingTool = "mvn";
  }
  checks() {
    return [
      { name: "build", argv: [this.mvn, "-q", "-B", "compile"] },
      { name: "test", argv: [this.mvn, "-q", "-B", "test"] },
    ];
  }
  directDeps() {
    return new Set(pomDeps(readText(this.file("pom.xml"))).map((d) => d.name));
  }
  async installed() {
    return pomDeps(readText(this.file("pom.xml"))).filter((d) => d.version);
  }
  async upgrade(name, version) {
    const res = bumpPom(readText(this.file("pom.xml")), name, version);
    if (!res.changed)
      return {
        code: 1,
        output: `${name} introuvable dans pom.xml avec une version explicite : modifie pom.xml avec edit_file (dependencyManagement, BOM…)`,
      };
    fs.writeFileSync(this.file("pom.xml"), res.text);
    const r = await this.run([this.mvn, "-q", "-B", "compile"]);
    return { ...r, output: `pom.xml : ${name} -> ${version}\n${r.output}` };
  }
}

export function bumpGradle(text, name, version) {
  const re = new RegExp(`(["']${escapeRe(name)}:)([^"':]+)(["'])`);
  return re.test(text)
    ? { text: text.replace(re, `$1${version}$3`), changed: true }
    : { text, changed: false };
}

class GradleEco extends Ecosystem {
  id = "gradle";
  label = "JVM · gradle";
  osv = "Maven";
  lockfiles = ["gradle.lockfile"];
  nameRe = /^[\w.-]+:[\w.-]+$/;
  constructor(...a) {
    super(...a);
    this.buildFile = ["build.gradle.kts", "build.gradle"].find((f) =>
      exists(this.file(f)),
    );
    this.manifests = [this.buildFile, "gradle/libs.versions.toml"].filter(
      Boolean,
    );
    this.gradle = exists(this.file("gradlew")) ? "./gradlew" : "gradle";
    if (this.gradle === "gradle" && !which("gradle"))
      this.missingTool = "gradle";
  }
  checks() {
    return [
      { name: "build", argv: [this.gradle, "assemble", "-q"] },
      { name: "test", argv: [this.gradle, "test", "-q"] },
    ];
  }
  async installed() {
    return [
      ...readText(this.file(this.buildFile)).matchAll(
        /["']([\w.-]+):([\w.-]+):([\d][\w.-]*)["']/g,
      ),
    ].map((m) => ({
      name: `${m[1]}:${m[2]}`,
      version: m[3],
      direct: true,
    }));
  }
  directDeps() {
    return new Set(
      [
        ...readText(this.file(this.buildFile)).matchAll(
          /["']([\w.-]+):([\w.-]+):/g,
        ),
      ].map((m) => `${m[1]}:${m[2]}`),
    );
  }
  async upgrade(name, version) {
    const res = bumpGradle(readText(this.file(this.buildFile)), name, version);
    if (!res.changed)
      return {
        code: 1,
        output: `${name} introuvable sous la forme "groupe:artefact:version" dans ${this.buildFile} : modifie le fichier (ou gradle/libs.versions.toml) avec edit_file`,
      };
    fs.writeFileSync(this.file(this.buildFile), res.text);
    const r = await this.run([this.gradle, "assemble", "-q"]);
    return {
      ...r,
      output: `${this.buildFile} : ${name} -> ${version}\n${r.output}`,
    };
  }
}

class DotnetEco extends Ecosystem {
  id = "dotnet";
  label = ".NET · nuget";
  osv = "NuGet";
  lockfiles = ["packages.lock.json"];
  nameRe = /^[A-Za-z0-9][\w.-]*$/;
  constructor(...a) {
    super(...a);
    this.projects = fs
      .readdirSync(this.dir)
      .filter((f) => /\.(cs|fs|vb)proj$/.test(f));
    this.manifests = [...this.projects, "Directory.Packages.props"];
    if (!which("dotnet")) this.missingTool = "dotnet";
  }
  checks() {
    return [
      { name: "install", argv: ["dotnet", "restore"] },
      { name: "build", argv: ["dotnet", "build", "-nologo", "-v", "q"] },
      { name: "test", argv: ["dotnet", "test", "-nologo", "-v", "q"] },
    ];
  }
  refs() {
    const out = [];
    for (const f of [...this.projects, "Directory.Packages.props"]) {
      for (const m of readText(this.file(f)).matchAll(
        /<Package(?:Reference|Version)\s+Include="([^"]+)"\s+Version="([^"]+)"/g,
      ))
        out.push({ name: m[1], version: m[2], direct: true, file: f });
    }
    return out;
  }
  directDeps() {
    return new Set(this.refs().map((r) => r.name));
  }
  async installed() {
    return this.refs();
  }
  async upgrade(name, version) {
    const proj =
      this.refs().find(
        (r) => r.name === name && r.file !== "Directory.Packages.props",
      )?.file || this.projects[0];
    return this.run([
      "dotnet",
      "add",
      proj,
      "package",
      name,
      "--version",
      version,
    ]);
  }
}

// =============================================================================================== détection

const DETECTORS = [
  {
    test: (d) => isExpoPackage(readJson(path.join(d, "package.json"))),
    make: ExpoEco,
  },
  {
    test: (d) =>
      exists(path.join(d, "package.json")) &&
      !isExpoPackage(readJson(path.join(d, "package.json"))),
    make: NodeEco,
  },
  {
    test: (d) =>
      ["pyproject.toml", "setup.py", "Pipfile", "uv.lock", "poetry.lock"].some(
        (f) => exists(path.join(d, f)),
      ) || fs.readdirSync(d).some((f) => /^requirements.*\.txt$/i.test(f)),
    make: PythonEco,
  },
  { test: (d) => exists(path.join(d, "Cargo.toml")), make: CargoEco },
  { test: (d) => exists(path.join(d, "go.mod")), make: GoEco },
  { test: (d) => exists(path.join(d, "composer.json")), make: ComposerEco },
  { test: (d) => exists(path.join(d, "Gemfile")), make: BundlerEco },
  { test: (d) => exists(path.join(d, "pom.xml")), make: MavenEco },
  {
    test: (d) =>
      exists(path.join(d, "build.gradle")) ||
      exists(path.join(d, "build.gradle.kts")),
    make: GradleEco,
  },
  {
    test: (d) => fs.readdirSync(d).some((f) => /\.(cs|fs|vb)proj$/.test(f)),
    make: DotnetEco,
  },
];

/** Écosystèmes du projet : racine puis sous-dossiers jusqu'à maxDepth (monorepos front + back…). */
export function detectEcosystems(root, cfg, { maxDepth = 2 } = {}) {
  root = path.resolve(root);
  const found = [];
  const expoDirs = new Set(); // leurs android/ et ios/ ne sont pas des projets Gradle/CocoaPods à part
  const rootPkg = readJson(path.join(root, "package.json"));
  const nodeWorkspaces =
    Boolean(rootPkg?.workspaces) ||
    exists(path.join(root, "pnpm-workspace.yaml"));
  const walk = (dir, depth) => {
    for (const det of DETECTORS) {
      if (
        (det.make === NodeEco || det.make === ExpoEco) &&
        dir !== root &&
        nodeWorkspaces
      )
        continue;
      try {
        if (det.test(dir)) {
          const eco = new det.make(root, dir, cfg);
          found.push(eco);
          if (eco instanceof ExpoEco) expoDirs.add(dir);
        }
      } catch {
        /* dossier illisible */
      }
    }
    if (depth >= maxDepth) return;
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (
        !e.isDirectory() ||
        e.name.startsWith(".") ||
        IGNORED_DIRS.has(e.name) ||
        (expoDirs.has(dir) && /^(android|ios)$/.test(e.name)) ||
        /^(tests?|spec|fixtures?|examples?|docs?|scenarios?)$/i.test(e.name)
      )
        continue;
      walk(path.join(dir, e.name), depth + 1);
    }
  };
  walk(root, 0);
  return found;
}
