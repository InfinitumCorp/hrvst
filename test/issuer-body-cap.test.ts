import assert from "node:assert/strict";
import test from "node:test";
import { CidUnavailableError, createCidVerifier, signInProviders, MAX_ISSUER_REPLY_BYTES } from "../src/cid.ts";
import { createRevenueClient, MAX_REVENUE_REPLY_BYTES } from "../src/billing.ts";

/** A streamed body of `size` bytes that never says how long it is; records whether it was cancelled. */
function bigStream(size: number, chunk = 16 * 1024) {
  const state = { sent: 0, cancelled: false };
  const body = new ReadableStream<Uint8Array>({
    pull(c) {
      if (state.sent >= size) return c.close();
      const n = Math.min(chunk, size - state.sent);
      state.sent += n;
      c.enqueue(new Uint8Array(n).fill(0x20));
    },
    cancel() { state.cancelled = true; },
  });
  return { body, state };
}

test("an oversized userinfo reply is 'issuer unavailable', not a rejected token, and is not read whole", async () => {
  const { body, state } = bigStream(MAX_ISSUER_REPLY_BYTES * 20);
  const verify = createCidVerifier("https://id.example", async () => new Response(body, { status: 200 }));
  await assert.rejects(verify("tok-big"), (e) => e instanceof CidUnavailableError);
  assert.ok(state.cancelled, "stream cancelled past the cap");
  assert.ok(state.sent < MAX_ISSUER_REPLY_BYTES * 2, `read ${state.sent} bytes`);
});

test("a declared Content-Length over the cap is refused before reading", async () => {
  const { body, state } = bigStream(MAX_ISSUER_REPLY_BYTES + 10);
  const verify = createCidVerifier("https://id.example", async () => new Response(body, { status: 200, headers: { "content-length": String(MAX_ISSUER_REPLY_BYTES + 10) } }));
  await assert.rejects(verify("tok-declared"), (e) => e instanceof CidUnavailableError);
  assert.ok(state.sent <= 32 * 1024);
});

test("a normal-sized userinfo reply still signs the person in", async () => {
  const verify = createCidVerifier("https://id.example", async () => new Response(JSON.stringify({ cid: "cid:ok", username: "ok" }), { status: 200 }));
  const p = await verify("tok-ok");
  assert.equal(p?.cid, "cid:ok");
  assert.equal(p?.username, "ok");
});

test("an oversized sign-in provider list answers 'no providers'", async () => {
  const { body, state } = bigStream(MAX_ISSUER_REPLY_BYTES * 10);
  assert.deepEqual(await signInProviders("https://big-providers.example", async () => new Response(body, { status: 200 })), []);
  assert.ok(state.cancelled);
  const small = [{ id: "google" }, { id: "amazon" }];
  assert.deepEqual(await signInProviders("https://small-providers.example", async () => new Response(JSON.stringify(small), { status: 200 })), ["google"]);
});

test("an oversized revenue Worker reply is an empty answer, and a checkout without a link is a 502", async () => {
  const big = bigStream(MAX_REVENUE_REPLY_BYTES * 8);
  const client = createRevenueClient("https://revenue.example", async () => new Response(big.body, { status: 200 }));
  assert.deepEqual(await client.catalog(), []);
  assert.ok(big.state.cancelled);
  assert.ok(big.state.sent < MAX_REVENUE_REPLY_BYTES * 2);
  const huge = createRevenueClient("https://revenue.example", async () => new Response(bigStream(MAX_REVENUE_REPLY_BYTES * 4).body, { status: 200 }));
  await assert.rejects(huge.checkout("tok", "hrvst_pro", "https://hrvst.example/"), (e: Error & { status?: number }) => e.status === 502);
  const failing = createRevenueClient("https://revenue.example", async () => new Response(bigStream(MAX_REVENUE_REPLY_BYTES * 4).body, { status: 400 }));
  await assert.rejects(failing.catalog(), (e: Error & { status?: number }) => e.status === 400 && /billing request failed \(400\)/.test(e.message));
});
