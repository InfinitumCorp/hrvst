import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OntologyRegistry } from "../src/ontology/registry.ts";
import { OntologyStore } from "../src/ontology/store.ts";
import { OntologyQuery, MAX_DEPTH, MAX_LIMIT, MAX_PATHS } from "../src/ontology/query.ts";

const fixedNow = () => new Date("2026-12-20T12:00:00.000Z");

function build() {
  let seq = 0;
  const r = new OntologyRegistry({ now: fixedNow });
  r.registerObjectType({ name: "Owner", version: 1, primaryKey: "id", properties: { id: { type: "string" }, name: { type: "string" } } });
  r.registerObjectType({ name: "Source", version: 1, primaryKey: "id", properties: { id: { type: "string" }, kind: { type: "string" } } });
  r.registerObjectType({ name: "Collection", version: 1, primaryKey: "id", properties: { id: { type: "string" } } });
  r.registerObjectType({
    name: "Record",
    version: 1,
    primaryKey: "id",
    properties: { id: { type: "string" }, title: { type: "string" }, region: { type: "string" }, price: { type: "number" }, capturedAt: { type: "datetime" }, meta: { type: "json" } },
  });
  r.registerLinkType({ name: "owns", version: 1, sourceType: "Owner", targetType: "Record", cardinality: "one-to-many" });
  r.registerLinkType({ name: "fromSource", version: 1, sourceType: "Record", targetType: "Source", cardinality: "many-to-one" });
  r.registerLinkType({ name: "inCollection", version: 1, sourceType: "Record", targetType: "Collection", cardinality: "many-to-many" });
  r.registerLinkType({ name: "cites", version: 1, sourceType: "Record", targetType: "Record", cardinality: "many-to-many" });
  const s = new OntologyStore(r, { now: fixedNow, newId: () => `l${String(++seq).padStart(3, "0")}` });
  s.createObject("Owner", { id: "o1", name: "Ann" });
  s.createObject("Source", { id: "s1", kind: "web" });
  s.createObject("Source", { id: "s2", kind: "camera" });
  s.createObject("Collection", { id: "c1" });
  s.createObject("Record", { id: "r1", title: "Apple crate", region: "msk", price: 10, capturedAt: "2026-12-01T00:00:00Z" });
  s.createObject("Record", { id: "r2", title: "Pear box", region: "msk", price: 30, capturedAt: "2026-12-05T03:00:00+03:00" });
  s.createObject("Record", { id: "r3", title: "apple juice", region: "spb", price: 5 });
  s.createObject("Record", { id: "r4", region: "spb", meta: { a: 1 } });
  s.link("owns", "o1", "r1");
  s.link("owns", "o1", "r2");
  s.link("fromSource", "r1", "s1");
  s.link("fromSource", "r2", "s1");
  s.link("fromSource", "r3", "s2");
  s.link("inCollection", "r1", "c1");
  s.link("inCollection", "r3", "c1");
  s.link("cites", "r3", "r4");
  return { r, s, q: new OntologyQuery(r, s) };
}

const ids = (items: { id: string }[]) => items.map((o) => o.id);

test("search: typed operators combine with AND", () => {
  const { q } = build();
  assert.deepEqual(ids(q.search("Record", { filters: [{ property: "region", op: "eq", value: "msk" }] }).items), ["r1", "r2"]);
  assert.deepEqual(ids(q.search("Record", { filters: [{ property: "price", op: "gte", value: 10 }] }).items), ["r1", "r2"]);
  assert.deepEqual(ids(q.search("Record", { filters: [{ property: "price", op: "lt", value: 10 }] }).items), ["r3"]);
  assert.deepEqual(ids(q.search("Record", { filters: [{ property: "region", op: "ne", value: "msk" }] }).items), ["r3", "r4"]);
  assert.deepEqual(ids(q.search("Record", { filters: [{ property: "region", op: "in", value: ["spb", "x"] }] }).items), ["r3", "r4"]);
  assert.deepEqual(ids(q.search("Record", { filters: [{ property: "title", op: "contains", value: "APPLE" }] }).items), ["r1", "r3"]);
  assert.deepEqual(ids(q.search("Record", { filters: [{ property: "title", op: "prefix", value: "apple" }] }).items), ["r3"]);
  assert.deepEqual(ids(q.search("Record", { filters: [{ property: "price", op: "exists" }] }).items), ["r1", "r2", "r3"]);
  assert.deepEqual(ids(q.search("Record", { filters: [{ property: "price", op: "exists", value: false }] }).items), ["r4"]);
  assert.deepEqual(ids(q.search("Record", { filters: [{ property: "region", op: "eq", value: "spb" }, { property: "price", op: "exists" }] }).items), ["r3"]);
  assert.deepEqual(ids(q.search("Record", { filters: [{ property: "id", op: "eq", value: "r2" }] }).items), ["r2"]);
});

test("search: datetimes compare as instants, not text", () => {
  const { q } = build();
  // r2 is 2026-12-05T00:00Z written with a +03:00 offset.
  assert.deepEqual(ids(q.search("Record", { filters: [{ property: "capturedAt", op: "gte", value: "2026-12-05T00:00:00Z" }] }).items), ["r2"]);
  assert.deepEqual(ids(q.search("Record", { filters: [{ property: "capturedAt", op: "eq", value: "2026-12-05T00:00:00.000Z" }] }).items), ["r2"]);
});

