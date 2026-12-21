import assert from "node:assert/strict";
import test from "node:test";
import { LineageGraph } from "../src/ontology/graph.ts";
import type { LineageEdge } from "../src/ontology/types.ts";

const at = "2026-12-20T10:00:00.000Z";
const edge = (id: string, up: string, down: string, fieldLevel?: LineageEdge["fieldLevel"]): LineageEdge => ({
  id, upstreamId: up, upstreamType: "T", downstreamId: down, downstreamType: "T", transformation: "copy", timestamp: at, fieldLevel,
});

test("addEdge: required identity and type fields are enforced", () => {
  const g = new LineageGraph();
  assert.throws(() => g.addEdge(null as never), /missing id/);
  assert.throws(() => g.addEdge({ ...edge("e", "a", "b"), id: "" }), /missing id/);
  assert.throws(() => g.addEdge({ ...edge("e", "a", "b"), upstreamId: "" }), /missing id/);
  assert.throws(() => g.addEdge({ ...edge("e", "a", "b"), downstreamType: "" }), /upstreamType, downstreamType/);
  assert.throws(() => g.addEdge({ ...edge("e", "a", "b"), timestamp: undefined as never }), /timestamp/);
  assert.equal(g.listEdges().length, 0);
});

test("addEdge stores a defensive copy: later mutation of the input does not change the graph", () => {
  const g = new LineageGraph();
  const e = edge("e", "a", "b", [{ upstreamField: "x", downstreamField: "y" }]);
  g.addEdge(e);
  e.fieldLevel![0].downstreamField = "tampered";
  e.fieldLevel!.push({ upstreamField: "q", downstreamField: "r" });
  assert.deepEqual(g.getEdge("e")!.fieldLevel, [{ upstreamField: "x", downstreamField: "y" }]);
  assert.deepEqual(g.fieldImpact("a", "x"), [{ objectId: "b", field: "y" }]);
});

test("getUpstream / getDownstream are direct-only and keep insertion order", () => {
  const g = new LineageGraph();
  g.addEdge(edge("1", "a", "b"));
  g.addEdge(edge("2", "a", "c"));
  g.addEdge(edge("3", "b", "c"));
  assert.deepEqual(g.getDownstream("a").map((e) => e.id), ["1", "2"]);
  assert.deepEqual(g.getUpstream("c").map((e) => e.id), ["2", "3"]);
  assert.deepEqual(g.getUpstream("a"), []);
  assert.equal(g.getEdge("nope"), undefined);
});

test("impactAnalysis: a diamond counts the shared node once but records both paths", () => {
  const g = new LineageGraph();
  g.addEdge(edge("1", "a", "b"));
  g.addEdge(edge("2", "a", "c"));
  g.addEdge(edge("3", "b", "d"));
  g.addEdge(edge("4", "c", "d"));
  const r = g.impactAnalysis("a");
  assert.deepEqual(r.affectedObjectIds, ["b", "c", "d"]);
  assert.equal(r.totalAffected, 3);
  assert.deepEqual(r.paths.filter((p) => p.at(-1) === "d").map((p) => p.join(">")).sort(), ["a>b>d", "a>c>d"]);
});

test("fieldImpact: an empty fieldLevel array is an object-level dependency", () => {
  const g = new LineageGraph();
  g.addEdge(edge("1", "a", "b", []));
  assert.deepEqual(g.fieldImpact("a", "anything"), [{ objectId: "b", field: "*" }]);
});

test("fieldImpact: a whole-object impact fans out through every mapping downstream", () => {
  const g = new LineageGraph();
  g.addEdge(edge("1", "a", "b"));
  g.addEdge(edge("2", "b", "c", [{ upstreamField: "p", downstreamField: "q" }, { upstreamField: "r", downstreamField: "s" }]));
  assert.deepEqual(g.fieldImpact("a", "x"), [
    { objectId: "b", field: "*" },
    { objectId: "c", field: "q" },
    { objectId: "c", field: "s" },
  ]);
});

test("fieldImpact: terminates on cycles and reports the start field only if re-reached under another name", () => {
  const g = new LineageGraph();
  g.addEdge(edge("1", "a", "b", [{ upstreamField: "x", downstreamField: "y" }]));
  g.addEdge(edge("2", "b", "a", [{ upstreamField: "y", downstreamField: "x" }]));
  assert.deepEqual(g.fieldImpact("a", "x"), [{ objectId: "b", field: "y" }]);
  assert.deepEqual(g.fieldImpact("ghost", "x"), []);
});

test("fieldImpact: fields with the same name on different objects are distinct", () => {
  const g = new LineageGraph();
  g.addEdge(edge("1", "a", "b", [{ upstreamField: "id", downstreamField: "id" }]));
  g.addEdge(edge("2", "a", "c", [{ upstreamField: "id", downstreamField: "id" }]));
  assert.deepEqual(g.fieldImpact("a", "id"), [{ objectId: "b", field: "id" }, { objectId: "c", field: "id" }]);
});

test("provenance walks upstream: a diamond lists each ancestor once with both paths, and the start is never its own ancestor", () => {
  const g = new LineageGraph();
  g.addEdge(edge("1", "a", "b"));
  g.addEdge(edge("2", "a", "c"));
  g.addEdge(edge("3", "b", "d"));
  g.addEdge(edge("4", "c", "d"));
  const r = g.provenance("d");
  assert.deepEqual(r.affectedObjectIds, ["b", "c", "a"]);
  assert.equal(r.totalAffected, 3);
  assert.deepEqual(r.paths.filter((p) => p.at(-1) === "a").map((p) => p.join(">")).sort(), ["d>b>a", "d>c>a"]);
  assert.deepEqual(g.provenance("a"), { affectedObjectIds: [], totalAffected: 0, paths: [] });
  assert.deepEqual(g.impactAnalysis("unknown").paths, []);
});

