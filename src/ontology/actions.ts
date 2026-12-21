/**
 * Governed ontology actions: typed parameters, RBAC/ABAC row- and column-level
 * policies (deny by default), pre-conditions, dry-run planning, and an audit entry in
 * the hash-chained AuditLog for every committed attempt (applied, denied or rejected).
 */
import { parseDatetime, type OntologyRegistry } from './registry.ts';
import type { OntologyStore } from './store.ts';
import { canonicalJson } from './audit.ts';
import type { AuditLog } from './audit.ts';
import type { ActionTypeDefinition, AuditLogEntry, ObjectInstance, PolicyRule } from './types.ts';

export interface Actor {
  id: string;
  roles?: string[];
  attributes?: Record<string, unknown>;
}

export interface ActionRequest {
  /** Target object id (update and delete actions). */
  objectId?: string;
  params?: Record<string, unknown>;
}

export type ActionStatus = 'planned' | 'applied' | 'not_found' | 'invalid' | 'denied' | 'precondition_failed';

export interface ActionResult {
  ok: boolean;
  status: ActionStatus;
  dryRun: boolean;
  action: string;
  kind: 'update' | 'create' | 'delete';
  objectType: string;
  objectId: string;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  changedFields: string[];
  errors: string[];
  audit?: AuditLogEntry;
}

export interface PolicyDecision {
  allowed: boolean;
  reason?: string;
  /** Properties the actor may write; null means any. */
  columns: Set<string> | null;
}

function ruleMatches(rule: PolicyRule, actor: Actor, object: unknown): boolean {
  // roles must be a real array: String.prototype.includes would match substrings ('superadmin' ⊇ 'admin')
  if (rule.role !== undefined && !(Array.isArray(actor.roles) && actor.roles.includes(rule.role))) return false;
  if (rule.attribute !== undefined) {
    const v = Object.hasOwn(actor.attributes ?? {}, rule.attribute) ? actor.attributes![rule.attribute] : undefined;
    if (rule.attributeEquals !== undefined ? v !== rule.attributeEquals : !v) return false;
  }
  if (rule.condition) {
    try {
      if (!rule.condition({ actor: actor.id, attributes: { ...(actor.attributes ?? {}) }, object: structuredClone(object) })) return false;
    } catch {
      return false; // a policy that throws never grants access
    }
  }
  return true;
}

/** Evaluates an action's policies for an actor and target object. A matching deny rule wins. */
export function evaluatePolicies(policies: PolicyRule[] | undefined, actor: Actor, object: unknown): PolicyDecision {
  if (!policies || policies.length === 0) return { allowed: false, reason: 'no policy grants this action', columns: null };
  const matched = policies.filter((r) => ruleMatches(r, actor, object));
  const deny = matched.find((r) => r.allowed === false);
  if (deny) return { allowed: false, reason: deny.description ?? 'denied by policy', columns: null };
  const allows = matched.filter((r) => r.allowed !== false);
  if (allows.length === 0) return { allowed: false, reason: 'no policy grants this action', columns: null };
  if (allows.some((r) => !r.columns)) return { allowed: true, columns: null };
  return { allowed: true, columns: new Set(allows.flatMap((r) => r.columns!)) };
}

function iso(v: unknown): unknown {
  return v instanceof Date ? v.toISOString() : v;
}

/** Datetimes are stored in one canonical form, so the same instant written differently is not a change. */
function normalise(type: { properties: Record<string, { type: string }> }, prop: string, v: unknown): unknown {
  v = iso(v);
  if (typeof v === 'string' && Object.hasOwn(type.properties, prop) && type.properties[prop].type === 'datetime') {
    const t = parseDatetime(v);
    if (!Number.isNaN(t)) return new Date(t).toISOString();
  }
  return v;
}

/** Request params for the audit trail; params JSON cannot hold (circular, BigInt) are noted, not thrown on, so the attempt is still logged. */
function auditable(params: unknown): Record<string, any> {
  try {
    JSON.stringify(params ?? {});
    return (params ?? {}) as Record<string, any>;
  } catch {
    return { unserialisableParameters: true };
  }
}

