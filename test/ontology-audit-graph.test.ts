import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, appendFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuditLog, GENESIS_HASH, canonicalJson, verifyChain } from '../src/ontology/audit.ts';
import { LineageGraph } from '../src/ontology/graph.ts';
import type { LineageEdge } from '../src/ontology/types.ts';

const input = (n: number) => ({
  outcome: 'applied' as const,
  actor: 'a',
  actionName: 'act',
  objectType: 'T',
  objectId: `o${n}`,
  parameters: { n },
});

test('canonicalJson ignores key order and undefined values', () => {
  assert.equal(canonicalJson({ b: 1, a: { d: 2, c: undefined } }), canonicalJson({ a: { d: 2 }, b: 1 }));
});

test('audit chain links entries and detects tampering, reordering and removal', () => {
  const log = new AuditLog();
  for (let i = 1; i <= 3; i++) log.append(input(i));
  assert.equal(log.entries()[0].previousHash, GENESIS_HASH);
  assert.equal(log.head(), log.entries()[2].hash);
  assert.ok(log.verify().valid);
  const e = log.entries();
  assert.equal(verifyChain([{ ...e[0], actor: 'evil' }, e[1], e[2]]).brokenAt, 1);
  assert.equal(verifyChain([e[1], e[0], e[2]]).brokenAt, 1);
  assert.equal(verifyChain([e[0], e[2]]).brokenAt, 2);
  assert.throws(() => { (e[0] as any).actor = 'x'; }, TypeError);
});

test('audit entries filter by field', () => {
  const log = new AuditLog();
  log.append(input(1));
  log.append({ ...input(2), actor: 'b' });
  assert.equal(log.entries({ actor: 'b' }).length, 1);
  assert.equal(log.entries({ objectId: 'o1' }).length, 1);
});

test('audit entries() treats an empty-string filter as a value to match, not as "no filter"', () => {
  const log = new AuditLog();
  log.append(input(1));
  log.append(input(2));
  assert.equal(log.entries({ objectId: '' }).length, 0);
  assert.equal(log.entries({ actor: '' }).length, 0);
  assert.equal(log.entries({}).length, 2);
});

