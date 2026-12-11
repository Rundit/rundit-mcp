import { describe, expect, it } from 'vitest';
import { Validator, type Schema } from '@cfworker/json-schema';
import { z } from 'zod';
import { schemaToZodShape, type JsonSchemaFragment } from '../src/rundit/json-schema-to-zod.js';

describe('schemaToZodShape', () => {
  it('preserves numeric maps such as closing amounts per commitment', () => {
    const { amounts } = schemaToZodShape({ type: 'object', properties: {
      amounts: { type: 'object', additionalProperties: { type: 'number' } },
    } });
    expect(amounts.parse({ commitment: 1200 })).toEqual({ commitment: 1200 });
    expect(amounts.safeParse({ commitment: '1200' }).success).toBe(false);
  });

  it('uses schema titles for labels without domain-specific field-name rules', () => {
    const shape = schemaToZodShape({ type: 'object', properties: {
      arbitraryField: { type: 'string', format: 'uri', title: 'Documentation link' },
    } });
    const result = shape.arbitraryField.safeParse('not-a-url');
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.issues[0].message).toBe('Documentation link must be a valid URL.');
  });

  it('applies empty-to-null normalization only when explicitly requested by schema metadata', () => {
    const shape = schemaToZodShape({ type: 'object', properties: {
      clearable: { type: 'string', format: 'email', nullable: true, 'x-empty-as-null': true },
      ordinary: { type: 'string', nullable: true },
      required: { type: 'string', minLength: 1 },
    }, required: ['required'] });
    expect(shape.clearable.parse(' ')).toBeNull();
    expect(shape.clearable.parse(' person@example.com ')).toBe('person@example.com');
    expect(shape.clearable.parse(undefined)).toBeUndefined();
    expect(shape.ordinary.parse('')).toBe('');
    expect(shape.required.safeParse('').success).toBe(false);
  });
  it('enforces inclusive numeric bounds and integer values', () => {
    const shape = schemaToZodShape({ type: 'object', properties: {
      count: { type: 'integer', minimum: 0, maximum: 2 },
      amount: { type: 'number', minimum: 0, maximum: 2 },
    }, required: ['count', 'amount'] });
    for (const value of [0, 2]) expect(shape.count.safeParse(value).success).toBe(true);
    for (const value of [-1, 3, 0.5]) expect(shape.count.safeParse(value).success).toBe(false);
    expect(shape.amount.safeParse(0.5).success).toBe(true);
    for (const value of [-0.1, 2.1]) expect(shape.amount.safeParse(value).success).toBe(false);
  });

  it('enforces string length and pattern even when an enum is present', () => {
    const shape = schemaToZodShape({ type: 'object', properties: {
      code: { type: 'string', minLength: 2, maxLength: 3, pattern: '^[A-Z]+$' },
      choice: { type: 'string', enum: ['A', 'AB', 'abcd', 'ABCD'], minLength: 2, maxLength: 3, pattern: '^[A-Z]+$' },
    }, required: ['code', 'choice'] });
    for (const value of ['AB', 'ABC']) expect(shape.code.safeParse(value).success).toBe(true);
    for (const value of ['A', 'ABCD', 'ab']) expect(shape.code.safeParse(value).success).toBe(false);
    expect(shape.choice.safeParse('AB').success).toBe(true);
    for (const value of ['A', 'abcd', 'ABCD', 'AC']) expect(shape.choice.safeParse(value).success).toBe(false);
  });

  it('enforces nested array limits without losing false, zero or null', () => {
    const shape = schemaToZodShape({ type: 'object', properties: {
      items: { type: 'array', minItems: 1, maxItems: 2, items: {
        type: 'object', properties: {
          active: { type: 'boolean' },
          values: { type: 'array', minItems: 1, maxItems: 2, items: { type: 'number', nullable: true } },
        }, required: ['active', 'values'],
      } },
    }, required: ['items'] });
    const item = { active: false, values: [0, null] };
    expect(shape.items.parse([item])).toEqual([item]);
    expect(shape.items.safeParse([item, item]).success).toBe(true);
    for (const value of [[], [item, item, item], [{ ...item, values: [] }], [{ ...item, values: [0, 1, 2] }], [{ values: [0] }]]) {
      expect(shape.items.safeParse(value).success).toBe(false);
    }
  });

  it('returns an empty shape for non-object schemas', () => {
    expect(schemaToZodShape({ type: 'string' })).toEqual({});
    expect(schemaToZodShape({})).toEqual({});
  });

  it('makes properties optional unless listed in required', () => {
    const shape = schemaToZodShape({
      type: 'object',
      properties: {
        name: { type: 'string' },
        limit: { type: 'number' },
      },
      required: ['name'],
    });

    expect(shape.name.safeParse(undefined).success).toBe(false);
    expect(shape.name.safeParse('acme').success).toBe(true);
    expect(shape.limit.safeParse(undefined).success).toBe(true);
    expect(shape.limit.safeParse(10).success).toBe(true);
    expect(shape.limit.safeParse('10').success).toBe(false);
  });

  it('maps enums, booleans, arrays, and nested objects', () => {
    const shape = schemaToZodShape({
      type: 'object',
      properties: {
        period: { type: 'string', enum: ['month', 'quarter', 'year'] },
        active: { type: 'boolean' },
        companyIds: { type: 'array', items: { type: 'number' } },
        filter: {
          type: 'object',
          properties: { search: { type: 'string' } },
        },
      },
      required: ['period', 'active', 'companyIds', 'filter'],
    });

    expect(shape.period.safeParse('quarter').success).toBe(true);
    expect(shape.period.safeParse('decade').success).toBe(false);
    expect(shape.active.safeParse(true).success).toBe(true);
    expect(shape.companyIds.safeParse([1, 2]).success).toBe(true);
    expect(shape.companyIds.safeParse(['1']).success).toBe(false);
    expect(shape.filter.safeParse({ search: 'x' }).success).toBe(true);
  });

  it('accepts null for nullable properties without making them optional', () => {
    const shape = schemaToZodShape({
      type: 'object',
      properties: {
        value: { type: 'number', nullable: true },
      },
      required: ['value'],
    });

    expect(shape.value.safeParse(null).success).toBe(true);
    expect(shape.value.safeParse(42).success).toBe(true);
    expect(shape.value.safeParse(undefined).success).toBe(false);
  });
});

