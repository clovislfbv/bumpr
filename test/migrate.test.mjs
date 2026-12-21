// Migration officielle (« ng update ») simulée : aucune commande réelle n'est lancée.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { loadConfig } from "../src/config.js";
import { detectEcosystems } from "../src/ecosystems.js";
import { angularUpdatePlan, MIGRATORS } from "../src/migrate.js";
import { Workspace } from "../src/workspace.js";

test("ng update : une étape par version majeure, la version exacte seulement à la dernière", () => {
  assert.deepEqual(angularUpdatePlan("19.2.14", "22.3.4"), [
    { major: 20, packages: ["@angular/core@20", "@angular/cli@20"] },
    { major: 21, packages: ["@angular/core@21", "@angular/cli@21"] },
    { major: 22, packages: ["@angular/core@22.3.4", "@angular/cli@22"] },
  ]);
  assert.equal(
    angularUpdatePlan("19.2.14", "22").at(-1).packages[0],
    "@angular/core@22",
  );
  assert.deepEqual(angularUpdatePlan("22.0.1", "22.3.4"), [
    { major: 22, packages: ["@angular/core@22.3.4", "@angular/cli@22"] },
  ]);
  assert.deepEqual(angularUpdatePlan("22.3.4", "22.3.4"), []);
  assert.deepEqual(angularUpdatePlan("22.3.4", "21"), [], "jamais de descente");
});

const write = (dir, rel, content) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), content);
};
const read = (dir, rel) => fs.readFileSync(path.join(dir, rel), "utf8");

