// Client Ollama local (portage du client de PatchPilot) : appel natif d'outils, sorties JSON structurées,
// nouvelles tentatives avec backoff, modèle de repli, comptage des tokens par rôle.

const THINK_RE = /<think>[\s\S]*?<\/think>/g;

export class LLMError extends Error {}

export function extractJson(text) {
  text = String(text || '')
    .replace(THINK_RE, '')
    .trim();
  try {
    const v = JSON.parse(text);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch {
    /* recherche du premier objet équilibré */
  }
  let start = text.indexOf('{');
  while (start !== -1) {
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === '{') depth++;
      else if (ch === '}' && --depth === 0) {
        try {
          const v = JSON.parse(text.slice(start, i + 1));
          if (v && typeof v === 'object' && !Array.isArray(v)) return v;
        } catch {
          /* objet suivant */
        }
        break;
      }
    }
    start = text.indexOf('{', start + 1);
  }
  return null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class OllamaClient {
  constructor(cfg) {
    this.cfg = cfg;
    this.calls = [];
  }

  async availableModels() {
    const r = await fetch(this.cfg.ollamaHost + '/api/tags', { signal: AbortSignal.timeout(10000) });
    if (!r.ok) throw new LLMError(`HTTP ${r.status}`);
    const data = await r.json();
    return (data.models || []).map((m) => m.name);
  }

  async check() {
    let models;
    try {
      models = await this.availableModels();
    } catch (err) {
      throw new LLMError(`Ollama injoignable sur ${this.cfg.ollamaHost} (${err.message}). Lance « ollama serve ».`);
    }
    const has = (m) => models.includes(m) || models.includes(`${m}:latest`);
    if (!has(this.cfg.model)) {
      throw new LLMError(`Le modèle ${this.cfg.model} n'est pas installé (ollama pull ${this.cfg.model}). Disponibles : ${models.join(', ') || 'aucun'}`);
    }
    if (this.cfg.fallbackModel && !has(this.cfg.fallbackModel)) this.cfg.fallbackModel = '';
    return models;
  }

  /** Appel avec nouvelles tentatives puis bascule vers le modèle de repli. */
  async chat(messages, { role = 'agent', tools, format, notes = '' } = {}) {
    const models = [this.cfg.model];
    if (this.cfg.fallbackModel && this.cfg.fallbackModel !== this.cfg.model) models.push(this.cfg.fallbackModel);
    let attempt = 0;
    let last;
    for (const model of models) {
      for (let i = 0; i <= this.cfg.maxRetries; i++) {
        attempt++;
        try {
          return await this.#call(model, messages, { tools, format, role, attempt, notes, fallback: model !== models[0] });
        } catch (err) {
          last = err;
          await sleep(Math.min(500 * 2 ** i, 4000));
        }
      }
    }
    throw new LLMError(`échec de l'appel au modèle après ${attempt} tentatives : ${last?.message}`);
  }

  async #call(model, messages, { tools, format, role, attempt, notes, fallback }) {
    const payload = {
      model,
      messages,
      stream: false,
      keep_alive: '30m',
      options: { temperature: this.cfg.temperature, num_ctx: this.cfg.numCtx, seed: this.cfg.seed },
    };
    if (tools?.length) payload.tools = tools;
    if (format) payload.format = format;
    if (model.startsWith('qwen3')) payload.think = this.cfg.think;
    const t0 = Date.now();
    const record = { role, model, attempt, notes, fallback, status: 'ok', promptTokens: 0, completionTokens: 0, latencyMs: 0 };
    let resp;
    try {
      resp = await fetch(this.cfg.ollamaHost + '/api/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(this.cfg.requestTimeoutMs),
      });
    } catch (err) {
      this.calls.push({ ...record, status: 'error_network', latencyMs: Date.now() - t0 });
      throw new LLMError(err.message);
    }
    record.latencyMs = Date.now() - t0;
    if (!resp.ok) {
      const body = await resp.text().catch(() => '');
      this.calls.push({ ...record, status: `error_http_${resp.status}` });
      throw new LLMError(`HTTP ${resp.status} : ${body.slice(0, 300)}`);
    }
    const data = await resp.json();
    const msg = data.message || {};
    const content = String(msg.content || '')
      .replace(THINK_RE, '')
      .trim();
    const toolCalls = msg.tool_calls || [];
    record.promptTokens = data.prompt_eval_count ?? Math.ceil(JSON.stringify(messages).length / 4);
    record.completionTokens = data.eval_count ?? Math.ceil(content.length / 4);
    const empty = !content && !toolCalls.length;
    record.status = empty ? 'error_empty' : fallback ? 'ok_fallback' : 'ok';
    this.calls.push(record);
    if (empty) throw new LLMError('réponse vide du modèle');
    return {
      content,
      toolCalls,
      model,
      assistantMessage() {
        const m = { role: 'assistant', content };
        if (toolCalls.length) m.tool_calls = toolCalls;
        return m;
      },
    };
  }

  /** Sortie structurée : schéma JSON imposé côté Ollama, puis une réparation si besoin. */
  async chatJson(messages, { role, schema, notes = '' }) {
    let resp = await this.chat(messages, { role, format: schema, notes });
    let data = extractJson(resp.content);
    if (!data) {
      const repair = [
        ...messages,
        resp.assistantMessage(),
        { role: 'user', content: "Ta réponse n'est pas un JSON valide. Renvoie UNIQUEMENT l'objet JSON demandé." },
      ];
      resp = await this.chat(repair, { role, format: schema, notes: `${notes} | repair_json` });
      data = extractJson(resp.content);
    }
    if (!data) throw new LLMError('sortie JSON invalide après réparation');
    return data;
  }

  usage() {
    const byRole = {};
    let prompt = 0;
    let completion = 0;
    let latency = 0;
    for (const call of this.calls) {
      prompt += call.promptTokens;
      completion += call.completionTokens;
      latency += call.latencyMs;
      const r = (byRole[call.role] ||= { calls: 0, tokens: 0 });
      r.calls++;
      r.tokens += call.promptTokens + call.completionTokens;
    }
    return {
      calls: this.calls.length,
      failed: this.calls.filter((x) => x.status.startsWith('error')).length,
      fallback: this.calls.filter((x) => x.status === 'ok_fallback').length,
      promptTokens: prompt,
      completionTokens: completion,
      latencyMs: latency,
      byRole,
    };
  }
}
