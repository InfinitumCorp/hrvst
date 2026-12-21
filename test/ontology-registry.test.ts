import assert from "node:assert/strict";
import test from "node:test";
import { OntologyRegistry } from "../src/ontology/registry.ts";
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
  r.registerLinkType({ name: "tagged", version: 1, sourceType: "Source", targetType: "HarvestJob", cardinality: "many-to-many", properties: { weight: { type: "number" } } });
  assert.throws(() => r.registerLinkType({ name: "tagged", version: 2, sourceType: "Source", targetType: "HarvestJob", cardinality: "many-to-many", properties: { weight: { type: "string" } } }), /cannot change the type of 'weight' from number to string/);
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

test("validateObject treats null options as omitted", () => {
  const r = new OntologyRegistry();
  r.registerObjectType(source);
  const expected = ["Missing required property 'id'"];
  assert.deepEqual(r.validateObject("Source", { url: "x" }, null as never).errors, expected);
  assert.deepEqual(r.validateObject("Source", { url: "x" }, null as never), r.validateObject("Source", { url: "x" }));
});

test("object type upgrades cannot drop properties used by actions or change the primary key", () => {
  const r = registry();
  r.registerAction({
    name: "SetStatus",
    version: 1,
    objectType: "HarvestJob",
    parameters: { status: { type: "string" } },
    edits: { status: { param: "status" } },
    policies: [{ columns: ["records"] }],
  } as any);
  const { status, ...noStatus } = harvestJob.properties;
  assert.throws(() => r.registerObjectType({ ...harvestJob, version: 2, properties: noStatus }), /drops 'status', edited by action 'SetStatus'/);
  const { records, ...noRecords } = harvestJob.properties;
  assert.throws(() => r.registerObjectType({ ...harvestJob, version: 2, properties: noRecords }), /drops 'records', used by a policy of action 'SetStatus'/);
  assert.throws(
    () => r.registerObjectType({ ...harvestJob, version: 2, primaryKey: "status", properties: { ...harvestJob.properties } }),
    /cannot change its primary key/,
  );
  assert.equal(r.getObjectType("HarvestJob")!.version, 1);
  r.registerObjectType({ ...harvestJob, version: 2, properties: { ...harvestJob.properties, extra: { type: "string" } } });
  assert.equal(r.getObjectType("HarvestJob")!.version, 2);
});

test("object type upgrade refuses changing an existing property's type", () => {
  const r = new OntologyRegistry();
  r.registerObjectType({ name: "Thing", version: 1, primaryKey: "id", properties: { id: { type: "string" }, size: { type: "number" } } });
  assert.throws(
    () => r.registerObjectType({ name: "Thing", version: 2, primaryKey: "id", properties: { id: { type: "string" }, size: { type: "string" } } }),
    /cannot change the type of 'size' from number to string/,
  );
  assert.equal(r.getObjectType("Thing")!.version, 1);
});

test("upgrading a deprecated object type keeps it deprecated", () => {
  const r = new OntologyRegistry();
  r.registerObjectType({ name: "Thing", version: 1, primaryKey: "id", properties: { id: { type: "string" } } });
  r.deprecateObjectType("Thing", "old");
  r.registerObjectType({ name: "Thing", version: 2, primaryKey: "id", properties: { id: { type: "string" }, x: { type: "string" } } });
  const t = r.getObjectType("Thing")!;
  assert.equal(t.version, 2);
  assert.equal(t.deprecated, true);
  assert.equal(t.deprecationReason, "old");
});

test("object type upgrade refuses a newly required property without a default", () => {
  const r = new OntologyRegistry();
  r.registerObjectType({ name: "Thing", version: 1, primaryKey: "id", properties: { id: { type: "string" }, size: { type: "number" } } });
  assert.throws(
    () => r.registerObjectType({ name: "Thing", version: 2, primaryKey: "id", properties: { id: { type: "string" }, size: { type: "number", required: true } } }),
    /makes 'size' required without a default/,
  );
  assert.throws(
    () => r.registerObjectType({ name: "Thing", version: 2, primaryKey: "id", properties: { id: { type: "string" }, size: { type: "number" }, tag: { type: "string", required: true } } }),
    /makes 'tag' required without a default/,
  );
  r.registerObjectType({ name: "Thing", version: 2, primaryKey: "id", properties: { id: { type: "string" }, size: { type: "number" }, tag: { type: "string", required: true, defaultValue: "x" } } });
  assert.equal(r.getObjectType("Thing")!.version, 2);
});

test("link type upgrade refuses a newly required property without a default", () => {
  const r = new OntologyRegistry();
  r.registerObjectType({ name: "A", version: 1, primaryKey: "id", properties: { id: { type: "string" } } });
  r.registerLinkType({ name: "rel", version: 1, sourceType: "A", targetType: "A", cardinality: "many-to-many", properties: { w: { type: "number" } } });
  assert.throws(
    () => r.registerLinkType({ name: "rel", version: 2, sourceType: "A", targetType: "A", cardinality: "many-to-many", properties: { w: { type: "number", required: true } } }),
    /makes 'w' required without a default/,
  );
  r.registerLinkType({ name: "rel", version: 2, sourceType: "A", targetType: "A", cardinality: "many-to-many", properties: { w: { type: "number" }, n: { type: "string", required: true, defaultValue: "x" } } });
  assert.equal(r.getLinkType("rel")!.version, 2);
});

test("object type upgrades cannot make required a property that an action clears", () => {
  const r = registry();
  r.registerAction({
    name: "ClearRecords",
    version: 1,
    objectType: "HarvestJob",
    parameters: {},
    edits: { records: { value: null } },
  } as any);
  const props = { ...harvestJob.properties, records: { ...harvestJob.properties.records, required: true, defaultValue: 0 } };
  assert.throws(() => r.registerObjectType({ ...harvestJob, version: 2, properties: props }), /makes 'records' required, but action 'ClearRecords' clears it/);
});

test("deprecating an already deprecated object type keeps the first reason and history", () => {
  const r = registry();
  r.deprecateObjectType("Source", "first");
  r.deprecateObjectType("Source", "second");
  assert.equal(r.getObjectType("Source")!.deprecationReason, "first");
  assert.equal(r.versionHistory({ name: "Source" }).filter((h) => h.change === "deprecated").length, 1);
});

test("inherited names are not primary keys or editable properties", () => {
  const r = new OntologyRegistry({ now: fixedNow });
  assert.throws(
    () => r.registerObjectType({ name: "Odd", version: 1, primaryKey: "constructor", properties: { id: { type: "string" } } }),
    /primary key 'constructor' is not a property/,
  );
  r.registerObjectType(source);
  assert.throws(
    () => r.registerAction({ name: "Bad", version: 1, objectType: "Source", kind: "update", parameters: { x: { type: "string" } }, edits: { constructor: { param: "x" } } } as any),
    /edits unknown property 'constructor'/,
  );
});
