import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OntologyRegistry, parseDatetime } from "../src/ontology/registry.ts";
import { OntologyStore, STORE_FORMAT } from "../src/ontology/store.ts";

const fixedNow = () => new Date("2026-12-20T12:00:00.000Z");
let seq = 0;
const newId = () => `l${String(++seq).padStart(4, "0")}`;

function registry() {
  const r = new OntologyRegistry({ now: fixedNow });
  r.registerObjectType({ name: "Owner", version: 1, primaryKey: "id", properties: { id: { type: "string" }, name: { type: "string" } } });
  r.registerObjectType({ name: "Source", version: 1, primaryKey: "id", properties: { id: { type: "string" }, kind: { type: "string", defaultValue: "web" } } });
  r.registerObjectType({
    name: "Record",
    version: 1,
    primaryKey: "id",
    properties: {
      id: { type: "string" },
      region: { type: "string" },
      price: { type: "number" },
      capturedAt: { type: "datetime" },
      sold: { type: "boolean" },
    },
  });
  r.registerObjectType({ name: "Profile", version: 1, primaryKey: "id", properties: { id: { type: "string" } } });
  r.registerLinkType({ name: "owns", version: 1, sourceType: "Owner", targetType: "Record", cardinality: "one-to-many" });
  r.registerLinkType({ name: "fromSource", version: 1, sourceType: "Record", targetType: "Source", cardinality: "many-to-one", properties: { weight: { type: "number" } } });
  r.registerLinkType({ name: "hasProfile", version: 1, sourceType: "Owner", targetType: "Profile", cardinality: "one-to-one" });
  r.registerLinkType({ name: "cites", version: 1, sourceType: "Record", targetType: "Record", cardinality: "many-to-many" });
  r.registerMetric({ name: "recordCount", version: 1, objectType: "Record", computation: "count" });
  r.registerMetric({ name: "pricedRecords", version: 1, objectType: "Record", computation: "count", property: "price" });
  r.registerMetric({ name: "revenue", version: 1, objectType: "Record", computation: "sum", property: "price" });
  r.registerMetric({ name: "avgPrice", version: 1, objectType: "Record", computation: "avg", property: "price" });
  r.registerMetric({ name: "minPrice", version: 1, objectType: "Record", computation: "min", property: "price" });
  r.registerMetric({ name: "maxPrice", version: 1, objectType: "Record", computation: "max", property: "price" });
  r.registerMetric({ name: "sellThrough", version: 1, objectType: "Record", computation: "custom", expression: "sellThrough" });
  return r;
}

function seeded() {
  const r = registry();
  const s = new OntologyStore(r, { now: fixedNow, newId });
  s.createObject("Owner", { id: "o1", name: "Ann" });
  s.createObject("Owner", { id: "o2", name: "Bo" });
  s.createObject("Source", { id: "s1" });
  s.createObject("Record", { id: "r1", region: "msk", price: 10, sold: true, capturedAt: new Date("2026-12-01T00:00:00Z") });
  s.createObject("Record", { id: "r2", region: "msk", price: 30, sold: false });
  s.createObject("Record", { id: "r3", region: "spb", price: 5, sold: true });
  s.createObject("Record", { id: "r4", region: "spb" });
  s.createObject("Record", { id: "r5" });
  return { r, s };
}

test("objects: writes are validated, defaults filled, dates stored as ISO, duplicates refused", () => {
  const { s } = seeded();
  assert.equal(s.getObject("Source", "s1")!.properties.kind, "web");
  assert.equal(s.getObject("Record", "r1")!.properties.capturedAt, "2026-12-01T00:00:00.000Z");
  assert.throws(() => s.createObject("Record", { id: "r1" }), /already exists/);
  assert.throws(() => s.createObject("Record", { id: "r9", price: "12" }), /must be a finite number/);
  assert.throws(() => s.createObject("Record", { id: "r9", colour: "red" }), /Unknown property 'colour'/);
  assert.throws(() => s.createObject("Nope", { id: "x" }), /Unknown object type/);
  assert.equal(s.countObjects("Record"), 5);
  // Returned objects are copies: changing them does not change the store.
  const copy = s.getObject("Owner", "o1")!;
  copy.properties.name = "Mallory";
  assert.equal(s.getObject("Owner", "o1")!.properties.name, "Ann");
});

test("objects: updates keep the primary key, re-validate and can clear optional properties", () => {
  const { s } = seeded();
  const u = s.updateObject("Record", "r2", { price: 40, sold: null });
  assert.equal(u.properties.price, 40);
  assert.equal("sold" in u.properties, false);
  assert.throws(() => s.updateObject("Record", "r2", { id: "r99" }), /cannot change/);
  assert.throws(() => s.updateObject("Record", "r2", { price: Number.NaN }), /finite number/);
  assert.throws(() => s.updateObject("Record", "r2", { id: null }), /cannot change/);
  assert.throws(() => s.updateObject("Record", "zz", { price: 1 }), /not found/);
  assert.deepEqual(s.listObjects("Record", { region: "msk" }).map((o) => o.id), ["r1", "r2"]);
  assert.deepEqual(s.listObjects("Record", { constructor: Object }).map((o) => o.id), []);
  assert.deepEqual(s.listObjects("Record", { id: undefined }).map((o) => o.id), []); // not coerced to the string "undefined"
  assert.deepEqual(s.listObjects("Record", { id: "r1" }).map((o) => o.id), ["r1"]);
});

