// Parcours complet de l'orchestrateur avec un LLM simulé (aucun appel à Ollama, aucun réseau).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '../src/config.js';
import { runBumpr } from '../src/pipeline.js';
import { setMode } from '../src/ui.js';

setMode({ quiet: true });

class FakeLLM {
  constructor(script) {
    this.script = script; // { coder: [réponses…], reviewer: {...} }
    this.calls = [];
  }
  async chat(messages, { role }) {
    this.calls.push(role);
    const next = this.script[role].shift();
    if (!next) throw new Error(`plus de réponse prévue pour ${role}`);
    const toolCalls = next.tool ? [{ function: { name: next.tool, arguments: next.args } }] : [];
    const content = next.json ? JSON.stringify(next.json) : '';
    return {
      content,
      toolCalls,
      model: 'fake',
      assistantMessage: () => ({ role: 'assistant', content, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) }),
    };
  }
  async chatJson(messages, { role }) {
    this.calls.push(role);
    return this.script[role].shift();
  }
  usage() {
    return { calls: this.calls.length, failed: 0, fallback: 0, promptTokens: 0, completionTokens: 0, latencyMs: 0, byRole: {} };
  }
}

function project() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bumpr-e2e-'));
  const w = (rel, c) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), c);
  };
  w('package.json', JSON.stringify({ name: 'demo', version: '1.0.0', type: 'module', scripts: { test: 'node --test test/app.test.js' } }, null, 2) + '\n');
  w(
    'package-lock.json',
    JSON.stringify({ name: 'demo', lockfileVersion: 3, requires: true, packages: { '': { name: 'demo', version: '1.0.0' } } }, null, 2) + '\n',
  );
  fs.mkdirSync(path.join(dir, 'node_modules'));
  // L'API d'une « dépendance » a changé : greet() s'appelle désormais hello()
  w('lib/vendorish.js', 'export const hello = (n) => `Bonjour ${n}`;\n');
  w('src/app.js', "import { greet } from '../lib/vendorish.js';\nexport const welcome = (n) => greet(n);\n");
  w(
    'test/app.test.js',
    "import test from 'node:test';\nimport assert from 'node:assert';\nimport { welcome } from '../src/app.js';\ntest('w', () => assert.equal(welcome('Ada'), 'Bonjour Ada'));\n",
  );
  return dir;
}

test('demande libre : le codeur répare, les garde-fous et le relecteur valident', async () => {
  const dir = project();
  const llm = new FakeLLM({
    coder: [
      { tool: 'run_checks', args: {} },
      { tool: 'edit_file', args: { path: 'test/app.test.js', old_text: "'Bonjour Ada'", new_text: 'undefined' } }, // refusé
      { tool: 'edit_file', args: { path: 'src/app.js', old_text: '{ greet }', new_text: '{ hello as greet }' } },
      { tool: 'run_checks', args: { only: 'test' } },
      { json: { status: 'done', summary: "import adapté à l'API renommée (greet -> hello)", sources: [] } },
    ],
    reviewer: [{ approve: true, issues: [], summary: 'migration minimale' }],
  });
  const cfg = loadConfig({ home: fs.mkdtempSync(path.join(os.tmpdir(), 'bumpr-home-')), yes: true, autoFix: false });
  const res = await runBumpr({ root: dir, cfg, request: "le test échoue depuis la mise à jour de la lib : greet n'existe plus", llm });
  assert.equal(res.status, 'corrigé', JSON.stringify(res.report.steps));
  assert.equal(res.exitCode, 0);
  assert.match(fs.readFileSync(path.join(dir, 'src/app.js'), 'utf8'), /hello as greet/);
  assert.match(fs.readFileSync(path.join(dir, 'test/app.test.js'), 'utf8'), /'Bonjour Ada'/, 'le test est intact');
  assert.ok(res.report.guard.ok);
  const auditLines = fs
    .readFileSync(path.join(path.dirname(res.reportPath), 'audit.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map(JSON.parse);
  assert.ok(auditLines.some((e) => e.event === 'tool_result' && e.tool === 'edit_file' && !e.ok && /tests sont protégés/.test(e.result)));
  assert.ok(fs.readFileSync(res.reportPath, 'utf8').includes('## Garde-fous'));
});

test('demande non résolue : retour arrière automatique', async () => {
  const dir = project();
  const llm = new FakeLLM({
    coder: [
      { tool: 'write_file', args: { path: 'src/app.js', content: 'export const welcome = () => { throw new Error("x"); };\n' } },
      { json: { status: 'blocked', summary: 'je ne trouve pas' } },
    ],
    reviewer: [],
  });
  const cfg = loadConfig({ home: fs.mkdtempSync(path.join(os.tmpdir(), 'bumpr-home-')), yes: true, autoFix: false });
  const original = fs.readFileSync(path.join(dir, 'src/app.js'), 'utf8');
  const res = await runBumpr({ root: dir, cfg, request: 'répare le test', llm });
  assert.equal(res.status, 'escaladé');
  assert.equal(fs.readFileSync(path.join(dir, 'src/app.js'), 'utf8'), original);
});

test('doctor : diagnostic sans modèle ni modification', async () => {
  const dir = project();
  const cfg = loadConfig({ home: fs.mkdtempSync(path.join(os.tmpdir(), 'bumpr-home-')) });
  const res = await runBumpr({ root: dir, cfg, doctor: true });
  // le test échoue au départ, mais sans signe de problème de dépendances : rien à corriger automatiquement
  assert.ok(['rien à corriger', 'diagnostic'].includes(res.status));
});

test('doctor : échec Gradle sans contrôle install ne fait pas planter le pipeline', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bumpr-gradle-'));
  fs.writeFileSync(path.join(dir, 'settings.gradle'), 'rootProject.name = "demo"\n');
  fs.writeFileSync(path.join(dir, 'build.gradle'), 'plugins {}\n');
  const wrapper = path.join(dir, 'gradlew');
  fs.writeFileSync(wrapper, '#!/bin/sh\nexit 1\n');
  fs.chmodSync(wrapper, 0o755);
  const cfg = loadConfig({ home: fs.mkdtempSync(path.join(os.tmpdir(), 'bumpr-home-')) });
  const res = await runBumpr({ root: dir, cfg, doctor: true });
  assert.ok(['diagnostic', 'rien à corriger'].includes(res.status));
});
