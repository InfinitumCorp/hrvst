import assert from "node:assert/strict";
import test from "node:test";
import type { AddressInfo } from "node:net";
import { HrvstBackend, LIMITS } from "../src/domain.ts";
import { createHrvstServer } from "../src/server.ts";

const long = (n: number) => "x".repeat(n + 1);

test("over-long fields and out-of-range credits are refused", () => {
  const store = new HrvstBackend();
  store.credit("cid:buyer", 100, "top up");
  assert.throws(() => store.capture({ owner: "cid:a", note: "ok", placeLabel: long(LIMITS.label), placeClass: "street" }), /placeLabel is too long/);
  assert.throws(() => store.capture({ owner: long(LIMITS.id), note: "ok", placeLabel: "x", placeClass: "street" }), /owner is too long/);
  const mission = (over: Partial<{ title: string; brief: string; rewardCredits: number }>) =>
    store.postMission({ buyer: "cid:buyer", title: "t", brief: "", rewardCredits: 10, placeClass: "street", ...over });
  assert.throws(() => mission({ title: long(LIMITS.title) }), /title is too long/);
  assert.throws(() => mission({ brief: long(LIMITS.brief) }), /brief is too long/);
  assert.throws(() => mission({ rewardCredits: LIMITS.credits + 1 }), /cannot exceed/);
  assert.throws(() => mission({ rewardCredits: Number.NaN }), /at least 1/);
  assert.equal(store.balance("cid:buyer"), 100, "a refused mission holds nothing");

  const cap = store.capture({ owner: "cid:a", note: "Loose drain cover by the kerb.", placeLabel: "Kerb", placeClass: "street" });
  const packet = store.refine(cap.id).packet!;
  assert.throws(() => store.decide(packet.id, "list", LIMITS.credits + 1), /cannot exceed/);
  store.decide(packet.id, "list", 10);
  assert.throws(() => store.license(packet.id, ""), /licensee is required/);
  assert.throws(() => store.topUp("cid:buyer", LIMITS.credits + 1, "x"), /cannot exceed/);
});

