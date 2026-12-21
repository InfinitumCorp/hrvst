import assert from "node:assert/strict";
import test from "node:test";
import { OntologyRegistry, parseDatetime } from "../src/ontology/registry.ts";
import { LineageGraph } from "../src/ontology/graph.ts";
import type { LineageEdge, ObjectTypeDefinition } from "../src/ontology/types.ts";

const fixedNow = () => new Date("2026-12-20T11:00:00.000Z");

const harvestJob: ObjectTypeDefinition = {
  name: "HarvestJob",
  version: 1,
  primaryKey: "id",
  properties: {
    id: { type: "string" },
    status: { type: "string", required: true },
    records: { type: "number" },
    startedAt: { type: "datetime" },
    done: { type: "boolean" },
    meta: { type: "json" },
  },
  tags: ["harvest"],
};
const source: ObjectTypeDefinition = { name: "Source", version: 1, primaryKey: "id", properties: { id: { type: "string" }, url: { type: "string" } } };

function registry() {
  const r = new OntologyRegistry({ now: fixedNow });
  r.registerObjectType(source);
  r.registerObjectType(harvestJob);
  return r;
}

test("object types: the primary key must be a declared string/number property and becomes required", () => {
  const r = new OntologyRegistry();
  assert.throws(() => r.registerObjectType({ ...source, primaryKey: "nope" }), /primary key 'nope' is not a property/);
  assert.throws(() => r.registerObjectType({ ...source, properties: { id: { type: "boolean" } } }), /must be string or number/);
  r.registerObjectType(source);
  assert.equal(r.getObjectType("Source")!.properties.id.required, true);
  assert.deepEqual(r.validateObject("Source", { url: "x" }).errors, ["Missing required property 'id'"]);
});

test("object types: bad names, versions and property types are refused", () => {
  const r = new OntologyRegistry();
  assert.throws(() => r.registerObjectType({ ...source, name: "1bad" }), /Invalid ObjectType name/);
  assert.throws(() => r.registerObjectType({ ...source, name: "a/b" }), /Invalid ObjectType name/);
  assert.throws(() => r.registerObjectType({ ...source, version: 0 }), /positive integer/);
  assert.throws(() => r.registerObjectType({ ...source, version: 1.5 }), /positive integer/);
  assert.throws(() => r.registerObjectType({ ...source, properties: { id: { type: "string" }, x: { type: "blob" as any } } }), /unknown type 'blob'/);
  assert.throws(() => r.registerObjectType({ ...source, properties: { id: { type: "string" }, n: { type: "number", defaultValue: "1" } } }), /default of property 'n'/);
  assert.throws(() => r.registerObjectType({ ...source, tags: [""] }), /tags/);
  assert.equal(r.listObjectTypes().length, 0);
});

test("versions must go up, and every change is recorded in the version history", () => {
  const r = registry();
  assert.throws(() => r.registerObjectType({ ...source }), /version 1 must be greater than existing version 1/);
  r.registerObjectType({ ...source, version: 2, properties: { ...source.properties, label: { type: "string" } } });
  r.deprecateObjectType("Source", "replaced by Feed");
  assert.deepEqual(r.versionHistory({ name: "Source" }), [
    { kind: "objectType", name: "Source", version: 1, change: "registered", at: "2026-12-20T11:00:00.000Z" },
    { kind: "objectType", name: "Source", version: 2, change: "upgraded", at: "2026-12-20T11:00:00.000Z" },
    { kind: "objectType", name: "Source", version: 2, change: "deprecated", at: "2026-12-20T11:00:00.000Z" },
  ]);
  assert.equal(r.getObjectType("Source")!.deprecationReason, "replaced by Feed");
  // The history is a copy: callers cannot rewrite it.
  r.versionHistory()[0].version = 99;
  assert.equal(r.versionHistory()[0].version, 1);
});

test("deprecated object types stay readable but take no new links, metrics or actions", () => {
  const r = registry();
  r.deprecateObjectType("Source", "old");
  assert.ok(r.getObjectType("Source"));
  assert.throws(() => r.registerLinkType({ name: "feeds", version: 1, sourceType: "Source", targetType: "HarvestJob", cardinality: "one-to-many" }), /deprecated object type 'Source'/);
  assert.throws(() => r.registerMetric({ name: "sources", version: 1, objectType: "Source", computation: "count" }), /deprecated/);
  assert.throws(() => r.registerAction({ name: "retire", version: 1, objectType: "Source", parameters: {} }), /deprecated/);
});

