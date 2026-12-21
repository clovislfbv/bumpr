// Configuration : valeurs par défaut, variables d'environnement BUMPR_*, puis options de la ligne de commande.
import os from "node:os";
import path from "node:path";

const int = (v, d) => (Number.isFinite(parseInt(v, 10)) ? parseInt(v, 10) : d);
const float = (v, d) => (Number.isFinite(parseFloat(v)) ? parseFloat(v) : d);

export function normalizeHost(raw) {
  let host = (raw || "http://localhost:11434").trim().replace(/\/+$/, "");
  if (!/^https?:\/\//.test(host)) host = `http://${host}`;
  return host.replace("://0.0.0.0", "://127.0.0.1");
}

export function loadConfig(overrides = {}) {
  const env = process.env;
  const cfg = {
    ollamaHost: normalizeHost(env.OLLAMA_HOST),
    model: env.BUMPR_MODEL || "qwen3:8b",
    fallbackModel: env.BUMPR_FALLBACK_MODEL ?? "qwen2.5:3b",
    think: env.BUMPR_THINK === "true",
    numCtx: int(env.BUMPR_NUM_CTX, 16384),
    temperature: float(env.BUMPR_TEMPERATURE, 0.2),
    seed: int(env.BUMPR_SEED, 42),
    maxRetries: 2,
    requestTimeoutMs: int(env.BUMPR_LLM_TIMEOUT, 300) * 1000,
    maxReactSteps: int(env.BUMPR_MAX_STEPS, 20),
    maxReviewRounds: int(env.BUMPR_MAX_REVIEW_ROUNDS, 2),
    maxReplans: 2,
    outputChars: 4000,
    cmdTimeoutMs: int(env.BUMPR_CMD_TIMEOUT, 600) * 1000,
    // les tests ne devraient jamais prendre 10 min : délai plus court pour ne pas rester bloqué
    testTimeoutMs: int(env.BUMPR_TEST_TIMEOUT, 240) * 1000,
    // build / typecheck / test lancés en parallèle après l'installation
    parallelChecks: env.BUMPR_PARALLEL !== "false",
    // navigateur pour `ng test` (ex. ChromeHeadless) ; vide = celui du projet
    headlessBrowser: env.BUMPR_BROWSER || "",
    // Expo : diagnostic expo-doctor (téléchargé via npx), export de contrôle (web/android/ios, vide = non),
    // autorisation de changer de SDK
    expoDoctor: env.BUMPR_EXPO_DOCTOR !== "false",
    expoExport: env.BUMPR_EXPO_EXPORT || "",
    expoSdkUpgrade: env.BUMPR_EXPO_SDK_UPGRADE === "true",
    // installation cassée au départ : réparation déterministe (ERESOLVE) avant tout le reste,
    // avec en dernier recours un verrou régénéré (remis en place si ça ne suffit pas)
    repairInstall: env.BUMPR_REPAIR_INSTALL !== "false",
    regenLock: env.BUMPR_LOCK_REGEN !== "false",
    home: env.BUMPR_HOME || path.join(os.homedir(), ".bumpr"),
    // options de la commande
    yes: false,
    dryRun: false,
    review: true,
    autoFix: true,
    outdated: false,
    install: false,
    keep: false,
    only: null,
    verbose: false,
  };
  for (const [k, v] of Object.entries(overrides))
    if (v !== undefined) cfg[k] = v;
  return cfg;
}