test("deprecated object types refuse new objects", () => {
  const { r, s } = seeded();
  r.deprecateObjectType("Profile", "merged into Owner");
  assert.throws(() => s.createObject("Profile", { id: "p1" }), /deprecated: merged into Owner/);
});

test("links: endpoints must exist and match the link type, link properties are typed", () => {
  const { s } = seeded();
  assert.throws(() => s.link("owns", "o1", "nope"), /target Record 'nope' not found/);
  assert.throws(() => s.link("owns", "r1", "o1"), /source Owner 'r1' not found/);
  assert.throws(() => s.link("missing", "o1", "r1"), /Unknown link type/);
  assert.throws(() => s.link("fromSource", "r1", "s1", { weight: "high" }), /must be number/);
  assert.throws(() => s.link("fromSource", "r1", "s1", { extra: 1 }), /Unknown link property/);
  const l = s.link("fromSource", "r1", "s1", { weight: 0.5 });
  assert.deepEqual(s.listLinks({ sourceId: "r1" }).map((x) => x.id), [l.id]);
});

test("links: cardinality is enforced for each kind", () => {
  const { s } = seeded();
  // one-to-many: an owner owns many records, a record has one owner.
  s.link("owns", "o1", "r1");
  s.link("owns", "o1", "r2");
  assert.throws(() => s.link("owns", "o2", "r1"), /one-to-many: Record 'r1' already has a Owner/);
  assert.throws(() => s.link("owns", "o1", "r1"), /already linked/);
  // many-to-one: a record has one source, a source has many records.
  s.link("fromSource", "r1", "s1");
  s.link("fromSource", "r2", "s1");
  s.createObject("Source", { id: "s2" });
  assert.throws(() => s.link("fromSource", "r1", "s2"), /many-to-one: Record 'r1' already has a Source/);
  // one-to-one.
  s.createObject("Profile", { id: "p1" });
  s.createObject("Profile", { id: "p2" });
  s.link("hasProfile", "o1", "p1");
  assert.throws(() => s.link("hasProfile", "o1", "p2"), /one-to-one/);
  assert.throws(() => s.link("hasProfile", "o2", "p1"), /one-to-one/);
  // many-to-many: only the exact same pair is refused.
  s.link("cites", "r1", "r2");
  s.link("cites", "r1", "r3");
  s.link("cites", "r2", "r3");
  assert.throws(() => s.link("cites", "r1", "r2"), /already linked/);
  // Unlinking frees the slot.
  const [owns] = s.listLinks({ linkType: "owns", targetId: "r1" });
  assert.equal(s.unlink(owns.id), true);
  s.link("owns", "o2", "r1");
});

test("deleting an object removes its links", () => {
  const { s } = seeded();
  s.link("owns", "o1", "r1");
  s.link("fromSource", "r1", "s1");
  s.link("owns", "o1", "r2");
  assert.equal(s.deleteObject("Record", "r1"), 2);
  assert.deepEqual(s.listLinks().map((l) => l.targetId), ["r2"]);
  assert.throws(() => s.deleteObject("Record", "r1"), /not found/);
});

test("metrics: canonical sum/avg/min/max/count over the governed property", () => {
  const { s } = seeded();
  const one = (m: string, o = {}) => s.aggregate(m, o)[0];
  assert.deepEqual(one("recordCount"), { group: null, value: 5, count: 5 });
  assert.equal(one("pricedRecords").value, 3);
  assert.equal(one("revenue").value, 45);
  assert.equal(one("avgPrice").value, 15);
  assert.equal(one("minPrice").value, 5);
  assert.equal(one("maxPrice").value, 30);
  assert.equal(one("revenue", { where: { sold: true } }).value, 15);
  // No values: sum is 0, the rest are null.
  assert.equal(one("revenue", { where: { region: "none" } }).value, 0);
  assert.equal(one("avgPrice", { where: { region: "none" } }).value, null);
  assert.throws(() => s.aggregate("nope"), /Unknown metric/);
  assert.throws(() => s.aggregate("revenue", { where: { colour: "x" } }), /no property 'colour'/);
});

