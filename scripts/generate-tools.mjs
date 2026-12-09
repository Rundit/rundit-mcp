#!/usr/bin/env node
// Reads the openapi.json shipped with @rundit-sdk/client and emits
// src/generated/tools.ts — one MCP ToolSpec per SDK operation.
//
// Pass --check to verify the local build artifact matches the current SDK
// without writing; non-zero exit signals drift.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { invokeExpr } from './generate-invoke-expr.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const sdkRoot = resolve(root, 'node_modules/@rundit-sdk/client');
const openapiPath = resolve(sdkRoot, 'openapi.json');
const sdkPackagePath = resolve(sdkRoot, 'package.json');
const outPath = resolve(root, 'src/generated/tools.ts');
const checkMode = process.argv.includes('--check');

const openapi = JSON.parse(readFileSync(openapiPath, 'utf8'));
const sdkPkg = JSON.parse(readFileSync(sdkPackagePath, 'utf8'));

function resolveRef(ref) {
  const segments = ref.replace(/^#\//, '').split('/');
  let node = openapi;
  for (const seg of segments) node = node?.[seg];
  if (!node) throw new Error(`Unresolved $ref ${ref}`);
  return node;
}

function expand(schema, composed = false) {
  if (!schema || typeof schema !== 'object') return schema;
  if (schema.$ref) return expand(resolveRef(schema.$ref), composed);
  const sharedFields = composed || Boolean(schema.anyOf);
  if (schema.allOf?.length === 1) {
    const { allOf, ...rest } = schema;
    return expand({ ...expand(allOf[0], sharedFields), ...rest }, sharedFields);
  }
  const expanded = { ...schema };
  if (schema.items) expanded.items = expand(schema.items, sharedFields);
  if (schema.anyOf) expanded.anyOf = schema.anyOf.map(branch => expand(branch, true));
  if (schema.properties) {
    expanded.properties = Object.fromEntries(
      Object.entries(schema.properties).map(([name, value]) => [name, expand(value, sharedFields)]),
    );
    if (!sharedFields && schema.type === 'object') {
      expanded.additionalProperties ??= false;
    }
  }
  if (typeof schema.additionalProperties === 'object') {
    expanded.additionalProperties = expand(schema.additionalProperties, sharedFields);
  }
  return expanded;
}

const snake = (s) =>
  s.replace(/([a-z\d])([A-Z])/g, '$1_$2').replace(/([A-Z])([A-Z][a-z])/g, '$1_$2').toLowerCase();

const operations = [];
for (const [path, methods] of Object.entries(openapi.paths)) {
  for (const [method, op] of Object.entries(methods)) {
    const ns = op['x-sdk-namespace'];
    const operation = op['x-sdk-operation'];
    if (!ns || !operation) continue;

    const params = op.parameters ?? [];
    const pathParams = params.filter((p) => p.in === 'path');
    const queryParams = params.filter((p) => p.in === 'query');

    let body = null;
    const bodySchema = op.requestBody?.content?.['application/json']?.schema;
    if (bodySchema) body = expand(bodySchema);

    const properties = {};
    const required = [];

    const addProp = (name, schema, isRequired, description) => {
      const next = { ...schema };
      if (description && !next.description) next.description = description;
      properties[name] = next;
      if (isRequired) required.push(name);
    };

    for (const p of pathParams) addProp(p.name, expand(p.schema), true, p.description);
    for (const p of queryParams) addProp(p.name, expand(p.schema), !!p.required, p.description);
    if (body && body.type === 'object' && body.properties) {
      const bodyRequired = new Set(body.required ?? []);
      for (const [name, schema] of Object.entries(body.properties)) {
        addProp(name, schema, bodyRequired.has(name), undefined);
      }
    }

    operations.push({
      ns,
      operation,
      name: `${snake(ns)}_${snake(operation)}`,
      summary: op.summary ?? '',
      description: op.description ?? null,
      method: method.toUpperCase(),
      annotations: op['x-mcp-annotations'],
      scopes: op['x-api-key-scopes'] ?? [],
      path,
      pathParamNames: pathParams.map((p) => p.name),
      hasQuery: queryParams.length > 0,
      hasBody: !!body,
      inputSchema: {
        type: 'object',
        properties,
        ...(required.length ? { required } : {}),
        additionalProperties: false,
      },
    });
  }
}

operations.sort((a, b) => a.name.localeCompare(b.name));

function describeTool(op) {
  if (op.description && op.summary && op.description !== op.summary) {
    return `${op.summary}\n\n${op.description}`;
  }
  return op.summary || op.description || op.name;
}

function indentJson(value, indent) {
  const pad = ' '.repeat(indent);
  return JSON.stringify(value, null, 2)
    .split('\n')
    .map((line, i) => (i === 0 ? line : pad + line))
    .join('\n');
}

const out = [];
out.push('// AUTO-GENERATED FILE — DO NOT EDIT.');
out.push('// Regenerate with: npm run codegen');
out.push(`// Source: @rundit-sdk/client v${sdkPkg.version} (openapi.json)`);
out.push('');
out.push("import type { RunditClient } from '@rundit-sdk/client';");
out.push('');
out.push(`export const SDK_VERSION = ${JSON.stringify(sdkPkg.version)};`);
out.push('');
out.push('export interface ToolSpec {');
out.push('  name: string;');
out.push('  scopes: string[];');
out.push('  description: string;');
out.push('  annotations: { readOnlyHint: boolean; destructiveHint: boolean };');
out.push('  inputSchema: {');
out.push("    type: 'object';");
out.push('    properties: Record<string, unknown>;');
out.push('    required?: string[];');
out.push('    additionalProperties?: boolean;');
out.push('  };');
out.push('  // eslint-disable-next-line @typescript-eslint/no-explicit-any');
out.push('  invoke: (client: RunditClient, args: any) => Promise<unknown>;');
out.push('}');
out.push('');
out.push('export const TOOLS: ToolSpec[] = [');
for (const op of operations) {
  out.push('  {');
  out.push(`    name: ${JSON.stringify(op.name)},`);
  out.push(`    scopes: ${JSON.stringify(op.scopes)},`);
  out.push(`    description: ${JSON.stringify(describeTool(op))},`);
  const readOnly = ['get', 'list', 'search', 'compare', 'aggregate'].some((prefix) => op.operation.startsWith(prefix));
  out.push(`    annotations: ${JSON.stringify(op.annotations ?? { readOnlyHint: readOnly, destructiveHint: !readOnly })},`);
  out.push(`    inputSchema: ${indentJson(op.inputSchema, 4)},`);
  out.push(`    invoke: ${invokeExpr(op)},`);
  out.push('  },');
}
out.push('];');
out.push('');

const content = out.join('\n');

if (checkMode) {
  const current = existsSync(outPath) ? readFileSync(outPath, 'utf8') : '';
  if (current !== content) {
    process.stderr.write(
      `[codegen:check] ${outPath} is out of date for @rundit-sdk/client v${sdkPkg.version}.\n` +
        `Run 'npm run codegen' to refresh the build artifact.\n`,
    );
    process.exit(1);
  }
  process.stderr.write(`[codegen:check] up to date (${sdkPkg.version}, ${operations.length} tools)\n`);
} else {
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, content);
  process.stderr.write(
    `[codegen] wrote ${operations.length} tools from @rundit-sdk/client v${sdkPkg.version} -> ${outPath}\n`,
  );
}
