import assert from "node:assert/strict";
import test from "node:test";
import type { AddressInfo } from "node:net";
import { HrvstBackend, coarseArea, distanceKm } from "../src/domain.ts";
import { createHrvstServer } from "../src/server.ts";

test("an area is snapped to the 0.01-degree grid and checked", () => {
  assert.deepEqual(coarseArea(55.751244, 37.618423), { lat: 55.75, lon: 37.62 });
  assert.deepEqual(coarseArea("-33.86785", "151.20732"), { lat: -33.87, lon: 151.21 });
  for (const [lat, lon] of [[91, 0], [0, 181], ["x", 1], [NaN, 2], [undefined, 3], [null, null], ["", ""], [true, 1], [[], 4], [5, " "]]) {
    assert.throws(() => coarseArea(lat, lon), /latitude from -90 to 90/);
  }
  const km = distanceKm({ lat: 55.75, lon: 37.62 }, { lat: 59.94, lon: 30.31 });
  assert.ok(km > 620 && km < 640, `Moscow to St Petersburg is about 630 km, got ${km}`);
});

function store() {
  const s = new HrvstBackend();
  const list = (note: string, label: string, area?: { lat: number; lon: number }) => {
    const cap = s.capture({ owner: "cid:field", note, placeLabel: label, placeClass: "street", ...(area ? { area } : {}) });
    const p = s.refine(cap.id).packet!;
    s.decide(p.id, "list", 10);
    return { cap, p };
  };
  return { s, list };
}

test("only the snapped area is stored, on the capture, the packet and the listing", () => {
  const { s, list } = store();
  const { cap, p } = list("Broken streetlight on Tverskaya.", "Tverskaya", { lat: 55.764321, lon: 37.605987 });
  assert.deepEqual(cap.area, { lat: 55.76, lon: 37.61 });
  assert.deepEqual(p.area, { lat: 55.76, lon: 37.61 });
  assert.deepEqual(s.market()[0]!.area, { lat: 55.76, lon: 37.61 });
  assert.equal(JSON.stringify(s.toJSON()).includes("55.764321"), false, "the precise point is never kept");
});

test("a restricted place cannot carry an area, even with an opt-in", () => {
  const s = new HrvstBackend();
  assert.throws(
    () => s.capture({ owner: "cid:field", note: "Hallway light out.", placeLabel: "Home", placeClass: "home_interior", area: { lat: 55.75, lon: 37.62 } }),
    /restricted place cannot carry an area/,
  );
});

test("the market finds packets within a distance, and skips ones without an area", () => {
  const { s, list } = store();
  const centre = list("Pothole at the square.", "Square", { lat: 55.75, lon: 37.62 }).p;
  const nearby = list("Loose kerb two km away.", "Side street", { lat: 55.77, lon: 37.62 }).p;
  list("Flooded underpass in St Petersburg.", "Underpass", { lat: 59.94, lon: 30.31 });
  list("Bench with no area.", "Park");
  const ids = (withinKm: number) => s.market({ near: { lat: 55.75, lon: 37.62 }, withinKm }).map((l) => l.id).sort();
  assert.deepEqual(ids(1), [centre.id]);
  assert.deepEqual(ids(5), [centre.id, nearby.id].sort());
  assert.equal(s.market().length, 4, "without near, everything is listed");
});

test("erasing removes the area unless a buyer already licensed the packet", () => {
  const { s, list } = store();
  const sold = list("Cracked step at the station.", "Station", { lat: 55.75, lon: 37.62 });
  const kept = list("Graffiti on the bridge.", "Bridge", { lat: 55.76, lon: 37.62 });
  s.credit("cid:buyer", 100, "top up");
  s.license(sold.p.id, "cid:buyer");
  s.eraseAccount("cid:field");
  assert.equal(sold.cap.area, undefined);
  assert.equal(kept.cap.area, undefined);
  assert.equal(kept.p.area, undefined);
  assert.deepEqual(sold.p.area, { lat: 55.75, lon: 37.62 }, "the buyer keeps what they paid for");
});

test("the API snaps an area and validates near and within", async () => {
  const server = createHrvstServer("svc", async () => null);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const headers = { authorization: "Bearer svc", "content-type": "application/json" };
  try {
    const body = { owner: "cid:api-area", note: "Overflowing bin.", placeLabel: "Corner", placeClass: "street" };
    const made = await fetch(`${base}/v1/captures`, { method: "POST", headers, body: JSON.stringify({ ...body, area: { lat: 48.858370, lon: 2.294481 } }) });
    assert.equal(made.status, 201);
    assert.deepEqual((await made.json()).area, { lat: 48.86, lon: 2.29 });
    const bad = await fetch(`${base}/v1/captures`, { method: "POST", headers, body: JSON.stringify({ ...body, area: { lat: 100, lon: 0 } }) });
    assert.equal(bad.status, 400);

    const market = (q: string) => fetch(`${base}/v1/market?${q}`, { headers });
    assert.equal((await market("near=48.86,2.29&within=10")).status, 200);
    for (const q of ["near=48.86", "near=1,2,3", "near=95,0", "near=48.86,2.29&within=500", "within=10", "near=&within=10"]) assert.equal((await market(q)).status, 400, q);
  } finally {
    await new Promise((r) => server.close(r));
  }
});