test("metrics: group-by returns one sorted row per value, missing values under null", () => {
  const { s } = seeded();
  assert.deepEqual(s.aggregate("revenue", { groupBy: "region" }), [
    { group: "msk", value: 40, count: 2 },
    { group: "spb", value: 5, count: 2 },
    { group: null, value: 0, count: 1 },
  ]);
  assert.deepEqual(s.aggregate("avgPrice", { groupBy: "sold", where: { region: "msk" } }), [
    { group: false, value: 30, count: 1 },
    { group: true, value: 10, count: 1 },
  ]);
  assert.throws(() => s.aggregate("revenue", { groupBy: "colour" }), /unknown property 'colour'/);
  // Inherited Object.prototype names are not declared properties.
  assert.throws(() => s.aggregate("revenue", { groupBy: "toString" }), /unknown property 'toString'/);
  assert.throws(() => s.aggregate("revenue", { where: { constructor: "x" } }), /no property 'constructor'/);
});

test("metrics: custom computations need a registered implementation returning a number", () => {
  const { s } = seeded();
  assert.throws(() => s.aggregate("sellThrough"), /no implementation/);
  s.registerCustomComputation("sellThrough", (rows) => (rows.length ? rows.filter((r) => r.properties.sold === true).length / rows.length : null));
  assert.equal(s.aggregate("sellThrough")[0].value, 0.4);
  s.registerCustomComputation("sellThrough", () => Number.NaN);
  assert.throws(() => s.aggregate("sellThrough"), /non-number/);
});

test("metrics: a custom expression named __proto__ registers as an own key", () => {
  const { r, s } = seeded();
  r.registerMetric({ name: "protoMetric", version: 1, objectType: "Record", computation: "custom", expression: "__proto__" });
  s.registerCustomComputation("__proto__", () => 7);
  assert.equal(s.aggregate("protoMetric")[0].value, 7);
});

