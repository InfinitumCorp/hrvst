import { test } from "node:test";
import assert from "node:assert/strict";
// @ts-ignore
import { validateEntry } from "../src/ai/providers-config.mjs";
// @ts-ignore
import { createRouter, MAX_DISCOVERED } from "../src/ai/providers-adapters.mjs";

const base = { name: "or", kind: "openai", baseUrl: "https://openrouter.ai/api/v1", apiKeyEnv: "OR_KEY", smart: ["m"] };

test("headers: ordinary non-secret headers pass through", () => {
  const e = validateEntry({ ...base, headers: { "HTTP-Referer": "https://hrvst.example", "X-Title": "HRVST", "anthropic-beta": "x", "OpenAI-Organization": 42 } });
  assert.deepEqual(e.headers, { "HTTP-Referer": "https://hrvst.example", "X-Title": "HRVST", "anthropic-beta": "x", "OpenAI-Organization": "42" });
});

test("headers: credential-like names are rejected without echoing the value", () => {
  const secret = "sk-SECRET-0123456789";
  for (const name of ["X-Auth-Token", "x-secret", "api_key", "Cookie", "X-Session-Id", "X-Client-Credential", "x-password"]) {
    assert.throws(() => validateEntry({ ...base, headers: { [name]: secret } }), (err: Error) => !err.message.includes(secret) && /not allowed/.test(err.message), name);
  }
});

test("headers: shape, size and line breaks are checked", () => {
  assert.throws(() => validateEntry({ ...base, headers: "x-title: hi" }), /must be an object/);
  assert.throws(() => validateEntry({ ...base, headers: ["a"] }), /must be an object/);
  assert.throws(() => validateEntry({ ...base, headers: null }), /must be an object/);
  assert.throws(() => validateEntry({ ...base, headers: { "bad name": "v" } }), /plain HTTP tokens/);
  assert.throws(() => validateEntry({ ...base, headers: { "X-Title": "a\r\nX-Injected: 1" } }), /line break/);
  assert.throws(() => validateEntry({ ...base, headers: { "X-Title": "a".repeat(513) } }), /too long/);
  assert.throws(() => validateEntry({ ...base, headers: { "X-Title": { nested: 1 } } }), /must be a string/);
  const many = Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`X-H${i}`, "v"]));
  assert.throws(() => validateEntry({ ...base, headers: many }), /at most 16/);
});

test("auto discovery tries at most MAX_DISCOVERED models per chat", async () => {
  const ids = Array.from({ length: 50 }, (_, i) => ({ id: `model-${i}` }));
  let posts = 0;
  const fetch = async (url: string, init: any) => {
    if (!init?.method) return new Response(JSON.stringify({ data: ids }), { status: 200 });
    posts++;
    return new Response("busy", { status: 503 });
  };
  const chat = createRouter({ name: "local", kind: "openai", baseUrl: "http://localhost:1/v1", smart: "auto", fast: "auto", headers: {} }, { env: {}, fetch });
  await assert.rejects(chat([{ role: "user", content: "hi" }]), /returned 503/);
  assert.equal(posts, MAX_DISCOVERED);
});
