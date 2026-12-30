import assert from "node:assert/strict";
import test from "node:test";
import { LineageGraph } from "../src/ontology/graph.ts";

const edge = (id: string, up: string, down: string, extra: object = {}) => ({
  id, upstreamId: up, upstreamType: "T", downstreamId: down, downstreamType: "T",
  transformation: "copy", timestamp: "2026-12-20T12:00:00.000Z", ...extra,
});

test("lineage graph: cycles terminate and each node is reported once", () => {
  const g = new LineageGraph();
  g.addEdge(edge("e1", "a", "b"));
  g.addEdge(edge("e2", "b", "c"));
  g.addEdge(edge("e3", "c", "a"));
  const r = g.impactAnalysis("a");
  assert.deepEqual(r.affectedObjectIds.sort(), ["b", "c"]);
  assert.equal(r.totalAffected, 2);
  assert.deepEqual(g.provenance("a").affectedObjectIds.sort(), ["b", "c"]);
});

test("lineage graph: rejects duplicate, self and malformed edges; unknown node has no impact", () => {
  const g = new LineageGraph();
  g.addEdge(edge("e1", "a", "b"));
  assert.throws(() => g.addEdge(edge("e1", "a", "c")), /already exists/);
  assert.throws(() => g.addEdge(edge("e2", "a", "a")), /own upstream/);
  assert.throws(() => g.addEdge(edge("e3", "a", "c", { timestamp: "nope" })), /ISO date/);
  assert.throws(() => g.addEdge(edge("e4", "a", "c", { fieldLevel: [{ upstreamField: "x", downstreamField: "" }] })), /field mappings/);
  assert.equal(g.listEdges().length, 1);
  assert.equal(g.impactAnalysis("zzz").totalAffected, 0);
});

test("lineage graph: diamond fan-in reports shared downstream once; leaf has no impact", () => {
  const g = new LineageGraph();
  g.addEdge(edge("e1", "a", "b"));
  g.addEdge(edge("e2", "a", "c"));
  g.addEdge(edge("e3", "b", "d"));
  g.addEdge(edge("e4", "c", "d"));
  const r = g.impactAnalysis("a");
  assert.deepEqual(r.affectedObjectIds.sort(), ["b", "c", "d"]);
  assert.equal(g.impactAnalysis("d").totalAffected, 0);
});

test("canonicalJson: key order independent, drops undefined keys, nests", async () => {
  const { canonicalJson } = await import("../src/ontology/audit.ts");
  assert.equal(canonicalJson({ b: 1, a: { d: 2, c: [3, { z: 1, y: undefined }] } }), '{"a":{"c":[3,{"z":1}],"d":2},"b":1}');
  assert.equal(canonicalJson({ a: 1, b: 2 }), canonicalJson({ b: 2, a: 1 }));
  assert.equal(canonicalJson(undefined), "null");
});

test("lineage graph: impact of a chain lists every transitive downstream node once", () => {
  const g = new LineageGraph();
  g.addEdge(edge("e1", "a", "b"));
  g.addEdge(edge("e2", "b", "c"));
  g.addEdge(edge("e3", "c", "d"));
  const r = g.impactAnalysis("a");
  assert.deepEqual(r.affectedObjectIds.sort(), ["b", "c", "d"]);
  assert.equal(r.totalAffected, 3);
  assert.equal(g.impactAnalysis("c").totalAffected, 1);
});

test("lineage graph: leaf node has no downstream impact", () => {
  const g = new LineageGraph();
  g.addEdge(edge("e1", "a", "b"));
  const r = g.impactAnalysis("b");
  assert.equal(r.totalAffected, 0);
  assert.deepEqual(r.affectedObjectIds, []);
});

test("lineage graph: impact of unknown node is empty", () => {
  const g = new LineageGraph();
  g.addEdge(edge("e1", "a", "b"));
  const r = g.impactAnalysis("nope");
  assert.equal(r.totalAffected, 0);
  assert.deepEqual(r.affectedObjectIds, []);
});

test("lineage graph: provenance walks upstream and unknown node is empty", () => {
  const g = new LineageGraph();
  g.addEdge(edge("e1", "a", "b"));
  g.addEdge(edge("e2", "b", "c"));
  assert.deepEqual(g.provenance("c").affectedObjectIds.sort(), ["a", "b"]);
  assert.equal(g.provenance("a").totalAffected, 0);
  assert.equal(g.provenance("nope").totalAffected, 0);
});

