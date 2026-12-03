import { test } from "node:test";
import assert from "node:assert/strict";
// @ts-ignore
import { rankModels, stripThought, createGoogleChat, googleChatFromEnv, googleFirst } from "../src/ai/google.mjs";

const ids = ["gemini-2.5-pro", "gemini-3-pro-preview", "gemini-2.5-flash", "gemini-2.5-flash-lite", "gemini-2.0-flash", "gemma-3-27b-it", "gemma-3-4b-it", "gemini-embedding-001", "gemini-2.5-flash-preview-tts", "gemini-2.5-computer-use-preview"];
const list = () => new Response(JSON.stringify({ models: ids.map((n) => ({ name: `models/${n}`, supportedGenerationMethods: ["generateContent"] })) }));
const ok = (t = "hi") => new Response(JSON.stringify({ choices: [{ message: { content: t } }] }));

test("ranking: junk dropped, gemini-4 and flash lead smart, flash-lite leads fast", () => {
  const r = rankModels(ids);
  assert.equal(r.smart[0], "gemini-2.5-flash");
  assert.equal(r.fast[0], "gemini-2.5-flash-lite");
  assert.ok(!r.smart.some((m: string) => /embed|tts|computer/.test(m)));
  assert.ok(r.smart.indexOf("gemma-3-27b-it") < r.smart.indexOf("gemma-3-4b-it"));
});

test("filter drops every non-chat model family", () => {
  const junk = ["gemini-3-tts", "gemini-3-pro-image", "nano-banana-pro", "gemini-lyria-2", "gemini-omni-1", "gemini-3-transcribe", "gemini-robotics-er", "gemini-2.5-computer-use", "gemini-antigravity-1", "gemini-deep-research-pro", "gemini-3-pro-customtools", "gemini-embedding-2", "gemini-3-flash-live", "gemini-3-flash-audio"];
  const r = rankModels([...junk, "gemini-3.5-flash-lite"]);
  assert.deepEqual(r.smart, ["gemini-3.5-flash-lite"]);
});

test("new order: gemini-4 first, then flash, pro, gemma 31b, lite, gemma 26b", () => {
  const all = ["gemini-4-hydrogen", "gemini-4-argon", "gemini-3.8-flash", "gemini-3.1-pro-preview", "gemma-4-31b-it", "gemma-4-26b-a4b-it", "gemini-3.5-flash-lite", "gemini-flash-lite-latest"];
  const r = rankModels(all);
  assert.deepEqual(r.smart.slice(0, 2).sort(), ["gemini-4-argon", "gemini-4-hydrogen"]);
  assert.deepEqual(r.smart.slice(2), ["gemini-3.8-flash", "gemini-3.1-pro-preview", "gemma-4-31b-it", "gemini-3.5-flash-lite", "gemini-flash-lite-latest", "gemma-4-26b-a4b-it"].slice(0, 6));
  assert.deepEqual(r.fast.slice(0, 4), ["gemini-3.5-flash-lite", "gemini-flash-lite-latest", "gemma-4-26b-a4b-it", "gemma-4-31b-it"]);
  assert.equal(r.fast[4], "gemini-3.8-flash");
});

test("zero-quota 429 cools that model for 24 hours; 503 for about a minute", async () => {
  let t = 0;
  const used: string[] = [];
  const f = async (u: string, init: any) => {
    if (u.includes("/models")) return list();
    const m = JSON.parse(init.body).model;
    used.push(m);
    if (m === "gemini-3-pro-preview") return new Response("Quota exceeded, limit: 0, check your plan and billing", { status: 429 });
    if (/flash/.test(m) && !/lite/.test(m)) return new Response("high demand", { status: 503 });
    return ok("fine");
  };
  const chat = createGoogleChat({ apiKey: "k", fetch: f as any, now: () => t });
  await chat([{ role: "user", content: "x" }], { tier: "smart" });
  assert.ok(used.includes("gemini-3-pro-preview") && used.includes("gemini-2.5-flash"));
  used.length = 0;
  t = 3600_000; // an hour later: the 503 model is back, the zero-quota Pro model is still cooled
  await chat([{ role: "user", content: "x" }]);
  assert.ok(used.includes("gemini-2.5-flash") && !used.includes("gemini-3-pro-preview"));
  used.length = 0;
  t = 25 * 3600_000;
  await chat([{ role: "user", content: "x" }]);
  assert.ok(used.includes("gemini-3-pro-preview"));
});

test("Gemma thought blocks are stripped from the reply", async () => {
  assert.equal(stripThought("<thought>plan more</thought> Answer"), "Answer");
  assert.equal(stripThought("<think>x</think>Hi <thought>keep</thought>"), "Hi <thought>keep</thought>");
  const f = async (u: string) => (u.includes("/models") ? list() : ok("<thought>hmm</thought>The answer."));
  assert.equal(await createGoogleChat({ apiKey: "k", fetch: f as any })([{ role: "user", content: "x" }]), "The answer.");
});

test("429 fails over to the next Google model", async () => {
  const used: string[] = [];
  const f = async (u: string, init: any) => {
    if (u.includes("/models")) return list();
    const m = JSON.parse(init.body).model;
    used.push(m);
    return used.length === 1 ? new Response("quota", { status: 429, headers: { "retry-after": "30" } }) : ok("second");
  };
  const chat = createGoogleChat({ apiKey: "k", fetch: f as any });
  assert.equal(await chat([{ role: "user", content: "x" }]), "second");
  assert.equal(used.length, 2);
  assert.notEqual(used[0], used[1]);
});

test("geo-block is a failover error and cools Google for an hour", async () => {
  let calls = 0;
  let t = 0;
  const f = async (u: string) => {
    if (u.includes("/models")) return list();
    calls++;
    return new Response("User location is not supported for the API use.", { status: 400 });
  };
  const chat = createGoogleChat({ apiKey: "k", fetch: f as any, now: () => t });
  await assert.rejects(chat([{ role: "user", content: "x" }]), { name: "GoogleAiError", status: 403 });
  await assert.rejects(chat([{ role: "user", content: "x" }]), { status: 403 });
  assert.equal(calls, 1);
  const fb = async () => "from fallback";
  const first = googleFirst({ GEMINI_API_KEY: "k" }, [fb], { fetch: f as any });
  assert.equal(await first!([{ role: "user", content: "x" }]), "from fallback");
});

test("list failure uses the static fallback and keeps going", async () => {
  const used: string[] = [];
  const f = async (u: string, init: any) => {
    if (u.includes("/models")) throw new Error("down");
    used.push(JSON.parse(init.body).model);
    return ok();
  };
  await createGoogleChat({ apiKey: "k", fetch: f as any })([{ role: "user", content: "x" }]);
  assert.equal(used[0], "gemini-flash-latest");
});

test("no key means the provider is absent; fallback is used as is", () => {
  assert.equal(googleChatFromEnv({}), null);
  const fb = async () => "x";
  assert.equal(googleFirst({}, [fb]), fb);
  assert.equal(googleFirst({}, [null]), null);
});
