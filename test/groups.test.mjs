// Cas réel : rapport bumpr d'un projet Angular 19 (échecs en cascade sur @angular/*, cibles déjà dépassées,
// copie imbriquée de postcss, override de vite hors des plages du parent).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { candidateVersions, fallbackPlan } from "../src/agents.js";
import { loadConfig } from "../src/config.js";
import { detectEcosystems, parseNpmAudit } from "../src/ecosystems.js";
import {
  familyTargets,
  groupPlanSteps,
  incompatibleParents,
} from "../src/groups.js";
import { familyOf } from "../src/resolve.js";
import { Workspace } from "../src/workspace.js";

const step = (pkg, target, extra = {}) => ({
  ecosystem: ".",
  package: pkg,
  action: "upgrade",
  target_version: target,
  reason: "plus petite version corrective publiée",
  ...extra,
});

const PLAN = [
  step("@angular/common", "22.3.4"),
  step("@angular/compiler", "22.3.4"),
  step("@angular/core", "22.3.4"),
  step("@angular/router", "22.3.4"),
  step("@angular/service-worker", "22.3.4"),
  step("@angular/compiler-cli", "22.3.4"),
  step("@angular/cli", "22.3.2"),
  step("angular-cli-ghpages", "3.1.2"),
  step("css-what", "8.1.0"),
  step("vite", "7.0.0"),
  step("karma-jasmine", "", { action: "escalate" }),
];

test("groupes : les paquets @angular/* d'un plan sont montés ensemble, le reste à l'unité", () => {
  const units = groupPlanSteps(PLAN);
  const groups = units.filter((u) => u.type === "group");
  assert.equal(groups.length, 1);
  assert.equal(groups[0].family.id, "angular");
  assert.deepEqual(
    groups[0].steps.map((s) => s.package),
    [
      "@angular/common",
      "@angular/compiler",
      "@angular/core",
      "@angular/router",
      "@angular/service-worker",
      "@angular/compiler-cli",
      "@angular/cli",
    ],
  );
  assert.equal(
    units[0],
    groups[0],
    "le groupe prend la place de son premier membre",
  );
  const singles = units
    .filter((u) => u.type === "single")
    .map((u) => u.step.package);
  assert.deepEqual(singles, [
    "angular-cli-ghpages",
    "css-what",
    "vite",
    "karma-jasmine",
  ]);
  // un écosystème sans montée groupée : tout reste à l'unité
  assert.ok(
    groupPlanSteps(PLAN, () => false).every((u) => u.type === "single"),
  );
  assert.equal(familyOf("angular-cli-ghpages"), null);
});

const FW = ["19.2.14", "22.3.2", "22.3.3", "22.3.4", "23.0.0-next.1"];
const REGISTRY = {
  "@angular/forms": FW,
  "@angular/animations": FW,
  "@angular-devkit/build-angular": ["19.2.11", "22.3.2", "22.3.4"],
  "@angular/platform-browser": ["19.2.14", "20.0.0"], // aucune 22.x : ne peut pas être aligné
};
const meta = async (name) =>
  REGISTRY[name]
    ? { versions: Object.fromEntries(REGISTRY[name].map((v) => [v, {}])) }
    : null;

test("groupes : les autres membres déclarés de la famille sont alignés, sans descente ni cdk", async () => {
  const pkg = {
    dependencies: {
      "@angular/core": "^19.2.14",
      "@angular/forms": "^19.2.14",
      "@angular/animations": "^22.3.4", // déjà au niveau
      "@angular/platform-browser": "^19.2.14",
      "@angular/cdk": "^19.2.0", // numérotation propre : hors famille
    },
    devDependencies: { "@angular-devkit/build-angular": "^19.2.11" },
  };
  const fam = familyOf("@angular/core");
  const { items, added, skipped } = await familyTargets(
    fam,
    [step("@angular/core", "22.3.4"), step("@angular/cli", "22.3.2")],
    pkg,
    meta,
  );
  const byName = Object.fromEntries(items.map((i) => [i.name, i.version]));
  assert.equal(byName["@angular/core"], "22.3.4");
  assert.equal(
    byName["@angular/cli"],
    "22.3.2",
    "la cible du plan est conservée",
  );
  assert.equal(byName["@angular/forms"], "22.3.4");
  assert.equal(byName["@angular-devkit/build-angular"], "22.3.4");
  assert.ok(!("@angular/animations" in byName), "déjà en 22.3.4");
  assert.ok(!("@angular/cdk" in byName));
  assert.deepEqual(added.sort(), [
    "@angular-devkit/build-angular",
    "@angular/forms",
  ]);
  assert.equal(skipped[0].name, "@angular/platform-browser");
});

