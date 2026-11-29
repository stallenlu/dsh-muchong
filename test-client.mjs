// Task 13: the panel client half. Static checks plus a loader stub.
// Run: node test-client.mjs   (no browser, no React installed)
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const SRC = await readFile(new URL('./client.js', import.meta.url), 'utf8');

// ── the four bridge endpoints the panel is allowed to talk to ────────────
for (const path of ['/api/dsh-muchong/status', '/api/dsh-muchong/cookie', '/api/dsh-muchong/baidu', '/api/dsh-muchong/diagnose', '/api/dsh-muchong/settings']) {
  assert.ok(SRC.includes(path), 'client.js must reference ' + path);
}

// ── a shipped panel never writes to the console ──────────────────────────
assert.ok(!/console\.log\s*\(/.test(SRC), 'no console.log in shipped client code');

// ── user-facing text must not leak forum jargon ──────────────────────────
for (const jargon of ['formhash', 'aid=', 'creditsubmit']) {
  assert.ok(!SRC.includes(jargon), 'client.js must not contain the site term ' + jargon);
}

// ── the cookie field is masked ───────────────────────────────────────────
assert.ok(SRC.includes('type: \'password\'') || SRC.includes('type: "password"'), 'the cookie input is type=password');
assert.ok(SRC.includes('baiduTitle'), 'the panel has a Baidu credential card');
assert.ok(SRC.includes('开发者工具') || SRC.includes(' DevTools '), 'the panel explains how to obtain credentials');

// ── factory shape: a slots plugin whose main slot renders a component ────
const h = (type, props, ...children) => ({ type, props: props || {}, children });
let hookStates = {};
let hookSetters = {};
let hookInit = [];
let hookCursor = 0;
const resetHooks = (init) => {
  hookStates = {};
  hookSetters = {};
  hookInit = init || [];
  hookCursor = 0;
};
const reactStub = {
  createElement: h,
  Fragment: 'fragment',
  useState: (v) => {
    const i = hookCursor++;
    if (!(i in hookStates)) hookStates[i] = i < hookInit.length ? hookInit[i] : (typeof v === 'function' ? v() : v);
    const setter = (nv) => { hookStates[i] = typeof nv === 'function' ? nv(hookStates[i]) : nv; };
    hookSetters[i] = setter;
    return [hookStates[i], setter];
  },
  useEffect: () => {},
  useCallback: (fn) => fn,
  useMemo: (fn) => fn(),
  useRef: (v) => ({ current: v }),
};

let loaded = null;
globalThis.window = {
  __ModuleLoader__: {
    load(def) { loaded = def; },
  },
};
await import('./client.js');
assert.ok(loaded, 'client.js registers itself with the module loader');
assert.equal(loaded.id, 'dsh-muchong');
assert.equal(typeof loaded.factory, 'function');

const requireStub = (name) => {
  if (name === 'react') return reactStub;
  throw new Error('unexpected module: ' + name);
};
const plugin = loaded.factory(requireStub);
assert.ok(plugin && typeof plugin === 'object', 'the factory returns a plugin object');
assert.deepEqual(plugin.inject, ['slots']);
assert.equal(typeof plugin.apply, 'function');

// Applying it against a fake slots service must register a main page, one
// sidebar entry, and must not throw when the browser APIs are absent.
const registered = [];
const makeCtx = () => ({
  effect(fn) { const d = fn(); return typeof d === 'function' ? d : () => {}; },
  get() { return undefined; },
  slots: {
    inject(_slot, generator) {
      const it = generator();
      let step = it.next();
      while (!step.done) step = it.next();
    },
    register(options, component) {
      registered.push({ options, component });
      return () => {};
    },
  },
});
plugin.apply(makeCtx());

const main = registered.find((r) => r.options && r.options.name === 'main');
assert.ok(main, 'the main page is registered');
assert.equal(typeof main.component, 'function', 'the main slot renders a component');
const sidebar = registered.find((r) => r.options && r.options.name === 'sidebar.panellist');
assert.ok(sidebar, 'a sidebar entry is registered');

// Rendering the main page once must produce a tree without throwing.
const tree = main.component({});
assert.ok(tree && typeof tree === 'object');

// ── with no cookie stored, the actions that could only fail are disabled ──
// The registration returns a component wrapper; call it to get the panel node,
// then the panel element itself. Status is still null here, which is exactly
// the state in which a click used to answer with a red "no cookie" error.
{
  const panel = tree.type(tree.props); // MuchongPanel({ dict })
  const flat = [];
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach(walk); return; }
    flat.push(node);
    (node.children || []).forEach(walk);
  };
  walk(panel);
  for (const label of ['立即领取积分', '运行结构诊断']) {
    const btn = flat.find((n) => n.type === 'button' && (n.children || []).includes(label));
    assert.ok(btn, 'the panel offers the "' + label + '" button');
    assert.equal(btn.props.disabled, true, '"' + label + '" is disabled until a cookie is imported');
  }
  const save = flat.find((n) => n.type === 'button' && (n.children || []).includes('保存'));
  assert.equal(save.props.disabled, false, 'saving the cookie stays available');
}

