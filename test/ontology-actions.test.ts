import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OntologyRegistry } from "../src/ontology/registry.ts";
import { OntologyStore } from "../src/ontology/store.ts";
import { AuditLog, GENESIS_HASH, canonicalJson, verifyChain } from "../src/ontology/audit.ts";
import { ActionExecutor, evaluatePolicies } from "../src/ontology/actions.ts";

const fixedNow = () => new Date("2026-12-20T12:00:00.000Z");
let seq = 0;
const newId = () => `a${String(++seq).padStart(4, "0")}`;

function setup(auditFile?: string) {
  const r = new OntologyRegistry({ now: fixedNow });
  r.registerObjectType({
    name: "HarvestJob",
    version: 1,
    primaryKey: "id",
    properties: {
      id: { type: "string" },
      owner: { type: "string", required: true },
      region: { type: "string" },
      status: { type: "string", defaultValue: "queued" },
      priority: { type: "number", defaultValue: 1 },
      note: { type: "string" },
      cancelledAt: { type: "datetime" },
    },
  });
  r.registerAction({
    name: "cancelJob",
    version: 1,
    objectType: "HarvestJob",
    parameters: { reason: { type: "string", required: true }, at: { type: "datetime" } },
    edits: { status: { value: "cancelled" }, note: { param: "reason" }, cancelledAt: { param: "at" } },
    preConditions: [{ description: "job must not be finished", check: (o) => o.status !== "done" && o.status !== "cancelled" }],
    policies: [
      { role: "admin" },
      // Row level: an owner may cancel only their own jobs.
      { role: "collector", condition: ({ actor, object }) => object?.owner === actor },
      // ABAC deny: suspended accounts are refused whatever their role.
      { attribute: "suspended", allowed: false, description: "account suspended" },
    ],
  });
  r.registerAction({
    name: "setPriority",
    version: 1,
    objectType: "HarvestJob",
    parameters: { priority: { type: "number", required: true } },
    apply: (o, p) => ({ priority: Math.min(10, Number(p.priority)), ...(p.priority > 5 ? { note: `urgent:${o.region}` } : {}) }),
    policies: [{ attribute: "team", attributeEquals: "ops", columns: ["priority"] }],
  });
  r.registerAction({
    name: "queueJob",
    version: 1,
    objectType: "HarvestJob",
    kind: "create",
    parameters: { id: { type: "string", required: true }, owner: { type: "string", required: true }, region: { type: "string" } },
    edits: { id: { param: "id" }, owner: { param: "owner" }, region: { param: "region" } },
    policies: [{ role: "collector", condition: ({ actor, object }) => object?.owner === actor }],
  });
  r.registerAction({ name: "purgeJob", version: 1, objectType: "HarvestJob", kind: "delete", parameters: {}, policies: [{ role: "admin" }] });
  r.registerAction({ name: "noPolicy", version: 1, objectType: "HarvestJob", parameters: {}, edits: { status: { value: "x" } } });
  const store = new OntologyStore(r, { now: fixedNow, newId });
  store.createObject("HarvestJob", { id: "j1", owner: "u1", region: "msk" });
  store.createObject("HarvestJob", { id: "j2", owner: "u2", region: "spb", status: "done" });
  const audit = new AuditLog({ now: fixedNow, newId, file: auditFile });
  return { r, store, audit, ex: new ActionExecutor(r, store, audit) };
}

const admin = { id: "root", roles: ["admin"] };
const u1 = { id: "u1", roles: ["collector"] };

test("registerAction validates kind, edits, policies and create primary key", () => {
  const { r } = setup();
  const base = { version: 1, objectType: "HarvestJob", parameters: { n: { type: "number" as const } } };
  assert.throws(() => r.registerAction({ ...base, name: "a1", kind: "move" as any }), /unknown kind/);
  assert.throws(() => r.registerAction({ ...base, name: "a2", edits: { nope: { value: 1 } } }), /unknown property 'nope'/);
  assert.throws(() => r.registerAction({ ...base, name: "a3", edits: { note: { param: "missing" } } }), /undeclared parameter/);
  assert.throws(() => r.registerAction({ ...base, name: "a4", edits: { note: { param: "n" } } }), /is number but 'note' is string/);
  assert.throws(() => r.registerAction({ ...base, name: "a5", edits: { id: { value: "x" } } }), /primary key/);
  assert.throws(() => r.registerAction({ ...base, name: "a6", edits: { owner: { value: null } } }), /required property 'owner'/);
  assert.throws(() => r.registerAction({ ...base, name: "a7", kind: "create", edits: { owner: { value: "u" } } }), /must set primary key/);
  assert.throws(() => r.registerAction({ ...base, name: "a8", kind: "delete", edits: { note: { value: "x" } } }), /cannot edit/);
  assert.throws(() => r.registerAction({ ...base, name: "a9", policies: [{ columns: ["ghost"] }] }), /unknown column 'ghost'/);
  assert.throws(() => r.registerAction({ ...base, name: "b1", policies: [{ attributeEquals: 1 }] }), /needs an attribute/);
  assert.throws(() => r.registerAction({ ...base, name: "b2", preConditions: [42 as any] }), /pre-condition 1/);
});