test("surcharge : un parent dont la plage refuse la version bloque l'override", () => {
  const lock = {
    packages: {
      "": { name: "x" },
      "node_modules/@angular/build": {
        version: "19.2.14",
        dependencies: { vite: "^6.2.0" },
      },
      "node_modules/other": {
        version: "1.0.0",
        peerDependencies: { vite: "^5 || ^6 || ^7" },
      },
    },
  };
  assert.deepEqual(incompatibleParents(lock, "vite", "7.0.0"), [
    "@angular/build@19.2.14 exige vite@^6.2.0",
  ]);
  assert.deepEqual(incompatibleParents(lock, "vite", "6.4.6"), []);
});

test("npm audit : la copie IMBRIQUÉE vulnérable est suivie, pas celle de premier niveau", () => {
  const data = {
    vulnerabilities: {
      postcss: {
        isDirect: false,
        severity: "high",
        fixAvailable: true,
        nodes: ["node_modules/@angular/build/node_modules/postcss"],
        via: [
          {
            source: 1,
            url: "https://github.com/advisories/GHSA-qx2v-qp2m-jg93",
            title: "t",
            severity: "high",
            range: "<8.5.10",
          },
        ],
      },
    },
  };
  const lock = {
    packages: {
      "node_modules/postcss": { version: "8.5.35" },
      "node_modules/@angular/build/node_modules/postcss": { version: "8.5.2" },
    },
  };
  const [f] = parseNpmAudit(data, lock);
  assert.equal(f.installed, "8.5.2");
  assert.equal(f.nested, true);
  assert.equal(f.minFix, "8.5.10");
  // copie de premier niveau vulnérable : pas imbriquée
  data.vulnerabilities.postcss.nodes = ["node_modules/postcss"];
  assert.equal(parseNpmAudit(data, lock)[0].nested, false);
});

test("candidats : un correctif dans la majeure installée est préféré au saut de majeure de npm audit", () => {
  const problem = {
    package: "@angular/core",
    installed: "19.2.14",
    minFix: "19.2.20",
    fixAvailable: true,
    fixVia: { package: "@angular/core", version: "22.3.4", major: true },
  };
  assert.deepEqual(
    candidateVersions(problem, ["19.2.14", "19.2.20", "20.0.0", "22.3.4"]),
    ["19.2.20"],
  );
  // correctif absent de la majeure installée : le saut de majeure reste la seule option
  assert.deepEqual(
    candidateVersions(problem, ["19.2.14", "20.0.0", "22.3.4"]),
    ["22.3.4"],
  );
});

test("plan de secours : un correctif qui exigerait une descente de version est escaladé", () => {
  const plan = fallbackPlan([
    {
      id: "u1",
      kind: "vulnerability",
      where: ".",
      package: "glob",
      installed: "7.2.3",
      fixAvailable: true,
      fixVia: {
        package: "karma-jasmine",
        version: "0.3.8",
        installed: "5.1.0",
      },
      candidates: ["0.3.8"],
    },
  ]);
  assert.equal(plan.steps[0].action, "escalate");
});

// ------------------------------------------------------------------------------- installation simulée

const ERR_TYPESCRIPT = `npm error code ERESOLVE
npm error ERESOLVE unable to resolve dependency tree
npm error
npm error While resolving: @angular/build@22.0.4
npm error Found: typescript@5.8.3
npm error node_modules/typescript
npm error   dev typescript@"~5.8.2" from the root project
npm error
npm error Could not resolve dependency:
npm error peer typescript@">=6.0 <6.1" from @angular/build@22.0.4
npm error node_modules/@angular/build
npm error   dev @angular/build@"^22.0.4" from the root project`;

const PKG = {
  name: "demo",
  scripts: { build: "ng build" },
  dependencies: { "@angular/core": "^19.2.14", "@angular/common": "^19.2.14" },
  devDependencies: { "@angular/build": "^22.0.4", typescript: "~5.8.2" },
};

