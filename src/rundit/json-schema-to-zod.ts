import { z, type ZodTypeAny } from 'zod';
import { Validator, type Schema } from '@cfworker/json-schema';

export interface JsonSchemaFragment {
  type?: string;
  nullable?: boolean;
  description?: string;
  enum?: string[];
  items?: JsonSchemaFragment;
  anyOf?: JsonSchemaFragment[];
  properties?: Record<string, JsonSchemaFragment>;
  required?: string[];
  additionalProperties?: boolean | JsonSchemaFragment;
  minimum?: number;
  maximum?: number;
  minItems?: number;
  maxItems?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  format?: string;
  title?: string;
  'x-empty-as-null'?: boolean;
}

export type ZodRawShape = Record<string, ZodTypeAny>;

export function schemaToZodShape(schema: JsonSchemaFragment): ZodRawShape {
  if (schema.type !== 'object' || !schema.properties) return {};
  const required = new Set(schema.required ?? []);
  const shape: ZodRawShape = {};
  for (const [key, prop] of Object.entries(schema.properties)) {
    let zodType = schemaToZod(prop, key);
    if (!required.has(key)) zodType = zodType.optional();
    shape[key] = zodType;
  }
  return shape;
}

// A branch can use JSON Schema keywords without a type. Apply them only to the
// values they constrain (for example, minimum restricts numbers and permits null).
function constraintSchema(schema: JsonSchemaFragment): ZodTypeAny {
  const { type: _type, anyOf: _branches, nullable: _nullable, items, properties, additionalProperties, ...keywords } = schema;
  const json: Schema = { ...keywords };
  const objectParser = properties || additionalProperties !== undefined
    ? schemaToZod({ type: 'object', properties, additionalProperties, required: schema.required }, undefined, true)
    : undefined;
  const arrayParser = items ? z.array(schemaToZod(items, undefined, true)) : undefined;
  if (objectParser) {
    const objectJson = inputJson(objectParser);
    if (properties) json.properties = objectJson.properties;
    if (additionalProperties !== undefined) {
      json.additionalProperties = typeof additionalProperties === 'boolean'
        ? additionalProperties
        : objectJson.additionalProperties;
    }
  }
  if (arrayParser) json.items = inputJson(arrayParser).items;
  if (!Object.keys(json).length) return z.unknown();
  const validator = new Validator(keywords);
  return z.unknown().transform((value, ctx) => {
    if (value === null || typeof value !== 'object') return value;
    const nested = Array.isArray(value) ? arrayParser : objectParser;
    if (!nested) return value;
    const parsed = nested.safeParse(value);
    if (parsed.success) return parsed.data;
    for (const { path, message } of parsed.error.issues) {
      ctx.addIssue({ code: 'custom', path, message });
    }
    return z.NEVER;
  }).refine(value => validator.validate(value).valid, 'Value does not match the schema constraints').meta(json);
}

function inputJson(schema: ZodTypeAny): Schema {
  const { $schema: _draft, ...fragment } = z.toJSONSchema(schema, { target: 'draft-7', io: 'input' });
  return fragment as Schema;
}

const trimsFormat = (schema: JsonSchemaFragment) =>
  schema.type === 'string' && ['email', 'uri', 'url'].includes(schema.format ?? '');

const blankAsNull = (value: unknown) => typeof value === 'string' ? value.trim() || null : value;

type Normalize = (value: unknown) => unknown;

// A sibling may supply transforms that an alternative needs before it checks its constraints.
// A nested union uses only the transforms of an alternative that accepts the input.
function siblingNormalizer(schema: JsonSchemaFragment): Normalize {
  const fields = new Map(Object.entries(schema.properties ?? {}).map(([key, child]) => [key, siblingNormalizer(child)]));
  const extra = typeof schema.additionalProperties === 'object' && siblingNormalizer(schema.additionalProperties);
  const items = schema.items && siblingNormalizer(schema.items);
  const nestedUnion = schema.anyOf?.length ? z.lazy(() => schemaToZod(schema, undefined, true)) : undefined;
  return value => {
    if (nestedUnion) {
      const parsed = nestedUnion.safeParse(value);
      if (parsed.success) return parsed.data;
    }
    if (typeof value === 'string') {
      if (schema.nullable && schema['x-empty-as-null']) return blankAsNull(value);
      if (trimsFormat(schema)) return value.trim();
    }
    if (Array.isArray(value)) return items && (!schema.type || schema.type === 'array') ? value.map(items) : value;
    if ((fields.size || extra) && value && typeof value === 'object' && (!schema.type || schema.type === 'object')) {
      return Object.fromEntries(Object.entries(value).map(([key, item]) => {
        const normalize = fields.get(key) ?? extra;
        return [key, normalize ? normalize(item) : item];
      }));
    }
    return value;
  };
}

