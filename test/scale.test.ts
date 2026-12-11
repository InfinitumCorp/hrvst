import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { getBackend, HrvstBackend } from "../src/domain.ts";
import { createCommitter, createHrvstServer, MARKET_PAGE } from "../src/server.ts";

async function withServer(fn: (base: string) => Promise<void>) {
  const server = createHrvstServer("svc", async () => null);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

function listMany(store: HrvstBackend, n: number, owner = "cid:pager") {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const cap = store.capture({ owner, note: `Paging check ${i}: cracked kerb by the stop.`, placeLabel: `Pager ${i}`, placeClass: "street" });
    const packet = store.refine(cap.id).packet!;
    store.decide(packet.id, "list", 10 + i);
    ids.push(packet.id);
  }
  return ids;
}

test("marketPage sorts every match, then turns only the page into listings", () => {
  const store = new HrvstBackend();
  listMany(store, 30);
  const all = store.market({ sort: "cheapest" });
  const page = store.marketPage({ sort: "cheapest" }, 10, 5);
  assert.equal(page.total, 30);
  assert.deepEqual(page.listings.map((l) => l.id), all.slice(10, 15).map((l) => l.id));
  assert.deepEqual(page.listings.map((l) => l.priceCredits), [20, 21, 22, 23, 24]);
  assert.equal(store.marketPage({}, 40, 5).listings.length, 0);
});

test("over HTTP the market answers in pages with the total in x-total-count", async () => {
  const store = getBackend();
  const mine = new Set(listMany(store, MARKET_PAGE + 5));
  await withServer(async (base) => {
    const get = (q: string) => fetch(`${base}/v1/market?q=pager${q}`, { headers: { authorization: "Bearer svc" } });
    const first = await get(`&limit=${MARKET_PAGE}`);
    assert.equal(first.status, 200);
    assert.equal(Number(first.headers.get("x-total-count")), MARKET_PAGE + 5);
    const one = (await first.json()) as Array<{ id: string }>;
    assert.equal(one.length, MARKET_PAGE);
    const rest = (await (await get(`&offset=${MARKET_PAGE}`)).json()) as Array<{ id: string }>;
    assert.equal(rest.length, 5);
    assert.deepEqual(new Set([...one, ...rest].map((l) => l.id)), mine);
    assert.equal(((await (await get("&limit=3")).json()) as unknown[]).length, 3);
    for (const bad of ["&limit=0", "&limit=501", "&limit=2.5", "&offset=-1", "&offset=x"]) assert.equal((await get(bad)).status, 400, bad);
  });
});

test("calls made before a pending save share it; later calls get the next one; a failure reaches every waiter", async () => {
  let saves = 0;
  let fail = false;
  const commit = createCommitter(() => {
    saves++;
    if (fail) throw new Error("disk full");
  });
  await Promise.all(Array.from({ length: 20 }, () => commit()));
  assert.equal(saves, 1);
  await commit();
  assert.equal(saves, 2);
  fail = true;
  const results = await Promise.allSettled([commit(), commit()]);
  assert.deepEqual(results.map((r) => r.status), ["rejected", "rejected"]);
  assert.equal(saves, 3);
  let off = 0;
  await createCommitter(() => void off++, () => false)();
  assert.equal(off, 0, "nothing to save without a data file");
});

test("every write is on disk before its reply", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hrvst-commit-"));
  const store = getBackend();
  const before = store.file;
  store.file = join(dir, "hrvst.json");
  try {
    await withServer(async (base) => {
      const replies = await Promise.all(Array.from({ length: 20 }, (_, i) =>
        fetch(`${base}/v1/captures`, {
          method: "POST",
          headers: { authorization: "Bearer svc", "content-type": "application/json" },
          body: JSON.stringify({ owner: "cid:burst", note: `Burst capture ${i}: loose paving.`, placeLabel: `Burst ${i}`, placeClass: "street" }),
        }).then(async (r) => {
          const { id } = (await r.json()) as { id: string };
          // Read the file as soon as this reply arrives: its capture must already be there.
          const onDisk = JSON.parse(readFileSync(store.file!, "utf8")) as { captures: Array<{ id: string }> };
          return { status: r.status, id, saved: onDisk.captures.some((c) => c.id === id) };
        })));
      assert.deepEqual(replies.map((r) => r.status), Array(20).fill(201));
      assert.ok(replies.every((r) => r.saved));
    });
  } finally {
    store.file = before;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("collecting licences reuses one walk of the proof chain until a packet is made or erased", () => {
  const store = new HrvstBackend();
  store.credit("cid:buyer", 1000, "top up");
  const [a, b] = listMany(store, 2);
  const ga = store.license(a!, "cid:buyer");
  assert.equal(store.delivery(ga.id, "cid:buyer").check, "verified");
  const gb = store.license(b!, "cid:buyer");
  assert.equal(store.delivery(gb.id, "cid:buyer").check, "verified");
  const [c] = listMany(store, 1);
  const gc = store.license(c!, "cid:buyer");
  assert.equal(store.delivery(gc.id, "cid:buyer").check, "verified", "a packet made after the last walk is seen");
  store.decide(a!, "delete", undefined, "cid:pager");
  assert.equal(store.delivery(ga.id, "cid:buyer").check, "linked", "an erase is seen");
  assert.equal(store.purchasesFor("cid:buyer").length, 3);
});

test("a resent capture is found by its device id, also after a reload, and not after it was deleted", () => {
  const store = new HrvstBackend();
  const input = { owner: "cid:dev", note: "Bench missing a slat.", placeLabel: "Square", placeClass: "street" as const, clientRef: "device-ref-0001" };
  const first = store.submitCapture(input);
  assert.equal(first.created, true);
  assert.equal(store.submitCapture(input).capture.id, first.capture.id);
  assert.equal(store.submitCapture({ ...input, owner: "cid:other" }).created, true, "another person's id is their own");
  const back = HrvstBackend.fromJSON(JSON.parse(JSON.stringify(store.toJSON())));
  assert.equal(back.submitCapture(input).created, false);
  const packet = back.refine(first.capture.id).packet!;
  back.decide(packet.id, "delete", undefined, "cid:dev");
  assert.equal(back.submitCapture(input).created, true);
});

test("GET /v1/signals is for services; ?pending=1 leaves out faults already handed over", async () => {
  const store = getBackend();
  const [a, b] = listMany(store, 2, "cid:signals");
  const first = store.signalArchitect(a!, "cid:signals");
  store.markDelivered(first.id);
  const second = store.signalArchitect(b!, "cid:signals");
  const server = createHrvstServer("svc", async (t) => (t === "person" ? { cid: "cid:signals" } : null));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const get = (q: string, token = "svc") => fetch(`${base}/v1/signals${q}`, { headers: { authorization: `Bearer ${token}` } });
    const pending = (await (await get("?pending=1")).json()) as Array<{ id: string }>;
    assert.ok(pending.some((s) => s.id === second.id));
    assert.ok(!pending.some((s) => s.id === first.id));
    assert.ok(((await (await get("")).json()) as Array<{ id: string }>).some((s) => s.id === first.id));
    assert.equal((await get("", "person")).status, 403);
  } finally {
    await new Promise((r) => server.close(r));
  }
});
