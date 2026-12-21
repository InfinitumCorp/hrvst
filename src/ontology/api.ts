/**
 * HTTP and agent surface of the HRVST ontology: one framework-free JSON router used by
 * src/server.ts under /v1/ontology (service token only) and callable directly in tests.
 *
 * Every request projects the live board (HrvstBackend.snapshot()) into a fresh ontology;
 * the hash-chained action audit log is shared across requests (and persisted when
 * HRVST_ONTOLOGY_AUDIT_FILE is set). Reads are: describe, search, traverse, aggregate,
 * lineage/impact and audit. Actions are planned with ActionExecutor.plan() for dry runs,
 * and committed through the domain (HrvstBackend) so the system of record really changes.
 *
 * Paths starting with 'me' are the person-scoped surface (/v1/ontology/me/...): the server
 * passes the caller's own board (HrvstBackend.snapshotFor(cid)) and a person actor, so the
 * domain's row- and column-level view applies (own silo, own credits and grants, other
 * people anonymous). Its audit route only returns that person's own entries, and its tool
 * descriptors point at the /me routes.
 */
import type { Board } from '../types.ts';
import type { HrvstBackend } from '../domain.ts';
import { OntologyRegistry } from './registry.ts';
import { OntologyStore } from './store.ts';
import { LineageGraph } from './graph.ts';
import { OntologyQuery, MAX_DEPTH, MAX_LIMIT, MAX_PATHS, type Direction, type Filter, type SearchOptions } from './query.ts';
import { AuditLog } from './audit.ts';
import { ActionExecutor, type ActionResult, type ActionRequest, type ActionStatus, type Actor } from './actions.ts';
import { HRVST_ONTOLOGY_VERSION, node, projectBoard, registerHrvstOntology } from './hrvst.ts';
import type { ActionTypeDefinition, LinkTypeDefinition, MetricDefinition, ObjectTypeDefinition } from './types.ts';

export interface OntologyRuntime {
  registry: OntologyRegistry;
  store: OntologyStore;
  lineage: LineageGraph;
  query: OntologyQuery;
  actions: ActionExecutor;
}

/** Projects a board snapshot into a fresh ontology sharing the given audit log. */
export function projectOntology(board: Board, audit: AuditLog, now: () => Date = () => new Date()): OntologyRuntime {
  const registry = registerHrvstOntology(new OntologyRegistry({ now }));
  const store = new OntologyStore(registry, { now });
  const lineage = new LineageGraph();
  projectBoard(board, registry, store, lineage);
  return { registry, store, lineage, query: new OntologyQuery(registry, store), actions: new ActionExecutor(registry, store, audit) };
}

export interface OntologyApiResponse {
  status: number;
  body: unknown;
}

export interface OntologyApiRequest {
  method: string;
  /** Path segments after /v1/ontology, e.g. ['actions', 'listPacket']. */
  path: string[];
  body?: Record<string, unknown>;
  query?: URLSearchParams;
  /** The authenticated caller (the server passes the service identity). */
  actor: Actor;
  board: Board;
  audit: AuditLog;
  /** Applies a planned action to the system of record. Defaults to hrvstCommit on the board's backend. */
  commit?: (plan: ActionResult) => void;
}

export interface OntologyTool {
  name: string;
  description: string;
  route: { method: 'GET' | 'POST'; path: string };
  inputSchema: Record<string, unknown>;
}

/** The service identity used for ontology HTTP calls (service token). */
export const SERVICE_ACTOR: Actor = { id: 'service', roles: ['service'] };

function bad(status: number, error: string): OntologyApiResponse {
  return { status, body: { error } };
}

function requireString(v: unknown, name: string): string {
  if (typeof v !== 'string' || !v.trim()) throw new Error(`${name} must be a non-empty string`);
  return v;
}

function optionalString(v: unknown, name: string): string | undefined {
  return v === undefined || v === null ? undefined : requireString(v, name);
}

function plainObject(v: unknown, name: string): Record<string, unknown> {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) throw new Error(`${name} must be an object`);
  return v as Record<string, unknown>;
}

function optionalInt(v: unknown, name: string): number | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'number' || !Number.isInteger(v)) throw new Error(`${name} must be an integer`);
  return v;
}

function stringList(v: unknown, name: string): string[] {
  if (!Array.isArray(v) || v.some((s) => typeof s !== 'string' || !s)) throw new Error(`${name} must be an array of strings`);
  return v as string[];
}

function filtersOf(v: unknown): Filter[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) throw new Error('filters must be an array');
  return v.map((f, i) => {
    const o = plainObject(f, `filters[${i}]`);
    const filter: Filter = { property: requireString(o.property, `filters[${i}].property`), op: requireString(o.op, `filters[${i}].op`) as Filter['op'] };
    if (o.value !== undefined) filter.value = o.value;
    return filter;
  });
}

