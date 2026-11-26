// M1: the daily credit claim. Idempotent by construction: an already-claimed
// panel returns after ONE request, so a repeated call can never double-claim.
// Run: node test-checkin.mjs   (offline; local fake site)
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const C = await import('./lib/checkin.mjs');
const S = await import('./lib/session.mjs');
const Store = await import('./lib/store.mjs');

const COOKIE = 'uchome_auth=TESTONLYDEADBEEF; uchome_sid=TESTONLYSID';

const UM = '<div id="um"><a href="home.php?mod=space-uid-42">zhangsan</a><a href="logging.php?action=logout">退出登录</a></div>';
const UNCLAIMED = '<html><body>' + UM + '<input type="hidden" id="formhash" value="fh-abc">'
  + '<a id="credit">点击拆红包</a><span>金币 128</span></body></html>';
const CLAIMED = '<html><body>' + UM + '<span>已连续 3 天领取，金币 158</span></body></html>';

let posts = 0;
let claimedToday = false; // flips the fixture between "can claim" and "already claimed"
const seen = [];
const server = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    posts += 1;
    seen.push({ method: req.method, url: req.url, body, cookie: req.headers.cookie });
    const claimed = claimedToday || body.includes('creditsubmit=1');
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(claimed ? CLAIMED : UNCLAIMED);
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = 'http://127.0.0.1:' + server.address().port;

try {
  // ── no cookie: refused locally, zero requests ──────────────────────────
  {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-muchong-checkin-none-'));
    const before = posts;
    const result = await C.checkin(dir, { base });
    assert.equal(result.ok, false);
    assert.equal(result.status, 'not_logged_in');
    assert.equal(posts, before, 'a missing cookie must not touch the network');

    const st = await C.status(dir, { base });
    assert.equal(st.ok, false);
    assert.equal(st.loggedIn, false);
    assert.equal(st.fingerprint, null, 'no cookie means no fingerprint to show');
  }

  // ── unclaimed: two POSTs, and the formhash comes from the page ─────────
  {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-muchong-checkin-claim-'));
    await Store.saveCookie(dir, COOKIE);
    const before = posts;
    const result = await C.checkin(dir, { base });

    assert.equal(result.ok, true);
    assert.equal(result.status, 'checked_in');
    assert.equal(posts - before, 2, 'one read + one claim');

    const [read, claim] = seen.slice(before);
    assert.equal(read.method, 'POST');
    assert.match(read.url, /memcp\.php/);
    assert.equal(read.body, 'action=getcredit&_tpl=app&target=1', 'the read uses the documented body');
    assert.equal(claim.body, 'getmode=1&creditsubmit=1&formhash=fh-abc', 'the claim reuses the page formhash');
    assert.ok(claim.cookie.includes('TESTONLYDEADBEEF'), 'the cookie is attached');

    assert.equal(result.streakDays, 3);
    assert.match(result.quotaText, /158/);
    assert.match(result.message, /领取/);
    assert.ok(!JSON.stringify(result).includes('TESTONLYDEADBEEF'), 'the cookie never appears in the result');
  }

  // ── already claimed: ONE request only (the idempotence guarantee) ──────
  {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-muchong-checkin-done-'));
    await Store.saveCookie(dir, COOKIE);
    claimedToday = true;
    const before = posts;
    const result = await C.checkin(dir, { base });
    assert.equal(result.ok, true);
    assert.equal(result.status, 'already_checked');
    assert.equal(posts - before, 1, 'a claimed panel must not be claimed again');
    assert.equal(seen[before].body, 'action=getcredit&_tpl=app&target=1');
    assert.equal(result.streakDays, 3);
    claimedToday = false;
  }

  // ── status is read-only: one POST, no claim, human wording ─────────────
  {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-muchong-checkin-status-'));
    await Store.saveCookie(dir, COOKIE);
    const before = posts;
    claimedToday = true;
    try {
    const st = await C.status(dir, { base });
    assert.equal(st.ok, true);
    assert.equal(st.loggedIn, true);
    assert.equal(st.checkedToday, true, 'the claimed fixture reads as claimed');
    assert.equal(st.fingerprint, Store.cookieFingerprint(COOKIE));
    assert.equal(st.fingerprint.length, 8);
    assert.equal(posts - before, 1, 'status sends exactly one read');
    assert.ok(seen[before].body.includes('getcredit'), 'status never submits the claim');
    assert.ok(!seen[before].body.includes('creditsubmit'), 'status must not claim');
    } finally {
      claimedToday = false;
    }
  }

  // ── status on an unclaimed account reads today as not yet claimed ───────
  {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-muchong-checkin-status2-'));
    await Store.saveCookie(dir, COOKIE);
    const st = await C.status(dir, { base });
    assert.equal(st.checkedToday, false);
    assert.match(st.message, /还没领取/);
  }

  // ── a stuck pending post is visible in the status, not silent ───────────
  // A post recorded without a tid is never tracked until it is confirmed, so
  // the count is the only thing that tells the user it exists.
  {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-muchong-checkin-pending-'));
    await Store.saveCookie(dir, COOKIE);
    await Store.writeState(dir, { published: [
      { hash: 'a', title: '已确认', tid: '1', pending: false },
      { hash: 'b', title: '待确认一', pending: true },
      { hash: 'c', title: '待确认二', pending: true },
    ] });
    const st = await C.status(dir, { base });
    assert.equal(st.pendingHelp, 2, 'both unconfirmed posts are counted');
  }

  // ── no cookie: the count is still a number, never undefined ─────────────
  {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-muchong-checkin-nocookie-'));
    const st = await C.status(dir, { base });
    assert.equal(st.pendingHelp, 0);
  }

  // ── a broken site degrades to failed, not a crash ──────────────────────
  {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-muchong-checkin-broken-'));
    await Store.saveCookie(dir, COOKIE);
    const result = await C.checkin(dir, { base: 'http://127.0.0.1:1' });
    assert.equal(result.ok, false);
    assert.equal(result.status, 'failed');
    assert.equal(typeof result.message, 'string');
  }
} finally {
  await new Promise((r) => server.close(r));
}

console.log('ok test-checkin');