import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OntologyRegistry } from "../src/ontology/registry.ts";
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
});

test("deprecated object types refuse new objects", () => {
  const { r, s } = seeded();
  r.deprecateObjectType("Profile", "merged into Owner");
  assert.throws(() => s.createObject("Profile", { id: "p1" }), /deprecated: merged into Owner/);
});

test("link datetime properties follow the same ISO 8601 rule as object properties", () => {
  const r = registry();
  r.registerLinkType({ name: "seenAt", version: 1, sourceType: "Owner", targetType: "Source", cardinality: "many-to-many", properties: { at: { type: "datetime" } } });
  const s = new OntologyStore(r, { now: fixedNow, newId });
  s.createObject("Owner", { id: "o1" });
  s.createObject("Source", { id: "s1" });
  assert.throws(() => s.link("seenAt", "o1", "s1", { at: "1" }), /must be a Date or ISO 8601 string/);
  assert.throws(() => s.link("seenAt", "o1", "s1", { at: "yesterday" }), /must be a Date or ISO 8601 string/);
  assert.ok(s.link("seenAt", "o1", "s1", { at: "2026-12-01T10:00:00Z" }).id);
});

test("links: endpoints must exist and match the link type, link properties are typed", () => {
  const { s } = seeded();
  assert.throws(() => s.link("owns", "o1", "nope"), /target Record 'nope' not found/);
  assert.throws(() => s.link("owns", "r1", "o1"), /source Owner 'r1' not found/);
  assert.throws(() => s.link("missing", "o1", "r1"), /Unknown link type/);
  assert.throws(() => s.link("fromSource", "r1", "s1", { weight: "high" }), /must be a finite number/);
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
  // Inherited Object.prototype names are not properties.
  assert.throws(() => s.aggregate("revenue", { groupBy: "constructor" }), /unknown property 'constructor'/);
  assert.throws(() => s.aggregate("revenue", { where: { toString: 1 } }), /no property 'toString'/);
});

