// Pluggable AI provider registry. Google (priority 10) and any providers named in AI_PROVIDERS_JSON /
// AI_PROVIDERS_FILE are ordered by priority, then the product's existing fallbacks keep their order after them.
// AI_PROVIDER_ORDER (comma-separated names: google, default, or a custom name) still overrides.
import { createGoogleChat, googleChatFromEnv } from "./google.mjs";
import { parseProviders } from "./providers-config.mjs";
import { createRouter } from "./providers-adapters.mjs";

export { parseProviders, validateEntry } from "./providers-config.mjs";
export { ProviderError } from "./providers-adapters.mjs";

const FALLBACK_PRIORITY = 100;

function buildCustom(entry, env, o) {
  if (entry.kind === "gemini") {
    const apiKey = entry.apiKeyEnv ? env[entry.apiKeyEnv] : undefined;
    if (!apiKey) throw new Error(`${entry.apiKeyEnv ?? "apiKeyEnv"} is not set`);
    const first = (v) => (Array.isArray(v) && v.length ? v[0] : undefined);
    return createGoogleChat({ apiKey, fetch: o.fetch, now: o.now, base: entry.baseUrl, smartModel: first(entry.smart), fastModel: first(entry.fast) });
  }
  return createRouter(entry, { env, fetch: o.fetch, now: o.now });
}

/** The ordered provider list: [{ name, priority, chat }]. Bad entries are skipped; warn() is called once each. */
export function buildProviders(env, fallbacks = [], o = {}) {
  const warn = o.warn ?? ((m) => console.warn(`[ai] ${m}`));
  const { entries, warnings } = parseProviders(env, o);
  warnings.forEach(warn);
  const list = [];
  const google = googleChatFromEnv(env, o);
  if (google) list.push({ name: "google", priority: 10, chat: google });
  for (const e of entries) {
    try {
      list.push({ name: e.name, priority: e.priority, chat: buildCustom(e, env, o) });
    } catch (err) {
      warn(`provider ${e.name}: ${err.message}`);
    }
  }
  fallbacks.filter(Boolean).forEach((chat, i) => list.push({ name: "default", priority: FALLBACK_PRIORITY + i, chat }));
  const order = (env.AI_PROVIDER_ORDER || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  const gi = order.indexOf("google");
  const rank = (p) => {
    const i = order.indexOf(p.name);
    if (i >= 0) return i;
    if (p.name === "default" && gi > 0 && !order.includes("default")) return gi - 0.5; // old rule: "x,google" puts google last
    return order.length;
  };
  return list.map((p, i) => ({ ...p, i })).sort((a, b) => rank(a) - rank(b) || a.priority - b.priority || a.i - b.i);
}

/** One chat function that tries every provider in order; null when there are none. */
export function aiChain(env, fallbacks = [], o = {}) {
  const list = buildProviders(env, fallbacks, o);
  if (!list.length) return null;
  if (list.length === 1) return list[0].chat;
  return async function chat(messages, opts) {
    let err;
    for (const p of list) {
      try {
        return await p.chat(messages, opts);
      } catch (e) {
        if (opts?.signal?.aborted) throw e;
        err = e;
      }
    }
    throw err;
  };
}
