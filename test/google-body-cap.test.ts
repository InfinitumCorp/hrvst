import { test } from "node:test";
import assert from "node:assert/strict";
// @ts-ignore
import { createGoogleChat } from "../src/ai/google.mjs";
// @ts-ignore
import { readTextCapped, readJsonCapped, MAX_REPLY_BYTES, MAX_ERROR_BYTES } from "../src/ai/read-capped.mjs";

const ok = (t: string) => new Response(JSON.stringify({ choices: [{ message: { content: t } }] }));
const listOf = (ids: string[]) => new Response(JSON.stringify({ models: ids.map((n) => ({ name: `models/${n}`, supportedGenerationMethods: ["generateContent"] })) }));

function bigStream(total: number, seen: { bytes: number; cancelled: boolean }) {
  const chunk = new Uint8Array(64 * 1024).fill(0x20);
  return new ReadableStream<Uint8Array>({
    pull(c) {
      if (seen.bytes >= total) return c.close();
      seen.bytes += chunk.length;
      c.enqueue(chunk);
    },
    cancel() { seen.cancelled = true; },
  });
}

test("readTextCapped returns small text and empty string past the cap", async () => {
  assert.equal(await readTextCapped(new Response("location is not supported")), "location is not supported");
  const seen = { bytes: 0, cancelled: false };
  assert.equal(await readTextCapped(new Response(bigStream(10 * MAX_ERROR_BYTES, seen))), "");
  assert.ok(seen.cancelled);
  assert.ok(seen.bytes < 10 * MAX_ERROR_BYTES);
});

test("readJsonCapped still accepts minimal json() test doubles", async () => {
  assert.deepEqual(await readJsonCapped({ json: async () => ({ a: 1 }) }), { a: 1 });
});

test("google: an oversized chat reply cools that model and the next one answers", async () => {
  const seen = { bytes: 0, cancelled: false };
  const used: string[] = [];
  const f = async (u: string, init: any) => {
    if (u.includes("/models")) return listOf(["gemini-2.5-flash", "gemini-2.0-flash"]);
    const m = JSON.parse(init.body).model;
    used.push(m);
    if (m === "gemini-2.5-flash") return new Response(bigStream(50 * MAX_REPLY_BYTES, seen));
    return ok("small");
  };
  const chat = createGoogleChat({ apiKey: "k", fetch: f as any });
  assert.equal(await chat([{ role: "user", content: "x" }]), "small");
  assert.deepEqual(used, ["gemini-2.5-flash", "gemini-2.0-flash"]);
  assert.ok(seen.cancelled);
  assert.ok(seen.bytes <= MAX_REPLY_BYTES + 4 * 64 * 1024);
  used.length = 0;
  await chat([{ role: "user", content: "y" }]);
  assert.deepEqual(used, ["gemini-2.0-flash"]); // the oversized model is cooling
});

test("google: a declared-oversized model list falls back to the static list without reading it", async () => {
  const seen = { bytes: 0, cancelled: false };
  const used: string[] = [];
  const f = async (u: string, init: any) => {
    if (u.includes("/models")) return new Response(bigStream(50 * MAX_REPLY_BYTES, seen), { headers: { "content-length": String(50 * MAX_REPLY_BYTES) } });
    used.push(JSON.parse(init.body).model);
    return ok("fallback");
  };
  const chat = createGoogleChat({ apiKey: "k", fetch: f as any, modelsJson: ["gemini-flash-latest"] });
  assert.equal(await chat([{ role: "user", content: "x" }]), "fallback");
  assert.deepEqual(used, ["gemini-flash-latest"]);
  assert.ok(seen.bytes <= 64 * 1024 * 4);
});

test("google: geo-block is still detected from a capped error body; huge error bodies are not buffered", async () => {
  const geo = createGoogleChat({ apiKey: "k", fetch: (async (u: string) => u.includes("/models") ? listOf(["gemini-2.5-flash"]) : new Response("User location is not supported for the API use.", { status: 400 })) as any });
  await assert.rejects(geo([{ role: "user", content: "x" }]), (e: any) => e.status === 403);
  const seen = { bytes: 0, cancelled: false };
  const big = createGoogleChat({ apiKey: "k", fetch: (async (u: string) => u.includes("/models") ? listOf(["gemini-2.5-flash"]) : new Response(bigStream(50 * MAX_REPLY_BYTES, seen), { status: 500 })) as any });
  await assert.rejects(big([{ role: "user", content: "x" }]), (e: any) => e.status === 500);
  assert.ok(seen.cancelled);
  assert.ok(seen.bytes <= MAX_ERROR_BYTES + 64 * 1024 * 4);
});
