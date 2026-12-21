import test from "node:test";
import assert from "node:assert/strict";
import {
  describeResidual,
  evaluateGuards,
  splitRemaining,
} from "../src/guard.js";

const eco = { osv: "npm" };
const same = (_e, a, b) => a === b;
const adv = (...ids) => ids.map((id) => ({ id }));
const prob = (package_, installed, ids, severity = "high") => ({
  where: ".",
  eco,
  package: package_,
  installed,
  severity,
  advisories: adv(...ids),
});

test("une faille indirecte en recul ne bloque plus : elle est signalée comme résiduelle", () => {
  const initial = [
    prob("tar", "6.2.1", ["A", "B", "C"], "critical"),
    prob("glob", "7.2.3", ["X", "Y"], "moderate"),
  ];
  const fresh = [
    prob("tar", "7.5.24", ["B", "C"]),
    prob("glob", "7.2.3", ["Y"]),
  ];
  const { blocking, residual } = splitRemaining(
    fresh,
    initial,
    same,
    () => false,
  );
  assert.deepEqual(blocking, []);
  assert.equal(residual.length, 2);
  assert.equal(
    describeResidual(residual[0]),
    "tar 6.2.1 → 7.5.24 (3 → 2 avis)",
  );
});

test("un paquet ciblé resté tel quel bloque toujours", () => {
  const initial = [prob("@angular/core", "19.2.25", ["A", "B"])];
  const fresh = [prob("@angular/core", "19.2.25", ["A", "B"])];
  const { blocking } = splitRemaining(
    fresh,
    initial,
    same,
    (f) => f.package === "@angular/core",
  );
  assert.equal(blocking.length, 1);
});

test("une faille grave nouvelle (absente au départ) bloque, une faible non", () => {
  const { blocking, residual } = splitRemaining(
    [
      prob("nouveau", "1.0.0", ["Z"], "critical"),
      prob("petit", "1.0.0", ["W"], "low"),
    ],
    [],
    same,
  );
  assert.deepEqual(
    blocking.map((f) => f.package),
    ["nouveau"],
  );
  assert.deepEqual(
    residual.map((f) => f.package),
    ["petit"],
  );
});

test("garde-fous : targets_fixed passe avec des résiduelles et les détaille", () => {
  const files = new Map([["package.json", '{\n  "name": "x"\n}\n']]);
  const residual = [
    {
      ...prob("tar", "7.5.24", ["B", "C"]),
      was: { installed: "6.2.1", advisories: 3 },
    },
  ];
  const g = evaluateGuards({
    before: files,
    after: files,
    baseline: {},
    checkResults: {},
    residual,
  });
  assert.equal(g.checks.targets_fixed.ok, true);
  assert.match(
    g.checks.targets_fixed.detail,
    /résiduelle.*tar 6\.2\.1 → 7\.5\.24 \(3 → 2 avis\)/,
  );
  assert.equal(g.ok, true);
});
