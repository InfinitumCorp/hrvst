/**
 * Append-only, hash-chained audit log for ontology actions. Every entry carries the
 * SHA-256 of its own canonical JSON (without `hash`) and the hash of the entry before
 * it, so editing, removing or reordering any entry breaks verify(). Optionally mirrored
 * to a JSON Lines file (owner-only) that is re-verified on open.
 */
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, truncateSync } from 'node:fs';
import { dirname } from 'node:path';
import type { AuditLogEntry } from './types.ts';

export const GENESIS_HASH = '0'.repeat(64);

export type AuditInput = Omit<AuditLogEntry, 'id' | 'seq' | 'timestamp' | 'hash' | 'previousHash'>;

export interface AuditLogOptions {
  now?: () => Date;
  newId?: () => string;
  /** JSON Lines file to append to; existing entries are loaded and verified. */
  file?: string;
}

/** JSON with object keys sorted at every level, so the hash does not depend on key order. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    const s = JSON.stringify(value);
    return s === undefined ? 'null' : s;
  }
  const toJson = (value as { toJSON?: unknown }).toJSON;
  if (typeof toJson === 'function') return canonicalJson(toJson.call(value)); // Dates etc. must not all hash as {}
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.keys(value as Record<string, unknown>)
    .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`);
  return `{${entries.join(',')}}`;
}

export function hashEntry(entry: Omit<AuditLogEntry, 'hash'>): string {
  return createHash('sha256').update(canonicalJson(entry)).digest('hex');
}

function deepFreeze<T>(v: T): T {
  if (v && typeof v === 'object') {
    for (const k of Object.keys(v)) deepFreeze((v as Record<string, unknown>)[k]);
    Object.freeze(v);
  }
  return v;
}

export interface VerifyResult {
  valid: boolean;
  /** seq of the first bad entry. */
  brokenAt?: number;
  error?: string;
}

/** Checks the chain of a list of entries from the genesis hash. */
export function verifyChain(entries: readonly AuditLogEntry[]): VerifyResult {
  let prev = GENESIS_HASH;
  for (const [i, e] of entries.entries()) {
    const at = i + 1;
    if (!e || typeof e !== 'object') return { valid: false, brokenAt: at, error: 'entry is not an object' };
    if (e.seq !== at) return { valid: false, brokenAt: at, error: `expected seq ${at}, found ${String(e.seq)}` };
    if (e.previousHash !== prev) return { valid: false, brokenAt: at, error: 'previousHash does not match the entry before' };
    const { hash, ...rest } = e;
    if (hashEntry(rest) !== hash) return { valid: false, brokenAt: at, error: 'hash does not match entry contents' };
    prev = hash;
  }
  return { valid: true };
}

export class AuditLog {
  private log: AuditLogEntry[] = [];
  private now: () => Date;
  private newId: () => string;
  private file?: string;

  constructor(options: AuditLogOptions = {}) {
    this.now = options.now ?? (() => new Date());
    this.newId = options.newId ?? (() => randomUUID());
    this.file = options.file;
    if (this.file && existsSync(this.file)) {
      let text = readFileSync(this.file, 'utf8');
      // Windows editors may prepend a UTF-8 BOM; it is not part of the first entry.
      const bom = text.startsWith('\uFEFF') ? Buffer.byteLength('\uFEFF') : 0;
      if (bom) text = text.slice(1);
      // A crash mid-append leaves an unterminated fragment: that entry was never acknowledged,
      // so drop it (and only it) instead of bricking the log or gluing the next entry onto it.
      // Every complete entry is still chain-verified below.
      // The repair is applied only after the chain verifies, so a rejected file is left untouched.
      let repair: (() => void) | undefined;
      if (text && !text.endsWith('\n')) {
        const cut = text.lastIndexOf('\n') + 1;
        let complete = false;
        try {
          // A tail that is a whole JSON object is a finished entry that only lost its newline
          // (e.g. an editor stripped it): keep it; chain verification below still covers it.
          const tail = JSON.parse(text.slice(cut));
          complete = tail !== null && typeof tail === 'object' && !Array.isArray(tail);
        } catch {
          complete = false;
        }
        if (complete) {
          const file = this.file;
          repair = () => appendFileSync(file, '\n');
          text += '\n';
        } else {
          const file = this.file;
          const size = bom + Buffer.byteLength(text.slice(0, cut));
          repair = () => truncateSync(file, size);
          text = text.slice(0, cut);
        }
      }
      const parsed: AuditLogEntry[] = [];
      for (const [i, line] of text.split('\n').entries()) {
        if (!line.trim()) continue; // blank lines are skipped but still counted, so errors name the real file line
        try {
          parsed.push(JSON.parse(line));
        } catch {
          throw new Error(`Audit log ${this.file}: line ${i + 1} is not valid JSON`);
        }
      }
      const check = verifyChain(parsed);
      if (!check.valid) throw new Error(`Audit log ${this.file} failed verification at entry ${check.brokenAt}: ${check.error}`);
      repair?.();
      this.log = parsed.map(deepFreeze);
    }
  }

  /** Appends an entry and returns it (frozen). The file, if any, is written before memory. */
  public append(input: AuditInput): AuditLogEntry {
    const prev = this.log.at(-1);
    // A stray `hash` (e.g. from spreading an earlier entry) must not be hashed into the body:
    // verification strips `hash` before recomputing, so it would break the chain.
    const { hash: _ignored, ...rest } = input as AuditInput & { hash?: unknown };
    const body: Omit<AuditLogEntry, 'hash'> = JSON.parse(
      JSON.stringify({
        ...rest,
        id: this.newId(),
        seq: this.log.length + 1,
        timestamp: this.now().toISOString(),
        previousHash: prev ? prev.hash : GENESIS_HASH,
      }),
    );
    const entry = deepFreeze({ ...body, hash: hashEntry(body) }) as AuditLogEntry;
    if (this.file) {
      mkdirSync(dirname(this.file), { recursive: true });
      appendFileSync(this.file, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    }
    this.log.push(entry);
    return entry;
  }

  /** Entries in order; each is frozen, and the returned array is a copy. */
  public entries(filter: { objectType?: string; objectId?: string; actor?: string; actionName?: string } | null = {}): AuditLogEntry[] {
    filter ??= {}; // null means "no filter", like undefined; an empty string is a real (non-matching) value
    return this.log.filter(
      (e) =>
        (filter.objectType === undefined || e.objectType === filter.objectType) &&
        (filter.objectId === undefined || e.objectId === filter.objectId) &&
        (filter.actor === undefined || e.actor === filter.actor) &&
        (filter.actionName === undefined || e.actionName === filter.actionName),
    );
  }

  public get length(): number {
    return this.log.length;
  }

  public head(): string {
    return this.log.at(-1)?.hash ?? GENESIS_HASH;
  }

  public verify(): VerifyResult {
    return verifyChain(this.log);
  }
}
