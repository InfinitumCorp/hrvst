/**
 * Ontology instance store: typed objects and links checked against an
 * OntologyRegistry, cardinality enforcement, governed metric aggregation
 * (with group-by), and atomic JSON file persistence.
 */
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { canonicalJson } from './audit.ts';
import { isDatetimeValue, parseDatetime, type OntologyRegistry } from './registry.ts';
import type { LinkInstance, LinkTypeDefinition, MetricDefinition, ObjectInstance, PropertyDefinition } from './types.ts';

export const STORE_FORMAT = 'hrvst-ontology-store';
export const STORE_FORMAT_VERSION = 1;

export type CustomComputation = (objects: ObjectInstance[]) => number | null;

export interface AggregateOptions {
  /** Only objects whose properties equal these values are included. */
  where?: Record<string, unknown>;
  /** Group by one property of the metric's object type. */
  groupBy?: string;
}

export interface AggregateRow {
  group: unknown;
  value: number | null;
  count: number;
}

export interface StoreSnapshot {
  format: typeof STORE_FORMAT;
  formatVersion: number;
  savedAt: string;
  objects: ObjectInstance[];
  links: LinkInstance[];
}

export interface StoreOptions {
  now?: () => Date;
  /** Implementations for metrics registered with computation 'custom', keyed by metric expression. */
  customComputations?: Record<string, CustomComputation>;
  newId?: () => string;
}

/** One canonical form (UTC, ISO 8601) for a datetime value; anything unparseable is returned unchanged. */
function canonicalDatetime(v: any): any {
  if (v instanceof Date) return v.toISOString();
  if (typeof v === 'string') {
    const t = parseDatetime(v);
    if (!Number.isNaN(t)) return new Date(t).toISOString();
  }
  return v;
}

/** Converts Date values to ISO strings (datetimes to one canonical form) and fills defaults so stored values are JSON-stable. */
function normalise(schema: Record<string, PropertyDefinition>, props: Record<string, any>, fillDefaults: boolean): Record<string, any> {
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined) continue;
    out[k] = Object.hasOwn(schema, k) && schema[k].type === 'datetime' ? canonicalDatetime(v) : v instanceof Date ? v.toISOString() : typeof v === 'object' && v !== null ? structuredClone(v) : v;
  }
  if (fillDefaults) {
    for (const [k, def] of Object.entries(schema)) {
      if ((!Object.hasOwn(out, k) || out[k] === null) && def.defaultValue !== undefined) {
        out[k] = def.type === 'datetime' ? canonicalDatetime(def.defaultValue) : def.defaultValue instanceof Date ? def.defaultValue.toISOString() : structuredClone(def.defaultValue);
      }
    }
  }
  return out;
}

function clone<T>(v: T): T {
  return structuredClone(v);
}

/** Finite values only: Infinity would serialise as JSON null and read as "no data". */
function finiteOrThrow(metric: MetricDefinition, v: number): number {
  if (!Number.isFinite(v)) throw new Error(`Metric '${metric.name}': ${metric.computation} overflowed the number range`);
  return v;
}

/** Strict equality, except json objects/arrays compare structurally (key order is irrelevant). */
function matches(actual: unknown, wanted: unknown): boolean {
  if (actual === wanted) return true;
  if (typeof actual !== 'object' || actual === null || typeof wanted !== 'object' || wanted === null) return false;
  return canonicalJson(actual) === canonicalJson(wanted);
}

export class OntologyStore {
  private objects = new Map<string, Map<string, ObjectInstance>>();
  private links = new Map<string, LinkInstance>();
  private now: () => Date;
  private custom: Record<string, CustomComputation>;
  private newId: () => string;
  private registry: OntologyRegistry;
  private rev = 0;

  /** Increases on every successful change; query indexes use it to know when to rebuild. */
  public get revision(): number {
    return this.rev;
  }

  constructor(registry: OntologyRegistry, options: StoreOptions = {}) {
    this.registry = registry;
    this.now = options.now ?? (() => new Date());
    this.custom = Object.create(null) as Record<string, CustomComputation>;
    for (const [k, fn] of Object.entries(options.customComputations ?? {})) Object.defineProperty(this.custom, k, { value: fn, enumerable: true, writable: true, configurable: true });
    this.newId = options.newId ?? (() => randomUUID());
  }

  private bucket(type: string): Map<string, ObjectInstance> {
    let b = this.objects.get(type);
    if (!b) {
      b = new Map();
      this.objects.set(type, b);
    }
    return b;
  }

