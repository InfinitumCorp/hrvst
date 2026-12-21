import assert from "node:assert/strict";
import test from "node:test";
import type { AddressInfo } from "node:net";
import { getBackend, HrvstBackend, seed } from "../src/domain.ts";
import { createHrvstServer } from "../src/server.ts";
import { hrvstCommit, ontologyRoute, SERVICE_ACTOR } from "../src/ontology/api.ts";
import { AuditLog } from "../src/ontology/audit.ts";
import type { ActionResult } from "../src/ontology/actions.ts";

/**
 * A real backend with two people's data: cid:field owns a listed (licensed) packet and a kept
 * one, cid:other owns a listed packet and claimed cid:field's mission.
 */
function peopleBoard() {
  const b = new HrvstBackend();
  seed(b);
  b.credit("cid:field", 100, "test top up");
  const capA = b.capture({ owner: "cid:field", note: "Broken bench slat at the bus stop, call 555-0100.", placeLabel: "Bus stop 12", placeClass: "street", category: "maintenance", severity: 3 });
  const pA = b.refine(capA.id).packet!;
  b.decide(pA.id, "list", 40);
  const grantA = b.license(pA.id, "cid:retail");
  const capB = b.capture({ owner: "cid:field", note: "Step-free entrance on the east side of the post office.", placeLabel: "Post office", placeClass: "public_building" });
  const pB = b.refine(capB.id).packet!;
  b.decide(pB.id, "keep");
  const capC = b.capture({ owner: "cid:other", note: "Other person's note 555-0177.", placeLabel: "Other place", placeClass: "street" });
  const pC = b.refine(capC.id).packet!;
  b.decide(pC.id, "list", 55);
  const mission = b.postMission({ buyer: "cid:field", title: "Ramp check", brief: "Private brief 555-0133.", rewardCredits: 10, placeClass: "street" });
  b.claimMission(mission.id, "cid:other");
  return { b, capA, pA, grantA, capB, pB, capC, pC, mission };
}

/** Calls the person-scoped ontology surface as cid over that person's own board (as the server does). */
function asPerson(b: HrvstBackend, cid: string) {
  const audit = new AuditLog();
  const call = (method: string, path: string[], body?: Record<string, unknown>, query?: URLSearchParams) =>
    ontologyRoute({
      method,
      path: ["me", ...path],
      body,
      query,
      actor: { id: cid, roles: ["person"] },
      board: b.snapshotFor(cid),
      audit,
      commit: (plan: ActionResult) => hrvstCommit(b, plan),
    });
  return { audit, call };
}

test("person ontology: descriptor is scoped and its tools point at the /me routes", () => {
  const { b } = peopleBoard();
  const { call } = asPerson(b, "cid:field");
  const res = call("GET", []);
  assert.equal(res.status, 200);
  const d = res.body as any;
  assert.deepEqual(d.scope, { view: "person", actor: "cid:field" });
  assert.equal(d.name, "hrvst-ontology");
  assert.equal(d.tools.length, 7);
  assert.equal(d.tools.find((t: any) => t.name === "ontology_describe").route.path, "/v1/ontology/me");
  assert.equal(d.tools.find((t: any) => t.name === "ontology_search").route.path, "/v1/ontology/me/search");
  assert.equal(d.tools.find((t: any) => t.name === "ontology_aggregate").route.path, "/v1/ontology/me/aggregate");
  assert.equal(d.tools.find((t: any) => t.name === "ontology_action").route.path, "/v1/ontology/me/actions/{name}");
  // The service identity has its own (unscoped) surface; the personal one refuses it.
  const svc = ontologyRoute({ method: "GET", path: ["me"], actor: SERVICE_ACTOR, board: b.snapshot(), audit: new AuditLog() });
  assert.equal(svc.status, 403);
  assert.equal(call("POST", []).status, 405);
});

