// Affichage terminal : couleurs (désactivées hors TTY ou avec NO_COLOR), étapes, questions oui/non.
import readline from 'node:readline';

const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
const wrap = (code) => (s) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : String(s));

export const c = {
  bold: wrap('1'),
  dim: wrap('2'),
  red: wrap('31'),
  green: wrap('32'),
  yellow: wrap('33'),
  blue: wrap('34'),
  magenta: wrap('35'),
  cyan: wrap('36'),
};

let quiet = false;
let verbose = false;
export function setMode({ quiet: q = false, verbose: v = false } = {}) {
  quiet = q;
  verbose = v;
}

const out = (s = '') => {
  if (!quiet) process.stdout.write(s + '\n');
};

export const ui = {
  title: (s) => out('\n' + c.bold(c.cyan(s))),
  step: (s) => out(c.bold(c.blue('▸ ')) + s),
  info: (s) => out('  ' + s),
  ok: (s) => out('  ' + c.green('✔ ') + s),
  warn: (s) => out('  ' + c.yellow('! ') + s),
  fail: (s) => out('  ' + c.red('✘ ') + s),
  agent: (s) => out('  ' + c.magenta('◆ ') + c.dim(s)),
  debug: (s) => {
    if (verbose) out(c.dim('    · ' + s));
  },
  line: out,
};

export function severityColor(sev = '') {
  const s = String(sev).toLowerCase();
  if (s === 'critical' || s === 'high') return c.red(s);
  if (s === 'moderate' || s === 'medium') return c.yellow(s);
  return c.dim(s || 'inconnue');
}

export async function confirm(question, { defaultYes = false } = {}) {
  if (!process.stdin.isTTY) return defaultYes;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = await new Promise((resolve) => rl.question(`${question} ${defaultYes ? '(O/n)' : '(o/N)'} `, resolve));
  rl.close();
  const a = answer.trim().toLowerCase();
  if (!a) return defaultYes;
  return ['o', 'oui', 'y', 'yes'].includes(a);
}