test("upgrading a deprecated object type keeps it deprecated", () => {
  const r = registry();
  r.deprecateObjectType("Source", "old");
  r.registerObjectType({ ...source, version: 2 });
  assert.equal(r.getObjectType("Source")!.deprecated, true);
  assert.equal(r.getObjectType("Source")!.deprecationReason, "old");
  assert.throws(() => r.registerMetric({ name: "sources", version: 1, objectType: "Source", computation: "count" }), /deprecated/);
});

test("link types: cardinality and endpoints are checked, and endpoints cannot change", () => {
  const r = registry();
  assert.throws(() => r.registerLinkType({ name: "feeds", version: 1, sourceType: "Source", targetType: "HarvestJob", cardinality: "lots" as any }), /unknown cardinality/);
  assert.throws(() => r.registerLinkType({ name: "feeds", version: 1, sourceType: "Source", targetType: "Ghost", cardinality: "one-to-many" }), /unregistered/);
  r.registerLinkType({ name: "feeds", version: 1, sourceType: "Source", targetType: "HarvestJob", cardinality: "one-to-many" });
  assert.throws(() => r.registerLinkType({ name: "feeds", version: 2, sourceType: "HarvestJob", targetType: "Source", cardinality: "one-to-many" }), /cannot change its source or target/);
  assert.throws(() => r.registerLinkType({ name: "feeds", version: 1, sourceType: "Source", targetType: "HarvestJob", cardinality: "many-to-many" }), /must be greater/);
  r.registerLinkType({ name: "feeds", version: 2, sourceType: "Source", targetType: "HarvestJob", cardinality: "many-to-many" });
  assert.equal(r.getLinkType("feeds")!.cardinality, "many-to-many");
  assert.deepEqual(r.linkTypesFor("HarvestJob").map((l) => l.name), ["feeds"]);
});

test("metrics: an empty-string property is rejected, not treated as absent", () => {
  const r = registry();
  assert.throws(() => r.registerMetric({ name: "n", version: 1, objectType: "HarvestJob", computation: "count", property: "" }), /no property ''/);
  assert.throws(() => r.registerMetric({ name: "c", version: 1, objectType: "HarvestJob", computation: "custom", expression: "x", property: "" }), /no property ''/);
});

test("metrics: one canonical computation per name, over a real number property", () => {
  const r = registry();
  assert.throws(() => r.registerMetric({ name: "total", version: 1, objectType: "HarvestJob", computation: "sum" }), /needs a property/);
  assert.throws(() => r.registerMetric({ name: "total", version: 1, objectType: "HarvestJob", computation: "sum", property: "status" }), /needs a number property/);
  assert.throws(() => r.registerMetric({ name: "total", version: 1, objectType: "HarvestJob", computation: "avg", property: "ghost" }), /no property 'ghost'/);
  assert.throws(() => r.registerMetric({ name: "total", version: 1, objectType: "HarvestJob", computation: "custom" }), /needs an expression/);
  assert.throws(() => r.registerMetric({ name: "total", version: 1, objectType: "HarvestJob", computation: "median" as any, property: "records" }), /unknown computation/);
  r.registerMetric({ name: "total", version: 1, objectType: "HarvestJob", computation: "sum", property: "records" });
  assert.throws(() => r.registerMetric({ name: "total", version: 1, objectType: "HarvestJob", computation: "avg", property: "records" }), /must be greater/);
  assert.equal(r.getMetric("total")!.computation, "sum");
  r.registerMetric({ name: "jobs", version: 1, objectType: "HarvestJob", computation: "count" });
  // A new object type version may not drop a property a metric depends on.
  const { records: _drop, ...rest } = harvestJob.properties;
  assert.throws(() => r.registerObjectType({ ...harvestJob, version: 2, properties: rest }), /drops 'records', used by metric 'total'/);
});