describe('composed tool input schemas', () => {
  function field(fragment: JsonSchemaFragment) {
    return schemaToZodShape({ type: 'object', properties: { value: fragment }, required: ['value'] }).value;
  }

  function checkWireAndRuntime(fragment: JsonSchemaFragment, valid: unknown[], invalid: unknown[]) {
    const parser = field(fragment);
    const wire = new Validator(z.toJSONSchema(parser, { target: 'draft-7', io: 'input' }) as Schema);
    for (const [expected, values] of [[true, valid], [false, invalid]] as const) {
      for (const value of values) {
        expect(parser.safeParse(value).success).toBe(expected);
        expect(wire.validate(value).valid).toBe(expected);
      }
    }
    return parser;
  }

  it('uses the normalized email for both the branch and sibling constraints in either order', () => {
    const short = { type: 'string', maxLength: 7 };
    const email = { type: 'string', format: 'email' };
    for (const [outer, inner] of [[short, email], [email, short]]) {
      const parser = checkWireAndRuntime({ ...outer, anyOf: [inner] }, ['a@b.com'], ['aa@b.com', 'abc']);
      expect(parser.parse(' a@b.com ')).toBe('a@b.com');
    }
    const fallback = field({ anyOf: [email, { type: 'string' }] });
    expect(fallback.parse(' plain text ')).toBe(' plain text ');
  });

  it('combines transformations on shared object fields before either side checks their lengths', () => {
    const email = { type: 'string', format: 'email' };
    const short = { type: 'string', maxLength: 7 };
    const parser = field({
      properties: { from: { anyOf: [email] }, to: short },
      anyOf: [{ properties: { from: short, to: email } }],
    });
    expect(parser.parse({ from: ' a@b.com ', to: ' b@a.com ' })).toEqual({ from: 'a@b.com', to: 'b@a.com' });
    expect(parser.safeParse({ from: ' aa@b.com ', to: ' b@a.com ' }).success).toBe(false);
  });

  it('parses nested keywords without a type and preserves other JSON types and open properties', () => {
    const email = { type: 'string', nullable: true, 'x-empty-as-null': true, format: 'email' };
    const fragment = { properties: { contact: { properties: { email } } }, additionalProperties: { items: email } };
    const parser = checkWireAndRuntime(fragment,
      [false, 0, null, [], { contact: { email: null, extra: 0 }, others: ['a@b.com', null] }],
      [{ contact: { email: 'bad' } }, { others: [false] }]);
    const input = { contact: { email: ' ', extra: 0 }, others: [' a@b.com ', '  '], flag: false };
    expect(parser.parse(input)).toEqual({ contact: { email: null, extra: 0 }, others: ['a@b.com', null], flag: false });
    expect(input.contact.email).toBe(' ');
    const map = field({ additionalProperties: email });
    expect(map.parse({ a: ' ', b: ' a@b.com ' })).toEqual({ a: null, b: 'a@b.com' });
  });

  it('keeps shared required fields and respects explicitly closed objects on either side of anyOf', () => {
    const id = { type: 'string' };
    const outer = { type: 'object', properties: { id }, required: ['id'] };
    const branch = { properties: { total: { type: 'number' } }, required: ['total'] };
    const row = { id: 'a', total: 0, extra: false };
    const open = checkWireAndRuntime({ ...outer, anyOf: [branch] }, [row], [{ id: 'a' }, { total: 0 }, { ...row, total: '0' }]);
    expect(open.parse(row)).toEqual(row);
    for (const closed of [
      { ...outer, additionalProperties: false, anyOf: [branch] },
      { ...outer, anyOf: [{ ...branch, additionalProperties: false }] },
    ]) {
      checkWireAndRuntime(closed, [], [row, { id: 'a', total: 0 }]);
    }
    checkWireAndRuntime({ ...outer, anyOf: [{ type: 'object', required: ['id'] }] }, [{ id: 'a' }], [{}]);
  });

  it('preserves typed maps, nullable alternatives and type-conditional constraints', () => {
    const map = { type: 'object', additionalProperties: { anyOf: [{ type: 'integer', minimum: 0 }, { type: 'null' }] } };
    checkWireAndRuntime(map, [{ amount: 0, other: null }, {}], [{ amount: -1 }, { amount: false }, null]);
    checkWireAndRuntime({ anyOf: [{ type: 'number', nullable: true }, { type: 'string', enum: ['open'] }] },
      [0, null, 'open'], [false, 'closed']);
    checkWireAndRuntime({ minimum: 2, required: ['id'], additionalProperties: false, properties: { id: { type: 'string' } } },
      [null, true, 'x', [], 2, { id: 'a' }], [1, {}, { id: 1 }, { id: 'a', extra: 1 }]);
  });
});
