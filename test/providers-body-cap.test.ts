import { test } from "node:test";
import assert from "node:assert/strict";
// @ts-ignore
import { createRouter, readJsonCapped, MAX_REPLY_BYTES } from "../src/ai/providers-adapters.mjs";

const entry = { name: "or", kind: "openai", baseUrl: "http://localhost:1/v1", smart: ["a", "b"], headers: {} };
const reply = (text: string) => JSON.stringify({ choices: [{ message: { content: text } }] });

/** A streamed body of `total` bytes; records how many bytes the reader actually pulled. */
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

test("readJsonCapped parses small bodies and rejects bad JSON", async () => {
  assert.deepEqual(await readJsonCapped(new Response('{"ok":1}')), { ok: 1 });
  assert.equal(await readJsonCapped(new Response("not json")), null);
  assert.equal(await readJsonCapped(new Response('{"x":"' + "a".repeat(200) + '"}'), 100), null);
});

test("readJsonCapped stops reading and cancels past the cap", async () => {
  const seen = { bytes: 0, cancelled: false };
  assert.equal(await readJsonCapped(new Response(bigStream(50 * MAX_REPLY_BYTES, seen))), null);
  assert.ok(seen.cancelled, "stream cancelled");
  assert.ok(seen.bytes < MAX_REPLY_BYTES + 512 * 1024, `read ${seen.bytes} bytes`);
});

test("readJsonCapped drops a body whose declared length is over the cap without reading it", async () => {
  const seen = { bytes: 0, cancelled: false };
  const res = new Response(bigStream(4 * MAX_REPLY_BYTES, seen), { headers: { "content-length": String(4 * MAX_REPLY_BYTES) } });
  assert.equal(await readJsonCapped(res), null);
  assert.ok(seen.bytes <= 128 * 1024);
});

test("an oversized chat reply cools that model and the next model answers", async () => {
  const tried: string[] = [];
  const fetch = async (_url: string, init: any) => {
    const model = JSON.parse(init.body).model;
    tried.push(model);
    if (model === "a") return new Response(bigStream(3 * MAX_REPLY_BYTES, { bytes: 0, cancelled: false }), { status: 200 });
    return new Response(reply("hello"), { status: 200 });
  };
  const chat = createRouter(entry, { env: {}, fetch });
  assert.equal(await chat([{ role: "user", content: "hi" }]), "hello");
  assert.equal(await chat([{ role: "user", content: "hi" }]), "hello");
  assert.deepEqual(tried, ["a", "b", "b"]);
});

test("an oversized model list counts as no models found", async () => {
  let posts = 0;
  const fetch = async (_url: string, init: any) => {
    if (!init?.method) return new Response(bigStream(3 * MAX_REPLY_BYTES, { bytes: 0, cancelled: false }), { status: 200 });
    posts++;
    return new Response(reply("x"), { status: 200 });
  };
  const chat = createRouter({ ...entry, smart: "auto", fast: "auto" }, { env: {}, fetch });
  await assert.rejects(chat([{ role: "user", content: "hi" }]), /No or model answered/);
  assert.equal(posts, 0);
});

test("error bodies are not buffered", async () => {
  const seen = { bytes: 0, cancelled: false };
  const fetch = async () => new Response(bigStream(10 * MAX_REPLY_BYTES, seen), { status: 500 });
  const chat = createRouter({ ...entry, smart: ["a"] }, { env: {}, fetch });
  await assert.rejects(chat([{ role: "user", content: "hi" }]), /returned 500/);
  assert.ok(seen.bytes < MAX_REPLY_BYTES, `read ${seen.bytes} bytes`);
});
