// Accès aux vrais registres : versions publiées d'un paquet, et base de failles OSV.dev (repli universel d'audit).
import { compareVersions, gt, isPrerelease, sortVersions } from './versions.js';

const UA = { 'user-agent': 'bumpr/0.1 (dependency repair agent)' };

async function getJson(url, { headers = {}, timeoutMs = 15000, method = 'GET', body } = {}) {
  const r = await fetch(url, {
    method,
    headers: { ...UA, ...headers, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!r.ok) throw new Error(`HTTP ${r.status} sur ${url}`);
  return r.json();
}

const goEscape = (mod) => mod.replace(/[A-Z]/g, (ch) => '!' + ch.toLowerCase());

// ----------------------------------------------------------------------------------------------- notes de version

const GH_RE = /github\.com[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:[/#?].*)?$/i;

/** Dépôt GitHub d'un paquet, d'après les métadonnées de son registre. */
export async function sourceRepo(osvEcosystem, name) {
  const urls = [];
  try {
    if (osvEcosystem === 'npm') {
      const d = await getJson(`https://registry.npmjs.org/${name.replace('/', '%2F')}/latest`);
      urls.push(typeof d.repository === 'string' ? d.repository : d.repository?.url, d.homepage, d.bugs?.url);
    } else if (osvEcosystem === 'PyPI') {
      const d = await getJson(`https://pypi.org/pypi/${encodeURIComponent(name)}/json`);
      urls.push(...Object.values(d.info?.project_urls || {}), d.info?.home_page);
    } else if (osvEcosystem === 'crates.io') {
      const d = await getJson(`https://crates.io/api/v1/crates/${encodeURIComponent(name)}`);
      urls.push(d.crate?.repository, d.crate?.homepage);
    } else if (osvEcosystem === 'Go') urls.push(`https://${name}`);
    else if (osvEcosystem === 'RubyGems') {
      const d = await getJson(`https://rubygems.org/api/v1/gems/${encodeURIComponent(name)}.json`);
      urls.push(d.source_code_uri, d.homepage_uri, d.changelog_uri);
    } else if (osvEcosystem === 'Packagist') {
      const d = await getJson(`https://repo.packagist.org/p2/${name}.json`);
      urls.push(d.packages?.[name]?.[0]?.source?.url);
    }
  } catch {
    return null;
  }
  for (const u of urls) {
    const m = String(u || '').match(GH_RE);
    if (m && !['sponsors', 'orgs'].includes(m[1])) return { owner: m[1], repo: m[2] };
  }
  return null;
}

/** Fichiers CHANGELOG / CHANGES / HISTORY / MIGRATION à la racine (et dans docs/) du dépôt GitHub du paquet. */
export async function remoteChangelogs(osvEcosystem, name, { maxBytes = 600_000 } = {}) {
  const repo = await sourceRepo(osvEcosystem, name);
  if (!repo) return [];
  const out = [];
  const wanted = /^(changelog|changes|history|news|releases?|migrat|upgrad|breaking)[\w.-]*\.(md|rst|txt|markdown)$|^(changelog|changes|history)$/i;
  for (const sub of ['', 'docs']) {
    let listing;
    try {
      listing = await getJson(`https://api.github.com/repos/${repo.owner}/${repo.repo}/contents/${sub}`, {
        headers: { accept: 'application/vnd.github+json' },
      });
    } catch {
      continue;
    }
    for (const f of (Array.isArray(listing) ? listing : []).filter((x) => x.type === 'file' && wanted.test(x.name)).slice(0, 4)) {
      try {
        const r = await fetch(f.download_url, { headers: UA, signal: AbortSignal.timeout(15000) });
        if (r.ok) out.push({ src: `github:${repo.owner}/${repo.repo}/${f.path}`, text: (await r.text()).slice(0, maxBytes) });
      } catch {
        /* fichier suivant */
      }
    }
    if (out.length) break;
  }
  return out;
}

/** Versions publiées (triées) d'un paquet, d'après le registre de l'écosystème OSV donné. */
export async function registryVersions(osvEcosystem, name) {
  switch (osvEcosystem) {
    case 'npm': {
      const data = await getJson(`https://registry.npmjs.org/${name.replace('/', '%2F')}`, {
        headers: { accept: 'application/vnd.npm.install-v1+json' },
      });
      return sortVersions(Object.keys(data.versions || {}));
    }
    case 'PyPI': {
      const data = await getJson(`https://pypi.org/pypi/${encodeURIComponent(name)}/json`);
      return sortVersions(
        Object.entries(data.releases || {})
          .filter(([, files]) => !files.length || !files.every((f) => f.yanked))
          .map(([v]) => v),
      );
    }
    case 'crates.io': {
      const data = await getJson(`https://crates.io/api/v1/crates/${encodeURIComponent(name)}/versions`);
      return sortVersions((data.versions || []).filter((v) => !v.yanked).map((v) => v.num));
    }
    case 'Go': {
      const r = await fetch(`https://proxy.golang.org/${goEscape(name)}/@v/list`, { headers: UA, signal: AbortSignal.timeout(15000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return sortVersions((await r.text()).split('\n').filter(Boolean));
    }
    case 'Packagist': {
      const data = await getJson(`https://repo.packagist.org/p2/${name}.json`);
      return sortVersions((data.packages?.[name] || []).map((p) => p.version).filter((v) => v && !v.startsWith('dev-')));
    }
    case 'RubyGems': {
      const data = await getJson(`https://rubygems.org/api/v1/versions/${encodeURIComponent(name)}.json`);
      return sortVersions(data.map((v) => v.number));
    }
    case 'NuGet': {
      const data = await getJson(`https://api.nuget.org/v3-flatcontainer/${name.toLowerCase()}/index.json`);
      return sortVersions(data.versions || []);
    }
    case 'Maven': {
      const [g, a] = name.split(':');
      const q = encodeURIComponent(`g:"${g}" AND a:"${a}"`);
      const data = await getJson(`https://search.maven.org/solrsearch/select?q=${q}&core=gav&rows=200&wt=json`);
      return sortVersions((data.response?.docs || []).map((d) => d.v));
    }
    default:
      throw new Error(`registre inconnu pour ${osvEcosystem}`);
  }
}

/** Versions stables (et préversions seulement si la version installée en est une). */
export function stableVersions(versions, installed = '') {
  const allowPre = installed && isPrerelease(installed);
  return versions.filter((v) => allowPre || !isPrerelease(v));
}

// ----------------------------------------------------------------------------------------------- OSV

function severityOf(vuln) {
  const s = vuln.database_specific?.severity || vuln.affected?.[0]?.ecosystem_specific?.severity;
  if (s) return String(s).toLowerCase();
  const score = (vuln.severity || []).map((x) => parseFloat(String(x.score).match(/\d+(\.\d+)?$/)?.[0])).find((x) => Number.isFinite(x));
  if (!Number.isFinite(score)) return 'unknown';
  return score >= 9 ? 'critical' : score >= 7 ? 'high' : score >= 4 ? 'moderate' : 'low';
}

/** Versions corrigées d'une faille OSV pour un paquet donné. */
export function osvFixedVersions(vuln, name, ecosystem) {
  const fixed = [];
  const norm = (s) =>
    String(s)
      .toLowerCase()
      .replace(/[-_.]+/g, '-');
  for (const aff of vuln.affected || []) {
    if (aff.package?.ecosystem !== ecosystem || norm(aff.package?.name) !== norm(name)) continue;
    for (const range of aff.ranges || []) {
      if (range.type === 'GIT') continue;
      for (const ev of range.events || []) if (ev.fixed) fixed.push(ev.fixed);
    }
  }
  return sortVersions(fixed);
}

/**
 * Audit par OSV.dev de paquets { name, version, direct }. Une découverte par paquet vulnérable,
 * avec minFix = plus petite version corrigeant TOUTES ses failles connues (si elle existe).
 */
export async function osvAudit(ecosystem, packages, { maxVulns = 80 } = {}) {
  const pkgs = packages.filter((p) => p.name && p.version && /^\d/.test(String(p.version).replace(/^v/, '')));
  const ids = new Map();
  for (let i = 0; i < pkgs.length; i += 500) {
    const chunk = pkgs.slice(i, i + 500);
    const data = await getJson('https://api.osv.dev/v1/querybatch', {
      method: 'POST',
      timeoutMs: 30000,
      body: { queries: chunk.map((p) => ({ package: { name: p.name, ecosystem }, version: String(p.version) })) },
    });
    (data.results || []).forEach((res, j) => {
      const list = (res.vulns || []).map((v) => v.id);
      if (list.length) ids.set(chunk[j], list);
    });
  }
  const unique = [...new Set([...ids.values()].flat())].slice(0, maxVulns);
  const details = new Map();
  for (let i = 0; i < unique.length; i += 8) {
    await Promise.all(
      unique.slice(i, i + 8).map(async (id) => {
        try {
          details.set(id, await getJson(`https://api.osv.dev/v1/vulns/${encodeURIComponent(id)}`));
        } catch {
          /* détail indisponible : faille comptée sans version corrigée */
        }
      }),
    );
  }
  const findings = [];
  for (const [pkg, vulnIds] of ids) {
    const advisories = [];
    let minFix = null;
    let fixable = true;
    for (const id of vulnIds) {
      const v = details.get(id);
      if (!v) continue;
      if (v.withdrawn) continue;
      const fixes = osvFixedVersions(v, pkg.name, ecosystem).filter((f) => gt(f, pkg.version));
      const fix = fixes[0] || null;
      if (!fix) fixable = false;
      else if (!minFix || compareVersions(fix, minFix) > 0) minFix = fix;
      const alias = (v.aliases || []).find((a) => a.startsWith('CVE-')) || (v.aliases || []).find((a) => a.startsWith('GHSA-'));
      advisories.push({ id: v.id, alias, severity: severityOf(v), summary: (v.summary || v.details || '').split('\n')[0].slice(0, 200), fix });
    }
    if (!advisories.length) continue;
    findings.push(
      makeFinding({
        ecosystem,
        package: pkg.name,
        installed: String(pkg.version),
        direct: pkg.direct ?? null,
        advisories,
        minFix: fixable ? minFix : null,
        fixAvailable: fixable && Boolean(minFix),
        source: 'osv.dev',
      }),
    );
  }
  return findings;
}

const SEV_RANK = { critical: 4, high: 3, moderate: 2, medium: 2, low: 1, unknown: 0 };

export function makeFinding(f) {
  const severity = (f.advisories || []).map((a) => a.severity || 'unknown').sort((a, b) => (SEV_RANK[b] ?? 0) - (SEV_RANK[a] ?? 0))[0] || 'unknown';
  return {
    kind: 'vulnerability',
    ecosystem: f.ecosystem,
    package: f.package,
    installed: f.installed || '',
    direct: f.direct ?? null,
    severity: f.severity || severity,
    advisories: f.advisories || [],
    summary: f.summary || f.advisories?.[0]?.summary || '',
    minFix: f.minFix || null,
    fixAvailable: f.fixAvailable ?? Boolean(f.minFix),
    fixVia: f.fixVia || null,
    source: f.source || '',
  };
}

export function severityRank(s) {
  return SEV_RANK[String(s).toLowerCase()] ?? 0;
}
