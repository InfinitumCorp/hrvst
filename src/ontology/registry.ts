import type {
  ObjectTypeDefinition,
  LinkTypeDefinition,
  MetricDefinition,
  ActionTypeDefinition,
  PropertyDefinition,
  PropertyType,
  DefinitionKind,
  VersionRecord,
} from './types.ts';

const PROPERTY_TYPES: ReadonlySet<PropertyType> = new Set(['string', 'number', 'boolean', 'datetime', 'json']);
const CARDINALITIES = new Set(['one-to-one', 'one-to-many', 'many-to-one', 'many-to-many']);
const COMPUTATIONS = new Set(['sum', 'avg', 'count', 'min', 'max', 'custom']);
/** Names are identifiers so they can be used in routes, tool names and persisted keys. */
const NAME_RE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
/** Parses an ISO datetime; a string with no zone designator is read as UTC, never the host's local time. */
export function parseDatetime(v: string): number {
  return Date.parse(/T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(v) ? v + 'Z' : v);
}

/** ISO 8601 date or date-time (the form JSON persistence writes). */
const ISO_RE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:?\d{2})?)?$/;

/** True for a valid Date or a strict ISO 8601 string (same rule as object datetime properties). */
export function isDatetimeValue(v: unknown): boolean {
  if (v instanceof Date) return !Number.isNaN(v.getTime());
  if (typeof v !== 'string' || !ISO_RE.test(v) || Number.isNaN(parseDatetime(v))) return false;
  // Date.parse rolls impossible days (2026-02-31) forward; reject them instead of silently shifting the date.
  const [y, m, d] = v.slice(0, 10).split('-').map(Number);
  // Date.UTC maps years 0-99 to 1900-1999 (so 0000-02-29 would look invalid); set the full year explicitly.
  const lastDay = new Date(0);
  lastDay.setUTCFullYear(y, m, 0);
  if (d < 1 || d > lastDay.getUTCDate()) return false;
  // Likewise T24:00 rolls to the next day.
  return !v.startsWith('T24', 10);
}

export interface ValidateOptions {
  /** Allow a partial write: missing required properties are not reported (for updates). */
  partial?: boolean;
}

function checkName(kind: string, name: unknown): asserts name is string {
  if (typeof name !== 'string' || !NAME_RE.test(name)) {
    throw new Error(`Invalid ${kind} name '${String(name)}': use letters, digits and _ (start with a letter, max 64)`);
  }
}

function checkVersion(kind: string, name: string, version: unknown): asserts version is number {
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
    throw new Error(`${kind} '${name}' version must be a positive integer`);
  }
}

function checkProperties(owner: string, props: unknown): asserts props is Record<string, PropertyDefinition> {
  if (!props || typeof props !== 'object' || Array.isArray(props)) {
    throw new Error(`${owner}: properties must be an object`);
  }
  for (const [name, def] of Object.entries(props as Record<string, PropertyDefinition>)) {
    checkName(`${owner} property`, name);
    if (!def || !PROPERTY_TYPES.has(def.type)) {
      throw new Error(`${owner}: property '${name}' has unknown type '${String(def?.type)}'`);
    }
    if (def.defaultValue !== undefined) {
      const err = valueError(name, def, def.defaultValue);
      if (err) throw new Error(`${owner}: default of ${err}`);
    }
  }
}

/** Returns an error message when value does not fit def, otherwise undefined. */
function valueError(name: string, def: PropertyDefinition, val: unknown): string | undefined {
  switch (def.type) {
    case 'string':
      return typeof val === 'string' ? undefined : `property '${name}' must be string, got ${typeof val}`;
    case 'number':
      return typeof val === 'number' && Number.isFinite(val) ? undefined : `property '${name}' must be a finite number`;
    case 'boolean':
      return typeof val === 'boolean' ? undefined : `property '${name}' must be boolean, got ${typeof val}`;
    case 'datetime':
      if (val instanceof Date) return Number.isNaN(val.getTime()) ? `property '${name}' is an invalid date` : undefined;
      if (isDatetimeValue(val)) return undefined;
      return `property '${name}' must be a Date or ISO 8601 string`;
    case 'json':
      try {
        if (JSON.stringify(val) === undefined) return `property '${name}' must be JSON-serialisable`;
        structuredClone(val); // the store clones json values; a function nested inside would throw a raw DataCloneError
        return undefined;
      } catch {
        return `property '${name}' must be JSON-serialisable`;
      }
  }
}

export class OntologyRegistry {
  private objectTypes = new Map<string, ObjectTypeDefinition>();
  private linkTypes = new Map<string, LinkTypeDefinition>();
  private metrics = new Map<string, MetricDefinition>();
  private actions = new Map<string, ActionTypeDefinition>();
  private history: VersionRecord[] = [];
  private now: () => Date;