test("metrics: custom computations need a registered implementation returning a number", () => {
  const { s } = seeded();
  assert.throws(() => s.aggregate("sellThrough"), /no implementation/);
  s.registerCustomComputation("sellThrough", (rows) => (rows.length ? rows.filter((r) => r.properties.sold === true).length / rows.length : null));
  assert.equal(s.aggregate("sellThrough")[0].value, 0.4);
  s.registerCustomComputation("sellThrough", () => Number.NaN);
  assert.throws(() => s.aggregate("sellThrough"), /non-number/);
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

test("store filters: null where/filter/options are treated as omitted", () => {
  const store = new OntologyStore(new OntologyRegistry());
  assert.deepEqual(store.listLinks(null as any), []);
  assert.deepEqual(store.listObjects("Nope", null as any), []);
});

test("constructors and version history: null options are treated as omitted", () => {
  const registry = new OntologyRegistry(null as any);
  assert.deepEqual(registry.versionHistory(null as any), []);
  assert.ok(new OntologyStore(registry, null as any));
});

test("link: null properties are treated as omitted", () => {
  const { s } = seeded();
  const l = s.link("owns", "o1", "r1", null as any);
  assert.equal(l.properties, undefined);
});

test("revision: bumps on every successful change and never on a refused or no-op one", () => {
  const { s } = seeded();
  let rev = s.revision;
  const expectBump = (label: string, fn: () => unknown) => {
    fn();
    assert.equal(s.revision, rev + 1, label);
    rev = s.revision;
  };
  const expectSame = (label: string, fn: () => unknown, pattern?: RegExp) => {
    if (pattern) assert.throws(fn, pattern, label);
    else fn();
    assert.equal(s.revision, rev, label);
  };

  expectBump("create", () => s.createObject("Record", { id: "r9" }));
  expectBump("update", () => s.updateObject("Record", "r9", { price: 1 }));
  let linkId = "";
  expectBump("link", () => (linkId = s.link("owns", "o1", "r9").id));
  expectBump("unlink", () => assert.equal(s.unlink(linkId), true));
  expectBump("delete", () => s.deleteObject("Record", "r9"));
  expectBump("restore", () => s.restore(s.snapshot()));

  expectSame("duplicate create", () => s.createObject("Record", { id: "r1" }), /already exists/);
  expectSame("invalid update", () => s.updateObject("Record", "r1", { price: "x" as any }), /finite number/);
  expectSame("missing delete", () => s.deleteObject("Record", "nope"), /not found/);
  expectSame("bad link", () => s.link("owns", "o1", "nope"), /not found/);
  expectSame("unlink unknown id", () => assert.equal(s.unlink("nope"), false));
  expectSame("bad restore", () => s.restore({ format: "wrong" } as any), /Not an ontology store snapshot/);
});

test("deprecated object types take no new links, existing links stay", () => {
  const r = registry();
  const s = new OntologyStore(r, { now: fixedNow, newId });
  s.createObject("Owner", { id: "o1" });
  s.createObject("Record", { id: "r1" });
  s.createObject("Record", { id: "r2" });
  s.link("owns", "o1", "r1");
  r.deprecateObjectType("Record", "old");
  assert.throws(() => s.link("owns", "o1", "r2"), /deprecated, no new links/);
  assert.equal(s.listLinks({ linkType: "owns" }).length, 1);
});

test("updating an object sheds properties a newer type version dropped", () => {
  const r = new OntologyRegistry();
  const s = new OntologyStore(r, { now: fixedNow, newId });
  r.registerObjectType({ name: "Gadget", version: 1, primaryKey: "id", properties: { id: { type: "string" }, old: { type: "string" }, n: { type: "number" } } });
  s.createObject("Gadget", { id: "g1", old: "x", n: 1 });
  r.registerObjectType({ name: "Gadget", version: 2, primaryKey: "id", properties: { id: { type: "string" }, n: { type: "number" } } });
  const u = s.updateObject("Gadget", "g1", { n: 2 });
  assert.deepEqual(u.properties, { id: "g1", n: 2 });
  assert.equal(u.version, 2);
});

test("restoring a snapshot sheds properties dropped by a newer type version, but still rejects unknown ones otherwise", () => {
  const r = new OntologyRegistry();
  const s = new OntologyStore(r, { now: fixedNow, newId });
  r.registerObjectType({ name: "Gadget", version: 1, primaryKey: "id", properties: { id: { type: "string" }, old: { type: "string" }, n: { type: "number" } } });
  s.createObject("Gadget", { id: "g1", old: "x", n: 1 });
  const snap = s.snapshot();
  r.registerObjectType({ name: "Gadget", version: 2, primaryKey: "id", properties: { id: { type: "string" }, n: { type: "number" } } });
  s.restore(snap);
  assert.deepEqual(s.getObject("Gadget", "g1")!.properties, { id: "g1", n: 1 });
  const bad = s.snapshot();
  bad.objects[0].properties.bogus = 1;
  bad.objects[0].version = 2;
  assert.throws(() => s.restore(bad), /Unknown property 'bogus'/);
});

test("restoring a snapshot sheds link properties dropped by a newer link type version", () => {
  const r = new OntologyRegistry();
  const s = new OntologyStore(r, { now: fixedNow, newId });
  r.registerObjectType({ name: "A", version: 1, primaryKey: "id", properties: { id: { type: "string" } } });
  r.registerLinkType({ name: "rel", version: 1, sourceType: "A", targetType: "A", cardinality: "many-to-many", properties: { old: { type: "string" }, w: { type: "number" } } });
  s.createObject("A", { id: "a1" });
  s.createObject("A", { id: "a2" });
  s.link("rel", "a1", "a2", { old: "x", w: 2 });
  const snap = s.snapshot();
  r.registerLinkType({ name: "rel", version: 2, sourceType: "A", targetType: "A", cardinality: "many-to-many", properties: { w: { type: "number" } } });
  s.restore(snap);
  assert.deepEqual(s.listLinks()[0].properties, { w: 2 });
});

test("updateObject refuses a non-object patch with a clear error", () => {
  const s = new OntologyStore(registry(), { now: fixedNow, newId });
  s.createObject("Owner", { id: "o1", name: "A" });
  for (const bad of [null, undefined, "x", 5, []]) {
    assert.throws(() => s.updateObject("Owner", "o1", bad as any), /Properties must be an object/);
  }
  assert.equal(s.getObject("Owner", "o1")!.properties.name, "A");
});

test("aggregate refuses a non-object where filter with a clear error", () => {
  const s = new OntologyStore(registry(), { now: fixedNow, newId });
  for (const bad of ["x", 5, []]) {
    assert.throws(() => s.aggregate("recordCount", { where: bad as any }), /where must be an object/);
  }
});

test("listObjects refuses a non-object where filter instead of returning everything", () => {
  const s = new OntologyStore(registry(), { now: fixedNow, newId });
  for (const bad of ["x", 5, []]) {
    assert.throws(() => s.listObjects("Owner", bad as any), /where must be an object/);
  }
});

test("store copies nested json values so later caller mutation cannot rewrite stored state", () => {
  const r = new OntologyRegistry({ now: fixedNow });
  r.registerObjectType({ name: "Doc", version: 1, primaryKey: "id", properties: { id: { type: "string" }, meta: { type: "json" } } });
  const s = new OntologyStore(r, { now: fixedNow });
  const meta = { tags: ["a"] };
  s.createObject("Doc", { id: "d1", meta });
  meta.tags.push("b");
  assert.deepEqual(s.getObject("Doc", "d1")!.properties.meta, { tags: ["a"] });
  const patch = { tags: ["x"] };
  s.updateObject("Doc", "d1", { meta: patch });
  patch.tags.push("y");
  assert.deepEqual(s.getObject("Doc", "d1")!.properties.meta, { tags: ["x"] });
});

test("store copies nested json link properties on write and on read", () => {
  const r = new OntologyRegistry({ now: fixedNow });
  r.registerObjectType({ name: "A", version: 1, primaryKey: "id", properties: { id: { type: "string" } } });
  r.registerLinkType({ name: "rel", version: 1, sourceType: "A", targetType: "A", cardinality: "many-to-many", properties: { ctx: { type: "json" } } });
  const s = new OntologyStore(r, { now: fixedNow });
  s.createObject("A", { id: "a1" });
  s.createObject("A", { id: "a2" });
  const ctx = { via: ["x"] };
  const l = s.link("rel", "a1", "a2", { ctx });
  ctx.via.push("y");
  (l.properties!.ctx as any).via.push("z");
  assert.deepEqual(s.listLinks()[0].properties, { ctx: { via: ["x"] } });
  (s.listLinks()[0].properties!.ctx as any).via.push("w");
  assert.deepEqual(s.snapshot().links[0].properties, { ctx: { via: ["x"] } });
});

test("metrics: group-by orders numeric groups numerically, not as text", () => {
  const s = new OntologyStore(registry(), { now: fixedNow, newId });
  for (const [id, price] of [["a", 10], ["b", 2], ["c", -5], ["d", 2]] as const) s.createObject("Record", { id, price });
  s.createObject("Record", { id: "e" });
  assert.deepEqual(s.aggregate("recordCount", { groupBy: "price" }).map((r) => [r.group, r.count]), [[-5, 1], [2, 2], [10, 1], [null, 1]]);
});

test("shedding dropped properties does not treat inherited prototype names as schema properties", () => {
  const r = new OntologyRegistry();
  const s = new OntologyStore(r, { now: fixedNow, newId });
  r.registerObjectType({ name: "Gadget", version: 1, primaryKey: "id", properties: { id: { type: "string" }, n: { type: "number" } } });
  s.createObject("Gadget", { id: "g1", n: 1 });
  const snap = s.snapshot();
  r.registerObjectType({ name: "Gadget", version: 2, primaryKey: "id", properties: { id: { type: "string" }, n: { type: "number" } } });
  Object.defineProperty(snap.objects[0].properties, "constructor", { value: "old", enumerable: true, configurable: true, writable: true });
  s.restore(snap);
  assert.deepEqual(s.getObject("Gadget", "g1")!.properties, { id: "g1", n: 1 });
});

test("listObjects does not match inherited prototype members as property values", () => {
  const s = new OntologyStore(registry(), { now: fixedNow, newId });
  s.createObject("Record", { id: "r-proto", region: "EU", price: 1 });
  assert.deepEqual(s.listObjects("Record", { constructor: Object }), []);
  assert.deepEqual(s.listObjects("Record", { toString: Object.prototype.toString }), []);
  assert.equal(s.listObjects("Record", { region: "EU" }).length, 1);
});

test("metrics: custom expressions named like prototype members have no implementation", () => {
  const r = registry();
  for (const expression of ["constructor", "toString", "__proto__"]) {
    r.registerMetric({ name: `m_${expression}`, version: 1, objectType: "Record", computation: "custom", expression });
  }
  const s = new OntologyStore(r, { now: fixedNow, newId });
  s.createObject("Record", { id: "r1", region: "EU", price: 1 });
  for (const expression of ["constructor", "toString", "__proto__"]) {
    assert.throws(() => s.aggregate(`m_${expression}`), /no implementation/);
  }
  s.registerCustomComputation("__proto__", () => 7);
  assert.equal(s.aggregate("m___proto__")[0].value, 7);
  assert.equal(({} as any).call, undefined);
});

test("metrics: groupBy a property named like a prototype member groups missing values under null", () => {
  const r = new OntologyRegistry();
  r.registerObjectType({ name: "Item", version: 1, primaryKey: "id", properties: { id: { type: "string" }, constructor: { type: "string" } } });
  r.registerMetric({ name: "n", version: 1, objectType: "Item", computation: "count" });
  const s = new OntologyStore(r, { now: fixedNow, newId });
  s.createObject("Item", { id: "a" });
  s.createObject("Item", { id: "b", constructor: "x" });
  assert.deepEqual(s.aggregate("n", { groupBy: "constructor" }), [
    { group: "x", value: 1, count: 1 },
    { group: null, value: 1, count: 1 },
  ]);
});

test("links: a required link property named like a prototype member is reported missing", () => {
  const r = new OntologyRegistry();
  r.registerObjectType({ name: "A", version: 1, primaryKey: "id", properties: { id: { type: "string" } } });
  r.registerLinkType({ name: "rel", version: 1, sourceType: "A", targetType: "A", cardinality: "many-to-many", properties: { toString: { type: "string", required: true } } });
  const s = new OntologyStore(r, { now: fixedNow, newId });
  s.createObject("A", { id: "a" });
  s.createObject("A", { id: "b" });
  assert.throws(() => s.link("rel", "a", "b", {}), /Missing required link property 'toString'/);
});

test("objects reject inherited and prototype property names from JSON input", () => {
  const s = new OntologyStore(registry(), { now: fixedNow, newId });
  for (const raw of ['{"id":"p1","__proto__":{"x":1}}', '{"id":"p2","constructor":1}']) {
    assert.throws(() => s.createObject("Record", JSON.parse(raw)), /Unknown property/);
  }
  assert.equal(s.listObjects("Record", JSON.parse('{"__proto__":1}')).length, 0);
  assert.equal(s.listObjects("Record", { constructor: 1 }).length, 0);
});

test("metrics: min and max stay correct over more objects than a spread call could take", () => {
  const { s } = seeded();
  const n = 150_000;
  for (let i = 0; i < n; i++) s.createObject("Record", { id: `bulk${i}`, price: 100 + (i % 1000) });
  const one = (m: string) => s.aggregate(m, {})[0].value;
  assert.equal(one("minPrice"), 5);
  assert.equal(one("maxPrice"), 1099);
});
