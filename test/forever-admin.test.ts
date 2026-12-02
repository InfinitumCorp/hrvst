import assert from "node:assert/strict";
import test from "node:test";
import type { AddressInfo } from "node:net";
import { createHrvstServer } from "../src/server.ts";
import { adminAddresses, createCidVerifier, FOREVER_ADMIN, isAdmin, isForeverAdmin } from "../src/cid.ts";

test("the founder address is the forever admin, matched without regard to case", () => {
  assert.equal(FOREVER_ADMIN, "william@cumuluscloud.app");
  assert.equal(isForeverAdmin({ cid: "cid:w", email: "william@cumuluscloud.app" }), true);
  assert.equal(isForeverAdmin({ cid: "cid:w", email: "William@CumulusCloud.App" }), true);
  assert.equal(isForeverAdmin({ cid: "cid:w", username: "WILLIAM@cumuluscloud.app" }), true);
  assert.equal(isForeverAdmin({ cid: "william@cumuluscloud.app" }), true);
  assert.equal(isForeverAdmin({ cid: "cid:ada", username: "ada", email: "ada@cumuluscloud.app" }), false);
  assert.equal(isForeverAdmin({ cid: "cid:x", email: "william@cumuluscloud.app.evil.example" }), false);
  assert.equal(isForeverAdmin(null), false);
});

test("extra admins come from HRVST_ADMINS, and no setting removes the forever admin", () => {
  const none = adminAddresses({ HRVST_ADMINS: "" });
  assert.deepEqual([...none], [FOREVER_ADMIN]);
  const extra = adminAddresses({ HRVST_ADMINS: " Ops@Infinitum.example , not-an-address" });
  assert.equal(isAdmin({ cid: "cid:ops", email: "ops@infinitum.example" }, extra), true);
  assert.equal(isAdmin({ cid: "cid:ada", email: "ada@example.com" }, extra), false);
  // Even an admin set built without the founder still admits the founder.
  assert.equal(isAdmin({ cid: "cid:w", email: FOREVER_ADMIN }, new Set()), true);
});

test("over HTTP: the forever admin may act for another owner; an ordinary person may not", async () => {
  const people: Record<string, { cid: string; username?: string; email?: string }> = {
    "t-william": { cid: "cid:william", username: "william", email: "William@CumulusCloud.app" },
    "t-ada": { cid: "cid:fa-ada", username: "ada", email: "ada@cumuluscloud.app" },
  };
  const verify = createCidVerifier("https://id.example", async (_url, init) => {
    const token = String(new Headers(init?.headers).get("authorization")).replace(/^Bearer /, "");
    const p = people[token];
    return new Response(JSON.stringify(p ?? {}), { status: p ? 200 : 401 });
  });
  const server = createHrvstServer("svc", verify, null, { geo: null, env: { HRVST_ADMINS: "" } });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const get = (path: string, token: string) => fetch(`${base}${path}`, { headers: { authorization: `Bearer ${token}` } });
  try {
    assert.equal((await get("/v1/firm", "bad-token")).status, 401, "an invalid token is still refused");
    const own = await (await get("/v1/firm", "t-william")).json();
    assert.equal(own.account.owner, "cid:william", "naming nobody, the admin is themselves");
    const other = await get("/v1/firm?owner=cid:fa-ada", "t-william");
    assert.equal(other.status, 200);
    assert.equal((await other.json()).account.owner, "cid:fa-ada");
    assert.equal((await get("/v1/firm?owner=cid:william", "t-ada")).status, 403, "a normal person cannot act as someone else");
    assert.equal((await (await get("/v1/firm", "t-ada")).json()).account.owner, "cid:fa-ada");
    // Service-only routes: the admin is let in; an ordinary person is not.
    const topUp = (token: string) =>
      fetch(`${base}/v1/credits`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ account: "cid:fa-ada", credits: 5, reason: "admin test" }),
      });
    assert.equal((await topUp("t-ada")).status, 403);
    assert.equal((await topUp("t-william")).status, 200);
  } finally {
    await new Promise((r) => server.close(r));
  }
});
