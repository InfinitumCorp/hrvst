import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HrvstBackend, seed } from "../src/domain.ts";
import { buildHrvstOntology, node, registerHrvstOntology } from "../src/ontology/hrvst.ts";
import { OntologyRegistry } from "../src/ontology/registry.ts";
import { OntologyStore } from "../src/ontology/store.ts";

const fixedNow = () => new Date("2026-12-20T12:00:00.000Z");

/** A real backend: the demo seed, one sale, one mission submitted and accepted, one fault signal. */
function liveBoard() {
  const b = new HrvstBackend();
  seed(b);
  const cap = b.capture({ owner: "cid:field", note: "Broken bench slat at the bus stop, call 555-0100 for details.", placeLabel: "Bus stop 12", placeClass: "street", category: "maintenance", severity: 3 });
  const packet = b.refine(cap.id).packet!;
  b.decide(packet.id, "list", 40);
  const grant = b.license(packet.id, "cid:retail");
  const mission = b.snapshot().missions.find((m) => m.buyer === "cid:auditor")!;
  const cap2 = b.capture({ owner: "cid:field", note: "Step-free entrance on the east side of the post office.", placeLabel: "Post office", placeClass: "public_building" });
  const p2 = b.refine(cap2.id).packet!;
  b.decide(p2.id, "keep");
  b.claimMission(mission.id, "cid:field");
  b.submitMission(mission.id, p2.id, "cid:field");
  b.acceptMission(mission.id, "cid:auditor");
  const signal = b.signalArchitect(packet.id, "cid:field");
  return { board: b.snapshot(), packet, p2, grant, mission, signal, cap, cap2 };
}

test("hrvst ontology: schema registers with links, metrics and actions", () => {
  const r = registerHrvstOntology(new OntologyRegistry({ now: fixedNow }));
  assert.deepEqual(r.listObjectTypes().map((t) => t.name).sort(), ["Account", "Capture", "CreditEntry", "Grant", "Mission", "Packet", "Signal"]);
  assert.equal(r.getLinkType("refinedInto")?.cardinality, "one-to-one");
  assert.ok(r.getMetric("platform_fees"));
  assert.deepEqual(r.listActions().map((a) => a.name).sort(), ["cancelMission", "keepPacket", "listPacket", "markSignalDelivered"]);
  // Registering twice at the same version is refused (one canonical definition each).
  assert.throws(() => registerHrvstOntology(r), /version 1 must be greater/);
});

test("hrvst ontology: projects the live board without the private words", () => {
  const { board, packet, grant, cap } = liveBoard();
  const o = buildHrvstOntology(board, { now: fixedNow });
  assert.equal(o.store.countObjects("Packet"), board.packets.length);
  assert.equal(o.store.countObjects("Grant"), board.grants.length);
  assert.equal(o.store.countObjects("CreditEntry"), board.ledger.length);
  assert.equal(o.store.getObject("Account", "escrow")?.properties.kind, "escrow");
  assert.equal(o.store.getObject("Account", "cid:field")?.properties.kind, "person");
  const p = o.store.getObject("Packet", packet.id)!.properties;
  assert.equal(p.status, "listed");
  assert.equal(p.priceCredits, 40);
  assert.equal(p.observation, undefined);
  const c = o.store.getObject("Capture", cap.id)!.properties;
  assert.equal(c.note, undefined);
  // Nothing of any note or observation reaches the ontology, in any object or link.
  const dump = JSON.stringify(o.store.snapshot());
  for (const cap of board.captures) assert.ok(!dump.includes(cap.note), "a capture note leaked");
  for (const pk of board.packets) assert.ok(!dump.includes(pk.observation), "an observation leaked");
  assert.ok(!dump.includes("555-0100"));
  // Typed links follow the domain.
  assert.deepEqual(o.query.neighbours("Packet", packet.id, { linkTypes: ["licensedAs"] }).map((n) => n.id), [grant.id]);
  assert.deepEqual(o.query.neighbours("Packet", packet.id, { linkTypes: ["refinedInto"], direction: "in" }).map((n) => n.id), [cap.id]);
});

test("hrvst ontology: lineage from account to capture, packet, grant, signal and metrics", () => {
  const { board, packet, grant, signal, cap, mission, p2 } = liveBoard();
  const o = buildHrvstOntology(board, { now: fixedNow });
  const impact = o.lineage.impactAnalysis(node("Capture", cap.id)).affectedObjectIds;
  for (const id of [node("Packet", packet.id), node("Grant", grant.id), node("Signal", signal.id), node("Metric", "grant_revenue"), node("Metric", "avg_packet_quality")]) {
    assert.ok(impact.includes(id), `${id} should be downstream of the capture`);
  }
  assert.ok(o.lineage.impactAnalysis(node("Packet", p2.id)).affectedObjectIds.includes(node("Mission", mission.id)));
  const prov = o.lineage.provenance(node("Grant", grant.id)).affectedObjectIds;
  assert.ok(prov.includes(node("Capture", cap.id)));
  assert.ok(prov.includes(node("Account", "cid:field")));
  // Field level: the note feeds the packet's observation, which is what a licence delivers.
  const fields = o.lineage.fieldImpact(node("Capture", cap.id), "note").map((f) => `${f.objectId}.${f.field}`);
  assert.ok(fields.includes(`${node("Packet", packet.id)}.observation`));
  assert.ok(fields.includes(`${node("Grant", grant.id)}.delivery`));
});

