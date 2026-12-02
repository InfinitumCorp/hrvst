import assert from "node:assert/strict";
import test from "node:test";
import type { AddressInfo } from "node:net";
import { createHrvstServer, EXPORTS_PER_MINUTE } from "../src/server.ts";
import { createCidVerifier } from "../src/cid.ts";
import { getBackend } from "../src/domain.ts";

async function serve(server: ReturnType<typeof createHrvstServer>, run: (base: string) => Promise<void>) {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

/** An issuer that accepts tokens starting "good-" as cid:<rest> and turns everything else down. */
const issuer = () => createCidVerifier("https://id.example", async (_u, init) => {
  const token = String((init?.headers as Record<string, string>).authorization).replace(/^Bearer /, "");
  return token.startsWith("good-") ? new Response(JSON.stringify({ cid: `cid:${token.slice(5)}` }), { status: 200 }) : new Response("{}", { status: 401 });
});

test("failed sign-ins from one address do not lock out a person already signed in from it", async () => {
  const before = process.env.HRVST_RATE_AUTH_FAILS;
  process.env.HRVST_RATE_AUTH_FAILS = "3";
  const server = createHrvstServer("svc", issuer(), null, { geo: null });
  if (before === undefined) delete process.env.HRVST_RATE_AUTH_FAILS;
  else process.env.HRVST_RATE_AUTH_FAILS = before;
  await serve(server, async (base) => {
    const as = (t: string) => fetch(`${base}/v1/board`, { headers: { authorization: `Bearer ${t}` } });
    assert.equal((await as("good-alice")).status, 200);
    for (let i = 0; i < 3; i++) assert.equal((await as(`garbage-${i}`)).status, 401);
    assert.equal((await as("garbage-x")).status, 429);
    // Alice's token was accepted a moment ago: checking it asks the issuer nothing.
    assert.equal((await as("good-alice")).status, 200);
    // A token never seen before still waits out the minute.
    assert.equal((await as("good-bob")).status, 429);
  });
});

test("a person gets a few full data downloads a minute", async () => {
  await serve(createHrvstServer("svc", issuer(), null, { geo: null }), async (base) => {
    const get = (t: string) => fetch(`${base}/v1/me/export`, { headers: { authorization: `Bearer ${t}` } });
    for (let i = 0; i < EXPORTS_PER_MINUTE; i++) assert.equal((await get("good-exporter")).status, 200);
    const over = await get("good-exporter");
    assert.equal(over.status, 429);
    assert.equal(over.headers.get("retry-after"), "60");
    // Someone else is not affected.
    assert.equal((await get("good-other")).status, 200);
  });
});

test("a person's GET /v1/proof reuses the last walk; the service walks afresh", async () => {
  const store = getBackend();
  await serve(createHrvstServer("svc", issuer(), null, { geo: null }), async (base) => {
    let walks = 0;
    const original = store.verifyChain.bind(store);
    store.verifyChain = () => (walks++, original());
    try {
      const person = await fetch(`${base}/v1/proof`, { headers: { authorization: "Bearer good-prover" } });
      assert.equal(person.status, 200);
      assert.equal((await person.json()).ok, true);
      assert.equal(walks, 0);
      const svc = await fetch(`${base}/v1/proof`, { headers: { authorization: "Bearer svc" } });
      assert.equal((await svc.json()).ok, true);
      assert.equal(walks, 1);
    } finally {
      store.verifyChain = original;
    }
  });
});