test("writes: types, ISO datetimes, finite numbers and undeclared properties", () => {
  const r = registry();
  assert.deepEqual(r.validateObject("HarvestJob", { id: "j1", status: "running", records: 3, startedAt: "2026-12-20T10:00:00Z", done: false, meta: { a: 1 } }), { valid: true, errors: [] });
  assert.deepEqual(r.validateObject("HarvestJob", { id: "j1", status: "ok", startedAt: new Date(0) }).valid, true);
  const bad = r.validateObject("HarvestJob", { id: "j1", status: 5, records: Number.NaN, startedAt: "yesterday", done: "no", extra: 1 });
  assert.equal(bad.valid, false);
  assert.deepEqual(bad.errors.sort(), [
    "Property 'done' must be boolean, got string",
    "Property 'records' must be a finite number",
    "Property 'startedAt' must be a Date or ISO 8601 string",
    "Property 'status' must be string, got number",
    "Unknown property 'extra'",
  ]);
  assert.deepEqual(r.validateObject("HarvestJob", { meta: 1n } as any).errors.includes("Property 'meta' must be JSON-serialisable"), true);
  assert.deepEqual(r.validateObject("HarvestJob", { status: "x" }, { partial: true }), { valid: true, errors: [] });
  assert.deepEqual(r.validateObject("Ghost", {}).errors, ["Unknown object type 'Ghost'"]);
  assert.equal(r.validateObject("HarvestJob", [] as any).valid, false);
  // __proto__ and other inherited names are not declared properties.
  assert.ok(r.validateObject("HarvestJob", JSON.parse('{"id":"j","status":"s","constructor":1}')).errors.includes("Unknown property 'constructor'"));
});

test("actions: parameter schemas are validated on registration and on use", () => {
  const r = registry();
  assert.throws(() => r.registerAction({ name: "cancel", version: 1, objectType: "HarvestJob", parameters: { why: { type: "text" as any } } }), /unknown type/);
  r.registerAction({ name: "cancel", version: 1, objectType: "HarvestJob", parameters: { reason: { type: "string", required: true } } });
  assert.deepEqual(r.validateParameters("cancel", { reason: "dup" }), { valid: true, errors: [] });
  assert.deepEqual(r.validateParameters("cancel", {}).errors, ["Missing required property 'reason'"]);
  assert.deepEqual(r.validateParameters("cancel", { reason: "x", force: true }).errors, ["Unknown property 'force'"]);
  assert.deepEqual(r.validateParameters("nope", {}).errors, ["Unknown action 'nope'"]);
  assert.throws(() => r.registerAction({ name: "cancel", version: 1, objectType: "HarvestJob", parameters: {} }), /must be greater/);
});

const at = "2026-12-20T10:00:00.000Z";
const edge = (id: string, up: string, down: string, fieldLevel?: LineageEdge["fieldLevel"]): LineageEdge => ({
  id, upstreamId: up, upstreamType: "T", downstreamId: down, downstreamType: "T", transformation: "copy", timestamp: at, fieldLevel,
});

test("lineage: edges are validated and append-only", () => {
  const g = new LineageGraph();
  assert.throws(() => g.addEdge({ ...edge("e", "a", "b"), transformation: "" }), /transformation/);
  assert.throws(() => g.addEdge(edge("e", "a", "a")), /its own upstream/);
  assert.throws(() => g.addEdge({ ...edge("e", "a", "b"), timestamp: "soon" }), /timestamp/);
  assert.throws(() => g.addEdge(edge("e", "a", "b", [{ upstreamField: "x", downstreamField: "" }])), /field mappings/);
  g.addEdge(edge("e", "a", "b"));
  assert.throws(() => g.addEdge(edge("e", "a", "c")), /already exists/);
  assert.equal(g.getEdge("e")!.downstreamId, "b");
});

test("lineage: impact analysis and provenance are transitive and stop on cycles", async () => {
  const g = new LineageGraph();
  g.addEdge(edge("1", "src", "rec"));
  g.addEdge(edge("2", "rec", "metric"));
  g.addEdge(edge("3", "metric", "agent"));
  g.addEdge(edge("4", "agent", "src")); // feedback loop back to the start
  g.addEdge(edge("5", "rec", "agent"));
  const impact = await Promise.race([
    Promise.resolve().then(() => g.impactAnalysis("src")),
    new Promise<never>((_, rej) => setTimeout(() => rej(new Error("impactAnalysis did not terminate")), 2000)),
  ]);
  assert.deepEqual(impact.affectedObjectIds, ["rec", "metric", "agent"]);
  assert.equal(impact.totalAffected, 3);
  assert.ok(impact.paths.some((p) => p.join(">") === "src>rec>metric>agent"));
  assert.ok(impact.paths.some((p) => p.join(">") === "src>rec>agent"));
  assert.ok(impact.paths.every((p) => new Set(p).size === p.length));
  assert.deepEqual(g.provenance("metric").affectedObjectIds, ["rec", "src", "agent"]);
  assert.deepEqual(g.impactAnalysis("nobody"), { affectedObjectIds: [], totalAffected: 0, paths: [] });
});