test("hrvst ontology: governed metrics agree with the books", () => {
  const { board, grant } = liveBoard();
  const o = buildHrvstOntology(board, { now: fixedNow });
  const total = (m: string) => o.store.aggregate(m)[0].value;
  assert.equal(total("grant_revenue"), board.grants.reduce((s, g) => s + g.priceCredits, 0));
  assert.equal(total("platform_fees"), board.grants.reduce((s, g) => s + g.platformCredits, 0));
  assert.equal(total("contributor_earnings")! + total("platform_fees")!, total("grant_revenue"));
  assert.equal(grant.platformCredits, 6); // 15 percent of 40
  // Every credit line adds up to what the accounts hold: the ledger and balances agree.
  assert.equal(total("credit_flow"), total("credits_held"));
  const byStatus = o.store.aggregate("packet_count", { groupBy: "status" });
  assert.deepEqual(Object.fromEntries(byStatus.map((r) => [r.group, r.value])), Object.fromEntries(
    [...new Set(board.packets.map((p) => p.status))].map((s) => [s, board.packets.filter((p) => p.status === s).length]),
  ));
});

test("hrvst ontology: actions check owner, restricted place and price, dry-run commits nothing", () => {
  const b = new HrvstBackend();
  const cap = b.capture({ owner: "cid:ann", note: "Pothole by the crossing.", placeLabel: "Crossing", placeClass: "street" });
  const p = b.refine(cap.id).packet!;
  b.decide(p.id, "keep", undefined, "cid:ann");
  const home = b.capture({ owner: "cid:ann", note: "Damp patch in the hall.", placeLabel: "Home", placeClass: "home_interior" });
  const hp = b.refine(home.id, true).packet!;
  b.decide(hp.id, "keep", undefined, "cid:ann");
  const o = buildHrvstOntology(b.snapshot(), { now: fixedNow });
  const ann = { id: "cid:ann", roles: ["person"] };

  const dry = o.actions.execute("listPacket", ann, { objectId: p.id, params: { priceCredits: 25 } }, { dryRun: true });
  assert.equal(dry.status, "planned");
  assert.deepEqual(dry.changedFields.sort(), ["priceCredits", "status"]);
  assert.equal(o.store.getObject("Packet", p.id)!.properties.status, "private");
  assert.equal(o.audit.entries().length, 0);

  assert.equal(o.actions.execute("listPacket", { id: "cid:bob", roles: ["person"] }, { objectId: p.id, params: { priceCredits: 25 } }).status, "denied");
  assert.equal(o.actions.execute("listPacket", ann, { objectId: p.id, params: { priceCredits: 0 } }).status, "precondition_failed");
  assert.equal(o.actions.execute("listPacket", ann, { objectId: hp.id, params: { priceCredits: 5 } }).status, "precondition_failed");
  assert.equal(o.actions.execute("markSignalDelivered", ann, { objectId: "nope" }).status, "not_found");

  const done = o.actions.execute("listPacket", ann, { objectId: p.id, params: { priceCredits: 25 } });
  assert.equal(done.status, "applied");
  assert.equal(o.store.getObject("Packet", p.id)!.properties.status, "listed");
  const log = o.audit.entries();
  // Every committed attempt is logged, the unknown signal too.
  assert.deepEqual(log.map((e) => e.outcome), ["denied", "rejected", "rejected", "rejected", "applied"]);
  assert.equal(o.audit.verify().valid, true);
  assert.throws(() => ((log[0] as any).actor = "x"));
});

