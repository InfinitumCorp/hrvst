import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuditLog, GENESIS_HASH, canonicalJson, verifyChain } from "../src/ontology/audit.ts";

const now = () => new Date("2026-12-20T12:00:00.000Z");
let n = 0;
const newId = () => `id${++n}`;
const input = (over: Record<string, unknown> = {}) => ({
  actor: "u1",
  actionName: "act",
  objectType: "T",
  objectId: "o1",
  parameters: { a: 1 },
  outcome: "applied" as const,
  ...over,
});

test("canonicalJson: sorts keys, drops undefined properties, maps undefined/non-finite to null", () => {
  assert.equal(canonicalJson({ b: undefined, a: 1 }), '{"a":1}');
  assert.equal(canonicalJson(undefined), "null");
  assert.equal(canonicalJson(NaN), "null");
  assert.equal(canonicalJson([undefined, { z: 1, y: null }]), '[null,{"y":null,"z":1}]');
});

test("empty log: genesis head, valid chain; seq starts at 1 and links to genesis", () => {
  const log = new AuditLog({ now, newId });
  assert.equal(log.length, 0);
  assert.equal(log.head(), GENESIS_HASH);
  assert.deepEqual(log.verify(), { valid: true });
  const e = log.append(input());
  assert.equal(e.seq, 1);
  assert.equal(e.previousHash, GENESIS_HASH);
  assert.equal(log.head(), e.hash);
});

test("append snapshots and freezes input; entries() filters combine and returns a copy", () => {
  const log = new AuditLog({ now, newId });
  const params = { nested: { v: 1 } };
  const e = log.append(input({ parameters: params }));
  params.nested.v = 2;
  assert.equal(e.parameters.nested.v, 1);
  assert.throws(() => {
    (e.parameters.nested as any).v = 3;
  }, TypeError);
  log.append(input({ actor: "u2", objectId: "o2", actionName: "other" }));
  assert.equal(log.entries({ actor: "u2" }).length, 1);
  assert.equal(log.entries({ actor: "u1", objectId: "o2" }).length, 0);
  assert.equal(log.entries({ objectType: "T", actionName: "act" }).length, 1);
  log.entries().pop();
  assert.equal(log.length, 2);
  assert.equal(log.verify().valid, true);
});

test("verifyChain reports the first bad entry for non-objects, bad seq and bad links", () => {
  const log = new AuditLog({ now, newId });
  log.append(input());
  log.append(input());
  const good = structuredClone(log.entries());
  assert.equal(verifyChain([null as any]).error, "entry is not an object");
  const badSeq = structuredClone(good);
  badSeq[1].seq = 5;
  assert.deepEqual(verifyChain(badSeq), { valid: false, brokenAt: 2, error: "expected seq 2, found 5" });
  const badLink = structuredClone(good);
  badLink[1].previousHash = GENESIS_HASH;
  assert.equal(verifyChain(badLink).brokenAt, 2);
  assert.match(verifyChain(badLink).error!, /previousHash/);
  assert.equal(verifyChain(good.slice(1)).brokenAt, 1);
});

test("file: blank lines and CRLF are tolerated; a torn or non-JSON line is refused with its line number", () => {
  const dir = mkdtempSync(join(tmpdir(), "onto-audit2-"));
  try {
    const file = join(dir, "a.jsonl");
    const log = new AuditLog({ file, now, newId });
    log.append(input());
    log.append(input());
    const lines = readFileSync(file, "utf8").trim().split("\n");
    writeFileSync(file, `\n${lines[0]}\r\n\n${lines[1]}\r\n\n`);
    assert.equal(new AuditLog({ file }).length, 2);
    writeFileSync(file, `${lines[0]}\n${lines[1].slice(0, 20)}\n`);
    assert.throws(() => new AuditLog({ file }), /line 2 is not valid JSON/);
    writeFileSync(file, "null\n");
    assert.throws(() => new AuditLog({ file }), /failed verification at entry 1: entry is not an object/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("file: reopening continues the chain; edited, dropped or reordered lines are refused", () => {
  const dir = mkdtempSync(join(tmpdir(), "onto-audit3-"));
  try {
    const file = join(dir, "nested", "a.jsonl");
    const first = new AuditLog({ file, now, newId });
    first.append(input());
    first.append(input({ objectId: "o2" }));
    const reopened = new AuditLog({ file, now, newId });
    assert.equal(reopened.head(), first.head());
    const third = reopened.append(input({ objectId: "o3" }));
    assert.equal(third.seq, 3);
    assert.equal(third.previousHash, first.head());
    assert.equal(new AuditLog({ file }).verify().valid, true);

    const lines = readFileSync(file, "utf8").trim().split("\n");
    const edited = JSON.parse(lines[1]);
    edited.actor = "mallory";
    writeFileSync(file, [lines[0], JSON.stringify(edited), lines[2]].join("\n") + "\n");
    assert.throws(() => new AuditLog({ file }), /failed verification at entry 2: hash does not match/);
    writeFileSync(file, [lines[0], lines[2]].join("\n") + "\n");
    assert.throws(() => new AuditLog({ file }), /failed verification at entry 2: expected seq 2/);
    writeFileSync(file, [lines[1], lines[0], lines[2]].join("\n") + "\n");
    assert.throws(() => new AuditLog({ file }), /failed verification at entry 1/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("append ignores a stray hash key on the input so the chain still verifies", () => {
  const log = new AuditLog({ now, newId });
  const first = log.append(input());
  // Re-appending a prior entry spread into the input must not leak its hash into the new entry's contents.
  const second = log.append({ ...first, ...input({ objectId: "o2" }) } as any);
  assert.notEqual(second.hash, first.hash);
  assert.equal(second.seq, 2);
  assert.deepEqual(log.verify(), { valid: true });
});

test("append: re-appending a prior entry cannot smuggle its hash, seq or previousHash into the chain", () => {
  const log = new AuditLog({ now, newId });
  const first = log.append(input());
  const second = log.append({ ...first } as never);
  assert.equal(second.seq, 2);
  assert.equal(second.previousHash, first.hash);
  assert.notEqual(second.hash, first.hash);
  assert.deepEqual(log.verify(), { valid: true });
});