test("search: sorting datetimes orders by instant, not text", () => {
  const { s, q } = build();
  // 01:00Z is later than r2 (00:00Z) but sorts earlier as text ("T01" < "T03").
  s.createObject("Record", { id: "r5", capturedAt: "2026-12-05T01:00:00Z" });
  assert.deepEqual(ids(q.search("Record", { sort: { property: "capturedAt" } }).items), ["r1", "r2", "r5", "r3", "r4"]);
  assert.deepEqual(ids(q.search("Record", { sort: { property: "capturedAt", direction: "desc" } }).items), ["r5", "r2", "r1", "r3", "r4"]);
});

test("search: 'in' on datetimes matches instants across offsets", () => {
  const { q } = build();
  const hit = q.search("Record", { filters: [{ property: "capturedAt", op: "in", value: ["2026-12-05T00:00:00Z", "2030-01-01T00:00:00Z"] }] });
  assert.deepEqual(ids(hit.items), ["r2"]);
});

test("search: unparseable datetime filter values are rejected, not silently matched", () => {
  const { q } = build();
  for (const op of ["eq", "ne", "gt", "lte"] as const) {
    assert.throws(() => q.search("Record", { filters: [{ property: "capturedAt", op, value: "not a date" }] }), /valid datetime/);
  }
  assert.throws(() => q.search("Record", { filters: [{ property: "capturedAt", op: "in", value: ["2026-12-05T00:00:00Z", "yesterday"] }] }), /valid datetime/);
});

test("search: sort, paging, select and total", () => {
  const { q } = build();
  const res = q.search("Record", { sort: { property: "price", direction: "desc" }, limit: 2 });
  assert.equal(res.total, 4);
  assert.deepEqual(ids(res.items), ["r2", "r1"]);
  // Missing values stay last in either direction.
  assert.deepEqual(ids(q.search("Record", { sort: { property: "price" } }).items), ["r3", "r1", "r2", "r4"]);
  assert.deepEqual(ids(q.search("Record", { sort: { property: "price" }, offset: 3 }).items), ["r4"]);
  const sel = q.search("Record", { select: ["region"], limit: 1 }).items[0];
  assert.deepEqual(sel.properties, { id: "r1", region: "msk" });
  assert.equal(q.search("Record", { limit: MAX_LIMIT * 10 }).items.length, 4);
});

test("search: bad queries are refused with a clear error", () => {
  const { q } = build();
  assert.throws(() => q.search("Nope"), /Unknown object type/);
  assert.throws(() => q.search("Record", { filters: [{ property: "secret", op: "eq", value: 1 }] }), /no property 'secret'/);
  assert.throws(() => q.search("Record", { filters: [{ property: "price", op: "like" as any, value: 1 }] }), /Unknown filter operator/);
  assert.throws(() => q.search("Record", { filters: [{ property: "price", op: "gt", value: "10" }] }), /does not suit a number/);
  assert.throws(() => q.search("Record", { filters: [{ property: "price", op: "contains", value: "1" }] }), /string property/);
  assert.throws(() => q.search("Record", { filters: [{ property: "region", op: "in", value: "msk" }] }), /must be an array/);
  assert.throws(() => q.search("Record", { sort: { property: "nope" } }), /unknown property/);
  assert.throws(() => q.search("Record", { sort: { property: "price", direction: "up" as any } }), /sort direction/);
  assert.throws(() => q.search("Record", { sort: { property: "price", direction: "" as any } }), /sort direction/);
  assert.throws(() => q.search("Record", { select: ["nope"] }), /unknown property/);
  assert.throws(() => q.search("Record", { limit: -1 }), /limit/);
  assert.throws(() => q.search("Record", { select: "title" as any }), /select must be an array/);
  assert.throws(() => q.neighbours("Record", "r1", { linkTypes: "cites" as any }), /linkTypes must be an array/);
  assert.throws(() => q.search("Record", { offset: 1.5 }), /offset/);
  assert.throws(() => q.search("Record", { filters: "price" as any }), /filters must be an array/);
  assert.throws(() => q.search("Record", { filters: [null as any] }), /Filter must be an object/);
  assert.throws(() => q.search("Record", { filters: [{ property: "price", op: "exists", value: "yes" as any }] }), /exists: value must be boolean/);
  assert.throws(() => q.search("Record", { filters: [{ property: "capturedAt", op: "gt", value: "not-a-date" }] }), /not a valid datetime/);
  assert.throws(() => q.search("Record", { filters: [{ property: "capturedAt", op: "eq", value: 5 as any }] }), /not a valid datetime/);
  assert.throws(() => q.search("Record", { filters: [{ property: "capturedAt", op: "in", value: [{}] as any }] }), /not a valid datetime/);
});

test("indexes follow store changes (create, update, delete)", () => {
  const { s, q } = build();
  const msk = () => ids(q.search("Record", { filters: [{ property: "region", op: "eq", value: "msk" }] }).items);
  assert.deepEqual(msk(), ["r1", "r2"]);
  s.createObject("Record", { id: "r5", region: "msk" });
  assert.deepEqual(msk(), ["r1", "r2", "r5"]);
  s.updateObject("Record", "r1", { region: "spb" });
  assert.deepEqual(msk(), ["r2", "r5"]);
  s.deleteObject("Record", "r2");
  assert.deepEqual(msk(), ["r5"]);
  // Deleting r2 also removed its links, so o1 now owns only r1.
  assert.deepEqual(q.neighbours("Owner", "o1").map((n) => n.id), ["r1"]);
});

test("neighbours: a self-link is reported once, and per requested direction", () => {
  const { s, q } = build();
  s.link("cites", "r4", "r4");
  assert.deepEqual(q.neighbours("Record", "r4", { linkTypes: ["cites"] }).map((n) => `${n.direction}:${n.id}`), ["in:r3", "out:r4"]);
  assert.deepEqual(q.neighbours("Record", "r4", { direction: "in" }).map((n) => n.id), ["r3", "r4"]);
  assert.deepEqual(q.neighbours("Record", "r4", { direction: "out" }).map((n) => n.id), ["r4"]);
});

