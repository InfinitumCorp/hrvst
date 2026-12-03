import { test } from "node:test";
import assert from "node:assert/strict";
// @ts-ignore
import { rankModels, createGoogleChat, googleChatFromEnv, googleFirst } from "../src/ai/google.mjs";

const ids = ["gemini-2.5-pro", "gemini-3-pro-preview", "gemini-2.5-flash", "gemini-2.5-flash-lite", "gemini-2.0-flash", "gemma-3-27b-it", "gemma-3-4b-it", "gemini-embedding-001", "gemini-2.5-flash-preview-tts", "gemini-2.5-computer-use-preview"];
const list = () => new Response(JSON.stringify({ models: ids.map((n) => ({ name: `models/${n}`, supportedGenerationMethods: ["generateContent"] })) }));
const ok = (t = "hi") => new Response(JSON.stringify({ choices: [{ message: { content: t } }] }));

test("ranking: newest pro first for smart, flash-lite first for fast, junk dropped", () => {
  const r = rankModels(ids);
  assert.equal(r.smart[0], "gemini-3-pro-preview");
  assert.equal(r.fast[0], "gemini-2.5-flash-lite");
  assert.ok(!r.smart.some((m: string) => /embed|tts|computer/.test(m)));
  assert.ok(r.smart.indexOf("gemma-3-27b-it") < r.smart.indexOf("gemma-3-4b-it"));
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