test("person ontology: rows are only the person's own (search, traverse, aggregate)", () => {
  const { b, capA, pA, pC, capC } = peopleBoard();
  const field = asPerson(b, "cid:field");

  const packets = field.call("POST", ["search"], { objectType: "Packet" });
  assert.equal(packets.status, 200);
  const own = b.snapshot().packets.filter((p) => p.owner === "cid:field").map((p) => p.id).sort();
  assert.deepEqual((packets.body as any).items.map((o: any) => o.id).sort(), own);
  assert.ok(!(packets.body as any).items.some((o: any) => o.id === pC.id));

  // Another person's packet or capture is not found, not merely hidden.
  const other = field.call("POST", ["search"], { objectType: "Packet", filters: [{ property: "id", op: "eq", value: pC.id }] });
  assert.equal((other.body as any).total, 0);
  assert.equal(field.call("POST", ["traverse"], { objectType: "Packet", id: pC.id }).status, 404);
  assert.equal(field.call("POST", ["traverse"], { objectType: "Capture", id: capC.id }).status, 404);

  // Accounts: only the caller's own, and never the 'anonymous' placeholder.
  const accounts = field.call("POST", ["search"], { objectType: "Account" });
  assert.deepEqual((accounts.body as any).items.map((o: any) => o.id), ["cid:field"]);
  assert.ok(!(accounts.body as any).items.some((o: any) => o.id === "anonymous"));

  // Captures: own only.
  const caps = field.call("POST", ["search"], { objectType: "Capture" });
  assert.ok((caps.body as any).items.every((o: any) => o.properties.owner === "cid:field"));
  assert.ok(!(caps.body as any).items.some((o: any) => o.id === capC.id));

  // Traversal walks the person's own slice only.
  const nb = field.call("POST", ["traverse"], { objectType: "Capture", id: capA.id, linkTypes: ["refinedInto"] });
  assert.deepEqual((nb.body as any).items.map((n: any) => n.id), [pA.id]);

  // Metrics count only the person's rows: their packets, their balance.
  const count = field.call("POST", ["aggregate"], { metric: "packet_count" });
  assert.equal((count.body as any).rows[0].value, own.length);
  const held = field.call("POST", ["aggregate"], { metric: "credits_held" });
  assert.equal((held.body as any).rows[0].value, b.balance("cid:field"));

  // The service surface is unchanged: it still sees everyone.
  const all = ontologyRoute({ method: "POST", path: ["search"], body: { objectType: "Packet" }, actor: SERVICE_ACTOR, board: b.snapshot(), audit: new AuditLog() });
  assert.ok((all.body as any).total > own.length);
});

test("person ontology: column policies keep counterparties anonymous", () => {
  const { b, pA, grantA, mission } = peopleBoard();

  // The contributor sees the grant on their own packet, but not who bought it.
  const field = asPerson(b, "cid:field");
  const g = field.call("POST", ["search"], { objectType: "Grant", filters: [{ property: "id", op: "eq", value: grantA.id }] });
  assert.equal((g.body as any).total, 1);
  assert.equal((g.body as any).items[0].properties.licensee, "anonymous");
  assert.ok(!JSON.stringify(g.body).includes("cid:retail"));

  // The licensee sees the same grant as their own, and no packet from the owner's silo.
  const retail = asPerson(b, "cid:retail");
  const rg = retail.call("POST", ["search"], { objectType: "Grant" });
  assert.ok((rg.body as any).items.some((o: any) => o.id === grantA.id && o.properties.licensee === "cid:retail"));
  assert.ok((rg.body as any).items.every((o: any) => o.properties.licensee === "cid:retail"));
  const rp = retail.call("POST", ["search"], { objectType: "Packet" });
  assert.ok(!(rp.body as any).items.some((o: any) => o.id === pA.id));

  // Mission parties see each other as anonymous; a third party cannot see a claimed mission.
  const fm = field.call("POST", ["search"], { objectType: "Mission", filters: [{ property: "id", op: "eq", value: mission.id }] });
  assert.equal((fm.body as any).items[0].properties.buyer, "cid:field");
  assert.equal((fm.body as any).items[0].properties.claimer, "anonymous");
  assert.ok(!JSON.stringify(fm.body).includes("cid:other"));
  const om = asPerson(b, "cid:other").call("POST", ["search"], { objectType: "Mission", filters: [{ property: "id", op: "eq", value: mission.id }] });
  assert.equal((om.body as any).items[0].properties.claimer, "cid:other");
  assert.equal((om.body as any).items[0].properties.buyer, "anonymous");
  const tm = retail.call("POST", ["search"], { objectType: "Mission", filters: [{ property: "id", op: "eq", value: mission.id }] });
  assert.equal((tm.body as any).total, 0);
});

