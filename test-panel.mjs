// Task 12: the same-origin bridge the panel talks to.
// Run: node test-panel.mjs   (offline; in-process routes over a real server)
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const P = await import('./lib/panel.mjs');
const Store = await import('./lib/store.mjs');

const COOKIE = 'uchome_auth=TESTONLYDEADBEEF; uchome_sid=TESTONLYSID';
const dir = await mkdtemp(join(tmpdir(), 'dsh-muchong-panel-'));

// A Cordis-shaped context: inject() hands us a fake scope whose webServer
// records routes and whose effect() runs the disposer body immediately.
const routes = [];
const fakeCtx = {
  inject(_names, callback) {
    callback({
      get(name) {
        if (name === 'webServer') {
          return {
            register(route) { routes.push(route); return function () {}; },
          };
        }
        return undefined;
      },
      effect(fn) { const d = fn(); return function () { if (typeof d === 'function') d(); }; },
    });
  },
};

P.registerPanel(fakeCtx, { dir });
assert.ok(routes.length >= 1, 'the bridge registers at least one route');

const server = createServer(function (req, res) {
  const route = routes.find(function (r) { return r.path === req.url.split('?')[0]; });
  if (!route) { res.writeHead(404); res.end('no route'); return; }
  route.handler(req, res);
});
await new Promise(function (r) { server.listen(0, '127.0.0.1', r); });
const port = server.address().port;
const origin = 'http://127.0.0.1:' + port;

async function call(method, path, body, headers) {
  const init = { method, headers: Object.assign({ origin }, headers || {}) };
  if (body !== undefined) {
    init.body = JSON.stringify(body);
    init.headers['content-type'] = 'application/json';
  }
  const res = await fetch(origin + path, init);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: res.status, text, json, headers: res.headers };
}

try {
  // ── ping ─────────────────────────────────────────────────────────────
  {
    const r = await call('GET', '/api/dsh-muchong/ping');
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    assert.equal(typeof r.json.version, 'string');
  }

  // ── status before any cookie: not logged in, in plain words ───────────
  {
    const r = await call('GET', '/api/dsh-muchong/status');
    assert.equal(r.status, 200);
    assert.equal(r.json.loggedIn, false);
    assert.equal(r.json.fingerprint, null);
    assert.ok(typeof r.json.message === 'string' && r.json.message.length > 0, 'a human message, not silence');
  }

  // ── cookie import: accepted, and NEVER echoed back ────────────────────
  {
    const r = await call('POST', '/api/dsh-muchong/cookie', { cookie: COOKIE });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    assert.equal(typeof r.json.fingerprint, 'string');
    assert.ok(!r.text.includes('TESTONLYDEADBEEF'), 'the response must not echo the cookie');
    assert.ok(!r.text.includes('uchome_sid'), 'not even the cookie names');

    const stored = await Store.loadCookie(dir);
    assert.equal(stored, COOKIE, 'the cookie really landed in the encrypted store');

    const after = await call('GET', '/api/dsh-muchong/status');
    assert.equal(after.json.loggedIn, true);
    assert.equal(after.json.fingerprint, r.json.fingerprint);
  }

  // ── settings: a value off the ladder is refused, a good one sticks ────
  {
    const bad = await call('POST', '/api/dsh-muchong/settings', { pollMinutes: 7 });
    assert.equal(bad.status, 400);
    assert.equal(bad.json.ok, false);

    const good = await call('POST', '/api/dsh-muchong/settings', { pollMinutes: 15, checkinEnabled: false });
    assert.equal(good.status, 200);
    assert.equal(good.json.ok, true);

    const state = await Store.readState(dir);
    assert.equal(state.settings.pollMinutes, 15);
    assert.equal(state.settings.checkinEnabled, false);
  }

  // ── cross-site origin is refused ─────────────────────────────────────
  {
    const r = await call('POST', '/api/dsh-muchong/cookie', { cookie: COOKIE }, { origin: 'http://evil.com' });
    assert.equal(r.status, 403);
    assert.equal(r.json.ok, false);
  }

  // ── cross-site fetch metadata is refused too ─────────────────────────
  {
    const r = await call('POST', '/api/dsh-muchong/settings', { pollMinutes: 5 }, { 'sec-fetch-site': 'cross-site' });
    assert.equal(r.status, 403);
  }


  // ── delete the cookie: gone from the store ───────────────────────────
  {
    const r = await call('DELETE', '/api/dsh-muchong/cookie');
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    assert.equal(await Store.loadCookie(dir), null);
  }
  // ── the panel's "claim now" button goes through the bridge, but with no
  //    cookie it must refuse locally instead of reaching the site ────────
  {
    const r = await call('POST', '/api/dsh-muchong/checkin', {});
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, false);
    assert.ok(/Cookie/i.test(r.json.message), 'it tells the user to import a cookie first');
  }

  // ── baidu credentials: encrypted store, fingerprint only ────────────────
  {
    const r = await call('POST', '/api/dsh-muchong/baidu', { BDUSS: 'TESTBDUSSVALUE', STOKEN: 'TESTSTOKENVALUE', BAIDUID: 'TESTBAIDUID:FG=1' });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    assert.equal(typeof r.json.fingerprint, 'string');
    assert.ok(!r.text.includes('TESTBDUSSVALUE'), 'BDUSS must never be echoed');
    assert.ok(!r.text.includes('TESTSTOKENVALUE'), 'STOKEN must never be echoed');
    assert.deepEqual(await Store.loadBaiduCredentials(dir), { BDUSS: 'TESTBDUSSVALUE', STOKEN: 'TESTSTOKENVALUE', BAIDUID: 'TESTBAIDUID:FG=1' });
    const st = await call('GET', '/api/dsh-muchong/status');
    assert.equal(st.json.baiduConfigured, true);
    assert.equal(st.json.baiduFingerprint, r.json.fingerprint);
  }
  // ── empty credentials are refused ───────────────────────────────────────
  {
    const r = await call('POST', '/api/dsh-muchong/baidu', { BDUSS: '', STOKEN: 'x' });
    assert.equal(r.status, 400);
  }
  // ── clear baidu credentials ─────────────────────────────────────────────
  {
    const r = await call('DELETE', '/api/dsh-muchong/baidu');
    assert.equal(r.status, 200);
    assert.equal(await Store.loadBaiduCredentials(dir), null);
    const st = await call('GET', '/api/dsh-muchong/status');
    assert.equal(st.json.baiduConfigured, false);
  }

  // ── no-store on every answer ─────────────────────────────────────────
  {
    const r = await call('GET', '/api/dsh-muchong/ping');
    assert.equal(r.headers.get('cache-control'), 'no-store');
  }
} finally {
  server.close();
}

console.log('ok test-panel');
