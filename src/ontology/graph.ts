import { LineageEdge } from './types.ts';

export class LineageGraph {
  private edges = new Map<string, LineageEdge>();

  public addEdge(edge: LineageEdge): void {
    if (!edge.id || !edge.upstreamId || !edge.downstreamId) {
      throw new Error(`Invalid lineage edge: missing id, upstreamId, or downstreamId`);
    }
    this.edges.set(edge.id, { ...edge });
  }

  public getEdge(id: string): LineageEdge | undefined {
    return this.edges.get(id);
  }

  public listEdges(): LineageEdge[] {
    return Array.from(this.edges.values());
  }

  public getUpstream(objectId: string): LineageEdge[] {
    const results: LineageEdge[] = [];
    for (const edge of this.edges.values()) {
      if (edge.downstreamId === objectId) {
        results.push(edge);
      }
    }
    return results;
  }

  public getDownstream(objectId: string): LineageEdge[] {
    const results: LineageEdge[] = [];
    for (const edge of this.edges.values()) {
      if (edge.upstreamId === objectId) {
        results.push(edge);
      }
    }
    return results;
  }

  public impactAnalysis(objectId: string): { affectedObjectIds: string[]; totalAffected: number; paths: string[][] } {
    const visited = new Set<string>();
    const affectedObjectIds: string[] = [];
    const queue: { id: string; path: string[] }[] = [{ id: objectId, path: [objectId] }];
    const paths: string[][] = [];

    while (queue.length > 0) {
      const current = queue.shift()!;
      if (visited.has(current.id) && current.id !== objectId) continue;
      visited.add(current.id);

      const downstreamEdges = this.getDownstream(current.id);
      for (const edge of downstreamEdges) {
        if (!affectedObjectIds.includes(edge.downstreamId)) {
          affectedObjectIds.push(edge.downstreamId);
        }
        const nextPath = [...current.path, edge.downstreamId];
        paths.push(nextPath);
        queue.push({ id: edge.downstreamId, path: nextPath });
      }
    }

    return {
      affectedObjectIds,
      totalAffected: affectedObjectIds.length,
      paths,
    };
  }
}