function sortOf(v: unknown): SearchOptions['sort'] {
  if (v === undefined || v === null) return undefined;
  const o = plainObject(v, 'sort');
  const property = requireString(o.property, 'sort.property');
  if (o.direction !== undefined && o.direction !== 'asc' && o.direction !== 'desc') throw new Error('sort.direction must be asc or desc');
  return { property, ...(o.direction === undefined ? {} : { direction: o.direction }) };
}

function directionOf(v: unknown): Direction | undefined {
  if (v === undefined || v === null) return undefined;
  if (v !== 'out' && v !== 'in' && v !== 'both') throw new Error('direction must be out, in or both');
  return v;
}

function describeType(t: ObjectTypeDefinition) {
  return {
    name: t.name,
    version: t.version,
    primaryKey: t.primaryKey,
    ...(t.metadata?.description ? { description: t.metadata.description } : {}),
    tags: t.tags ?? [],
    deprecated: t.deprecated === true,
    properties: Object.entries(t.properties).map(([name, p]) => ({ name, type: p.type, required: p.required === true, ...(p.description ? { description: p.description } : {}) })),
  };
}

function describeLink(l: LinkTypeDefinition) {
  return {
    name: l.name,
    version: l.version,
    sourceType: l.sourceType,
    targetType: l.targetType,
    cardinality: l.cardinality,
    ...(l.description ? { description: l.description } : {}),
  };
}

function describeMetric(m: MetricDefinition) {
  return {
    name: m.name,
    version: m.version,
    objectType: m.objectType,
    computation: m.computation,
    ...(m.property ? { property: m.property } : {}),
    ...(m.description ? { description: m.description } : {}),
  };
}

function describeAction(a: ActionTypeDefinition) {
  return {
    name: a.name,
    version: a.version,
    objectType: a.objectType,
    kind: a.kind ?? 'update',
    ...(a.description ? { description: a.description } : {}),
    parameters: Object.entries(a.parameters).map(([name, p]) => ({ name, type: p.type, required: p.required === true })),
  };
}

/** MCP-style tool descriptors: what an AI agent can call, with the route that serves it. */
export function ontologyTools(base = '/v1/ontology'): OntologyTool[] {
  return [
    {
      name: 'ontology_describe',
      description: 'Describe the HRVST ontology: object types, link types, governed metrics, action types and the agent tools.',
      route: { method: 'GET', path: base },
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
      name: 'ontology_search',
      description: 'Filtered search over one ontology object type. All filters must match (AND).',
      route: { method: 'POST', path: `${base}/search` },
      inputSchema: {
        type: 'object',
        required: ['objectType'],
        additionalProperties: false,
        properties: {
          objectType: { type: 'string' },
          filters: {
            type: 'array',
            items: {
              type: 'object',
              required: ['property', 'op'],
              properties: {
                property: { type: 'string' },
                op: { type: 'string', enum: ['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'in', 'contains', 'prefix', 'exists'] },
                value: {},
              },
            },
          },
          sort: { type: 'object', required: ['property'], properties: { property: { type: 'string' }, direction: { type: 'string', enum: ['asc', 'desc'] } } },
          limit: { type: 'integer', minimum: 0, maximum: MAX_LIMIT },
          offset: { type: 'integer', minimum: 0 },
          select: { type: 'array', items: { type: 'string' } },
        },
      },
    },
    {
      name: 'ontology_traverse',
      description: 'Walk typed links from one object: neighbours, reachable set within a depth, or simple paths to a target.',
      route: { method: 'POST', path: `${base}/traverse` },
      inputSchema: {
        type: 'object',
        required: ['objectType', 'id'],
        additionalProperties: false,
        properties: {
          objectType: { type: 'string' },
          id: { type: 'string' },
          mode: { type: 'string', enum: ['neighbours', 'reachable', 'paths'], default: 'neighbours' },
          linkTypes: { type: 'array', items: { type: 'string' } },
          direction: { type: 'string', enum: ['out', 'in', 'both'] },
          maxDepth: { type: 'integer', minimum: 1, maximum: MAX_DEPTH },
          maxPaths: { type: 'integer', minimum: 1, maximum: MAX_PATHS },
          to: { type: 'object', required: ['objectType', 'id'], properties: { objectType: { type: 'string' }, id: { type: 'string' } } },
        },
      },
    },
    {
      name: 'ontology_aggregate',
      description: 'Compute a governed metric (one canonical definition), optionally grouped by a property and filtered by exact property values.',
      route: { method: 'POST', path: `${base}/aggregate` },
      inputSchema: {
        type: 'object',
        required: ['metric'],
        additionalProperties: false,
        properties: { metric: { type: 'string' }, where: { type: 'object' }, groupBy: { type: 'string' } },
      },
    },
    {
      name: 'ontology_lineage',
      description: 'Impact analysis and provenance: everything downstream of an object (or of one field), or everything it was derived from.',
      route: { method: 'POST', path: `${base}/lineage` },
      inputSchema: {
        type: 'object',
        required: ['objectType', 'id'],
        additionalProperties: false,
        properties: {
          objectType: { type: 'string' },
          id: { type: 'string' },
          direction: { type: 'string', enum: ['downstream', 'upstream'], default: 'downstream' },
          field: { type: 'string' },
        },
      },
    },
    {
      name: 'ontology_action',
      description: 'Run a governed action type on one object. dryRun: true returns the plan without committing; otherwise the change is applied to HRVST and written to the hash-chained audit log.',
      route: { method: 'POST', path: `${base}/actions/{name}` },
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: { objectId: { type: 'string' }, params: { type: 'object' }, dryRun: { type: 'boolean', default: false } },
      },
    },
    {
      name: 'ontology_audit',
      description: 'Read the append-only, hash-chained audit log of ontology action attempts, with its chain verification.',
      route: { method: 'GET', path: `${base}/audit` },
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: { objectType: { type: 'string' }, objectId: { type: 'string' }, actor: { type: 'string' }, actionName: { type: 'string' } },
      },
    },
  ];
}

