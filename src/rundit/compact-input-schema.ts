import { z } from 'zod';

type Schema = z.core.JSONSchema.JSONSchema;

// Each tool is a standalone JSON Schema document. Point repeated input schemas at
// their first occurrence in this tool so clients can resolve refs without I/O.
export function compactInputSchema(root: Schema): Schema {
  const locations = new Map<string, string>();

  function visit(schema: Schema, path: string): Schema {
    const key = JSON.stringify(schema);
    const first = locations.get(key);
    if (first && JSON.stringify({ $ref: first }).length < key.length) {
      return { $ref: first };
    }
    if (!first || path.length < first.length) locations.set(key, path);
    const result = { ...schema };
    if (schema.properties) {
      result.properties = Object.fromEntries(Object.entries(schema.properties).map(([name, property]) => {
        const token = encodeURIComponent(name.replaceAll('~', '~0').replaceAll('/', '~1'));
        if (typeof property === 'boolean') return [name, property];
        return [name, visit(property, path + '/properties/' + token)];
      }));
    }
    if (schema.items && !Array.isArray(schema.items) && typeof schema.items === 'object') {
      result.items = visit(schema.items, path + '/items');
    }
    for (const keyword of ['anyOf', 'allOf', 'oneOf'] as const) {
      const branches = schema[keyword];
      if (branches) result[keyword] = branches.map((branch, index) => visit(branch, path + '/' + keyword + '/' + index));
    }
    if (typeof schema.additionalProperties === 'object') {
      result.additionalProperties = visit(schema.additionalProperties, path + '/additionalProperties');
    }
    return result;
  }

  return visit(root, '#');
}
