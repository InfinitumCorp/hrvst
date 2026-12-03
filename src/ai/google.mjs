// Google free-tier AI (Gemini API via Google AI Studio) for Infinitum products. Zero dependencies.
//
// Key: GEMINI_API_KEY (or GOOGLE_API_KEY), an AI Studio key on the theinfinitumcorp@gmail.com
// project. Server side only; clients never hold it. No key means the provider is absent.
// Model choice is "auto/best": the model list is fetched and ranked, never one hard-coded id.
//
//   const chat = googleChatFromEnv(env);            // null without a key
//   const text = await chat(messages, { signal });  // throws GoogleAiError when every Google model failed

export const GOOGLE_BASE = "https://generativelanguage.googleapis.com/v1beta";
export const STATIC_FALLBACK = ["gemini-flash-latest", "gemini-flash-lite-latest"];
const LIST_TTL_MS = 6 * 3600_000;
const COOL_DEFAULT_MS = 60_000;
const GEO_COOL_MS = 3600_000;
const EXCLUDE = /embed|tts|image|imagen|audio|live|robotics|computer-use|vision|aqa|veo|learnlm|native-audio/i;

export class GoogleAiError extends Error {
  constructor(message, status) {
    super(message);
    this.name = "GoogleAiError";
    this.status = status;
  }
}

function versionOf(id) {
  const m = /(?:gemini|gemma)-(\d+(?:\.\d+)?)/i.exec(id);
  return m ? Number(m[1]) : 0;
}

function sizeOf(id) {
  const m = /(\d+)b\b/i.exec(id);
  return m ? Number(m[1]) : 0;
}

const stable = (id) => !/preview|exp|-\d{2}-\d{2}|thinking/i.test(id);
const byNewest = (a, b) => versionOf(b) - versionOf(a) || Number(stable(b)) - Number(stable(a)) || sizeOf(b) - sizeOf(a) || a.localeCompare(b);

/** Ranks model ids into { smart, fast } lists. Input: ids like "gemini-2.5-pro" (no "models/" prefix). */
export function rankModels(ids) {
  const ok = [...new Set(ids)].filter((id) => /^(gemini|gemma)/i.test(id) && !EXCLUDE.test(id));
  const pick = (re) => ok.filter((id) => re.test(id)).sort(byNewest);
  const pro = pick(/gemini.*-pro/i);
  const lite = pick(/gemini.*flash-lite/i);
  const flash = pick(/gemini.*flash/i).filter((id) => !/lite/i.test(id));
  const gemma = pick(/^gemma/i);
  const uniq = (a) => [...new Set(a)];
  return {
    smart: uniq([...pro, ...flash, ...lite, ...gemma]),
    fast: uniq([...lite, ...flash, ...gemma, ...pro]),
  };
}

function retryAfterMs(res) {
  const s = Number(res.headers?.get?.("retry-after"));
  return Number.isFinite(s) && s > 0 ? Math.min(s * 1000, 3600_000) : COOL_DEFAULT_MS;
}

/**
 * Google free-tier chat router. Returns (messages, { signal, tier }) => text.
 * tier "smart" (best, default) or "fast" (auto). Throws GoogleAiError when every model failed,
 * so a caller can fall through to its other providers.
 */
