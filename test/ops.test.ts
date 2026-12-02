import assert from "node:assert/strict";
import test from "node:test";
import type { AddressInfo } from "node:net";
import { accessLogEnabled, createHrvstServer } from "../src/server.ts";

const SERVICE = "ops-test-token";

async function withServer(run: (base: string, lines: string[]) => Promise<void>) {
  const lines: string[] = [];
  const verify = async (t: string) => (t === "person-token" ? { cid: "cid:ops-person" } : null);
  const server = createHrvstServer(SERVICE, verify, null, { geo: null, accessLog: (line) => lines.push(line) });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    await run(base, lines);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
}

const settle = () => new Promise((r) => setTimeout(r, 20));

test("one access log line per request: path without the query, status, caller kind, never who", () =>
  withServer(async (base, lines) => {
    await fetch(`${base}/v1/market?near=55.75,37.61&q=secret+words`, { headers: { authorization: "Bearer person-token" } });
    await fetch(`${base}/v1/board`);
    await fetch(`${base}/healthz`);
    await settle();
    assert.equal(lines.length, 3);
    const [market, board, health] = lines.map((l) => JSON.parse(l));
    assert.equal(market.method, "GET");
    assert.equal(market.path, "/v1/market");
    assert.equal(market.status, 200);
    assert.equal(market.caller, "person");
    assert.equal(typeof market.ms, "number");
    assert.ok(!lines[0]!.includes("55.75") && !lines[0]!.includes("secret") && !lines[0]!.includes("ops-person"));
    assert.equal(board.status, 401);
    assert.equal(board.caller, "none");
    assert.equal(health.status, 200);
  }));

test("GET /v1/stats is for the service only and counts requests, saves and the board", () =>
  withServer(async (base) => {
    const person = await fetch(`${base}/v1/stats`, { headers: { authorization: "Bearer person-token" } });
    assert.equal(person.status, 403);
    await fetch(`${base}/v1/nothing-here`, { headers: { authorization: `Bearer ${SERVICE}` } });
    await settle();
    const res = await fetch(`${base}/v1/stats`, { headers: { authorization: `Bearer ${SERVICE}` } });
    assert.equal(res.status, 200);
    const stats = await res.json();
    assert.ok(stats.requests >= 2);
    assert.ok(stats.byStatus["4xx"] >= 2);
    assert.equal(typeof stats.uptimeSeconds, "number");
    assert.equal(stats.storage, "memory");
    assert.equal(typeof stats.packets, "number");
    assert.equal(stats.ledgerOk, true);
    assert.equal(JSON.stringify(stats).includes("cid:"), false, "no account ids in the stats");
  }));

test("the access log is on unless HRVST_ACCESS_LOG turns it off", () => {
  assert.equal(accessLogEnabled({}), true);
  assert.equal(accessLogEnabled({ HRVST_ACCESS_LOG: "on" }), true);
  for (const off of ["off", "0", "false", "NO"]) assert.equal(accessLogEnabled({ HRVST_ACCESS_LOG: off }), false);
});

test("HEAD on an API read answers like GET, without a body", () =>
  withServer(async (base, lines) => {
    const res = await fetch(`${base}/v1/market`, { method: "HEAD", headers: { authorization: "Bearer person-token" } });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.equal(await res.text(), "");
    await settle();
    assert.equal(JSON.parse(lines.at(-1)!).method, "HEAD");
  }));