test("evaluatePolicies: deny by default, deny wins, columns union", () => {
  assert.equal(evaluatePolicies(undefined, admin, {}).allowed, false);
  assert.equal(evaluatePolicies([{ role: "x" }], admin, {}).allowed, false);
  assert.equal(evaluatePolicies([{ role: "admin" }, { role: "admin", allowed: false }], admin, {}).allowed, false);
  const d = evaluatePolicies([{ role: "admin", columns: ["a"] }, { role: "admin", columns: ["b"] }], admin, {});
  assert.deepEqual([...d.columns!].sort(), ["a", "b"]);
  assert.equal(evaluatePolicies([{ role: "admin", columns: ["a"] }, { role: "admin" }], admin, {}).columns, null);
  // An inherited Object.prototype name is not an actor attribute.
  assert.equal(evaluatePolicies([{ attribute: "constructor" }], admin, {}).allowed, false);
  assert.equal(evaluatePolicies([{ attribute: "constructor" }], { id: "a", attributes: { constructor: "x" } }, {}).allowed, true);
  // A throwing condition never grants.
  assert.equal(evaluatePolicies([{ condition: () => { throw new Error("boom"); } }], admin, {}).allowed, false);
});

test("dry-run returns the planned change and commits nothing", () => {
  const { store, audit, ex } = setup();
  const res = ex.execute("cancelJob", u1, { objectId: "j1", params: { reason: "dup", at: new Date("2026-12-20T13:00:00Z") } }, { dryRun: true });
  assert.equal(res.ok, true);
  assert.equal(res.status, "planned");
  assert.equal(res.dryRun, true);
  assert.deepEqual(res.changedFields, ["cancelledAt", "note", "status"]);
  assert.equal(res.after!.status, "cancelled");
  assert.equal(res.after!.cancelledAt, "2026-12-20T13:00:00.000Z");
  assert.equal(store.getObject("HarvestJob", "j1")!.properties.status, "queued");
  assert.equal(audit.length, 0);
});

test("applied action updates the store and writes a chained audit entry", () => {
  const { store, audit, ex } = setup();
  const res = ex.execute("cancelJob", u1, { objectId: "j1", params: { reason: "dup" } });
  assert.equal(res.status, "applied");
  assert.equal(store.getObject("HarvestJob", "j1")!.properties.status, "cancelled");
  assert.equal(store.getObject("HarvestJob", "j1")!.properties.note, "dup");
  const [e] = audit.entries();
  assert.equal(e.seq, 1);
  assert.equal(e.outcome, "applied");
  assert.equal(e.previousHash, GENESIS_HASH);
  assert.equal((e.changes!.before as any).status, "queued");
  assert.equal((e.changes!.after as any).status, "cancelled");
  // Second run fails its pre-condition and is logged as rejected, chained to the first.
  const again = ex.execute("cancelJob", u1, { objectId: "j1", params: { reason: "dup" } });
  assert.equal(again.status, "precondition_failed");
  assert.match(again.errors[0], /must not be finished/);
  const e2 = audit.entries()[1];
  assert.equal(e2.outcome, "rejected");
  assert.equal(e2.previousHash, e.hash);
  assert.equal(audit.verify().valid, true);
});