test("lineage graph: impact analysis terminates on cycles", () => {
  const g = new LineageGraph();
  g.addEdge(edge("e1", "a", "b"));
  g.addEdge(edge("e2", "b", "c"));
  g.addEdge(edge("e3", "c", "a"));
  const r = g.impactAnalysis("a");
  assert.ok(r.affectedObjectIds.includes("b"));
  assert.ok(r.affectedObjectIds.includes("c"));
});

test("lineage graph: provenance terminates on cycles", () => {
  const g = new LineageGraph();
  g.addEdge(edge("e1", "a", "b"));
  g.addEdge(edge("e2", "b", "a"));
  const r = g.provenance("a");
  assert.ok(r.affectedObjectIds.includes("b"));
});

test("lineage graph: provenance of fan-in lists every upstream source once", () => {
  const g = new LineageGraph();
  g.addEdge(edge("e1", "s1", "r"));
  g.addEdge(edge("e2", "s2", "r"));
  g.addEdge(edge("e3", "s1", "s2"));
  assert.deepEqual(g.provenance("r").affectedObjectIds.sort(), ["s1", "s2"]);
});

test("lineage graph: provenance of a root source is empty", () => {
  const g = new LineageGraph();
  g.addEdge(edge("e1", "s", "r"));
  assert.equal(g.provenance("s").totalAffected, 0);
});

test("lineage graph: provenance of an unknown node is empty", () => {
  const g = new LineageGraph();
  g.addEdge(edge("e1", "s", "r"));
  assert.equal(g.provenance("nope").totalAffected, 0);
});

test("lineage graph: impact and provenance are symmetric on a chain", () => {
  const g = new LineageGraph();
  g.addEdge(edge("e1", "a", "b"));
  g.addEdge(edge("e2", "b", "c"));
  assert.equal(g.impactAnalysis("a").totalAffected, 2);
  assert.equal(g.provenance("c").totalAffected, 2);
});

test("lineage graph: diamond impact reports the sink once", () => {
  const g = new LineageGraph();
  g.addEdge(edge("e1", "a", "b"));
  g.addEdge(edge("e2", "a", "c"));
  g.addEdge(edge("e3", "b", "d"));
  g.addEdge(edge("e4", "c", "d"));
  const r = g.impactAnalysis("a");
  assert.deepEqual(r.affectedObjectIds.sort(), ["b", "c", "d"]);
  assert.equal(r.totalAffected, 3);
});

test("lineage graph: diamond provenance reports the root once", () => {
  const g = new LineageGraph();
  g.addEdge(edge("e1", "a", "b"));
  g.addEdge(edge("e2", "a", "c"));
  g.addEdge(edge("e3", "b", "d"));
  g.addEdge(edge("e4", "c", "d"));
  assert.equal(g.provenance("d").totalAffected, 3);
});

test("lineage graph: diamond provenance lists exactly the upstream ids", () => {
  const g = new LineageGraph();
  g.addEdge(edge("e1", "a", "b"));
  g.addEdge(edge("e2", "a", "c"));
  g.addEdge(edge("e3", "b", "d"));
  g.addEdge(edge("e4", "c", "d"));
  assert.deepEqual(g.provenance("d").affectedObjectIds.sort(), ["a", "b", "c"]);
});

test("lineage graph: disconnected components do not affect each other's impact", () => {
  const g = new LineageGraph();
  g.addEdge(edge("e1", "a", "b"));
  g.addEdge(edge("e2", "x", "y"));
  assert.deepEqual(g.impactAnalysis("a").affectedObjectIds, ["b"]);
  assert.deepEqual(g.provenance("y").affectedObjectIds, ["x"]);
});

test("lineage graph: leaf node has no downstream impact", () => {
  const g = new LineageGraph();
  g.addEdge(edge("e1", "a", "b"));
  assert.equal(g.impactAnalysis("b").totalAffected, 0);
});

test("lineage graph: root node has no upstream provenance", () => {
  const g = new LineageGraph();
  g.addEdge(edge("e1", "a", "b"));
  assert.equal(g.provenance("a").totalAffected, 0);
});

test("lineage graph: chain impact lists all downstream ids", () => {
  const g = new LineageGraph();
  g.addEdge(edge("e1", "a", "b"));
  g.addEdge(edge("e2", "b", "c"));
  g.addEdge(edge("e3", "c", "d"));
  assert.deepEqual(g.impactAnalysis("a").affectedObjectIds.sort(), ["b", "c", "d"]);
});

