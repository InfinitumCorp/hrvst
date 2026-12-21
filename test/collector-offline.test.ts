import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const SOURCE = readFileSync(new URL("../src/collector/hrvst-usage.js", import.meta.url), "utf8");

function memoryStorage(seed: Record<string, string> = {}) {
  const m = new Map(Object.entries(seed));
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k), map: m };
}

/** One page load of the collector against a fake page, with `online` deciding whether sends succeed. */
function page(storage: ReturnType<typeof memoryStorage>, online: () => boolean, token: () => string | null = () => "t-ada", owner: () => string | null = () => (token() ? "cid:ada" : null)) {
  const sent: Array<{ name: string; eid: string }> = [];
  const listeners: Record<string, Array<() => void>> = {};
  const fetch = async (url: string, init: { body: string }) => {
    if (!online()) throw new Error("offline");
    if (url.endsWith("/events")) sent.push(...JSON.parse(init.body).events);
    return { ok: true, json: async () => ({}) };
  };
  const window: Record<string, unknown> = { addEventListener: (n: string, f: () => void) => (listeners[n] ??= []).push(f) };
  const document = { documentElement: { lang: "en" }, addEventListener: (n: string, f: () => void) => (listeners[n] ??= []).push(f), visibilityState: "visible" };
  runInNewContext(SOURCE, { window, document, fetch, setTimeout: () => 1, clearTimeout: () => {} });
  const api = (window.HRVSTUsage as { init: (o: unknown) => Record<string, (...a: unknown[]) => unknown> }).init({
    app: "veil", endpoint: "https://hrvst.example/v1/usage", token, owner, storage, auto: false,
  });
  return { api, sent, fire: (n: string) => (listeners[n] ?? []).forEach((f) => f()), settle: () => new Promise((r) => setTimeout(r, 5)) };
}

test("events that could not be sent wait on the device and go out on the next launch, once", async () => {
  const storage = memoryStorage();
  let online = false;
  const first = page(storage, () => online);
  await first.settle();
  for (let i = 0; i < 3; i++) first.api.track!("connect", { n: i });
  first.fire("pagehide");
  await first.settle();
  assert.equal(first.sent.length, 0);
  const saved = JSON.parse(storage.map.get("hrvst-usage:q:veil")!);
  assert.equal(saved.owner, "cid:ada", "kept with the signed-in person's Cumulus ID");
  const waiting = saved.events;
  assert.equal(waiting.length, 3, "kept on the device");
  online = true;
  const second = page(storage, () => online);
  await second.settle();
  second.api.track!("open");
  second.fire("pagehide");
  await second.settle();
  assert.deepEqual(second.sent.map((e) => e.name), ["connect", "connect", "connect", "open"]);
  assert.deepEqual(second.sent.slice(0, 3).map((e) => e.eid), waiting.map((e: { eid: string }) => e.eid), "same event ids, so the server drops repeats");
  assert.equal(storage.map.has("hrvst-usage:q:veil"), false, "nothing left once sent");
});

test("old or damaged entries are dropped; sign-out and clear() empty the device queue", async () => {
  const old = new Date(Date.now() - 8 * 86_400_000).toISOString();
  const storage = memoryStorage({ "hrvst-usage:q:veil": JSON.stringify({ owner: "cid:ada", events: [{ name: "old", at: old, eid: "aaaaaaaa1" }, { name: "Bad Name", at: new Date().toISOString() }, null] }) });
  let signedIn: string | null = null;
  const p = page(storage, () => false, () => signedIn);
  await p.settle();
  assert.equal(storage.map.has("hrvst-usage:q:veil"), false, "nothing valid was left");
  p.api.track!("connect");
  p.fire("pagehide");
  assert.equal(storage.map.has("hrvst-usage:q:veil"), false, "signed out: nobody to keep them for");
  signedIn = "t-ada";
  p.api.track!("connect");
  p.fire("pagehide");
  assert.equal(JSON.parse(storage.map.get("hrvst-usage:q:veil")!).events.length, 2);
  signedIn = null;
  p.fire("cumulus-id");
  assert.equal(storage.map.has("hrvst-usage:q:veil"), false, "sign-out drops what waits");
  signedIn = "t-ada";
  p.api.track!("connect");
  p.fire("pagehide");
  await p.settle();
  assert.ok(storage.map.has("hrvst-usage:q:veil"));
  p.api.clear!();
  assert.equal(storage.map.has("hrvst-usage:q:veil"), false);
  // storage: null turns the device queue off; a throwing storage is ignored.
  const off = page(memoryStorage(), () => false);
  await off.settle();
  const broken = { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("full"); }, removeItem: () => {} };
  const q = page(broken as never, () => false);
  await q.settle();
  q.api.track!("connect");
  q.fire("pagehide");
  await q.settle();
  // Without an owner hook nothing is kept on the device at all.
  const storage2 = memoryStorage();
  const anon = page(storage2, () => false, () => "t-ada", () => null);
  anon.api.track!("connect");
  anon.fire("pagehide");
  await anon.settle();
  assert.equal(storage2.map.size, 0);
});

test("events kept for one person are never sent under another person's sign-in", async () => {
  const storage = memoryStorage();
  let online = false;
  const ada = page(storage, () => online, () => "t-ada", () => "cid:ada");
  ada.api.track!("connect");
  ada.fire("pagehide");
  await ada.settle();
  assert.equal(JSON.parse(storage.map.get("hrvst-usage:q:veil")!).owner, "cid:ada");
  online = true;
  const bob = page(storage, () => online, () => "t-bob", () => "cid:bob");
  await bob.settle();
  bob.api.track!("open");
  bob.fire("pagehide");
  await bob.settle();
  assert.deepEqual(bob.sent.map((e) => e.name), ["open"], "Ada's waiting event is dropped, not sent as Bob's");
  assert.equal(storage.map.has("hrvst-usage:q:veil"), false);
});

