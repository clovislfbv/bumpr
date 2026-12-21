// Cas découverts en essayant la réparation sur le vrai projet (plages npm sans espace, verrou périmé).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { loadConfig } from "../src/config.js";
import { detectEcosystems } from "../src/ecosystems.js";
import { satisfiesRange } from "../src/expo.js";

test("plages npm écrites sans espace ou avec espaces après l’opérateur", () => {
  assert.ok(satisfiesRange("22.3.4", ">=22.0.0<23.0.0"));
  assert.ok(!satisfiesRange("23.0.0", ">=22.0.0<23.0.0"));
  assert.ok(!satisfiesRange("21.9.0", ">=22.0.0<23.0.0"));
  assert.ok(satisfiesRange("6.0.3", ">= 6.0 < 6.1"));
  assert.ok(!satisfiesRange("6.1.0", ">=6.0 <6.1"));
  assert.ok(satisfiesRange("1.5.0", "1.2.3 - 2.0.0"));
});

test("repairInstall : un verrou périmé masque le vrai conflit, relu après régénération", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bumpr-stale-"));
  const pkg = {
    name: "x",
    dependencies: { "@angular/core": "~22.3.4", "angularx-qrcode": "^21.0.5" },
  };
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify(pkg, null, 2) + "\n",
  );
  fs.writeFileSync(
    path.join(dir, "package-lock.json"),
    '{"lockfileVersion":3}\n',
  );
  const [eco] = detectEcosystems(dir, loadConfig());
  const staleLock = `npm error code ERESOLVE
npm error While resolving: @angular/core@22.3.4
npm error Found: @angular/core@22.1.0
npm error node_modules/@angular/core
npm error   @angular/core@"~22.3.4" from the root project
npm error Could not resolve dependency:
npm error   @angular/core@"~22.3.4" from the root project`;
  const realConflict = `npm error code ERESOLVE
npm error While resolving: countdown@0.0.0
npm error Found: @angular/core@22.3.4
npm error node_modules/@angular/core
npm error   @angular/core@"~22.3.4" from the root project
npm error Could not resolve dependency:
npm error peer @angular/core@"^21.0.0" from angularx-qrcode@21.0.5
npm error node_modules/angularx-qrcode
npm error   angularx-qrcode@"^21.0.5" from the root project`;
  const outputs = [staleLock, realConflict, ""];
  eco.run = async () => {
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
  const meta = async (n) =>
    n === "angularx-qrcode"
      ? {
          versions: {
            "21.0.5": { peerDependencies: { "@angular/core": "^21.0.0" } },
            "22.0.1": {
              peerDependencies: { "@angular/core": ">=22.0.0<23.0.0" },
            },
          },
        }
      : n === "@angular/core"
        ? { versions: { "22.3.4": { peerDependencies: {} } } }
        : null;
  const res = await eco.repairInstall({ meta });
  assert.equal(res.ok, true);
  assert.equal(res.regenerated, true);
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"))
      .dependencies["angularx-qrcode"],
    "^22.0.1",
  );
});
