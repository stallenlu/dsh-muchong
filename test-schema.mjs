// Tool schema conformance: every declared schema must stay inside the host's
// enforced JSON Schema subset (single scalar type, oneOf, ...). The host
// REFUSES a plugin whose schema uses a type array, so this is a load gate.
import assert from 'node:assert/strict';
import { apply } from './lib/host.mjs';

const ANNOTATIONS = new Set(['description', 'title', 'default', 'examples']);
const CONSTRAINTS = new Set(['type', 'oneOf', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const']);
const TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);

function checkSchema(node, path, problems) {
  if (node === null || typeof node !== 'object' || Array.isArray(node)) {
    problems.push(path + ': not a schema object');
    return;
  }
  for (const key of Object.keys(node)) {
    if (!CONSTRAINTS.has(key) && !ANNOTATIONS.has(key)) {
      problems.push(path + '.' + key + ': unsupported keyword');
    }
  }
  if (Object.hasOwn(node, 'type')) {
    if (Array.isArray(node.type)) {
      problems.push(path + '.type: type arrays are not supported');
    } else if (typeof node.type !== 'string' || !TYPES.has(node.type)) {
      problems.push(path + '.type: must be one of ' + [...TYPES].join('/'));
    }
  }
  if (Object.hasOwn(node, 'oneOf')) {
    if (Object.hasOwn(node, 'type')) problems.push(path + ': cannot declare both type and oneOf');
    if (!Array.isArray(node.oneOf) || node.oneOf.length < 2) problems.push(path + '.oneOf: needs at least two schemas');
    else node.oneOf.forEach((sub, i) => checkSchema(sub, path + '.oneOf[' + i + ']', problems));
  }
  if (Object.hasOwn(node, 'properties')) {
    if (node.type !== 'object') problems.push(path + '.properties: only on type object');
    for (const [key, sub] of Object.entries(node.properties)) checkSchema(sub, path + '.properties.' + key, problems);
  }
  if (Object.hasOwn(node, 'items')) {
    if (node.type !== 'array') problems.push(path + '.items: only on type array');
    checkSchema(node.items, path + '.items', problems);
  }
  if (Object.hasOwn(node, 'required') && node.type !== 'object') problems.push(path + '.required: only on type object');
  if (Object.hasOwn(node, 'enum') && node.type !== 'string') problems.push(path + '.enum: only checked on type string here');
}

const tools = [];
const ctx = {
  tools: { register(def) { tools.push(def); return () => {}; } },
  get() { return undefined; },
  effect(fn) { const d = fn(); return () => { if (typeof d === 'function') d(); }; },
};
apply(ctx, {});

assert.equal(tools.length >= 9, true, 'all tools register');

const problems = [];
for (const tool of tools) {
  assert.equal(typeof tool.name, 'string', 'every tool has a name');
  assert.equal(typeof tool.description, 'string', 'every tool has a description');
  checkSchema(tool.parameters, tool.name + '.parameters', problems);
  if (tool.output && tool.output.schema) checkSchema(tool.output.schema, tool.name + '.output', problems);
}

assert.deepEqual(problems, [], 'every schema stays inside the enforced subset');
console.log('ok test-schema (' + tools.length + ' tools)');