test("person ontology: lineage stays inside the visible slice", () => {
  const { b, capA, pA, grantA } = peopleBoard();
  const field = asPerson(b, "cid:field");

  const impact = field.call("POST", ["lineage"], { objectType: "Capture", id: capA.id });
  assert.equal(impact.status, 200);
  const down = impact.body as any;
  assert.ok(down.affectedObjectIds.includes(`Packet:${pA.id}`));
  assert.ok(down.affectedObjectIds.includes(`Grant:${grantA.id}`));
  assert.ok(down.affectedObjectIds.includes("Metric:grant_revenue"));
  assert.ok(!down.affectedObjectIds.some((id: string) => id.includes("cid:retail") || id.includes("cid:other")));
  assert.ok(!JSON.stringify(down).includes("cid:retail"));

  const up = field.call("POST", ["lineage"], { objectType: "Grant", id: grantA.id, direction: "upstream" });
  assert.equal(up.status, 200);
  assert.ok((up.body as any).affectedObjectIds.includes(`Packet:${pA.id}`));
  assert.ok((up.body as any).affectedObjectIds.includes(`Account:cid:field`));
  assert.ok(!(up.body as any).affectedObjectIds.some((id: string) => id.includes("cid:retail")));

  // Another person's objects are not in this lineage graph at all.
  assert.equal(field.call("POST", ["lineage"], { objectType: "Account", id: "cid:other" }).status, 404);
});

test("person ontology: actions are policy-checked on the person's own objects; audit is actor-scoped", () => {
  const { b, pA, pB, mission } = peopleBoard();
  const field = asPerson(b, "cid:field");
  const statusOf = (id: string) => b.snapshot().packets.find((p) => p.id === id)!.status;

  // Dry run on the person's own packet: planned, nothing changes, nothing logged.
  const plan = field.call("POST", ["actions", "listPacket"], { objectId: pB.id, params: { priceCredits: 25 }, dryRun: true });
  assert.equal(plan.status, 200);
  assert.equal((plan.body as any).status, "planned");
  assert.equal(statusOf(pB.id), "private");
  assert.equal(field.audit.length, 0);

  // Commit: the real backend changes and the audit entry carries the person's CID.
  const done = field.call("POST", ["actions", "listPacket"], { objectId: pB.id, params: { priceCredits: 25 } });
  assert.equal(done.status, 200);
  assert.equal((done.body as any).status, "applied");
  assert.equal(statusOf(pB.id), "listed");
  assert.equal(field.audit.length, 1);
  assert.equal(field.audit.entries()[0]!.actor, "cid:field");

  // The buyer can cancel their own open mission.
  const open = b.postMission({ buyer: "cid:field", title: "Open one", brief: "Brief 555-0144.", rewardCredits: 5, placeClass: "street" });
  const cancel = field.call("POST", ["actions", "cancelMission"], { objectId: open.id });
  assert.equal(cancel.status, 200);
  assert.equal((cancel.body as any).status, "applied");
  assert.equal(b.snapshot().missions.find((m) => m.id === open.id)!.status, "cancelled");

  // The claimer of someone else's mission cannot cancel it (buyer is anonymous to them).
  const other = asPerson(b, "cid:other");
  const claimerCancel = other.call("POST", ["actions", "cancelMission"], { objectId: mission.id });
  assert.equal(claimerCancel.status, 403);
  assert.equal((claimerCancel.body as any).status, "denied");
  assert.equal(b.snapshot().missions.find((m) => m.id === mission.id)!.status, "claimed");

  // A licensee has no Packet object for the licensed packet: the action is not found, never applied.
  const retail = asPerson(b, "cid:retail");
  const denied = retail.call("POST", ["actions", "keepPacket"], { objectId: pA.id });
  assert.equal(denied.status, 404);
  assert.equal((denied.body as any).status, "not_found");
  assert.equal(statusOf(pA.id), "listed");

  // The personal audit route only returns the caller's own entries, even when asked for another actor.
  const own = field.call("GET", ["audit"]);
  assert.equal(own.status, 200);
  assert.ok((own.body as any).entries.length > 0);
  assert.ok((own.body as any).entries.every((e: any) => e.actor === "cid:field"));
  assert.equal((own.body as any).verify.valid, true);
  // Asking for another actor's entries still returns only the caller's own (the denied cancel above).
  const theirs = other.call("GET", ["audit"], undefined, new URLSearchParams({ actor: "cid:field" }));
  assert.equal((theirs.body as any).entries.length, 1);
  assert.ok((theirs.body as any).entries.every((e: any) => e.actor === "cid:other"));
  assert.ok(!(theirs.body as any).entries.some((e: any) => e.actor === "cid:field"));
  assert.equal(field.audit.verify().valid, true);
});

