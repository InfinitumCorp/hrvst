// Parses and validates AI_PROVIDERS_JSON / AI_PROVIDERS_FILE entries. Keys are never stored here:
// each entry names an env var (apiKeyEnv) and the key is read from it at call time.
import { readFileSync } from "node:fs";

export const KINDS = ["openai", "anthropic", "gemini"];
const KEY_FIELDS = /^(api[-_]?key|key|token|secret|password|authorization|bearer)$/i;
const SECRET_HEADERS = /^(authorization|x-api-key|api-key|x-goog-api-key|proxy-authorization|cookie)$/i;
// Any header whose name looks like it carries a credential (x-auth-token, x-secret, api_key, ...).
const SECRET_HEADER_HINT = /(key|token|secret|passw|auth|cookie|session|credential)/i;
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,64}$/;
const MAX_HEADERS = 16;
const MAX_HEADER_VALUE = 512;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const LOCAL = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\]|host\.containers\.internal|host\.docker\.internal)$/i;

function models(v, field) {
  if (v === undefined) return [];
  if (v === "auto") return "auto";
  if (Array.isArray(v) && v.every((m) => typeof m === "string" && m.trim())) return v.map((m) => m.trim());
  throw new Error(`${field} must be "auto" or a list of model ids`);
}

/** Validates one entry; returns the normalised entry or throws an Error (message never contains a key). */
export function validateEntry(e) {
  if (!e || typeof e !== "object" || Array.isArray(e)) throw new Error("entry must be an object");
  for (const k of Object.keys(e)) if (KEY_FIELDS.test(k)) throw new Error(`"${k}" is not allowed: put the key in an env var and name it with apiKeyEnv`);
  const name = String(e.name ?? "").trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(name)) throw new Error("name must be 1-32 letters, digits, - or _");
  if (name === "google" || name === "default") throw new Error(`name "${name}" is reserved`);
  if (!KINDS.includes(e.kind)) throw new Error(`kind must be one of ${KINDS.join(", ")}`);
  if (e.apiKeyEnv !== undefined && !(typeof e.apiKeyEnv === "string" && ENV_NAME.test(e.apiKeyEnv) && /^[A-Z0-9_]+$/.test(e.apiKeyEnv))) {
    throw new Error("apiKeyEnv must be the NAME of an env var (like MISTRAL_API_KEY), not a key");
  }
  let baseUrl = e.baseUrl === undefined ? undefined : String(e.baseUrl).trim().replace(/\/+$/, "");
  if (baseUrl === undefined && e.kind === "openai") throw new Error("baseUrl is required for kind openai");
  if (baseUrl !== undefined) {
    let u;
    try { u = new URL(baseUrl); } catch { throw new Error("baseUrl is not a valid URL"); }
    if (u.username || u.password || /[?#]/.test(baseUrl)) throw new Error("baseUrl must not carry credentials or a query");
    if (u.protocol !== "https:" && !(u.protocol === "http:" && LOCAL.test(u.hostname))) throw new Error("baseUrl must be https (http only for localhost)");
  }
  const headers = {};
  if (e.headers !== undefined && (e.headers === null || typeof e.headers !== "object" || Array.isArray(e.headers))) {
    throw new Error("headers must be an object of name: value");
  }
  const pairs = Object.entries(e.headers ?? {});
  if (pairs.length > MAX_HEADERS) throw new Error(`at most ${MAX_HEADERS} headers are allowed`);
  for (const [k, v] of pairs) {
    if (!HEADER_NAME.test(k)) throw new Error("header names must be plain HTTP tokens (letters, digits, -)");
    if (SECRET_HEADERS.test(k) || SECRET_HEADER_HINT.test(k)) throw new Error(`header "${k}" is not allowed: use apiKeyEnv`);
    if (typeof v !== "string" && typeof v !== "number") throw new Error(`header "${k}" must be a string`);
    const s = String(v);
    if (s.length > MAX_HEADER_VALUE || /[\r\n\0]/.test(s)) throw new Error(`header "${k}" value is too long or has a line break`);
    headers[k] = s;
  }
  const priority = e.priority === undefined ? 50 : Number(e.priority);
  if (!Number.isFinite(priority)) throw new Error("priority must be a number");
  return { name, kind: e.kind, baseUrl, apiKeyEnv: e.apiKeyEnv, smart: models(e.smart, "smart"), fast: models(e.fast, "fast"), priority, headers, enabled: e.enabled !== false };
}

/** Reads entries from env. Returns { entries, warnings }; a bad entry yields one warning and is skipped. */
export function parseProviders(env = globalThis.process?.env ?? {}, { readFile = (p) => readFileSync(p, "utf8") } = {}) {
  const warnings = [];
  const raw = [];
  const load = (label, get) => {
    try {
      const v = JSON.parse(get());
      if (!Array.isArray(v)) throw new Error("must be a JSON array");
      for (const item of v) raw.push(item);
    } catch (err) {
      warnings.push(`${label}: ${err instanceof SyntaxError ? "invalid JSON" : err.message}`);
    }
  };
  if (env.AI_PROVIDERS_JSON?.trim()) load("AI_PROVIDERS_JSON", () => env.AI_PROVIDERS_JSON);
  if (env.AI_PROVIDERS_FILE?.trim()) load("AI_PROVIDERS_FILE", () => readFile(env.AI_PROVIDERS_FILE));
  const entries = [];
  const seen = new Set();
  raw.forEach((e, i) => {
    try {
      const v = validateEntry(e);
      if (seen.has(v.name)) throw new Error(`duplicate name "${v.name}"`);
      seen.add(v.name);
      if (v.enabled) entries.push(v);
    } catch (err) {
      warnings.push(`provider #${i + 1}${e?.name ? ` (${String(e.name).slice(0, 32)})` : ""}: ${err.message}`);
    }
  });
  return { entries, warnings };
}
