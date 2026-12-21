import assert from "node:assert/strict";
import test from "node:test";
import type { AddressInfo } from "node:net";
import { getBackend, HrvstBackend, seed } from "../src/domain.ts";
import { createHrvstServer } from "../src/server.ts";
import { hrvstCommit, ontologyRoute, SERVICE_ACTOR } from "../src/ontology/api.ts";
import { AuditLog } from "../src/ontology/audit.ts";
import type { ActionResult } from "../src/ontology/actions.ts";

/** A real backend: the demo seed, one sale, one listed packet and one kept packet. */
function liveBoard() {
  const b = new HrvstBackend();
  seed(b);
  const cap = b.capture({ owner: "cid:field", note: "Broken bench slat at the bus stop, call 555-0100 for details.", placeLabel: "Bus stop 12", placeClass: "street", category: "maintenance", severity: 3 });
  const packet = b.refine(cap.id).packet!;
  b.decide(packet.id, "list", 40);
  const grant = b.license(packet.id, "cid:retail");
  const cap2 = b.capture({ owner: "cid:field", note: "Step-free entrance on the east side of the post office.", placeLabel: "Post office", placeClass: "public_building" });
  const p2 = b.refine(cap2.id).packet!;
  b.decide(p2.id, "keep");
  return { b, board: b.snapshot(), packet, p2, grant, cap, cap2 };
}

test("ontology API: describe lists the model and MCP-style tools with routes", () => {
  const { board } = liveBoard();
  const audit = new AuditLog();
  const res = ontologyRoute({ method: "GET", path: [], actor: SERVICE_ACTOR, board, audit });
  assert.equal(res.status, 200);
  const d = res.body as any;
  assert.equal(d.name, "hrvst-ontology");
  assert.deepEqual(d.objectTypes.map((t: any) => t.name).sort(), ["Account", "Capture", "CreditEntry", "Grant", "Mission", "Packet", "Signal"]);
  assert.ok(d.objectTypes.find((t: any) => t.name === "Packet").properties.some((p: any) => p.name === "priceCredits" && p.type === "number"));
  assert.equal(d.linkTypes.find((l: any) => l.name === "refinedInto").cardinality, "one-to-one");
  assert.ok(d.metrics.some((m: any) => m.name === "grant_revenue" && m.computation === "sum" && m.property === "priceCredits"));
  assert.ok(d.actions.find((a: any) => a.name === "listPacket").parameters.some((p: any) => p.name === "priceCredits" && p.required === true));
  assert.equal(d.tools.length, 7);
  const search = d.tools.find((t: any) => t.name === "ontology_search");
  assert.equal(search.route.path, "/v1/ontology/search");
  assert.deepEqual(search.inputSchema.required, ["objectType"]);
  assert.ok(d.tools.find((t: any) => t.name === "ontology_action").route.path.startsWith("/v1/ontology/actions/"));
  // The description never carries private words.
  assert.ok(!JSON.stringify(d).includes("555-0100"));
  assert.equal(ontologyRoute({ method: "POST", path: [], actor: SERVICE_ACTOR, board, audit }).status, 405);
});