test("lineage: field-level impact follows column mappings; unmapped edges affect the whole object", () => {
  const g = new LineageGraph();
  g.addEdge(edge("1", "source", "record", [{ upstreamField: "body", downstreamField: "text" }, { upstreamField: "url", downstreamField: "origin" }]));
  g.addEdge(edge("2", "record", "packet", [{ upstreamField: "text", downstreamField: "summary" }]));
  g.addEdge(edge("3", "packet", "buyerExport"));
  assert.deepEqual(g.fieldImpact("source", "body"), [
    { objectId: "record", field: "text" },
    { objectId: "packet", field: "summary" },
    { objectId: "buyerExport", field: "*" },
  ]);
  // 'url' reaches record.origin, which nothing downstream reads.
  assert.deepEqual(g.fieldImpact("source", "url"), [{ objectId: "record", field: "origin" }]);
  assert.deepEqual(g.fieldImpact("source", "unused"), []);
  assert.deepEqual(g.fieldImpact("source", "*").map((r) => r.field), ["text", "origin", "summary", "*"]);
});

test("lineage: recorded edges cannot be mutated through returned or input objects", () => {
  const g = new LineageGraph();
  const input = edge("m", "a", "b", [{ upstreamField: "x", downstreamField: "y" }]);
  g.addEdge(input);
  input.downstreamId = "zzz";
  input.fieldLevel![0].downstreamField = "zzz";
  g.getEdge("m")!.downstreamId = "evil";
  g.listEdges()[0].fieldLevel![0].downstreamField = "evil";
  g.getDownstream("a")[0].downstreamId = "evil";
  assert.equal(g.getEdge("m")!.downstreamId, "b");
  assert.deepEqual(g.fieldImpact("a", "x"), [{ objectId: "b", field: "y" }]);
});

test("a new object type version may not drop a property an action edits or a policy names", () => {
  const r = registry();
  r.registerAction({
    name: "SetStatus", version: 1, objectType: "HarvestJob", parameters: { status: { type: "string" } },
    edits: { status: { param: "status" } }, policies: [{ columns: ["records"] }],
  });
  const { status: _s, ...noStatus } = harvestJob.properties;
  assert.throws(() => r.registerObjectType({ ...harvestJob, version: 2, properties: noStatus }), /drops 'status', used by action 'SetStatus'/);
  const { records: _r, ...noRecords } = harvestJob.properties;
  assert.throws(() => r.registerObjectType({ ...harvestJob, version: 2, properties: noRecords }), /drops 'records', used by action 'SetStatus'/);
  r.registerObjectType({ ...harvestJob, version: 2, properties: { ...harvestJob.properties, extra: { type: "string" } } });
  assert.equal(r.getObjectType("HarvestJob")!.version, 2);
});

test("a new object type version may not change a property type that a metric or action depends on", () => {
  const r = registry();
  r.registerMetric({ name: "total", version: 1, objectType: "HarvestJob", computation: "sum", property: "records" });
  r.registerAction({
    name: "SetStatus", version: 1, objectType: "HarvestJob", parameters: { status: { type: "string" } },
    edits: { status: { param: "status" } },
  });
  const retype = (prop: string, type: any) => ({ ...harvestJob, version: 2, properties: { ...harvestJob.properties, [prop]: { type } } });
  assert.throws(() => r.registerObjectType(retype("records", "string")), /makes 'records' string, but metric 'total' needs a number/);
  assert.throws(() => r.registerObjectType(retype("status", "number")), /makes 'status' number, but action 'SetStatus'/);
  assert.equal(r.getObjectType("HarvestJob")!.version, 1);
});

test("a new object type version may not invalidate an action's fixed edit value", () => {
  const r = registry();
  r.registerAction({ name: "Close", version: 1, objectType: "HarvestJob", edits: { status: { value: "closed" } } });
  const retyped = { ...harvestJob, version: 2, properties: { ...harvestJob.properties, status: { type: "number" as const } } };
  assert.throws(() => r.registerObjectType(retyped), /breaks action 'Close'/);
  assert.equal(r.getObjectType("HarvestJob")!.version, 1);
});

test("a new object type version may not change or retype the primary key", () => {
  const r = registry();
  const other = { ...source, version: 2, primaryKey: "url" };
  assert.throws(() => r.registerObjectType(other), /cannot change its primary key from 'id' to 'url'/);
  const retyped = { ...source, version: 2, properties: { ...source.properties, id: { type: "number" as const } } };
  assert.throws(() => r.registerObjectType(retyped), /cannot change the type of primary key 'id'/);
  assert.equal(r.getObjectType("Source")!.version, 1);
});

