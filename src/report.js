// Trace d'audit horodatée (audit.jsonl) et rapport lisible (report.md, utilisable comme description de PR).
import fs from 'node:fs';
import path from 'node:path';

export class AuditLog {
  constructor(dir) {
    this.dir = dir;
    fs.mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, 'audit.jsonl');
    this.events = [];
  }
  log(role, event, data = {}) {
    const entry = { ts: new Date().toISOString(), role, event, ...data };
    this.events.push(entry);
    fs.appendFileSync(this.file, JSON.stringify(entry) + '\n');
  }
}

const esc = (s) =>
  String(s ?? '')
    .replace(/\|/g, '\\|')
    .replace(/\n/g, ' ');

export function writeReport(dir, r) {
  const L = [];
  L.push(`# bumpr — ${r.project}`, '');
  L.push(
    `- Date : ${r.date}`,
    `- Statut : **${r.status}**`,
    `- Modèle : ${r.model}`,
    `- Écosystèmes : ${r.ecosystems.map((e) => `${e.label} (${e.where})`).join(', ') || 'aucun'}`,
  );
  if (r.request) L.push(`- Demande : ${r.request}`);
  L.push('');
  if (r.problems.length) {
    L.push('## Problèmes détectés', '', '| Écosystème | Paquet | Installée | Gravité | Avis | Correctif |', '|---|---|---|---|---|---|');
    for (const p of r.problems) {
      if (p.kind === 'broken') L.push(`| ${esc(p.where)} | — | — | vérification « ${esc(p.check)} » en échec | — | réparation |`);
      else if (p.kind === 'request') L.push(`| ${esc(p.where)} | — | — | demande | ${esc(p.summary)} | — |`);
      else
        L.push(
          `| ${esc(p.where)} | ${esc(p.package)} | ${esc(p.installed)} | ${esc(p.kind === 'outdated' ? 'obsolète' : p.severity)} | ${esc((p.advisories || []).map((a) => a.alias || a.id).join(', '))} | ${esc(p.fixVia ? `${p.fixVia.package}@${p.fixVia.version}` : p.minFix || (p.fixAvailable ? 'oui' : 'aucun'))} |`,
        );
    }
    L.push('');
  }
  if (r.autoFix) L.push('## Correctifs automatiques sans risque', '', '```', r.autoFix.trim().slice(-2000), '```', '');
  if (r.plan) {
    L.push(`## Plan (${r.planSource})`, '', r.plan.rationale || '', '');
    r.plan.steps.forEach((s, i) =>
      L.push(`${i + 1}. \`${s.action}\` **${s.package}**${s.target_version ? ` → ${s.target_version}` : ''} (${s.ecosystem}) — ${s.reason}`),
    );
    L.push('');
  }
  if (r.steps.length) {
    L.push('## Exécution', '', '| Étape | Résultat | Agent | Résumé |', '|---|---|---|---|');
    for (const s of r.steps)
      L.push(`| ${esc(s.label)} | ${esc(s.status)} | ${s.usedAgent ? `${s.agentSteps} tours, ${s.toolCalls} outils` : 'déterministe'} | ${esc(s.summary)} |`);
    L.push('');
  }
  if (r.guard) {
    L.push('## Garde-fous', '', '| Contrôle | OK | Détail |', '|---|---|---|');
    for (const [k, v] of Object.entries(r.guard.checks)) L.push(`| ${k} | ${v.ok ? '✔' : '✘'} | ${esc(v.detail).slice(0, 300)} |`);
    if (r.guard.preexisting?.length) L.push('', `Échecs préexistants (non bloquants) : ${r.guard.preexisting.join(', ')}`);
    L.push('');
  }
  if (r.review)
    L.push('## Relecture', '', `${r.review.approve ? '✔ approuvé' : '✘ rejeté'} — ${r.review.summary}`, ...r.review.issues.map((x) => `- ${x}`), '');
  if (r.escalations.length) {
    L.push('## À décider par un humain', '');
    for (const e of r.escalations) L.push(`- **${e.package}** (${e.where}) : ${e.reason}`);
    L.push('');
  }
  if (r.notes.length) L.push('## Notes', '', ...r.notes.map((n) => `- ${n}`), '');
  L.push('## Décision', '', r.decision, '');
  if (r.patch) L.push('## Diff', '', '```diff', r.patch.length > 30000 ? r.patch.slice(0, 30000) + '\n[… tronqué, voir patch.diff]' : r.patch, '```', '');
  const u = r.usage;
  if (u) {
    L.push(
      '## Coût (inférence locale)',
      '',
      `- Appels : ${u.calls} (échecs ${u.failed}, repli ${u.fallback})`,
      `- Tokens : ${u.promptTokens} en entrée, ${u.completionTokens} en sortie`,
      `- Temps modèle : ${(u.latencyMs / 1000).toFixed(1)} s`,
    );
    for (const [role, v] of Object.entries(u.byRole)) L.push(`  - ${role} : ${v.calls} appels, ${v.tokens} tokens`);
    L.push('');
  }
  fs.writeFileSync(path.join(dir, 'report.md'), L.join('\n'));
  if (r.patch) fs.writeFileSync(path.join(dir, 'patch.diff'), r.patch);
  return path.join(dir, 'report.md');
}