test("lineage graph: chain provenance of leaf lists all upstream ids", () => {
  const g = new LineageGraph();
  g.addEdge(edge("e1", "a", "b"));
  g.addEdge(edge("e2", "b", "c"));
  assert.equal(g.provenance("c").totalAffected, 2);
});

test("lineage graph: unknown node has zero impact", () => {
  const g = new LineageGraph();
  g.addEdge(edge("e1", "a", "b"));
  assert.equal(g.impactAnalysis("zzz").totalAffected, 0);
});

test("lineage graph: fan-out impact counts every direct child once", () => {
  const g = new LineageGraph();
  g.addEdge(edge("e1", "a", "b"));
  g.addEdge(edge("e2", "a", "c"));
  g.addEdge(edge("e3", "a", "d"));
  const r = g.impactAnalysis("a");
  assert.deepEqual(r.affectedObjectIds.sort(), ["b", "c", "d"]);
  assert.equal(r.totalAffected, 3);
});

test("lineage graph: fan-out child provenance is only its parent", () => {
  const g = new LineageGraph();
  g.addEdge(edge("e1", "a", "b"));
  g.addEdge(edge("e2", "a", "c"));
  assert.deepEqual(g.provenance("b").affectedObjectIds, ["a"]);
  assert.equal(g.provenance("c").totalAffected, 1);
});

test("lineage graph: fan-in provenance lists every parent once", () => {
  const g = new LineageGraph();
  g.addEdge(edge("e1", "a", "d"));
  g.addEdge(edge("e2", "b", "d"));
  g.addEdge(edge("e3", "c", "d"));
  const r = g.provenance("d");
  assert.deepEqual(r.affectedObjectIds.sort(), ["a", "b", "c"]);
  assert.equal(r.totalAffected, 3);
});

test("lineage graph: fan-in parent impact is only the shared child", () => {
  const g = new LineageGraph();
  g.addEdge(edge("e1", "a", "d"));
  g.addEdge(edge("e2", "b", "d"));
  assert.deepEqual(g.impactAnalysis("a").affectedObjectIds, ["d"]);
  assert.equal(g.impactAnalysis("b").totalAffected, 1);
});

test("lineage graph: fan-in sibling parents do not impact each other", () => {
  const g = new LineageGraph();
  g.addEdge(edge("e1", "a", "d"));
  g.addEdge(edge("e2", "b", "d"));
  assert.ok(!g.impactAnalysis("a").affectedObjectIds.includes("b"));
  assert.ok(!g.provenance("a").affectedObjectIds.includes("b"));
});

test("lineage graph: diamond reports shared descendant once", () => {
  const g = new LineageGraph();
  g.addEdge(edge("e1", "a", "b"));
  g.addEdge(edge("e2", "a", "c"));
  g.addEdge(edge("e3", "b", "d"));
  g.addEdge(edge("e4", "c", "d"));
  const r = g.impactAnalysis("a");
  assert.deepEqual(r.affectedObjectIds.sort(), ["b", "c", "d"]);
  assert.equal(r.totalAffected, 3);
});

test("lineage graph: self-loop edge is rejected and leaves the graph unchanged", () => {
  const g = new LineageGraph();
  g.addEdge(edge("e2", "a", "b"));
  assert.throws(() => g.addEdge(edge("e1", "a", "a")), /own upstream/);
  assert.deepEqual(g.impactAnalysis("a").affectedObjectIds, ["b"]);
});

test("lineage graph: duplicate edge id is rejected and original edge is preserved", () => {
  const g = new LineageGraph();
  g.addEdge(edge("e1", "a", "b"));
  assert.throws(() => g.addEdge(edge("e1", "a", "c")), /already exists/);
  assert.equal(g.listEdges().length, 1);
  assert.deepEqual(g.impactAnalysis("a").affectedObjectIds, ["b"]);
});

test("lineage graph: impact analysis terminates on a cycle and excludes the origin", () => {
  const g = new LineageGraph();
  g.addEdge(edge("e1", "a", "b"));
  g.addEdge(edge("e2", "b", "c"));
  try { g.addEdge(edge("e3", "c", "a")); } catch { /* cycle may be rejected */ }
  const r = g.impactAnalysis("a");
  assert.ok(!r.affectedObjectIds.includes("a"));
  assert.ok(r.affectedObjectIds.includes("b"));
});