  /** Creates an object. Its id is the primary key value; a duplicate id is refused. */
  public createObject(type: string, properties: Record<string, any>): ObjectInstance {
    const def = this.registry.getObjectType(type);
    if (!def) throw new Error(`Unknown object type '${type}'`);
    if (def.deprecated) throw new Error(`Object type '${type}' is deprecated: ${def.deprecationReason ?? ''}`.trim());
    const check = this.registry.validateObject(type, properties);
    if (!check.valid) throw new Error(`Invalid ${type}: ${check.errors.join('; ')}`);
    const id = String(properties[def.primaryKey]);
    const b = this.bucket(type);
    if (b.has(id)) throw new Error(`${type} '${id}' already exists`);
    const at = this.now().toISOString();
    const inst: ObjectInstance = { id, type, version: def.version, properties: normalise(def.properties, properties, true), createdAt: at, updatedAt: at };
    b.set(id, inst);
    this.rev++;
    return clone(inst);
  }

  /** Updates some properties of an object. The primary key cannot change; null clears an optional property. */
  public updateObject(type: string, id: string, patch: Record<string, any>): ObjectInstance {
    const def = this.registry.getObjectType(type);
    if (!def) throw new Error(`Unknown object type '${type}'`);
    const inst = this.objects.get(type)?.get(id);
    if (!inst) throw new Error(`${type} '${id}' not found`);
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error(`Invalid ${type}: Properties must be an object`);
    if (Object.hasOwn(patch, def.primaryKey) && String(patch[def.primaryKey]) !== id) {
      throw new Error(`${type}: primary key '${def.primaryKey}' cannot change`);
    }
    const check = this.registry.validateObject(type, patch, { partial: true });
    if (!check.valid) throw new Error(`Invalid ${type}: ${check.errors.join('; ')}`);
    const merged: Record<string, any> = { ...inst.properties };
    for (const [k, v] of Object.entries(patch)) {
      if (v === null) {
        if (Object.hasOwn(def.properties, k) && def.properties[k].required) throw new Error(`Invalid ${type}: property '${k}' is required`);
        delete merged[k];
      } else if (v !== undefined) {
        merged[k] = v;
      }
    }
    // Re-check the whole object against the current type version.
    const full = this.registry.validateObject(type, merged);
    if (!full.valid) throw new Error(`Invalid ${type}: ${full.errors.join('; ')}`);
    const next: ObjectInstance = { ...inst, version: def.version, properties: normalise(def.properties, merged, false), updatedAt: this.now().toISOString() };
    this.objects.get(type)!.set(id, next);
    this.rev++;
    return clone(next);
  }

  /** Deletes an object and every link that starts or ends at it. Returns the removed link count. */
  public deleteObject(type: string, id: string): number {
    const b = this.objects.get(type);
    if (!b?.has(id)) throw new Error(`${type} '${id}' not found`);
    b.delete(id);
    this.rev++;
    let removed = 0;
    for (const [lid, l] of this.links) {
      const lt = this.registry.getLinkType(l.linkType);
      if ((lt?.sourceType === type && l.sourceId === id) || (lt?.targetType === type && l.targetId === id)) {
        this.links.delete(lid);
        removed++;
      }
    }
    return removed;
  }

  public getObject(type: string, id: string): ObjectInstance | undefined {
    const inst = this.objects.get(type)?.get(id);
    return inst ? clone(inst) : undefined;
  }

  /** Objects of a type, optionally only those whose properties equal `where`. Sorted by id. */
  public listObjects(type: string, where: Record<string, unknown> | null = {}): ObjectInstance[] {
    return this.matching(type, where ?? {}).map(clone);
  }

