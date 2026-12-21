import type { LineageEdge } from './types.ts';
import { isDatetimeValue } from './registry.ts';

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

export class LineageGraph {
  private edges = new Map<string, LineageEdge>();

  public addEdge(edge: LineageEdge): void {
    const ok = (v: unknown) => typeof v === 'string' && v !== '';
    if (!edge || !ok(edge.id) || !ok(edge.upstreamId) || !ok(edge.downstreamId)) {
      throw new Error(`Invalid lineage edge: missing id, upstreamId, or downstreamId`);
    }
    if (!ok(edge.upstreamType) || !ok(edge.downstreamType) || !ok(edge.transformation)) {
      throw new Error(`Invalid lineage edge '${edge.id}': missing upstreamType, downstreamType, or transformation`);
    }
    if (edge.upstreamId === edge.downstreamId) {
      throw new Error(`Invalid lineage edge '${edge.id}': an object cannot be its own upstream`);
    }
    if (typeof edge.timestamp !== 'string' || !isDatetimeValue(edge.timestamp)) {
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
      if (!f || !ok(f.upstreamField) || !ok(f.downstreamField)) {
        throw new Error(`Invalid lineage edge '${edge.id}': field mappings need upstreamField and downstreamField`);
      }
    }
    this.edges.set(edge.id, structuredClone({ ...edge, fieldLevel: edge.fieldLevel?.map((f) => ({ ...f })) }));
  }

  public getEdge(id: string): LineageEdge | undefined {
    const e = this.edges.get(id);
    return e ? structuredClone(e) : undefined;
  }

  public listEdges(): LineageEdge[] {
    return Array.from(this.edges.values(), (e) => structuredClone(e));
  }

  /** Internal, uncloned view for traversals (callers must not mutate or leak the edges). */
  private rawDownstream(objectId: string): LineageEdge[] {
    return Array.from(this.edges.values()).filter((e) => e.upstreamId === objectId);
  }

  public getUpstream(objectId: string): LineageEdge[] {
    return Array.from(this.edges.values()).filter((e) => e.downstreamId === objectId).map((e) => structuredClone(e));
  }

  public getDownstream(objectId: string): LineageEdge[] {
    return Array.from(this.edges.values()).filter((e) => e.upstreamId === objectId).map((e) => structuredClone(e));
  }

  /** Everything downstream of objectId (transitively). Terminates on cycles. */
  public impactAnalysis(objectId: string): ImpactResult {
    return this.walk(objectId, (id) => this.rawDownstream(id).map((e) => e.downstreamId));
  }

  /** Everything objectId was derived from (transitively): the provenance trail. */
  public provenance(objectId: string): ImpactResult {
    return this.walk(objectId, (id) => Array.from(this.edges.values()).filter((e) => e.downstreamId === id).map((e) => e.upstreamId));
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
      for (const edge of this.rawDownstream(cur.objectId)) {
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