test("lineage graph: disjoint components do not leak into impact or provenance", () => {
  const g = new LineageGraph();
  g.addEdge(edge("e1", "a", "b"));
  g.addEdge(edge("e2", "x", "y"));
  assert.deepEqual(g.impactAnalysis("a").affectedObjectIds, ["b"]);
  assert.deepEqual(g.provenance("y").affectedObjectIds, ["x"]);
  assert.equal(g.impactAnalysis("y").totalAffected, 0);
});

test("lineage graph: provenance of a root and impact of a leaf are empty", () => {
  const g = new LineageGraph();
  g.addEdge(edge("e1", "a", "b"));
  assert.equal(g.provenance("a").totalAffected, 0);
  assert.equal(g.impactAnalysis("b").totalAffected, 0);
});

test("lineage graph: listEdges preserves insertion order and impact total matches ids", () => {
  const g = new LineageGraph();
  g.addEdge(edge("e1", "a", "b"));
  g.addEdge(edge("e2", "a", "c"));
  g.addEdge(edge("e3", "c", "d"));
  assert.deepEqual(g.listEdges().map((e) => e.id), ["e1", "e2", "e3"]);
  const r = g.impactAnalysis("a");
  assert.equal(r.totalAffected, r.affectedObjectIds.length);
  assert.deepEqual(r.affectedObjectIds.sort(), ["b", "c", "d"]);
});

test("lineage graph: rejects bad timestamp and bad field mapping; stored edge is copied", () => {
  const g = new LineageGraph();
  assert.throws(() => g.addEdge(edge("e1", "a", "b", { timestamp: "not-a-date" })), /ISO date/);
  assert.throws(
    () => g.addEdge(edge("e2", "a", "b", { fieldLevel: [{ upstreamField: "x", downstreamField: "" }] })),
    /field mappings/,
  );
  assert.equal(g.listEdges().length, 0);
  const fl = [{ upstreamField: "x", downstreamField: "y" }];
  g.addEdge(edge("e3", "a", "b", { fieldLevel: fl }));
  fl[0].downstreamField = "mutated";
  assert.equal(g.getEdge("e3")?.fieldLevel?.[0].downstreamField, "y");
});

test("lineage graph: fieldImpact follows mapped fields only and widens to '*' on unmapped edges", () => {
  const g = new LineageGraph();
  g.addEdge(edge("e1", "a", "b", { fieldLevel: [{ upstreamField: "x", downstreamField: "y" }] }));
  g.addEdge(edge("e2", "b", "c", { fieldLevel: [{ upstreamField: "y", downstreamField: "z" }] }));
  g.addEdge(edge("e3", "b", "d"));
  assert.deepEqual(g.fieldImpact("a", "x"), [
    { objectId: "b", field: "y" },
    { objectId: "c", field: "z" },
    { objectId: "d", field: "*" },
  ]);
  assert.deepEqual(g.fieldImpact("a", "unmapped"), []);
});

test("lineage graph: diamond topology reports the shared downstream node once", () => {
  const g = new LineageGraph();
  g.addEdge(edge("e1", "a", "b"));
  g.addEdge(edge("e2", "a", "c"));
  g.addEdge(edge("e3", "b", "d"));
  g.addEdge(edge("e4", "c", "d"));
  const r = g.impactAnalysis("a");
  assert.deepEqual(r.affectedObjectIds.sort(), ["b", "c", "d"]);
  assert.equal(r.totalAffected, 3);
});

test("lineage graph: impact of an unknown object is empty", () => {
  const g = new LineageGraph();
  g.addEdge(edge("e1", "a", "b"));
  const r = g.impactAnalysis("nope");
  assert.deepEqual(r.affectedObjectIds, []);
  assert.equal(r.totalAffected, 0);
});

test("lineage graph: fieldImpact from '*' follows every mapping and terminates on cycles", () => {
  const g = new LineageGraph();
  g.addEdge(edge("e1", "a", "b", { fieldLevel: [{ upstreamField: "x", downstreamField: "y" }, { upstreamField: "p", downstreamField: "q" }] }));
  g.addEdge(edge("e2", "b", "a", { fieldLevel: [{ upstreamField: "y", downstreamField: "x" }] }));
  const r = g.fieldImpact("a", "*");
  assert.deepEqual(r, [
    { objectId: "b", field: "y" },
    { objectId: "b", field: "q" },
    { objectId: "a", field: "x" },
  ]);
});

