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
  assert.throws(() => r.registerAction({ ...base, name: "a3b", edits: { note: { param: "constructor" } } }), /undeclared parameter/);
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
  // An inherited prototype member must not satisfy an ABAC attribute rule.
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

test("null request and options are treated as omitted instead of throwing", () => {
  const { store, ex } = setup();
  const res = ex.execute("purgeJob", admin, null as any, null as any);
  assert.equal(res.ok, false);
  assert.equal(res.status, "invalid");
  assert.match(res.errors.join(), /objectId is required/);
  assert.equal(ex.plan("purgeJob", admin, null as any).status, "invalid");
  assert.equal(store.getObject("HarvestJob", "j1")?.id, "j1");
  assert.equal(ex.execute("purgeJob", admin, { objectId: "j1" }, null as any).status, "applied");
});

test("pre-conditions, apply misuse and duplicate creates are rejected and audited", () => {
  const { r, store, audit, ex } = setup();
  const base = { version: 1, objectType: "HarvestJob", parameters: {}, policies: [{ role: "admin" }] };
  r.registerAction({ ...base, name: "throws", preConditions: [() => { throw new Error("boom"); }], edits: { status: { value: "x" } } });
  r.registerAction({ ...base, name: "truthy", preConditions: [(() => 1) as any], edits: { status: { value: "x" } } });
  r.registerAction({ ...base, name: "badProp", apply: () => ({ nope: 1 }) as any });
  r.registerAction({ ...base, name: "protoProp", apply: () => ({ toString: 1 }) as any });
  r.registerAction({ ...base, name: "badKey", apply: () => ({ id: "other" }) });
  r.registerAction({ ...base, name: "notObject", apply: (() => [1]) as any });
  r.registerAction({ ...base, name: "dup", kind: "create", parameters: { id: { type: "string", required: true }, owner: { type: "string", required: true } }, edits: { id: { param: "id" }, owner: { param: "owner" } } });
  const before = store.getObject("HarvestJob", "j1")!.properties;

  const t = ex.execute("throws", admin, { objectId: "j1" });
  assert.equal(t.status, "precondition_failed");
  assert.match(t.errors[0], /pre-condition 1 threw: boom/);
  // Only a strict `true` passes a pre-condition.
  assert.equal(ex.execute("truthy", admin, { objectId: "j1" }).status, "precondition_failed");
  assert.match(ex.execute("badProp", admin, { objectId: "j1" }).errors[0], /unknown property 'nope'/);
  assert.match(ex.execute("protoProp", admin, { objectId: "j1" }).errors[0], /unknown property 'toString'/);
  assert.match(ex.execute("badKey", admin, { objectId: "j1" }).errors[0], /cannot change primary key/);
  assert.match(ex.execute("notObject", admin, { objectId: "j1" }).errors[0], /must return an object/);
  const d = ex.execute("dup", admin, { params: { id: "j1", owner: "u9" } });
  assert.equal(d.status, "invalid");
  assert.match(d.errors[0], /already exists/);

  assert.deepEqual(store.getObject("HarvestJob", "j1")!.properties, before);
  const entries = audit.entries();
  assert.equal(entries.length, 7);
  assert.ok(entries.every((e) => e.outcome === "rejected" && e.reason));
  assert.equal(verifyChain(entries).valid, true);
});

test("null from apply clears optional properties, is refused for required ones, and no-op updates change nothing", () => {
  const { r, store, audit, ex } = setup();
  const base = { version: 1, objectType: "HarvestJob", parameters: {}, policies: [{ role: "admin" }] };
  r.registerAction({ ...base, name: "clearRegion", apply: () => ({ region: null }) as any });
  r.registerAction({ ...base, name: "clearOwner", apply: () => ({ owner: null }) as any });
  r.registerAction({ ...base, name: "sameStatus", apply: (o) => ({ status: o!.status }) });

  const cleared = ex.execute("clearRegion", admin, { objectId: "j1" });
  assert.equal(cleared.status, "applied");
  assert.deepEqual(cleared.changedFields, ["region"]);
  assert.equal(store.getObject("HarvestJob", "j1")!.properties.region, undefined);

  const req = ex.execute("clearOwner", admin, { objectId: "j1" });
  assert.equal(req.ok, false);
  assert.equal(req.status, "invalid");
  assert.equal(store.getObject("HarvestJob", "j1")!.properties.owner, "u1");

  const rev = store.getObject("HarvestJob", "j1")!.revision;
  const noop = ex.execute("sameStatus", admin, { objectId: "j1" });
  assert.equal(noop.status, "applied");
  assert.deepEqual(noop.changedFields, []);
  assert.equal(store.getObject("HarvestJob", "j1")!.revision, rev);
  assert.equal(audit.entries().length, 3);
  assert.equal(verifyChain(audit.entries()).valid, true);
});

test("create fills defaults for properties named like Object.prototype members", () => {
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
  assert.equal(Object.hasOwn(store.getObject("Odd", "o1")!.properties, "toString"), true);
  assert.equal(store.getObject("Odd", "o1")!.properties.toString, "dflt");
});

test("ABAC attribute rules ignore inherited prototype members", () => {
  const { r, ex } = setup();
  r.registerAction({
    name: "guarded", version: 1, objectType: "HarvestJob", kind: "update", parameters: {},
    edits: { status: { value: "queued" } },
    policies: [{ role: "admin" }, { attribute: "constructor", allowed: false, description: "blocked" }],
  } as any);
  const res = ex.execute("guarded", { id: "u9", roles: ["admin"] }, { objectId: "j1" });
  assert.notEqual(res.status, "denied");
});

test("edit param sources ignore inherited prototype members of params", () => {
  const { r, ex, store } = setup() as any;
  r.registerAction({
    name: "noteJob", version: 1, objectType: "HarvestJob", kind: "update",
    parameters: { toString: { type: "string" } },
    edits: { note: { param: "toString" } },
    policies: [{ role: "admin" }],
  });
  const res = ex.execute("noteJob", { id: "u9", roles: ["admin"] }, { objectId: "j1", params: {} });
  assert.equal(res.status, "applied");
  assert.notEqual(typeof store.getObject("HarvestJob", "j1").properties.note, "function");
});