test("ontology API: search, traverse and aggregate over the live board", () => {
  const { b, board, packet, p2, grant, cap } = liveBoard();
  const audit = new AuditLog();
  const call = (path: string[], body: Record<string, unknown>) => ontologyRoute({ method: "POST", path, body, actor: SERVICE_ACTOR, board, audit });

  const found = call(["search"], { objectType: "Packet", filters: [{ property: "status", op: "eq", value: "listed" }], sort: { property: "priceCredits", direction: "desc" }, select: ["status", "priceCredits"] });
  assert.equal(found.status, 200);
  const list = found.body as any;
  assert.equal(list.total, board.packets.filter((p) => p.status === "listed").length);
  assert.ok(list.items.every((o: any) => o.properties.status === "listed"));
  assert.deepEqual(Object.keys(list.items[0].properties).sort(), ["id", "priceCredits", "status"]);

  assert.equal(call(["search"], { objectType: "Nope" }).status, 404);
  assert.equal(call(["search"], { objectType: "Packet", filters: [{ property: "status", op: "bogus" }] }).status, 400);
  assert.equal(call(["search"], {}).status, 400);

  const nb = call(["traverse"], { objectType: "Packet", id: packet.id, linkTypes: ["licensedAs"] });
  assert.equal(nb.status, 200);
  assert.deepEqual((nb.body as any).items.map((n: any) => n.id), [grant.id]);

  const reach = call(["traverse"], { objectType: "Account", id: "cid:field", mode: "reachable", direction: "out", maxDepth: 1 });
  assert.equal(reach.status, 200);
  assert.ok((reach.body as any).items.some((n: any) => n.type === "Capture" && n.id === cap.id));
  assert.ok((reach.body as any).items.some((n: any) => n.type === "Packet" && n.id === p2.id));

  const paths = call(["traverse"], { objectType: "Account", id: "cid:field", mode: "paths", to: { objectType: "Grant", id: grant.id }, maxDepth: 2 });
  assert.equal(paths.status, 200);
  const first = (paths.body as any).paths[0];
  assert.equal(first.length, 3);
  assert.equal(first[1].id, packet.id);
  assert.equal(first[2].via.linkType, "licensedAs");
  assert.equal(call(["traverse"], { objectType: "Account", id: "cid:field", mode: "paths" }).status, 400);
  assert.equal(call(["traverse"], { objectType: "Account", id: "cid:nobody" }).status, 404);

  const total = call(["aggregate"], { metric: "grant_revenue" });
  assert.equal(total.status, 200);
  assert.equal((total.body as any).rows[0].value, board.grants.reduce((s, g) => s + g.priceCredits, 0));

  const grouped = call(["aggregate"], { metric: "packet_count", groupBy: "status" });
  assert.equal(grouped.status, 200);
  const rows = (grouped.body as any).rows as { group: unknown; value: number; count: number }[];
  assert.equal(rows.reduce((s, r) => s + r.value, 0), b.snapshot().packets.length);
  assert.ok(rows.some((r) => r.group === "listed"));

  assert.equal(call(["aggregate"], { metric: "nope" }).status, 404);
  assert.equal(call(["aggregate"], { metric: "packet_count", groupBy: "nope" }).status, 400);
});

test("ontology API: lineage impact, field impact and provenance", () => {
  const { board, packet, grant, cap } = liveBoard();
  const audit = new AuditLog();
  const call = (body: Record<string, unknown>) => ontologyRoute({ method: "POST", path: ["lineage"], body, actor: SERVICE_ACTOR, board, audit });

  const impact = call({ objectType: "Capture", id: cap.id });
  assert.equal(impact.status, 200);
  const down = impact.body as any;
  assert.ok(down.affectedObjectIds.includes(`Packet:${packet.id}`));
  assert.ok(down.affectedObjectIds.includes(`Grant:${grant.id}`));
  assert.ok(down.affectedObjectIds.includes("Metric:grant_revenue"));
  assert.equal(down.totalAffected, down.affectedObjectIds.length);

  const field = call({ objectType: "Capture", id: cap.id, field: "note" });
  assert.equal(field.status, 200);
  assert.ok((field.body as any).refs.some((r: any) => r.objectId === `Packet:${packet.id}` && r.field === "observation"));

  const up = call({ objectType: "Grant", id: grant.id, direction: "upstream" });
  assert.equal(up.status, 200);
  assert.ok((up.body as any).affectedObjectIds.includes(`Capture:${cap.id}`));
  assert.ok((up.body as any).affectedObjectIds.includes("Account:cid:field"));
  assert.equal(call({ objectType: "Grant", id: grant.id, direction: "sideways" }).status, 400);
});

