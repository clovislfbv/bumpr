import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { candidateVersions, fallbackPlan, validatePlan } from '../src/agents.js';
import { parseArgs } from '../src/cli.js';
import { loadConfig, normalizeHost } from '../src/config.js';
import { bumpGemfile, bumpGradle, bumpPom, bumpPyproject, bumpRequirement, detectEcosystems, parseNpmAudit } from '../src/ecosystems.js';
import { diffSnapshots, evaluateGuards, findDangerous } from '../src/guard.js';
import { extractJson } from '../src/llm.js';
import { looksDependencyRelated, missingRelativeModules } from '../src/pipeline.js';
import { osvFixedVersions } from '../src/registry.js';
import { compareVersions, isMajorBump, isPrerelease, minFixFromRange, sortVersions } from '../src/versions.js';
import { isTestPath, Workspace } from '../src/workspace.js';

const tmp = (files) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bumpr-test-'));
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), content);
  }
  return dir;
};

test('versions : comparaison tolérante multi-écosystèmes', () => {
  assert.equal(compareVersions('1.10.0', '1.9.9'), 1);
  assert.equal(compareVersions('v1.2.3', '1.2.3'), 0);
  assert.equal(compareVersions('2.0.0rc1', '2.0.0'), -1);
  assert.equal(compareVersions('2.0.0-beta.1', '2.0.0'), -1);
  assert.ok(isPrerelease('3.0.0a1') && isPrerelease('1.0.0-rc.2') && !isPrerelease('1.0.0.post1'));
  assert.deepEqual(sortVersions(['1.2.10', '1.2.9', '1.10.0']), ['1.2.9', '1.2.10', '1.10.0']);
  assert.ok(isMajorBump('1.9.0', '2.0.0') && isMajorBump('0.3.1', '0.4.0') && !isMajorBump('1.2.0', '1.9.0'));
  assert.equal(minFixFromRange({ vulnerable: '>=1.0.0 <1.2.6' }, '1.2.0'), '1.2.6');
  assert.equal(minFixFromRange({ patched: '>=4.17.21' }, '4.17.20'), '4.17.21');
});