test("ontology HTTP: /v1/ontology/me is person-scoped and refuses the service token", async () => {
  const backend = getBackend();
  const cap = backend.capture({ owner: "cid:ann", note: "Ann's private note 555-0155.", placeLabel: "Ann's street", placeClass: "street" });
  const refined = backend.refine(cap.id).packet!;
  backend.decide(refined.id, "keep");
  const other = backend.capture({ owner: "cid:bob", note: "Bob's private note 555-0166.", placeLabel: "Bob's street", placeClass: "street" });
  const bobPacket = backend.refine(other.id).packet!;
  backend.decide(bobPacket.id, "keep");
  const server = createHrvstServer("svc", async (t) => (t === "ann" ? { cid: "cid:ann" } : t === "bob" ? { cid: "cid:bob" } : null), null, { env: {} });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const ann = { authorization: "Bearer ann", "content-type": "application/json" };
  const bob = { authorization: "Bearer bob", "content-type": "application/json" };
  const svc = { authorization: "Bearer svc", "content-type": "application/json" };
  const post = (path: string, body: unknown) => fetch(`${base}${path}`, { method: "POST", headers: ann, body: JSON.stringify(body) });
  try {
    assert.equal((await fetch(`${base}/v1/ontology/me`)).status, 401);
    assert.equal((await fetch(`${base}/v1/ontology/me`, { headers: svc })).status, 403);
    assert.equal((await fetch(`${base}/v1/ontology`, { headers: ann })).status, 403);

    const desc = await fetch(`${base}/v1/ontology/me`, { headers: ann });
    assert.equal(desc.status, 200);
    const d = (await desc.json()) as any;
    assert.deepEqual(d.scope, { view: "person", actor: "cid:ann" });
    assert.equal(d.tools.find((t: any) => t.name === "ontology_search").route.path, "/v1/ontology/me/search");

    // Ann sees her own packet, never Bob's, and no private words.
    const found = await post("/v1/ontology/me/search", { objectType: "Packet" });
    assert.equal(found.status, 200);
    const items = ((await found.json()) as any).items as any[];
    assert.ok(items.some((o) => o.id === refined.id));
    assert.ok(!items.some((o) => o.id === bobPacket.id));
    assert.ok(!JSON.stringify(items).includes("555-0155"));
    assert.ok(!JSON.stringify(items).includes("cid:bob"));

    const agg = await post("/v1/ontology/me/aggregate", { metric: "packet_count" });
    assert.equal(agg.status, 200);
    assert.equal(((await agg.json()) as any).rows[0].value, backend.snapshotFor("cid:ann").packets.length);

    // Dry run then commit on Ann's own packet.
    const dry = await post("/v1/ontology/me/actions/listPacket", { objectId: refined.id, params: { priceCredits: 20 }, dryRun: true });
    assert.equal(dry.status, 200);
    assert.equal(((await dry.json()) as any).status, "planned");
    assert.equal(backend.snapshot().packets.find((p) => p.id === refined.id)!.status, "private");
    const done = await post("/v1/ontology/me/actions/listPacket", { objectId: refined.id, params: { priceCredits: 20 } });
    assert.equal(done.status, 200);
    assert.equal(((await done.json()) as any).status, "applied");
    assert.equal(backend.snapshot().packets.find((p) => p.id === refined.id)!.status, "listed");

    // Ann's audit shows her own action; Bob's audit shows none of Ann's.
    const annAudit = (await (await fetch(`${base}/v1/ontology/me/audit`, { headers: ann })).json()) as any;
    assert.ok(annAudit.entries.some((e: any) => e.actor === "cid:ann" && e.outcome === "applied"));
    assert.ok(annAudit.entries.every((e: any) => e.actor === "cid:ann"));
    const bobAudit = (await (await fetch(`${base}/v1/ontology/me/audit`, { headers: bob })).json()) as any;
    assert.ok(bobAudit.entries.every((e: any) => e.actor === "cid:bob"));
    assert.equal(bobAudit.entries.length, 0);

    // The service surface still sees both packets and the audit chain verifies.
    const all = await fetch(`${base}/v1/ontology/search`, { method: "POST", headers: svc, body: JSON.stringify({ objectType: "Packet" }) });
    assert.equal(all.status, 200);
    const allItems = ((await all.json()) as any).items as any[];
    assert.ok(allItems.some((o) => o.id === refined.id) && allItems.some((o) => o.id === bobPacket.id));
  } finally {
    await new Promise((r) => server.close(r));
  }
});
