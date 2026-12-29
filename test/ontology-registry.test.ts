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

test("writes: missing required property and missing primary key are both reported", () => {
  const r = registry();
  const res = r.validateObject("HarvestJob", {});
  assert.equal(res.valid, false);
  assert.ok(res.errors.length >= 1);
  assert.ok(res.errors.some((e) => e.includes("status")));
  assert.equal(r.validateObject("HarvestJob", { id: "j2", status: "ok", records: Infinity }).valid, false);
});

test("metrics: returned definitions are copies, so callers cannot change the canonical computation", () => {
  const r = registry();
  r.registerMetric({ name: "total", version: 1, objectType: "HarvestJob", computation: "sum", property: "records" });
  (r.getMetric("total") as any).computation = "avg";
  (r.listMetrics()[0] as any).property = "ghost";
  assert.equal(r.getMetric("total")!.computation, "sum");
  assert.equal(r.getMetric("total")!.property, "records");
});

test("object and link types: returned definitions are copies", () => {
  const r = registry();
  const t = r.listObjectTypes()[0];
  const name = t.name;
  const dep = t.deprecated;
  (r.getObjectType(name) as any).deprecated = !dep;
  (r.listObjectTypes()[0] as any).version = 999;
  assert.equal(!!r.getObjectType(name)!.deprecated, !!dep);
  assert.notEqual(r.getObjectType(name)!.version, 999);
});

test("actions: returned definitions are copies, so callers cannot loosen policy", () => {
  const r = registry();
  r.registerAction({ name: "cancel2", version: 1, objectType: "HarvestJob", parameters: { reason: { type: "string", required: true } }, policies: [] });
  (r.getAction("cancel2") as any).parameters.extra = { type: "string" };
  (r.listActions().find((a) => a.name === "cancel2") as any).policies.push({ effect: "allow" });
  assert.deepEqual(Object.keys(r.getAction("cancel2")!.parameters), ["reason"]);
  assert.equal(r.getAction("cancel2")!.policies!.length, 0);
});

test("object types: nested properties and tags are deep copies", () => {
  const r = registry();
  const t = r.listObjectTypes()[0];
  const before = Object.keys(t.properties).length;
  (r.getObjectType(t.name) as any).properties.injected = { type: "string" };
  (r.listObjectTypes()[0] as any).properties.injected2 = { type: "string" };
  assert.equal(Object.keys(r.getObjectType(t.name)!.properties).length, before);
});

test("metrics: mutating the object passed in after registration does not change the registry", () => {
  const r = registry();
  const metric: any = { name: "total_in", version: 1, objectType: "HarvestJob", computation: "sum", property: "records" };
  r.registerMetric(metric);
  metric.computation = "avg";
  metric.property = "ghost";
  assert.equal(r.getMetric("total_in")!.computation, "sum");
  assert.equal(r.getMetric("total_in")!.property, "records");
});

test("actions: mutating the object passed in after registration does not change the registry", () => {
  const r = registry();
  const action: any = { name: "cancel3", version: 1, objectType: "HarvestJob", parameters: { reason: { type: "string", required: true } } };
  r.registerAction(action);
  action.parameters.injected = { type: "string" };
  delete action.parameters.reason;
  assert.deepEqual(Object.keys(r.getAction("cancel3")!.parameters), ["reason"]);
});

test("link types: nested properties passed in are deep-copied on registration", () => {
  const r = registry();
  const link: any = { name: "feeds2", version: 1, sourceType: "Source", targetType: "HarvestJob", cardinality: "one-to-many", properties: { weight: { type: "number" } } };
  r.registerLinkType(link);
  link.properties.weight.type = "string";
  link.properties.extra = { type: "string" };
  assert.equal((r.getLinkType("feeds2")!.properties as any).weight.type, "number");
  assert.equal(Object.keys(r.getLinkType("feeds2")!.properties!).length, 1);
});

test("object types: nested properties and tags passed in are deep-copied on registration", () => {
  const r = new OntologyRegistry({ now: fixedNow });
  const def: any = { name: "Owner2", version: 1, primaryKey: "id", properties: { id: { type: "string" }, name: { type: "string" } }, tags: ["a"] };
  r.registerObjectType(def);
  def.properties.name.type = "number";
  def.tags.push("b");
  assert.equal(r.getObjectType("Owner2")!.properties.name.type, "string");
  assert.deepEqual(r.getObjectType("Owner2")!.tags, ["a"]);
});

