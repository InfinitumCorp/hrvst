import type { LineageEdge } from './types.ts';

/** A field reached by field-level impact analysis; field '*' means the whole object. */
export interface FieldRef {
  objectId: string;
  field: string;
}

export interface ImpactResult {
  affectedObjectIds: string[];
  totalAffected: number;
  /** One path per edge followed, from the start node; paths stop where a node repeats (cycles). */
  paths: string[][];
}

/** Date.parse alone accepts junk like '1' or 'March 3'; an audit timestamp must be ISO-8601. */
const ISO_DATE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?$/;

/** Date.parse rolls impossible dates (2026-02-31) over into the next month; reject them. */
function isRealCalendarDate(ts: string): boolean {
  const [y, m, d] = ts.slice(0, 10).split('-').map(Number);
  // setUTCFullYear: Date.UTC maps years 0-99 to 1900-1999, which would wrongly reject '0050-01-01'.
  const dt = new Date(0);
  dt.setUTCFullYear(y, m - 1, d);
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export class LineageGraph {
  private edges = new Map<string, LineageEdge>();

  public addEdge(edge: LineageEdge): void {
    if (!edge || !edge.id || !edge.upstreamId || !edge.downstreamId) {
      throw new Error(`Invalid lineage edge: missing id, upstreamId, or downstreamId`);
    }
    if (!edge.upstreamType || !edge.downstreamType || !edge.transformation) {
      throw new Error(`Invalid lineage edge '${edge.id}': missing upstreamType, downstreamType, or transformation`);
    }
    for (const k of ['id', 'upstreamId', 'upstreamType', 'downstreamId', 'downstreamType', 'transformation'] as const) {
      if (typeof edge[k] !== 'string') {
        throw new Error(`Invalid lineage edge '${String(edge.id)}': ${k} must be a string`);
      }
    }
    if (!edge.id.trim() || !edge.upstreamId.trim() || !edge.downstreamId.trim()) {
      throw new Error(`Invalid lineage edge '${edge.id}': id, upstreamId and downstreamId must not be blank`);
    }
    if (!edge.upstreamType.trim() || !edge.downstreamType.trim() || !edge.transformation.trim()) {
      throw new Error(`Invalid lineage edge '${edge.id}': upstreamType, downstreamType and transformation must not be blank`);
    }
    if (edge.upstreamId === edge.downstreamId) {
      throw new Error(`Invalid lineage edge '${edge.id}': an object cannot be its own upstream`);
    }
    if (typeof edge.timestamp !== 'string' || !ISO_DATE.test(edge.timestamp) || Number.isNaN(Date.parse(edge.timestamp)) || !isRealCalendarDate(edge.timestamp)) {
      throw new Error(`Invalid lineage edge '${edge.id}': timestamp must be an ISO date`);
    }
    if (this.edges.has(edge.id)) {
      // Lineage is an audit trail: an edge, once recorded, is not rewritten.
      throw new Error(`Lineage edge '${edge.id}' already exists`);
    }
    if (edge.fieldLevel != null && !Array.isArray(edge.fieldLevel)) {
      throw new Error(`Invalid lineage edge '${edge.id}': fieldLevel must be an array`);
    }
    for (const f of edge.fieldLevel ?? []) {
      if (!f || typeof f.upstreamField !== 'string' || typeof f.downstreamField !== 'string' || !f.upstreamField.trim() || !f.downstreamField.trim()) {
        throw new Error(`Invalid lineage edge '${edge.id}': field mappings need upstreamField and downstreamField`);
      }
    }
    // Frozen: getEdge/listEdges hand out the stored objects, and the audit trail must not be rewritable.
    const fieldLevel = edge.fieldLevel?.map((f) => Object.freeze({ ...f }));
    this.edges.set(edge.id, Object.freeze({ ...edge, fieldLevel: fieldLevel && Object.freeze(fieldLevel) as typeof fieldLevel }));
  }

  public getEdge(id: string): LineageEdge | undefined {
    return this.edges.get(id);
  }

  public listEdges(): LineageEdge[] {
    return Array.from(this.edges.values());
  }

  public getUpstream(objectId: string): LineageEdge[] {
    return this.listEdges().filter((e) => e.downstreamId === objectId);
  }

  public getDownstream(objectId: string): LineageEdge[] {
    return this.listEdges().filter((e) => e.upstreamId === objectId);
  }

  /** Everything downstream of objectId (transitively). Terminates on cycles. */
  public impactAnalysis(objectId: string): ImpactResult {
    return this.walk(objectId, (id) => this.getDownstream(id).map((e) => e.downstreamId));
  }

  /** Everything objectId was derived from (transitively): the provenance trail. */
  public provenance(objectId: string): ImpactResult {
    return this.walk(objectId, (id) => this.getUpstream(id).map((e) => e.upstreamId));
  }

  private walk(start: string, next: (id: string) => string[]): ImpactResult {
    const visited = new Set<string>([start]);
    const affected: string[] = [];
    const paths: string[][] = [];
    const queue: string[][] = [[start]];
    while (queue.length > 0) {
      const path = queue.shift()!;
      for (const id of next(path[path.length - 1])) {
        if (path.includes(id)) continue; // a cycle back into this path
        const nextPath = [...path, id];
        paths.push(nextPath);
        if (!visited.has(id)) {
          visited.add(id);
          affected.push(id);
          queue.push(nextPath);
        }
      }
    }
    return { affectedObjectIds: affected, totalAffected: affected.length, paths };
  }

  /**
   * Field/column-level impact: which downstream fields depend on objectId.field.
   * Edges with field mappings carry only the mapped fields; an edge without mappings
   * is an object-level dependency, so the whole downstream object ('*') is affected.
   */
  public fieldImpact(objectId: string, field: string): FieldRef[] {
    const key = (r: FieldRef) => `${r.objectId}\u0000${r.field}`;
    const seen = new Set<string>([key({ objectId, field })]);
    const out: FieldRef[] = [];
    const queue: FieldRef[] = [{ objectId, field }];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      for (const edge of this.getDownstream(cur.objectId)) {
        const targets: string[] = !edge.fieldLevel || edge.fieldLevel.length === 0
          ? ['*']
          : edge.fieldLevel.filter((m) => cur.field === '*' || m.upstreamField === cur.field).map((m) => m.downstreamField);
        for (const f of targets) {
          const ref = { objectId: edge.downstreamId, field: f };
          if (seen.has(key(ref))) continue;
          seen.add(key(ref));
          out.push(ref);
          queue.push(ref);
        }
      }
    }
    return out;
  }
}
