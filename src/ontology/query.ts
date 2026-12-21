/**
 * Ontology query engine over an OntologyStore: filtered object search with typed
 * operators, sorting, paging and column selection; link traversal (neighbours,
 * reachable sets and multi-hop simple paths with hard depth limits).
 *
 * Indexes (property equality per object type, and link adjacency) are built on
 * first use and rebuilt only when the store revision changes, so repeated agent
 * queries over an unchanged store do not rescan every object.
 */
import type { OntologyRegistry } from './registry.ts';
import type { OntologyStore } from './store.ts';
import type { LinkInstance, ObjectInstance } from './types.ts';

export type FilterOp = 'eq' | 'ne' | 'gt' | 'gte' | 'lt' | 'lte' | 'in' | 'contains' | 'prefix' | 'exists';

export interface Filter {
  property: string;
  op: FilterOp;
  value?: unknown;
}

export interface SearchOptions {
  filters?: Filter[];
  sort?: { property: string; direction?: 'asc' | 'desc' };
  limit?: number;
  offset?: number;
  /** Only these properties are returned (the primary key is always kept). */
  select?: string[];
}

export interface SearchResult {
  total: number;
  items: ObjectInstance[];
}

export type Direction = 'out' | 'in' | 'both';

export interface NodeRef {
  type: string;
  id: string;
}

export interface Neighbour {
  type: string;
  id: string;
  linkType: string;
  linkId: string;
  direction: 'out' | 'in';
}

export interface TraverseOptions {
  linkTypes?: string[];
  direction?: Direction;
  maxDepth?: number;
}

export interface PathStep {
  type: string;
  id: string;
  /** The link used to reach this step (absent on the first step). */
  via?: { linkType: string; linkId: string; direction: 'out' | 'in' };
}

export interface PathOptions extends TraverseOptions {
  maxPaths?: number;
}

/** Absolute upper bounds so one agent query cannot walk the whole graph without limit. */
export const MAX_DEPTH = 6;
export const MAX_PATHS = 100;
export const MAX_LIMIT = 1000;
/** Partial paths kept per depth while searching; beyond this the search stops expanding. */
export const MAX_FRONTIER = 10000;