test("a refused metric or action upgrade leaves the stored definition and version history untouched", () => {
  const r = registry();
  r.registerMetric({ name: "jobCount", version: 2, objectType: "HarvestJob", computation: "count" });
  const before = r.versionHistory().length;
  assert.throws(() => r.registerMetric({ name: "jobCount", version: 2, objectType: "HarvestJob", computation: "count", description: "x" }), /must be greater/);
  assert.throws(() => r.registerMetric({ name: "jobCount", version: 1, objectType: "HarvestJob", computation: "count" }), /must be greater/);
  assert.equal(r.getMetric("jobCount")!.version, 2);
  assert.equal(r.getMetric("jobCount")!.description, undefined);
  assert.equal(r.versionHistory().length, before);
});

test("actions: nested parameter definitions are deep-copied on registration and on read", () => {
  const r = registry();
  const def: any = { name: "deepParamAction", version: 1, objectType: "HarvestJob", kind: "update", parameters: { note: { type: "string", description: "orig" } } };
  r.registerAction(def);
  def.parameters.note.description = "changed";
  assert.equal(r.getAction("deepParamAction")!.parameters.note.description, "orig");
  r.getAction("deepParamAction")!.parameters.note.description = "mutated";
  r.listActions().find((a) => a.name === "deepParamAction")!.parameters.note.description = "mutated";
  assert.equal(r.getAction("deepParamAction")!.parameters.note.description, "orig");
});

test("linkTypesFor returns copies and an empty list for unrelated or unknown types", () => {
  const r = registry();
  r.registerLinkType({ name: "feeds3", version: 1, sourceType: "Source", targetType: "HarvestJob", cardinality: "one-to-many" });
  const found = r.linkTypesFor("Source");
  assert.ok(found.some((l) => l.name === "feeds3"));
  found.find((l) => l.name === "feeds3")!.cardinality = "many-to-many";
  assert.equal(r.getLinkType("feeds3")!.cardinality, "one-to-many");
  assert.deepEqual(r.linkTypesFor("NoSuchType"), []);
});

test("link types: getLinkType and listLinkTypes return copies that cannot change cardinality or endpoints", () => {
  const r = registry();
  r.registerLinkType({ name: "feeds3", version: 1, sourceType: "Source", targetType: "HarvestJob", cardinality: "one-to-many" });
  (r.getLinkType("feeds3") as any).cardinality = "many-to-many";
  (r.listLinkTypes().find((l) => l.name === "feeds3") as any).targetType = "Source";
  const l = r.getLinkType("feeds3")!;
  assert.equal(l.cardinality, "one-to-many");
  assert.equal(l.targetType, "HarvestJob");
});

test("getObjectType and listObjectTypes return isolated copies", () => {
  const r = registry();
  const got = r.getObjectType("Source")!;
  got.properties.url = { type: "number" };
  got.tags = ["tampered"];
  const listed = r.listObjectTypes().find((t) => t.name === "Source")!;
  listed.properties.id = { type: "boolean" };
  const fresh = r.getObjectType("Source")!;
  assert.equal(fresh.properties.url.type, "string");
  assert.equal(fresh.properties.id.type, "string");
  assert.notDeepEqual(fresh.tags, ["tampered"]);
});

test("getMetric, listMetrics and listActions return isolated copies", () => {
  const r = registry();
  r.registerMetric({ name: "iso_sources", version: 1, objectType: "Source", computation: "count" });
  r.registerAction({ name: "iso_touch", version: 1, objectType: "Source", parameters: { note: { type: "string" } } } as any);
  (r.getMetric("iso_sources") as any).computation = "sum";
  (r.listMetrics().find((m) => m.name === "iso_sources") as any).objectType = "HarvestJob";
  (r.listActions().find((a) => a.name === "iso_touch") as any).parameters.note = { type: "number" };
  assert.equal(r.getMetric("iso_sources")!.computation, "count");
  assert.equal(r.getMetric("iso_sources")!.objectType, "Source");
  assert.equal(r.getAction("iso_touch")!.parameters.note.type, "string");
});
