import {
  ObjectTypeDefinition,
  LinkTypeDefinition,
  MetricDefinition,
  ActionTypeDefinition,
} from './types.ts';

export class OntologyRegistry {
  private objectTypes = new Map<string, ObjectTypeDefinition>();
  private linkTypes = new Map<string, LinkTypeDefinition>();
  private metrics = new Map<string, MetricDefinition>();
  private actions = new Map<string, ActionTypeDefinition>();

  public registerObjectType(def: ObjectTypeDefinition): void {
    if (!def.name || !def.primaryKey || !def.properties) {
      throw new Error(`Invalid ObjectType definition: missing name, primaryKey, or properties`);
    }
    const existing = this.objectTypes.get(def.name);
    if (existing && def.version <= existing.version) {
      throw new Error(`ObjectType '${def.name}' version ${def.version} must be greater than existing version ${existing.version}`);
    }
    this.objectTypes.set(def.name, { ...def });
  }

  public getObjectType(name: string): ObjectTypeDefinition | undefined {
    return this.objectTypes.get(name);
  }

  public listObjectTypes(): ObjectTypeDefinition[] {
    return Array.from(this.objectTypes.values());
  }

  public registerLinkType(def: LinkTypeDefinition): void {
    if (!def.name || !def.sourceType || !def.targetType || !def.cardinality) {
      throw new Error(`Invalid LinkType definition: missing required fields`);
    }
    if (!this.objectTypes.has(def.sourceType) || !this.objectTypes.has(def.targetType)) {
      throw new Error(`LinkType '${def.name}' references unregistered source or target object types`);
    }
    const existing = this.linkTypes.get(def.name);
    if (existing && def.version <= existing.version) {
      throw new Error(`LinkType '${def.name}' version must exceed existing version`);
    }
    this.linkTypes.set(def.name, { ...def });
  }

  public getLinkType(name: string): LinkTypeDefinition | undefined {
    return this.linkTypes.get(name);
  }

  public listLinkTypes(): LinkTypeDefinition[] {
    return Array.from(this.linkTypes.values());
  }

  public registerMetric(def: MetricDefinition): void {
    if (!def.name || !def.objectType || !def.computation) {
      throw new Error(`Invalid Metric definition: missing required fields`);
    }
    if (!this.objectTypes.has(def.objectType)) {
      throw new Error(`Metric '${def.name}' references unregistered object type '${def.objectType}'`);
    }
    this.metrics.set(def.name, { ...def });
  }

  public getMetric(name: string): MetricDefinition | undefined {
    return this.metrics.get(name);
  }

  public listMetrics(): MetricDefinition[] {
    return Array.from(this.metrics.values());
  }

  public registerAction(def: ActionTypeDefinition): void {
    if (!def.name || !def.objectType) {
      throw new Error(`Invalid Action definition: missing required fields`);
    }
    if (!this.objectTypes.has(def.objectType)) {
      throw new Error(`Action '${def.name}' references unregistered object type '${def.objectType}'`);
    }
    this.actions.set(def.name, { ...def });
  }

  public getAction(name: string): ActionTypeDefinition | undefined {
    return this.actions.get(name);
  }

  public listActions(): ActionTypeDefinition[] {
    return Array.from(this.actions.values());
  }

  public validateObject(typeName: string, properties: Record<string, any>): { valid: boolean; errors: string[] } {
    const typeDef = this.objectTypes.get(typeName);
    if (!typeDef) {
      return { valid: false, errors: [`Unknown object type '${typeName}'`] };
    }
    const errors: string[] = [];
    for (const [propName, propDef] of Object.entries(typeDef.properties)) {
      const val = properties[propName];
      if (val === undefined || val === null) {
        if (propDef.required) {
          errors.push(`Missing required property '${propName}'`);
        }
        continue;
      }
      const actualType = typeof val;
      if (propDef.type === 'string' && actualType !== 'string') {
        errors.push(`Property '${propName}' must be string, got ${actualType}`);
      } else if (propDef.type === 'number' && actualType !== 'number') {
        errors.push(`Property '${propName}' must be number, got ${actualType}`);
      } else if (propDef.type === 'boolean' && actualType !== 'boolean') {
        errors.push(`Property '${propName}' must be boolean, got ${actualType}`);
      } else if (propDef.type === 'datetime' && !(val instanceof Date) && typeof val !== 'string') {
        errors.push(`Property '${propName}' must be datetime or ISO string`);
      }
    }
    return { valid: errors.length === 0, errors };
  }
}