test("neighbours: direction and link type filters", () => {
  const { q } = build();
  assert.deepEqual(q.neighbours("Record", "r1").map((n) => `${n.direction}:${n.linkType}:${n.type}:${n.id}`), ["in:owns:Owner:o1", "out:fromSource:Source:s1", "out:inCollection:Collection:c1"]);
  assert.deepEqual(q.neighbours("Record", "r1", { direction: "out" }).map((n) => n.id), ["s1", "c1"]);
  assert.deepEqual(q.neighbours("Record", "r1", { direction: "in" }).map((n) => n.id), ["o1"]);
  assert.deepEqual(q.neighbours("Source", "s1", { linkTypes: ["fromSource"] }).map((n) => n.id), ["r1", "r2"]);
  // Self-typed link: both ends are Records, direction decides which side we see.
  assert.deepEqual(q.neighbours("Record", "r4", { direction: "in" }).map((n) => n.id), ["r3"]);
  assert.deepEqual(q.neighbours("Record", "r4", { direction: "out" }), []);
  assert.throws(() => q.neighbours("Record", "zz"), /not found/);
  assert.throws(() => q.neighbours("Record", "r1", { linkTypes: ["nope"] }), /Unknown link type/);
  assert.throws(() => q.neighbours("Record", "r1", { direction: "up" as any }), /direction/);
});

test("reachable: breadth first with shortest depth and a hard depth cap", () => {
  const { q } = build();
  const one = q.reachable("Owner", "o1", { maxDepth: 1 });
  assert.deepEqual(one.map((n) => `${n.id}@${n.depth}`), ["r1@1", "r2@1"]);
  const two = q.reachable("Owner", "o1", { maxDepth: 2 });
  assert.deepEqual(two.map((n) => `${n.id}@${n.depth}`), ["r1@1", "r2@1", "s1@2", "c1@2"]);
  const all = q.reachable("Owner", "o1", { maxDepth: 99 });
  assert.ok(all.length >= 7);
  assert.ok(all.every((n) => n.depth <= MAX_DEPTH));
  assert.throws(() => q.reachable("Owner", "o1", { maxDepth: 0 }), /maxDepth/);
});

test("paths: multi-hop simple paths, shortest first, within depth and count limits", () => {
  const { q } = build();
  const paths = q.paths({ type: "Owner", id: "o1" }, { type: "Record", id: "r4" }, { maxDepth: 4 });
  assert.deepEqual(
    paths.map((p) => p.map((s) => s.id).join(">")),
    ["o1>r1>c1>r3>r4"],
  );
  assert.deepEqual(paths[0][1].via, { linkType: "owns", linkId: "l001", direction: "out" });
  // Too short a depth finds nothing.
  assert.deepEqual(q.paths({ type: "Owner", id: "o1" }, { type: "Record", id: "r4" }, { maxDepth: 3 }), []);
  // Two different 2-hop routes r1 -> r2 (via s1); and limit to 1.
  const r1r2 = q.paths({ type: "Record", id: "r1" }, { type: "Record", id: "r2" }, { maxDepth: 2 });
  assert.deepEqual(r1r2.map((p) => p.map((s) => s.id).join(">")), ["r1>o1>r2", "r1>s1>r2"]);
  assert.equal(q.paths({ type: "Record", id: "r1" }, { type: "Record", id: "r2" }, { maxDepth: 2, maxPaths: 1 }).length, 1);
  // Restricting link types removes the owner route.
  assert.deepEqual(
    q.paths({ type: "Record", id: "r1" }, { type: "Record", id: "r2" }, { linkTypes: ["fromSource"] }).map((p) => p.map((s) => s.id).join(">")),
    ["r1>s1>r2"],
  );
  // Out-only cannot walk back up a fromSource link.
  assert.deepEqual(q.paths({ type: "Record", id: "r1" }, { type: "Record", id: "r2" }, { direction: "out" }), []);
});