// ── already-configured panel: an empty Save must explain, not mislead ────
{
  const configured = { fingerprint: '8c9b6a52', loggedIn: true, baiduConfigured: true, baiduFingerprint: '9d0d452', pollMinutes: 5, checkinEnabled: true };
  const tree = main.component({});
  resetHooks([configured]);
  const panel = tree.type(tree.props);
  const flat = [];
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach(walk); return; }
    flat.push(node);
    (node.children || []).forEach(walk);
  };
  walk(panel);
  const saveCookieBtn = flat.find((n) => n.type === 'button' && (n.children || []).includes('保存'));
  assert.ok(saveCookieBtn, 'the cookie Save button exists');
  saveCookieBtn.props.onClick();
  const noticeAfterCookie = hookStates[2];
  assert.ok(noticeAfterCookie, 'clicking Save with an empty box still gives feedback');
  assert.ok(!/请先导入/.test(noticeAfterCookie.text), 'an already-imported cookie must not be told to import first');
  assert.ok(/已/.test(noticeAfterCookie.text), 'the feedback says a cookie is already saved');

  const saveBaiduBtn = flat.find((n) => n.type === 'button' && (n.children || []).includes('保存凭据'));
  assert.ok(saveBaiduBtn, 'the Baidu Save button exists');
  saveBaiduBtn.props.onClick();
  const noticeAfterBaidu = hookStates[2];
  assert.ok(noticeAfterBaidu, 'clicking Save credentials with empty boxes still gives feedback');
  assert.ok(!/BDUSS 和 STOKEN 都要填/.test(noticeAfterBaidu.text), 'configured Baidu credentials must not be told both values are missing');
  assert.ok(/已/.test(noticeAfterBaidu.text), 'the feedback says credentials are already saved');
}

// ── every host token we reference must actually exist ────────────────────
// A misspelt --dsw-alias-* name is a silent failure: var() falls back to the
// literal, so in the dark theme the cards stay light and nobody sees an error.
// This list is the subset of the host's alias tokens this panel is allowed to
// use; verify names against the host bundle before adding one.
{
  const allowed = new Set([
    '--dsw-alias-label-primary',
    '--dsw-alias-label-secondary',
    '--dsw-alias-label-tertiary',
    '--dsw-alias-label-on-color',
    '--dsw-alias-label-primary-foreground',
    '--dsw-alias-card-fill',
    '--dsw-alias-border-l2',
    '--dsw-alias-border-l3',
    '--dsw-alias-button-primary-fill',
    '--dsw-alias-interactive-bg-hover',
    '--dsw-alias-state-success-primary',
    '--dsw-alias-state-warn-primary',
    '--dsw-alias-state-error-primary',
  ]);
  const used = new Set((SRC.match(/var\(--dsw-[a-zA-Z0-9-]+/g) || []).map((s) => s.slice(4)));
  for (const token of used) {
    assert.ok(allowed.has(token), 'client.js references a host token that is not verified to exist: ' + token);
  }
  assert.ok(used.size > 0, 'the panel themes itself with host tokens');
}

// ── the primary button's label must pair with its fill ──────────────────
// --dsw-alias-button-primary-fill is the *brand* colour, which the host draws
// as near-white in dark mode and near-black in light mode. Pairing it with
// --dsw-alias-label-on-color (always white) gives a white label on a white
// button: the text disappears. The matching token is -label-primary-foreground.
assert.match(SRC, /--dsm-fg:\s*var\(--dsw-alias-label-primary-foreground/, 'the primary button label uses the foreground that pairs with the fill');
assert.doesNotMatch(SRC, /--dsm-fg:\s*var\(--dsw-alias-label-on-color/, 'label-on-color is always white and disappears on the light fill');

// ── a native option list does not inherit the select's colours ──────────
assert.match(SRC, /\.dsm-select option\s*\{[^}]*background:/, 'the dropdown options are themed, not the browser default white');

// ── the three cards must not size themselves to their own content ────────
assert.match(SRC, /\.dsm-grid\s*\{[^}]*align-items:\s*stretch/, 'the grid stretches every card to the row height');
assert.doesNotMatch(SRC, /\.dsm-grid\s*\{[^}]*align-items:\s*start/, 'a start-aligned grid makes the three cards different heights');
assert.match(SRC, /\.dsm-card\s*\{[^}]*height:\s*100%/, 'each card fills the stretched cell');

// ── locale files exist and carry the same keys ───────────────────────────
const zh = JSON.parse(await readFile(new URL('./locale/zh.json', import.meta.url), 'utf8'));
const en = JSON.parse(await readFile(new URL('./locale/en.json', import.meta.url), 'utf8'));
assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort(), 'locale keys match');

// locale/*.json is host-side metadata only. If a key here has no counterpart in
// the inlined UI dictionary it would be a second, drifting source of text.
{
  const src = await readFile(new URL('./client.js', import.meta.url), 'utf8');
  const uiKeys = new Set((src.match(/^\s{4,8}[A-Za-z][A-Za-z0-9]*:\s*"/gm) || []).map((s) => s.trim().replace(/:\s*"$/, '')));
  for (const key of Object.keys(zh)) {
    assert.ok(uiKeys.has(key), 'locale key "' + key + '" must exist in the inlined UI dictionary too');
  }
}
assert.equal(typeof zh.title, 'string');

console.log('ok test-client');