test("ontology API: actions dry-run, commit to the real backend, policy denial and audit chain", () => {
  const { b, board, p2 } = liveBoard();
  const audit = new AuditLog();
  const commit = (plan: ActionResult) => hrvstCommit(b, plan);
  const run = (action: string, body: Record<string, unknown>, actor = SERVICE_ACTOR) =>
    ontologyRoute({ method: "POST", path: ["actions", action], body, actor, board: b.snapshot(), audit, commit });
  const statusOf = (id: string) => b.snapshot().packets.find((p) => p.id === id)!.status;

  // Dry run: the plan is returned, the backend and the audit log are untouched.
  const plan = run("listPacket", { objectId: p2.id, params: { priceCredits: 25 }, dryRun: true });
  assert.equal(plan.status, 200);
  assert.equal((plan.body as any).status, "planned");
  assert.equal((plan.body as any).after.status, "listed");
  assert.deepEqual((plan.body as any).changedFields, ["priceCredits", "status"]);
  assert.equal(statusOf(p2.id), "private");
  assert.equal(audit.length, 0);

  // Unknown action: 404, nothing logged.
  assert.equal(run("noSuchAction", { objectId: p2.id }).status, 404);
  assert.equal(audit.length, 0);

  // A person who is not the owner is denied and nothing changes, but the attempt is logged.
  const denied = run("listPacket", { objectId: p2.id, params: { priceCredits: 10 } }, { id: "cid:mallory", roles: ["person"] });
  assert.equal(denied.status, 403);
  assert.equal((denied.body as any).status, "denied");
  assert.equal(statusOf(p2.id), "private");
  assert.equal(audit.length, 1);
  assert.equal(audit.entries()[0]!.outcome, "denied");
  assert.equal(audit.entries()[0]!.actor, "cid:mallory");

  // A real commit: the backend packet is listed at 25 credits.
  const done = run("listPacket", { objectId: p2.id, params: { priceCredits: 25 } });
  assert.equal(done.status, 200);
  assert.equal((done.body as any).status, "applied");
  assert.equal(statusOf(p2.id), "listed");
  assert.equal(b.snapshot().packets.find((p) => p.id === p2.id)!.priceCredits, 25);
  assert.equal(audit.length, 2);
  assert.equal(audit.entries()[1]!.outcome, "applied");

  // Again: the pre-condition (private or draft) no longer holds: refused, logged, unchanged.
  const again = run("listPacket", { objectId: p2.id, params: { priceCredits: 30 } });
  assert.equal(again.status, 409);
  assert.equal((again.body as any).status, "precondition_failed");
  assert.equal(b.snapshot().packets.find((p) => p.id === p2.id)!.priceCredits, 25);
  assert.equal(audit.length, 3);

  // Keep it again, through the governed action.
  const kept = run("keepPacket", { objectId: p2.id });
  assert.equal(kept.status, 200);
  assert.equal((kept.body as any).status, "applied");
  assert.equal(statusOf(p2.id), "private");

  // An out-of-range price fails the domain pre-condition.
  const cheap = run("listPacket", { objectId: p2.id, params: { priceCredits: 0 } });
  assert.equal(cheap.status, 409);
  assert.equal(statusOf(p2.id), "private");

  // Missing parameters are an invalid request (400), not a crash.
  const missing = run("listPacket", { objectId: p2.id });
  assert.equal(missing.status, 400);
  assert.equal((missing.body as any).status, "invalid");

  assert.equal(audit.verify().valid, true);
  const outcomes = audit.entries().map((e) => e.outcome);
  assert.deepEqual(outcomes, ["denied", "applied", "rejected", "applied", "rejected", "rejected"]);
  for (const [i, e] of audit.entries().entries()) {
    assert.equal(e.seq, i + 1);
    if (i > 0) assert.equal(e.previousHash, audit.entries()[i - 1]!.hash);
  }
});