test("lineage graph: fieldImpact of an unknown object is empty", () => {
  const g = new LineageGraph();
  g.addEdge(edge("e1", "a", "b"));
  assert.deepEqual(g.fieldImpact("nope", "x"), []);
});

test("lineage graph: fieldImpact ignores edges whose mappings do not match the field", () => {
  const g = new LineageGraph();
  g.addEdge(edge("e1", "a", "b", { fieldLevel: [{ upstreamField: "x", downstreamField: "y" }] }));
  assert.deepEqual(g.fieldImpact("a", "other"), []);
});

test("lineage graph: fieldImpact treats edges without field mappings as whole-object dependencies", () => {
  const g = new LineageGraph();
  g.addEdge(edge("e1", "a", "b"));
  assert.deepEqual(g.fieldImpact("a", "x"), [{ objectId: "b", field: "*" }]);
});

test("lineage graph: provenance of a diamond lists each ancestor once and ignores unrelated edges", () => {
  const g = new LineageGraph();
  g.addEdge(edge("e1", "src", "m1"));
  g.addEdge(edge("e2", "src", "m2"));
  g.addEdge(edge("e3", "m1", "out"));
  g.addEdge(edge("e4", "m2", "out"));
  g.addEdge(edge("e5", "src", "other"));
  const r = g.provenance("out");
  assert.deepEqual([...r.affectedObjectIds].sort(), ["m1", "m2", "src"]);
  assert.equal(r.totalAffected, 3);
  assert.deepEqual(g.provenance("src").affectedObjectIds, []);
});

test("lineage graph: returned edges are copies, so callers cannot rewrite the audit trail", () => {
  const g = new LineageGraph();
  g.addEdge(edge("e1", "a", "b", { fieldLevel: [{ upstreamField: "x", downstreamField: "y" }] }));
  const got = g.getEdge("e1")!;
  got.transformation = "tampered";
  got.fieldLevel![0].upstreamField = "tampered";
  g.listEdges()[0].downstreamId = "tampered";
  const again = g.getEdge("e1")!;
  assert.equal(again.transformation, "copy");
  assert.equal(again.fieldLevel![0].upstreamField, "x");
  assert.equal(again.downstreamId, "b");
});

test("lineage graph: listEdges, getUpstream and getDownstream return copies that cannot corrupt the graph", () => {
  const g = new LineageGraph();
  g.addEdge(edge("e1", "a", "b", { fieldLevel: [{ upstreamField: "x", downstreamField: "y" }] }));
  const listed = g.listEdges()[0];
  listed.transformation = "tampered";
  listed.fieldLevel![0].downstreamField = "tampered";
  g.getUpstream("b")[0].downstreamId = "zzz";
  g.getDownstream("a")[0].fieldLevel![0].upstreamField = "tampered";
  const fresh = g.getEdge("e1")!;
  assert.equal(fresh.transformation, "copy");
  assert.equal(fresh.downstreamId, "b");
  assert.deepEqual(fresh.fieldLevel, [{ upstreamField: "x", downstreamField: "y" }]);
  assert.deepEqual(g.fieldImpact("a", "x"), [{ objectId: "b", field: "y" }]);
});

test("lineage graph: mutating the caller's edge after addEdge does not alter the stored edge", () => {
  const g = new LineageGraph();
  const input = edge("e1", "a", "b", { fieldLevel: [{ upstreamField: "x", downstreamField: "y" }] }) as any;
  g.addEdge(input);
  input.downstreamId = "tampered";
  input.fieldLevel[0].downstreamField = "tampered";
  const stored = g.getEdge("e1")!;
  assert.equal(stored.downstreamId, "b");
  assert.deepEqual(stored.fieldLevel, [{ upstreamField: "x", downstreamField: "y" }]);
});

test("lineage graph: fieldImpact from '*' follows every mapping and an unmapped edge yields '*' downstream", () => {
  const g = new LineageGraph();
  g.addEdge(edge("e1", "a", "b", { fieldLevel: [{ upstreamField: "x", downstreamField: "y" }, { upstreamField: "p", downstreamField: "q" }] }));
  g.addEdge(edge("e2", "b", "c"));
  const out = g.fieldImpact("a", "*");
  assert.deepEqual(out, [
    { objectId: "b", field: "y" },
    { objectId: "b", field: "q" },
    { objectId: "c", field: "*" },
  ]);
  assert.deepEqual(g.fieldImpact("a", "nope"), []);
});