test("a malformed JSON body is a 400, not a server error", async () => {
  const server = createHrvstServer("svc", async () => null);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const res = await fetch(`${base}/v1/captures`, {
      method: "POST",
      headers: { authorization: "Bearer svc", "content-type": "application/json" },
      body: "{not json",
    });
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /not valid JSON/);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test("credit amounts must be real numbers, not booleans, arrays or null", async () => {
  const server = createHrvstServer("svc", async () => null);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (path: string, body: unknown) =>
    fetch(`${base}${path}`, { method: "POST", headers: { authorization: "Bearer svc", "content-type": "application/json" }, body: JSON.stringify(body) });
  try {
    for (const bad of [true, [5], null, "", {}]) {
      const res = await post("/v1/credits", { account: "cid:x", credits: bad, reason: "t" });
      assert.equal(res.status, 400, `credits ${JSON.stringify(bad)}`);
      assert.match((await res.json()).error, /credits must be a number/);
    }
    const ok = await post("/v1/credits", { account: "cid:x", credits: "7", reason: "t" });
    assert.equal(ok.status, 200);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test("deadlineDays and severity reject booleans and arrays instead of coercing them", async () => {
  const server = createHrvstServer("svc", async () => null);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (path: string, body: unknown) =>
    fetch(`${base}${path}`, { method: "POST", headers: { authorization: "Bearer svc", "content-type": "application/json" }, body: JSON.stringify(body) });
  try {
    for (const bad of [true, [5], {}]) {
      const res = await post("/v1/missions", { buyer: "cid:b", title: "t", brief: "", rewardCredits: 10, placeClass: "street", deadlineDays: bad });
      assert.equal(res.status, 400, `deadlineDays ${JSON.stringify(bad)}`);
      assert.match((await res.json()).error, /deadlineDays must be a number/);
    }
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test("category and tags reject non-strings instead of stringifying them", async () => {
  const server = createHrvstServer("svc", async () => null);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (body: unknown) =>
    fetch(`${base}/v1/captures`, { method: "POST", headers: { authorization: "Bearer svc", "content-type": "application/json" }, body: JSON.stringify(body) });
  const base0 = { owner: "cid:a", note: "Loose drain cover.", placeLabel: "Kerb", placeClass: "street" };
  try {
    for (const [field, bad, re] of [["category", true, /category must be a string/], ["category", {}, /category must be a string/], ["tags", [{}], /tags must be strings/], ["tags", 5, /tags must be/], ["tags", { a: 1 }, /tags must be/]] as const) {
      const res = await post({ ...base0, [field]: bad });
      assert.equal(res.status, 400, `${field} ${JSON.stringify(bad)}`);
      assert.match((await res.json()).error, re);
    }
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test("text fields reject objects and numbers instead of stringifying them", async () => {
  const server = createHrvstServer("svc", async () => null);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (path: string, body: unknown) =>
    fetch(`${base}${path}`, { method: "POST", headers: { authorization: "Bearer svc", "content-type": "application/json" }, body: JSON.stringify(body) });
  try {
    for (const bad of [{}, 5, true, ["x"]]) {
      let res = await post("/v1/captures", { owner: "cid:a", note: bad, placeLabel: "Kerb", placeClass: "street" });
      assert.equal(res.status, 400, `note ${JSON.stringify(bad)}`);
      assert.match((await res.json()).error, /note must be a string/);
      res = await post("/v1/missions", { buyer: "cid:b", title: bad, brief: "x", rewardCredits: 5, placeClass: "street" });
      assert.equal(res.status, 400, `title ${JSON.stringify(bad)}`);
      assert.match((await res.json()).error, /title must be a string/);
      res = await post("/v1/credits", { account: bad, credits: 5 });
      assert.equal(res.status, 400, `account ${JSON.stringify(bad)}`);
      assert.match((await res.json()).error, /account must be a string/);
    }
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test("a service naming an owner must send a string", async () => {
  const server = createHrvstServer("svc", async () => null);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    for (const bad of [{}, 5, true, ["cid:a"]]) {
      const res = await fetch(`${base}/v1/captures`, {
        method: "POST",
        headers: { authorization: "Bearer svc", "content-type": "application/json" },
        body: JSON.stringify({ owner: bad, note: "x", placeLabel: "Kerb", placeClass: "street" }),
      });
      assert.equal(res.status, 400, `owner ${JSON.stringify(bad)}`);
      assert.match((await res.json()).error, /owner must be a string/);
    }
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test("oversize and non-object bodies are refused", async () => {
  const server = createHrvstServer("svc", async () => null);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (body: string) =>
    fetch(`${base}/v1/captures`, { method: "POST", headers: { authorization: "Bearer svc", "content-type": "application/json" }, body });
  try {
    const big = await post(JSON.stringify({ note: "x".repeat(210_000) }));
    assert.equal(big.status, 413);
    for (const bad of ["[1]", "null", "5", '"s"']) {
      const res = await post(bad);
      assert.equal(res.status, 400, bad);
      assert.match((await res.json()).error, /must be an object/);
    }
  } finally {
    server.close();
  }
});

test("padded owner and licensee ids cannot dodge the self-claim and self-license checks", () => {
  const store = new HrvstBackend();
  store.credit("cid:buyer", 100, "top up");
  const m = store.postMission({ buyer: "cid:buyer", title: "t", brief: "", rewardCredits: 10, placeClass: "street" });
  assert.throws(() => store.claimMission(m.id, "  cid:buyer "), /own mission/);
  assert.equal(store.claimMission(m.id, " cid:field ").claimer, "cid:field");
  const cap = store.capture({ owner: "cid:a", note: "Loose drain cover by the kerb.", placeLabel: "Kerb", placeClass: "street" });
  const packet = store.refine(cap.id).packet!;
  store.decide(packet.id, "list", 10);
  assert.throws(() => store.license(packet.id, " cid:a "), /owner already holds/);
});