test("ontology HTTP: service token only, real reads, dry run then committed action, audit", async () => {
  const backend = getBackend();
  const cap = backend.capture({ owner: "cid:field", note: "Loose paving stone near the library door, ring 555-0199.", placeLabel: "Library", placeClass: "public_building" });
  const refined = backend.refine(cap.id).packet!;
  backend.decide(refined.id, "keep");
  const server = createHrvstServer("svc", async (t) => (t === "ann" ? { cid: "cid:ann" } : null), null, { env: {} });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const svc = { authorization: "Bearer svc", "content-type": "application/json" };
  const post = (path: string, body: unknown) => fetch(`${base}${path}`, { method: "POST", headers: svc, body: JSON.stringify(body) });
  try {
    assert.equal((await fetch(`${base}/v1/ontology`)).status, 401);
    assert.equal((await fetch(`${base}/v1/ontology`, { headers: { authorization: "Bearer ann" } })).status, 403);
    assert.equal((await fetch(`${base}/v1/ontology/search`, { method: "POST", body: "{}" })).status, 401);

    const desc = await fetch(`${base}/v1/ontology`, { headers: svc });
    assert.equal(desc.status, 200);
    const d = (await desc.json()) as any;
    assert.ok(d.objectTypes.some((t: any) => t.name === "Packet"));
    assert.equal(d.tools.length, 7);

    const search = await post("/v1/ontology/search", { objectType: "Packet", filters: [{ property: "id", op: "eq", value: refined.id }] });
    assert.equal(search.status, 200);
    const found = (await search.json()) as any;
    assert.equal(found.total, 1);
    assert.equal(found.items[0].properties.observation, undefined);
    assert.ok(!JSON.stringify(found).includes("555-0199"));

    const agg = await post("/v1/ontology/aggregate", { metric: "packet_count" });
    assert.equal(agg.status, 200);
    assert.equal(((await agg.json()) as any).rows[0].value, backend.snapshot().packets.length);

    const trav = await post("/v1/ontology/traverse", { objectType: "Capture", id: cap.id, linkTypes: ["refinedInto"] });
    assert.equal(trav.status, 200);
    assert.deepEqual(((await trav.json()) as any).items.map((n: any) => n.id), [refined.id]);

    const bad = await post("/v1/ontology/search", { objectType: "Nope" });
    assert.equal(bad.status, 404);

    // Dry run: planned, nothing committed.
    const dry = await post("/v1/ontology/actions/listPacket", { objectId: refined.id, params: { priceCredits: 30 }, dryRun: true });
    assert.equal(dry.status, 200);
    const plan = (await dry.json()) as any;
    assert.equal(plan.status, "planned");
    assert.equal(plan.after.status, "listed");
    assert.equal(backend.snapshot().packets.find((p) => p.id === refined.id)!.status, "private");

    // Committed action: the real backend changes and the reply says so.
    const done = await post("/v1/ontology/actions/listPacket", { objectId: refined.id, params: { priceCredits: 30 } });
    assert.equal(done.status, 200);
    assert.equal(((await done.json()) as any).status, "applied");
    const listed = backend.snapshot().packets.find((p) => p.id === refined.id)!;
    assert.equal(listed.status, "listed");
    assert.equal(listed.priceCredits, 30);

    // Listed once: a second listing fails the pre-condition and is still logged.
    const again = await post("/v1/ontology/actions/listPacket", { objectId: refined.id, params: { priceCredits: 30 } });
    assert.equal(again.status, 409);
    assert.equal(((await again.json()) as any).status, "precondition_failed");

    const auditRes = await fetch(`${base}/v1/ontology/audit`, { headers: svc });
    assert.equal(auditRes.status, 200);
    const auditBody = (await auditRes.json()) as any;
    assert.equal(auditBody.verify.valid, true);
    assert.deepEqual(auditBody.entries.map((e: any) => e.outcome), ["applied", "rejected"]);
    assert.equal(auditBody.entries[0].actor, "service");
    assert.equal(auditBody.entries[0].objectType, "Packet");
    assert.equal(auditBody.entries[1].previousHash, auditBody.entries[0].hash);

    const filtered = await fetch(`${base}/v1/ontology/audit?actionName=listPacket&objectId=${encodeURIComponent(refined.id)}`, { headers: svc });
    assert.equal(((await filtered.json()) as any).entries.length, 2);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test("ontology API: traversal depth and paging are bounded, bad shapes are 400", () => {
  const { board, packet } = liveBoard();
  const audit = new AuditLog();
  const call = (path: string[], body: Record<string, unknown>) => ontologyRoute({ method: "POST", path, body, actor: SERVICE_ACTOR, board, audit });
  const base = { objectType: "Packet", id: packet.id, mode: "reachable" };
  assert.equal(call(["traverse"], { ...base, maxDepth: 2 }).status, 200);
  // An oversized depth is clamped to the engine maximum, never unbounded.
  const huge = call(["traverse"], { ...base, maxDepth: 1000 });
  assert.equal(huge.status, 200);
  assert.ok((huge.body as any).items.every((n: any) => n.depth <= 6));
  assert.equal(call(["traverse"], { ...base, maxDepth: 0 }).status, 400);
  assert.equal(call(["traverse"], { ...base, mode: "teleport" }).status, 400);
  assert.equal(call(["traverse"], { objectType: "Packet", id: packet.id, mode: "paths" }).status, 400);
  assert.equal(call(["search"], { objectType: "Packet", limit: -1 }).status, 400);
  const big = call(["search"], { objectType: "Packet", limit: 1e9 });
  assert.equal(big.status, 200);
  assert.ok((big.body as any).items.length <= 1000);
  assert.equal(call(["search"], { objectType: "Packet", offset: "x" }).status, 400);
  assert.equal(call(["aggregate"], {}).status, 400);
  assert.equal(call(["lineage"], { objectType: "Packet", id: packet.id, direction: "sideways" }).status, 400);
});

test("ontology API: unknown routes and wrong methods fail cleanly without leaking data", () => {
  const { board } = liveBoard();
  const audit = new AuditLog();
  const call = (method: string, path: string[]) => ontologyRoute({ method: method as any, path, body: {}, actor: SERVICE_ACTOR, board, audit });
  for (const path of [["nope"], ["search", "extra"], ["actions"]]) {
    const res = call("POST", path);
    assert.ok(res.status >= 400 && res.status < 500, `POST /${path.join("/")} -> ${res.status}`);
    assert.ok(!JSON.stringify(res.body).includes("555-0100"));
  }
  const get = call("GET", ["search"]);
  assert.ok(get.status === 404 || get.status === 405);
  assert.equal(audit.entries().length, 0);
});
