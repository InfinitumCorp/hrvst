import assert from "node:assert/strict";
import test from "node:test";
import type { AddressInfo } from "node:net";
import { createHrvstServer } from "../src/server.ts";
import { createCidVerifier } from "../src/cid.ts";
import { UsageLedger } from "../src/usage.ts";

test("a batch key or event key makes a retry a no-op; a new key is stored", () => {
  const ledger = new UsageLedger();
  const first = ledger.record("cid:ada", "veil", [{ name: "open", at: "2026-12-01T10:00:00.000Z" }], Date.parse("2026-12-01T10:00:00Z"), "batch-0001");
  assert.equal(first.accepted, 1);
  assert.equal(first.duplicate, undefined);
  const replay = ledger.record("cid:ada", "veil", [{ name: "open", at: "2026-12-01T10:00:00.000Z" }], Date.parse("2026-12-01T10:01:00Z"), "batch-0001");
  assert.equal(replay.accepted, 0);
  assert.equal(replay.dropped, 0);
  assert.equal(replay.duplicate, true);
  assert.equal(ledger.events("cid:ada", "veil").length, 1);
  const second = ledger.record("cid:ada", "veil", [{ name: "click", at: "2026-12-01T10:02:00.000Z" }], Date.parse("2026-12-01T10:02:00Z"), "batch-0002");
  assert.equal(second.accepted, 1);
  assert.equal(ledger.events("cid:ada", "veil").length, 2);

  const keyed = ledger.record("cid:ada", "aether", [
    { name: "ping", eid: "evt-000001", at: "2026-12-01T11:00:00.000Z" },
    { name: "ping", eid: "evt-000001", at: "2026-12-01T11:00:00.000Z" },
  ], Date.parse("2026-12-01T11:00:00Z"));
  assert.equal(keyed.accepted, 1);
  assert.equal(keyed.duplicates, 1);
  const again = ledger.record("cid:ada", "aether", [{ name: "ping", eid: "evt-000001", at: "2026-12-01T11:03:00.000Z" }], Date.parse("2026-12-01T11:03:00Z"));
  assert.equal(again.accepted, 0);
  assert.equal(again.duplicates, 1);
  assert.equal(ledger.events("cid:ada", "aether").length, 1);
});

test("the usage checkpoint digest is stable on replay and changes when a new event is accepted", () => {
  const ledger = new UsageLedger();
  const now = Date.parse("2026-12-01T12:00:00Z");
  const empty = ledger.checkpoint("cid:ada", "scalvs");
  assert.equal(empty.app, "scalvs");
  assert.equal(empty.algorithm, "sha256");
  assert.equal(empty.events, 0);
  assert.equal(empty.latestAt, null);
  assert.match(empty.digest, /^[0-9a-f]{64}$/);

  ledger.record("cid:ada", "scalvs", [{ name: "open", at: "2026-12-01T12:00:00.000Z" }], now, "checkpoint-1");
  const after = ledger.checkpoint("cid:ada", "scalvs");
  assert.equal(after.events, 1);
  assert.notEqual(after.digest, empty.digest);
  const firstDigest = after.digest;

  ledger.record("cid:ada", "scalvs", [{ name: "open", at: "2026-12-01T12:00:00.000Z" }], now + 60_000, "checkpoint-1");
  const replayed = ledger.checkpoint("cid:ada", "scalvs");
  assert.equal(replayed.events, 1);
  assert.equal(replayed.digest, firstDigest);

  ledger.record("cid:ada", "scalvs", [{ name: "send", at: "2026-12-01T12:05:00.000Z" }], now + 5 * 60_000, "checkpoint-2");
  const next = ledger.checkpoint("cid:ada", "scalvs");
  assert.equal(next.events, 2);
  assert.notEqual(next.digest, firstDigest);
});

test("GET /v1/usage/checkpoint returns the signed-in person's digest for an app", async () => {
  const people: Record<string, { cid: string; username: string }> = { "cid-token-ada": { cid: "cid:ckpt-ada", username: "ada" } };
  const verify = createCidVerifier("https://id.example", async (_url, init) => {
    const token = String(new Headers(init?.headers).get("authorization")).replace(/^Bearer /, "");
    const p = people[token];
    return new Response(JSON.stringify(p ?? {}), { status: p ? 200 : 401 });
  });
  const server = createHrvstServer("svc", verify);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const ada = { authorization: "Bearer cid-token-ada" };
  try {
    const posted = await fetch(`${base}/v1/usage/events`, {
      method: "POST",
      headers: { ...ada, "content-type": "application/json", "idempotency-key": "http-batch-1" },
      body: JSON.stringify({ app: "fabric", events: [{ name: "open", at: "2026-12-01T13:00:00.000Z" }] }),
    });
    assert.equal(posted.status, 202);
    const first = await (await fetch(`${base}/v1/usage/checkpoint?app=fabric`, { headers: ada })).json();
    assert.equal(first.app, "fabric");
    assert.equal(first.algorithm, "sha256");
    assert.equal(first.events, 1);
    assert.match(first.digest, /^[0-9a-f]{64}$/);

    const replay = await fetch(`${base}/v1/usage/events`, {
      method: "POST",
      headers: { ...ada, "content-type": "application/json", "idempotency-key": "http-batch-1" },
      body: JSON.stringify({ app: "fabric", events: [{ name: "open", at: "2026-12-01T13:00:00.000Z" }] }),
    });
    assert.equal(replay.status, 202);
    const body = await replay.json();
    assert.equal(body.duplicate, true);
    const again = await (await fetch(`${base}/v1/usage/checkpoint?app=fabric`, { headers: ada })).json();
    assert.equal(again.digest, first.digest);
    assert.equal(again.events, 1);

    assert.equal((await fetch(`${base}/v1/usage/checkpoint?app=fabric`, { headers: { authorization: "Bearer stranger" } })).status, 401);
  } finally {
    await new Promise((r) => server.close(r));
  }
});
