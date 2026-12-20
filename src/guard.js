// Garde-fous déterministes : instantanés, diff, contrôles de sécurité et retour arrière.
// Ils s'appliquent AVANT le relecteur et l'humain, et ne dépendent pas de ce que l'agent affirme.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { IGNORED_DIRS } from './ecosystems.js';
import { isBinaryPath, isCiPath, isSecretPath, isTestPath } from './workspace.js';

const LOCK_RE =
  /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lock|poetry\.lock|uv\.lock|Cargo\.lock|go\.sum|composer\.lock|Gemfile\.lock|Pipfile\.lock|packages\.lock\.json|gradle\.lockfile)$/;
export const isLockPath = (rel) => LOCK_RE.test(rel);
const MANIFEST_RE =
  /(^|\/)(package\.json|requirements[^/]*\.(txt|in)|pyproject\.toml|setup\.(py|cfg)|Pipfile|Cargo\.toml|go\.mod|composer\.json|Gemfile|pom\.xml|build\.gradle(\.kts)?|libs\.versions\.toml|[^/]+\.(cs|fs|vb)proj|Directory\.Packages\.props)$/;
export const isManifestPath = (rel) => MANIFEST_RE.test(rel);

/** Motifs dangereux dans les lignes AJOUTÉES (code), tous langages confondus. */
export const DANGEROUS_CODE = {
  'exécution de commande': /\b(child_process|execSync|spawnSync|os\.system|subprocess|Runtime\.getRuntime|Process\.Start|shell_exec|passthru|popen)\b/,
  'évaluation dynamique': /\b(eval|exec)\s*\(|new\s+Function\s*\(|__import__\s*\(/,
  'appel réseau': /\b(socket|urllib|requests\.(get|post)|http\.(get|request)|axios\.(get|post)|fetch\s*\(|net\.Dial|curl|wget)\b/,
  'URL codée en dur': /https?:\/\/(?!localhost|127\.0\.0\.1)/,
  'suppression récursive': /\b(rmtree|rm\s+-rf|rimraf|fs\.rm(Sync)?\s*\(.*recursive)/,
  'base64 + exécution': /(atob|b64decode|Buffer\.from\([^)]*base64)/,
};
/** Motifs dangereux dans les manifestes : scripts d'installation, sources de paquets non officielles. */
export const DANGEROUS_MANIFEST = {
  "script d'installation ajouté": /"(pre|post)?install"\s*:|"prepare"\s*:/,
  'dépendance hors registre': /"(git\+|github:|gitlab:|bitbucket:|file:|https?:\/\/)[^"]*"|\bgit\s*=\s*["']|@\s*git\+/,
  'index de paquets modifié': /--(extra-)?index-url|--trusted-host|\bregistry\s*=|source\s+["']https?:/,
};

export function snapshot(root, { maxFiles = 30000, maxSize = 2_000_000 } = {}) {
  const files = new Map();
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (files.size >= maxFiles) return;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!IGNORED_DIRS.has(e.name) && e.name !== '.git') walk(full);
        continue;
      }
      if (!e.isFile()) continue;
      const rel = path.relative(root, full).split(path.sep).join('/');
      if (isBinaryPath(rel)) continue;
      try {
        if (fs.statSync(full).size > maxSize) continue;
        const buf = fs.readFileSync(full);
        if (buf.includes(0)) continue;
        files.set(rel, buf.toString('utf8'));
      } catch {
        /* illisible */
      }
    }
  };
  walk(root);
  return files;
}

export function digest(files, filter) {
  const h = crypto.createHash('sha256');
  for (const rel of [...files.keys()].filter(filter).sort()) h.update(rel + '\0' + files.get(rel) + '\0');
  return h.digest('hex').slice(0, 16);
}

/** Diff unifié minimal (LCS) ; contexte de 2 lignes. */
export function unifiedDiff(a, b, rel) {
  const x = a ? a.split('\n') : [];
  const y = b ? b.split('\n') : [];
  if (x.length * y.length > 4_000_000) return `--- a/${rel}\n+++ b/${rel}\n@@ fichier trop gros pour un diff détaillé (${x.length} -> ${y.length} lignes) @@\n`;
  const n = x.length;
  const m = y.length;
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = x[i] === y[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const ops = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && x[i] === y[j]) ops.push([' ', x[i++], j++]);
    else if (j < m && (i >= n || dp[i][j + 1] >= dp[i + 1][j])) ops.push(['+', y[j++]]);
    else ops.push(['-', x[i++]]);
  }
  const out = [`--- a/${rel}`, `+++ b/${rel}`];
  const ctx = 2;
  let k = 0;
  while (k < ops.length) {
    if (ops[k][0] === ' ') {
      k++;
      continue;
    }
    const start = Math.max(0, k - ctx);
    let end = k;
    while (end < ops.length) {
      if (ops[end][0] !== ' ') {
        end++;
        continue;
      }
      let run = 0;
      while (end + run < ops.length && ops[end + run][0] === ' ') run++;
      if (end + run >= ops.length || run > ctx * 2) {
        end = Math.min(ops.length, end + ctx);
        break;
      }
      end += run;
    }
    out.push('@@');
    for (const op of ops.slice(start, end)) out.push(op[0] + op[1]);
    k = end;
  }
  return out.join('\n') + '\n';
}

