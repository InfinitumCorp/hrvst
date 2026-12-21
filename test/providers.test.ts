import { test } from "node:test";
import assert from "node:assert/strict";
// @ts-ignore
import { parseProviders, buildProviders, aiChain } from "../src/ai/providers.mjs";

const msgs = [{ role: "system", content: "be brief" }, { role: "user", content: "hi" }];
const mistral = { name: "mistral", kind: "openai", baseUrl: "https://api.mistral.ai/v1/", apiKeyEnv: "MISTRAL_API_KEY", smart: ["m-large"], fast: ["m-small"], priority: 20 };
const claude = { name: "claude", kind: "anthropic", apiKeyEnv: "ANTHROPIC_API_KEY", smart: ["c-son"], fast: ["c-hai"], priority: 30 };
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });

test("parse: valid entries are normalised, bad ones warn once and are skipped", () => {
  const bad = [{ name: "x", kind: "nope" }, { name: "y", kind: "openai" }, { name: "google", kind: "openai", baseUrl: "https://a.b" }, "str"];
  const { entries, warnings } = parseProviders({ AI_PROVIDERS_JSON: JSON.stringify([mistral, ...bad, { ...claude, enabled: false }]) });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].baseUrl, "https://api.mistral.ai/v1");
  assert.equal(warnings.length, 4);
  assert.equal(parseProviders({ AI_PROVIDERS_JSON: "{not json" }).warnings.length, 1);
  const fromFile = parseProviders({ AI_PROVIDERS_FILE: "p.json" }, { readFile: () => JSON.stringify([claude]) });
  assert.equal(fromFile.entries[0].name, "claude");
});

test("a literal key is rejected and never echoed", () => {
  const secret = "sk-live-ABCDEF1234567890";
  const cases = [{ ...mistral, apiKey: secret }, { ...mistral, apiKeyEnv: secret }, { ...mistral, headers: { Authorization: `Bearer ${secret}` } }, { ...mistral, headers: { "x-api-key": secret } }];
  for (const c of cases) {
    const { entries, warnings } = parseProviders({ AI_PROVIDERS_JSON: JSON.stringify([c]) });
    assert.equal(entries.length, 0);
    assert.equal(warnings.length, 1);
    assert.ok(!warnings[0].includes(secret));
  }
  assert.equal(parseProviders({ AI_PROVIDERS_JSON: JSON.stringify([{ ...mistral, baseUrl: "http://evil.example/v1" }]) }).entries.length, 0);
  assert.equal(parseProviders({ AI_PROVIDERS_JSON: JSON.stringify([{ ...mistral, baseUrl: "http://localhost:11434/v1" }]) }).entries.length, 1);
});

test("priority: google 10, custom by priority, existing fallbacks after; AI_PROVIDER_ORDER overrides", () => {
  const fb = async () => "fb";
  const env: Record<string, string> = { GEMINI_API_KEY: "g", MISTRAL_API_KEY: "m", ANTHROPIC_API_KEY: "a", AI_PROVIDERS_JSON: JSON.stringify([claude, mistral]) };
  const names = (e: Record<string, string>) => buildProviders(e, [fb], { warn() {} }).map((p: any) => p.name);
  assert.deepEqual(names(env), ["google", "mistral", "claude", "default"]);
  assert.deepEqual(names({ ...env, AI_PROVIDER_ORDER: "claude,google" }), ["claude", "default", "google", "mistral"]);
  assert.deepEqual(names({ ...env, AI_PROVIDER_ORDER: "default,google" }), ["default", "google", "mistral", "claude"]);
});

test("openai adapter: bearer key, base URL, model list in order, reply text", async () => {
  const seen: any[] = [];
  const f = async (u: string, init: any) => { seen.push({ u, init }); return json({ choices: [{ message: { content: "pong" } }] }); };
  const chat = aiChain({ MISTRAL_API_KEY: "kk", AI_PROVIDERS_JSON: JSON.stringify([mistral]) }, [], { fetch: f as any })!;
  assert.equal(await chat(msgs, { tier: "fast" }), "pong");
  assert.equal(seen[0].u, "https://api.mistral.ai/v1/chat/completions");
  assert.equal(seen[0].init.headers.authorization, "Bearer kk");
  assert.equal(JSON.parse(seen[0].init.body).model, "m-small");
});

test("anthropic adapter: x-api-key, version header, system split out, text blocks joined", async () => {
  let call: any;
  const f = async (u: string, init: any) => { call = { u, init }; return json({ content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] }); };
  const chat = aiChain({ ANTHROPIC_API_KEY: "ak", AI_PROVIDERS_JSON: JSON.stringify([claude]) }, [], { fetch: f as any })!;
  assert.equal(await chat(msgs), "ab");
  assert.equal(call.u, "https://api.anthropic.com/v1/messages");
  assert.equal(call.init.headers["x-api-key"], "ak");
  assert.equal(call.init.headers["anthropic-version"], "2023-06-01");
  const body = JSON.parse(call.init.body);
  assert.equal(body.system, "be brief");
  assert.deepEqual(body.messages, [{ role: "user", content: "hi" }]);
});

test("auto discovers models from GET /models (local Ollama, no key)", async () => {
  const urls: string[] = [];
  const f = async (u: string) => { urls.push(u); return u.endsWith("/models") ? json({ data: [{ id: "llama3" }, { id: "nomic-embed-text" }] }) : json({ choices: [{ message: { content: "ok" } }] }); };
  const e = { name: "ollama", kind: "openai", baseUrl: "http://localhost:11434/v1", smart: "auto", fast: "auto" };
  const chat = aiChain({ AI_PROVIDERS_JSON: JSON.stringify([e]) }, [], { fetch: f as any })!;
  assert.equal(await chat(msgs), "ok");
  assert.deepEqual(urls, ["http://localhost:11434/v1/models", "http://localhost:11434/v1/chat/completions"]);
});

test("failover: a failing custom provider hands over to the next, then the fallback", async () => {
  const f = async (u: string) => (u.includes("mistral") ? json({ error: "busy" }, 503) : json({ content: [{ type: "text", text: "from claude" }] }));
  const env = { MISTRAL_API_KEY: "m", ANTHROPIC_API_KEY: "a", AI_PROVIDERS_JSON: JSON.stringify([mistral, claude]) };
  assert.equal(await aiChain(env, [], { fetch: f as any })!(msgs), "from claude");
  const down = async () => json({ error: "x" }, 500);
  assert.equal(await aiChain(env, [async () => "fallback"], { fetch: down as any })!(msgs), "fallback");
  await assert.rejects(aiChain(env, [], { fetch: down as any })!(msgs), { status: 500 });
});

test("missing key env var: provider skipped at call time, chain continues; no providers means null", async () => {
  const env = { AI_PROVIDERS_JSON: JSON.stringify([mistral]) };
  assert.equal(await aiChain(env, [async () => "fb"], { fetch: (async () => json({})) as any })!(msgs), "fb");
  assert.equal(aiChain({}, []), null);
});

test("parse: a very large provider array does not overflow the stack", () => {
  const big = Array.from({ length: 300_000 }, () => 0);
  const { entries, warnings } = parseProviders({ AI_PROVIDERS_JSON: JSON.stringify(big) });
  assert.equal(entries.length, 0);
  assert.equal(warnings.length, big.length);
});