test("impactAnalysis and provenance terminate on a cycle and exclude the start node", () => {
  const g = new LineageGraph();
  g.addEdge(edge("1", "a", "b"));
  g.addEdge(edge("2", "b", "c"));
  g.addEdge(edge("3", "c", "a"));
  assert.deepEqual(g.impactAnalysis("a").affectedObjectIds, ["b", "c"]);
  assert.deepEqual(g.provenance("a").affectedObjectIds, ["c", "b"]);
  assert.ok(g.impactAnalysis("a").paths.every((p) => new Set(p).size === p.length));
});

test("addEdge: a non-array fieldLevel is rejected with a clear error", () => {
  const g = new LineageGraph();
  for (const bad of ["ab", 5, {}]) {
    assert.throws(() => g.addEdge(edge("e", "a", "b", bad as never)), /fieldLevel must be an array/);
  }
  assert.equal(g.listEdges().length, 0);
});

test("addEdge: non-string ids, types, transformation and field names are rejected", () => {
  const g = new LineageGraph();
  for (const k of ["id", "upstreamId", "downstreamId", "upstreamType", "downstreamType", "transformation"]) {
    assert.throws(() => g.addEdge({ ...edge("e", "a", "b"), [k]: 5 } as never), new RegExp(`${k} must be a string`));
  }
  assert.throws(() => g.addEdge(edge("e", "a", "b", [{ upstreamField: 1, downstreamField: "x" }] as never)), /field mappings need/);
  assert.equal(g.listEdges().length, 0);
});

test("stored edges are immutable: callers cannot rewrite recorded lineage", () => {
  const g = new LineageGraph();
  g.addEdge(edge("e", "a", "b", [{ upstreamField: "x", downstreamField: "y" }]));
  const got = g.getEdge("e")!;
  assert.throws(() => { got.downstreamId = "z"; }, TypeError);
  assert.throws(() => { got.fieldLevel![0].downstreamField = "z"; }, TypeError);
  assert.throws(() => { got.fieldLevel!.push({ upstreamField: "q", downstreamField: "r" }); }, TypeError);
  assert.deepEqual(g.fieldImpact("a", "x"), [{ objectId: "b", field: "y" }]);
});

test("addEdge: an unparseable timestamp and malformed field mappings are rejected without storing the edge", () => {
  const g = new LineageGraph();
  assert.throws(() => g.addEdge({ ...edge("e", "a", "b"), timestamp: "not-a-date" }), /timestamp must be an ISO date/);
  for (const bad of ["1", "March 3", "2026/12/20", "", "2026-02-31", "2026-04-31T10:00:00Z"]) {
    assert.throws(() => g.addEdge({ ...edge("e", "a", "b"), timestamp: bad }), /timestamp must be an ISO date/, bad);
  }
  assert.throws(() => g.addEdge(edge("e", "a", "b", [{ upstreamField: "x", downstreamField: "" }])), /need upstreamField and downstreamField/);
  assert.throws(() => g.addEdge(edge("e", "a", "b", [null as never])), /need upstreamField and downstreamField/);
  assert.equal(g.listEdges().length, 0);
  g.addEdge(edge("e", "a", "b"));
  assert.equal(g.listEdges().length, 1);
});

test("addEdge: whitespace-only ids are rejected", () => {
  const g = new LineageGraph();
  assert.throws(() => g.addEdge(edge("e1", "  ", "b")), /must not be blank/);
  assert.throws(() => g.addEdge(edge("e1", "a", "\t")), /must not be blank/);
  assert.throws(() => g.addEdge(edge(" ", "a", "b")), /must not be blank/);
  assert.equal(g.listEdges().length, 0);
});

test("addEdge: whitespace-only types, transformation and field names are rejected", () => {
  const g = new LineageGraph();
  assert.throws(() => g.addEdge({ ...edge("e", "a", "b"), upstreamType: " " }), /must not be blank/);
  assert.throws(() => g.addEdge({ ...edge("e", "a", "b"), downstreamType: "\t" }), /must not be blank/);
  assert.throws(() => g.addEdge({ ...edge("e", "a", "b"), transformation: "  " }), /must not be blank/);
  assert.throws(() => g.addEdge(edge("e", "a", "b", [{ upstreamField: " ", downstreamField: "y" }])), /field mappings/);
  assert.equal(g.listEdges().length, 0);
});

test("addEdge: calendar validation handles leap days and years below 100", () => {
  const g = new LineageGraph();
  for (const ok of ["2024-02-29", "0050-01-01"]) g.addEdge({ ...edge(ok, "a", "b"), timestamp: ok });
  for (const bad of ["2026-02-29", "1900-02-29"]) {
    assert.throws(() => g.addEdge({ ...edge(bad, "a", "b"), timestamp: bad }), /timestamp must be an ISO date/, bad);
  }
});

test("addEdge: out-of-range time-of-day and zone offsets are rejected, valid offsets accepted", () => {
  const g = new LineageGraph();
  const good = ["2026-01-01T10:00+05:30", "2026-01-01T23:59:59.999Z", "2026-01-01T10:00:00-08:00"];
  good.forEach((ts, i) => g.addEdge({ ...edge(`ok${i}`, "a", "b"), timestamp: ts }));
  for (const bad of ["2026-01-01T25:00:00Z", "2026-01-01T10:60:00Z", "2026-01-01T10:00+24:00", "2026-01-01T10:00+05:99", "2026-01-01T24:00:01Z"]) {
    assert.throws(() => g.addEdge({ ...edge(bad, "a", "b"), timestamp: bad }), /timestamp must be an ISO date/, bad);
  }
  assert.equal(g.listEdges().length, good.length);
});
