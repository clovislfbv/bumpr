// Exécution de commandes sans shell (aucune interpolation possible), avec délai maximal et sortie capturée.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const SECRET_ENV =
  /(TOKEN|SECRET|PASSW|API_?KEY|PRIVATE|CREDENTIAL|^AWS_|^GH_|^GITHUB_|AUTH)/i;

/** Environnement des commandes. stripSecrets : retire les variables sensibles (tests et builds exécutent le code du projet). */
export function commandEnv({ stripSecrets = false, extra = {} } = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (stripSecrets && SECRET_ENV.test(k)) continue;
    env[k] = v;
  }
  return {
    ...env,
    CI: "1",
    FORCE_COLOR: "0",
    NO_COLOR: "1",
    npm_config_fund: "false",
    npm_config_update_notifier: "false",
    PIP_DISABLE_PIP_VERSION_CHECK: "1",
    PYTHONDONTWRITEBYTECODE: "1",
    ...extra,
  };
}

export function which(cmd) {
  if (cmd.includes("/")) return fs.existsSync(cmd) ? cmd : null;
  const exts =
    process.platform === "win32" ? [".cmd", ".exe", ".bat", ""] : [""];
  for (const dir of (process.env.PATH || "").split(path.delimiter)) {
    for (const ext of exts) {
      const full = path.join(dir, cmd + ext);
      try {
        fs.accessSync(full, fs.constants.X_OK);
        return full;
      } catch {
        /* suivant */
      }
    }
  }
  return null;
}

/**
 * Lance [cmd, ...args] dans cwd. Ne rejette jamais : renvoie
 * { code, stdout, stderr, output, timedOut, missing, durationMs, command }.
 */
export function run(
  argv,
  {
    cwd,
    timeoutMs = 600000,
    stripSecrets = false,
    env: extraEnv = {},
    input,
    onOutput,
  } = {},
) {
  const [cmd, ...args] = argv;
  const command = argv.join(" ");
  const t0 = Date.now();
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let child;
    try {
      child = spawn(cmd, args, {
        cwd,
        env: commandEnv({ stripSecrets, extra: extraEnv }),
        shell: process.platform === "win32",
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (err) {
      resolve({
        code: -1,
        stdout: "",
        stderr: String(err),
        output: String(err),
        timedOut: false,
        missing: true,
        durationMs: 0,
        command,
      });
      return;
    }
    const cap = (s, chunk) => (s.length > 4_000_000 ? s : s + chunk);
    const notify = (s) => {
      if (!onOutput) return;
      try {
        onOutput(s);
      } catch {
        /* l'affichage ne doit jamais casser la commande */
      }
    };
    child.stdout.on("data", (d) => {
      const s = d.toString();
      stdout = cap(stdout, s);
      notify(s);
    });
    child.stderr.on("data", (d) => {
      const s = d.toString();
      stderr = cap(stderr, s);
      notify(s);
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 3000).unref();
    }, timeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      const missing = err.code === "ENOENT";
      const msg = missing ? `commande introuvable : ${cmd}` : String(err);
      resolve({
        code: -1,
        stdout,
        stderr: msg,
        output: msg,
        timedOut,
        missing,
        durationMs: Date.now() - t0,
        command,
      });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const output = (stdout + (stderr ? "\n" + stderr : "")).trim();
      resolve({
        code: timedOut ? -1 : (code ?? -1),
        stdout,
        stderr,
        output: timedOut
          ? `${output}\n[délai dépassé : ${Math.round(timeoutMs / 1000)} s]`
          : output,
        timedOut,
        missing: false,
        durationMs: Date.now() - t0,
        command,
      });
    });
    if (input) child.stdin.write(input);
    child.stdin.end();
  });
}

export function tail(text, n = 3000) {
  text = String(text || "");
  return text.length <= n
    ? text
    : `[… ${text.length - n} caractères omis]\n` + text.slice(-n);
}

export function head(text, n = 3000) {
  text = String(text || "");
  return text.length <= n
    ? text
    : text.slice(0, n) + `\n[… tronqué, ${text.length - n} caractères omis]`;
}
