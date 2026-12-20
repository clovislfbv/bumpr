// Comparaison de versions tolérante, commune à tous les écosystèmes (semver, PEP 440 simple, Go « v1.2.3 », Maven…).

export function cleanVersion(v) {
  return String(v ?? '')
    .trim()
    .replace(/^[\^~=<>!v\s]+/, '')
    .replace(/^v/i, '')
    .split(/[\s,;]/)[0];
}

const PRE_RE = /(a|b|rc|alpha|beta|pre|dev|snapshot|canary|next|nightly|preview|m\d)/i;

export function isPrerelease(v) {
  const s = cleanVersion(v);
  const rest = s.replace(/^[\d.]+/, '');
  return rest !== '' && !/^\+/.test(rest) && !/^\.?(post|final|release|ga)/i.test(rest) && (PRE_RE.test(rest) || /^-/.test(rest));
}

export function parseVersion(v) {
  const s = cleanVersion(v).replace(/\+.*$/, '');
  const m = s.match(/^(\d+(?:\.\d+)*)(.*)$/);
  if (!m) return { nums: [], pre: s, raw: s };
  return { nums: m[1].split('.').map((x) => parseInt(x, 10)), pre: isPrerelease(s) ? m[2] : '', raw: s };
}

/** -1 si a < b, 0 si égales, 1 si a > b. */
export function compareVersions(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  const n = Math.max(pa.nums.length, pb.nums.length);
  for (let i = 0; i < n; i++) {
    const x = pa.nums[i] ?? 0;
    const y = pb.nums[i] ?? 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  if (pa.pre && !pb.pre) return -1;
  if (!pa.pre && pb.pre) return 1;
  if (pa.pre !== pb.pre) return pa.pre < pb.pre ? -1 : 1;
  return 0;
}

export const gt = (a, b) => compareVersions(a, b) > 0;
export const gte = (a, b) => compareVersions(a, b) >= 0;
export const lt = (a, b) => compareVersions(a, b) < 0;

export function sortVersions(list) {
  return [...new Set(list.map(String))].sort(compareVersions);
}

export function maxVersion(list) {
  const s = sortVersions(list.filter(Boolean));
  return s.length ? s[s.length - 1] : null;
}

export function majorOf(v) {
  const p = parseVersion(v).nums;
  // 0.x : en semver, la mineure joue le rôle de majeure
  return p[0] === 0 ? `0.${p[1] ?? 0}` : String(p[0] ?? '');
}

export const isMajorBump = (from, to) => Boolean(from && to && majorOf(from) !== majorOf(to));

/**
 * Plus petite version corrigée à partir d'expressions comme "<1.2.6", ">=1.0.0 <1.2.6", ">=2.0.1", "< 4.17.21".
 * Renvoie null si rien d'exploitable.
 */
export function minFixFromRange({ vulnerable = '', patched = '' } = {}, installed = '') {
  const candidates = [];
  for (const m of String(patched).matchAll(/>=?\s*v?([\d][\w.\-+]*)/g)) candidates.push(m[1]);
  for (const m of String(vulnerable).matchAll(/(?:^|[\s|,])<\s*v?([\d][\w.\-+]*)/g)) candidates.push(m[1]);
  const above = candidates.filter((v) => !installed || gt(v, installed));
  return above.length ? sortVersions(above)[0] : null;
}
