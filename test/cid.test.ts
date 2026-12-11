import assert from "node:assert/strict";
import test from "node:test";
import type { AddressInfo } from "node:net";
import { createHrvstServer } from "../src/server.ts";
import { CidUnavailableError, createCidVerifier } from "../src/cid.ts";

const people: Record<string, { cid: string; username: string }> = { "cid-token-ada": { cid: "cid:ada", username: "ada" } };
const fakeIssuer = async (url: string, init?: RequestInit) => {
  assert.equal(url, "https://id.example/api/id/userinfo");
  const token = String((init?.headers as Record<string, string>).authorization).replace("Bearer ", "");
  const p = people[token];
  return p ? new Response(JSON.stringify(p), { status: 200 }) : new Response("{}", { status: 401 });
};

test("the verifier accepts a Cumulus ID token the issuer knows, and caches it", async () => {
  let calls = 0;
  const verify = createCidVerifier("https://id.example/", async (u, i) => (calls++, fakeIssuer(u, i)));
  assert.deepEqual(await verify("cid-token-ada"), { cid: "cid:ada", username: "ada", email: undefined });
  await verify("cid-token-ada");
  assert.equal(calls, 1);
  assert.equal(await verify("nope"), null);
  assert.equal(await verify(""), null);
});

test("people sign in with Cumulus ID and act only as themselves; services keep the token", async () => {
  const server = createHrvstServer("svc", createCidVerifier("https://id.example", fakeIssuer));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const ada = { authorization: "Bearer cid-token-ada" };
  try {
    assert.equal((await fetch(`${base}/v1/firm`, { headers: { authorization: "Bearer stranger" } })).status, 401);
    const mine = await (await fetch(`${base}/v1/firm`, { headers: ada })).json();
    assert.deepEqual(mine.account, { owner: "cid:ada", credits: 0, settlement: "pending" });
    assert.equal((await fetch(`${base}/v1/firm?owner=cid:someone-else`, { headers: ada })).status, 403);
    const cap = await fetch(`${base}/v1/captures`, {
      method: "POST",
      headers: { ...ada, "content-type": "application/json" },
      body: JSON.stringify({ note: "corner shop", placeLabel: "Main St", placeClass: "retail" }),
    });
    assert.equal(cap.status, 201);
    assert.equal((await cap.json()).owner, "cid:ada");
    const svc = await (await fetch(`${base}/v1/firm?owner=cid:field`, { headers: { authorization: "Bearer svc" } })).json();
    assert.equal(svc.account.owner, "cid:field");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("a rejected token is remembered briefly, an outage is not, and parallel checks ask once", async () => {
  let t = 0;
  let calls = 0;
  let down = false;
  const verify = createCidVerifier(
    "https://id.example",
    async (u, i) => {
      calls++;
      if (down) return new Response("busy", { status: 503 });
      return fakeIssuer(u, i);
    },
    () => t,
  );
  assert.equal(await verify("nope"), null);
  assert.equal(await verify("nope"), null);
  assert.equal(calls, 1, "a 401 is not asked again at once");
  t = 16_000;
  assert.equal(await verify("nope"), null);
  assert.equal(calls, 2, "after a short while the issuer is asked again");

  down = true;
  await assert.rejects(verify("cid-token-ada"), CidUnavailableError);
  down = false;
  assert.deepEqual((await verify("cid-token-ada"))?.cid, "cid:ada", "an outage is not remembered");
  assert.equal(calls, 4);

  t = 200_000;
  const all = await Promise.all([verify("cid-token-ada"), verify("cid-token-ada"), verify("cid-token-ada")]);
  assert.ok(all.every((p) => p?.cid === "cid:ada"));
  assert.equal(calls, 5, "three parallel checks of one token make one call");
});

test("a flood of made-up tokens does not push a signed-in person out of the cache", async () => {
  let calls = 0;
  const verify = createCidVerifier("https://id.example", async (u, i) => (calls++, fakeIssuer(u, i)));
  assert.equal((await verify("cid-token-ada"))?.cid, "cid:ada");
  for (let i = 0; i < 999; i++) await verify(`made-up-${i}`);
  await verify("cid-token-ada");
  for (let i = 999; i < 1500; i++) await verify(`made-up-${i}`);
  const before = calls;
  assert.equal((await verify("cid-token-ada"))?.cid, "cid:ada");
  assert.equal(calls, before, "still cached: the made-up tokens pushed out only ones not used since");
});

test("only text is taken for a username or email from the issuer", async () => {
  const verify = createCidVerifier("https://id.example", async () =>
    new Response(JSON.stringify({ cid: "cid:bo", username: { x: 1 }, email: ["a@b"] }), { status: 200 }),
  );
  assert.deepEqual(await verify("tok"), { cid: "cid:bo", username: undefined, email: undefined });
});

test("the unread body of a refused or failed issuer reply is cancelled, so its connection is freed", async () => {
  for (const status of [401, 403, 404, 502]) {
    let cancelled = false;
    const body = new ReadableStream({ cancel() { cancelled = true; } });
    const verify = createCidVerifier("https://id.example", async () => new Response(body, { status }));
    await verify("tok").catch(() => {});
    assert.equal(cancelled, true, `status ${status}`);
  }
});

test("an issuer that cannot answer is a 503 to try again, never a 401 that signs the person out", async () => {
  let mode: "down" | "busy" | "html" | "throw" | "missing" | "up" = "down";
  const verify = createCidVerifier("https://id.example", async (u, i) => {
    if (mode === "throw") throw new TypeError("fetch failed");
    if (mode === "down") return new Response("bad gateway", { status: 502 });
    if (mode === "busy") return new Response("slow down", { status: 429 });
    if (mode === "missing") return new Response("not found", { status: 404 });
    if (mode === "html") return new Response("<html>portal</html>", { status: 200 });
    return fakeIssuer(u, i);
  });
  for (const m of ["down", "busy", "html", "throw", "missing"] as const) {
    mode = m;
    await assert.rejects(verify("cid-token-ada"), CidUnavailableError, m);
  }
  mode = "up";
  assert.equal(await verify("someone"), null, "a clear 401 is still a no");
  const server = createHrvstServer("svc", verify);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    mode = "down";
    const res = await fetch(`${base}/v1/firm`, { headers: { authorization: "Bearer cid-token-ada" } });
    assert.equal(res.status, 503);
    assert.equal(res.headers.get("retry-after"), "30");
    assert.match((await res.json()).error, /try again/);
    mode = "up";
    assert.equal((await fetch(`${base}/v1/firm`, { headers: { authorization: "Bearer cid-token-ada" } })).status, 200);
    assert.equal((await fetch(`${base}/v1/firm`, { headers: { authorization: "Bearer stranger" } })).status, 401);
    // The service token never asks the issuer, so services keep working through an outage.
    mode = "throw";
    assert.equal((await fetch(`${base}/v1/firm?owner=cid:x`, { headers: { authorization: "Bearer svc" } })).status, 200);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("an issuer address with stray spaces asks the right userinfo URL", async () => {
  const asked: string[] = [];
  const verify = createCidVerifier(" https://id.example/ \n", async (url) => {
    asked.push(url);
    return new Response(JSON.stringify({ cid: "cid:ada" }), { status: 200 });
  });
  assert.equal((await verify("t-1"))?.cid, "cid:ada");
  assert.deepEqual(asked, ["https://id.example/api/id/userinfo"]);
});