function ownValue(o: Record<string, any> | undefined, k: string): unknown {
  return o && Object.hasOwn(o, k) ? o[k] : undefined;
}

function same(a: unknown, b: unknown): boolean {
  // Key order inside json values is not a change (and must not leak into the audit trail).
  return a === undefined || b === undefined ? a === b : canonicalJson(a) === canonicalJson(b);
}

export class ActionExecutor {
  private registry: OntologyRegistry;
  private store: OntologyStore;
  private audit: AuditLog;

  constructor(registry: OntologyRegistry, store: OntologyStore, audit: AuditLog) {
    this.registry = registry;
    this.store = store;
    this.audit = audit;
  }

  /** Works out what the action would do without changing anything or writing the audit log. */
  public plan(actionName: string, actor: Actor, request: ActionRequest = {}): ActionResult {
    if (request === null || typeof request !== 'object') request = {};
    const def = this.registry.getAction(actionName);
    const kind = def?.kind ?? 'update';
    const base: ActionResult = {
      ok: false,
      status: 'planned',
      dryRun: true,
      action: actionName,
      kind,
      objectType: def?.objectType ?? '',
      objectId: request.objectId ?? '',
      before: null,
      after: null,
      changedFields: [],
      errors: [],
    };
    const fail = (status: ActionStatus, errors: string[]): ActionResult => ({ ...base, status, errors });
    if (!def) return fail('not_found', [`Unknown action '${actionName}'`]);
    if (!actor || typeof actor.id !== 'string' || !actor.id) return fail('denied', ['An actor id is required']);
    const params = request.params ?? {};
    const pcheck = this.registry.validateParameters(actionName, params as Record<string, any>);
    if (!pcheck.valid) return fail('invalid', pcheck.errors);
    const type = this.registry.getObjectType(def.objectType)!;

    let existing: ObjectInstance | undefined;
    if (kind !== 'create') {
      if (typeof request.objectId !== 'string' || !request.objectId) return fail('invalid', ['objectId is required']);
      existing = this.store.getObject(def.objectType, request.objectId);
      if (!existing) return fail('not_found', [`${def.objectType} '${request.objectId}' not found`]);
      base.before = existing.properties;
    }

    // Row-level policy on the current object (deny before revealing anything about edits).
    let decision = evaluatePolicies(def.policies, actor, existing ? existing.properties : null);
    if (kind !== 'create' && !decision.allowed) return fail('denied', [decision.reason!]);

    let patch: Record<string, unknown>;
    try {
      patch = this.edits(def, existing?.properties ?? null, params as Record<string, unknown>);
    } catch (e) {
      return fail('invalid', [(e as Error).message]);
    }

    let after: Record<string, unknown> | null = null;
    if (kind === 'update') {
      after = { ...existing!.properties };
      for (const [k, v] of Object.entries(patch)) {
        if (v === null) delete after[k];
        else after[k] = v;
      }
    } else if (kind === 'create') {
      after = {};
      for (const [k, v] of Object.entries(patch)) if (v !== null) after[k] = v;
      for (const [k, p] of Object.entries(type.properties)) {
        if (!Object.hasOwn(after, k) && p.defaultValue !== undefined) after[k] = normalise(type, k, structuredClone(p.defaultValue));
      }
      base.objectId = after[type.primaryKey] === undefined ? '' : String(after[type.primaryKey]);
      // For create, row-level conditions see the object to be created.
      decision = evaluatePolicies(def.policies, actor, after);
      if (!decision.allowed) return fail('denied', [decision.reason!]);
    }

    const changed =
      kind === 'delete'
        ? Object.keys(existing!.properties)
        : Object.keys({ ...(existing?.properties ?? {}), ...(after ?? {}) }).filter((k) => !same(ownValue(existing?.properties, k), ownValue(after, k)));
    changed.sort();
    if (decision.columns) {
      if (kind === 'delete') return fail('denied', ['column-restricted policy cannot delete objects']);
      const blocked = changed.filter((c) => !decision.columns!.has(c));
      if (blocked.length) return fail('denied', [`not allowed to write: ${blocked.join(', ')}`]);
    }

    for (const [i, pc] of (def.preConditions ?? []).entries()) {
      const check = typeof pc === 'function' ? pc : pc.check;
      const label = typeof pc === 'function' ? `pre-condition ${i + 1}` : pc.description;
      let ok = false;
      try {
        ok = check(existing ? structuredClone(existing.properties) : null, structuredClone(params)) === true;
      } catch (e) {
        return fail('precondition_failed', [`${label} threw: ${(e as Error).message}`]);
      }
      if (!ok) return fail('precondition_failed', [`${label} failed`]);
    }

    if (after) {
      const check = this.registry.validateObject(def.objectType, after);
      if (!check.valid) return fail('invalid', check.errors);
      if (kind === 'create' && this.store.getObject(def.objectType, base.objectId)) {
        return fail('invalid', [`${def.objectType} '${base.objectId}' already exists`]);
      }
    }
    return { ...base, ok: true, status: 'planned', after, changedFields: changed };
  }

