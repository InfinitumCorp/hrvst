import assert from "node:assert/strict";
import test from "node:test";
import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import { createHrvstServer } from "../src/server.ts";
import { adminAddresses, createCidVerifier, isAdmin } from "../src/cid.ts";

const FOUNDER = "founder@infinitum.example";

test("admins come only from env: INFINITUM_ADMIN_EMAILS plus HRVST_ADMINS", () => {
  assert.equal(adminAddresses({}).size, 0, "no env, no admins");
  assert.equal(isAdmin({ cid: "cid:w", email: FOUNDER }, adminAddresses({})), false);
  const admins = adminAddresses({
    INFINITUM_ADMIN_EMAILS: ` ${FOUNDER.toUpperCase()} , not-an-address, a@b@c`,
    HRVST_ADMINS: "Ops@Infinitum.example",
  });
  assert.deepEqual([...admins].sort(), [FOUNDER, "ops@infinitum.example"]);
  assert.equal(isAdmin({ cid: "cid:w", email: "Founder@Infinitum.Example" }, admins), true);
  assert.equal(isAdmin({ cid: "cid:w", username: FOUNDER.toUpperCase() }, admins), true);
  assert.equal(isAdmin({ cid: FOUNDER }, admins), true);
  assert.equal(isAdmin({ cid: "cid:ops", email: "ops@infinitum.example" }, admins), true);
  assert.equal(isAdmin({ cid: "cid:x", email: `${FOUNDER}.evil.example` }, admins), false);
  assert.equal(isAdmin({ cid: "cid:ada", email: "ada@example.com" }, admins), false);
  assert.equal(isAdmin(null, admins), false);
});

test("no admin identity is hard-coded in the source", () => {
  const src = readFileSync(new URL("../src/cid.ts", import.meta.url), "utf8");
  assert.doesNotMatch(src, /FOREVER_ADMIN\s*=|"[^"\s]+@[^"\s]+\.[a-z]+"/i);
});

test("over HTTP: an env-listed admin may act for another owner; an ordinary person may not", async () => {
  const people: Record<string, { cid: string; username?: string; email?: string }> = {
    "t-founder": { cid: "cid:founder", username: "founder", email: "Founder@Infinitum.example" },
    "t-ada": { cid: "cid:fa-ada", username: "ada", email: "ada@example.com" },
  };
  const verify = createCidVerifier("https://id.example", async (_url, init) => {
    const token = String(new Headers(init?.headers).get("authorization")).replace(/^Bearer /, "");
    const p = people[token];
    return new Response(JSON.stringify(p ?? {}), { status: p ? 200 : 401 });
  });
  const topUp = (base: string, token: string) =>
    fetch(`${base}/v1/credits`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ account: "cid:fa-ada", credits: 5, reason: "admin test" }),
    });
  const server = createHrvstServer("svc", verify, null, { geo: null, env: { INFINITUM_ADMIN_EMAILS: FOUNDER } });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const get = (path: string, token: string) => fetch(`${base}${path}`, { headers: { authorization: `Bearer ${token}` } });
  try {
    assert.equal((await get("/v1/firm", "bad-token")).status, 401, "an invalid token is still refused");
    const own = await (await get("/v1/firm", "t-founder")).json();
    assert.equal(own.account.owner, "cid:founder", "naming nobody, the admin is themselves");
    const other = await get("/v1/firm?owner=cid:fa-ada", "t-founder");
    assert.equal(other.status, 200);
    assert.equal((await other.json()).account.owner, "cid:fa-ada");
    assert.equal((await get("/v1/firm?owner=cid:founder", "t-ada")).status, 403, "a normal person cannot act as someone else");
    assert.equal((await (await get("/v1/firm", "t-ada")).json()).account.owner, "cid:fa-ada");
    assert.equal((await topUp(base, "t-ada")).status, 403);
    assert.equal((await topUp(base, "t-founder")).status, 200);
  } finally {
    await new Promise((r) => server.close(r));
  }
  // The same person with no admin env is an ordinary person.
  const plain = createHrvstServer("svc", verify, null, { geo: null, env: {} });
  await new Promise<void>((r) => plain.listen(0, "127.0.0.1", r));
  const plainBase = `http://127.0.0.1:${(plain.address() as AddressInfo).port}`;
  try {
    assert.equal((await topUp(plainBase, "t-founder")).status, 403);
  } finally {
    await new Promise((r) => plain.close(r));
  }
});
