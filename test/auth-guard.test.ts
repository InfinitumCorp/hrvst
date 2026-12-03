import assert from "node:assert/strict";
import test from "node:test";
import type { AddressInfo } from "node:net";
import type { IncomingMessage } from "node:http";
import { authClientKey, createAuthFailureGuard, createHrvstServer } from "../src/server.ts";
import { createCidVerifier, CidUnavailableError } from "../src/cid.ts";

test("the verifier remembers a rejected token briefly and does not ask the issuer again", async () => {
  let calls = 0;
  const verify = createCidVerifier("https://id.example", async () => (calls++, new Response("{}", { status: 401 })));
  assert.equal(await verify("bad-token"), null);
  assert.equal(await verify("bad-token"), null);
  assert.equal(calls, 1);
});

test("an unreachable issuer is not remembered as a rejection", async () => {
  let calls = 0;
  let up = false;
  const verify = createCidVerifier("https://id.example", async () => {
    calls++;
    if (!up) throw new Error("connect ECONNREFUSED");
    return new Response(JSON.stringify({ cid: "cid:ada" }), { status: 200 });
  });
  await assert.rejects(verify("tok"), CidUnavailableError);
  up = true;
  assert.deepEqual(await verify("tok"), { cid: "cid:ada", username: undefined, email: undefined });
  assert.equal(calls, 2);
});

test("a 5xx from the issuer is not remembered as a rejection either", async () => {
  let calls = 0;
  const verify = createCidVerifier("https://id.example", async () => (calls++, new Response("oops", { status: 503 })));
  await assert.rejects(verify("tok"), CidUnavailableError);
  await assert.rejects(verify("tok"), CidUnavailableError);
  assert.equal(calls, 2);
});

test("requests with the same token at the same time share one question to the issuer", async () => {
  let calls = 0;
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const verify = createCidVerifier("https://id.example", async () => {
    calls++;
    await gate;
    return new Response(JSON.stringify({ cid: "cid:ada" }), { status: 200 });
  });
  const all = Promise.all([verify("tok"), verify("tok"), verify("tok")]);
  release();
  const profiles = await all;
  assert.equal(calls, 1);
  assert.ok(profiles.every((p) => p?.cid === "cid:ada"));
});

test("the cache drops its oldest entry when full instead of forgetting everyone", async () => {
  const asked = new Map<string, number>();
  const verify = createCidVerifier("https://id.example", async (_u, init) => {
    const t = String((init?.headers as Record<string, string>).authorization).slice(7);
    asked.set(t, (asked.get(t) ?? 0) + 1);
    return new Response(JSON.stringify({ cid: `cid:${t}` }), { status: 200 });
  });
  for (let i = 0; i <= 1000; i++) await verify(`t${i}`);
  // t0 was the oldest and went; t1000, the newest, is still cached.
  await verify("t1000");
  await verify("t0");
  assert.equal(asked.get("t1000"), 1);
  assert.equal(asked.get("t0"), 2);
});

test("the failed sign-in guard counts per address and resets after a minute", () => {
  let t = 0;
  const guard = createAuthFailureGuard(3, () => t);
  for (let i = 0; i < 3; i++) {
    assert.equal(guard.blocked("1.2.3.4"), false);
    guard.fail("1.2.3.4");
  }
  assert.equal(guard.blocked("1.2.3.4"), true);
  assert.equal(guard.blocked("5.6.7.8"), false);
  t += 60_000;
  assert.equal(guard.blocked("1.2.3.4"), false);
  const off = createAuthFailureGuard(0, () => t);
  for (let i = 0; i < 100; i++) off.fail("x");
  assert.equal(off.blocked("x"), false);
});

test("behind a trusted proxy the last forwarded address is used; otherwise the socket address", () => {
  const req = { headers: { "x-forwarded-for": "6.6.6.6, 10.0.0.9" }, socket: { remoteAddress: "::ffff:127.0.0.1" } } as unknown as IncomingMessage;
  assert.equal(authClientKey(req, true), "10.0.0.9");
  assert.equal(authClientKey(req, false), "127.0.0.1");
});

test("over HTTP: after too many failed sign-ins the client gets 429 and the issuer is not asked", async () => {
  const before = process.env.HRVST_RATE_AUTH_FAILS;
  process.env.HRVST_RATE_AUTH_FAILS = "3";
  let issuerCalls = 0;
  const server = createHrvstServer("svc", createCidVerifier("https://id.example", async () => (issuerCalls++, new Response("{}", { status: 401 }))), null, { geo: null });
  if (before === undefined) delete process.env.HRVST_RATE_AUTH_FAILS;
  else process.env.HRVST_RATE_AUTH_FAILS = before;
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    for (let i = 0; i < 3; i++) assert.equal((await fetch(`${base}/v1/board`, { headers: { authorization: `Bearer bad-${i}` } })).status, 401);
    const blocked = await fetch(`${base}/v1/board`, { headers: { authorization: "Bearer bad-x" } });
    assert.equal(blocked.status, 429);
    assert.equal(blocked.headers.get("retry-after"), "60");
    assert.equal(issuerCalls, 3);
    // The service token is never held back by failed sign-ins from the same address.
    assert.equal((await fetch(`${base}/v1/board`, { headers: { authorization: "Bearer svc" } })).status, 200);
    // The web app and the health check are not behind sign-in.
    assert.equal((await fetch(`${base}/healthz`)).status, 200);
  } finally {
    server.close();
  }
});

test("an oversized body to a bridge route is a 413, not an internal error", async () => {
  const server = createHrvstServer("svc", async () => null, null, { geo: null });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    for (const route of ["conjure", "openclaw", "search"]) {
      const res = await fetch(`${base}/v1/${route}`, {
        method: "POST",
        headers: { authorization: "Bearer svc", "content-type": "application/json" },
        body: JSON.stringify({ text: "x".repeat(70 * 1024) }),
      });
      assert.equal(res.status, 413, route);
      assert.equal(res.headers.get("cache-control"), "no-store");
    }
  } finally {
    server.close();
  }
});

test("slow clients are cut off: headers within 20 s, the whole request within 60 s", () => {
  const server = createHrvstServer("svc", async () => null, null, { geo: null });
  assert.equal(server.headersTimeout, 20_000);
  assert.equal(server.requestTimeout, 60_000);
});

test("over HTTP: an issuer that is down is a 503 to try again, not a 401 that ends the session", async () => {
  process.env.HRVST_RATE_AUTH_FAILS = "2";
  const server = createHrvstServer("svc", createCidVerifier("https://id.example", async () => new Response("down", { status: 502 })), null, { geo: null });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) {
      const res = await fetch(`${base}/v1/board`, { headers: { authorization: "Bearer cid-token" } });
      statuses.push(res.status);
      if (res.status === 503) {
        assert.equal(res.headers.get("retry-after"), "30");
        assert.match((await res.json()).error, /try again/);
      }
    }
    // Never a 401 (which ends the session); past the per-client budget, a 429 instead of more issuer calls.
    assert.deepEqual(statuses, [503, 503, 429, 429]);
    assert.equal((await fetch(`${base}/v1/board`, { headers: { authorization: "Bearer svc" } })).status, 200, "services are unaffected");
  } finally {
    delete process.env.HRVST_RATE_AUTH_FAILS;
    await new Promise((r) => server.close(r));
  }
});