test("policy denials: role, row level, ABAC deny, deny-by-default; all audited", () => {
  const { store, audit, ex } = setup();
  assert.equal(ex.execute("cancelJob", { id: "u3", roles: ["viewer"] }, { objectId: "j1", params: { reason: "x" } }).status, "denied");
  // Row level: collector u1 cannot cancel u2's job.
  assert.equal(ex.execute("cancelJob", u1, { objectId: "j2", params: { reason: "x" } }).status, "denied");
  // ABAC deny wins over admin role.
  const sus = ex.execute("cancelJob", { id: "root", roles: ["admin"], attributes: { suspended: true } }, { objectId: "j1", params: { reason: "x" } });
  assert.equal(sus.status, "denied");
  assert.deepEqual(sus.errors, ["account suspended"]);
  assert.equal(ex.execute("noPolicy", admin, { objectId: "j1" }).status, "denied");
  assert.equal(ex.execute("cancelJob", { id: "" } as any, { objectId: "j1", params: { reason: "x" } }).status, "denied");
  assert.equal(store.getObject("HarvestJob", "j1")!.properties.status, "queued");
  assert.equal(audit.length, 5);
  assert.ok(audit.entries().every((e) => e.outcome === "denied" && e.reason));
});

test("column-level policy limits which properties an action may write", () => {
  const { store, ex } = setup();
  const ops = { id: "o1", attributes: { team: "ops" } };
  assert.equal(ex.execute("setPriority", { id: "o2", attributes: { team: "sales" } }, { objectId: "j1", params: { priority: 3 } }).status, "denied");
  assert.equal(ex.execute("setPriority", ops, { objectId: "j1", params: { priority: 3 } }).status, "applied");
  assert.equal(store.getObject("HarvestJob", "j1")!.properties.priority, 3);
  // priority > 5 also writes note, which the policy does not allow.
  const res = ex.execute("setPriority", ops, { objectId: "j1", params: { priority: 9 } });
  assert.equal(res.status, "denied");
  assert.match(res.errors[0], /not allowed to write: note/);
  assert.equal(store.getObject("HarvestJob", "j1")!.properties.priority, 3);
});

test("parameter validation, missing objects and unknown actions", () => {
  const { ex } = setup();
  assert.equal(ex.execute("cancelJob", admin, { objectId: "j1", params: {} }).status, "invalid");
  assert.equal(ex.execute("cancelJob", admin, { objectId: "j1", params: { reason: 5 } }).status, "invalid");
  assert.equal(ex.execute("cancelJob", admin, { objectId: "j1", params: { reason: "x", extra: 1 } }).status, "invalid");
  assert.equal(ex.execute("cancelJob", admin, { params: { reason: "x" } }).status, "invalid");
  assert.equal(ex.execute("cancelJob", admin, { objectId: "zz", params: { reason: "x" } }).status, "not_found");
  assert.equal(ex.execute("nope", admin, {}).status, "not_found");
});

test("create and delete actions", () => {
  const { store, audit, ex } = setup();
  // Row-level condition on create sees the object to be created.
  assert.equal(ex.execute("queueJob", u1, { params: { id: "j3", owner: "u2" } }).status, "denied");
  const made = ex.execute("queueJob", u1, { params: { id: "j3", owner: "u1", region: "kzn" } });
  assert.equal(made.status, "applied");
  assert.equal(made.objectId, "j3");
  assert.equal(store.getObject("HarvestJob", "j3")!.properties.status, "queued");
  assert.equal(ex.execute("queueJob", u1, { params: { id: "j3", owner: "u1" } }).status, "invalid");
  assert.equal(ex.execute("purgeJob", u1, { objectId: "j3" }).status, "denied");
  const gone = ex.execute("purgeJob", admin, { objectId: "j3" });
  assert.equal(gone.status, "applied");
  assert.equal(gone.after, null);
  assert.equal(store.getObject("HarvestJob", "j3"), undefined);
  assert.equal(audit.verify().valid, true);
});

test("audit log entries are immutable and tampering breaks the chain", () => {
  const { audit, ex } = setup();
  ex.execute("cancelJob", u1, { objectId: "j1", params: { reason: "a" } });
  ex.execute("cancelJob", u1, { objectId: "j2", params: { reason: "b" } });
  const entries = audit.entries();
  assert.throws(() => { (entries[0] as any).actor = "evil"; }, TypeError);
  assert.throws(() => { (entries[0].parameters as any).reason = "evil"; }, TypeError);
  entries.pop();
  assert.equal(audit.length, 2);
  const copy = structuredClone(audit.entries());
  copy[0].actor = "evil";
  assert.deepEqual(verifyChain(copy), { valid: false, brokenAt: 1, error: "hash does not match entry contents" });
  const reordered = structuredClone(audit.entries()).reverse();
  assert.equal(verifyChain(reordered).valid, false);
  assert.equal(canonicalJson({ b: 1, a: [2, { d: 1, c: 2 }] }), '{"a":[2,{"c":2,"d":1}],"b":1}');
});