test("hrvst ontology: persists and reloads the projection", () => {
  const { board, packet } = liveBoard();
  const o = buildHrvstOntology(board, { now: fixedNow });
  const dir = mkdtempSync(join(tmpdir(), "hrvst-onto-"));
  try {
    const file = join(dir, "ontology.json");
    o.store.save(file);
    const r = registerHrvstOntology(new OntologyRegistry({ now: fixedNow }));
    const s = new OntologyStore(r, { now: fixedNow });
    assert.equal(s.load(file), true);
    assert.equal(s.countObjects(), o.store.countObjects());
    assert.equal(s.listLinks().length, o.store.listLinks().length);
    assert.deepEqual(s.getObject("Packet", packet.id), o.store.getObject("Packet", packet.id));
    assert.deepEqual(s.aggregate("grant_revenue"), o.store.aggregate("grant_revenue"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("hrvst ontology: an erased capture or packet leaves no dangling links or lineage", () => {
  const { board, packet, cap, grant } = liveBoard();
  const trimmed = { ...board, captures: board.captures.filter((c) => c.id !== cap.id), packets: board.packets.filter((p) => p.id !== packet.id) };
  const o = buildHrvstOntology(trimmed, { now: fixedNow });
  assert.equal(o.store.getObject("Capture", cap.id), undefined);
  assert.equal(o.store.getObject("Packet", packet.id), undefined);
  // The grant survives, but its link to the erased packet and its lineage edge are skipped.
  assert.ok(o.store.getObject("Grant", grant.id));
  assert.ok(!o.store.listLinks().some((l) => l.fromId === packet.id || l.toId === packet.id || l.fromId === cap.id || l.toId === cap.id));
  assert.ok(!o.lineage.listEdges().some((e) => e.upstreamId === node("Packet", packet.id) || e.downstreamId === node("Packet", packet.id)));
});

test("hrvst ontology: follow-up packets link to their predecessor, never to themselves or a missing packet", () => {
  const { board, packet, p2 } = liveBoard();
  const packets = board.packets.map((p) => {
    if (p.id === p2.id) return { ...p, followsUp: { packetId: packet.id, thread: "t1", status: "open" } } as typeof p;
    if (p.id === packet.id) return { ...p, followsUp: { packetId: packet.id, thread: "t1", status: "open" } } as typeof p; // self reference
    return p;
  });
  packets.push({ ...p2, id: "pkt-orphan", captureId: "cap-gone", followsUp: { packetId: "pkt-gone", thread: "t2", status: "open" } } as typeof p2);
  const o = buildHrvstOntology({ ...board, packets }, { now: fixedNow });
  assert.deepEqual(o.query.neighbours("Packet", p2.id, { linkTypes: ["followsUp"] }).map((n) => n.id), [packet.id]);
  assert.deepEqual(o.query.neighbours("Packet", packet.id, { linkTypes: ["followsUp"], direction: "out" }), []);
  assert.deepEqual(o.query.neighbours("Packet", "pkt-orphan", { linkTypes: ["followsUp"] }), []);
  assert.ok(o.lineage.getEdge(`follow_up:${node("Packet", packet.id)}->${node("Packet", p2.id)}`));
});

test("hrvst ontology: stats count what was projected, and an empty board projects cleanly", () => {
  const { board } = liveBoard();
  const o = buildHrvstOntology(board, { now: fixedNow });
  assert.equal(o.stats.objects, o.store.countObjects());
  assert.equal(o.stats.links, o.store.listLinks().length);
  assert.equal(o.stats.lineageEdges, o.lineage.listEdges().length);
  const empty = buildHrvstOntology({ ...board, captures: [], packets: [], missions: [], grants: [], ledger: [], signals: [], balances: {} }, { now: fixedNow });
  assert.deepEqual(empty.stats, { objects: 0, links: 0, lineageEdges: 0 });
});

test("hrvst ontology: missions, grants and signals for an erased packet keep their objects but get no dangling link or lineage", () => {
  const { board, packet, grant, mission, signal } = liveBoard();
  const gone = "pkt-erased";
  const o = buildHrvstOntology(
    {
      ...board,
      missions: board.missions.map((m) => (m.id === mission.id ? { ...m, packetId: gone } : m)),
      grants: board.grants.map((g) => (g.id === grant.id ? { ...g, packetId: gone } : g)),
      signals: board.signals.map((s) => (s.id === signal.id ? { ...s, packetId: gone } : s)),
    },
    { now: fixedNow },
  );
  assert.ok(o.store.getObject("Mission", mission.id));
  assert.ok(o.store.getObject("Grant", grant.id));
  assert.ok(o.store.getObject("Signal", signal.id));
  for (const [type, id, link] of [["Mission", mission.id, "submittedFor"], ["Grant", grant.id, "licensedAs"], ["Signal", signal.id, "signalled"]] as const) {
    assert.deepEqual(o.query.neighbours(type, id, { linkTypes: [link] }), [], `${type} has no ${link} link`);
  }
  for (const e of o.lineage.listEdges()) {
    assert.notEqual(e.upstreamId, node("Packet", gone));
    assert.notEqual(e.downstreamId, node("Packet", gone));
  }
  // the grant's licensee link does not depend on the packet
  assert.ok(o.query.neighbours("Grant", grant.id, { linkTypes: ["licensee"] }).length > 0);
  assert.ok(o.store.getObject("Packet", packet.id));
});
