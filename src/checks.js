// Lancement des vérifications (install, build, typecheck, test) avec suivi en direct :
// - une ligne au démarrage de chaque commande ;
// - un signe de vie toutes les BUMPR_HEARTBEAT secondes (10 par défaut) avec la dernière ligne produite ;
// - une ligne de fin avec la durée (ou « délai dépassé »).
// « install » passe d'abord (les autres en dépendent), puis le reste en parallèle (BUMPR_PARALLEL=false pour désactiver).
import { c, ui } from "./ui.js";

const HEARTBEAT_MS =
  Math.max(2, parseInt(process.env.BUMPR_HEARTBEAT, 10) || 10) * 1000;
const ANSI_RE = new RegExp(
  String.fromCharCode(27) + "\\[[0-9;?]*[A-Za-z]",
  "g",
);

export const stripAnsi = (s) => String(s).replace(ANSI_RE, "");

/** Dernière ligne non vide d'un morceau de sortie (sans codes couleur). */
export function lastLineOf(chunk) {
  const lines = stripAnsi(chunk)
    .split(/[\r\n]+/)
    .map((l) => l.trim())
    .filter(Boolean);
  return lines.length ? lines[lines.length - 1] : "";
}

export async function runOneCheck(eco, chk, cfg = {}) {
  const label = `${eco.where} · ${chk.name}`;
  const t0 = Date.now();
  let lastLine = "";
  ui.info(`${c.cyan("▹")} ${label} ${c.dim(chk.argv.join(" "))} …`);

  const beat = setInterval(() => {
    const s = Math.round((Date.now() - t0) / 1000);
    const detail = lastLine ? ` — ${lastLine.slice(0, 100)}` : "";
    ui.info(c.dim(`  … ${label} en cours (${s} s)${detail}`));
  }, HEARTBEAT_MS);

  let r;
  try {
    r = await eco.run(chk.argv, {
      stripSecrets: chk.name !== "install",
      timeoutMs: chk.timeoutMs || cfg.cmdTimeoutMs,
      onOutput: (chunk) => {
        const l = lastLineOf(chunk);
        if (l) lastLine = l;
      },
    });
  } finally {
    clearInterval(beat);
  }

  const secs = (r.durationMs / 1000).toFixed(1);
  if (r.code === 0) ui.info(`${c.green("✔")} ${label} ${c.dim(`(${secs} s)`)}`);
  else if (r.timedOut)
    ui.info(
      `${c.yellow("!")} ${label} ${c.yellow(`— délai dépassé (${secs} s)`)}`,
    );
  else
    ui.info(
      `${c.yellow("!")} ${label} ${c.yellow(`— échec, code ${r.code} (${secs} s)`)}${lastLine ? c.dim(` — ${lastLine.slice(0, 120)}`) : ""}`,
    );

  return {
    name: chk.name,
    command: chk.argv.join(" "),
    ok: r.code === 0,
    code: r.code,
    output: r.output,
    durationMs: r.durationMs,
    missing: r.missing,
    timedOut: r.timedOut,
  };
}

/** Résultat d'une vérification non lancée (installation en échec). */
export function skippedCheck(chk) {
  return {
    name: chk.name,
    command: chk.argv.join(" "),
    ok: false,
    code: null,
    output: "non lancé : l'installation des dépendances a échoué",
    durationMs: 0,
    missing: false,
    timedOut: false,
    skipped: true,
  };
}

export async function runChecksFast(eco, only, cfg = {}) {
  const list = eco.checks().filter((chk) => !only || only.includes(chk.name));
  const install = list.find((chk) => chk.name === "install");
  const rest = list.filter((chk) => chk !== install);
  const results = install ? [await runOneCheck(eco, install, cfg)] : [];
  // installation en échec : build / tests échoueraient forcément (« ng: not found »…), inutile de les lancer
  if (install && !results[0].ok && rest.length) {
    for (const chk of rest) results.push(skippedCheck(chk));
    ui.info(
      c.dim(
        `– ${eco.where} · ${rest.map((x) => x.name).join(", ")} non lancé(s) : installation en échec`,
      ),
    );
    return results;
  }
  if (cfg.parallelChecks !== false) {
    results.push(
      ...(await Promise.all(rest.map((chk) => runOneCheck(eco, chk, cfg)))),
    );
  } else {
    for (const chk of rest) results.push(await runOneCheck(eco, chk, cfg));
  }
  return results;
}