function describe(ontology: OntologyRuntime, base = '/v1/ontology'): Record<string, unknown> {
  const { registry } = ontology;
  return {
    name: 'hrvst-ontology',
    version: HRVST_ONTOLOGY_VERSION,
    objectTypes: registry.listObjectTypes().map(describeType),
    linkTypes: registry.listLinkTypes().map(describeLink),
    metrics: registry.listMetrics().map(describeMetric),
    actions: registry.listActions().map(describeAction),
    tools: ontologyTools(base),
  };
}

function statusOf(status: ActionStatus): number {
  switch (status) {
    case 'planned':
    case 'applied':
      return 200;
    case 'not_found':
      return 404;
    case 'denied':
      return 403;
    case 'precondition_failed':
      return 409;
    default:
      return 400;
  }
}

/** Error status for engine errors: unknown type/metric/object is 404, a bad argument is 400. */
function errorStatus(message: string): number {
  return /^Unknown (object type|metric)|not found$/.test(message) ? 404 : 400;
}

/**
 * Applies a planned ontology action to the real HRVST backend (the system of record).
 * Throwing rejects the action; ActionExecutor records the rejection in the audit log.
 */
export function hrvstCommit(backend: HrvstBackend, plan: ActionResult): void {
  const after = (plan.after ?? {}) as Record<string, unknown>;
  switch (plan.action) {
    case 'listPacket':
      backend.decide(plan.objectId, 'list', after.priceCredits as number);
      return;
    case 'keepPacket':
      backend.decide(plan.objectId, 'keep');
      return;
    case 'cancelMission':
      backend.cancelMission(plan.objectId);
      return;
    case 'markSignalDelivered':
      backend.markDelivered(plan.objectId);
      return;
    default:
      throw new Error(`Action '${plan.action}' has no HRVST commit path`);
  }
}