  constructor(options: { now?: () => Date } = {}) {
    this.now = options.now ?? (() => new Date());
  }

  private record(kind: DefinitionKind, name: string, version: number, change: VersionRecord['change']): void {
    this.history.push({ kind, name, version, change, at: this.now().toISOString() });
  }

  /** Rejects a re-registration that does not bump the version; returns whether it is an upgrade. */
  private bump(kind: DefinitionKind, label: string, name: string, version: number, existing?: { version: number }): boolean {
    if (existing && version <= existing.version) {
      throw new Error(`${label} '${name}' version ${version} must be greater than existing version ${existing.version}`);
    }
    return !!existing;
  }

  public registerObjectType(def: ObjectTypeDefinition): void {
    if (!def || !def.name || !def.primaryKey || !def.properties) {
      throw new Error(`Invalid ObjectType definition: missing name, primaryKey, or properties`);
    }
    checkName('ObjectType', def.name);
    checkVersion('ObjectType', def.name, def.version);
    checkProperties(`ObjectType '${def.name}'`, def.properties);
    const pk = ownProp(def.properties, def.primaryKey);
    if (!pk) throw new Error(`ObjectType '${def.name}': primary key '${def.primaryKey}' is not a property`);
    if (pk.type !== 'string' && pk.type !== 'number') {
      throw new Error(`ObjectType '${def.name}': primary key '${def.primaryKey}' must be string or number`);
    }
    if (def.tags && (!Array.isArray(def.tags) || def.tags.some((t) => typeof t !== 'string' || !t))) {
      throw new Error(`ObjectType '${def.name}': tags must be non-empty strings`);
    }
    const existing = this.objectTypes.get(def.name);
    // Copy tags and property definitions so later caller mutation cannot bypass validation.
    const props = Object.fromEntries(Object.entries(def.properties).map(([k, v]) => [k, { ...v }]));
    const next: ObjectTypeDefinition = { ...def, properties: { ...props, [def.primaryKey]: { ...pk, required: true } } };
    if (def.tags) next.tags = [...def.tags];
    // An upgrade must not quietly revive a deprecated type; only a deliberate new type does that.
    // Deprecation is only set through deprecateObjectType, so drop any flag the caller supplied.
    delete next.deprecated;
    delete next.deprecationReason;
    if (existing?.deprecated) {
      next.deprecated = true;
      next.deprecationReason = existing.deprecationReason;
    }
    const upgrade = this.bump('objectType', 'ObjectType', def.name, def.version, existing);
    if (existing) {
      // Stored objects are keyed by the primary key, so an upgrade cannot move or retype it.
      if (existing.primaryKey !== def.primaryKey) {
        throw new Error(`ObjectType '${def.name}' v${def.version} cannot change its primary key from '${existing.primaryKey}' to '${def.primaryKey}'`);
      }
      if (existing.properties[existing.primaryKey]?.type !== pk.type) {
        throw new Error(`ObjectType '${def.name}' v${def.version} cannot change the type of primary key '${def.primaryKey}'`);
      }
      // A new version may add properties but not drop one that links, metrics or actions still use.
      for (const m of this.metrics.values()) {
        if (m.objectType === def.name && m.property && !ownProp(def.properties, m.property)) {
          throw new Error(`ObjectType '${def.name}' v${def.version} drops '${m.property}', used by metric '${m.name}'`);
        }
        const np = m.property ? ownProp(def.properties, m.property) : undefined;
        if (np && m.objectType === def.name && m.computation !== 'count' && m.computation !== 'custom' && np.type !== 'number') {
          throw new Error(`ObjectType '${def.name}' v${def.version} makes '${m.property}' ${np.type}, but metric '${m.name}' needs a number`);
        }
      }
      for (const act of this.actions.values()) {
        if (act.objectType !== def.name) continue;
        const used = [...Object.keys(act.edits ?? {}), ...(act.policies ?? []).flatMap((p) => p.columns ?? [])];
        const dropped = used.find((u) => !ownProp(def.properties, u));
        if (dropped) throw new Error(`ObjectType '${def.name}' v${def.version} drops '${dropped}', used by action '${act.name}'`);
        for (const [prop, src] of Object.entries(act.edits ?? {})) {
          const par = 'param' in src && act.parameters && Object.hasOwn(act.parameters, src.param) ? act.parameters[src.param] : undefined;
          if (par && par.type !== def.properties[prop].type) {
            throw new Error(`ObjectType '${def.name}' v${def.version} makes '${prop}' ${def.properties[prop].type}, but action '${act.name}' sets it from ${par.type} parameter '${src.param}'`);
          }
        }
        if ((act.kind ?? 'update') === 'update' && Object.hasOwn(act.edits ?? {}, def.primaryKey)) {
          throw new Error(`ObjectType '${def.name}' v${def.version} makes '${def.primaryKey}' the primary key, but action '${act.name}' edits it`);
        }
        // Anything else the action no longer satisfies (fixed values, required props, create keys).
        try {
          checkActionShape(act, next);
        } catch (e) {
          throw new Error(`ObjectType '${def.name}' v${def.version} breaks action '${act.name}': ${(e as Error).message}`);
        }
      }
    }
    this.objectTypes.set(def.name, next);
    this.record('objectType', def.name, def.version, upgrade ? 'upgraded' : 'registered');
  }