test("deprecating an already deprecated object type keeps the original reason and history", () => {
  const r = registry();
  r.deprecateObjectType("Source", "first");
  r.deprecateObjectType("Source", "second");
  assert.equal(r.getObjectType("Source")!.deprecationReason, "first");
  assert.equal(r.versionHistory({ name: "Source" }).filter((h) => h.change === "deprecated").length, 1);
});

test("deprecating an object type needs a non-blank reason", () => {
  const r = registry();
  assert.throws(() => r.deprecateObjectType("Source", "  "), /needs a reason/);
  assert.throws(() => r.deprecateObjectType("Source", undefined as any), /needs a reason/);
  assert.equal(r.getObjectType("Source")!.deprecated, undefined);
});

test("the stored deprecation reason is trimmed", () => {
  const r = registry();
  r.deprecateObjectType("Source", "  superseded by Feed \n");
  assert.equal(r.getObjectType("Source")!.deprecationReason, "superseded by Feed");
});

test("registering cannot smuggle in a deprecated flag or revive a type by passing deprecated: false", () => {
  const r = registry();
  r.registerObjectType({ ...source, name: "Fresh", deprecated: true, deprecationReason: "x" });
  assert.equal(r.getObjectType("Fresh")!.deprecated, undefined);
  assert.equal(r.getObjectType("Fresh")!.deprecationReason, undefined);
  r.deprecateObjectType("Source", "old");
  r.registerObjectType({ ...source, version: 2, deprecated: false });
  assert.equal(r.getObjectType("Source")!.deprecated, true);
  assert.equal(r.getObjectType("Source")!.deprecationReason, "old");
});

test("registered object types are isolated from later mutation of the caller's definition", () => {
  const r = registry();
  const def = { ...source, name: "Iso", tags: ["a"], properties: { ...source.properties, note: { type: "string" as const } } };
  r.registerObjectType(def);
  def.tags.push("b");
  (def.properties.note as any).type = "bogus";
  assert.deepEqual(r.getObjectType("Iso")!.tags, ["a"]);
  assert.equal(r.getObjectType("Iso")!.properties.note.type, "string");
});

test("registered link types and actions are isolated from later mutation of the caller's definition", () => {
  const r = registry();
  const link = { name: "feeds", version: 1, sourceType: "Source", targetType: "HarvestJob", cardinality: "one-to-many" as const, properties: { weight: { type: "number" as const } } };
  r.registerLinkType(link);
  (link.properties.weight as any).type = "bogus";
  assert.equal(r.getLinkType("feeds")!.properties!.weight.type, "number");
  const act = { name: "setStatus", version: 1, objectType: "HarvestJob", parameters: { s: { type: "string" as const } }, edits: { status: { param: "s" } } };
  r.registerAction(act as any);
  (act.parameters.s as any).type = "number";
  (act.edits.status as any).param = "ghost";
  assert.equal(r.getAction("setStatus")!.parameters.s.type, "string");
  assert.deepEqual(r.getAction("setStatus")!.edits, { status: { param: "s" } });
});

test("a custom metric cannot name a property its object type lacks", () => {
  const r = new OntologyRegistry();
  r.registerObjectType({ name: "Job", version: 1, primaryKey: "id", properties: { id: { type: "string" } } });
  assert.throws(() => r.registerMetric({ name: "m", version: 1, objectType: "Job", computation: "custom", expression: "f", property: "ghost" }), /no property 'ghost'/);
  r.registerMetric({ name: "m", version: 1, objectType: "Job", computation: "custom", expression: "f", property: "id" });
});

test("a custom metric needs a non-blank string expression", () => {
  const r = new OntologyRegistry();
  r.registerObjectType({ name: "Job", version: 1, primaryKey: "id", properties: { id: { type: "string" } } });
  for (const expression of ["  ", 42, {}] as any[]) {
    assert.throws(() => r.registerMetric({ name: "m", version: 1, objectType: "Job", computation: "custom", expression }), /needs an expression/);
  }
});

