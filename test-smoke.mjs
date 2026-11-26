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