  /** Marks an object type deprecated: it stays readable, but no new links, metrics or actions may target it. */
  public deprecateObjectType(name: string, reason: string): void {
    const def = this.objectTypes.get(name);
    if (!def) throw new Error(`Unknown object type '${name}'`);
    if (typeof reason !== 'string' || !reason.trim()) throw new Error(`Deprecating object type '${name}' needs a reason`);
    // Deprecating twice must not overwrite the original reason or duplicate the history entry.
    if (def.deprecated) return;
    this.objectTypes.set(name, { ...def, deprecated: true, deprecationReason: reason.trim() });
    this.record('objectType', name, def.version, 'deprecated');
  }

  private liveType(owner: string, typeName: string): ObjectTypeDefinition {
    const t = this.objectTypes.get(typeName);
    if (!t) throw new Error(`${owner} references unregistered object type '${typeName}'`);
    if (t.deprecated) throw new Error(`${owner} references deprecated object type '${typeName}'`);
    return t;
  }

  public getObjectType(name: string): ObjectTypeDefinition | undefined {
    return this.objectTypes.get(name);
  }

  public listObjectTypes(): ObjectTypeDefinition[] {
    return Array.from(this.objectTypes.values());
  }

  public registerLinkType(def: LinkTypeDefinition): void {
    if (!def || !def.name || !def.sourceType || !def.targetType || !def.cardinality) {
      throw new Error(`Invalid LinkType definition: missing required fields`);
    }
    checkName('LinkType', def.name);
    checkVersion('LinkType', def.name, def.version);
    if (!CARDINALITIES.has(def.cardinality)) {
      throw new Error(`LinkType '${def.name}': unknown cardinality '${def.cardinality}'`);
    }
    if (!this.objectTypes.has(def.sourceType) || !this.objectTypes.has(def.targetType)) {
      throw new Error(`LinkType '${def.name}' references unregistered source or target object types`);
    }
    this.liveType(`LinkType '${def.name}'`, def.sourceType);
    this.liveType(`LinkType '${def.name}'`, def.targetType);
    if (def.properties) checkProperties(`LinkType '${def.name}'`, def.properties);
    const existing = this.linkTypes.get(def.name);
    if (existing && (existing.sourceType !== def.sourceType || existing.targetType !== def.targetType)) {
      throw new Error(`LinkType '${def.name}' cannot change its source or target type; register a new link type`);
    }
    const upgrade = this.bump('linkType', 'LinkType', def.name, def.version, existing);
    const stored: LinkTypeDefinition = { ...def };
    // Copy property definitions so later caller mutation cannot bypass validation.
    if (def.properties) stored.properties = copyDefs(def.properties);
    this.linkTypes.set(def.name, stored);
    this.record('linkType', def.name, def.version, upgrade ? 'upgraded' : 'registered');
  }

  public getLinkType(name: string): LinkTypeDefinition | undefined {
    return this.linkTypes.get(name);
  }

  public listLinkTypes(): LinkTypeDefinition[] {
    return Array.from(this.linkTypes.values());
  }

  /** Link types that start or end at the given object type. */
  public linkTypesFor(typeName: string): LinkTypeDefinition[] {
    return this.listLinkTypes().filter((l) => l.sourceType === typeName || l.targetType === typeName);
  }