/** Routes one ontology request. Never throws: errors come back as { status, body: { error } }. */
export function ontologyRoute(req: OntologyApiRequest): OntologyApiResponse {
  const method = (req.method || 'GET').toUpperCase();
  const body = req.body ?? {};
  // 'me/...' is the person-scoped surface; the board it projects is already that person's view.
  const personal = req.path[0] === 'me';
  const [sub, name, extra] = personal ? req.path.slice(1) : req.path;
  try {
    if (personal && !req.actor.roles?.includes('person')) return bad(403, 'the personal ontology is for a signed-in person');
    const ontology = projectOntology(req.board, req.audit);
    const { registry, store, lineage, query, actions } = ontology;

    if (!sub) {
      if (method !== 'GET') return bad(405, 'method not allowed');
      const model = describe(ontology, personal ? '/v1/ontology/me' : '/v1/ontology');
      return { status: 200, body: personal ? { ...model, scope: { view: 'person', actor: req.actor.id } } : model };
    }

    if (sub === 'search') {
      if (method !== 'POST') return bad(405, 'method not allowed');
      const objectType = requireString(body.objectType, 'objectType');
      const options: SearchOptions = { filters: filtersOf(body.filters) };
      const sort = sortOf(body.sort);
      if (sort) options.sort = sort;
      const limit = optionalInt(body.limit, 'limit');
      if (limit !== undefined) options.limit = limit;
      const offset = optionalInt(body.offset, 'offset');
      if (offset !== undefined) options.offset = offset;
      if (body.select !== undefined) options.select = stringList(body.select, 'select');
      return { status: 200, body: query.search(objectType, options) };
    }

    if (sub === 'traverse') {
      if (method !== 'POST') return bad(405, 'method not allowed');
      const objectType = requireString(body.objectType, 'objectType');
      const id = requireString(body.id, 'id');
      const mode = body.mode === undefined ? 'neighbours' : body.mode;
      if (mode !== 'neighbours' && mode !== 'reachable' && mode !== 'paths') throw new Error('mode must be neighbours, reachable or paths');
      const linkTypes = body.linkTypes === undefined ? undefined : stringList(body.linkTypes, 'linkTypes');
      const direction = directionOf(body.direction);
      const maxDepth = optionalInt(body.maxDepth, 'maxDepth');
      const maxPaths = optionalInt(body.maxPaths, 'maxPaths');
      const walk = { ...(linkTypes ? { linkTypes } : {}), ...(direction ? { direction } : {}) };
      if (mode === 'neighbours') return { status: 200, body: { mode, items: query.neighbours(objectType, id, walk) } };
      if (mode === 'reachable') {
        return { status: 200, body: { mode, items: query.reachable(objectType, id, { ...walk, ...(maxDepth === undefined ? {} : { maxDepth }) }) } };
      }
      const to = plainObject(body.to, 'to');
      const target = { type: requireString(to.objectType, 'to.objectType'), id: requireString(to.id, 'to.id') };
      return {
        status: 200,
        body: {
          mode,
          paths: query.paths({ type: objectType, id }, target, {
            ...walk,
            ...(maxDepth === undefined ? {} : { maxDepth }),
            ...(maxPaths === undefined ? {} : { maxPaths }),
          }),
        },
      };
    }

    if (sub === 'aggregate') {
      if (method !== 'POST') return bad(405, 'method not allowed');
      const metric = requireString(body.metric, 'metric');
      const where = body.where === undefined ? undefined : plainObject(body.where, 'where');
      const groupBy = optionalString(body.groupBy, 'groupBy');
      return { status: 200, body: { metric, rows: store.aggregate(metric, { ...(where ? { where } : {}), ...(groupBy ? { groupBy } : {}) }) } };
    }

    if (sub === 'lineage') {
      if (method !== 'POST') return bad(405, 'method not allowed');
      const objectType = requireString(body.objectType, 'objectType');
      const id = requireString(body.id, 'id');
      // An unknown object (or one outside a person's view) is not found, never an empty answer.
      if (!store.getObject(objectType, id)) throw new Error(`${objectType} '${id}' not found`);
      const ref = node(objectType, id);
      const direction = body.direction === undefined ? 'downstream' : body.direction;
      if (direction !== 'downstream' && direction !== 'upstream') throw new Error('direction must be downstream or upstream');
      const field = optionalString(body.field, 'field');
      if (field !== undefined) {
        // Field-level impact always runs downstream (what depends on this field).
        return { status: 200, body: { object: ref, field, direction: 'downstream', refs: lineage.fieldImpact(ref, field) } };
      }
      const result = direction === 'upstream' ? lineage.provenance(ref) : lineage.impactAnalysis(ref);
      return { status: 200, body: { object: ref, direction, ...result } };
    }

    if (sub === 'audit') {
      if (method !== 'GET') return bad(405, 'method not allowed');
      const q = req.query;
      const entries = req.audit.entries({
        ...(q?.get('objectType') ? { objectType: q.get('objectType')! } : {}),
        ...(q?.get('objectId') ? { objectId: q.get('objectId')! } : {}),
        // A person only ever sees their own attempts; the service may filter by any actor.
        ...(personal ? { actor: req.actor.id } : q?.get('actor') ? { actor: q.get('actor')! } : {}),
        ...(q?.get('actionName') ? { actionName: q.get('actionName')! } : {}),
      });
      return { status: 200, body: { entries, head: req.audit.head(), verify: req.audit.verify() } };
    }

    if (sub === 'actions' && name && extra === undefined) {
      if (method !== 'POST') return bad(405, 'method not allowed');
      const objectId = optionalString(body.objectId, 'objectId');
      const params = body.params === undefined ? {} : plainObject(body.params, 'params');
      const request: ActionRequest = { ...(objectId === undefined ? {} : { objectId }), params };
      if (!registry.getAction(name)) return { status: 404, body: actions.plan(name, req.actor, request) };
      if (body.dryRun === true) {
        const plan = actions.plan(name, req.actor, request);
        return { status: statusOf(plan.status), body: plan };
      }
      const commit = req.commit ?? (() => { throw new Error('no commit path is configured for ontology actions'); });
      const result = actions.execute(name, req.actor, request, { commit });
      return { status: statusOf(result.status), body: result };
    }

    return bad(404, 'not found');
  } catch (error) {
    const message = error instanceof Error ? error.message : 'bad request';
    return bad(errorStatus(message), message);
  }
}
