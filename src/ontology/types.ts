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

export interface PolicyRule {
  role?: string;
  attribute?: string;
  allowed?: boolean;
  condition?: (context: { actor: string; attributes: Record<string, any>; object: any }) => boolean;
}

export interface ActionTypeDefinition {
  name: string;
  version: number;
  objectType: string;
  parameters: Record<string, PropertyDefinition>;
  preConditions?: Array<(object: any, params: Record<string, any>) => boolean>;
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