  private edits(def: ActionTypeDefinition, object: Record<string, unknown> | null, params: Record<string, unknown>): Record<string, unknown> {
    const type = this.registry.getObjectType(def.objectType)!;
    const out: Record<string, unknown> = {};
    for (const [prop, src] of Object.entries(def.edits ?? {})) {
      if ('param' in src) {
        const v = (Object.hasOwn(params, src.param) ? params[src.param] : undefined);
        if (v !== undefined) out[prop] = normalise(type, prop, v);
      } else {
        out[prop] = normalise(type, prop, src.value);
      }
    }
    if (def.apply) {
      const computed = def.apply(object ? structuredClone(object) : null, structuredClone(params));
      if (!computed || typeof computed !== 'object' || Array.isArray(computed)) throw new Error(`Action '${def.name}': apply must return an object`);
      for (const [k, v] of Object.entries(computed)) {
        if (!Object.hasOwn(type.properties, k)) throw new Error(`Action '${def.name}': apply set unknown property '${k}'`);
        if ((def.kind ?? 'update') === 'update' && k === type.primaryKey && String(v) !== String(object?.[k])) {
          throw new Error(`Action '${def.name}': cannot change primary key '${k}'`);
        }
        if (v !== undefined) out[k] = normalise(type, k, v);
      }
    }
    return out;
  }

  /**
   * Runs an action. With dryRun the planned change is returned and nothing is committed or
   * logged. Otherwise the attempt is written to the audit log whatever the outcome.
   */
  public execute(actionName: string, actor: Actor, request: ActionRequest = {}, options: { dryRun?: boolean } = {}): ActionResult {
    if (request === null || typeof request !== 'object') request = {};
    if (options === null || typeof options !== 'object') options = {};
    const planned = this.plan(actionName, actor, request);
    if (options.dryRun) return planned;
    const result: ActionResult = { ...planned, dryRun: false };
    if (planned.ok) {
      try {
        if (planned.kind === 'update') {
          const patch: Record<string, unknown> = {};
          for (const k of planned.changedFields) patch[k] = planned.after![k] === undefined ? null : planned.after![k];
          if (Object.keys(patch).length) this.store.updateObject(planned.objectType, planned.objectId, patch);
        } else if (planned.kind === 'create') {
          this.store.createObject(planned.objectType, planned.after!);
        } else {
          this.store.deleteObject(planned.objectType, planned.objectId);
        }
        result.status = 'applied';
        const stored = planned.kind === 'delete' ? null : this.store.getObject(planned.objectType, planned.objectId)?.properties ?? null;
        result.after = stored;
      } catch (e) {
        result.ok = false;
        result.status = 'invalid';
        result.errors = [(e as Error).message];
      }
    }
    result.audit = this.audit.append({
      actor: actor?.id ?? '',
      actionName,
      objectType: result.objectType,
      objectId: result.objectId,
      parameters: auditable(request.params),
      outcome: result.status === 'applied' ? 'applied' : result.status === 'denied' ? 'denied' : 'rejected',
      ...(result.ok ? { changes: { before: result.before ?? undefined, after: result.after ?? undefined } } : { reason: result.errors.join('; ') }),
    });
    return result;
  }
}
