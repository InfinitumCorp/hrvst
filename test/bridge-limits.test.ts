import assert from "node:assert/strict";
import test from "node:test";
import { createConjure, ConjureApiError } from "../src/conjure/conjure.mjs";
import { createOpenClaw } from "../src/openclaw/openclaw.mjs";

test("Conjure unreachable is a 502 ConjureApiError, not a TypeError (500)", async () => {
  const conjure = createConjure({ url: "https://conjure.example", key: "k", fetch: async () => { throw new TypeError("fetch failed"); } });
  await assert.rejects(conjure.health(), (e: unknown) => e instanceof ConjureApiError && (e as { status: number }).status === 502);
});

test("an oversized Conjure reply is refused, not read into memory", async () => {
  const huge = new ReadableStream({
    pull(c) { c.enqueue(new Uint8Array(256_000).fill(32)); },
  });
  const conjure = createConjure({ url: "https://conjure.example", key: "k", fetch: async () => new Response(huge, { status: 200 }) });
  await assert.rejects(conjure.health(), (e: unknown) => e instanceof ConjureApiError && /too large/.test((e as Error).message));
});

test("an upstream error message from Conjure is shortened", async () => {
  const conjure = createConjure({ url: "https://conjure.example", key: "k", fetch: async () => new Response(JSON.stringify({ error: "x".repeat(5000) }), { status: 400 }) });
  await assert.rejects(conjure.health(), (e: unknown) => (e as Error).message.length <= 300 && (e as { status: number }).status === 400);
});

test("an oversized OpenClaw reply is dropped as an empty answer", async () => {
  const huge = new ReadableStream({ pull(c) { c.enqueue(new Uint8Array(256_000).fill(32)); } });
  const claw = createOpenClaw({ url: "https://claw.example", token: "t", fetch: async () => new Response(huge, { status: 200 }) });
  await assert.rejects(claw.ask("hi"), (e: unknown) => (e as { status: number }).status === 502);
});

test("Conjure refusing the product key is a 502, never a 401 that would sign the person out", async () => {
  for (const status of [401, 403]) {
    const conjure = createConjure({ url: "https://conjure.example", key: "k", fetch: async () => new Response(JSON.stringify({ error: "bad key" }), { status }) });
    await assert.rejects(conjure.health(), (e: unknown) => e instanceof ConjureApiError && (e as { status: number }).status === 502);
  }
});