  public registerMetric(def: MetricDefinition): void {
    if (!def || !def.name || !def.objectType || !def.computation) {
      throw new Error(`Invalid Metric definition: missing required fields`);
    }
    checkName('Metric', def.name);
    checkVersion('Metric', def.name, def.version);
    if (!COMPUTATIONS.has(def.computation)) {
      throw new Error(`Metric '${def.name}': unknown computation '${def.computation}'`);
    }
    if (!this.objectTypes.has(def.objectType)) {
      throw new Error(`Metric '${def.name}' references unregistered object type '${def.objectType}'`);
    }
    const type = this.liveType(`Metric '${def.name}'`, def.objectType);
    if (def.computation === 'custom') {
      if (typeof def.expression !== 'string' || !def.expression.trim()) throw new Error(`Metric '${def.name}': a custom metric needs an expression`);
      if (def.property !== undefined && !ownProp(type.properties, def.property)) {
        throw new Error(`Metric '${def.name}': '${def.objectType}' has no property '${def.property}'`);
      }
    } else if (def.computation !== 'count') {
      if (!def.property) throw new Error(`Metric '${def.name}': ${def.computation} needs a property`);
      const prop = ownProp(type.properties, def.property);
      if (!prop) throw new Error(`Metric '${def.name}': '${def.objectType}' has no property '${def.property}'`);
      if (prop.type !== 'number') throw new Error(`Metric '${def.name}': ${def.computation} needs a number property, '${def.property}' is ${prop.type}`);
    } else if (def.property !== undefined && !ownProp(type.properties, def.property)) {
      throw new Error(`Metric '${def.name}': '${def.objectType}' has no property '${def.property}'`);
    }
    // One canonical computation per metric name: changing it needs a version bump.
    const upgrade = this.bump('metric', 'Metric', def.name, def.version, this.metrics.get(def.name));
    this.metrics.set(def.name, { ...def });
    this.record('metric', def.name, def.version, upgrade ? 'upgraded' : 'registered');
  }

  public getMetric(name: string): MetricDefinition | undefined {
    return this.metrics.get(name);
  }

  public listMetrics(): MetricDefinition[] {
    return Array.from(this.metrics.values());
  }

  public registerAction(def: ActionTypeDefinition): void {
    if (!def || !def.name || !def.objectType) {
      throw new Error(`Invalid Action definition: missing required fields`);
    }
    checkName('Action', def.name);
    checkVersion('Action', def.name, def.version);
    if (!this.objectTypes.has(def.objectType)) {
      throw new Error(`Action '${def.name}' references unregistered object type '${def.objectType}'`);
    }
    const target = this.liveType(`Action '${def.name}'`, def.objectType);
    checkProperties(`Action '${def.name}'`, def.parameters ?? {});
    checkActionShape(def, target);
    const upgrade = this.bump('action', 'Action', def.name, def.version, this.actions.get(def.name));
    const stored: ActionTypeDefinition = { ...def, parameters: copyDefs(def.parameters ?? {}) };
    // Copy edits so later caller mutation cannot bypass shape checks.
    if (def.edits) stored.edits = Object.fromEntries(Object.entries(def.edits).map(([k, v]) => [k, { ...v }])) as typeof def.edits;
    this.actions.set(def.name, stored);
    this.record('action', def.name, def.version, upgrade ? 'upgraded' : 'registered');
  }

  public getAction(name: string): ActionTypeDefinition | undefined {
    return this.actions.get(name);
  }

  public listActions(): ActionTypeDefinition[] {
    return Array.from(this.actions.values());
  }

  /** Registrations, upgrades and deprecations in order (optionally for one definition). */
  public versionHistory(filter: { kind?: DefinitionKind; name?: string } = {}): VersionRecord[] {
    return this.history.filter((h) => (filter.kind === undefined || h.kind === filter.kind) && (filter.name === undefined || h.name === filter.name)).map((h) => ({ ...h }));
  }

  /** Validates a write against an object type: types, required fields, and no undeclared properties. */
  public validateObject(typeName: string, properties: Record<string, any>, options: ValidateOptions = {}): { valid: boolean; errors: string[] } {
    const typeDef = this.objectTypes.get(typeName);
    if (!typeDef) {
      return { valid: false, errors: [`Unknown object type '${typeName}'`] };
    }
    if (!properties || typeof properties !== 'object' || Array.isArray(properties)) {
      return { valid: false, errors: ['Properties must be an object'] };
    }
    return checkValues(typeDef.properties, properties, options);
  }

  /** Validates action parameters against the action's declared parameter types. */
  public validateParameters(actionName: string, params: Record<string, any>): { valid: boolean; errors: string[] } {
    const action = this.actions.get(actionName);
    if (!action) return { valid: false, errors: [`Unknown action '${actionName}'`] };
    if (!params || typeof params !== 'object' || Array.isArray(params)) {
      return { valid: false, errors: ['Parameters must be an object'] };
    }
    return checkValues(action.parameters, params, {});
  }
}

/** Own-property lookup, so names like 'constructor' or 'toString' never resolve through the prototype chain. */
function ownProp(props: Record<string, PropertyDefinition>, key: string): PropertyDefinition | undefined {
  return Object.hasOwn(props, key) ? props[key] : undefined;
}

