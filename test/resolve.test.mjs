// Tests construits à partir des vraies erreurs npm du projet countdown_new_year_website.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { callSignature, validatePlan } from "../src/agents.js";
import { loadConfig } from "../src/config.js";
import { detectEcosystems } from "../src/ecosystems.js";
import { describeArgs, resultLine } from "../src/pipeline.js";
import {
  describeConflict,
  familyOf,
  parseEresolve,
  proposeFix,
} from "../src/resolve.js";

// --- erreurs réelles (sorties npm copiées telles quelles)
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
npm error   dev @angular/build@"^22.0.4" from the root project
npm error
npm error Conflicting peer dependency: typescript@6.0.3
npm error node_modules/typescript
npm error   peer typescript@">=6.0 <6.1" from @angular/build@22.0.4`;

const ERR_ANGULAR_CORE = `npm error code ERESOLVE
npm error ERESOLVE could not resolve
npm error
npm error While resolving: @angular/common@22.1.1
npm error Found: @angular/core@22.1.0
npm error node_modules/@angular/core
npm error   @angular/core@"^22.1.0" from the root project
npm error   peerOptional @angular/core@"^22.0.0" from @angular/build@22.0.4
npm error   node_modules/@angular/build
npm error     dev @angular/build@"^22.0.4" from the root project
npm error
npm error Could not resolve dependency:
npm error peer @angular/core@"22.1.1" from @angular/common@22.1.1
npm error node_modules/@angular/common
npm error   @angular/common@"^22.1.1" from the root project
npm error
npm error Conflicting peer dependency: @angular/core@22.1.1
npm error node_modules/@angular/core
npm error   peer @angular/core@"22.1.1" from @angular/common@22.1.1
npm error   node_modules/@angular/common
npm error     @angular/common@"^22.1.1" from the root project`;

// conflit suivant probable (bibliothèque tierce restée sur Angular 21)
const ERR_QRCODE = `npm error code ERESOLVE
npm error ERESOLVE could not resolve
npm error While resolving: angularx-qrcode@21.0.5
npm error Found: @angular/core@22.3.4
npm error node_modules/@angular/core
npm error   @angular/core@"~22.3.4" from the root project
npm error Could not resolve dependency:
npm error peer @angular/core@"^21.0.0" from angularx-qrcode@21.0.5`;

// --- package.json du projet (après les deux corrections manuelles de l'utilisateur)
const PKG = {
  name: "countdown-new-year-website",
  scripts: { build: "ng build", test: "ng test" },
  dependencies: {
    "@angular/common": "^22.1.1",
    "@angular/compiler": "^22.1.1",
    "@angular/core": "^22.1.0",
    "@angular/forms": "^22.0.3",
    "@angular/platform-browser": "^22.0.3",
    "@angular/router": "^22.2.1",
    "angularx-qrcode": "^21.0.5",
    rxjs: "~7.8.0",
  },
  devDependencies: {
    "@angular/build": "^22.0.4",
    "@angular/cli": "^22.0.4",
    "@angular/compiler-cli": "^22.1.1",
    typescript: "~6.0.0",
  },
};

// --- registre simulé
const vers = (list, peer = {}) => ({
  versions: Object.fromEntries(
    list.map((v) => [v, { peerDependencies: peer[v] || {} }]),
  ),
});
const FW = [
  "22.0.3",
  "22.1.0",
  "22.1.1",
  "22.2.1",
  "22.3.3",
  "22.3.4",
  "23.0.0-next.1",
];
const REGISTRY = {
  "@angular/core": vers(FW),
  "@angular/common": vers(FW),
  "@angular/compiler": vers(FW),
  "@angular/forms": vers(FW),
  "@angular/platform-browser": vers(FW),
  "@angular/router": vers(FW),
  "@angular/compiler-cli": vers(FW),
  "@angular/build": vers(["22.0.4", "22.3.1", "22.3.2"]),
  "@angular/cli": vers(["20.3.22", "22.0.4", "22.3.2"]),
  typescript: vers(["5.8.3", "6.0.2", "6.0.3", "6.1.0", "7.1.2"]),
  "angularx-qrcode": vers(["21.0.5", "22.0.1"], {
    "21.0.5": { "@angular/core": "^21.0.0" },
    "22.0.1": { "@angular/core": ">=22.0.0 <23.0.0" },
  }),
};
const meta = async (name) => REGISTRY[name] || null;
const toObj = (changes) =>
  Object.fromEntries(changes.map((c) => [c.name, c.spec]));

test("ERESOLVE : lecture structurée des vraies erreurs", () => {
  const a = parseEresolve(ERR_TYPESCRIPT);
  assert.deepEqual(a.found, { name: "typescript", version: "5.8.3" });
  assert.equal(a.requirement.name, "typescript");
  assert.equal(a.requirement.range, ">=6.0 <6.1");
  assert.deepEqual(a.requirement.from, {
    name: "@angular/build",
    version: "22.0.4",
  });
  assert.match(
    describeConflict(a),
    /@angular\/build@22\.0\.4 exige typescript@>=6\.0 <6\.1, mais typescript@5\.8\.3 installé/,
  );

  const b = parseEresolve(ERR_ANGULAR_CORE);
  assert.deepEqual(b.whileResolving, {
    name: "@angular/common",
    version: "22.1.1",
  });
  assert.equal(b.requirement.name, "@angular/core");
  assert.equal(b.requirement.range, "22.1.1");
  assert.deepEqual(b.conflicting, { name: "@angular/core", version: "22.1.1" });
  assert.equal(parseEresolve("npm error code E404"), null);
});

test("familles : @angular/* alignés, cdk/material à part", () => {
  assert.equal(familyOf("@angular/core").id, "angular");
  assert.equal(familyOf("@angular/cli").id, "angular");
  assert.equal(familyOf("@angular/cdk"), null);
  assert.equal(familyOf("@angular/material"), null);
  assert.equal(familyOf("typescript"), null);
});

test("réparation : dépendance paire hors plage (typescript exigé par @angular/build)", async () => {
  const pkg = structuredClone(PKG);
  pkg.devDependencies.typescript = "~5.8.2";
  const changes = toObj(
    await proposeFix(parseEresolve(ERR_TYPESCRIPT), { pkg, meta }),
  );
  assert.deepEqual(changes, { typescript: "~6.0.3" });
});

test("réparation : famille Angular désalignée → tout aligné sur 22.3 en une fois", async () => {
  const changes = toObj(
    await proposeFix(parseEresolve(ERR_ANGULAR_CORE), { pkg: PKG, meta }),
  );
  assert.deepEqual(changes, {
    "@angular/common": "~22.3.4",
    "@angular/compiler": "~22.3.4",
    "@angular/core": "~22.3.4",
    "@angular/forms": "~22.3.4",
    "@angular/platform-browser": "~22.3.4",
    "@angular/router": "~22.3.4",
    "@angular/build": "~22.3.2",
    "@angular/cli": "~22.3.2",
    "@angular/compiler-cli": "~22.3.4",
  });
});

test("réparation : bibliothèque tierce trop ancienne → montée vers une version compatible", async () => {
  const pkg = structuredClone(PKG);
  for (const s of ["dependencies", "devDependencies"])
    for (const n of Object.keys(pkg[s]))
      if (familyOf(n))
        pkg[s][n] =
          n === "@angular/cli" || n === "@angular/build"
            ? "~22.3.2"
            : "~22.3.4";
  const changes = toObj(
    await proposeFix(parseEresolve(ERR_QRCODE), { pkg, meta }),
  );
  assert.deepEqual(changes, { "angularx-qrcode": "^22.0.1" });
});

const tmpProject = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bumpr-resolve-"));
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify(PKG, null, 2) + "\n",
  );
  fs.writeFileSync(
    path.join(dir, "package-lock.json"),
    '{"lockfileVersion":3}\n',
  );
  return dir;
};
const fakeRuns = (eco, outputs) => {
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
};

test("repairInstall : conflits successifs résolus, package.json mis à jour", async () => {
  const dir = tmpProject();
  const [eco] = detectEcosystems(dir, loadConfig());
  const calls = fakeRuns(eco, [ERR_ANGULAR_CORE, ERR_QRCODE, ""]);
  const progress = [];
  const res = await eco.repairInstall({
    meta,
    onProgress: (s) => progress.push(s),
  });
  assert.equal(res.ok, true);
  assert.equal(calls.length, 3, "une installation par tour");
  const pkg = JSON.parse(
    fs.readFileSync(path.join(dir, "package.json"), "utf8"),
  );
  assert.equal(pkg.dependencies["@angular/core"], "~22.3.4");
  assert.equal(pkg.devDependencies["@angular/cli"], "~22.3.2");
  assert.equal(pkg.dependencies["angularx-qrcode"], "^22.0.1");
  assert.equal(pkg.dependencies.rxjs, "~7.8.0", "paquets hors conflit intacts");
  assert.ok(progress.some((p) => /exige @angular\/core@22\.1\.1/.test(p)));
});

test("repairInstall : échec → verrou régénéré en dernier recours, puis tout remis en l’état", async () => {
  const dir = tmpProject();
  const [eco] = detectEcosystems(dir, loadConfig());
  const npmFail = "npm error code E404\nnpm error 404 Not Found";
  // ERESOLVE, puis un conflit sans solution sûre (même changement), puis échec après régénération
  const calls = fakeRuns(eco, [ERR_ANGULAR_CORE, ERR_ANGULAR_CORE, npmFail]);
  const res = await eco.repairInstall({ meta });
  assert.equal(res.ok, false);
  assert.equal(calls.length, 3);
  assert.deepEqual(
    JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")),
    PKG,
  );
  assert.equal(
    fs.readFileSync(path.join(dir, "package-lock.json"), "utf8"),
    '{"lockfileVersion":3}\n',
  );
});

test("plan : refuse la version du paquet parent et les descentes, une montée du parent couvre tout", () => {
  const base = { kind: "vuln", where: ".", fixAvailable: true, advisories: [] };
  const problems = [
    {
      ...base,
      id: "u1",
      package: "zod",
      installed: "4.1.13",
      fixVia: { package: "@angular/cli", version: "22.3.2" },
      candidates: ["22.3.2"],
    },
    {
      ...base,
      id: "u2",
      package: "semver",
      installed: "7.7.2",
      fixVia: { package: "@angular/cli", version: "22.3.2" },
      candidates: ["22.3.2"],
    },
    {
      ...base,
      id: "u3",
      package: "glob",
      installed: "7.2.3",
      minFix: "13.0.7",
      candidates: ["13.0.7"],
    },
  ];
  const bad = validatePlan(
    {
      steps: [
        {
          ecosystem: ".",
          package: "zod",
          action: "upgrade",
          target_version: "22.3.2",
          reason: "",
        },
        {
          ecosystem: ".",
          package: "glob",
          action: "upgrade",
          target_version: "0.3.8",
          reason: "",
        },
      ],
    },
    problems,
  );
  assert.ok(bad.some((e) => /zod se corrige via @angular\/cli/.test(e)));
  assert.ok(bad.some((e) => /glob@0\.3\.8 n'est pas une montée/.test(e)));
  const good = validatePlan(
    {
      steps: [
        {
          ecosystem: ".",
          package: "@angular/cli",
          action: "upgrade",
          target_version: "22.3.2",
          reason: "",
        },
        {
          ecosystem: ".",
          package: "glob",
          action: "upgrade",
          target_version: "13.0.7",
          reason: "",
        },
      ],
    },
    problems,
  );
  assert.deepEqual(good, []);
});

test("anti-boucle : signature indépendante de l’ordre, des préfixes et du nom d’écosystème", () => {
  assert.equal(
    callSignature("upgrade_package", {
      version: "^6.0.3",
      package: "typescript",
      ecosystem: "npm",
    }),
    callSignature("upgrade_package", {
      package: "typescript",
      ecosystem: "Node.js · npm",
      version: "6.0.3",
    }),
  );
  assert.equal(
    callSignature("upgrade_packages", {
      packages: "@angular/core@~22.3.4, typescript@6.0.3",
    }),
    callSignature("upgrade_packages", {
      packages: "typescript@6.0.3,@angular/core@22.3.4",
    }),
  );
  assert.notEqual(
    callSignature("upgrade_package", { package: "a", version: "1.0.0" }),
    callSignature("upgrade_package", { package: "a", version: "1.0.1" }),
  );
});

test("affichage : arguments dans un ordre stable, cause npm sur un échec", () => {
  assert.equal(
    describeArgs({
      version: "22.1.1",
      ecosystem: "npm",
      package: "@angular/common",
    }),
    "@angular/common@22.1.1",
  );
  assert.equal(
    resultLine("OK : typescript 5.8.3 -> 6.0.3"),
    "✔ OK : typescript 5.8.3 -> 6.0.3",
  );
  assert.match(
    resultLine(
      `ÉCHEC : @angular/core ? -> 22.1.1 (Node.js · npm).\n${ERR_ANGULAR_CORE}`,
    ),
    /^✘ ÉCHEC .* — peer @angular\/core@"22\.1\.1" from @angular\/common@22\.1\.1/,
  );
});
