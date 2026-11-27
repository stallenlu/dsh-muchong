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

// A schema can be valid yet the tool can still return a value that fails it —
// exactly what happened when an unresolved DOI yielded a meta object with two
// of ten required keys, and muchong_draft_help failed output validation. Check
// the *actual* return value of the offline-safe tools against their schema.
function checkValue(value, schema, path, issues) {
  if (!schema || typeof schema !== 'object') return;
  if (Object.hasOwn(schema, 'oneOf')) {
    if (!schema.oneOf.some((sub) => {
      const before = issues.length;
      checkValue(value, sub, path, issues);
      const ok = issues.length === before;
      issues.length = before;
      return ok;
    })) issues.push(path + ': matches no oneOf branch');
    return;
  }
  const t = schema.type;
  if (t === 'object') {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      issues.push(path + ': expected object');
      return;
    }
    for (const required of schema.required || []) {
      if (!Object.hasOwn(value, required)) issues.push(path + '.' + required + ': missing required property');
    }
    for (const [key, sub] of Object.entries(schema.properties || {})) {
      if (Object.hasOwn(value, key)) checkValue(value[key], sub, path + '.' + key, issues);
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!Object.hasOwn(schema.properties || {}, key)) issues.push(path + '.' + key + ': undeclared property');
      }
    }
  } else if (t === 'array') {
    if (!Array.isArray(value)) { issues.push(path + ': expected array'); return; }
    value.forEach((item, i) => checkValue(item, schema.items, path + '[' + i + ']', issues));
  } else if (t === 'string') {
    if (typeof value !== 'string') issues.push(path + ': expected string');
  } else if (t === 'number' || t === 'integer') {
    if (typeof value !== 'number') issues.push(path + ': expected number');
  } else if (t === 'boolean') {
    if (typeof value !== 'boolean') issues.push(path + ': expected boolean');
  } else if (t === 'null') {
    if (value !== null) issues.push(path + ': expected null');
  }
}

const draftTool = tools.find((t) => t.name === 'muchong_draft_help');
const draftValue = await draftTool.execute({ title: '某篇文献', body: '正文内容足够长了谢谢' });
const draftIssues = [];
checkValue(draftValue, draftTool.output.schema, 'value', draftIssues);
assert.deepEqual(draftIssues, [], 'a draft with no lookup still satisfies its output schema');

console.log('ok test-schema (' + tools.length + ' tools)');