test("persistence: save/load round-trips objects, links and metric results", () => {
  const dir = mkdtempSync(join(tmpdir(), "hrvst-ontology-"));
  try {
    const { r, s } = seeded();
    s.link("owns", "o1", "r1");
    s.link("fromSource", "r1", "s1", { weight: 2 });
    s.link("cites", "r1", "r2");
    const file = join(dir, "nested", "ontology.json");
    s.save(file);
    if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(readdirSync(join(dir, "nested")), ["ontology.json"]);
    const raw = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(raw.format, STORE_FORMAT);

    const back = new OntologyStore(r, { now: fixedNow, newId });
    assert.equal(back.load(file), true);
    assert.deepEqual(back.snapshot(), s.snapshot());
    assert.deepEqual(back.aggregate("revenue", { groupBy: "region" }), s.aggregate("revenue", { groupBy: "region" }));
    // Cardinality still holds after a reload.
    assert.throws(() => back.link("owns", "o2", "r1"), /one-to-many/);
    assert.equal(new OntologyStore(r).load(join(dir, "missing.json")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("persistence: a bad or tampered file is refused and the store is left unchanged", () => {
  const dir = mkdtempSync(join(tmpdir(), "hrvst-ontology-"));
  try {
    const { r, s } = seeded();
    s.link("owns", "o1", "r1");
    const file = join(dir, "o.json");
    s.save(file);
    const good = JSON.parse(readFileSync(file, "utf8"));

    const target = new OntologyStore(r, { now: fixedNow, newId });
    target.createObject("Owner", { id: "keep" });
    const tryLoad = (snap: unknown) => {
      writeFileSync(file, typeof snap === "string" ? snap : JSON.stringify(snap));
      return () => target.load(file);
    };
    assert.throws(tryLoad("{not json"), /not valid JSON/);
    assert.throws(tryLoad({ ...good, format: "other" }), /Not an ontology store/);
    assert.throws(tryLoad({ ...good, formatVersion: 99 }), /Unsupported/);
    const badPrice = structuredClone(good);
    badPrice.objects.find((o: any) => o.id === "r2").properties.price = "free";
    assert.throws(tryLoad(badPrice), /finite number/);
    const badId = structuredClone(good);
    badId.objects.find((o: any) => o.id === "r2").id = "r9";
    assert.throws(tryLoad(badId), /id does not match/);
    const badVersion = structuredClone(good);
    badVersion.objects[0].version = "x";
    assert.throws(tryLoad(badVersion), /version must be/);
    const badStamp = structuredClone(good);
    delete badStamp.objects[0].createdAt;
    assert.throws(tryLoad(badStamp), /createdAt must be/);
    const dangling = structuredClone(good);
    dangling.links[0].targetId = "ghost";
    assert.throws(tryLoad(dangling), /missing object/);
    const overCard = structuredClone(good);
    overCard.links.push({ ...overCard.links[0], id: "dup", sourceId: "o2" });
    assert.throws(tryLoad(overCard), /one-to-many/);
    assert.deepEqual(target.listObjects("Owner").map((o) => o.id), ["keep"]);
    assert.equal(existsSync(file + `.${process.pid}.tmp`), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("aggregate: groupBy a declared 'constructor' property groups missing values as null", () => {
  const r = new OntologyRegistry({ now: fixedNow });
  r.registerObjectType({ name: "Job", version: 1, primaryKey: "id", properties: { id: { type: "string" }, constructor: { type: "string" } } });
  r.registerMetric({ name: "jobs", version: 1, objectType: "Job", computation: "count" });
  const s = new OntologyStore(r, { newId });
  s.createObject("Job", { id: "a" });
  s.createObject("Job", { id: "b", constructor: "x" } as any);
  assert.deepEqual(s.aggregate("jobs", { groupBy: "constructor" }), [
    { group: "x", value: 1, count: 1 },
    { group: null, value: 1, count: 1 },
  ]);
});

test("link property validation ignores inherited Object.prototype members", () => {
  const r = registry();
  r.registerLinkType({ name: "tagged", version: 1, sourceType: "Record", targetType: "Source", cardinality: "many-to-one", properties: { constructor: { type: "string", required: true } } });
  const s = new OntologyStore(r, { now: fixedNow, newId });
  s.createObject("Record", { id: "rt" });
  s.createObject("Source", { id: "st" });
  assert.throws(() => s.link("tagged", "rt", "st", {}), /Missing required link property 'constructor'/);
});

test("aggregate: metrics on a declared 'constructor' property ignore inherited members", () => {
  const r = registry();
  r.registerObjectType({ name: "Odd", version: 1, primaryKey: "id", properties: { id: { type: "string" }, constructor: { type: "number" } } });
  r.registerMetric({ name: "oddSet", version: 1, objectType: "Odd", computation: "count", property: "constructor" });
  r.registerMetric({ name: "oddMax", version: 1, objectType: "Odd", computation: "max", property: "constructor" });
  const s = new OntologyStore(r, { now: fixedNow, newId });
  s.createObject("Odd", { id: "o1" });
  s.createObject("Odd", JSON.parse('{"id":"o2","constructor":5}'));
  assert.equal(s.aggregate("oddSet")[0].value, 1);
  assert.equal(s.aggregate("oddMax")[0].value, 5);
});

test("createObject applies the default of a declared 'constructor' property", () => {
  const r = new OntologyRegistry({ now: fixedNow });
  r.registerObjectType({ name: "Job", version: 1, primaryKey: "id", properties: { id: { type: "string" }, constructor: { type: "string", defaultValue: "dflt" } } });
  const s = new OntologyStore(r, { newId });
  const o = s.createObject("Job", { id: "a" });
  assert.equal(Object.hasOwn(o.properties, "constructor") ? o.properties.constructor : undefined, "dflt");
});

test("restore: malformed entries, duplicates and bad link properties are refused atomically", () => {
  const { r, s } = seeded();
  s.link("fromSource", "r1", "s1", { weight: 2 });
  const good = JSON.parse(JSON.stringify(s.snapshot()));
  const target = new OntologyStore(r, { now: fixedNow, newId });
  target.createObject("Owner", { id: "keep" });
  const attempt = (mutate: (snap: any) => void, pattern: RegExp) => {
    const snap = structuredClone(good);
    mutate(snap);
    assert.throws(() => target.restore(snap), pattern);
  };
  attempt((x) => { x.objects.push(null); }, /unknown type/);
  attempt((x) => { x.objects[0].type = "Nope"; }, /unknown type 'Nope'/);
  attempt((x) => { x.objects.push(structuredClone(x.objects[0])); }, /duplicate/);
  attempt((x) => { x.objects = {}; }, /must be arrays/);
  attempt((x) => { x.links.push(structuredClone(x.links[0])); }, /missing or duplicate id/);
  attempt((x) => { x.links[0].createdAt = 5; }, /createdAt must be an ISO timestamp/);
  attempt((x) => { delete x.links[0].createdAt; }, /createdAt must be an ISO timestamp/);
  attempt((x) => { x.links[0].linkType = "nope"; }, /unknown type 'nope'/);
  attempt((x) => { x.links[0].properties = { weight: "heavy" }; }, /Snapshot link/);
  attempt((x) => { x.links[0].properties = { bogus: 1 }; }, /Unknown link property/);
  attempt((x) => { x.links[0].properties = null; }, /Link properties must be an object/);
  attempt((x) => { x.objects[0].properties = null; }, /Snapshot|must be an object/);
  attempt((x) => { delete x.objects[0].properties; }, /Snapshot|must be an object/);
  attempt((x) => { x.objects[0].version = 0; }, /version must be a positive integer/);
  attempt((x) => { x.objects[0].version = 1.5; }, /version must be a positive integer/);
  attempt((x) => { x.objects[0].createdAt = "not-a-date"; }, /createdAt must be an ISO timestamp/);
  attempt((x) => { delete x.objects[0].updatedAt; }, /updatedAt must be an ISO timestamp/);
  attempt((x) => { x.objects[0].id = "someone-else"; }, /id does not match primary key/);
  attempt((x) => { x.formatVersion = 999; }, /Unsupported ontology store format version/);
  attempt((x) => { x.links.push(null); }, /unknown type/);
  assert.deepEqual(target.listObjects("Owner").map((o) => o.id), ["keep"]);
  target.restore(good);
  assert.equal(target.listObjects("Record").length, 5);
});

test("restore: a snapshot that violates link cardinality or is not an object is refused", () => {
  const { r, s } = seeded();
  s.link("owns", "o1", "r1");
  const snap: any = JSON.parse(JSON.stringify(s.snapshot()));
  snap.links.push({ ...snap.links[0], id: "dup-owner", sourceId: "o2" }); // second owner of r1: one-to-many forbids it
  const target = new OntologyStore(r, { now: fixedNow, newId });
  target.createObject("Owner", { id: "keep" });
  assert.throws(() => target.restore(snap), /one-to-many/);
  for (const bad of [null, undefined, 5, "x", []] as any[]) assert.throws(() => target.restore(bad), /Not an ontology store snapshot/);
  assert.deepEqual(target.listObjects("Owner").map((o) => o.id), ["keep"]);
});

test("restore: unknown top-level fields on links are not carried into the store", () => {
  const { r, s } = seeded();
  s.link("fromSource", "r1", "s1", { weight: 2 });
  const snap: any = JSON.parse(JSON.stringify(s.snapshot()));
  snap.links[0].extra = { evil: true };
  const target = new OntologyStore(r, { now: fixedNow, newId });
  target.restore(snap);
  assert.equal("extra" in (target.snapshot().links[0] as any), false);
  assert.equal(target.snapshot().links[0].properties?.weight, 2);
});

test("null patch, where and aggregate options are handled without TypeError", () => {
  const s = new OntologyStore(registry(), { now: fixedNow, newId });
  s.createObject("Record", { id: "r1", price: 5 });
  assert.throws(() => s.updateObject("Record", "r1", null as any), /Properties must be an object/);
  assert.throws(() => s.updateObject("Record", "r1", [] as any), /Properties must be an object/);
  assert.equal(s.listObjects("Record", null).length, 1);
  assert.equal(s.aggregate("revenue", null)[0].value, 5);
});

test("metrics: min/max work over very large result sets (no argument-spread stack overflow)", () => {
  const s = new OntologyStore(registry(), { now: fixedNow, newId });
  const n = 150_000;
  for (let i = 0; i < n; i++) s.createObject("Record", { id: `b${i}`, price: i % 1000 });
  assert.equal(s.aggregate("minPrice")[0].value, 0);
  assert.equal(s.aggregate("maxPrice")[0].value, 999);
});

test("restore: dangling link endpoints are refused and unknown top-level object fields are dropped", () => {
  const { r, s } = seeded();
  s.link("owns", "o1", "r1");
  const target = new OntologyStore(r, { now: fixedNow, newId });
  target.createObject("Owner", { id: "keep" });
  for (const mutate of [
    (x: any) => { x.links[0].targetId = "ghost"; },
    (x: any) => { x.links[0].sourceId = "ghost"; },
    (x: any) => { delete x.links[0].sourceId; },
  ]) {
    const snap: any = JSON.parse(JSON.stringify(s.snapshot()));
    mutate(snap);
    assert.throws(() => target.restore(snap), /points at a missing object/);
  }
  assert.deepEqual(target.listObjects("Owner").map((o) => o.id), ["keep"]);
  const snap: any = JSON.parse(JSON.stringify(s.snapshot()));
  snap.objects[0].extra = { evil: true };
  target.restore(snap);
  for (const o of target.snapshot().objects) assert.equal("extra" in (o as any), false);
});

test("restore: null entries and non-object properties are refused with a clear error and leave the store unchanged", () => {
  const { r, s } = seeded();
  s.link("owns", "o1", "r1");
  const target = new OntologyStore(r, { now: fixedNow, newId });
  target.createObject("Owner", { id: "keep" });
  const cases: Array<[(x: any) => void, RegExp]> = [
    [(x) => { x.objects[0] = null; }, /unknown type 'undefined'/],
    [(x) => { x.objects[0].properties = null; }, /Properties must be an object/],
    [(x) => { x.objects[0].properties = []; }, /Properties must be an object/],
    [(x) => { x.links[0] = null; }, /Snapshot link of unknown type 'undefined'/],
    [(x) => { x.links[0].linkType = "nope"; }, /unknown type 'nope'/],
  ];
  for (const [mutate, re] of cases) {
    const snap: any = JSON.parse(JSON.stringify(s.snapshot()));
    mutate(snap);
    assert.throws(() => target.restore(snap), re);
  }
  assert.deepEqual(target.listObjects("Owner").map((o) => o.id), ["keep"]);
});

test("persistence: a failed save leaves no temp file behind and the previous file intact", () => {
  const dir = mkdtempSync(join(tmpdir(), "hrvst-ontology-"));
  try {
    const { s } = seeded();
    const file = join(dir, "o.json");
    s.save(file);
    const before = readFileSync(file, "utf8");
    // Make the rename step fail: the destination is a non-empty directory.
    const blocked = join(dir, "blocked.json");
    mkdirSync(join(blocked, "child"), { recursive: true });
    assert.throws(() => s.save(blocked));
    assert.deepEqual(readdirSync(dir).sort(), ["blocked.json", "o.json"]);
    assert.equal(readFileSync(file, "utf8"), before);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("objects: datetime strings are stored in one canonical UTC form, on create and update", () => {
  const { s } = seeded();
  s.createObject("Record", { id: "rz", capturedAt: "2026-12-20T15:00:00+03:00" });
  assert.equal(s.getObject("Record", "rz")!.properties.capturedAt, "2026-12-20T12:00:00.000Z");
  s.updateObject("Record", "rz", { capturedAt: "2026-12-21T00:00:00-05:00" });
  assert.equal(s.getObject("Record", "rz")!.properties.capturedAt, "2026-12-21T05:00:00.000Z");
});

test('offset-less datetimes are read as UTC regardless of the host timezone', () => {
  const prev = process.env.TZ;
  process.env.TZ = 'America/New_York';
  try {
    assert.equal(parseDatetime('2024-01-01T10:00'), Date.parse('2024-01-01T10:00:00Z'));
    assert.equal(parseDatetime('2024-01-01T10:00:30.5'), Date.parse('2024-01-01T10:00:30.5Z'));
    assert.equal(parseDatetime('2024-01-01T10:00+02:00'), Date.parse('2024-01-01T08:00:00Z'));
    assert.equal(parseDatetime('2024-01-01'), Date.parse('2024-01-01T00:00:00Z'));
  } finally {
    if (prev === undefined) delete process.env.TZ; else process.env.TZ = prev;
  }
});

test("link datetime properties accept strict ISO only, not host-dependent free text", () => {
  const r = registry();
  r.registerLinkType({ name: "seen", version: 1, sourceType: "Owner", targetType: "Record", cardinality: "many-to-many", properties: { at: { type: "datetime" } } });
  const s = new OntologyStore(r, { now: fixedNow, newId });
  s.createObject("Owner", { id: "o1" });
  s.createObject("Record", { id: "r1" });
  assert.throws(() => s.link("seen", "o1", "r1", { at: "March 5 2026" }), /must be datetime/);
  assert.ok(s.link("seen", "o1", "r1", { at: "2026-12-20T10:00:00Z" }));
});

test("restore: datetimes in a snapshot are stored in the canonical UTC form", () => {
  const { s } = seeded();
  const snap: any = JSON.parse(JSON.stringify(s.snapshot()));
  snap.objects.find((o: any) => o.id === "r1").properties.capturedAt = "2026-12-01T03:00:00+03:00";
  const target = new OntologyStore(registry(), { now: fixedNow, newId });
  target.restore(snap);
  assert.equal(target.getObject("Record", "r1")!.properties.capturedAt, "2026-12-01T00:00:00.000Z");
});

test("restore: object and link timestamps are stored canonically (offset-less read as UTC)", () => {
  const { s } = seeded();
  const snap: any = JSON.parse(JSON.stringify(s.snapshot()));
  const o = snap.objects.find((x: any) => x.id === "r1");
  o.createdAt = "2026-12-01T03:00:00+03:00";
  o.updatedAt = "2026-12-01T10:00";
  const target = new OntologyStore(registry(), { now: fixedNow, newId });
  target.restore(snap);
  const got = target.getObject("Record", "r1")!;
  assert.equal(got.createdAt, "2026-12-01T00:00:00.000Z");
  assert.equal(got.updatedAt, "2026-12-01T10:00:00.000Z");
});

test("restore: free-text (host-dependent) timestamps are rejected, not guessed", () => {
  const { s } = seeded();
  const snap: any = JSON.parse(JSON.stringify(s.snapshot()));
  snap.objects.find((x: any) => x.id === "r1").createdAt = "March 5 2026";
  assert.throws(() => new OntologyStore(registry(), { now: fixedNow, newId }).restore(snap), /createdAt must be an ISO timestamp/);
});

test("restore: a link with a free-text or non-string createdAt is rejected and the store is unchanged", () => {
  const { s } = seeded();
  s.link("owns", "o1", "r1");
  for (const bad of ["March 5 2026", "", 12345, null] as any[]) {
    const snap: any = JSON.parse(JSON.stringify(s.snapshot()));
    assert.ok(snap.links.length > 0);
    snap.links[0].createdAt = bad;
    const target = new OntologyStore(registry(), { now: fixedNow, newId });
    assert.throws(() => target.restore(snap), /createdAt must be an ISO timestamp/);
    assert.equal(target.snapshot().objects.length, 0);
  }
});

test("persistence: a snapshot file with a UTF-8 BOM still loads", () => {
  const dir = mkdtempSync(join(tmpdir(), "hrvst-ontology-"));
  try {
    const { r, s } = seeded();
    const file = join(dir, "ontology.json");
    s.save(file);
    writeFileSync(file, "﻿" + readFileSync(file, "utf8"));
    const back = new OntologyStore(r, { now: fixedNow, newId });
    assert.equal(back.load(file), true);
    assert.deepEqual(back.snapshot(), s.snapshot());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("listLinks: an empty-string linkType matches nothing instead of being ignored", () => {
  const { s } = seeded();
  s.link("owns", "o1", "r1");
  assert.equal(s.listLinks({ linkType: "" }).length, 0);
  assert.equal(s.listLinks({ linkType: "owns" }).length, 1);
  assert.equal(s.listLinks({}).length, 1);
});

test("countObjects: an empty-string type matches nothing instead of counting everything", () => {
  const { s } = seeded();
  assert.equal(s.countObjects(""), 0);
  assert.ok(s.countObjects() > 0);
});

test("aggregate: numeric groups sort by value, not as text", () => {
  const { s } = seeded();
  s.createObject("Record", { id: "r99", region: "x", price: 100, sold: true });
  const groups = s.aggregate("recordCount", { groupBy: "price" }).map((r) => r.group);
  assert.deepEqual(groups, [5, 10, 30, 100, null]);
});

test("aggregate: sum overflowing the number range throws instead of returning Infinity", () => {
  const { s } = seeded();
  s.createObject("Record", { id: "big1", region: "x", price: 1.7e308, sold: true });
  s.createObject("Record", { id: "big2", region: "x", price: 1.7e308, sold: true });
  assert.throws(() => s.aggregate("revenue", { where: { region: "x" } }), /overflowed/);
});

test("aggregate: avg is exact for equal values and still survives a sum that overflows", () => {
  const { s } = seeded();
  for (let i = 0; i < 7; i++) s.createObject("Record", { id: `eq${i}`, region: "eq", price: 1, sold: true });
  assert.equal(s.aggregate("avgPrice", { where: { region: "eq" } })[0].value, 1);
  s.createObject("Record", { id: "bigA", region: "huge", price: 1.7e308, sold: true });
  s.createObject("Record", { id: "bigB", region: "huge", price: 1.7e308, sold: true });
  assert.equal(s.aggregate("avgPrice", { where: { region: "huge" } })[0].value, 1.7e308);
});

test("aggregate: sum whose intermediate total overflows but whose final total is finite is returned", () => {
  const { s } = seeded();
  s.createObject("Record", { id: "c1", region: "cancel", price: 1.7e308, sold: true });
  s.createObject("Record", { id: "c2", region: "cancel", price: 1.7e308, sold: true });
  s.createObject("Record", { id: "c3", region: "cancel", price: -1.7e308, sold: true });
  assert.equal(s.aggregate("revenue", { where: { region: "cancel" } })[0].value, 1.7e308);
});

test("aggregate: numeric groups of extreme magnitude and negative values still sort by value", () => {
  const { s } = seeded();
  s.createObject("Record", { id: "x1", region: "x", price: -1.7e308, sold: true });
  s.createObject("Record", { id: "x2", region: "x", price: 1.7e308, sold: true });
  s.createObject("Record", { id: "x3", region: "x", price: -3, sold: true });
  const groups = s.aggregate("recordCount", { groupBy: "price" }).map((r) => r.group);
  assert.deepEqual(groups, [-1.7e308, -3, 5, 10, 30, 1.7e308, null]);
});

test("aggregate: json groups that differ only in key order are one group", () => {
  const r = new OntologyRegistry({ now: fixedNow });
  r.registerObjectType({ name: "Tagged", version: 1, primaryKey: "id", properties: { id: { type: "string" }, meta: { type: "json" } } });
  r.registerMetric({ name: "taggedCount", version: 1, objectType: "Tagged", computation: "count" });
  const s = new OntologyStore(r, { now: fixedNow, newId });
  s.createObject("Tagged", { id: "t1", meta: { a: 1, b: { c: 2, d: 3 } } });
  s.createObject("Tagged", { id: "t2", meta: { b: { d: 3, c: 2 }, a: 1 } });
  const rows = s.aggregate("taggedCount", { groupBy: "meta" });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].count, 2);
});

test("aggregate: min/max span extreme values and an empty match yields null (sum yields 0)", () => {
  const { s } = seeded();
  s.createObject("Record", { id: "e1", region: "ext", price: -1.7e308, sold: true });
  s.createObject("Record", { id: "e2", region: "ext", price: 1.7e308, sold: true });
  assert.equal(s.aggregate("minPrice", { where: { region: "ext" } })[0].value, -1.7e308);
  assert.equal(s.aggregate("maxPrice", { where: { region: "ext" } })[0].value, 1.7e308);
  const none = { where: { region: "nowhere" } };
  assert.equal(s.aggregate("minPrice", none)[0].value, null);
  assert.equal(s.aggregate("maxPrice", none)[0].value, null);
  assert.equal(s.aggregate("avgPrice", none)[0].value, null);
  assert.equal(s.aggregate("revenue", none)[0].value, 0);
});

test("where matches json values structurally, regardless of key order", () => {
  const r = new OntologyRegistry({ now: fixedNow });
  r.registerObjectType({ name: "Tagged", version: 1, primaryKey: "id", properties: { id: { type: "string" }, meta: { type: "json" } } });
  r.registerMetric({ name: "taggedCount", version: 1, objectType: "Tagged", computation: "count" });
  const s = new OntologyStore(r, { now: fixedNow, newId });
  s.createObject("Tagged", { id: "t1", meta: { a: 1, b: 2 } });
  s.createObject("Tagged", { id: "t2", meta: { a: 2 } });
  assert.equal(s.aggregate("taggedCount", { where: { meta: { b: 2, a: 1 } } })[0].count, 1);
  assert.equal(s.listObjects("Tagged", { meta: { a: 2 } }).length, 1);
  assert.equal(s.listObjects("Tagged", { meta: { a: 3 } }).length, 0);
});

test("where json matching handles nested values, array order, and null/type mismatches", () => {
  const r = new OntologyRegistry({ now: fixedNow });
  r.registerObjectType({ name: "Tagged", version: 1, primaryKey: "id", properties: { id: { type: "string" }, meta: { type: "json" } } });
  const s = new OntologyStore(r, { now: fixedNow, newId });
  s.createObject("Tagged", { id: "t1", meta: { n: { x: 1, y: [1, 2] }, z: 0 } });
  s.createObject("Tagged", { id: "t2", meta: [1, 2] });
  s.createObject("Tagged", { id: "t3", meta: null });
  assert.equal(s.listObjects("Tagged", { meta: { z: 0, n: { y: [1, 2], x: 1 } } }).length, 1);
  assert.equal(s.listObjects("Tagged", { meta: { z: 0, n: { y: [2, 1], x: 1 } } }).length, 0);
  assert.deepEqual(s.listObjects("Tagged", { meta: [1, 2] }).map((o) => o.id), ["t2"]);
  assert.equal(s.listObjects("Tagged", { meta: { 0: 1, 1: 2 } }).length, 0);
  assert.deepEqual(s.listObjects("Tagged", { meta: null }).map((o) => o.id), ["t3"]);
});

test("json property values are copied on write: mutating the caller's object later does not change the store", () => {
  const r = new OntologyRegistry({ now: fixedNow });
  r.registerObjectType({ name: "Doc", version: 1, primaryKey: "id", properties: { id: { type: "string" }, meta: { type: "json" } } });
  const s = new OntologyStore(r, { now: fixedNow });
  const meta = { tags: ["a"] };
  s.createObject("Doc", { id: "d1", meta });
  meta.tags.push("b");
  assert.deepEqual(s.getObject("Doc", "d1")!.properties.meta, { tags: ["a"] });
  const patchMeta = { n: 1 };
  s.updateObject("Doc", "d1", { meta: patchMeta });
  patchMeta.n = 2;
  assert.deepEqual(s.getObject("Doc", "d1")!.properties.meta, { n: 1 });
});

test("revision increases on every successful change and is untouched by failed or no-op calls", () => {
  const { s } = seeded();
  s.link("owns", "o1", "r1");
  let rev = s.revision;
  const bump = (fn: () => unknown) => { fn(); assert.ok(s.revision > rev); rev = s.revision; };
  const stay = (fn: () => unknown) => { try { fn(); } catch { /* expected */ } assert.equal(s.revision, rev); };
  bump(() => s.createObject("Record", { id: "r9" }));
  bump(() => s.updateObject("Record", "r9", { price: 1 }));
  const l = s.link("owns", "o1", "r9");
  bump(() => s.link("cites", "r1", "r9"));
  bump(() => s.unlink(l.id));
  bump(() => s.deleteObject("Record", "r9"));
  bump(() => s.restore(s.snapshot()));
  stay(() => s.createObject("Record", { id: "r1" })); // duplicate
  stay(() => s.createObject("Record", { id: "rx", price: "nope" }));
  stay(() => s.updateObject("Record", "r1", { price: "nope" }));
  stay(() => s.updateObject("Record", "missing", {}));
  stay(() => s.link("owns", "o2", "r1")); // r1 already owned
  stay(() => s.deleteObject("Record", "missing"));
  stay(() => s.unlink("no-such-link"));
  stay(() => s.restore({ format: "bogus" } as any));
  stay(() => s.aggregate("revenue"));
  stay(() => s.listObjects("Record"));
});

test("a json property holding a nested function is rejected by validation, not by a raw clone error", () => {
  const r = new OntologyRegistry({ now: fixedNow });
  r.registerObjectType({ name: "Doc", version: 1, primaryKey: "id", properties: { id: { type: "string" }, meta: { type: "json" } } });
  const s = new OntologyStore(r, { now: fixedNow });
  assert.throws(() => s.createObject("Doc", { id: "d1", meta: { f() {} } }), /Invalid Doc: .*meta.*JSON-serialisable/);
  assert.equal(s.countObjects("Doc"), 0);
  s.createObject("Doc", { id: "d2", meta: { a: [1, { b: null }] } });
  assert.throws(() => s.updateObject("Doc", "d2", { meta: { f() {} } }), /Invalid Doc: .*meta.*JSON-serialisable/);
  assert.deepEqual(s.getObject("Doc", "d2")!.properties.meta, { a: [1, { b: null }] });
});