test("query results survive a persistence round-trip", () => {
  const { r, s } = build();
  const dir = mkdtempSync(join(tmpdir(), "onto-query-"));
  try {
    const file = join(dir, "store.json");
    s.save(file);
    const s2 = new OntologyStore(r, { now: fixedNow });
    assert.equal(s2.load(file), true);
    const q2 = new OntologyQuery(r, s2);
    assert.deepEqual(ids(q2.search("Record", { filters: [{ property: "region", op: "eq", value: "msk" }] }).items), ["r1", "r2"]);
    assert.deepEqual(
      q2.paths({ type: "Owner", id: "o1" }, { type: "Record", id: "r4" }, { maxDepth: 4 }).map((p) => p.map((x) => x.id).join(">")),
      ["o1>r1>c1>r3>r4"],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("filters and sorts read own properties only for declared 'constructor'/'toString' props", () => {
  const r = new OntologyRegistry({ now: fixedNow });
  r.registerObjectType({ name: "Odd", version: 1, primaryKey: "id", properties: { id: { type: "string" }, constructor: { type: "string" } } });
  const s = new OntologyStore(r, { now: fixedNow });
  s.createObject("Odd", { id: "a" });
  s.createObject("Odd", { id: "b", constructor: "x" });
  const q = new OntologyQuery(r, s);
  assert.deepEqual(q.search("Odd", { filters: [{ property: "constructor", op: "exists" }] }).items.map((o) => o.id), ["b"]);
  assert.deepEqual(q.search("Odd", { sort: { property: "constructor", direction: "asc" } }).items.map((o) => o.id), ["b", "a"]);
});

test("eq filter with an undefined value matches missing properties, same as without the index", () => {
  const { q } = build() as any;
  const ids = q.search("Record", { filters: [{ property: "price", op: "eq", value: undefined }] }).items.map((o: any) => o.id);
  assert.deepEqual(ids, ["r4"]);
});

test("search: paging edges, ne/exists on missing values, and eq index agrees with a scan", () => {
  const { q } = build() as any;
  const idsOf = (o: any) => o.items.map((x: any) => x.id);
  // limit 0 still reports the total; offset past the end yields nothing.
  const none = q.search("Record", { limit: 0 });
  assert.equal(none.total, 4);
  assert.deepEqual(none.items, []);
  assert.deepEqual(idsOf(q.search("Record", { offset: 99 })), []);
  // ne keeps objects where the property is missing.
  assert.deepEqual(idsOf(q.search("Record", { filters: [{ property: "region", op: "ne", value: "msk" }] })), ["r3", "r4"]);
  assert.deepEqual(idsOf(q.search("Record", { filters: [{ property: "price", op: "ne", value: 10 }] })), ["r2", "r3", "r4"]);
  // exists true/false/default.
  assert.deepEqual(idsOf(q.search("Record", { filters: [{ property: "price", op: "exists" }] })), ["r1", "r2", "r3"]);
  assert.deepEqual(idsOf(q.search("Record", { filters: [{ property: "price", op: "exists", value: false }] })), ["r4"]);
  // Indexed eq is strictly typed: the string "10" does not match the number 10.
  assert.deepEqual(idsOf(q.search("Record", { filters: [{ property: "price", op: "eq", value: "10" }] })), []);
  assert.deepEqual(idsOf(q.search("Record", { filters: [{ property: "price", op: "eq", value: 10 }] })), ["r1"]);
});

test("traversal: self-links and cycles never repeat an object or loop", () => {
  const { s, q } = build();
  s.link("cites", "r4", "r3"); // r3 <-> r4 cycle
  s.link("cites", "r3", "r3"); // self-link
  const reach = q.reachable("Record", "r3", { linkTypes: ["cites"], maxDepth: MAX_DEPTH });
  assert.deepEqual(reach.map((n) => `${n.id}@${n.depth}`), ["r4@1"]); // start is never reported, r4 only once
  const same = q.paths({ type: "Record", id: "r3" }, { type: "Record", id: "r3" }, { linkTypes: ["cites"], maxDepth: 3 });
  assert.deepEqual(same, []); // simple paths cannot revisit the start
  const p = q.paths({ type: "Record", id: "r3" }, { type: "Record", id: "r4" }, { linkTypes: ["cites"], maxDepth: 4 });
  assert.ok(p.length >= 1 && p.every((path) => new Set(path.map((x) => x.id)).size === path.length));
  assert.equal(p[0].length, 2);
});

test("traversal: bad inputs are refused, and limits are clamped", () => {
  const { q } = build();
  assert.throws(() => q.neighbours("Record", "missing"), /not found/);
  assert.throws(() => q.neighbours("Nope", "x"), /Unknown object type/);
  assert.throws(() => q.neighbours("Record", "r1", { direction: "sideways" as any }), /direction/);
  assert.throws(() => q.neighbours("Record", "r1", { linkTypes: ["nope"] }), /Unknown link type/);
  assert.throws(() => q.reachable("Record", "r1", { maxDepth: 0 }), /maxDepth/);
  assert.throws(() => q.reachable("Record", "r1", { maxDepth: 1.5 }), /maxDepth/);
  assert.throws(() => q.paths({ type: "Record", id: "r1" }, { type: "Record", id: "missing" }), /not found/);
  assert.throws(() => q.paths({ type: "Record", id: "r1" }, { type: "Record", id: "r3" }, { maxPaths: 0 }), /maxPaths/);
  // An oversized maxDepth is clamped, not rejected.
  assert.ok(q.reachable("Record", "r1", { maxDepth: 999 }).length > 0);
});

test("search: datetimes stored from Date objects filter and sort like ISO strings", () => {
  const r = new OntologyRegistry({ now: fixedNow });
  r.registerObjectType({ name: "R", version: 1, primaryKey: "id", properties: { id: { type: "string" }, at: { type: "datetime" } } });
  const s = new OntologyStore(r, { now: fixedNow });
  s.createObject("R", { id: "a", at: new Date("2026-01-01T00:00:00Z") });
  s.createObject("R", { id: "b", at: "2026-01-02T00:00:00Z" });
  const q = new OntologyQuery(r, s);
  const idsOf = (res: { items: { id: string }[] }) => res.items.map((i) => i.id);
  assert.deepEqual(idsOf(q.search("R", { filters: [{ property: "at", op: "gt", value: "2026-01-01T12:00:00Z" }] })), ["b"]);
  assert.deepEqual(idsOf(q.search("R", { filters: [{ property: "at", op: "eq", value: "2026-01-01T03:00:00+03:00" }] })), ["a"]);
  assert.deepEqual(idsOf(q.search("R", { sort: { property: "at", direction: "desc" } })), ["b", "a"]);
});

test("paths: steps carry the link used and its direction, across object types", () => {
  const { q } = build();
  const from = { type: "Owner", id: "o1" };
  const to = { type: "Source", id: "s1" };
  const out = q.paths(from, to, { direction: "out", maxDepth: 2 });
  assert.equal(out.length, 2); // o1 -> r1 -> s1 and o1 -> r2 -> s1
  for (const path of out) {
    assert.deepEqual(path.map((x) => x.type), ["Owner", "Record", "Source"]);
    assert.equal(path[0].via, undefined);
    assert.deepEqual(path.slice(1).map((x) => [x.via?.linkType, x.via?.direction]), [["owns", "out"], ["fromSource", "out"]]);
  }
  // Walking only against link direction cannot get from the owner to the source.
  assert.deepEqual(q.paths(from, to, { direction: "in", maxDepth: 2 }), []);
  // The reverse walk follows links backwards and says so.
  const back = q.paths(to, from, { direction: "in", maxDepth: 2, maxPaths: 1 });
  assert.equal(back.length, 1);
  assert.deepEqual(back[0].slice(1).map((x) => x.via?.direction), ["in", "in"]);
});

test("null options and malformed node references are refused or treated as empty, never a TypeError", () => {
  const { q } = build();
  assert.equal(q.search("Record", null as any).total, 4);
  assert.equal(q.neighbours("Owner", "o1", null as any).length, 2);
  assert.ok(q.reachable("Owner", "o1", null as any).length > 0);
  assert.ok(q.paths({ type: "Owner", id: "o1" }, { type: "Record", id: "r1" }, null as any).length > 0);
  assert.throws(() => q.paths(null as any, { type: "Record", id: "r1" }), /must be \{ type, id \}/);
  assert.throws(() => q.paths({ type: "Owner", id: "o1" }, undefined as any), /must be \{ type, id \}/);
  assert.throws(() => q.neighbours("Owner", 5 as any), /string type and id/);
});

test("search: results are copies (mutating them leaves the store alone) and 'id' filters/sorts/selects work", () => {
  const { s, q } = build();
  const first = q.search("Record", { filters: [{ property: "id", op: "eq", value: "r4" }] }).items[0] as any;
  first.properties.meta.a = 99;
  first.properties.region = "hacked";
  assert.deepEqual((s.getObject("Record", "r4") as any).properties.meta, { a: 1 });
  assert.equal((s.getObject("Record", "r4") as any).properties.region, "spb");
  assert.deepEqual((q.search("Record", { filters: [{ property: "id", op: "eq", value: "r4" }] }).items[0] as any).properties.meta, { a: 1 });

  assert.deepEqual(ids(q.search("Record", { sort: { property: "id", direction: "desc" } }).items), ["r4", "r3", "r2", "r1"]);
  assert.deepEqual(ids(q.search("Record", { filters: [{ property: "id", op: "in", value: ["r1", "r3", "zz"] }] }).items), ["r1", "r3"]);
  assert.deepEqual(ids(q.search("Record", { filters: [{ property: "id", op: "prefix", value: "r" }], select: ["id"], limit: 2 }).items), ["r1", "r2"]);
  const sel = q.search("Record", { select: ["id"], limit: 1 }).items[0] as any;
  assert.deepEqual(Object.keys(sel.properties), ["id"]);
});

test("search: equal sort keys tie-break by id in both directions, and eq-index narrowing still applies the other filters", () => {
  const { q } = build();
  // r1..r4 regions: msk, msk, spb, spb -> ties broken by ascending id regardless of direction.
  assert.deepEqual(ids(q.search("Record", { sort: { property: "region", direction: "asc" } }).items), ["r1", "r2", "r3", "r4"]);
  assert.deepEqual(ids(q.search("Record", { sort: { property: "region", direction: "desc" } }).items), ["r3", "r4", "r1", "r2"]);
  // eq uses the index; the remaining filters must still narrow the narrowed candidates.
  const res = q.search("Record", { filters: [{ property: "region", op: "eq", value: "spb" }, { property: "price", op: "gte", value: 5 }] });
  assert.deepEqual(ids(res.items), ["r3"]);
  assert.equal(res.total, 1);
});

test("search: boolean, json and signed-zero properties filter and sort consistently with and without the eq index", () => {
  const r = new OntologyRegistry({ now: fixedNow });
  r.registerObjectType({ name: "R", version: 1, primaryKey: "id", properties: { id: { type: "string" }, ok: { type: "boolean" }, m: { type: "json" }, n: { type: "number" } } });
  const s = new OntologyStore(r, { now: fixedNow });
  s.createObject("R", { id: "a", ok: true, m: { x: 1 }, n: 0 });
  s.createObject("R", { id: "b", ok: false, m: { x: 2 }, n: -0 });
  s.createObject("R", { id: "c", ok: false });
  const q = new OntologyQuery(r, s);
  const found = (filters: any[]) => ids(q.search("R", { filters }).items);
  assert.deepEqual(found([{ property: "ok", op: "eq", value: false }]), ["b", "c"]);
  assert.throws(() => q.search("R", { filters: [{ property: "ok", op: "gt", value: false }] }), /does not suit a boolean/);
  // Object values match structurally (not indexed, but compared by content); exists still sees them.
  assert.deepEqual(found([{ property: "m", op: "eq", value: { x: 1 } }]), ["a"]);
  assert.deepEqual(found([{ property: "m", op: "ne", value: { x: 1 } }]), ["b", "c"]);
  assert.deepEqual(found([{ property: "m", op: "in", value: [{ x: 2 }, 5] }]), ["b"]);
  assert.deepEqual(found([{ property: "m", op: "exists" }]), ["a", "b"]);
  // Missing values sort last; false sorts before true.
  assert.deepEqual(ids(q.search("R", { sort: { property: "ok" } }).items), ["b", "c", "a"]);
  assert.deepEqual(ids(q.search("R", { sort: { property: "m" } }).items), ["a", "b", "c"]);
  // 0 and -0 are the same number whether found through the index, 'in' or a negative-zero literal.
  assert.deepEqual(found([{ property: "n", op: "eq", value: 0 }]), ["a", "b"]);
  assert.deepEqual(found([{ property: "n", op: "eq", value: -0 }]), ["a", "b"]);
  assert.deepEqual(found([{ property: "n", op: "in", value: [0] }]), ["a", "b"]);
});

test("search: impossible calendar dates in datetime filters are rejected, not rolled forward", () => {
  const { q } = build();
  for (const value of ["2026-02-31", "2026-12-05T24:00:00Z"]) {
    assert.throws(() => q.search("Record", { filters: [{ property: "capturedAt", op: "gte", value }] }), /valid datetime/);
  }
});

test("search: 'ne' on datetimes compares instants across offsets and keeps objects without a value", () => {
  const { q } = build();
  // r2 is the same instant as the filter (written with +03:00), so it is excluded; r3/r4 have no capturedAt.
  assert.deepEqual(ids(q.search("Record", { filters: [{ property: "capturedAt", op: "ne", value: "2026-12-05T00:00:00Z" }] }).items), ["r1", "r3", "r4"]);
});

test("search: stored datetimes with mixed offsets and date-only values sort by instant, ties by id, and eq-match across forms", () => {
  const r = new OntologyRegistry({ now: fixedNow });
  r.registerObjectType({ name: "R", version: 1, primaryKey: "id", properties: { id: { type: "string" }, at: { type: "datetime" } } });
  const s = new OntologyStore(r, { now: fixedNow });
  s.createObject("R", { id: "c", at: "2026-01-01" });
  s.createObject("R", { id: "b", at: "2026-01-01T00:00:00Z" });
  s.createObject("R", { id: "a", at: "2026-01-01T00:00:00+03:00" });
  const q = new OntologyQuery(r, s);
  const idsOf = (res: { items: { id: string }[] }) => res.items.map((i) => i.id);
  assert.deepEqual(idsOf(q.search("R", { sort: { property: "at" } })), ["a", "b", "c"]);
  assert.deepEqual(idsOf(q.search("R", { sort: { property: "at", direction: "desc" } })), ["b", "c", "a"]);
  assert.deepEqual(idsOf(q.search("R", { filters: [{ property: "at", op: "eq", value: "2026-01-01T03:00:00+03:00" }] })), ["b", "c"]);
});

test("search: datetime 'in' with an empty list matches nothing, and null entries are ignored (missing values never match)", () => {
  const { q } = build();
  assert.deepEqual(ids(q.search("Record", { filters: [{ property: "capturedAt", op: "in", value: [] }] }).items), []);
  assert.deepEqual(ids(q.search("Record", { filters: [{ property: "capturedAt", op: "in", value: [null, "2026-12-01T00:00:00Z"] as any }] }).items), ["r1"]);
});

test("search: datetime gt/lt/lte compare instants across offsets, accept date-only bounds, and never match missing values", () => {
  const { q } = build();
  const f = (op: "gt" | "lt" | "lte", value: string) => ids(q.search("Record", { filters: [{ property: "capturedAt", op, value }] }).items);
  // r2 is 2026-12-05T00:00Z written as 03:00+03:00; r3/r4 have no capturedAt.
  assert.deepEqual(f("gt", "2026-12-05T00:00:00Z"), []);
  assert.deepEqual(f("gt", "2026-12-04T23:59:59Z"), ["r2"]);
  assert.deepEqual(f("lt", "2026-12-05T00:00:00Z"), ["r1"]);
  assert.deepEqual(f("lte", "2026-12-05T00:00:00Z"), ["r1", "r2"]);
  assert.deepEqual(f("lt", "2026-12-02"), ["r1"]);
});

test("search: datetime gte is inclusive by instant across offsets, accepts date-only bounds, and skips missing values", () => {
  const { q } = build();
  const f = (value: string) => ids(q.search("Record", { filters: [{ property: "capturedAt", op: "gte", value }] }).items);
  // r2 is 2026-12-05T00:00Z written as 03:00+03:00; r3/r4 have no capturedAt.
  assert.deepEqual(f("2026-12-05T00:00:00Z"), ["r2"]);
  assert.deepEqual(f("2026-12-05T03:00:00+03:00"), ["r2"]);
  assert.deepEqual(f("2026-12-01"), ["r1", "r2"]);
  assert.deepEqual(f("2026-12-05T00:00:01Z"), []);
});

test("search: non-finite numeric range bounds are refused", () => {
  const { q } = build();
  for (const op of ["gt", "gte", "lt", "lte"] as const) {
    for (const value of [NaN, Infinity, -Infinity]) {
      assert.throws(() => q.search("Record", { filters: [{ property: "price", op, value }] }), /does not suit a number/);
    }
  }
});

test("search: contains/prefix with an empty needle match present strings only; prefix is case-sensitive, contains folds case incl. Cyrillic", () => {
  const { q } = build();
  const f = (property: string, op: "contains" | "prefix", value: string) => ids(q.search("Record", { filters: [{ property, op, value }] }).items);
  // r4 has no title, so it never matches even an empty needle.
  assert.deepEqual(f("title", "contains", ""), ["r1", "r2", "r3"]);
  assert.deepEqual(f("title", "prefix", ""), ["r1", "r2", "r3"]);
  assert.deepEqual(f("title", "prefix", "Apple"), ["r1"]);
  assert.deepEqual(f("title", "prefix", "apple"), ["r3"]);
  assert.deepEqual(f("title", "contains", "aPPle"), ["r1", "r3"]);
  const r = new OntologyRegistry({ now: fixedNow });
  r.registerObjectType({ name: "Note", version: 1, primaryKey: "id", properties: { id: { type: "string" }, text: { type: "string" } } });
  const s = new OntologyStore(r, { now: fixedNow });
  s.createObject("Note", { id: "n1", text: "Яблоки на рынке" });
  const nq = new OntologyQuery(r, s);
  assert.deepEqual(nq.search("Note", { filters: [{ property: "text", op: "contains", value: "ЯБЛОКИ" }] }).items.map((o) => o.id), ["n1"]);
});

test("search: string range filters compare by code unit and skip missing values; exists:false finds missing; range value types are checked", () => {
  const { q } = build();
  const f = (property: string, op: "gt" | "gte" | "lt" | "lte" | "exists", value?: unknown) =>
    ids(q.search("Record", { filters: [{ property, op, value } as never] }).items);
  // "Apple crate" < "Pear box" < "apple juice" (uppercase sorts before lowercase); r4 has no title.
  assert.deepEqual(f("title", "gt", "Apple crate"), ["r2", "r3"]);
  assert.deepEqual(f("title", "gte", "Apple crate"), ["r1", "r2", "r3"]);
  assert.deepEqual(f("title", "lt", "Pear box"), ["r1"]);
  assert.deepEqual(f("title", "lte", "Pear box"), ["r1", "r2"]);
  assert.deepEqual(f("title", "exists", false), ["r4"]);
  assert.deepEqual(f("title", "exists"), ["r1", "r2", "r3"]);
  assert.throws(() => f("title", "gt", 5), /does not suit a string/);
  assert.throws(() => f("price", "lt", "10"), /does not suit a number/);
  assert.throws(() => f("title", "exists", "no"), /must be boolean/);
});

test("search: 'in' on strings/numbers/id matches exactly, empty list matches nothing, and filters combine with AND", () => {
  const { q } = build();
  assert.deepEqual(ids(q.search("Record", { filters: [{ property: "region", op: "in", value: ["spb", "nowhere"] }] }).items), ["r3", "r4"]);
  assert.deepEqual(ids(q.search("Record", { filters: [{ property: "price", op: "in", value: [10, 5] }] }).items), ["r1", "r3"]);
  // No type coercion: the string "10" is not the number 10.
  assert.equal(q.search("Record", { filters: [{ property: "price", op: "in", value: ["10"] }] }).total, 0);
  assert.equal(q.search("Record", { filters: [{ property: "region", op: "in", value: [] }] }).total, 0);
  assert.deepEqual(ids(q.search("Record", { filters: [{ property: "id", op: "in", value: ["r2", "r4", "zzz"] }] }).items), ["r2", "r4"]);
  assert.deepEqual(
    ids(q.search("Record", { filters: [{ property: "region", op: "in", value: ["msk", "spb"] }, { property: "price", op: "gte", value: 10 }] }).items),
    ["r1", "r2"],
  );
});

test("reachable/paths: direction and link-type filters, maxDepth 1 equals neighbours, reverse steps are labelled 'in'", () => {
  const { s, q } = build();
  // Following links forward only: o1 -> r1,r2 (owns) -> s1 (fromSource) / c1 (inCollection).
  assert.deepEqual(
    q.reachable("Owner", "o1", { direction: "out", maxDepth: 2 }).map((n) => `${n.id}@${n.depth}`),
    ["r1@1", "r2@1", "s1@2", "c1@2"],
  );
  // Walking only backwards from s1 reaches nothing: nothing links *to* anything that points at s1's sources.
  assert.deepEqual(q.reachable("Source", "s1", { direction: "out" }), []);
  assert.deepEqual(q.reachable("Source", "s1", { direction: "in", linkTypes: ["fromSource"], maxDepth: 1 }).map((n) => n.id), ["r1", "r2"]);
  // maxDepth 1 equals the neighbour set.
  assert.deepEqual(
    q.reachable("Record", "r1", { maxDepth: 1 }).map((n) => n.id).sort(),
    q.neighbours("Record", "r1").map((n) => n.id).sort(),
  );
  s.link("cites", "r1", "r2");
  // Reachable reports each object once.
  assert.equal(q.reachable("Record", "r1", { maxDepth: 2 }).filter((n) => n.id === "r2").length, 1);
  // Reverse direction labels the step 'in'.
  const back = q.paths({ type: "Record", id: "r2" }, { type: "Record", id: "r1" }, { linkTypes: ["cites"], direction: "in", maxDepth: 1 });
  assert.equal(back.length, 1);
  assert.equal(back[0][1].via!.direction, "in");
});

test("search: sorting json values ignores key order, so equal objects tie-break by id", () => {
  const r = new OntologyRegistry({ now: fixedNow });
  r.registerObjectType({ name: "R", version: 1, primaryKey: "id", properties: { id: { type: "string" }, m: { type: "json" } } });
  const s = new OntologyStore(r, { now: fixedNow });
  s.createObject("R", { id: "a", m: { b: 2, a: 1 } });
  s.createObject("R", { id: "b", m: { a: 1, b: 2 } });
  s.createObject("R", { id: "c", m: { a: 0, b: 9 } });
  const q = new OntologyQuery(r, s);
  assert.deepEqual(ids(q.search("R", { sort: { property: "m" } }).items), ["c", "a", "b"]);
  assert.deepEqual(ids(q.search("R", { sort: { property: "m", direction: "desc" } }).items), ["a", "b", "c"]);
});

test("search: scalar json values match eq/ne/in by type and survive falsy values", () => {
  const r = new OntologyRegistry({ now: fixedNow });
  r.registerObjectType({ name: "R", version: 1, primaryKey: "id", properties: { id: { type: "string" }, m: { type: "json" } } });
  const s = new OntologyStore(r, { now: fixedNow });
  s.createObject("R", { id: "a", m: 0 });
  s.createObject("R", { id: "b", m: "0" });
  s.createObject("R", { id: "c", m: false });
  s.createObject("R", { id: "d", m: "" });
  s.createObject("R", { id: "e", m: [0] });
  const q = new OntologyQuery(r, s);
  const find = (op: string, value: unknown) => ids(q.search("R", { filters: [{ property: "m", op, value } as any] }).items);
  assert.deepEqual(find("eq", 0), ["a"]);
  assert.deepEqual(find("eq", "0"), ["b"]);
  assert.deepEqual(find("eq", false), ["c"]);
  assert.deepEqual(find("eq", ""), ["d"]);
  assert.deepEqual(find("eq", [0]), ["e"]);
  assert.deepEqual(find("in", [0, false]), ["a", "c"]);
  assert.deepEqual(find("ne", 0), ["b", "c", "d", "e"]);
});

test("paths: a path from an object to itself is empty (simple paths only), and maxPaths above the cap is clamped", () => {
  const { q } = build();
  assert.deepEqual(q.paths({ type: "Record", id: "r1" }, { type: "Record", id: "r1" }, { maxDepth: MAX_DEPTH }), []);
  assert.doesNotThrow(() => q.paths({ type: "Owner", id: "o1" }, { type: "Record", id: "r1" }, { maxPaths: MAX_PATHS * 10 }));
});

test("search: 'contains' ignores case but 'prefix' is case-sensitive", () => {
  const { q } = build();
  const ids = (items: { id: string }[]) => items.map((i) => i.id);
  assert.deepEqual(ids(q.search("Record", { filters: [{ property: "title", op: "contains", value: "APPLE" }], sort: { property: "id" } }).items), ["r1", "r3"]);
  assert.deepEqual(ids(q.search("Record", { filters: [{ property: "title", op: "prefix", value: "apple" }] }).items), ["r3"]);
});

test("search: empty select keeps only the primary key, and a null sort direction means ascending", () => {
  const { q } = build();
  const bare = q.search("Record", { select: [], limit: 2 });
  assert.equal(bare.total, 4);
  for (const o of bare.items) assert.deepEqual(Object.keys(o.properties), ["id"]);
  const asc = q.search("Record", { sort: { property: "price", direction: null as unknown as "asc" } });
  assert.deepEqual(ids(asc.items), ["r3", "r1", "r2", "r4"]);
  assert.deepEqual(ids(q.search("Record", { sort: { property: "price" } }).items), ["r3", "r1", "r2", "r4"]);
});

test("paths: a dense layered graph stays bounded by the frontier cap and still returns capped, simple, shortest-first paths", () => {
  const { r, s } = build();
  const q = new OntologyQuery(r, s);
  const layers = 5;
  const width = 8;
  const name = (l: number, i: number) => `d${l}_${i}`;
  s.createObject("Record", { id: "start" });
  s.createObject("Record", { id: "goal" });
  for (let l = 1; l <= layers; l++) for (let i = 0; i < width; i++) s.createObject("Record", { id: name(l, i) });
  for (let i = 0; i < width; i++) s.link("cites", "start", name(1, i));
  for (let l = 1; l < layers; l++) for (let i = 0; i < width; i++) for (let j = 0; j < width; j++) s.link("cites", name(l, i), name(l + 1, j));
  for (let i = 0; i < width; i++) s.link("cites", name(layers, i), "goal");
  // width^5 = 32768 partial paths at depth 5 exceed MAX_FRONTIER; the search must still finish and respect maxPaths.
  const found = q.paths({ type: "Record", id: "start" }, { type: "Record", id: "goal" }, { direction: "out", maxDepth: MAX_DEPTH, maxPaths: 10 });
  assert.equal(found.length, 10);
  for (const p of found) {
    assert.equal(p.length, layers + 2);
    assert.equal(new Set(p.map((st) => st.id)).size, p.length);
    assert.equal(p[0].id, "start");
    assert.equal(p[p.length - 1].id, "goal");
  }
});

test("traversal: an empty linkTypes list matches no links (not 'all links'), and a link type filter ignores unrelated ones", () => {
  const { q } = build();
  assert.deepEqual(q.neighbours("Record", "r1", { linkTypes: [] }), []);
  assert.deepEqual(q.reachable("Record", "r1", { linkTypes: [] }), []);
  assert.deepEqual(q.paths({ type: "Owner", id: "o1" }, { type: "Record", id: "r1" }, { linkTypes: [] }), []);
  assert.deepEqual(q.neighbours("Record", "r1", { linkTypes: ["fromSource"] }).map((n) => n.id), ["s1"]);
});

test("search: total ignores paging, offset past the end is empty, and bad limit/offset values are refused", () => {
  const { q } = build();
  const page = q.search("Record", { filters: [{ property: "region", op: "eq", value: "msk" }], sort: { property: "id" }, limit: 1, offset: 1 });
  assert.equal(page.total, 2);
  assert.deepEqual(ids(page.items), ["r2"]);
  const past = q.search("Record", { filters: [{ property: "region", op: "eq", value: "msk" }], offset: 5 });
  assert.equal(past.total, 2);
  assert.deepEqual(past.items, []);
  for (const bad of [-1, 1.5, NaN, Infinity, "2" as unknown as number]) {
    assert.throws(() => q.search("Record", { limit: bad }), /limit/);
    assert.throws(() => q.search("Record", { offset: bad }), /offset/);
  }
});