export function createGoogleChat({ apiKey, fetch: fetchImpl, now = () => Date.now(), timeoutMs = 30_000, smartModel, fastModel, modelsJson, base = GOOGLE_BASE } = {}) {
  if (!apiKey) throw new Error("GEMINI_API_KEY is not set");
  const doFetch = fetchImpl ?? globalThis.fetch;
  let list = null; // { at, ranked }
  let hostCoolUntil = 0;
  const cool = new Map();

  const call = (url, init, signal) => {
    const t = AbortSignal.timeout(timeoutMs);
    return doFetch(url, { ...init, signal: signal && typeof AbortSignal.any === "function" ? AbortSignal.any([signal, t]) : t });
  };

  async function ranked(signal) {
    if (list && now() - list.at < LIST_TTL_MS) return list.ranked;
    let ranking = null;
    try {
      const res = await call(`${base}/models?pageSize=200`, { headers: { "x-goog-api-key": apiKey } }, signal);
      if (res.ok) {
        const body = await res.json().catch(() => null);
        const ids = (body?.models ?? []).filter((m) => (m.supportedGenerationMethods ?? []).includes("generateContent")).map((m) => String(m.name).replace(/^models\//, ""));
        if (ids.length) ranking = rankModels(ids);
      }
    } catch {
      /* fall through to the fallback list */
    }
    if (!ranking) {
      const ids = Array.isArray(modelsJson) && modelsJson.length ? modelsJson : STATIC_FALLBACK;
      ranking = { smart: ids, fast: [...ids].reverse() };
      list = { at: now() - LIST_TTL_MS + 60_000, ranked: ranking }; // retry the list in a minute
      return ranking;
    }
    list = { at: now(), ranked: ranking };
    return ranking;
  }

  return async function chat(messages, { signal, tier = "smart", maxTokens = 1200, temperature = 0.2 } = {}) {
    if (now() < hostCoolUntil) throw new GoogleAiError("Google AI is not available from here.", 403);
    const pin = tier === "fast" ? fastModel : smartModel;
    const r = await ranked(signal);
    const order = [...new Set([...(pin ? [pin] : []), ...(tier === "fast" ? r.fast : r.smart)])];
    let last = new GoogleAiError("No Google model answered.", 502);
    for (const model of order) {
      if ((cool.get(model) ?? 0) > now()) continue;
      let res;
      try {
        res = await call(`${base}/openai/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
          body: JSON.stringify({ model, messages, temperature, max_tokens: maxTokens, stream: false }),
        }, signal);
      } catch (err) {
        if (signal?.aborted) throw err;
        cool.set(model, now() + COOL_DEFAULT_MS);
        last = new GoogleAiError("Couldn't reach Google AI.", 502);
        continue;
      }
      if (res.ok) {
        const c = (await res.json().catch(() => null))?.choices?.[0]?.message?.content;
        const text = typeof c === "string" ? c : Array.isArray(c) ? c.map((p) => p?.text || "").join("") : "";
        if (text.trim()) return text;
        cool.set(model, now() + COOL_DEFAULT_MS);
        continue;
      }
      const detail = await res.text().catch(() => "");
      if (res.status === 400 && /location is not supported/i.test(detail)) {
        hostCoolUntil = now() + GEO_COOL_MS; // geo-block: every model fails the same way
        throw new GoogleAiError("Google AI doesn't serve this region.", 403);
      }
      cool.set(model, now() + (res.status === 429 ? retryAfterMs(res) : COOL_DEFAULT_MS * (res.status === 400 ? 10 : 1)));
      last = new GoogleAiError(`Google AI returned ${res.status}.`, res.status);
    }
    throw last;
  };
}

/** Google chat from GEMINI_API_KEY / GOOGLE_API_KEY; null when no key is set. */
export function googleChatFromEnv(env = globalThis.process?.env ?? {}, { fetch, now } = {}) {
  const apiKey = env.GEMINI_API_KEY || env.GOOGLE_API_KEY;
  if (!apiKey) return null;
  let modelsJson;
  try {
    modelsJson = env.GEMINI_MODELS_JSON ? JSON.parse(env.GEMINI_MODELS_JSON) : undefined;
  } catch {
    modelsJson = undefined;
  }
  return createGoogleChat({ apiKey, fetch, now, smartModel: env.GEMINI_SMART_MODEL || undefined, fastModel: env.GEMINI_FAST_MODEL || undefined, modelsJson });
}

/**
 * Google first, then the product's existing providers. `fallbacks` are chat functions tried in order.
 * With no Google key this is just the first fallback (or null).
 */
export function googleFirst(env, fallbacks = [], opts = {}) {
  const order = (env.AI_PROVIDER_ORDER || "google").split(",").map((s) => s.trim().toLowerCase());
  const google = googleChatFromEnv(env, opts);
  const rest = fallbacks.filter(Boolean);
  if (!google) return rest[0] ?? null;
  const chains = order[0] === "google" || !order.includes("google") ? [google, ...rest] : [...rest, google];
  return async function chat(messages, o) {
    let err;
    for (const c of chains) {
      try {
        return await c(messages, o);
      } catch (e) {
        if (o?.signal?.aborted) throw e;
        err = e;
      }
    }
    throw err;
  };
}
