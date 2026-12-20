export type PropertyType = 'string' | 'number' | 'boolean' | 'datetime' | 'json';

export interface PropertyDefinition {
  type: PropertyType;
  required?: boolean;
  description?: string;
  defaultValue?: any;
}

export interface ObjectTypeDefinition {
  name: string;
  version: number;
  primaryKey: string;
  properties: Record<string, PropertyDefinition>;
  metadata?: Record<string, string>;
  tags?: string[];
  deprecated?: boolean;
  deprecationReason?: string;
}

export interface LinkTypeDefinition {
  name: string;
  version: number;
  sourceType: string;
  targetType: string;
  cardinality: 'one-to-one' | 'one-to-many' | 'many-to-one' | 'many-to-many';
  description?: string;
  properties?: Record<string, PropertyDefinition>;
}

export interface MetricDefinition {
  name: string;
  version: number;
  objectType: string;
  computation: 'sum' | 'avg' | 'count' | 'min' | 'max' | 'custom';
  property?: string;
  expression?: string; // description of formula or custom function key
  description?: string;
}

export type DefinitionKind = 'objectType' | 'linkType' | 'metric' | 'action';

/** One registration or deprecation of a definition, kept in order. */
export interface VersionRecord {
  kind: DefinitionKind;
  name: string;
  version: number;
  change: 'registered' | 'upgraded' | 'deprecated';
  at: string;
}

/**
 * One access rule for an action. A rule matches when every set selector matches:
 * role (RBAC), attribute (ABAC: the actor attribute is truthy, or equals attributeEquals),
 * and condition (row level: sees the target object). allowed defaults to true; a matching
 * deny rule always wins. columns limits which properties a matching allow rule may write.
 */
export interface PolicyRule {
  role?: string;
  attribute?: string;
  attributeEquals?: string | number | boolean;
  allowed?: boolean;
  condition?: (context: { actor: string; attributes: Record<string, any>; object: any }) => boolean;
  columns?: string[];
  description?: string;
}

/** Where an edited property gets its value: an action parameter or a fixed value. */
export type ActionEdit = { param: string } | { value: string | number | boolean | null };

export type ActionPreCondition =
  | ((object: any, params: Record<string, any>) => boolean)
  | { description: string; check: (object: any, params: Record<string, any>) => boolean };

export interface ActionTypeDefinition {
  name: string;
  version: number;
  objectType: string;
  parameters: Record<string, PropertyDefinition>;
  /** update (default) edits one existing object, create makes one, delete removes one. */
  kind?: 'update' | 'create' | 'delete';
  /** Declarative property edits (property name -> source). */
  edits?: Record<string, ActionEdit>;
  /** Optional computed edits, merged over `edits`; must return only declared properties. */
  apply?: (object: any, params: Record<string, any>) => Record<string, any>;
  preConditions?: ActionPreCondition[];
  /** Deny by default: with no policies the action is refused for every actor. */
  policies?: PolicyRule[];
  description?: string;
}

export interface LineageEdge {
  id: string;
  upstreamId: string;
  upstreamType: string;
  downstreamId: string;
  downstreamType: string;
  transformation: string;
  fieldLevel?: { upstreamField: string; downstreamField: string }[];
  timestamp: string;
}

export interface AuditLogEntry {
  id: string;
  /** Position in the chain, from 1. */
  seq: number;
  outcome: 'applied' | 'denied' | 'rejected';
  reason?: string;
  timestamp: string;
  actor: string;
  actionName: string;
  objectType: string;
  objectId: string;
  parameters: Record<string, any>;
  changes?: { before?: any; after?: any };
  hash: string;
  previousHash: string;
}

export interface ObjectInstance {
  id: string;
  type: string;
  version: number;
  properties: Record<string, any>;
  createdAt: string;
  updatedAt: string;
}

export interface LinkInstance {
  id: string;
  linkType: string;
  sourceId: string;
  targetId: string;
  properties?: Record<string, any>;
  createdAt: string;
}