test('audit file persists, reloads, drops a torn tail and rejects tampering', () => {
  const dir = mkdtempSync(join(tmpdir(), 'audit-'));
  try {
    const file = join(dir, 'sub', 'audit.jsonl');
    const a = new AuditLog({ file });
    a.append(input(1));
    a.append(input(2));
    appendFileSync(file, '{"seq":3,"trunc');
    const b = new AuditLog({ file });
    assert.equal(b.length, 2);
    assert.equal(b.head(), a.head());
    b.append(input(3));
    assert.equal(new AuditLog({ file }).length, 3);
    writeFileSync(file, readFileSync(file, 'utf8').replace('"actor":"a"', '"actor":"z"'));
    assert.throws(() => new AuditLog({ file }), /failed verification at entry 1/);
    writeFileSync(file, 'not json\n');
    assert.throws(() => new AuditLog({ file }), /not valid JSON/);
    writeFileSync(file, '\n\nnot json\n');
    assert.throws(() => new AuditLog({ file }), /line 3 is not valid JSON/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const edge = (id: string, up: string, down: string, extra: Partial<LineageEdge> = {}): LineageEdge => ({
  id, upstreamId: up, upstreamType: 'T', downstreamId: down, downstreamType: 'T',
  transformation: 'x', timestamp: '2026-01-01T00:00:00Z', ...extra,
});

test('lineage rejects invalid and duplicate edges', () => {
  const g = new LineageGraph();
  assert.throws(() => g.addEdge(edge('e', 'a', 'a')), /own upstream/);
  assert.throws(() => g.addEdge(edge('e', 'a', 'b', { timestamp: 'nope' })), /ISO date/);
  assert.throws(() => g.addEdge(edge('e', 'a', 'b', { fieldLevel: [{ upstreamField: '', downstreamField: 'f' }] })), /field mappings/);
  g.addEdge(edge('e', 'a', 'b'));
  assert.throws(() => g.addEdge(edge('e', 'b', 'c')), /already exists/);
});

test('lineage returns copies, not internal state', () => {
  const g = new LineageGraph();
  g.addEdge(edge('e', 'a', 'b'));
  g.getEdge('e')!.transformation = 'mutated';
  assert.equal(g.getEdge('e')!.transformation, 'x');
});

test('impact and provenance walk transitively and terminate on cycles', () => {
  const g = new LineageGraph();
  g.addEdge(edge('1', 'a', 'b'));
  g.addEdge(edge('2', 'b', 'c'));
  g.addEdge(edge('3', 'c', 'a'));
  const r = g.impactAnalysis('a');
  assert.deepEqual(r.affectedObjectIds, ['b', 'c']);
  assert.equal(r.totalAffected, 2);
  assert.deepEqual(g.provenance('a').affectedObjectIds, ['c', 'b']);
});

test('fieldImpact follows mappings and treats unmapped edges as whole-object', () => {
  const g = new LineageGraph();
  g.addEdge(edge('1', 'a', 'b', { fieldLevel: [{ upstreamField: 'x', downstreamField: 'y' }, { upstreamField: 'z', downstreamField: 'w' }] }));
  g.addEdge(edge('2', 'b', 'c'));
  assert.deepEqual(g.fieldImpact('a', 'x'), [{ objectId: 'b', field: 'y' }, { objectId: 'c', field: '*' }]);
  assert.deepEqual(g.fieldImpact('a', 'unmapped'), []);
});

test('impact lists a diamond node once but records every path to it', () => {
  const g = new LineageGraph();
  g.addEdge(edge('1', 'a', 'b'));
  g.addEdge(edge('2', 'a', 'c'));
  g.addEdge(edge('3', 'b', 'd'));
  g.addEdge(edge('4', 'c', 'd'));
  const r = g.impactAnalysis('a');
  assert.deepEqual(r.affectedObjectIds, ['b', 'c', 'd']);
  assert.equal(r.totalAffected, 3);
  assert.deepEqual(r.paths.filter((p) => p.at(-1) === 'd'), [['a', 'b', 'd'], ['a', 'c', 'd']]);
  assert.deepEqual(g.impactAnalysis('d').affectedObjectIds, []);
});

test('fieldImpact terminates on cycles and expands a whole-object dependency to all mapped fields', () => {
  const g = new LineageGraph();
  g.addEdge(edge('1', 'a', 'b', { fieldLevel: [{ upstreamField: 'x', downstreamField: 'y' }] }));
  g.addEdge(edge('2', 'b', 'a', { fieldLevel: [{ upstreamField: 'y', downstreamField: 'x' }] }));
  assert.deepEqual(g.fieldImpact('a', 'x'), [{ objectId: 'b', field: 'y' }]);
  const h = new LineageGraph();
  h.addEdge(edge('1', 'a', 'b'));
  h.addEdge(edge('2', 'b', 'c', { fieldLevel: [{ upstreamField: 'p', downstreamField: 'q' }, { upstreamField: 'r', downstreamField: 's' }] }));
  assert.deepEqual(h.fieldImpact('a', 'x'), [
    { objectId: 'b', field: '*' },
    { objectId: 'c', field: 'q' },
    { objectId: 'c', field: 's' },
  ]);
});

test('canonicalJson handles primitives, arrays and unserialisable values like JSON does', () => {
  assert.equal(canonicalJson(undefined), 'null');
  assert.equal(canonicalJson(null), 'null');
  assert.equal(canonicalJson([1, undefined, { b: 1, a: 2 }]), '[1,null,{"a":2,"b":1}]');
  assert.notEqual(canonicalJson({ a: 1 }), canonicalJson({ a: '1' }));
});

test('audit file recovers from a torn tail that is multibyte or the only content', () => {
  const dir = mkdtempSync(join(tmpdir(), 'audit-torn-'));
  try {
    const only = join(dir, 'only.jsonl');
    writeFileSync(only, '{"seq":1,"actor":"é');
    const a = new AuditLog({ file: only });
    assert.equal(a.length, 0);
    assert.equal(readFileSync(only, 'utf8'), '');
    a.append(input(1));
    assert.equal(new AuditLog({ file: only }).length, 1);

    const multi = join(dir, 'multi.jsonl');
    const first = new AuditLog({ file: multi });
    first.append({ ...input(1), actor: 'ünï—日本' });
    const good = readFileSync(multi, 'utf8');
    appendFileSync(multi, '{"seq":2,"actor":"日本語');
    const second = new AuditLog({ file: multi });
    assert.equal(second.length, 1);
    assert.equal(readFileSync(multi, 'utf8'), good);
    second.append(input(2));
    assert.ok(new AuditLog({ file: multi }).verify().valid);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('lineage rejects missing required fields and returns copies from upstream/downstream lookups', () => {
  const g = new LineageGraph();
  assert.throws(() => g.addEdge(edge('', 'a', 'b')), /missing id/);
  assert.throws(() => g.addEdge(edge('e', 'a', '')), /missing id/);
  assert.throws(() => g.addEdge(edge('e', 'a', 'b', { transformation: '' })), /missing upstreamType/);
  assert.equal(g.listEdges().length, 0);
  g.addEdge(edge('e', 'a', 'b'));
  g.getDownstream('a')[0].transformation = 'mutated';
  g.getUpstream('b')[0].transformation = 'mutated';
  g.listEdges()[0].transformation = 'mutated';
  assert.equal(g.getEdge('e')!.transformation, 'x');
  assert.deepEqual(g.getUpstream('a'), []);
  assert.deepEqual(g.getDownstream('b'), []);
  assert.equal(g.getEdge('missing'), undefined);
});

test('provenance records paths back to each source, starting at the queried node', () => {
  const g = new LineageGraph();
  g.addEdge(edge('1', 'a', 'b'));
  g.addEdge(edge('2', 'b', 'c'));
  const r = g.provenance('c');
  assert.deepEqual(r.affectedObjectIds, ['b', 'a']);
  assert.deepEqual(r.paths, [['c', 'b'], ['c', 'b', 'a']]);
});

test('a failed file write does not advance the in-memory chain', () => {
  const dir = mkdtempSync(join(tmpdir(), 'audit-fail-'));
  try {
    const blocker = join(dir, 'blocker');
    writeFileSync(blocker, 'not a directory');
    const log = new AuditLog({ file: join(blocker, 'sub', 'audit.jsonl') });
    assert.throws(() => log.append(input(1)));
    assert.equal(log.length, 0);
    assert.equal(log.head(), GENESIS_HASH);
    assert.ok(log.verify().valid);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('verifyChain rejects non-object entries and a forged hash', () => {
  const log = new AuditLog();
  const e = log.append(input(1));
  assert.equal(verifyChain([null as never]).brokenAt, 1);
  assert.equal(verifyChain([{ ...e, hash: 'x' }]).valid, false);
  assert.equal(verifyChain([]).valid, true);
});

test('fieldImpact stops at mapped edges that do not carry the field and returns nothing for unknown objects', () => {
  const g = new LineageGraph();
  g.addEdge(edge('e1', 'a', 'b', { fieldLevel: [{ upstreamField: 'x', downstreamField: 'y' }] }));
  g.addEdge(edge('e2', 'b', 'c', { fieldLevel: [{ upstreamField: 'other', downstreamField: 'z' }] }));
  assert.deepEqual(g.fieldImpact('a', 'x'), [{ objectId: 'b', field: 'y' }]);
  assert.deepEqual(g.fieldImpact('a', 'unmapped'), []);
  assert.deepEqual(g.fieldImpact('nope', 'x'), []);
});

test('canonicalJson distinguishes Dates and other toJSON values', () => {
  assert.notEqual(canonicalJson({ a: new Date(0) }), canonicalJson({ a: new Date(1e12) }));
  assert.equal(canonicalJson({ a: new Date(0) }), '{"a":"1970-01-01T00:00:00.000Z"}');
});

test('addEdge rejects a non-array fieldLevel instead of throwing a TypeError', () => {
  const g = new LineageGraph();
  assert.throws(() => g.addEdge(edge('e', 'a', 'b', { fieldLevel: 'xy' as never })), /fieldLevel must be an array/);
  assert.throws(() => g.addEdge(edge('e', 'a', 'b', { fieldLevel: {} as never })), /fieldLevel must be an array/);
  g.addEdge(edge('e', 'a', 'b', { fieldLevel: null as never }));
  assert.equal(g.listEdges().length, 1);
});

test('addEdge rejects non-string ids and field names that would never match a lookup', () => {
  const g = new LineageGraph();
  const base = { id: 'e1', upstreamId: 'a', downstreamId: 'b', upstreamType: 'T', downstreamType: 'T', transformation: 'copy', timestamp: '2026-01-01T00:00:00Z' };
  assert.throws(() => g.addEdge({ ...base, upstreamId: 5 } as any), /Invalid lineage edge/);
  assert.throws(() => g.addEdge({ ...base, fieldLevel: [{ upstreamField: {}, downstreamField: 'x' }] } as any), /field mappings/);
  assert.equal(g.listEdges().length, 0);
});

test('audit entries() treats a null filter as no filter and addEdge rejects non-string types', () => {
  const log = new AuditLog();
  log.append({ actor: 'a', actionName: 'x', objectType: 'T', objectId: '1' } as never);
  assert.equal(log.entries(null).length, 1);
  const g = new LineageGraph();
  const base = { id: 'e1', upstreamId: 'a', downstreamId: 'b', upstreamType: 'T', downstreamType: 'T', transformation: 'copy', timestamp: '2026-01-01T00:00:00Z' };
  assert.throws(() => g.addEdge({ ...base, upstreamType: 5 } as any), /missing upstreamType/);
  assert.throws(() => g.addEdge({ ...base, transformation: {} } as any), /missing upstreamType/);
  assert.equal(g.listEdges().length, 0);
});

test('traversals do not expose or mutate stored edges', () => {
  const g = new LineageGraph();
  const mk = (id: string, up: string, down: string) => ({ id, upstreamId: up, upstreamType: 'T', downstreamId: down, downstreamType: 'T', transformation: 'x', timestamp: '2026-01-01T00:00:00Z' });
  g.addEdge(mk('e1', 'a', 'b'));
  g.addEdge(mk('e2', 'b', 'c'));
  assert.deepEqual(g.impactAnalysis('a').affectedObjectIds, ['b', 'c']);
  assert.deepEqual(g.provenance('c').affectedObjectIds, ['b', 'a']);
  assert.deepEqual(g.fieldImpact('a', 'f'), [{ objectId: 'b', field: '*' }, { objectId: 'c', field: '*' }]);
  assert.equal(g.listEdges().length, 2);
});

test('a rejected edge is not recorded, and its id stays free for a valid retry', () => {
  const g = new LineageGraph();
  assert.throws(() => g.addEdge(edge('e', 'a', 'b', { fieldLevel: [{ upstreamField: 'x', downstreamField: '' }] })), /field mappings/);
  assert.throws(() => g.addEdge(edge('e', 'a', 'b', { timestamp: 'nope' })), /ISO date/);
  assert.equal(g.getEdge('e'), undefined);
  assert.deepEqual(g.listEdges(), []);
  assert.deepEqual(g.getDownstream('a'), []);
  g.addEdge(edge('e', 'a', 'b'));
  assert.equal(g.listEdges().length, 1);
});

test('addEdge snapshots the caller\'s edge: later mutation does not change the recorded lineage', () => {
  const g = new LineageGraph();
  const e = edge('e', 'a', 'b', { fieldLevel: [{ upstreamField: 'x', downstreamField: 'y' }] });
  g.addEdge(e);
  e.downstreamId = 'z';
  e.fieldLevel![0].downstreamField = 'changed';
  assert.equal(g.getEdge('e')!.downstreamId, 'b');
  assert.deepEqual(g.fieldImpact('a', 'x'), [{ objectId: 'b', field: 'y' }]);
});

test('an unserialisable entry is rejected without advancing the chain or touching the file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'audit-unser-'));
  try {
    const file = join(dir, 'audit.jsonl');
    const log = new AuditLog({ file });
    const first = log.append(input(1));
    const before = readFileSync(file, 'utf8');
    assert.throws(() => log.append({ ...input(2), parameters: { big: 10n } }));
    assert.equal(log.length, 1);
    assert.equal(log.head(), first.hash);
    assert.equal(readFileSync(file, 'utf8'), before);
    assert.equal(log.append(input(3)).seq, 2);
    assert.ok(log.verify().valid);
    assert.ok(new AuditLog({ file }).verify().valid);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('impact/provenance of unknown or leaf nodes are empty, and a "*" query maps every field of mapped edges', () => {
  const g = new LineageGraph();
  g.addEdge(edge('e1', 'a', 'b', { fieldLevel: [{ upstreamField: 'x', downstreamField: 'y' }, { upstreamField: 'p', downstreamField: 'q' }] }));
  for (const r of [g.impactAnalysis('nope'), g.impactAnalysis('b'), g.provenance('nope'), g.provenance('a')]) {
    assert.deepEqual(r, { affectedObjectIds: [], totalAffected: 0, paths: [] });
  }
  assert.deepEqual(g.fieldImpact('a', '*'), [
    { objectId: 'b', field: 'y' },
    { objectId: 'b', field: 'q' },
  ]);
  assert.deepEqual(g.impactAnalysis('a').affectedObjectIds, ['b']);
  assert.deepEqual(g.provenance('b').affectedObjectIds, ['a']);
});

test('audit file with CRLF line endings and blank lines still loads, verifies and extends', () => {
  const dir = mkdtempSync(join(tmpdir(), 'audit-crlf-'));
  try {
    const src = join(dir, 'src.jsonl');
    const seed = new AuditLog({ file: src });
    seed.append(input(1));
    seed.append(input(2));
    const crlf = join(dir, 'crlf.jsonl');
    writeFileSync(crlf, readFileSync(src, 'utf8').replace(/\n/g, '\r\n\r\n'));
    const log = new AuditLog({ file: crlf });
    assert.equal(log.length, 2);
    assert.ok(log.verify().valid);
    log.append(input(3));
    assert.equal(new AuditLog({ file: crlf }).length, 3);
    assert.ok(new AuditLog({ file: crlf }).verify().valid);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('impact and provenance stay linear on a long chain of diamonds', () => {
  const g = new LineageGraph();
  const layers = 40;
  let n = 0;
  for (let i = 0; i < layers; i++) {
    for (const mid of ['l', 'r']) {
      g.addEdge(edge(`e${n++}`, `n${i}`, `${mid}${i}`));
      g.addEdge(edge(`e${n++}`, `${mid}${i}`, `n${i + 1}`));
    }
  }
  const down = g.impactAnalysis('n0');
  assert.equal(down.totalAffected, layers * 3);
  assert.ok(down.paths.length <= n); // one path per edge, not one per route (2^40)
  const up = g.provenance(`n${layers}`);
  assert.equal(up.totalAffected, layers * 3);
  assert.ok(up.paths.length <= n);
});

test('audit file whose last complete entry lost its newline keeps that entry and extends cleanly', () => {
  const dir = mkdtempSync(join(tmpdir(), 'audit-nonl-'));
  try {
    const file = join(dir, 'audit.jsonl');
    const a = new AuditLog({ file });
    a.append(input(1));
    a.append(input(2));
    writeFileSync(file, readFileSync(file, 'utf8').replace(/\n$/, ''));
    const b = new AuditLog({ file });
    assert.equal(b.length, 2);
    b.append(input(3));
    const c = new AuditLog({ file });
    assert.equal(c.length, 3);
    assert.ok(c.verify().valid);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an unterminated tail that parses as a non-object is dropped, but a forged object tail is rejected', () => {
  const dir = mkdtempSync(join(tmpdir(), 'audit-tail-'));
  try {
    const file = join(dir, 'audit.jsonl');
    new AuditLog({ file }).append(input(1));
    const good = readFileSync(file, 'utf8');
    writeFileSync(file, `${good}123`); // torn write that happens to be valid JSON, but not an entry
    const log = new AuditLog({ file });
    assert.equal(log.length, 1);
    assert.equal(readFileSync(file, 'utf8'), good);
    writeFileSync(file, `${good}{"seq":2}`); // a whole object that is not a valid chain link
    assert.throws(() => new AuditLog({ file }), /failed verification at entry 2/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('lineage timestamps must be strict ISO dates, not anything Date.parse tolerates', () => {
  const g = new LineageGraph();
  for (const ts of ['1', 'March 7, 2020', '2026-02-31T00:00:00Z', '2026-01-01T24:00:00Z', '']) {
    assert.throws(() => g.addEdge(edge('e', 'a', 'b', { timestamp: ts })), /ISO date/, ts);
  }
  g.addEdge(edge('e', 'a', 'b', { timestamp: '2026-01-01' }));
  g.addEdge(edge('f', 'b', 'c', { timestamp: '2026-01-01T10:00:00.123+03:00' }));
  assert.equal(g.listEdges().length, 2);
});

test('audit file with a UTF-8 BOM loads, and a torn tail after it is truncated at the right byte', () => {
  const dir = mkdtempSync(join(tmpdir(), 'audit-bom-'));
  try {
    const src = join(dir, 'src.jsonl');
    const seed = new AuditLog({ file: src });
    seed.append(input(1));
    const good = readFileSync(src, 'utf8');
    const bom = join(dir, 'bom.jsonl');
    writeFileSync(bom, '\uFEFF' + good + '{"torn":');
    const log = new AuditLog({ file: bom });
    assert.equal(log.length, 1);
    assert.ok(log.verify().valid);
    assert.equal(readFileSync(bom, 'utf8'), '\uFEFF' + good);
    log.append(input(2));
    assert.equal(new AuditLog({ file: bom }).length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a rejected audit file is left byte-for-byte untouched (no torn-tail truncation before verification)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'audit-untouched-'));
  try {
    const file = join(dir, 'a.jsonl');
    const seed = new AuditLog({ file });
    seed.append(input(1));
    seed.append(input(2));
    const lines = readFileSync(file, 'utf8').split('\n');
    lines[0] = lines[0].replace('"seq":1', '"seq":1,"x":1'); // tamper entry 1
    const content = `${lines.join('\n')}{"torn":`;
    writeFileSync(file, content);
    assert.throws(() => new AuditLog({ file }), /failed verification/);
    assert.equal(readFileSync(file, 'utf8'), content);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an input carrying a stray hash (e.g. spread from an earlier entry) still yields a valid chain', () => {
  const log = new AuditLog();
  const first = log.append(input(1));
  log.append({ ...input(2), hash: 'forged', ...{ previousHash: first.hash } } as any);
  assert.equal(log.verify().valid, true);
  assert.equal(log.entries()[1].hash === 'forged', false);
});

test('spreading a whole earlier entry into append cannot forge id, seq, timestamp or previousHash', () => {
  let n = 0;
  const log = new AuditLog({ now: () => new Date('2026-01-01T00:00:00.000Z'), newId: () => `id-${++n}` });
  const first = log.append(input(1));
  const second = log.append({ ...first, objectId: 'o2' } as any);
  assert.equal(second.seq, 2);
  assert.equal(second.id, 'id-2');
  assert.equal(second.previousHash, first.hash);
  assert.notEqual(second.hash, first.hash);
  assert.equal(second.objectId, 'o2');
  assert.equal(log.verify().valid, true);
  assert.equal(log.length, 2);
});

test('a failed file write leaves the in-memory log unchanged and the next append reuses the same seq', () => {
  const dir = mkdtempSync(join(tmpdir(), 'audit-fail-'));
  try {
    const file = join(dir, 'log.jsonl');
    const log = new AuditLog({ file });
    log.append(input(1));
    const head = log.head();
    rmSync(file);
    mkdirSync(file); // appending to a directory fails
    assert.throws(() => log.append(input(2)));
    assert.equal(log.length, 1);
    assert.equal(log.head(), head);
    assert.ok(log.verify().valid);
    rmSync(file, { recursive: true });
    const e = log.append(input(3));
    assert.equal(e.seq, 2);
    assert.equal(e.previousHash, head);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('verifyChain flags a duplicated entry and a hash that is not a string', () => {
  const log = new AuditLog();
  const e1 = log.append(input(1));
  const e2 = log.append(input(2));
  const dup = verifyChain([e1, e2, e2]);
  assert.equal(dup.valid, false);
  assert.equal(dup.brokenAt, 3);
  const bad = verifyChain([e1, { ...e2, hash: undefined } as unknown as typeof e2]);
  assert.equal(bad.valid, false);
  assert.equal(bad.brokenAt, 2);
});

test('object ids that look like Object.prototype members are ordinary nodes', () => {
  const g = new LineageGraph();
  const mk = (id: string, up: string, down: string): LineageEdge => ({ id, upstreamId: up, upstreamType: 'T', downstreamId: down, downstreamType: 'T', transformation: 'x', timestamp: '2026-01-01T00:00:00Z' });
  g.addEdge(mk('__proto__', '__proto__x', 'constructor'));
  g.addEdge(mk('toString', 'constructor', 'hasOwnProperty'));
  assert.deepEqual(g.impactAnalysis('__proto__x').affectedObjectIds, ['constructor', 'hasOwnProperty']);
  assert.equal(g.getEdge('__proto__')?.downstreamId, 'constructor');
  assert.equal(g.getEdge('valueOf'), undefined);
});

test('fieldImpact reports each downstream field once and stays linear on a long chain of diamonds', () => {
  const g = new LineageGraph();
  const mk = (id: string, up: string, down: string): LineageEdge => ({
    id, upstreamId: up, upstreamType: 'T', downstreamId: down, downstreamType: 'T', transformation: 'x',
    timestamp: '2026-01-01T00:00:00Z', fieldLevel: [{ upstreamField: 'f', downstreamField: 'f' }],
  });
  const n = 40;
  for (let i = 0; i < n; i++) {
    g.addEdge(mk(`l${i}`, `n${i}`, `l${i}`));
    g.addEdge(mk(`r${i}`, `n${i}`, `r${i}`));
    g.addEdge(mk(`lj${i}`, `l${i}`, `n${i + 1}`));
    g.addEdge(mk(`rj${i}`, `r${i}`, `n${i + 1}`));
  }
  const out = g.fieldImpact('n0', 'f'); // 2^40 routes, 3n distinct fields
  assert.equal(out.length, 3 * n);
  assert.equal(new Set(out.map((r) => r.objectId)).size, out.length);
  assert.ok(out.every((r) => r.field === 'f'));
});

test('parallel edges between the same pair list the node once and fieldImpact merges their mappings', () => {
  const g = new LineageGraph();
  g.addEdge({ ...edge('1', 'a', 'b'), fieldLevel: [{ upstreamField: 'x', downstreamField: 'p' }] });
  g.addEdge({ ...edge('2', 'a', 'b'), fieldLevel: [{ upstreamField: 'x', downstreamField: 'q' }] });
  const r = g.impactAnalysis('a');
  assert.deepEqual(r.affectedObjectIds, ['b']);
  assert.equal(r.totalAffected, 1);
  assert.deepEqual(r.paths, [['a', 'b'], ['a', 'b']]);
  assert.deepEqual(g.fieldImpact('a', 'x'), [{ objectId: 'b', field: 'p' }, { objectId: 'b', field: 'q' }]);
});

test('audit append with unserialisable input throws and leaves memory and file untouched', () => {
  const dir = mkdtempSync(join(tmpdir(), 'audit-bad-'));
  try {
    const file = join(dir, 'a.jsonl');
    const log = new AuditLog({ file });
    log.append(input(1));
    const before = readFileSync(file, 'utf8');
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    assert.throws(() => log.append({ ...input(2), parameters: circular }));
    assert.throws(() => log.append({ ...input(3), parameters: { n: 1n } }));
    assert.equal(log.length, 1);
    assert.equal(readFileSync(file, 'utf8'), before);
    log.append(input(4));
    assert.ok(log.verify().valid);
    assert.equal(new AuditLog({ file }).length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
