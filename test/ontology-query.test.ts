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
  assert.deepEqual(ids(q.search("Record", { filters: [{ property: "price", op: "exists", value: null as any }] }).items), ["r1", "r2", "r3"]);
  assert.deepEqual(ids(q.search("Record", { filters: [{ property: "id", op: "eq", value: "r2" }] }).items), ["r2"]);
});

test("search: datetimes compare as instants, not text", () => {
  const { q } = build();
  // r2 is 2026-12-05T00:00Z written with a +03:00 offset.
  assert.deepEqual(ids(q.search("Record", { filters: [{ property: "capturedAt", op: "gte", value: "2026-12-05T00:00:00Z" }] }).items), ["r2"]);
  assert.deepEqual(ids(q.search("Record", { filters: [{ property: "capturedAt", op: "eq", value: "2026-12-05T00:00:00.000Z" }] }).items), ["r2"]);
  assert.deepEqual(ids(q.search("Record", { filters: [{ property: "capturedAt", op: "in", value: ["2026-12-05T00:00:00.000Z", "nope"] }] }).items), ["r2"]);
});

test("search: sorting by datetime orders instants, not text", () => {
  const { s, q } = build();
  // 00:30Z is later than r2 (00:00Z) but sorts earlier as text.
  s.createObject("Record", { id: "r5", capturedAt: "2026-12-05T00:30:00Z" });
  assert.deepEqual(ids(q.search("Record", { sort: { property: "capturedAt" } }).items), ["r1", "r2", "r5", "r3", "r4"]);
  assert.deepEqual(ids(q.search("Record", { sort: { property: "capturedAt", direction: "desc" } }).items), ["r5", "r2", "r1", "r3", "r4"]);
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
  assert.throws(() => q.search("Record", { filters: [{ property: "capturedAt", op: "gt", value: "yesterday" }] }), /valid datetime/);
  assert.throws(() => q.search("Record", { filters: [{ property: "capturedAt", op: "ne", value: "yesterday" }] }), /valid datetime/);
  assert.throws(() => q.search("Record", { filters: [{ property: "capturedAt", op: "eq", value: "yesterday" }] }), /valid datetime/);
  assert.throws(() => q.search("Record", { filters: [{ property: "price", op: "contains", value: "1" }] }), /string property/);
  assert.throws(() => q.search("Record", { filters: [{ property: "region", op: "in", value: "msk" }] }), /must be an array/);
  assert.throws(() => q.search("Record", { sort: { property: "nope" } }), /unknown property/);
  assert.throws(() => q.search("Record", { select: ["nope"] }), /unknown property/);
  assert.throws(() => q.search("Record", { limit: -1 }), /limit/);
  assert.throws(() => q.search("Record", { offset: 1.5 }), /offset/);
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

test("search: eq without a value matches objects missing the property (index is not used)", () => {
  const { q } = build();
  assert.deepEqual(ids(q.search("Record", { filters: [{ property: "title", op: "eq" }] }).items), ["r4"]);
});

test("search: malformed filters are rejected with clear errors", () => {
  const { q } = build();
  const bad = (filter: object, re: RegExp) => assert.throws(() => q.search("Record", { filters: [filter as never] }), re);
  bad({ property: "region", op: "in", value: "eu" }, /in: value must be an array/);
  bad({ property: "price", op: "contains", value: "1" }, /needs a string property and a string value/);
  bad({ property: "title", op: "prefix", value: 5 }, /needs a string property and a string value/);
  bad({ property: "title", op: "exists", value: "yes" }, /exists: value must be boolean/);
  bad({ property: "price", op: "gt", value: "5" }, /does not suit a number property/);
  bad({ property: "title", op: "bogus", value: "x" }, /Unknown filter operator/);
  bad({ property: "nope", op: "eq", value: "x" }, /has no property/);
});

test("search: rejects bad sort direction, non-array filters, null filters and prototype property names", () => {
  const { q } = build();
  assert.throws(() => q.search("Record", { sort: { property: "price", direction: "up" as never } }), /asc or desc/);
  assert.throws(() => q.search("Record", { filters: {} as never }), /filters must be an array/);
  assert.throws(() => q.search("Record", { filters: [null as never] }), /Filter must be an object/);
  assert.throws(() => q.search("Record", { filters: [{ property: "constructor", op: "exists" }] }), /has no property 'constructor'/);
  assert.throws(() => q.search("Record", { sort: { property: "toString" } }), /unknown property 'toString'/);
  assert.throws(() => q.search("Record", { select: ["__proto__"] }), /unknown property '__proto__'/);
});

test("search: rejects non-array select with a clear error", () => {
  const { q } = build();
  assert.throws(() => q.search("Record", { select: "region" as never }), /select must be an array/);
  assert.throws(() => q.search("Record", { select: {} as never }), /select must be an array/);
});

test("traversal: rejects non-array linkTypes with a clear error", () => {
  const { q } = build();
  assert.throws(() => q.neighbours("Record", "r1", { linkTypes: "owns" as never }), /linkTypes must be an array/);
  assert.throws(() => q.reachable("Record", "r1", { linkTypes: 5 as never }), /linkTypes must be an array/);
});

test("traversal: rejects malformed object references with a clear error", () => {
  const { q } = build();
  assert.throws(() => q.paths(null as never, { type: "Record", id: "r1" }), /from and to object references/);
  assert.throws(() => q.paths({ type: "Record", id: "r1" }, undefined as never), /from and to object references/);
  assert.throws(() => q.neighbours("Record", 5 as never), /string type and a string id/);
  assert.throws(() => q.reachable(undefined as never, "r1"), /string type and a string id/);
});

test("null options behave like omitted options", () => {
  const { q } = build();
  assert.equal(q.search("Record", null as never).total, q.search("Record").total);
  assert.deepEqual(q.neighbours("Record", "r1", null as never), q.neighbours("Record", "r1"));
  assert.deepEqual(q.reachable("Record", "r1", null as never), q.reachable("Record", "r1"));
  assert.deepEqual(q.paths({ type: "Record", id: "r1" }, { type: "Record", id: "r1" }, null as never), []);
});

test("null select and linkTypes behave like omitted", () => {
  const { q } = build();
  assert.deepEqual(q.search("Record", { select: null as never }), q.search("Record"));
  assert.deepEqual(q.neighbours("Record", "r1", { linkTypes: null as never }), q.neighbours("Record", "r1"));
});

test("paging and depth bounds: limit 0, invalid depth, depth clamped to MAX_DEPTH", () => {
  const { q } = build();
  const none = q.search("Record", { limit: 0 });
  assert.equal(none.items.length, 0);
  assert.equal(none.total, 4);
  assert.deepEqual(q.search("Record", { offset: 100 }).items, []);
  assert.throws(() => q.reachable("Record", "r1", { maxDepth: 0 }), /maxDepth/);
  assert.throws(() => q.reachable("Record", "r1", { maxDepth: 1.5 }), /maxDepth/);
  assert.throws(() => q.paths({ type: "Record", id: "r1" }, { type: "Record", id: "r2" }, { maxPaths: 0 }), /maxPaths/);
  assert.deepEqual(q.reachable("Record", "r1", { maxDepth: MAX_DEPTH * 10 }), q.reachable("Record", "r1", { maxDepth: MAX_DEPTH }));
});

test("search rejects a non-object sort and a non-string sort property", () => {
  const { q } = build() as any;
  for (const sort of ["price", 5, ["price"], {}, { property: 7 }]) {
    assert.throws(() => q.search("Record", { sort }), /sort/i, JSON.stringify(sort));
  }
  assert.equal(q.search("Record", { filters: [{ property: "price", op: "eq", value: NaN }] }).total, 0);
});

test("null limit, offset, sort, direction and depth bounds behave like omitted", () => {
  const { q } = build();
  assert.deepEqual(q.search("Record", { limit: null as never, offset: null as never, sort: null as never }), q.search("Record"));
  assert.deepEqual(q.neighbours("Record", "r1", { direction: null as never }), q.neighbours("Record", "r1"));
  assert.deepEqual(q.reachable("Record", "r1", { maxDepth: null as never }), q.reachable("Record", "r1"));
});

test("search: null filter values match missing properties consistently across eq, ne and in", () => {
  const { q } = build();
  const run = (f: { property: string; op: "eq" | "ne" | "in"; value: unknown }) => ids(q.search("Record", { filters: [f as never] }).items);
  assert.deepEqual(run({ property: "title", op: "eq", value: null }), ["r4"]);
  assert.deepEqual(run({ property: "title", op: "ne", value: null }), ["r1", "r2", "r3"]);
  assert.deepEqual(run({ property: "title", op: "in", value: [null, "Pear box"] }), ["r2", "r4"]);
});

test("search: in on a datetime property tolerates unparseable list entries (they simply never match)", () => {
  const { q } = build();
  assert.deepEqual(q.search("Record", { filters: [{ property: "capturedAt", op: "in", value: ["nope"] }] }).items, []);
  assert.deepEqual(ids(q.search("Record", { filters: [{ property: "capturedAt", op: "in", value: [123, "nope", "2026-12-05T00:00:00Z"] }] }).items), ["r2"]);
});

test("search: eq and ne reject object values instead of silently matching nothing or everything", () => {
  const { q } = build();
  assert.throws(() => q.search("Record", { filters: [{ property: "meta", op: "eq", value: { a: 1 } }] }), /value must be a scalar/);
  assert.throws(() => q.search("Record", { filters: [{ property: "meta", op: "ne", value: { a: 1 } }] }), /value must be a scalar/);
  assert.deepEqual(ids(q.search("Record", { filters: [{ property: "meta", op: "exists" }] }).items), ["r4"]);
});

test("search returns copies: mutating a result does not change the store or later searches", () => {
  const { q } = build();
  const first = q.search("Record", { sort: { property: "price" } }).items[0];
  first.properties.region = "tampered";
  first.properties.price = -1;
  const again = q.search("Record", { sort: { property: "price" } }).items[0];
  assert.equal(again.id, first.id);
  assert.notEqual(again.properties.region, "tampered");
  assert.notEqual(again.properties.price, -1);
  assert.equal(q.search("Record", { filters: [{ property: "region", op: "eq", value: "tampered" }] }).total, 0);
});

test("traversal: a self-citing object never appears as its own reachable node or path hop", () => {
  const { s, q } = build();
  s.link("cites", "r4", "r4");
  assert.deepEqual(q.reachable("Record", "r4", { maxDepth: 1, linkTypes: ["cites"] }).map((n) => n.id), ["r3"]);
  assert.deepEqual(q.paths({ type: "Record", id: "r4" }, { type: "Record", id: "r4" }), []);
  const hops = q.neighbours("Record", "r4", { linkTypes: ["cites"] }).map((n) => `${n.direction}:${n.id}`).sort();
  assert.deepEqual(hops, ["in:r3", "in:r4", "out:r4"]);
});

test("search: eq and in compare strictly by type; non-finite and -0 values match nothing stored", () => {
  const { q } = build();
  const run = (filter: { property: string; op: "eq" | "in"; value: unknown }) => ids(q.search("Record", { filters: [filter as never] }).items);
  assert.deepEqual(run({ property: "price", op: "in", value: [10, "30"] }), ["r1"]);
  assert.deepEqual(run({ property: "price", op: "eq", value: "10" }), []);
  assert.deepEqual(run({ property: "price", op: "eq", value: Number.NaN }), []);
  assert.deepEqual(run({ property: "price", op: "in", value: [Number.NaN, Number.POSITIVE_INFINITY] }), []);
  assert.deepEqual(run({ property: "price", op: "eq", value: -0 }), []);
});

test("search: equal sort keys tie-break by id in both directions; prefix is case-sensitive; string ranges compare lexically", () => {
  const { q } = build();
  // r1/r2 share region msk and r3/r4 share spb; ties keep ascending id order even when descending.
  assert.deepEqual(ids(q.search("Record", { sort: { property: "region" } }).items), ["r1", "r2", "r3", "r4"]);
  assert.deepEqual(ids(q.search("Record", { sort: { property: "region", direction: "desc" } }).items), ["r3", "r4", "r1", "r2"]);
  assert.deepEqual(ids(q.search("Record", { filters: [{ property: "title", op: "prefix", value: "Apple" }] }).items), ["r1"]);
  assert.deepEqual(ids(q.search("Record", { filters: [{ property: "region", op: "gt", value: "msk" }] }).items), ["r3", "r4"]);
  assert.deepEqual(ids(q.search("Record", { filters: [{ property: "region", op: "lte", value: "msk" }] }).items), ["r1", "r2"]);
});

test("select: empty list keeps only the primary key; total ignores paging; sorting by id works", () => {
  const { q } = build();
  const res = q.search("Record", { select: [], limit: 2, offset: 1 });
  assert.equal(res.total, 4);
  assert.deepEqual(res.items.map((o) => o.properties), [{ id: "r2" }, { id: "r3" }]);
  assert.deepEqual(ids(q.search("Record", { sort: { property: "id", direction: "desc" } }).items), ["r4", "r3", "r2", "r1"]);
  assert.equal(q.search("Record", { filters: [{ property: "region", op: "eq", value: "msk" }], limit: 0 }).total, 2);
});

test("paths and reachable: from equal to yields no path; an isolated object reaches nothing; same id in different types stays distinct", () => {
  const { q, s } = build();
  assert.deepEqual(q.paths({ type: "Record", id: "r1" }, { type: "Record", id: "r1" }), []);
  s.createObject("Collection", { id: "r1" });
  assert.deepEqual(q.reachable("Collection", "r1"), []);
  assert.deepEqual(q.neighbours("Collection", "r1"), []);
  assert.deepEqual(q.paths({ type: "Collection", id: "r1" }, { type: "Record", id: "r1" }, { maxDepth: MAX_DEPTH }), []);
  // The Record r1 is unaffected by the Collection sharing its id.
  assert.equal(q.neighbours("Record", "r1").length, 3);
});

test("paths: maxPaths is clamped to MAX_PATHS and a dense layered graph still terminates with shortest-first results", () => {
  const { s, q } = build();
  const W = 25;
  const layer = (n: number) => Array.from({ length: W }, (_, i) => `L${n}_${i}`);
  const layers = [1, 2, 3].map(layer);
  for (const id of ["start", "target", ...layers.flat()]) s.createObject("Record", { id });
  for (const id of layers[0]) s.link("cites", "start", id);
  for (let k = 0; k < 2; k++) for (const a of layers[k]) for (const b of layers[k + 1]) s.link("cites", a, b);
  for (const id of layers[2]) s.link("cites", id, "target");
  const found = q.paths({ type: "Record", id: "start" }, { type: "Record", id: "target" }, { direction: "out", maxDepth: 4, maxPaths: MAX_PATHS * 10 });
  assert.equal(found.length, MAX_PATHS);
  assert.ok(found.every((p) => p.length === 5 && p[0].id === "start" && p[4].id === "target"));
  assert.equal(new Set(found.map((p) => p.map((x) => x.id).join(">"))).size, MAX_PATHS);
});

test("traversal: an empty linkTypes list matches no links; unlink and cascading delete refresh adjacency", () => {
  const { s, q } = build();
  assert.deepEqual(q.neighbours("Record", "r1", { linkTypes: [] }), []);
  assert.deepEqual(q.reachable("Record", "r1", { linkTypes: [], maxDepth: 3 }), []);
  assert.deepEqual(q.paths({ type: "Record", id: "r1" }, { type: "Record", id: "r3" }, { linkTypes: [] }), []);
  // r1 -> c1 <- r3 is the only route via collections.
  assert.equal(q.paths({ type: "Record", id: "r1" }, { type: "Record", id: "r3" }, { linkTypes: ["inCollection"] }).length, 1);
  const link = s.listLinks({ linkType: "inCollection", sourceId: "r3" })[0];
  assert.equal(s.unlink(link.id), true);
  assert.deepEqual(q.paths({ type: "Record", id: "r1" }, { type: "Record", id: "r3" }, { linkTypes: ["inCollection"] }), []);
  s.deleteObject("Source", "s1");
  assert.deepEqual(q.neighbours("Record", "r1", { linkTypes: ["fromSource"] }), []);
});

test("search: the id pseudo-property supports in, prefix, range and exists filters", () => {
  const { q } = build();
  assert.deepEqual(ids(q.search("Record", { filters: [{ property: "id", op: "in", value: ["r2", "r4", "zz"] }] }).items), ["r2", "r4"]);
  assert.deepEqual(ids(q.search("Record", { filters: [{ property: "id", op: "gt", value: "r2" }] }).items), ["r3", "r4"]);
  assert.deepEqual(ids(q.search("Record", { filters: [{ property: "id", op: "prefix", value: "r" }, { property: "id", op: "exists" }] }).items), ["r1", "r2", "r3", "r4"]);
  assert.deepEqual(ids(q.search("Record", { filters: [{ property: "id", op: "exists", value: false }] }).items), []);
});

test("search: rejects non-object options, sort and filter entries with a clear error", () => {
  const { q } = build();
  assert.throws(() => q.search("Record", "x" as never), /options must be an object/);
  assert.throws(() => q.search("Record", [] as never), /options must be an object/);
  assert.throws(() => q.search("Record", { sort: "price" as never }), /sort must be an object/);
  assert.throws(() => q.search("Record", { sort: [] as never }), /sort must be an object/);
  assert.throws(() => q.search("Record", { filters: [[] as never] }), /Filter must be an object/);
});

test("sorting a json property with mixed scalar types ranks numbers, then strings", () => {
  const { q, s } = build() as any;
  s.createObject("Record", { id: "m1", meta: "5" });
  s.createObject("Record", { id: "m2", meta: 10 });
  s.createObject("Record", { id: "m3", meta: 2 });
  s.createObject("Record", { id: "m4", meta: "10" });
  const ids = q.search("Record", { filters: [{ property: "id", op: "prefix", value: "m" }], sort: { property: "meta" } }).items.map((o: any) => o.id);
  assert.deepEqual(ids, ["m3", "m2", "m4", "m1"]);
});

test("search: a property named like a prototype member is absent, not inherited, on objects that lack it", () => {
  const r = new OntologyRegistry({ now: fixedNow });
  r.registerObjectType({ name: "Odd", version: 1, primaryKey: "id", properties: { id: { type: "string" }, constructor: { type: "string" } } });
  const s = new OntologyStore(r, { now: fixedNow });
  s.createObject("Odd", { id: "a" });
  s.createObject("Odd", { id: "b", constructor: "x" });
  const q = new OntologyQuery(r, s);
  const ids = (filters: never[]) => q.search("Odd", { filters, sort: { property: "id" } }).items.map((o: { id: string }) => o.id);
  assert.deepEqual(ids([{ property: "constructor", op: "exists" }] as never), ["b"]);
  assert.deepEqual(ids([{ property: "constructor", op: "exists", value: false }] as never), ["a"]);
  assert.deepEqual(ids([{ property: "constructor", op: "eq", value: null }] as never), ["a"]);
});
