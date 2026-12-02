import assert from "node:assert/strict";
import test from "node:test";
import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import { createHrvstServer } from "../src/server.ts";
import { adminAddresses, createCidVerifier, isAdmin } from "../src/cid.ts";
import { UsageLedger } from "../src/usage.ts";

const FOUNDER = "founder@infinitum.example";

test("admins come only from env: CIDs, or emails the issuer confirmed", () => {
  assert.equal(adminAddresses({}).emails.size + adminAddresses({}).cids.size, 0);
  const admins = adminAddresses({
    INFINITUM_ADMIN_EMAILS: ` ${FOUNDER.toUpperCase()} , not-an-address, a@b@c`,
    HRVST_ADMINS: "Ops@Infinitum.example",
    HRVST_ADMIN_CIDS: " cid:boss , ,x",
  });
  assert.deepEqual([...admins.emails].sort(), [FOUNDER, "ops@infinitum.example"]);
  assert.deepEqual([...admins.cids], ["cid:boss"]);
  assert.equal(isAdmin({ cid: "cid:w", email: "Founder@Infinitum.Example", emailVerified: true }, admins), true);
  assert.equal(isAdmin({ cid: "cid:w", email: FOUNDER }, admins), false, "an unconfirmed email is not enough");
  assert.equal(isAdmin({ cid: "cid:boss" }, admins), true, "a listed CID needs no email");
  assert.equal(isAdmin({ cid: "cid:w", username: FOUNDER }, admins), false, "a chosen username never makes an admin");
  assert.equal(isAdmin({ cid: FOUNDER }, admins), false);
  assert.equal(isAdmin({ cid: "cid:x", email: `${FOUNDER}.evil.example`, emailVerified: true }, admins), false);
  assert.equal(isAdmin(null, admins), false);
  const src = readFileSync(new URL("../src/cid.ts", import.meta.url), "utf8");
  assert.doesNotMatch(src, /"[^"\s]+@[^"\s]+\.[a-z]+"/i, "no admin identity in source");
});

test("a batch key stores a resent batch once; the checkpoint is stable on replay", () => {
  const ledger = new UsageLedger();
  const now = Date.parse("2026-12-01T10:00:00Z");
  const empty = ledger.checkpoint("cid:ada", "veil");
  assert.equal(empty.events, 0);
  assert.equal(empty.latestAt, null);
  assert.match(empty.digest, /^[0-9a-f]{64}$/);
  assert.equal(ledger.record("cid:ada", "veil", [{ name: "open" }], now, "batch-0001").accepted, 1);
  const first = ledger.checkpoint("cid:ada", "veil");
  assert.notEqual(first.digest, empty.digest);
  const replay = ledger.record("cid:ada", "veil", [{ name: "open" }], now + 60_000, "batch-0001");
  assert.equal(replay.duplicate, true);
  assert.equal(replay.accepted, 0);
  assert.equal(ledger.checkpoint("cid:ada", "veil").digest, first.digest);
  ledger.record("cid:ada", "veil", [{ name: "click" }], now + 120_000, "batch-0002");
  const next = ledger.checkpoint("cid:ada", "veil");
  assert.equal(next.events, 2);
  assert.notEqual(next.digest, first.digest);
  assert.throws(() => ledger.record("cid:ada", "veil", [], now, "x"), /batch key/);
});

test("over HTTP: an env-listed admin may act for another owner and use service routes; others may not", async () => {
  const people: Record<string, Record<string, unknown>> = {
    "t-founder": { cid: "cid:founder", email: "Founder@Infinitum.example", email_verified: true },
    "t-ada": { cid: "cid:fa-ada", username: FOUNDER, email: "ada@example.com", email_verified: true },
    "t-unconfirmed": { cid: "cid:fa-unconf", email: FOUNDER },
  };
  const verify = createCidVerifier("https://id.example", async (_url, init) => {
    const t = String(new Headers(init?.headers).get("authorization")).replace(/^Bearer /, "");
    const p = people[t];
    return new Response(JSON.stringify(p ?? {}), { status: p ? 200 : 401 });
  });
  const start = async (env: Record<string, string>) => {
    const server = createHrvstServer("svc", verify, null, { geo: null, env });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    return { server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
  };
  const send = (base: string, path: string, token: string, body?: unknown, extra: Record<string, string> = {}) =>
    fetch(`${base}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...extra },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const topUp = { account: "cid:fa-ada", credits: 5, reason: "admin test" };
  const { server, base } = await start({ INFINITUM_ADMIN_EMAILS: FOUNDER });
  try {
    assert.equal((await send(base, "/v1/firm", "bad")).status, 401);
    assert.equal((await (await send(base, "/v1/firm", "t-founder")).json()).account.owner, "cid:founder");
    assert.equal((await (await send(base, "/v1/firm?owner=cid:fa-ada", "t-founder")).json()).account.owner, "cid:fa-ada");
    assert.equal((await send(base, "/v1/firm?owner=cid:founder", "t-ada")).status, 403);
    assert.equal((await send(base, "/v1/credits", "t-ada", topUp)).status, 403, "a username like an admin's address is not an admin");
    assert.equal((await send(base, "/v1/credits", "t-founder", topUp)).status, 200);
    assert.equal((await send(base, "/v1/credits", "t-unconfirmed", topUp)).status, 403, "an unconfirmed admin address is not an admin");
    // Retry-safe collection over HTTP, and the checkpoint.
    const batch = { app: "fabric", events: [{ name: "open" }] };
    assert.equal((await send(base, "/v1/usage/events", "t-ada", batch, { "idempotency-key": "http-batch-1" })).status, 202);
    const first = await (await send(base, "/v1/usage/checkpoint?app=fabric", "t-ada")).json();
    assert.equal(first.events, 1);
    const replay = await (await send(base, "/v1/usage/events", "t-ada", batch, { "idempotency-key": "http-batch-1" })).json();
    assert.equal(replay.duplicate, true);
    assert.equal((await (await send(base, "/v1/usage/checkpoint?app=fabric", "t-ada")).json()).digest, first.digest);
    assert.equal((await (await send(base, "/v1/usage/checkpoint?app=fabric&owner=cid:fa-ada", "t-founder")).json()).digest, first.digest);
    assert.equal((await send(base, "/v1/usage/checkpoint?app=fabric&owner=cid:fa-ada", "svc")).status, 200);
    assert.equal((await send(base, "/v1/usage/checkpoint?app=fabric&owner=cid:founder", "t-ada")).status, 403);
    assert.equal((await send(base, "/v1/usage/events", "svc", batch)).status, 403, "the service token still cannot collect");
  } finally {
    await new Promise((r) => server.close(r));
  }
  const plain = await start({});
  try {
    assert.equal((await send(plain.base, "/v1/credits", "t-founder", topUp)).status, 403);
  } finally {
    await new Promise((r) => plain.server.close(r));
  }
});
