import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { parseArgs } from "../src/cli.js";
import { loadConfig } from "../src/config.js";
import { detectEcosystems } from "../src/ecosystems.js";
import {
  dlxArgv,
  execArgv,
  expoSdkVersion,
  nativeDirsStatus,
  satisfiesRange,
} from "../src/expo.js";

const tmp = (files) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bumpr-expo-"));
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), content);
  }
  return dir;
};

const expoPkg = (extra = {}) =>
  JSON.stringify({
    name: "app",
    scripts: { test: "jest --watchAll" },
    dependencies: {
      expo: "~52.0.11",
      react: "18.3.1",
      "react-native": "0.76.3",
      "expo-camera": "~16.0.7",
    },
    devDependencies: { typescript: "~5.3.3" },
    ...extra,
  });

test("expo : plages semver", () => {
  assert.ok(satisfiesRange("16.0.9", "~16.0.7"));
  assert.ok(!satisfiesRange("16.1.0", "~16.0.7"));
  assert.ok(satisfiesRange("2.9.0", "^2.4.0"));
  assert.ok(!satisfiesRange("3.0.0", "^2.4.0"));
  assert.ok(
    satisfiesRange("0.2.5", "^0.2.1") && !satisfiesRange("0.3.0", "^0.2.1"),
  );
  assert.ok(
    satisfiesRange("0.76.3", "0.76.3") && !satisfiesRange("0.76.4", "0.76.3"),
  );
  assert.ok(
    satisfiesRange("1.2.9", "1.2.x") && !satisfiesRange("1.3.0", "1.2.x"),
  );
  assert.ok(
    satisfiesRange("5.0.0", ">=4.0.0 <6") &&
      !satisfiesRange("6.0.0", ">=4.0.0 <6.0.0"),
  );
  assert.ok(satisfiesRange("3.1.0", "^2.0.0 || ^3.0.0"));
  assert.ok(satisfiesRange("1.0.0", "*"));
});

test("expo : commandes selon le gestionnaire", () => {
  assert.deepEqual(execArgv("npm", "expo", ["install", "--check"]), [
    "npx",
    "--no-install",
    "expo",
    "install",
    "--check",
  ]);
  assert.deepEqual(execArgv("pnpm", "tsc", ["--noEmit"]), [
    "pnpm",
    "exec",
    "tsc",
    "--noEmit",
  ]);
  assert.deepEqual(dlxArgv("bun", "expo-doctor"), ["bunx", "expo-doctor"]);
});

test("expo : détection, SDK, dossiers natifs générés ignorés", () => {
  const dir = tmp({
    "package.json": expoPkg(),
    "package-lock.json": "{}",
    "tsconfig.json": "{}",
    ".gitignore": "node_modules\n/android\n/ios\n",
    "android/build.gradle": "// généré",
    "ios/Podfile": "# généré",
  });
  assert.equal(expoSdkVersion(dir), 52);
  assert.deepEqual(nativeDirsStatus(dir), {
    android: "générés",
    ios: "générés",
  });
  const ecos = detectEcosystems(dir, loadConfig());
  assert.equal(
    ecos.length,
    1,
    `écosystèmes : ${ecos.map((e) => e.label).join(", ")}`,
  );
  const [e] = ecos;
  assert.equal(e.id, "expo");
  assert.match(e.label, /^Expo SDK 52 · npm$/);
  const names = e.checks().map((c) => c.name);
  assert.deepEqual(names, [
    "install",
    "expo-deps",
    "expo-doctor",
    "typecheck",
    "test",
  ]);
  assert.ok(e.notes.some((n) => /android\/ généré/.test(n)));
  const testChk = e.checks().find((c) => c.name === "test");
  assert.ok(testChk.argv.includes("--watchAll=false"));
});

test("expo : options --no-expo-doctor et --expo-export", () => {
  const dir = tmp({ "package.json": expoPkg(), "package-lock.json": "{}" });
  const [e] = detectEcosystems(
    dir,
    loadConfig({ expoDoctor: false, expoExport: "web" }),
  );
  const names = e.checks().map((c) => c.name);
  assert.ok(!names.includes("expo-doctor") && names.includes("export"));
  assert.ok(
    e
      .checks()
      .find((c) => c.name === "export")
      .argv.includes("web"),
  );
  const o = parseArgs([
    "--expo-sdk-upgrade",
    "--no-expo-doctor",
    "--expo-export",
    "android",
  ]);
  assert.equal(o.flags.expoSdkUpgrade, true);
  assert.equal(o.flags.expoDoctor, false);
  assert.equal(o.flags.expoExport, "android");
  assert.throws(() => parseArgs(["--expo-export", "windows"]));
});

test("expo : montées refusées hors SDK (aucune commande lancée)", async () => {
  const dir = tmp({
    "package.json": expoPkg(),
    "package-lock.json": "{}",
    "node_modules/expo/package.json": JSON.stringify({ version: "52.0.11" }),
    "node_modules/expo/bundledNativeModules.json": JSON.stringify({
      "expo-camera": "~16.0.7",
      react: "18.3.1",
    }),
  });
  const [e] = detectEcosystems(dir, loadConfig());
  const camera = await e.upgrade("expo-camera", "17.0.0");
  assert.equal(camera.code, 1);
  assert.match(camera.output, /SDK Expo 52 impose expo-camera@~16\.0\.7/);
  const sdk = await e.upgrade("expo", "53.0.0");
  assert.equal(sdk.code, 1);
  assert.match(sdk.output, /--expo-sdk-upgrade/);
});

test("node classique : un projet sans expo reste « Node.js »", () => {
  const dir = tmp({
    "package.json": JSON.stringify({
      name: "x",
      dependencies: { react: "18.3.1" },
    }),
  });
  const [e] = detectEcosystems(dir, loadConfig());
  assert.match(e.label, /^Node\.js/);
});