function schemaToZod(schema: JsonSchemaFragment, fieldName?: string, composed = false): ZodTypeAny {
  const sharedFields = composed || Boolean(schema.anyOf);
  let base: ZodTypeAny;
  switch (schema.type) {
    case 'null':
      base = z.null();
      break;
    case 'string':
      const isUrl = schema.format === 'uri' || schema.format === 'url';
      const label = schema.title ?? (fieldName ? fieldName[0].toUpperCase() + fieldName.slice(1) : 'Value');
      const httpOnly = ['^https?://', '^[Hh][Tt][Tt][Pp][Ss]?://', '^[Hh][Tt][Tt][Pp][Ss]?:'].includes(schema.pattern ?? '');
      const urlMessage = `${label} must be a valid ${httpOnly ? 'HTTP or HTTPS ' : ''}URL.`;
      let text = z.string();
      if (trimsFormat(schema)) text = text.trim();
      if (schema.minLength !== undefined) text = text.min(schema.minLength);
      if (schema.maxLength !== undefined) text = text.max(schema.maxLength);
      if (schema.pattern) text = text.regex(new RegExp(schema.pattern), isUrl ? urlMessage : undefined);
      if (schema.format === 'email') text = text.email();
      if (isUrl) text = text.url(urlMessage);
      if (schema.format === 'uuid') text = text.uuid();
      base = text;
      if (schema.enum && schema.enum.length > 0) {
        const choices = z.enum(schema.enum as [string, ...string[]]);
        base = schema.minLength !== undefined || schema.maxLength !== undefined || schema.pattern
          ? text.and(choices)
          : choices;
      }
      break;
    case 'integer':
    case 'number':
      let number = z.number();
      if (schema.type === 'integer') number = number.int();
      if (schema.minimum !== undefined) number = number.min(schema.minimum);
      if (schema.maximum !== undefined) number = number.max(schema.maximum);
      base = number;
      break;
    case 'boolean':
      base = z.boolean();
      break;
    case 'array':
      let array = z.array(schema.items ? schemaToZod(schema.items, fieldName, sharedFields) : z.unknown());
      if (schema.minItems !== undefined) array = array.min(schema.minItems);
      if (schema.maxItems !== undefined) array = array.max(schema.maxItems);
      base = array;
      break;
    case 'object':
      if (schema.properties) {
        const required = new Set(schema.required ?? []);
        const inner: ZodRawShape = {};
        for (const [k, p] of Object.entries(schema.properties)) {
          let zt = schemaToZod(p, k, sharedFields);
          if (!required.has(k)) zt = zt.optional();
          inner[k] = zt;
        }
        if (typeof schema.additionalProperties === 'object') {
          base = z.object(inner).catchall(schemaToZod(schema.additionalProperties, undefined, sharedFields));
        } else {
          const open = schema.additionalProperties ?? sharedFields;
          base = open ? z.object(inner).passthrough() : z.object(inner).strict();
        }
      } else if (schema.additionalProperties === false) {
        base = z.strictObject({});
      } else {
        base = z.record(z.string(), typeof schema.additionalProperties === 'object'
          ? schemaToZod(schema.additionalProperties, undefined, sharedFields)
          : z.unknown());
      }
      // In a composition a required key can be declared on a different branch.
      const requiredKeys = schema.required?.filter(key => !Object.hasOwn(schema.properties ?? {}, key));
      if (requiredKeys?.length) {
        base = base.refine(value => requiredKeys.every(key => Object.hasOwn(value as object, key)), 'Missing required property')
          .meta({ required: schema.required });
      }
      break;
    default:
      base = constraintSchema(schema);
  }
  if (schema.anyOf?.length) {
    const siblings = base;
    const branches = schema.anyOf.map(branch => schemaToZod(branch, fieldName, true));
    // Validate the same normalized value against both parts. An intersection
    // tries to merge their outputs, which fails when only one side trims a field.
    const alternatives = z.union(branches.map(branch => branch.pipe(siblings)));
    const normalize = siblingNormalizer({ ...schema, anyOf: undefined });
    base = z.preprocess(normalize, alternatives).meta({ ...inputJson(siblings), anyOf: branches.map(inputJson) });
  }
  if (schema.nullable) base = base.nullable();
  if (schema.nullable && schema['x-empty-as-null']) {
    // Keep blank clears visible when this validator is converted back to tool JSON Schema.
    const clearable = z.union([base, z.string().regex(/^\s*$/).transform(() => null)]);
    base = z.preprocess(blankAsNull, clearable);
  }
  if (schema.description) base = base.describe(schema.description);
  return base;
}