test("server: event ids and batch keys survive a restart, so a device resend after it is still dropped", async () => {
  const { UsageLedger, USAGE_DEDUP_SAVED } = await import("../src/usage.ts");
  const a = new UsageLedger();
  a.record("cid:ada", "veil", [{ name: "connect", eid: "evt-aaaa-0001" }], Date.now(), "batch-key-01");
  a.record("cid:bob", "veil", [{ name: "connect", eid: "evt-bbbb-0001" }]);
  a.erase("cid:bob");
  const saved = JSON.parse(JSON.stringify(a.toJSON()));
  assert.equal(saved.seen["cid:bob"], undefined, "an erased person's ids are not written");
  const b = UsageLedger.fromJSON(saved);
  assert.equal(b.record("cid:ada", "veil", [{ name: "connect", eid: "evt-aaaa-0001" }]).duplicates, 1);
  assert.equal(b.record("cid:ada", "veil", [{ name: "x" }], Date.now(), "batch-key-01").duplicate, true);
  assert.equal(b.events("cid:ada", "veil").length, 1);
  for (let i = 0; i < USAGE_DEDUP_SAVED + 50; i++) b.record("cid:ada", "veil", [{ name: "tick", eid: `evt-many-${String(i).padStart(4, "0")}` }]);
  assert.equal(b.toJSON().seen!["cid:ada"]!.length, USAGE_DEDUP_SAVED, "only the latest are written");
  const damaged = UsageLedger.fromJSON({ ...saved, seen: { "cid:ada": ["../x", 5, "veil/evt-aaaa-0001"], "cid:ghost": ["veil/evt-cccc-0001"] } });
  assert.equal(damaged.toJSON().seen!["cid:ada"]!.length, 1);
  assert.equal(damaged.toJSON().seen!["cid:ghost"], undefined);
});

test("server: revoking an app forgets its event ids and batch keys too", async () => {
  const { UsageLedger } = await import("../src/usage.ts");
  const l = new UsageLedger();
  l.record("cid:ada", "veil", [{ name: "connect", eid: "evt-rv-0001" }], Date.now(), "batch-rv-01");
  l.record("cid:ada", "fabric", [{ name: "open", eid: "evt-rv-0002" }]);
  l.revoke("cid:ada", "veil");
  const seen = l.toJSON().seen!["cid:ada"]!;
  assert.ok(seen.every((k: string) => !k.startsWith("veil/")), "nothing kept for the revoked app");
  assert.ok(seen.some((k: string) => k.startsWith("fabric/")), "other apps keep theirs");
});

test("a send still under way at sign-out or clear() is not queued again when it fails", async () => {
  for (const drop of ["clear", "sign-out"] as const) {
    const storage = memoryStorage();
    let token: string | null = "t-ada";
    const batches: string[][] = [];
    const failures: Array<() => void> = [];
    let hold = true;
    const listeners: Record<string, Array<() => void>> = {};
    const fetch = (url: string, init: { body: string }) => {
      if (!url.endsWith("/events")) return Promise.resolve({ ok: true, json: async () => ({}) });
      batches.push(JSON.parse(init.body).events.map((e: { name: string }) => e.name));
      if (!hold) return Promise.resolve({ ok: true, json: async () => ({}) });
      return new Promise((_, reject) => failures.push(() => reject(new Error("offline"))));
    };
    const window: Record<string, unknown> = { addEventListener: (n: string, f: () => void) => (listeners[n] ??= []).push(f) };
    const document = { addEventListener: (n: string, f: () => void) => (listeners[n] ??= []).push(f), visibilityState: "visible" };
    runInNewContext(SOURCE, { window, document, fetch, setTimeout: () => 1, clearTimeout: () => {} });
    const api = (window.HRVSTUsage as { init: (o: unknown) => Record<string, (...a: unknown[]) => unknown> }).init({
      app: "veil", endpoint: "https://hrvst.example/v1/usage", token: () => token, owner: () => (token ? `cid:${token}` : null), storage, auto: false,
    });
    const fire = (n: string) => (listeners[n] ?? []).forEach((f) => f());
    const settle = () => new Promise((r) => setTimeout(r, 5));
    await settle();
    api.track!("before");
    fire("pagehide");
    assert.equal(batches.length, 1, "the send is under way");
    if (drop === "clear") api.clear!();
    else {
      token = null;
      fire("cumulus-id");
      token = "t-bo";
    }
    failures.forEach((fail) => fail());
    await settle();
    assert.equal(storage.map.has("hrvst-usage:q:veil"), false, `${drop}: nothing kept on the device`);
    hold = false;
    api.track!("after");
    fire("pagehide");
    await settle();
    assert.deepEqual(batches.slice(1), [["after"]], `${drop}: the dropped event is not sent`);
  }
});

test("restored events plus new ones never exceed 100 waiting, and the oldest give way", async () => {
  const at = new Date().toISOString();
  const events = Array.from({ length: 100 }, (_, i) => ({ name: "old", at, eid: `old-${i}` }));
  const storage = memoryStorage({ "hrvst-usage:q:veil": JSON.stringify({ owner: "cid:ada", events }) });
  const p = page(storage, () => false);
  await p.settle();
  p.api.track!("fresh");
  p.fire("pagehide");
  await p.settle();
  const saved = JSON.parse(storage.map.get("hrvst-usage:q:veil")!).events as Array<{ name: string; eid: string }>;
  assert.equal(saved.length, 100);
  assert.equal(saved[0]!.eid, "old-1", "the single oldest event was dropped");
  assert.equal(saved[99]!.name, "fresh", "the newest event is kept");
});
