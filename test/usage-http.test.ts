import assert from "node:assert/strict";
import test from "node:test";
import type { AddressInfo } from "node:net";
import { getBackend } from "../src/domain.ts";
import { createHrvstServer } from "../src/server.ts";
import { createCidVerifier } from "../src/cid.ts";
import { COHORT_MIN_PEOPLE } from "../src/usage.ts";

const APP = "cumulus-sheets";

test("over HTTP: pooling, group reports for sale, buying one, and revoking", async () => {
  const people = Array.from({ length: COHORT_MIN_PEOPLE + 2 }, (_, i) => `cid:httpcohort-${i}`);
  const verify = createCidVerifier("https://id.example", async (_url, init) => {
    const token = String(new Headers(init?.headers).get("authorization")).replace(/^Bearer /, "");
    const cid = token.startsWith("t-") ? `cid:${token.slice(2)}` : "";
    return new Response(JSON.stringify(cid ? { cid, username: cid } : {}), { status: cid ? 200 : 401 });
  });
  const server = createHrvstServer("svc", verify);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = (path: string, token: string, body?: unknown) =>
    fetch(`${base}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const tokenOf = (cid: string) => `t-${cid.slice(4)}`;
  try {
    const listed = async () => ((await (await call("/v1/usage/cohorts", "svc")).json()) as Array<{ app: string }>).filter((c) => c.app === APP);
    for (const cid of people) {
      assert.equal((await call("/v1/usage/events", tokenOf(cid), { app: APP, events: [{ name: "sheet.edit" }, { name: "sheet.edit" }] })).status, 202);
    }
    assert.deepEqual(await listed(), [], "collected but not pooled: no group report");
    for (const cid of people) {
      const res = await call(`/v1/usage/consents/${APP}/pool`, tokenOf(cid), { pooled: true });
      assert.equal(res.status, 200);
      assert.equal((await res.json()).pooled, true);
    }
    const offers = await listed();
    assert.equal(offers.length, 1);
    assert.equal((await call("/v1/usage/cohorts?days=0", "svc")).status, 200, "a bad days falls back to 14");

    getBackend().credit("cid:httpcohort-buyer", 1_000, "top up");
    const bought = await call(`/v1/usage/cohorts/${APP}/buy`, "svc", { buyer: "cid:httpcohort-buyer" });
    assert.equal(bought.status, 201);
    const { report, priceCredits } = await bought.json();
    assert.equal(report.people % 5, 0);
    assert.ok(priceCredits > 0);
    assert.doesNotMatch(JSON.stringify(report), /cid:/);
    assert.equal((await call(`/v1/usage/cohorts/${APP}/buy`, "svc", { buyer: "cid:httpcohort-other", days: 0 })).status, 400);
    assert.equal((await call(`/v1/usage/cohorts/${APP}/buy`, "svc", { buyer: "cid:httpcohort-buyer" })).status, 201, "buying the same report again hands it back (no second charge)");
    assert.equal((await call(`/v1/usage/cohorts/${APP}/nope`, "svc", {})).status, 404);

    // A person cannot buy for someone else, nor a report they are part of.
    assert.equal((await call(`/v1/usage/cohorts/${APP}/buy`, tokenOf(people[0]!), { buyer: "cid:httpcohort-buyer" })).status, 403);
    getBackend().credit(people[1]!, 1_000, "top up");
    assert.equal((await call(`/v1/usage/cohorts/${APP}/buy`, tokenOf(people[1]!), {})).status, 409, "a member cannot buy the group's report");

    const revoked = await call(`/v1/usage/consents/${APP}/revoke`, tokenOf(people[0]!), {});
    assert.equal(revoked.status, 200);
    assert.ok((await revoked.json()).eventsDeleted >= 2);
    assert.equal((await call("/v1/usage/nope", tokenOf(people[0]!))).status, 404);
    assert.equal((await call("/v1/usage/consents", tokenOf(people[0]!), { app: "Bad App" })).status, 400);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});
