import assert from "node:assert/strict";
import test from "node:test";
import type { AddressInfo } from "node:net";
import { HrvstBackend } from "../src/domain.ts";
import { createHrvstServer } from "../src/server.ts";

const ask = { buyer: "cid:buyer", title: "Bus stop shelters on Lenina", brief: "Is the shelter intact? No faces.", rewardCredits: 30, placeClass: "street" as const };
const centre = { lat: 55.7512, lon: 37.6184 };

function keptPacket(s: HrvstBackend, area?: { lat: number; lon: number }) {
  const cap = s.capture({ owner: "cid:ann", note: "Shelter glass is cracked on the left panel.", placeLabel: "Stop", placeClass: "street", ...(area ? { area } : {}) });
  const packet = s.refine(cap.id, false, "cid:ann").packet!;
  s.decide(packet.id, "keep", undefined, "cid:ann");
  return packet;
}

test("a mission can carry an approximate area and a radius; the area is snapped to the grid", () => {
  const s = new HrvstBackend();
  s.credit("cid:buyer", 1000, "top up");
  const m = s.postMission({ ...ask, area: centre, withinKm: 3 });
  assert.deepEqual(m.area, { lat: 55.75, lon: 37.62 });
  assert.equal(m.withinKm, 3);
  assert.equal(s.postMission({ ...ask, area: centre }).withinKm, 5, "5 km when not said");
  assert.equal(s.postMission(ask).area, undefined);
  assert.throws(() => s.postMission({ ...ask, withinKm: 3 }), /needs an area/);
  for (const bad of [0, 51, 2.5]) assert.throws(() => s.postMission({ ...ask, area: centre, withinKm: bad }), /from 1 to 50/);
  assert.throws(() => s.postMission({ ...ask, area: { lat: 200, lon: 0 } }));
  const copies = s.postMissionBatch({ ...ask, area: centre }, 2);
  assert.ok(copies.every((c) => c.area?.lat === 55.75), "every copy keeps the area");
});

test("a submission must come from inside the mission's area", () => {
  const s = new HrvstBackend();
  s.credit("cid:buyer", 1000, "top up");
  const m = s.postMission({ ...ask, area: centre, withinKm: 2 });
  s.claimMission(m.id, "cid:ann");
  assert.throws(() => s.submitMission(m.id, keptPacket(s).id, "cid:ann"), /approximate area turned on/);
  assert.throws(() => s.submitMission(m.id, keptPacket(s, { lat: 55.9, lon: 37.6 }).id, "cid:ann"), /more than 2 km/);
  assert.equal(s.submitMission(m.id, keptPacket(s, { lat: 55.76, lon: 37.62 }).id, "cid:ann").status, "submitted");

  const anywhere = s.postMission(ask);
  s.claimMission(anywhere.id, "cid:bob");
  const cap = s.capture({ owner: "cid:bob", note: "Shelter fine, bench missing a slat.", placeLabel: "Stop", placeClass: "street" });
  const p = s.refine(cap.id, false, "cid:bob").packet!;
  s.decide(p.id, "keep", undefined, "cid:bob");
  assert.equal(s.submitMission(anywhere.id, p.id, "cid:bob").status, "submitted", "no area, no check");
});

test("POST /v1/missions takes area and withinKm", async () => {
  const server = createHrvstServer("svc", async () => null);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/missions`;
  const post = (body: unknown) => fetch(url, { method: "POST", headers: { authorization: "Bearer svc", "content-type": "application/json" }, body: JSON.stringify(body) });
  try {
    const made = await post({ ...ask, buyer: "cid:retail", area: centre, withinKm: 10 });
    assert.equal(made.status, 201);
    const m = await made.json();
    assert.deepEqual([m.area, m.withinKm], [{ lat: 55.75, lon: 37.62 }, 10]);
    assert.equal((await post({ ...ask, buyer: "cid:retail", area: centre, withinKm: 99 })).status, 400);
    // An area that is not { lat, lon } is refused; it was dropped, posting a mission open to anywhere.
    for (const area of ["55.75,37.62", 55.75, true, [55.75, 37.62]]) {
      const r = await post({ ...ask, buyer: "cid:retail", area });
      assert.equal(r.status, 400, `area ${JSON.stringify(area)}`);
      assert.match((await r.json()).error, /area needs a latitude/);
    }
    // Left out, null or blank is still no area.
    for (const area of [null, ""]) {
      const r = await post({ ...ask, buyer: "cid:retail", area });
      assert.equal(r.status, 201, `area ${JSON.stringify(area)}`);
      assert.equal((await r.json()).area, undefined);
    }
  } finally {
    await new Promise((r) => server.close(r));
  }
});
