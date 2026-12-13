// Outbound calls that carry a key and a person's words (@conjure, @scalvs, the @search answer model) must not
// follow redirects. fetch follows them by default: a 307/308 sends the same POST body to whatever host the
// reply names, and although Authorization is dropped on a cross-origin hop, x-api-key and x-goog-api-key are not.
// The clients are synced copies (don't edit them here), so HRVST hands them this fetch instead.
//
// Not for the search routes' own `fetch` option: that one also replaces the crawler's public-only page fetch.
import { aiChain } from "./ai/providers.mjs";
import { createConjure } from "./conjure/conjure.mjs";
import { chatFromEnv } from "./search/search.mjs";

/** fetch that fails on any 3xx. Each client reports that as its service being unreachable. */
export const noRedirectFetch: typeof fetch = (input, init) => fetch(input, { ...init, redirect: "error" });

/** The @conjure client from CONJURE_URL and CONJURE_PRODUCT_KEY; null when unset or invalid. */
export function conjureClient(env: NodeJS.ProcessEnv) {
  if (!env.CONJURE_URL || !env.CONJURE_PRODUCT_KEY) return null;
  try {
    return createConjure({ url: env.CONJURE_URL, key: env.CONJURE_PRODUCT_KEY, fetch: noRedirectFetch });
  } catch {
    return null; // conjureRoutesFromEnv reads the same settings and logs why @conjure is off.
  }
}

/** The model chain that writes @search answers: Google and AI_PROVIDERS_* first, then AI_BASE_URL / OmniRoute. */
export function searchAnswerChat(env: NodeJS.ProcessEnv) {
  return aiChain(env, [chatFromEnv(env, { fetch: noRedirectFetch })], { fetch: noRedirectFetch });
}
