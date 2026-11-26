// Task 14: offline packaging self-check. No network, no install.
// Run: node test-pack.mjs
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';

const ROOT = new URL('.', import.meta.url);
const pkg = JSON.parse(await readFile(new URL('./package.json', import.meta.url), 'utf8'));

async function isFile(path) {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

// Expand the published `files` list the way a packer would: a pattern that
// ends in a wildcard expands over that directory, anything else is a path.
const shipped = [];
for (const pattern of pkg.files) {
  if (!pattern.includes('*')) {
    const full = new URL(pattern, ROOT).pathname.replace(/^\/([A-Za-z]:)/, '$1');
    if (await isFile(full)) shipped.push(pattern);
    continue;
  }
  const dir = pattern.slice(0, pattern.lastIndexOf('/'));
  const suffix = pattern.slice(pattern.lastIndexOf('*') + 1);
  let names = [];
  try {
    names = await readdir(new URL(dir + '/', ROOT));
  } catch {
    names = [];
  }
  for (const name of names) {
    if (suffix && !name.endsWith(suffix)) continue;
    if (!suffix && name.includes('.')) continue;
    shipped.push(dir + '/' + name);
  }
}

// ① no credential material may ever be packaged
for (const path of shipped) {
  assert.ok(!/cookie\.(key|bin)$/.test(path), 'credential file leaked into files: ' + path);
  assert.ok(!path.endsWith('.corrupt'), 'quarantined credential file in files: ' + path);
  assert.ok(!/(state\.json|settings\.json)$/.test(path), 'runtime state leaked into files: ' + path);
}

// ② the pieces a user actually needs are present
for (const required of ['client.js', 'cordis.patch.yml', 'README.md']) {
  assert.ok(shipped.includes(required), 'files must ship ' + required + ', got: ' + shipped.join(', '));
}
assert.ok(shipped.some((p) => p === 'lib/host.mjs'), 'files must ship lib/host.mjs');
assert.ok(shipped.some((p) => p === 'locale/zh.json'), 'files must ship the zh locale');

// ③ zero third-party imports: everything is a node: builtin or a relative path
const libDir = new URL('./lib/', import.meta.url);
const libFiles = (await readdir(libDir)).filter((n) => n.endsWith('.mjs'));
assert.ok(libFiles.length >= 8, 'the library is split by responsibility, got: ' + libFiles.join(','));
for (const name of libFiles) {
  const src = await readFile(new URL('./lib/' + name, import.meta.url), 'utf8');
  const specs = [...src.matchAll(/\bfrom\s+'([^']+)'/g)].map((m) => m[1]);
  for (const spec of specs) {
    const ok = spec.startsWith('node:') || spec.startsWith('./') || spec.startsWith('../');
    assert.ok(ok, 'lib/' + name + ' imports a non-builtin module: ' + spec);
  }
}

// ④ no runtime dependencies at all
assert.equal(pkg.dependencies, undefined, 'dependencies must be absent');
assert.equal(pkg.optionalDependencies, undefined, 'optionalDependencies must be absent');
assert.equal(pkg.engines && pkg.engines.node, '>=22', 'node >=22 is required');

// ⑤ no tool may accept a credential as an argument (Review Focus 1)
for (const name of libFiles) {
  const src = await readFile(new URL('./lib/' + name, import.meta.url), 'utf8');
  const blocks = src.split('parameters:').slice(1);
  for (const block of blocks) {
    const slice = block.slice(0, 900);
    for (const banned of ['cookie', 'password', 'auth']) {
      const re = new RegExp('\\b' + banned + '\\s*:', 'i');
      assert.ok(!re.test(slice), 'lib/' + name + ' exposes a credential parameter: ' + banned);
    }
  }
}

console.log('ok test-pack (' + shipped.length + ' files)');