function project(lock = { lockfileVersion: 3, packages: {} }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bumpr-groups-"));
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify(PKG, null, 2) + "\n",
  );
  fs.writeFileSync(
    path.join(dir, "package-lock.json"),
    JSON.stringify(lock) + "\n",
  );
  const [eco] = detectEcosystems(dir, loadConfig());
  return { dir, eco };
}

function fakeRuns(eco, outputs) {
  const calls = [];
  eco.run = async (argv) => {
    calls.push(argv.join(" "));
    const out = outputs.shift() ?? "";
    return {
      code: out ? 1 : 0,
      output: out,
      stdout: "",
      stderr: out,
      timedOut: false,
      missing: false,
      durationMs: 1,
    };
  };
  return calls;
}

const tsMeta = async (name) =>
  name === "typescript"
    ? {
        versions: Object.fromEntries(
          ["5.8.3", "6.0.2", "6.0.3", "6.1.0"].map((v) => [v, {}]),
        ),
      }
    : null;

test("montée groupée : le conflit sur typescript est réparé dans la même opération", async () => {
  const { dir, eco } = project();
  const calls = fakeRuns(eco, [ERR_TYPESCRIPT, ""]);
  const progress = [];
  const r = await eco.upgradeMany(
    [
      { name: "@angular/core", version: "22.3.4" },
      { name: "@angular/common", version: "22.3.4" },
    ],
    { meta: tsMeta, onProgress: (s) => progress.push(s) },
  );
  assert.equal(r.code, 0);
  assert.equal(
    calls.length,
    2,
    "une installation, puis une seule nouvelle après alignement de typescript",
  );
  const pkg = JSON.parse(
    fs.readFileSync(path.join(dir, "package.json"), "utf8"),
  );
  assert.equal(pkg.dependencies["@angular/core"], "^22.3.4");
  assert.equal(pkg.dependencies["@angular/common"], "^22.3.4");
  assert.equal(pkg.devDependencies.typescript, "~6.0.3");
  assert.ok(r.extra.some((e) => e.name === "typescript"));
  assert.ok(progress.some((p) => /^typescript/.test(p)));
});

test("montée groupée : conflit insoluble → package.json et verrou remis en l'état, conflit renvoyé", async () => {
  const { dir, eco } = project();
  fakeRuns(eco, [ERR_TYPESCRIPT, ERR_TYPESCRIPT]);
  const r = await eco.upgradeMany(
    [{ name: "@angular/core", version: "22.3.4" }],
    {
      meta: async () => null, // registre injoignable : aucune proposition sûre
    },
  );
  assert.notEqual(r.code, 0);
  assert.equal(r.conflict?.requirement?.name, "typescript");
  assert.deepEqual(
    JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")),
    PKG,
  );
  assert.equal(
    fs.readFileSync(path.join(dir, "package-lock.json"), "utf8"),
    '{"lockfileVersion":3,"packages":{}}\n',
  );
});

test("override_package : refusé si un parent exige une autre plage, accepté sinon", async () => {
  const lock = {
    lockfileVersion: 3,
    packages: {
      "": { name: "demo" },
      "node_modules/@angular/build": {
        version: "19.2.14",
        dependencies: { vite: "^6.2.0", postcss: "^8.4.0" },
      },
    },
  };
  const { dir, eco } = project(lock);
  const ws = new Workspace(dir, [eco], loadConfig());
  ws.versionCache.set("npm:vite", Promise.resolve(["6.4.6", "7.0.0"]));
  ws.versionCache.set(
    "npm:postcss",
    Promise.resolve(["8.5.2", "8.5.10", "8.5.35"]),
  );
  await assert.rejects(
    ws.override_package({
      package: "vite",
      version: "7.0.0",
      ecosystem: ".",
      from: "6.4.6",
    }),
    /@angular\/build@19\.2\.14 exige vite@\^6\.2\.0/,
  );
  assert.deepEqual(
    JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")),
    PKG,
    "rien n'a été écrit",
  );

  fakeRuns(eco, [""]);
  const msg = await ws.override_package({
    package: "postcss",
    version: "8.5.10",
    ecosystem: ".",
    from: "8.5.2",
  });
  assert.match(msg, /^OK/);
  const pkg = JSON.parse(
    fs.readFileSync(path.join(dir, "package.json"), "utf8"),
  );
  assert.equal(
    pkg.overrides.postcss,
    "^8.5.10",
    "plage « ^ » : la copie de premier niveau déjà plus récente n'est pas rétrogradée",
  );
});