test('requirements.txt / pyproject : montée en place, dépendance indirecte ajoutée', () => {
  const req = 'flask==2.0.1\nrequests>=2.20  # http\nrequests-oauthlib==1.0\n';
  assert.match(bumpRequirement(req, 'requests', '2.32.0').text, /^requests>=2\.32\.0 {2}# http$/m);
  assert.match(bumpRequirement(req, 'flask', '2.3.3').text, /^flask==2\.3\.3$/m);
  assert.match(bumpRequirement(req, 'requests', '2.32.0').text, /^requests-oauthlib==1\.0$/m, 'ne touche pas un paquet au nom proche');
  const added = bumpRequirement(req, 'urllib3', '2.2.2');
  assert.ok(added.added && /urllib3>=2\.2\.2/.test(added.text));
  const py = '[project]\ndependencies = [\n  "Jinja2>=3.0",\n  "pydantic==1.10.2",\n]\n';
  assert.match(bumpPyproject(py, 'jinja2', '3.1.4').text, /"Jinja2>=3\.1\.4"/);
  assert.match(bumpPyproject(py, 'pydantic', '2.7.0').text, /"pydantic==2\.7\.0"/);
});

test('pom.xml, gradle, Gemfile : édition de version', () => {
  const pom = `<properties><jackson.version>2.9.0</jackson.version></properties>
<dependency><groupId>com.fasterxml.jackson.core</groupId><artifactId>jackson-databind</artifactId><version>\${jackson.version}</version></dependency>
<dependency><groupId>junit</groupId><artifactId>junit</artifactId><version>4.12</version></dependency>`;
  assert.match(bumpPom(pom, 'com.fasterxml.jackson.core:jackson-databind', '2.17.1').text, /<jackson\.version>2\.17\.1</);
  assert.match(bumpPom(pom, 'junit:junit', '4.13.2').text, /<version>4\.13\.2<\/version>/);
  assert.match(bumpGradle(`implementation 'org.yaml:snakeyaml:1.30'`, 'org.yaml:snakeyaml', '2.2').text, /snakeyaml:2\.2'/);
  assert.match(bumpGemfile(`gem 'rack', '~> 2.0'\n`, 'rack', '2.2.8').text, /gem 'rack', ">= 2\.2\.8"/);
});

test('détection : monorepo front Node + back Python, dossiers ignorés', () => {
  const dir = tmp({
    'frontend/package.json': '{"name":"f","scripts":{"test":"vitest run","build":"vite build"}}',
    'backend/requirements.txt': 'flask==2.0.1\n',
    'backend/tests/test_app.py': 'def test_x(): pass\n',
    'node_modules/x/package.json': '{}',
    'examples/demo/Cargo.toml': '[package]\nname="d"\n',
  });
  const ecos = detectEcosystems(dir, loadConfig());
  assert.deepEqual(ecos.map((e) => `${e.where}:${e.id}`).sort(), ['backend:pip', 'frontend:npm']);
  const front = ecos.find((e) => e.where === 'frontend');
  assert.deepEqual(
    front.checks().map((c) => c.name),
    ['install', 'build', 'test'],
  );
});

test('npm audit : découvertes, correctif via un paquet parent', () => {
  const data = {
    vulnerabilities: {
      minimist: {
        name: 'minimist',
        severity: 'critical',
        isDirect: false,
        via: [{ source: 1, title: 'Prototype Pollution', url: 'https://github.com/advisories/GHSA-xvch-5gv4-984h', severity: 'critical', range: '<1.2.6' }],
        fixAvailable: { name: 'mkdirp', version: '1.0.4', isSemVerMajor: true },
      },
      mkdirp: { name: 'mkdirp', severity: 'critical', isDirect: true, via: ['minimist'], fixAvailable: true },
    },
  };
  const f = parseNpmAudit(data, { packages: { 'node_modules/minimist': { version: '1.2.0' } } });
  assert.equal(f.length, 1);
  assert.equal(f[0].minFix, '1.2.6');
  assert.deepEqual(f[0].fixVia, { package: 'mkdirp', version: '1.0.4', major: true });
});

test('OSV : versions corrigées filtrées par paquet', () => {
  const vuln = {
    affected: [
      { package: { ecosystem: 'PyPI', name: 'Jinja2' }, ranges: [{ type: 'ECOSYSTEM', events: [{ introduced: '0' }, { fixed: '3.1.4' }] }] },
      { package: { ecosystem: 'PyPI', name: 'other' }, ranges: [{ type: 'ECOSYSTEM', events: [{ fixed: '9' }] }] },
    ],
  };
  assert.deepEqual(osvFixedVersions(vuln, 'jinja2', 'PyPI'), ['3.1.4']);
});

test('frontière de confiance : tests, verrous, secrets, sortie du projet', async () => {
  const dir = tmp({ 'package.json': '{"name":"x"}', 'package-lock.json': '{}', 'src/a.js': 'export const a = 1;\n', 'test/a.test.js': 'x', '.env': 'K=1' });
  const ecos = detectEcosystems(dir, loadConfig());
  const ws = new Workspace(dir, ecos, loadConfig());
  const all = Object.keys((await import('../src/workspace.js')).TOOL_SPECS);
  assert.match(await ws.call('edit_file', { path: 'test/a.test.js', old_text: 'x', new_text: 'y' }, all), /tests sont protégés/);
  assert.match(await ws.call('write_file', { path: 'package-lock.json', content: '{}' }, all), /verrouillage/);
  assert.match(await ws.call('read_file', { path: '.env' }, all), /secret/);
  assert.match(await ws.call('read_file', { path: '../../etc/passwd' }, all), /hors du projet/);
  assert.match(await ws.call('write_file', { path: 'src/a.js', content: 'export const = ;' }, all), /syntaxe JavaScript/);
  assert.match(await ws.call('write_file', { path: 'src/a.js', content: 'export const a = 2;\n' }, all), /^OK/);
  assert.match(await ws.call('upgrade_package', { package: 'x', version: '1' }, ['read_file']), /non autorisé/);
  assert.ok(isTestPath('pkg/foo_test.go') && isTestPath('src/__tests__/x.tsx') && isTestPath('tests/test_app.py') && !isTestPath('src/testing_utils.py'));
});

test('workspace : ne tente pas une montée sans versions du registre vérifiables', async () => {
  const dir = tmp({ 'package.json': '{"name":"x","dependencies":{"x":"1.0.0"}}' });
  const ecos = detectEcosystems(dir, loadConfig());
  const ws = new Workspace(dir, ecos, loadConfig());
  ws.versionsOf = async () => null;
  await assert.rejects(
    ws.upgrade_package({ package: 'x', version: '1.0.1', ecosystem: '.' }),
    /registre npm injoignable, montée non tentée/,
  );
  await assert.rejects(
    ws.upgrade_packages({
      packages: 'x@1.0.1',
      ecosystem: '.',
    }),
    /registre npm injoignable, montée non tentée/,
  );
});

test('garde-fous : motifs dangereux, tests modifiés, régressions', () => {
  const before = new Map([
    ['src/a.py', 'import json\n'],
    ['tests/test_a.py', 'def test(): pass\n'],
    ['package.json', '{\n  "name": "x"\n}\n'],
  ]);
  const after = new Map([
    ['src/a.py', 'import json\nimport subprocess\n'],
    ['tests/test_a.py', 'def test(): assert True\n'],
    ['package.json', '{\n  "name": "x",\n  "scripts": { "postinstall": "node x.js" }\n}\n'],
  ]);
  const diff = diffSnapshots(before, after);
  const hits = findDangerous(diff.patch);
  assert.ok(hits.some((h) => h.includes('exécution de commande')));
  assert.ok(hits.some((h) => h.includes("script d'installation")));
  const g = evaluateGuards({
    before,
    after,
    baseline: { '.': { test: { ok: true }, build: { ok: false } } },
    checkResults: {
      '.': [
        { name: 'test', ok: false },
        { name: 'build', ok: false },
      ],
    },
  });
  assert.equal(g.ok, false);
  assert.equal(g.checks.tests_unchanged.ok, false);
  assert.equal(g.checks.allowed_paths.ok, false);
  assert.match(g.checks.no_regression.detail, /\.:test/);
  assert.deepEqual(g.preexisting, ['.:build']);
});

test('correctif indirect : refuse une régression de version du paquet parent', () => {
  const problems = [{
    id: 'u1',
    kind: 'vulnerability',
    where: '.',
    package: 'glob',
    installed: '7.2.3',
    direct: false,
    fixAvailable: true,
    fixVia: {
      package: 'karma-jasmine',
      version: '0.3.8',
      installed: '5.1.0',
    },
    candidates: ['0.3.8'],
  }];
  const bad = validatePlan({
    steps: [{
      ecosystem: '.',
      package: 'karma-jasmine',
      action: 'upgrade',
      target_version: '0.3.8',
      reason: 'correctif',
    }],
  }, problems);
  assert.ok(bad.some((e) => /n'est pas une montée depuis 5\.1\.0/.test(e)));
  assert.equal(
    fallbackPlan(problems).steps[0].action,
    'escalate',
  );
});

test('modules locaux absents : source préexistante, pas une erreur de dépendance', () => {
  const output = "✘ [ERROR] TS2307: Cannot find module '../environments/environment' or its corresponding type declarations.";
  assert.deepEqual(missingRelativeModules(output), ['../environments/environment']);
  assert.equal(looksDependencyRelated(output), false);
});

test('plan : validation par le code et plan de secours', () => {
  const problems = [
    {
      id: 'u1',
      kind: 'vulnerability',
      where: '.',
      package: 'lodash',
      installed: '4.17.15',
      minFix: '4.17.21',
      fixAvailable: true,
      candidates: ['4.17.21'],
      direct: true,
    },
    {
      id: 'u2',
      kind: 'vulnerability',
      where: '.',
      package: 'minimist',
      installed: '1.2.0',
      minFix: '1.2.6',
      fixAvailable: true,
      fixVia: { package: 'mkdirp', version: '1.0.4' },
      candidates: ['1.0.4'],
      direct: false,
    },
    { id: 'u3', kind: 'vulnerability', where: 'api', package: 'oldlib', installed: '0.1.0', minFix: null, fixAvailable: false, candidates: [], direct: true },
  ];
  const good = {
    steps: [
      { ecosystem: '.', package: 'lodash', action: 'upgrade', target_version: '4.17.21', reason: '' },
      { ecosystem: '.', package: 'mkdirp', action: 'upgrade', target_version: '1.0.4', reason: '' },
      { ecosystem: 'api', package: 'oldlib', action: 'escalate', target_version: '', reason: '' },
    ],
  };
  assert.deepEqual(validatePlan(good, problems), []);
  const bad = {
    steps: [
      { ecosystem: '.', package: 'lodash', action: 'upgrade', target_version: '4.17.19', reason: '' },
      { ecosystem: '.', package: 'react', action: 'upgrade', target_version: '19.0.0', reason: '' },
    ],
  };
  const errors = validatePlan(bad, problems);
  assert.ok(errors.some((e) => /4\.17\.19 n'est pas une version candidate/.test(e)));
  assert.ok(errors.some((e) => /react/.test(e)));
  assert.ok(errors.some((e) => /non traités/.test(e)));
  assert.deepEqual(validatePlan(fallbackPlan(problems), problems), []);
  assert.deepEqual(candidateVersions({ installed: '4.17.15', minFix: '4.17.21' }, ['4.17.15', '4.17.20', '4.17.21', '5.0.0-rc.1']), ['4.17.21']);
  assert.deepEqual(candidateVersions({ installed: '4.17.15', minFix: '4.17.21' }, null), []);
});

test('plan : escalade si le registre ne confirme aucune version corrective', () => {
  const problem = {
    id: 'u1',
    where: '.',
    package: 'cross-spawn',
    installed: '7.0.6',
    minFix: '7.1.1',
    fixAvailable: true,
    candidates: [],
  };
  const plan = fallbackPlan([problem]);
  assert.equal(plan.steps[0].action, 'escalate');
  assert.deepEqual(validatePlan(plan, [problem]), []);
  assert.ok(
    validatePlan(
      {
        steps: [
          {
            ecosystem: '.',
            package: 'cross-spawn',
            action: 'upgrade',
            target_version: '7.1.1',
          },
        ],
      },
      [problem],
    ).some((e) => /aucune version publiée vérifiée/.test(e)),
  );

  const parentProblem = {
    ...problem,
    package: 'zod',
    fixVia: { package: 'expo', version: '58.1.4', installed: '58.0.19' },
  };
  const parentPlan = fallbackPlan([parentProblem]);
  assert.equal(parentPlan.steps[0].package, 'expo');
  assert.equal(parentPlan.steps[0].action, 'escalate');
  assert.deepEqual(validatePlan(parentPlan, [parentProblem]), []);
});

test('CLI : commande unique, description libre, chemin', () => {
  assert.equal(parseArgs([]).cmd, 'fix');
  assert.equal(parseArgs(['doctor']).cmd, 'doctor');
  const o = parseArgs(['-y', 'npm', 'install', 'échoue', 'avec', 'ERESOLVE']);
  assert.equal(o.request, 'npm install échoue avec ERESOLVE');
  assert.equal(o.flags.yes, true);
  assert.equal(parseArgs([os.tmpdir()]).flags.path, os.tmpdir());
  assert.throws(() => parseArgs(['--nope']), /option inconnue/);
  assert.equal(normalizeHost('0.0.0.0:11434'), 'http://127.0.0.1:11434');
  assert.deepEqual(extractJson('<think>x</think> voilà : {"status": "done", "summary": "a } b"}'), { status: 'done', summary: 'a } b' });
});
