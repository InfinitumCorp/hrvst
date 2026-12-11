import assert from "node:assert/strict";
import test from "node:test";
import type { AddressInfo } from "node:net";
import { HrvstBackend, details, getBackend } from "../src/domain.ts";
import { createHrvstServer } from "../src/server.ts";

test("category, tags and severity are checked", () => {
  assert.deepEqual(details({}), {});
  assert.deepEqual(details({ category: "hazard", severity: 4, tags: [" Kerb ", "kerb", "wheel-chair", "бордюр"] }), {
    category: "hazard",
    severity: 4,
    tags: ["kerb", "wheel-chair", "бордюр"],
  });
  assert.throws(() => details({ category: "gossip" as never }), /category must be one of/);
  for (const severity of [0, 6, 2.5]) assert.throws(() => details({ severity }), /1 to 5/);
  assert.throws(() => details({ tags: ["a", "b", "c", "d", "e", "f"] }), /at most 5/);
  // Counted after blanks and repeats are dropped: a trailing comma or a tag given twice is not a sixth tag.
  assert.deepEqual(details({ tags: ["a", "b", "c", "d", "e", ""] }).tags, ["a", "b", "c", "d", "e"]);
  assert.deepEqual(details({ tags: ["a", "b", "c", "d", "e", "A", " b "] }).tags, ["a", "b", "c", "d", "e"]);
  assert.throws(() => details({ tags: Array.from({ length: 51 }, () => "a") }), /at most 5/, "the raw list stays bounded");
  assert.throws(() => details({ tags: ["has space"] }), /letters, digits or hyphens/);
  assert.throws(() => details({ tags: ["a@b.co"] }), /letters, digits or hyphens/);
  assert.throws(() => details({ tags: ["call-5551234"] }), /long number/);
  assert.throws(() => details({ tags: ["x".repeat(25)] }), /letters, digits or hyphens/);
});

function seeded() {
  const s = new HrvstBackend();
  const list = (note: string, label: string, extra: Parameters<HrvstBackend["capture"]>[0] extends infer I ? Partial<I> : never, price: number) => {
    const cap = s.capture({ owner: "cid:field", note, placeLabel: label, placeClass: "street", ...extra });
    const p = s.refine(cap.id).packet!;
    s.decide(p.id, "list", price);
    return p;
  };
  const hole = list("Deep pothole in the cycle lane.", "Cycle lane", { category: "hazard", severity: 5, tags: ["cycling", "road"] }, 30);
  const ramp = list("No dropped kerb at the crossing.", "Crossing", { category: "accessibility", severity: 3, tags: ["wheelchair"] }, 20);
  const plain = list("Bench painted last week.", "Park", {}, 10);
  return { s, hole, ramp, plain };
}

test("details travel to the packet and the listing, and lift quality a little", () => {
  const { s, hole, plain } = seeded();
  assert.deepEqual([hole.category, hole.severity, hole.tags], ["hazard", 5, ["cycling", "road"]]);
  assert.equal(plain.category, undefined);
  const listing = s.market().find((l) => l.id === hole.id)!;
  assert.deepEqual([listing.category, listing.severity, listing.tags], ["hazard", 5, ["cycling", "road"]]);
  assert.equal(JSON.stringify(listing).includes("pothole"), false, "still no observation before buying");
  const unstructured = s.capture({ owner: "cid:field", note: "Deep pothole in the cycle lane.", placeLabel: "Cycle lane", placeClass: "street" });
  assert.ok(hole.quality > s.refine(unstructured.id).packet!.quality);
  assert.ok(hole.quality <= 0.99);
});

test("the market filters by category, tag and urgency, and sorts the most urgent first", () => {
  const { s, hole, ramp, plain } = seeded();
  const ids = (f: Parameters<HrvstBackend["market"]>[0]) => s.market(f).map((l) => l.id);
  assert.deepEqual(ids({ category: "hazard" }), [hole.id]);
  assert.deepEqual(ids({ category: "other" }), [plain.id], "an unstructured packet counts as other");
  assert.deepEqual(ids({ tag: "wheelchair" }), [ramp.id]);
  assert.deepEqual(ids({ minSeverity: 4 }), [hole.id]);
  assert.deepEqual(ids({ sort: "urgent" }), [hole.id, ramp.id, plain.id]);
});

test("the API takes details on a capture and validates market filters", async () => {
  const server = createHrvstServer("svc", async () => null);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (body: unknown) =>
    fetch(`${base}/v1/captures`, { method: "POST", headers: { authorization: "Bearer svc", "content-type": "application/json" }, body: JSON.stringify(body) });
  const market = (q: string) => fetch(`${base}/v1/market?${q}`, { headers: { authorization: "Bearer svc" } });
  try {
    const base_ = { owner: "cid:api", note: "Overflowing bin by the bus stop.", placeLabel: "Bus stop", placeClass: "street" };
    const made = await post({ ...base_, category: "cleanliness", severity: "2", tags: "bins, bus-stop" });
    assert.equal(made.status, 201);
    const cap = await made.json();
    assert.deepEqual([cap.category, cap.severity, cap.tags], ["cleanliness", 2, ["bins", "bus-stop"]]);
    assert.equal(getBackend().captures.get(cap.id)?.category, "cleanliness");
    assert.equal((await post({ ...base_, category: "gossip" })).status, 400);
    assert.equal((await post({ ...base_, tags: "a,b,c,d,e,f" })).status, 400);
    const trailing = await post({ ...base_, tags: "a, b, c, d, e," });
    assert.equal(trailing.status, 201, "a trailing comma is not a sixth tag");
    assert.deepEqual((await trailing.json()).tags, ["a", "b", "c", "d", "e"]);
    for (const severity of [true, [3], { level: 3 }]) assert.equal((await post({ ...base_, severity })).status, 400, `severity ${JSON.stringify(severity)}`);
    assert.equal((await post({ ...base_, area: { lat: null, lon: null } })).status, 400, "no point, not the 0,0 area");
    for (const note of [{ text: "Bin" }, ["Overflowing bin"], true]) {
      const r = await post({ ...base_, note });
      assert.equal(r.status, 400, `note ${JSON.stringify(note)}`);
      assert.match((await r.json()).error, /note must be text/);
    }
    assert.equal((await post({ ...base_, placeLabel: { x: 1 } })).status, 400);
    for (const bad of ["near=,", "near=,37.6", "near=55.7,"]) assert.equal((await market(bad)).status, 400, bad);

    assert.equal((await market("category=hazard&tag=road&minSeverity=3&sort=urgent")).status, 200);
    for (const bad of ["category=gossip", "minSeverity=9", "sort=loudest", `tag=${"x".repeat(25)}`]) assert.equal((await market(bad)).status, 400, bad);
  } finally {
    await new Promise((r) => server.close(r));
  }
});