function copyDefs(defs: Record<string, PropertyDefinition>): Record<string, PropertyDefinition> {
  return Object.fromEntries(Object.entries(defs).map(([k, v]) => [k, { ...v }]));
}

function checkValues(schema: Record<string, PropertyDefinition>, values: Record<string, any>, options: ValidateOptions): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  for (const key of Object.keys(values)) {
    if (!Object.hasOwn(schema, key)) errors.push(`Unknown property '${key}'`);
  }
  for (const [propName, propDef] of Object.entries(schema)) {
    const val = Object.hasOwn(values, propName) ? values[propName] : undefined;
    if (val === undefined || val === null) {
      if (propDef.required && !options.partial && propDef.defaultValue === undefined) {
        errors.push(`Missing required property '${propName}'`);
      }
      continue;
    }
    const err = valueError(propName, propDef, val);
    if (err) errors.push(err.charAt(0).toUpperCase() + err.slice(1));
  }
  return { valid: errors.length === 0, errors };
}

const ACTION_KINDS = new Set(['update', 'create', 'delete']);

/** Checks kind, edits, apply, pre-conditions and policies of an action against its object type. */
function checkActionShape(def: ActionTypeDefinition, target: ObjectTypeDefinition): void {
  const label = `Action '${def.name}'`;
  const kind = def.kind ?? 'update';
  if (!ACTION_KINDS.has(kind)) throw new Error(`${label}: unknown kind '${String(kind)}'`);
  const params = def.parameters ?? {};
  if (def.edits !== undefined) {
    if (!def.edits || typeof def.edits !== 'object' || Array.isArray(def.edits)) throw new Error(`${label}: edits must be an object`);
    if (kind === 'delete' && Object.keys(def.edits).length) throw new Error(`${label}: a delete action cannot edit properties`);
    for (const [prop, src] of Object.entries(def.edits)) {
      const pdef = ownProp(target.properties, prop);
      if (!pdef) throw new Error(`${label}: edits unknown property '${prop}' of '${target.name}'`);
      if (kind === 'update' && prop === target.primaryKey) throw new Error(`${label}: cannot edit primary key '${prop}'`);
      if (!src || typeof src !== 'object') throw new Error(`${label}: edit of '${prop}' needs a param or value`);
      if ('param' in src) {
        const par = ownProp(params, src.param);
        if (!par) throw new Error(`${label}: edit of '${prop}' uses undeclared parameter '${src.param}'`);
        if (par.type !== pdef.type) throw new Error(`${label}: parameter '${src.param}' is ${par.type} but '${prop}' is ${pdef.type}`);
      } else if ('value' in src) {
        if (src.value === null) {
          if (pdef.required) throw new Error(`${label}: cannot clear required property '${prop}'`);
        } else {
          const err = valueError(prop, pdef, src.value);
          if (err) throw new Error(`${label}: fixed value of ${err}`);
        }
      } else {
        throw new Error(`${label}: edit of '${prop}' needs a param or value`);
      }
    }
  }
  if (kind === 'create' && !def.apply) {
    const pk = def.edits && Object.hasOwn(def.edits, target.primaryKey) ? def.edits[target.primaryKey] : undefined;
    if (!pk) throw new Error(`${label}: a create action must set primary key '${target.primaryKey}'`);
  }
  if (def.apply !== undefined && typeof def.apply !== 'function') throw new Error(`${label}: apply must be a function`);
  for (const [i, pc] of (def.preConditions ?? []).entries()) {
    const ok = typeof pc === 'function' || (pc && typeof pc === 'object' && typeof pc.check === 'function' && typeof pc.description === 'string');
    if (!ok) throw new Error(`${label}: pre-condition ${i + 1} must be a function or { description, check }`);
  }
  if (def.policies !== undefined && !Array.isArray(def.policies)) throw new Error(`${label}: policies must be an array`);
  for (const [i, rule] of (def.policies ?? []).entries()) {
    if (!rule || typeof rule !== 'object') throw new Error(`${label}: policy ${i + 1} must be an object`);
    if (rule.condition !== undefined && typeof rule.condition !== 'function') throw new Error(`${label}: policy ${i + 1} condition must be a function`);
    if (rule.attributeEquals !== undefined && !rule.attribute) throw new Error(`${label}: policy ${i + 1} attributeEquals needs an attribute`);
    for (const c of rule.columns ?? []) {
      if (!ownProp(target.properties, c)) throw new Error(`${label}: policy ${i + 1} names unknown column '${c}'`);
    }
  }
}
