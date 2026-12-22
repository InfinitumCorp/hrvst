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