test("audit log file persists, reloads and refuses a tampered file", () => {
  const dir = mkdtempSync(join(tmpdir(), "onto-audit-"));
  try {
    const file = join(dir, "audit", "actions.jsonl");
    const first = setup(file);
    first.ex.execute("cancelJob", u1, { objectId: "j1", params: { reason: "a" } });
    first.ex.execute("purgeJob", u1, { objectId: "j1" });
    if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);
    const reopened = new AuditLog({ file, now: fixedNow, newId });
    assert.equal(reopened.length, 2);
    assert.equal(reopened.head(), first.audit.head());
    reopened.append({ actor: "x", actionName: "manual", objectType: "HarvestJob", objectId: "j1", parameters: {}, outcome: "rejected", reason: "test" });
    assert.equal(new AuditLog({ file }).verify().valid, true);
    const lines = readFileSync(file, "utf8").trim().split("\n");
    writeFileSync(file, `${lines[0].replace('"reason":"a"', '"reason":"z"')}\n${lines.slice(1).join("\n")}\n`);
    assert.throws(() => new AuditLog({ file }), /failed verification at entry 1/);
    writeFileSync(file, `${lines[1]}\n`);
    assert.throws(() => new AuditLog({ file }), /failed verification at entry 1/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("audit log recovers from a torn trailing write without losing acknowledged entries", () => {
  const dir = mkdtempSync(join(tmpdir(), "onto-audit-torn-"));
  try {
    const file = join(dir, "actions.jsonl");
    const first = setup(file);
    first.ex.execute("cancelJob", u1, { objectId: "j1", params: { reason: "a" } });
    const head = first.audit.head();
    writeFileSync(file, `${readFileSync(file, "utf8")}{"seq":2,"actor":"x`);
    const reopened = new AuditLog({ file });
    assert.equal(reopened.length, 1);
    assert.equal(reopened.head(), head);
    reopened.append({ actor: "x", actionName: "manual", objectType: "HarvestJob", objectId: "j1", parameters: {}, outcome: "rejected", reason: "t" });
    const again = new AuditLog({ file });
    assert.equal(again.length, 2);
    assert.equal(again.verify().valid, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("create applies defaults for properties named like Object.prototype members", () => {
  const r = new OntologyRegistry({ now: fixedNow });
  r.registerObjectType({
    name: "Odd",
    version: 1,
    primaryKey: "id",
    properties: { id: { type: "string" }, toString: { type: "string", defaultValue: "dflt" } },
  });
  r.registerAction({
    name: "makeOdd",
    version: 1,
    objectType: "Odd",
    kind: "create",
    parameters: { id: { type: "string", required: true } },
    edits: { id: { param: "id" } },
    policies: [{ role: "admin" }],
  });
  const store = new OntologyStore(r, { now: fixedNow, newId });
  const ex = new ActionExecutor(r, store, new AuditLog({ now: fixedNow, newId }));
  const res = ex.execute("makeOdd", admin, { params: { id: "o1" } });
  assert.equal(res.status, "applied");
  assert.equal(store.getObject("Odd", "o1")?.properties.toString, "dflt");
});

test("update detects changes to a property named like an Object.prototype member", () => {
  const r = new OntologyRegistry({ now: fixedNow });
  r.registerObjectType({
    name: "Odd2",
    version: 1,
    primaryKey: "id",
    properties: { id: { type: "string" }, constructor: { type: "string" }, tag: { type: "string" } },
  });
  r.registerAction({
    name: "touchTag",
    version: 1,
    objectType: "Odd2",
    parameters: { tag: { type: "string", required: true } },
    edits: { tag: { param: "tag" } },
    policies: [{ role: "admin" }],
  });
  r.registerAction({
    name: "setCtor",
    version: 1,
    objectType: "Odd2",
    parameters: { v: { type: "string", required: true } },
    edits: { constructor: { param: "v" } },
    policies: [{ role: "admin" }],
  });
  const store = new OntologyStore(r, { now: fixedNow, newId });
  store.createObject("Odd2", { id: "o1", tag: "a" });
  const ex = new ActionExecutor(r, store, new AuditLog({ now: fixedNow, newId }));
  // An unrelated edit must not report the inherited 'constructor' as changed.
  const t = ex.execute("touchTag", admin, { objectId: "o1", params: { tag: "b" } }, { dryRun: true });
  assert.deepEqual(t.changedFields, ["tag"]);
  // A real edit of the declared 'constructor' property is detected and applied.
  const c = ex.execute("setCtor", admin, { objectId: "o1", params: { v: "x" } });
  assert.equal(c.status, "applied");
  assert.deepEqual(c.changedFields, ["constructor"]);
  assert.equal(store.getObject("Odd2", "o1")?.properties.constructor, "x");
});

test("apply hook misuse, throwing pre-conditions and column-restricted deletes are rejected and audited", () => {
  const { r, store, audit, ex } = setup();
  const common = { version: 1, objectType: "HarvestJob", parameters: {}, policies: [{ role: "admin" }] };
  r.registerAction({ ...common, name: "applyNull", apply: () => null as any });
  r.registerAction({ ...common, name: "applyArray", apply: () => [] as any });
  r.registerAction({ ...common, name: "applyUnknown", apply: () => ({ ghost: 1 }) });
  r.registerAction({ ...common, name: "applyPk", apply: () => ({ id: "other" }) });
  r.registerAction({ ...common, name: "throwingPre", edits: { note: { value: "x" } }, preConditions: [() => { throw new Error("boom"); }] });
  r.registerAction({ ...common, name: "falsyPre", edits: { note: { value: "x" } }, preConditions: [(() => 1) as any] });
  r.registerAction({ ...common, name: "colDelete", kind: "delete", policies: [{ role: "admin", columns: ["note"] }] });

  for (const name of ["applyNull", "applyArray"]) {
    const res = ex.execute(name, admin, { objectId: "j1" });
    assert.equal(res.status, "invalid");
    assert.match(res.errors[0], /apply must return an object/);
  }
  assert.match(ex.execute("applyUnknown", admin, { objectId: "j1" }).errors[0], /unknown property 'ghost'/);
  assert.match(ex.execute("applyPk", admin, { objectId: "j1" }).errors[0], /cannot change primary key/);
  const thrown = ex.execute("throwingPre", admin, { objectId: "j1" });
  assert.equal(thrown.status, "precondition_failed");
  assert.match(thrown.errors[0], /threw: boom/);
  // Only a strict `true` satisfies a pre-condition.
  assert.equal(ex.execute("falsyPre", admin, { objectId: "j1" }).status, "precondition_failed");
  const del = ex.execute("colDelete", admin, { objectId: "j1" });
  assert.equal(del.status, "denied");
  assert.match(del.errors[0], /cannot delete/);

  assert.ok(store.getObject("HarvestJob", "j1"));
  assert.equal(store.getObject("HarvestJob", "j1")!.properties.note, undefined);
  assert.equal(audit.length, 7);
  assert.ok(audit.entries().every((e) => e.outcome !== "applied"));
  assert.equal(audit.verify().valid, true);
});

test("missing actor, throwing/mutating policy conditions and no-op updates", () => {
  const { r, store, audit, ex } = setup();
  // An actor without an id is denied and still audited.
  const noActor = ex.execute("cancelJob", { id: "" } as any, { objectId: "j1", params: { reason: "x" } });
  assert.equal(noActor.status, "denied");
  assert.match(noActor.errors[0], /actor id is required/);
  assert.equal(audit.verify().valid, true);

  // A condition that throws never grants access; one that mutates its input cannot alter the stored object.
  r.registerAction({
    name: "boom",
    version: 1,
    objectType: "HarvestJob",
    parameters: {},
    edits: { note: { value: "n" } },
    policies: [{ condition: () => { throw new Error("bad"); } }],
  });
  assert.equal(ex.execute("boom", admin, { objectId: "j1" }).status, "denied");
  r.registerAction({
    name: "sneaky",
    version: 1,
    objectType: "HarvestJob",
    parameters: {},
    edits: { note: { value: "n" } },
    policies: [{ condition: ({ object }) => { (object as any).owner = "evil"; return true; } }],
  });
  assert.equal(ex.execute("sneaky", admin, { objectId: "j1" }).status, "applied");
  assert.equal(store.getObject("HarvestJob", "j1")!.properties.owner, "u1");

  // Setting a property to its current value is a no-op: nothing changed, still applied and audited.
  const before = audit.entries().length;
  const noop = ex.execute("sneaky", admin, { objectId: "j1" });
  assert.equal(noop.status, "applied");
  assert.deepEqual(noop.changedFields, []);
  assert.equal(audit.entries().length, before + 1);
});

test("a null request or options is treated as empty instead of throwing", () => {
  const { audit, ex } = setup();
  const res = ex.execute("cancelJob", u1, null as any, null as any);
  assert.equal(res.ok, false);
  assert.equal(res.status, "invalid");
  assert.deepEqual(res.errors, ["Missing required property 'reason'"]);
  assert.equal(audit.entries().length, 1);
  assert.equal(ex.plan("cancelJob", u1, null as any).status, "invalid");
});

test("evaluatePolicies: a string roles value does not match by substring", () => {
  const policies = [{ role: "admin", allowed: true }];
  assert.equal(evaluatePolicies(policies, { id: "u", roles: "superadmin" as any }, {}).allowed, false);
  assert.equal(evaluatePolicies(policies, { id: "u", roles: ["admin"] }, {}).allowed, true);
});

test("an action editing a property to null clears an optional one; clearing a required one is refused at registration", () => {
  const { r, store, audit, ex } = setup();
  r.registerAction({
    name: "clearNote",
    version: 1,
    objectType: "HarvestJob",
    parameters: {},
    edits: { note: { value: null } },
    policies: [{ role: "admin" }],
  });
  assert.throws(
    () => r.registerAction({ name: "clearOwner", version: 1, objectType: "HarvestJob", parameters: {}, edits: { owner: { value: null } }, policies: [{ role: "admin" }] }),
    /cannot clear required property 'owner'/,
  );
  store.updateObject("HarvestJob", "j1", { note: "hello" });
  const cleared = ex.execute("clearNote", admin, { objectId: "j1" });
  assert.equal(cleared.status, "applied");
  assert.deepEqual(cleared.changedFields, ["note"]);
  assert.equal(Object.hasOwn(store.getObject("HarvestJob", "j1")!.properties, "note"), false);
  assert.equal(audit.entries().at(-1)!.outcome, "applied");
  assert.equal(audit.verify().valid, true);
});

test("precondition and validation failures are audited as rejected with a reason and leave the store untouched", () => {
  const { store, audit, ex } = setup();
  const before = JSON.stringify(store.getObject("HarvestJob", "j2")!.properties);
  const pre = ex.execute("cancelJob", admin, { objectId: "j2", params: { reason: "late" } });
  assert.equal(pre.status, "precondition_failed");
  assert.equal(pre.ok, false);
  assert.equal(pre.dryRun, false);
  const bad = ex.execute("cancelJob", admin, { objectId: "j1", params: {} });
  assert.equal(bad.status, "invalid");
  const missing = ex.execute("cancelJob", admin, { objectId: "nope", params: { reason: "x" } });
  assert.equal(missing.status, "not_found");
  assert.equal(JSON.stringify(store.getObject("HarvestJob", "j2")!.properties), before);
  assert.equal(store.getObject("HarvestJob", "j1")!.properties.status, "queued");
  const entries = audit.entries();
  assert.equal(entries.length, 3);
  assert.ok(entries.every((e) => e.outcome === "rejected" && e.reason && !e.changes));
  assert.match(entries[0].reason!, /job must not be finished failed/);
  assert.equal(audit.verify().valid, true);
});

test("re-saving a json property with reordered keys is not a change", () => {
  const r = new OntologyRegistry({ now: fixedNow });
  r.registerObjectType({ name: "Doc", version: 1, primaryKey: "id", properties: { id: { type: "string" }, meta: { type: "json" } } });
  r.registerAction({ name: "setMeta", version: 1, objectType: "Doc", parameters: { meta: { type: "json" } }, edits: { meta: { param: "meta" } }, policies: [{ role: "admin" }] });
  const store = new OntologyStore(r, { now: fixedNow, newId });
  store.createObject("Doc", { id: "d1", meta: { a: 1, b: { x: 1, y: 2 } } });
  const ex = new ActionExecutor(r, store, new AuditLog({ now: fixedNow }));
  const same = ex.execute("setMeta", { id: "u", roles: ["admin"] }, { objectId: "d1", params: { meta: { b: { y: 2, x: 1 }, a: 1 } } }, { dryRun: true });
  assert.equal(same.ok, true);
  assert.deepEqual(same.changedFields, []);
  const diff = ex.execute("setMeta", { id: "u", roles: ["admin"] }, { objectId: "d1", params: { meta: { a: 2, b: { x: 1, y: 2 } } } }, { dryRun: true });
  assert.deepEqual(diff.changedFields, ["meta"]);
});

test("the same datetime instant written in another ISO form is not a change", () => {
  const { store, audit, ex } = setup();
  store.updateObject("HarvestJob", "j1", { cancelledAt: "2026-12-20T13:00:00.000Z" });
  const res = ex.execute("cancelJob", admin, { objectId: "j1", params: { reason: "dup", at: "2026-12-20T13:00:00Z" } }, { dryRun: true });
  assert.equal(res.ok, true);
  assert.equal(res.changedFields.includes("cancelledAt"), false);
  assert.equal(res.after!.cancelledAt, "2026-12-20T13:00:00.000Z");
  assert.equal(audit.entries().length, 0);
});

test("a datetime default applied on create is stored in canonical ISO form", () => {
  const r = new OntologyRegistry({ now: fixedNow });
  r.registerObjectType({
    name: "Stamp",
    version: 1,
    primaryKey: "id",
    properties: { id: { type: "string" }, at: { type: "datetime", defaultValue: "2026-12-20T15:00:00+03:00" } },
  });
  r.registerAction({
    name: "makeStamp",
    version: 1,
    objectType: "Stamp",
    kind: "create",
    parameters: { id: { type: "string", required: true } },
    edits: { id: { param: "id" } },
    policies: [{ role: "admin" }],
  });
  const store = new OntologyStore(r, { now: fixedNow });
  const ex = new ActionExecutor(r, store, new AuditLog({ now: fixedNow }));
  const res = ex.execute("makeStamp", { id: "u", roles: ["admin"] }, { params: { id: "s1" } }, { dryRun: true });
  assert.equal(res.ok, true);
  assert.equal(res.after!.at, "2026-12-20T12:00:00.000Z");
});

test("evaluatePolicies: attribute rules need truthiness or exact equality, rules AND their criteria, deny reasons surface", () => {
  const u = (attributes: Record<string, unknown>, roles: string[] = ["admin"]) => ({ id: "u", roles, attributes: attributes as any });
  // bare attribute: any falsy value does not match
  for (const v of [0, "", false, null]) assert.equal(evaluatePolicies([{ attribute: "a" }], u({ a: v }), {}).allowed, false);
  assert.equal(evaluatePolicies([{ attribute: "a" }], u({ a: 1 }), {}).allowed, true);
  // attributeEquals is strict: a falsy expected value can match, a coerced one cannot
  assert.equal(evaluatePolicies([{ attribute: "a", attributeEquals: false }], u({ a: false }), {}).allowed, true);
  assert.equal(evaluatePolicies([{ attribute: "a", attributeEquals: 0 }], u({ a: "0" }), {}).allowed, false);
  assert.equal(evaluatePolicies([{ attribute: "a", attributeEquals: 0 }], u({}), {}).allowed, false);
  // role, attribute and condition must all hold
  const rule = { role: "admin", attribute: "team", attributeEquals: "ops", condition: (c: any) => c.object.open === true };
  assert.equal(evaluatePolicies([rule], u({ team: "ops" }), { open: true }).allowed, true);
  assert.equal(evaluatePolicies([rule], u({ team: "ops" }), { open: false }).allowed, false);
  assert.equal(evaluatePolicies([rule], u({ team: "dev" }), { open: true }).allowed, false);
  assert.equal(evaluatePolicies([rule], u({ team: "ops" }, ["viewer"]), { open: true }).allowed, false);
  // deny reasons: custom description, else the default
  assert.equal(evaluatePolicies([{ allowed: false, description: "frozen" }], u({}), {}).reason, "frozen");
  assert.equal(evaluatePolicies([{ allowed: false }], u({}), {}).reason, "denied by policy");
});

test("column-restricted create may only set allowed columns (defaults count as writes); an unrestricted allow lifts the limit", () => {
  const { r, store, audit, ex } = setup();
  const base = { version: 1, objectType: "HarvestJob", kind: "create" as const, parameters: { id: { type: "string" as const, required: true }, owner: { type: "string" as const, required: true }, note: { type: "string" as const } }, edits: { id: { param: "id" }, owner: { param: "owner" }, note: { param: "note" } } };
  // Defaults (status, priority) are written on create, so a narrow column list must cover them.
  r.registerAction({ ...base, name: "narrowCreate", policies: [{ role: "admin", columns: ["id", "owner"] }] });
  r.registerAction({ ...base, name: "fullColsCreate", policies: [{ role: "admin", columns: ["id", "owner", "note", "status", "priority"] }] });
  r.registerAction({ ...base, name: "mixedCreate", policies: [{ role: "admin", columns: ["id"] }, { role: "admin" }] });

  const narrow = ex.execute("narrowCreate", admin, { params: { id: "c1", owner: "u1" } });
  assert.equal(narrow.status, "denied");
  assert.match(narrow.errors[0], /not allowed to write: priority, status/);
  assert.equal(store.getObject("HarvestJob", "c1"), undefined);

  assert.equal(ex.execute("fullColsCreate", admin, { params: { id: "c2", owner: "u1", note: "n" } }).status, "applied");
  assert.equal(ex.execute("mixedCreate", admin, { params: { id: "c3", owner: "u1" } }).status, "applied");
  assert.ok(store.getObject("HarvestJob", "c3"));
  assert.equal(audit.entries().filter((e) => e.outcome === "denied").length, 1);
  assert.equal(audit.verify().valid, true);
});

test("execute: non-object params are rejected as invalid, and a string roles value or null attributes never throw or grant access", () => {
  const r = new OntologyRegistry({ now: fixedNow });
  r.registerObjectType({ name: "J", version: 1, primaryKey: "id", properties: { id: { type: "string" }, n: { type: "string" } } });
  r.registerAction({ name: "a", version: 1, objectType: "J", parameters: { x: { type: "string" } }, edits: { n: { param: "x" } }, policies: [{ role: "admin" }] });
  const s = new OntologyStore(r);
  s.createObject("J", { id: "1" });
  const ex = new ActionExecutor(r, s, new AuditLog());
  const admin = { id: "u", roles: ["admin"] };
  for (const params of ["str", 5, [], true] as any[]) {
    assert.equal(ex.execute("a", admin, { objectId: "1", params }).status, "invalid");
  }
  // 'admin' as a bare string must not match via substring semantics.
  assert.equal(ex.execute("a", { id: "u", roles: "admin" as any }, { objectId: "1", params: { x: "a" } }).status, "denied");
  assert.equal(ex.execute("a", { ...admin, attributes: null as any }, { objectId: "1", params: { x: "a" } }).status, "applied");
  assert.equal(s.getObject("J", "1")!.properties.n, "a");
});

test("create over an existing id is denied (not 'already exists') for an unauthorised actor, so existence is not leaked", () => {
  const { store, audit, ex } = setup();
  const other = { id: "u9", roles: ["collector"] };
  // j1 exists: a collector creating it for someone else is denied by policy, revealing nothing.
  const denied = ex.execute("queueJob", other, { params: { id: "j1", owner: "u1" } });
  assert.equal(denied.status, "denied");
  assert.doesNotMatch(denied.errors.join(";"), /already exists/);
  // An authorised actor does learn it, in a dry run too, and nothing changes.
  const dry = ex.execute("queueJob", { id: "u1", roles: ["collector"] }, { params: { id: "j1", owner: "u1" } }, { dryRun: true });
  assert.equal(dry.status, "invalid");
  assert.match(dry.errors[0], /already exists/);
  assert.equal(store.getObject("HarvestJob", "j1")!.properties.region, "msk");
  assert.equal(audit.entries().length, 1); // only the real (denied) attempt was logged
  assert.equal(audit.verify().valid, true);
});

test("an attempt whose params cannot be serialised is rejected and still audited, not thrown", () => {
  const { ex, audit } = setup();
  const circular: any = {};
  circular.self = circular;
  const res = ex.execute("cancelJob", { id: "root", roles: ["admin"] }, { objectId: "nope", params: { reason: circular } });
  assert.equal(res.ok, false);
  assert.equal(audit.length, 1);
  assert.deepEqual(audit.entries()[0].parameters, { unserialisableParameters: true });
  assert.ok(audit.verify().valid);
});

test("hostile params (__proto__ key, invalid Date) are rejected and audited without changing the object", () => {
  const { ex, store, audit } = setup();
  const admin = { id: "root", roles: ["admin"] };
  const before = JSON.stringify(store.getObject("HarvestJob", "j1")!.properties);
  const proto = ex.execute("cancelJob", admin, { objectId: "j1", params: JSON.parse('{"__proto__":{"polluted":1},"reason":"r"}') });
  assert.equal(proto.ok, false);
  assert.equal(proto.status, "invalid");
  const badDate = ex.execute("cancelJob", admin, { objectId: "j1", params: { reason: "r", at: new Date(NaN) } });
  assert.equal(badDate.ok, false);
  assert.equal(badDate.status, "invalid");
  assert.equal(({} as any).polluted, undefined);
  assert.equal(JSON.stringify(store.getObject("HarvestJob", "j1")!.properties), before);
  assert.equal(audit.length, 2);
  assert.ok(audit.entries().every((e) => e.outcome === "rejected"));
  assert.ok(audit.verify().valid);
});
