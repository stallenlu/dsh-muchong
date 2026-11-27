// Smoke test for the dsh-muchong plugin skeleton.
// Run: node test-smoke.mjs   (offline; no network)
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const pkg = JSON.parse(await readFile(new URL('./package.json', import.meta.url), 'utf8'));

assert.equal(pkg.name, 'dsh-muchong');
assert.equal(pkg.version, '0.1.0');
assert.equal(pkg.type, 'module');
assert.equal(pkg.main, 'lib/host.mjs');
assert.equal(pkg.exports['.'], './lib/host.mjs');
assert.equal(pkg.exports['./client'], './client.js');
assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml');
assert.equal(pkg.dsh.client.platform, 'web');
assert.deepEqual(pkg.dsh.client.inject, ['slots']);
assert.equal(pkg.engines.node, '>=22');
assert.ok(Array.isArray(pkg.files) && pkg.files.includes('client.js'));

// Zero third-party dependencies (Global Constraints).
assert.equal(pkg.dependencies, undefined, 'dependencies must be absent');
assert.equal(pkg.optionalDependencies, undefined, 'optionalDependencies must be absent');
assert.equal(pkg.devDependencies, undefined, 'devDependencies must be absent');

const host = await import('./lib/host.mjs');
assert.equal(host.name, 'muchong');
assert.equal(typeof host.apply, 'function');
assert.equal(typeof host.Config['~standard'].validate, 'function');

// Every registered tool declares a name, a JSON-schema parameter block and a
// render function; none of them may accept a credential as an argument
// (Review Focus 1 — the cookie is only ever read from disk by the plugin).
const registered = [];
host.apply({ tools: { register(def) { registered.push(def); } } }, {});
assert.ok(registered.length >= 2, 'the plugin registers its tools');
const names = registered.map((r) => r.name);
const REQUIRED_TOOLS = [
  'muchong_status',
  'muchong_checkin',
  'muchong_diagnose',
  'muchong_draft_help',
  'muchong_publish_help',
  'muchong_backfill_help',
  'muchong_list_replies',
  'muchong_download',
  'muchong_close_help',
];
for (const required of REQUIRED_TOOLS) {
  assert.ok(names.includes(required), required + ' is registered, got: ' + names.join(','));
}
for (const def of registered) {
  assert.equal(typeof def.name, 'string');
  assert.equal(typeof def.description, 'string');
  assert.equal(def.parameters.type, 'object');
  assert.equal(def.parameters.additionalProperties, false);
  assert.equal(typeof def.execute, 'function');
  assert.equal(typeof def.output.render, 'function');
  // Match whole name tokens: "authors" is a citation field, not a credential
  // — a plain substring test would forbid it and the rule would be wrong.
  const paramNames = Object.keys(def.parameters.properties || {}).map((n) => n.toLowerCase());
  for (const name of paramNames) {
    for (const forbidden of ['cookie', 'password', 'auth', 'token', 'credential', 'secret']) {
      const token = new RegExp('(^|_)' + forbidden + '($|_)');
      assert.ok(!token.test(name), def.name + ' must not take a ' + forbidden + ' argument (got ' + name + ')');
    }
  }
}

const { resolveConfig, CONFIG_DEFAULTS } = await import('./lib/config.mjs');
assert.equal(resolveConfig({}, CONFIG_DEFAULTS).pollMinutes, 5);
assert.equal(resolveConfig({}, CONFIG_DEFAULTS).checkinEnabled, true);
assert.equal(resolveConfig({}, CONFIG_DEFAULTS).dataDir, '');

// pollMinutes is a closed ladder: 0 = off, then 5/10/15/30/60.
for (const bad of [7, 1, 4, 90, -5, '5']) {
  const result = host.Config['~standard'].validate({ ...CONFIG_DEFAULTS, pollMinutes: bad });
  assert.ok(result && Array.isArray(result.issues) && result.issues.length > 0, 'pollMinutes=' + bad + ' must be rejected');
}
for (const good of [0, 5, 10, 15, 30, 60]) {
  const result = host.Config['~standard'].validate({ ...CONFIG_DEFAULTS, pollMinutes: good });
  assert.equal(result.issues, undefined, 'pollMinutes=' + good + ' must be accepted');
}
assert.equal(CONFIG_DEFAULTS.pollMinutes, 5);

console.log('ok test-smoke');
