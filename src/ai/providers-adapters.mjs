// Adapters for custom providers. Each maps the repo's neutral messages ([{role, content}]) to a wire format
// and returns text. The router gives them the same fail-over / cool-down rules as the Google provider.
import { stripThought } from "./google.mjs";

export class ProviderError extends Error {
  constructor(message, status) {
    super(message);
    this.name = "ProviderError";
    this.status = status;
  }
}

const SKIP = /embed|tts|image|imagen|audio|whisper|moderation|rerank|transcribe|dall-e|guard/i;
const COOL = 60_000;
const COOL_AUTH = 600_000;
/** Most auto-discovered models tried per chat, so a host listing hundreds of models can't fan one request out. */
export const MAX_DISCOVERED = 8;
/** Largest provider reply read (chat or model list); past this the reply is dropped, not buffered. */
export const MAX_REPLY_BYTES = 2_000_000;

/** The body parsed as JSON, or null when it is not JSON, larger than `max` bytes, or breaks off. */
export async function readJsonCapped(res, max = MAX_REPLY_BYTES) {
  const declared = Number(res.headers?.get?.("content-length"));
  if (Number.isFinite(declared) && declared > max) { await res.body?.cancel?.().catch(() => {}); return null; }
  if (!res.body?.getReader) return res.json().catch(() => null);
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > max) { await reader.cancel().catch(() => {}); return null; }
      chunks.push(value);
    }
  } catch {
    return null;
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) { all.set(c, at); at += c.length; }
  try { return JSON.parse(new TextDecoder().decode(all)); } catch { return null; }
}

const retryMs = (res) => {
  const s = Number(res.headers?.get?.("retry-after"));
  return Number.isFinite(s) && s > 0 ? Math.min(s * 1000, 3600_000) : COOL;
};

/** Wire formats. build() returns { url, headers, body }; read() pulls the text out of a response body. */
export const WIRE = {
  openai: {
    list: (base, key) => ({ url: `${base}/models`, headers: key ? { authorization: `Bearer ${key}` } : {} }),
    ids: (b) => (b?.data ?? []).map((m) => String(m.id)),
    build: (base, key, model, messages, { maxTokens, temperature }) => ({
      url: `${base}/chat/completions`,
      headers: key ? { authorization: `Bearer ${key}` } : {},
      body: { model, messages, temperature, max_tokens: maxTokens, stream: false },
    }),
    read: (b) => {
      const c = b?.choices?.[0]?.message?.content;
      return typeof c === "string" ? c : Array.isArray(c) ? c.map((p) => p?.text || "").join("") : "";
    },
  },
  anthropic: {
    list: (base, key) => ({ url: `${base}/models?limit=100`, headers: { "x-api-key": key ?? "", "anthropic-version": "2023-06-01" } }),
    ids: (b) => (b?.data ?? []).map((m) => String(m.id)),
    build: (base, key, model, messages, { maxTokens, temperature }) => {
      const system = messages.filter((m) => m.role === "system").map((m) => m.content).join("\n\n");
      const turns = messages.filter((m) => m.role !== "system").map((m) => ({ role: m.role === "assistant" ? "assistant" : "user", content: m.content }));
      return {
        url: `${base}/messages`,
        headers: { "x-api-key": key ?? "", "anthropic-version": "2023-06-01" },
        body: { model, max_tokens: maxTokens, temperature, ...(system ? { system } : {}), messages: turns },
      };
    },
    read: (b) => (Array.isArray(b?.content) ? b.content.filter((p) => p?.type === "text").map((p) => p.text).join("") : ""),
  },
};

/**
 * One router per custom provider. Tries its models in order (tier "smart" or "fast"), cooling failed ones,
 * and throws ProviderError when all failed so the caller can move to the next provider.
 */
export function createRouter(entry, { env, fetch: fetchImpl, now = () => Date.now(), timeoutMs = 30_000 }) {
  const wire = WIRE[entry.kind];
  const base = entry.baseUrl ?? "https://api.anthropic.com/v1";
  const doFetch = fetchImpl ?? globalThis.fetch;
  const cool = new Map();
  let hostCool = 0;
  let discovered = null;
  const signalFor = (s) => { const t = AbortSignal.timeout(timeoutMs); return s && typeof AbortSignal.any === "function" ? AbortSignal.any([s, t]) : t; };
  const keyOf = () => (entry.apiKeyEnv ? env[entry.apiKeyEnv] : undefined);

  async function modelsFor(tier, signal) {
    const want = entry[tier];
    if (Array.isArray(want) && want.length) return want;
    const other = entry[tier === "fast" ? "smart" : "fast"];
    if (want !== "auto" && Array.isArray(other) && other.length) return other;
    if (!discovered || now() - discovered.at > 6 * 3600_000) {
      const l = wire.list(base, keyOf());
      try {
        const res = await doFetch(l.url, { headers: { ...l.headers, ...entry.headers }, signal: signalFor(signal) });
        const ids = res.ok ? wire.ids(await readJsonCapped(res)).filter((id) => !SKIP.test(id)).slice(0, MAX_DISCOVERED) : [];
        discovered = { at: ids.length ? now() : now() - 6 * 3600_000 + 60_000, ids };
      } catch { discovered = { at: now() - 6 * 3600_000 + 60_000, ids: [] }; }
    }
    return discovered.ids;
  }

  return async function chat(messages, { signal, tier = "smart", maxTokens = 1200, temperature = 0.2 } = {}) {
    if (now() < hostCool) throw new ProviderError(`${entry.name} is cooling down.`, 503);
    if (entry.apiKeyEnv && !keyOf()) throw new ProviderError(`${entry.name}: ${entry.apiKeyEnv} is not set.`, 401);
    let last = new ProviderError(`No ${entry.name} model answered.`, 502);
    for (const model of await modelsFor(tier, signal)) {
      if ((cool.get(model) ?? 0) > now()) continue;
      const b = wire.build(base, keyOf(), model, messages, { maxTokens, temperature });
      let res;
      try {
        res = await doFetch(b.url, { method: "POST", headers: { "content-type": "application/json", ...b.headers, ...entry.headers }, body: JSON.stringify(b.body), signal: signalFor(signal) });
      } catch (err) {
        if (signal?.aborted) throw err;
        cool.set(model, now() + COOL);
        last = new ProviderError(`Couldn't reach ${entry.name}.`, 502);
        continue;
      }
      if (res.ok) {
        const text = stripThought(wire.read(await readJsonCapped(res)));
        if (text.trim()) return text;
        cool.set(model, now() + COOL);
        continue;
      }
      await res.body?.cancel?.().catch(() => {});
      if (res.status === 401 || res.status === 403) hostCool = now() + COOL_AUTH;
      cool.set(model, now() + (res.status === 429 ? retryMs(res) : COOL * (res.status === 400 || res.status === 404 ? 10 : 1)));
      last = new ProviderError(`${entry.name} returned ${res.status}.`, res.status);
      if (hostCool > now()) break;
    }
    throw last;
  };
}