const FILTER_OPS = new Set<FilterOp>(['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'in', 'contains', 'prefix', 'exists']);

const key = (type: string, id: string) => `${type}\u0000${id}`;

function compare(a: unknown, b: unknown): number {
  if (a === b) return 0;
  if (a === undefined || a === null) return 1; // missing values sort last
  if (b === undefined || b === null) return -1;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  // Mixed scalar types (json properties) rank by type first, else text comparison is not a consistent order.
  const ra = typeof a === 'number' ? 0 : typeof a === 'string' ? 1 : 2;
  const rb = typeof b === 'number' ? 0 : typeof b === 'string' ? 1 : 2;
  if (ra !== rb) return ra - rb;
  const sa = typeof a === 'string' ? a : JSON.stringify(a);
  const sb = typeof b === 'string' ? b : JSON.stringify(b);
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

function boundedInt(v: unknown, name: string, min: number, max: number, fallback: number): number {
  if (v === undefined || v === null) return fallback;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min) throw new Error(`${name} must be an integer >= ${min}`);
  return Math.min(v, max);
}

export class OntologyQuery {
  private registry: OntologyRegistry;
  private store: OntologyStore;
  private indexedAt = -1;
  private eqIndex = new Map<string, Map<string, Map<string, Set<string>>>>(); // type -> prop -> json(value) -> ids
  private adjacency = new Map<string, LinkInstance[]>(); // key(type,id) -> links touching it
  private objectsByType = new Map<string, ObjectInstance[]>();

  constructor(registry: OntologyRegistry, store: OntologyStore) {
    this.registry = registry;
    this.store = store;
  }

  /** Rebuilds the indexes if the store changed since they were built. */
  private refresh(): void {
    if (this.indexedAt === this.store.revision) return;
    this.eqIndex.clear();
    this.adjacency.clear();
    this.objectsByType.clear();
    for (const t of this.registry.listObjectTypes()) {
      const objs = this.store.listObjects(t.name);
      this.objectsByType.set(t.name, objs);
      const byProp = new Map<string, Map<string, Set<string>>>();
      for (const o of objs) {
        for (const [p, v] of Object.entries(o.properties)) {
          if (v === null || typeof v === 'object') continue;
          let byVal = byProp.get(p);
          if (!byVal) byProp.set(p, (byVal = new Map()));
          const k = JSON.stringify(v);
          let ids = byVal.get(k);
          if (!ids) byVal.set(k, (ids = new Set()));
          ids.add(o.id);
        }
      }
      this.eqIndex.set(t.name, byProp);
    }
    for (const l of this.store.listLinks()) {
      const lt = this.registry.getLinkType(l.linkType);
      if (!lt) continue;
      for (const k of new Set([key(lt.sourceType, l.sourceId), key(lt.targetType, l.targetId)])) {
        let arr = this.adjacency.get(k);
        if (!arr) this.adjacency.set(k, (arr = []));
        arr.push(l);
      }
    }
    this.indexedAt = this.store.revision;
  }

  private typeOrThrow(type: string) {
    const def = this.registry.getObjectType(type);
    if (!def) throw new Error(`Unknown object type '${type}'`);
    return def;
  }

  private checkFilter(type: string, f: Filter): void {
    const def = this.typeOrThrow(type);
    if (!f || typeof f !== 'object' || Array.isArray(f)) throw new Error('Filter must be an object');
    if (!FILTER_OPS.has(f.op)) throw new Error(`Unknown filter operator '${String(f.op)}'`);
    if (f.property !== 'id' && !Object.hasOwn(def.properties, f.property)) throw new Error(`'${type}' has no property '${String(f.property)}'`);
    const ptype = f.property === 'id' ? 'string' : def.properties[f.property].type;
    // Objects compare by reference, so eq would match nothing and ne everything.
    if ((f.op === 'eq' || f.op === 'ne') && f.value !== null && typeof f.value === 'object') throw new Error(`Filter '${f.property}' ${f.op}: value must be a scalar`);
    if (f.op === 'in' && !Array.isArray(f.value)) throw new Error(`Filter '${f.property}' in: value must be an array`);
    if ((f.op === 'contains' || f.op === 'prefix') && (ptype !== 'string' || typeof f.value !== 'string')) {
      throw new Error(`Filter '${f.property}' ${f.op}: needs a string property and a string value`);
    }
    if (['gt', 'gte', 'lt', 'lte'].includes(f.op)) {
      const ok = ptype === 'number' ? typeof f.value === 'number' && Number.isFinite(f.value) : (ptype === 'string' || ptype === 'datetime') && typeof f.value === 'string';
      if (!ok) throw new Error(`Filter '${f.property}' ${f.op}: value does not suit a ${ptype} property`);
      // An unparseable instant would compare as NaN and silently match nothing.
      if (ptype === 'datetime' && Number.isNaN(Date.parse(f.value as string))) throw new Error(`Filter '${f.property}' ${f.op}: value is not a valid datetime`);
    }
    // eq/ne on an unparseable instant would compare as NaN: eq matches nothing, ne matches everything.
    if (ptype === 'datetime' && (f.op === 'eq' || f.op === 'ne') && typeof f.value === 'string' && Number.isNaN(Date.parse(f.value))) throw new Error(`Filter '${f.property}' ${f.op}: value is not a valid datetime`);
    if (f.op === 'exists' && f.value !== undefined && f.value !== null && typeof f.value !== 'boolean') throw new Error(`Filter '${f.property}' exists: value must be boolean`);
  }

  private matches(o: ObjectInstance, f: Filter, ptype: string): boolean {
    const v = f.property === 'id' ? o.id : Object.hasOwn(o.properties, f.property) ? o.properties[f.property] : undefined;
    const present = v !== undefined && v !== null;
    // Datetimes compare as instants, not as text.
    const num = (x: unknown) => (ptype === 'datetime' && typeof x === 'string' ? Date.parse(x) : x);
    switch (f.op) {
      case 'eq':
        return ptype === 'datetime' && present ? num(v) === num(f.value) : (v ?? null) === (f.value ?? null);
      case 'ne':
        return ptype === 'datetime' && present ? num(v) !== num(f.value) : (v ?? null) !== (f.value ?? null);
      case 'gt':
        return present && compare(num(v), num(f.value)) > 0;
      case 'gte':
        return present && compare(num(v), num(f.value)) >= 0;
      case 'lt':
        return present && compare(num(v), num(f.value)) < 0;
      case 'lte':
        return present && compare(num(v), num(f.value)) <= 0;
      case 'in':
        if (ptype === 'datetime' && present) return (f.value as unknown[]).some((x) => typeof x === 'string' && num(x) === num(v));
        return (f.value as unknown[]).some((x) => (x ?? null) === (v ?? null));
      case 'contains':
        return typeof v === 'string' && v.toLowerCase().includes((f.value as string).toLowerCase());
      case 'prefix':
        return typeof v === 'string' && v.startsWith(f.value as string);
      case 'exists':
        return present === (f.value ?? true);
    }
  }

  /** Filtered, sorted, paged search over one object type. All filters must match (AND). */
  public search(type: string, options: SearchOptions = {}): SearchResult {
    const def = this.typeOrThrow(type);
    options ??= {};
    if (typeof options !== 'object' || Array.isArray(options)) throw new Error('options must be an object');
    const filters = options.filters ?? [];
    if (!Array.isArray(filters)) throw new Error('filters must be an array');
    for (const f of filters) this.checkFilter(type, f);
    if (options.sort === null) options = { ...options, sort: undefined };
    if (options.sort != null && (typeof options.sort !== 'object' || Array.isArray(options.sort))) throw new Error('sort must be an object');
    if (options.sort && options.sort.property !== 'id' && !Object.hasOwn(def.properties, options.sort.property)) {
      throw new Error(`Cannot sort '${type}' by unknown property '${String(options.sort.property)}'`);
    }
    if (options.sort?.direction && options.sort.direction !== 'asc' && options.sort.direction !== 'desc') throw new Error('sort direction must be asc or desc');
    if (options.select != null && !Array.isArray(options.select)) throw new Error('select must be an array of property names');
    for (const p of options.select ?? []) {
      if (p !== 'id' && !Object.hasOwn(def.properties, p)) throw new Error(`Cannot select unknown property '${String(p)}' of '${type}'`);
    }
    const limit = boundedInt(options.limit, 'limit', 0, MAX_LIMIT, 100);
    const offset = boundedInt(options.offset, 'offset', 0, Number.MAX_SAFE_INTEGER, 0);
    this.refresh();

    let candidates = this.objectsByType.get(type) ?? [];
    // Narrow with the equality index when a scalar eq filter is present.
    const eq = filters.find((f) => f.op === 'eq' && f.property !== 'id' && f.value !== undefined && f.value !== null && typeof f.value !== 'object' && def.properties[f.property].type !== 'datetime');
    if (eq) {
      const ids = this.eqIndex.get(type)?.get(eq.property)?.get(JSON.stringify(eq.value)) ?? new Set<string>();
      candidates = candidates.filter((o) => ids.has(o.id));
    }
    let rows = candidates.filter((o) => filters.every((f) => this.matches(o, f, f.property === 'id' ? 'string' : def.properties[f.property].type)));
    if (options.sort) {
      const { property, direction } = options.sort;
      const sign = direction === 'desc' ? -1 : 1;
      const isDate = property !== 'id' && def.properties[property].type === 'datetime';
      const get = (o: ObjectInstance) => {
        const v = property === 'id' ? o.id : Object.hasOwn(o.properties, property) ? o.properties[property] : undefined;
        // Datetimes sort as instants, not as text (offsets differ); unparseable values fall back to text.
        if (isDate && typeof v === 'string') {
          const t = Date.parse(v);
          if (Number.isFinite(t)) return t;
        }
        return v;
      };
      rows = [...rows].sort((a, b) => {
        const av = get(a);
        const bv = get(b);
        // Missing values stay last in either direction.
        if ((av === undefined || av === null) !== (bv === undefined || bv === null)) return av === undefined || av === null ? 1 : -1;
        return sign * compare(av, bv) || compare(a.id, b.id);
      });
    }
    const page = rows.slice(offset, offset + limit).map((o) => structuredClone(o));
    if (options.select) {
      const keep = new Set([...options.select, def.primaryKey]);
      for (const o of page) for (const k of Object.keys(o.properties)) if (!keep.has(k)) delete o.properties[k];
    }
    return { total: rows.length, items: page };
  }

  private checkTraverse(options: TraverseOptions): { linkTypes?: Set<string>; direction: Direction } {
    options ??= {};
    const direction = options.direction ?? 'both';
    if (!['out', 'in', 'both'].includes(direction)) throw new Error('direction must be out, in or both');
    if (options.linkTypes != null && !Array.isArray(options.linkTypes)) throw new Error('linkTypes must be an array of link type names');
    for (const lt of options.linkTypes ?? []) if (!this.registry.getLinkType(lt)) throw new Error(`Unknown link type '${lt}'`);
    return { linkTypes: options.linkTypes ? new Set(options.linkTypes) : undefined, direction };
  }

  private step(node: NodeRef, linkTypes: Set<string> | undefined, direction: Direction): Neighbour[] {
    const out: Neighbour[] = [];
    for (const l of this.adjacency.get(key(node.type, node.id)) ?? []) {
      if (linkTypes && !linkTypes.has(l.linkType)) continue;
      const lt = this.registry.getLinkType(l.linkType)!;
      if (direction !== 'in' && lt.sourceType === node.type && l.sourceId === node.id) {
        out.push({ type: lt.targetType, id: l.targetId, linkType: l.linkType, linkId: l.id, direction: 'out' });
      }
      if (direction !== 'out' && lt.targetType === node.type && l.targetId === node.id) {
        out.push({ type: lt.sourceType, id: l.sourceId, linkType: l.linkType, linkId: l.id, direction: 'in' });
      }
    }
    return out;
  }

  private requireObject(type: string, id: string): void {
    if (typeof type !== 'string' || typeof id !== 'string') throw new Error('Object reference needs a string type and a string id');
    this.typeOrThrow(type);
    if (!this.store.getObject(type, id)) throw new Error(`${type} '${id}' not found`);
  }

  /** Objects one link away, in link creation order. */
  public neighbours(type: string, id: string, options: Omit<TraverseOptions, 'maxDepth'> = {}): Neighbour[] {
    this.requireObject(type, id);
    const { linkTypes, direction } = this.checkTraverse(options);
    this.refresh();
    return this.step({ type, id }, linkTypes, direction);
  }

  /** Every object reachable within maxDepth links (breadth first), with its shortest distance. */
  public reachable(type: string, id: string, options: TraverseOptions = {}): (NodeRef & { depth: number })[] {
    this.requireObject(type, id);
    const { linkTypes, direction } = this.checkTraverse(options);
    const maxDepth = boundedInt(options?.maxDepth, 'maxDepth', 1, MAX_DEPTH, 2);
    this.refresh();
    const seen = new Set([key(type, id)]);
    const result: (NodeRef & { depth: number })[] = [];
    let frontier: NodeRef[] = [{ type, id }];
    for (let depth = 1; depth <= maxDepth && frontier.length; depth++) {
      const next: NodeRef[] = [];
      for (const n of frontier) {
        for (const nb of this.step(n, linkTypes, direction)) {
          const k = key(nb.type, nb.id);
          if (seen.has(k)) continue;
          seen.add(k);
          result.push({ type: nb.type, id: nb.id, depth });
          next.push({ type: nb.type, id: nb.id });
        }
      }
      frontier = next;
    }
    return result;
  }

  /**
   * Simple paths (no repeated object) from one object to another, at most maxDepth
   * links long, shortest first, capped at maxPaths.
   */
  public paths(from: NodeRef, to: NodeRef, options: PathOptions = {}): PathStep[][] {
    if (!from || typeof from !== 'object' || !to || typeof to !== 'object') throw new Error('paths needs from and to object references');
    this.requireObject(from.type, from.id);
    this.requireObject(to.type, to.id);
    const { linkTypes, direction } = this.checkTraverse(options);
    const maxDepth = boundedInt(options?.maxDepth, 'maxDepth', 1, MAX_DEPTH, 3);
    const maxPaths = boundedInt(options?.maxPaths, 'maxPaths', 1, MAX_PATHS, 10);
    this.refresh();
    const target = key(to.type, to.id);
    const found: PathStep[][] = [];
    // Breadth first over partial paths, so shorter paths come out first.
    let layer: PathStep[][] = [[{ type: from.type, id: from.id }]];
    for (let depth = 1; depth <= maxDepth && layer.length && found.length < maxPaths; depth++) {
      const next: PathStep[][] = [];
      for (const path of layer) {
        const last = path[path.length - 1];
        const onPath = new Set(path.map((s) => key(s.type, s.id)));
        for (const nb of this.step(last, linkTypes, direction)) {
          const k = key(nb.type, nb.id);
          if (onPath.has(k)) continue;
          const extended = [...path, { type: nb.type, id: nb.id, via: { linkType: nb.linkType, linkId: nb.linkId, direction: nb.direction } }];
          if (k === target) {
            found.push(extended);
            if (found.length >= maxPaths) return found;
          } else if (next.length < MAX_FRONTIER) {
            next.push(extended);
          }
        }
      }
      layer = next;
    }
    return found;
  }
}