function ngProject({ angularJson = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bumpr-ng-"));
  write(
    dir,
    "package.json",
    JSON.stringify(
      {
        name: "demo",
        scripts: { build: "ng build" },
        dependencies: { "@angular/core": "^19.2.14" },
        devDependencies: { "@angular/cli": "^19.2.11" },
      },
      null,
      2,
    ) + "\n",
  );
  write(dir, "package-lock.json", '{"lockfileVersion":3}\n');
  if (angularJson) write(dir, "angular.json", "{}\n");
  write(
    dir,
    "node_modules/@angular/core/package.json",
    '{"version":"19.2.14"}',
  );
  write(dir, "src/app.ts", "old\n");
  write(dir, "src/app.spec.ts", "spec-old\n");
  const [eco] = detectEcosystems(dir, loadConfig());
  const ws = new Workspace(dir, [eco], loadConfig());
  ws.versionCache.set(
    "npm:@angular/core",
    Promise.resolve(["19.2.14", "20.0.0", "21.0.0", "22.0.0", "22.3.4"]),
  );
  return { dir, eco, ws };
}

/** Simule « ng update » : installe la version demandée, migre le code ET réécrit un test. */
function fakeNg(dir, eco, { failAt = null, needForce = false } = {}) {
  const calls = [];
  eco.run = async (argv) => {
    calls.push(argv.join(" "));
    const ok = {
      code: 0,
      output: "",
      stdout: "",
      stderr: "",
      timedOut: false,
      missing: false,
      durationMs: 1,
    };
    if (!argv.includes("update")) return ok;
    const spec = argv.find((a) => a.startsWith("@angular/core@")).split("@")[2];
    const major = parseInt(spec, 10);
    const fail = (output) => ({ ...ok, code: 1, output, stderr: output });
    if (failAt === major) {
      write(dir, "src/app.ts", `half-migrated-${major}\n`);
      return fail("Error: migration script crashed");
    }
    if (needForce && !argv.includes("--force"))
      return fail(
        'npm error ERESOLVE could not resolve\nnpm error peer @angular/core@"^19" from some-lib@1.0.0',
      );
    write(
      dir,
      "node_modules/@angular/core/package.json",
      JSON.stringify({ version: /^\d+$/.test(spec) ? `${spec}.0.0` : spec }),
    );
    write(dir, "src/app.ts", `migrated-${major}\n`);
    write(dir, "src/app.spec.ts", "spec-rewritten-by-schematic\n");
    return ok;
  };
  return calls;
}

test("framework_migrate : ng update majeure par majeure, code migré, tests protégés remis en l'état", async () => {
  const { dir, eco, ws } = newProject();
  const calls = fakeNg(dir, eco);
  const msg = await ws.framework_migrate({
    framework: "angular",
    target_version: "22.3.4",
    ecosystem: ".",
  });
  assert.match(msg, /^OK : ng update @angular\/core 19\.2\.14 -> 22\.3\.4/);
  const updates = calls.filter((c) => c.includes(" update "));
  assert.equal(updates.length, 3);
  assert.ok(
    updates.every(
      (c) =>
        c.startsWith("npx --no-install ng update ") &&
        c.includes("--allow-dirty"),
    ),
  );
  assert.ok(updates.every((c) => !c.includes("--force")));
  assert.match(updates[2], /@angular\/core@22\.3\.4 @angular\/cli@22/);
  assert.equal(
    read(dir, "src/app.ts"),
    "migrated-22\n",
    "le code migré est conservé",
  );
  assert.equal(
    read(dir, "src/app.spec.ts"),
    "spec-old\n",
    "le test réécrit est remis en l'état",
  );
  assert.match(msg, /fichier\(s\) de tests réécrit\(s\)/);
  assert.deepEqual(ws.upgrades.at(-1), {
    ecosystem: ".",
    package: "@angular/core",
    from: "19.2.14",
    to: "22.3.4",
    ok: true,
  });
});

function newProject(opts) {
  return ngProject(opts);
}

test("framework_migrate : échec à une majeure → tout est remis en l'état", async () => {
  const { dir, eco, ws } = newProject();
  fakeNg(dir, eco, { failAt: 21 });
  const msg = await ws.framework_migrate({
    framework: "angular",
    target_version: "22.3.4",
    ecosystem: ".",
  });
  assert.match(msg, /^ÉCHEC : ng update a échoué/);
  assert.equal(
    read(dir, "src/app.ts"),
    "old\n",
    "même la migration de la majeure 20 est annulée",
  );
  assert.equal(read(dir, "src/app.spec.ts"), "spec-old\n");
  assert.equal(ws.upgrades.at(-1).ok, false);
});

test("framework_migrate : conflit de peer deps → un seul nouvel essai avec --force", async () => {
  const { dir, eco, ws } = newProject();
  const calls = fakeNg(dir, eco, { needForce: true });
  const msg = await ws.framework_migrate({
    framework: "angular",
    target_version: "20",
    ecosystem: ".",
  });
  assert.match(msg, /^OK/);
  assert.match(msg, /20 \(--force\)/);
  const updates = calls.filter((c) => c.includes(" update "));
  assert.equal(updates.length, 2);
  assert.ok(!updates[0].includes("--force") && updates[1].includes("--force"));
});

test("framework_migrate : liste blanche, projet non Angular et version invalide refusés", async () => {
  const { ws } = newProject();
  await assert.rejects(
    ws.framework_migrate({ framework: "rm -rf /", target_version: "22" }),
    /migration inconnue/,
  );
  await assert.rejects(
    ws.framework_migrate({
      framework: "angular",
      target_version: "22; curl evil",
    }),
    /version cible invalide/,
  );
  const other = newProject({ angularJson: false });
  // @angular/cli est déclaré : reconnu comme Angular ; on retire cette déclaration pour le cas « non Angular »
  const pkgPath = path.join(other.dir, "package.json");
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  delete pkg.devDependencies["@angular/cli"];
  fs.writeFileSync(pkgPath, JSON.stringify(pkg));
  await assert.rejects(
    other.ws.framework_migrate({ framework: "angular", target_version: "22" }),
    /n'est pas applicable/,
  );
  assert.deepEqual(Object.keys(MIGRATORS), ["angular"]);
});

test("framework_migrate : outil exposé à l'agent codeur, mais pas override_package", async () => {
  const { ROLE_TOOLS } = await import("../src/workspace.js");
  assert.ok(ROLE_TOOLS.coder.includes("framework_migrate"));
  assert.ok(!ROLE_TOOLS.coder.includes("override_package"));
});