  private matching(type: string, where: Record<string, unknown>): ObjectInstance[] {
    const all = Array.from(this.objects.get(type)?.values() ?? []);
    const keys = Object.keys(where);
    return all
      .filter((o) => keys.every((k) => (k === 'id' ? o.id === where[k] : matches(Object.hasOwn(o.properties, k) ? o.properties[k] : undefined, where[k]))))
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  public countObjects(type?: string): number {
    if (type !== undefined) return this.objects.get(type)?.size ?? 0;
    let n = 0;
    for (const b of this.objects.values()) n += b.size;
    return n;
  }

  /** Links two existing objects, enforcing type constraints, link property types and cardinality. */
  public link(linkType: string, sourceId: string, targetId: string, properties: Record<string, any> = {}): LinkInstance {
    const lt = this.registry.getLinkType(linkType);
    if (!lt) throw new Error(`Unknown link type '${linkType}'`);
    if (!this.objects.get(lt.sourceType)?.has(sourceId)) throw new Error(`${linkType}: source ${lt.sourceType} '${sourceId}' not found`);
    if (!this.objects.get(lt.targetType)?.has(targetId)) throw new Error(`${linkType}: target ${lt.targetType} '${targetId}' not found`);
    const propErrors = linkPropertyErrors(lt, properties);
    if (propErrors.length) throw new Error(`Invalid ${linkType} link: ${propErrors.join('; ')}`);
    this.checkCardinality(lt, sourceId, targetId);
    const inst: LinkInstance = { id: this.newId(), linkType, sourceId, targetId, createdAt: this.now().toISOString() };
    if (Object.keys(properties).length) inst.properties = normalise(lt.properties ?? {}, properties, false);
    this.links.set(inst.id, inst);
    this.rev++;
    return clone(inst);
  }

  private checkCardinality(lt: LinkTypeDefinition, sourceId: string, targetId: string, ignoreId?: string): void {
    let fromSource = 0;
    let toTarget = 0;
    for (const l of this.links.values()) {
      if (l.linkType !== lt.name || l.id === ignoreId) continue;
      if (l.sourceId === sourceId && l.targetId === targetId) {
        throw new Error(`${lt.name}: '${sourceId}' is already linked to '${targetId}'`);
      }
      if (l.sourceId === sourceId) fromSource++;
      if (l.targetId === targetId) toTarget++;
    }
    const oneTarget = lt.cardinality === 'one-to-one' || lt.cardinality === 'many-to-one';
    const oneSource = lt.cardinality === 'one-to-one' || lt.cardinality === 'one-to-many';
    if (oneTarget && fromSource > 0) {
      throw new Error(`${lt.name} is ${lt.cardinality}: ${lt.sourceType} '${sourceId}' already has a ${lt.targetType}`);
    }
    if (oneSource && toTarget > 0) {
      throw new Error(`${lt.name} is ${lt.cardinality}: ${lt.targetType} '${targetId}' already has a ${lt.sourceType}`);
    }
  }

  public unlink(linkId: string): boolean {
    const removed = this.links.delete(linkId);
    if (removed) this.rev++;
    return removed;
  }

  /** Links of one type (or all), optionally only from a source id or to a target id. Sorted by creation then id. */
  public listLinks(filter: { linkType?: string; sourceId?: string; targetId?: string } = {}): LinkInstance[] {
    return Array.from(this.links.values())
      .filter((l) => (filter.linkType === undefined || l.linkType === filter.linkType) && (filter.sourceId === undefined || l.sourceId === filter.sourceId) && (filter.targetId === undefined || l.targetId === filter.targetId))
      .sort((a, b) => (a.createdAt === b.createdAt ? (a.id < b.id ? -1 : 1) : a.createdAt < b.createdAt ? -1 : 1))
      .map(clone);
  }

  public registerCustomComputation(expression: string, fn: CustomComputation): void {
    if (typeof fn !== 'function') throw new Error('Custom computation must be a function');
    Object.defineProperty(this.custom, expression, { value: fn, enumerable: true, writable: true, configurable: true });
  }

  /**
   * Computes a governed metric with its one canonical definition. With groupBy,
   * returns one row per distinct value (missing values group under null), sorted by group.
   */
  public aggregate(metricName: string, options: AggregateOptions | null = {}): AggregateRow[] {
    options ??= {};
    const metric = this.registry.getMetric(metricName);
    if (!metric) throw new Error(`Unknown metric '${metricName}'`);
    const type = this.registry.getObjectType(metric.objectType)!;
    for (const k of Object.keys(options.where ?? {})) {
      if (k !== 'id' && !Object.hasOwn(type.properties, k)) throw new Error(`Metric '${metricName}': '${metric.objectType}' has no property '${k}'`);
    }
    if (options.groupBy !== undefined && !Object.hasOwn(type.properties, options.groupBy)) {
      throw new Error(`Metric '${metricName}': cannot group by unknown property '${options.groupBy}'`);
    }
    const rows = this.matching(metric.objectType, options.where ?? {});
    if (options.groupBy === undefined) {
      return [{ group: null, value: this.compute(metric, rows), count: rows.length }];
    }
    const groups = new Map<string, { group: unknown; items: ObjectInstance[] }>();
    for (const o of rows) {
      const g = (Object.hasOwn(o.properties, options.groupBy) ? o.properties[options.groupBy] : undefined) ?? null;
      const key = canonicalJson(g); // key order inside json values must not split a group
      if (!groups.has(key)) groups.set(key, { group: g, items: [] });
      groups.get(key)!.items.push(o);
    }
    return Array.from(groups.entries())
      .sort(([a, ga], [b, gb]) => {
        // Numeric groups order by value (9 before 10), everything else by canonical JSON text.
        if (typeof ga.group === 'number' && typeof gb.group === 'number') return ga.group - gb.group;
        return a < b ? -1 : a > b ? 1 : 0;
      })
      .map(([, { group, items }]) => ({ group, value: this.compute(metric, items), count: items.length }));
  }

  private compute(metric: MetricDefinition, rows: ObjectInstance[]): number | null {
    if (metric.computation === 'custom') {
      const fn = Object.hasOwn(this.custom, metric.expression!) ? this.custom[metric.expression!] : undefined;
      if (!fn) throw new Error(`Metric '${metric.name}': no implementation for custom expression '${metric.expression}'`);
      const v = fn(rows.map(clone));
      if (v !== null && (typeof v !== 'number' || !Number.isFinite(v))) throw new Error(`Metric '${metric.name}': custom computation returned a non-number`);
      return v;
    }
    // Read by own property: a declared name like 'constructor' must not match Object.prototype members.
    const own = (r: ObjectInstance): unknown => (Object.hasOwn(r.properties, metric.property!) ? r.properties[metric.property!] : undefined);
    if (metric.computation === 'count') {
      return metric.property ? rows.filter((r) => own(r) !== undefined && own(r) !== null).length : rows.length;
    }
    const values = rows.map((r) => own(r)).filter((v): v is number => typeof v === 'number');
    if (values.length === 0) return metric.computation === 'sum' ? 0 : null;
    switch (metric.computation) {
      case 'sum':
      {
        // An intermediate overflow can cancel out (1e308 + 1e308 - 1e308); retry on halved values before giving up.
        const t = values.reduce((a, b) => a + b, 0);
        return finiteOrThrow(metric, Number.isFinite(t) ? t : values.reduce((a, b) => a + b / 2, 0) * 2);
      }
      case 'avg':
        // Plain sum/n keeps exact results (seven 1s average to 1); only when the total overflows,
        // fall back to dividing each value first so large finite values still average correctly.
        const total = values.reduce((a, b) => a + b, 0);
        return finiteOrThrow(metric, Number.isFinite(total) ? total / values.length : values.reduce((a, b) => a + b / values.length, 0));
      case 'min':
        return values.reduce((a, b) => (b < a ? b : a)); // not Math.min(...values): spreading a huge array overflows the stack
      case 'max':
        return values.reduce((a, b) => (b > a ? b : a));
    }
    return null;
  }

  /** A JSON-safe copy of all objects and links, in a stable order. */
  public snapshot(): StoreSnapshot {
    const objects: ObjectInstance[] = [];
    for (const type of Array.from(this.objects.keys()).sort()) objects.push(...this.matching(type, {}).map(clone));
    return { format: STORE_FORMAT, formatVersion: STORE_FORMAT_VERSION, savedAt: this.now().toISOString(), objects, links: this.listLinks() };
  }

  /**
   * Replaces the store contents with a snapshot. Every object and link is re-checked
   * against the registry; on any error nothing is changed.
   */
  public restore(snap: StoreSnapshot): void {
    if (!snap || snap.format !== STORE_FORMAT) throw new Error('Not an ontology store snapshot');
    if (snap.formatVersion !== STORE_FORMAT_VERSION) throw new Error(`Unsupported ontology store format version ${String(snap.formatVersion)}`);
    if (!Array.isArray(snap.objects) || !Array.isArray(snap.links)) throw new Error('Snapshot objects and links must be arrays');
    const staging = new OntologyStore(this.registry, { now: this.now, customComputations: this.custom, newId: this.newId });
    for (const o of snap.objects) {
      const def = o && this.registry.getObjectType(o.type);
      if (!def) throw new Error(`Snapshot object of unknown type '${String(o?.type)}'`);
      const check = this.registry.validateObject(o.type, o.properties);
      if (!check.valid) throw new Error(`Snapshot ${o.type} '${String(o.id)}': ${check.errors.join('; ')}`);
      if (!Number.isInteger(o.version) || o.version < 1) throw new Error(`Snapshot ${o.type} '${String(o.id)}': version must be a positive integer`);
      for (const k of ['createdAt', 'updatedAt'] as const) {
        if (typeof o[k] !== 'string' || !isDatetimeValue(o[k])) throw new Error(`Snapshot ${o.type} '${String(o.id)}': ${k} must be an ISO timestamp`);
      }
      if (String(o.properties[def.primaryKey]) !== o.id) throw new Error(`Snapshot ${o.type} '${String(o.id)}': id does not match primary key`);
      const b = staging.bucket(o.type);
      if (b.has(o.id)) throw new Error(`Snapshot has duplicate ${o.type} '${o.id}'`);
      b.set(o.id, clone({ id: o.id, type: o.type, version: o.version, properties: normalise(def.properties, o.properties, false), createdAt: canonicalDatetime(o.createdAt), updatedAt: canonicalDatetime(o.updatedAt) }));
    }
    for (const l of snap.links) {
      const lt = l && this.registry.getLinkType(l.linkType);
      if (!lt) throw new Error(`Snapshot link of unknown type '${String(l?.linkType)}'`);
      if (typeof l.id !== 'string' || !l.id || staging.links.has(l.id)) throw new Error(`Snapshot link has a missing or duplicate id`);
      if (typeof l.createdAt !== 'string' || !isDatetimeValue(l.createdAt)) throw new Error(`Snapshot link '${l.id}': createdAt must be an ISO timestamp`);
      if (!staging.objects.get(lt.sourceType)?.has(l.sourceId) || !staging.objects.get(lt.targetType)?.has(l.targetId)) {
        throw new Error(`Snapshot link '${l.id}' points at a missing object`);
      }
      const errs = linkPropertyErrors(lt, l.properties === undefined ? {} : l.properties); // null is malformed, not "absent"
      if (errs.length) throw new Error(`Snapshot link '${l.id}': ${errs.join('; ')}`);
      staging.checkCardinality(lt, l.sourceId, l.targetId);
      const restored: LinkInstance = { id: l.id, linkType: l.linkType, sourceId: l.sourceId, targetId: l.targetId, createdAt: canonicalDatetime(l.createdAt) };
      if (l.properties !== undefined) restored.properties = normalise(lt.properties ?? {}, l.properties, false); // drop any unknown top-level fields
      staging.links.set(l.id, clone(restored));
    }
    this.objects = staging.objects;
    this.links = staging.links;
    this.rev++;
  }

  /** Writes the snapshot atomically (temp file + rename), readable only by the owner. */
  public save(file: string): void {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify(this.snapshot(), null, 2), { mode: 0o600 });
      renameSync(tmp, file);
    } catch (e) {
      rmSync(tmp, { force: true });
      throw e;
    }
  }

  /** Loads a saved snapshot. A missing file leaves the store empty and returns false. */
  public load(file: string): boolean {
    if (!existsSync(file)) return false;
    let parsed: StoreSnapshot;
    try {
      parsed = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); // Windows editors may prepend a UTF-8 BOM
    } catch (e) {
      throw new Error(`Ontology store file is not valid JSON: ${(e as Error).message}`);
    }
    this.restore(parsed);
    return true;
  }
}

function linkPropertyErrors(lt: LinkTypeDefinition, properties: Record<string, any>): string[] {
  if (!properties || typeof properties !== 'object' || Array.isArray(properties)) return ['Link properties must be an object'];
  const schema = lt.properties ?? {};
  const errors: string[] = [];
  for (const k of Object.keys(properties)) if (!Object.hasOwn(schema, k)) errors.push(`Unknown link property '${k}'`);
  for (const [k, def] of Object.entries(schema)) {
    const v = Object.hasOwn(properties, k) ? properties[k] : undefined;
    if (v === undefined || v === null) {
      if (def.required) errors.push(`Missing required link property '${k}'`);
      continue;
    }
    const ok =
      def.type === 'string' ? typeof v === 'string' :
      def.type === 'number' ? typeof v === 'number' && Number.isFinite(v) :
      def.type === 'boolean' ? typeof v === 'boolean' :
      def.type === 'datetime' ? isDatetimeValue(v) :
      true;
    if (!ok) errors.push(`Link property '${k}' must be ${def.type}`);
  }
  return errors;
}