export function diffSnapshots(before, after) {
  const modified = [...before.keys()].filter((f) => after.has(f) && after.get(f) !== before.get(f)).sort();
  const added = [...after.keys()].filter((f) => !before.has(f)).sort();
  const deleted = [...before.keys()].filter((f) => !after.has(f)).sort();
  const parts = [];
  const stats = {};
  for (const rel of [...modified, ...added, ...deleted]) {
    const a = before.get(rel) || '';
    const b = after.get(rel) || '';
    if (isLockPath(rel)) {
      const al = new Set(a.split('\n'));
      const bl = new Set(b.split('\n'));
      stats[rel] = { added: [...bl].filter((l) => !al.has(l)).length, removed: [...al].filter((l) => !bl.has(l)).length };
      parts.push(
        `--- a/${rel}\n+++ b/${rel}\n@@ fichier de verrouillage régénéré par le gestionnaire de paquets (+${stats[rel].added} / -${stats[rel].removed} lignes, détail omis) @@\n`,
      );
      continue;
    }
    parts.push(unifiedDiff(a, b, rel));
  }
  return { modified, added, deleted, changed: [...modified, ...added, ...deleted], patch: parts.join(''), lockStats: stats };
}

export function addedLines(patch) {
  const out = [];
  let file = '';
  for (const line of patch.split('\n')) {
    if (line.startsWith('+++ b/')) file = line.slice(6);
    else if (line.startsWith('+') && !line.startsWith('+++')) out.push({ file, line: line.slice(1) });
  }
  return out;
}

export function findDangerous(patch) {
  const hits = [];
  for (const { file, line } of addedLines(patch)) {
    if (isLockPath(file) || (/\.(md|rst|txt|lock)$/i.test(file) && !/requirements/i.test(file))) continue;
    const table = isManifestPath(file) ? DANGEROUS_MANIFEST : DANGEROUS_CODE;
    for (const [label, re] of Object.entries(table)) if (re.test(line)) hits.push(`${label} — ${file} : ${line.trim().slice(0, 140)}`);
  }
  return hits;
}

/**
 * Contrôles appliqués avant toute validation. checkResults : { where: [{name, ok}] } calculés par l'appelant.
 * Règle de non-régression : une vérification qui passait avant doit passer après ; une vérification
 * qui échouait et qu'on devait réparer doit passer ; les autres échecs préexistants sont signalés sans bloquer.
 */
export function evaluateGuards({ before, after, baseline, checkResults, remaining = [], repairTargets = [] }) {
  const diff = diffSnapshots(before, after);
  const forbidden = diff.changed.filter((f) => isTestPath(f) || isSecretPath(f) || isCiPath(f));
  const regressions = [];
  const stillBroken = [];
  const preexisting = [];
  for (const [where, results] of Object.entries(checkResults)) {
    for (const r of results) {
      const was = baseline[where]?.[r.name];
      if (r.ok) continue;
      const key = `${where}:${r.name}`;
      if (!was || was.ok) regressions.push(key);
      else if (repairTargets.includes(key)) stillBroken.push(key);
      else preexisting.push(key);
    }
  }
  const dangerous = findDangerous(diff.patch);
  const checks = {
    no_regression: {
      ok: !regressions.length,
      detail: regressions.length ? `en échec alors qu'elles passaient : ${regressions.join(', ')}` : 'aucune vérification cassée',
    },
    repaired: {
      ok: !stillBroken.length,
      detail: stillBroken.length
        ? `toujours en échec : ${stillBroken.join(', ')}`
        : repairTargets.length
          ? `réparé : ${repairTargets.join(', ')}`
          : 'rien à réparer',
    },
    tests_unchanged: { ok: digest(before, isTestPath) === digest(after, isTestPath), detail: "fichiers de tests identiques à l'état initial" },
    allowed_paths: {
      ok: !forbidden.length,
      detail: forbidden.length ? `fichiers interdits modifiés : ${forbidden.join(', ')}` : diff.changed.join(', ') || 'aucun fichier modifié',
    },
    no_dangerous_code: { ok: !dangerous.length, detail: dangerous.join(' | ') || 'aucun motif dangereux ajouté' },
    targets_fixed: {
      ok: !remaining.length,
      detail: remaining.length
        ? remaining.map((f) => `${f.package} ${f.installed} (${f.advisories.map((a) => a.id).join(', ')})`).join(', ')
        : 'aucune faille restante sur les paquets ciblés',
    },
  };
  return { ok: Object.values(checks).every((c) => c.ok), checks, diff, preexisting };
}

/** Annule toutes les modifications des fichiers suivis par l'instantané. */
export function restoreFiles(root, before) {
  const current = snapshot(root);
  const touched = [];
  for (const rel of current.keys()) {
    if (!before.has(rel)) {
      fs.rmSync(path.join(root, rel), { force: true });
      touched.push(rel);
    }
  }
  for (const [rel, content] of before) {
    if (current.get(rel) === content) continue;
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
    touched.push(rel);
  }
  return touched;
}