test("inherited Object.prototype names are not treated as declared properties", () => {
  const r = new OntologyRegistry();
  assert.throws(() => r.registerObjectType({ name: "Bad", version: 1, primaryKey: "constructor", properties: { id: { type: "string" } } }), /not a property/);
  r.registerObjectType({ name: "Job", version: 1, primaryKey: "id", properties: { id: { type: "string" }, n: { type: "string" } } });
  assert.throws(() => r.registerMetric({ name: "m", version: 1, objectType: "Job", computation: "count", property: "constructor" }), /no property 'constructor'/);
  assert.throws(() => r.registerAction({ name: "a", version: 1, objectType: "Job", edits: { toString: { value: "x" } } } as any), /unknown property 'toString'/);
  assert.throws(() => r.registerAction({ name: "a", version: 1, objectType: "Job", edits: { n: { param: "constructor" } } } as any), /undeclared parameter/);
});

test("a declared property named like an Object.prototype member is optional when omitted", () => {
  const r = new OntologyRegistry();
  r.registerObjectType({ name: "Job", version: 1, primaryKey: "id", properties: { id: { type: "string" }, constructor: { type: "string" }, toString: { type: "number", required: true } } });
  assert.deepEqual(r.validateObject("Job", { id: "a", toString: 1 }), { valid: true, errors: [] });
  assert.deepEqual(r.validateObject("Job", { id: "a" }).errors, ["Missing required property 'toString'"]);
});

test("an upgrade that drops a metric's property named like an Object.prototype member is rejected", () => {
  const r = new OntologyRegistry();
  r.registerObjectType({ name: "Job", version: 1, primaryKey: "id", properties: { id: { type: "string" }, constructor: { type: "number" } } });
  r.registerMetric({ name: "m", version: 1, objectType: "Job", computation: "sum", property: "constructor" });
  assert.throws(() => r.registerObjectType({ name: "Job", version: 2, primaryKey: "id", properties: { id: { type: "string" } } }), /drops 'constructor', used by metric 'm'/);
});

test("a create action must set a primary key named like an Object.prototype member itself", () => {
  const r = new OntologyRegistry();
  r.registerObjectType({ name: "Job", version: 1, primaryKey: "constructor", properties: { constructor: { type: "string" }, n: { type: "string" } } });
  assert.throws(() => r.registerAction({ name: "mk", version: 1, objectType: "Job", kind: "create", edits: { n: { value: "x" } } } as any), /must set primary key 'constructor'/);
});

test("datetimes: impossible calendar days are rejected, not rolled forward", () => {
  const r = registry();
  const ok = (v: string) => r.validateObject("HarvestJob", { id: "j", status: "s", startedAt: v }).valid;
  for (const v of ["2026-02-31", "2026-04-31T10:00:00Z", "2025-02-29", "2026-03-00", "2026-01-01T24:00:00Z", "2026-01-01T24:00"]) assert.equal(ok(v), false, v);
  for (const v of ["2026-02-28", "2024-02-29", "2026-12-31T23:59:59Z", "0000-02-29"]) assert.equal(ok(v), true, v);
});

test("datetimes: out-of-range clock fields and offsets are rejected", () => {
  const r = registry();
  const ok = (v: string) => r.validateObject("HarvestJob", { id: "j", status: "s", startedAt: v }).valid;
  for (const v of ["2026-13-01", "2026-01-01T10:60", "2026-01-01T23:59:60Z", "2026-01-01T10:00:00+24:00", "2026-01-01T10:00:00+05:60"]) assert.equal(ok(v), false, v);
  for (const v of ["2026-01-01T10:00:00+05:30", "2026-01-01T10:00:00.123456789Z"]) assert.equal(ok(v), true, v);
});

test("versionHistory filters match empty-string values instead of ignoring them", () => {
  const r = registry();
  assert.ok(r.versionHistory().length > 0);
  assert.deepEqual(r.versionHistory({ name: "" }), []);
  assert.deepEqual(r.versionHistory({ kind: "" as any }), []);
});

test("datetimes: compact offsets and Date objects are validated; zone-less values read as UTC", () => {
  const r = registry();
  const ok = (v: unknown) => r.validateObject("HarvestJob", { id: "j", status: "s", startedAt: v }).valid;
  assert.equal(ok("2026-01-01T10:00+0530"), true);
  assert.equal(ok("2026-01-01T10:00:00+0099"), false);
  assert.equal(ok(new Date("2026-01-01T00:00:00Z")), true);
  assert.equal(ok(new Date("nope")), false);
  assert.equal(parseDatetime("2026-01-01T10:00:00"), Date.parse("2026-01-01T10:00:00Z"));
  assert.equal(parseDatetime("2026-01-01T10:00"), Date.parse("2026-01-01T10:00:00Z"));
});
