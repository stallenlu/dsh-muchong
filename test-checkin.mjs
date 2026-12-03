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
// The desktop red-packet page the way it actually renders (2026-11-27): a
// server-rendered form, its options pre-selected, a 冒险型 option that costs
// coins sitting right next to the safe one.
const CREDIT_FORM = '<form action="memcp.php?action=getcredit" method="post">'
  + '<input type="hidden" name="formhash" value="fh-abc">'
  + '<input type="hidden" name="handlekey" value="credit">'
  + '<label><input type="radio" name="getmode" value="4">客户端限时专享5个金币</label>'
  + '<label><input type="radio" name="getmode" value="1" checked="checked">每日稳赚型红包</label>'
  + '<label><input type="radio" name="getmode" value="2">每日冒险型红包（会扣 4 个金币）</label>'
  + '<button type="submit" name="creditsubmit" value="1">领取红包</button>'
  + '</form>';
// The same form with nothing pre-selected: acting would mean choosing a packet
// for the user, and one of the choices costs 4 coins. So: refuse.
const NO_PRESELECT = '<html><body>' + UM
  + CREDIT_FORM.split(' checked="checked"').join('')
  + '<span>金币 128</span></body></html>';
const HIDDEN_MODE = '<form action="memcp.php?action=getcredit" method="post">'
  + '<input type="hidden" name="formhash" value="fh-abc">'
  + '<input type="hidden" name="getmode" value="1">'
  + '<input type="submit" name="creditsubmit" value="1"></form>';
const HIDDEN_PAGE = '<html><body>' + UM + HIDDEN_MODE + '<span>金币 128</span></body></html>';
const UNCLAIMED = '<html><body>' + UM + CREDIT_FORM + '<span>金币 128</span></body></html>';
const CLAIMED = '<html><body>' + UM + '<span>已连续 3 天领取，金币 158</span></body></html>';

let posts = 0;
let claimedToday = false; // flips the fixture between "can claim" and "already claimed"
let noPreselect = false; // serves the same form with no radio pre-selected
let hiddenMode = false; // 2026-12 site: getmode is a hidden input
let claimIgnored = false; // the POST returns the claimable page again
const seen = [];
const server = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    posts += 1;
    seen.push({ method: req.method, url: req.url, body, cookie: req.headers.cookie });
    const claimed = claimedToday || (req.method === 'POST' && body.includes('creditsubmit=1') && !claimIgnored);
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(claimed ? CLAIMED : noPreselect ? NO_PRESELECT : hiddenMode ? HIDDEN_PAGE : UNCLAIMED);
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
    assert.equal(read.method, 'GET', 'the panel is a page you read, not a POST');
    assert.match(read.url, /memcp\.php\?action=getcredit/);
    assert.equal(read.body, '', 'a read sends no body');
    assert.equal(claim.method, 'POST');
    assert.match(claim.url, /memcp\.php/);
    assert.equal(
      claim.body,
      'formhash=fh-abc&handlekey=credit&getmode=1&creditsubmit=1',
      'the claim replays the page hidden fields, its pre-selected mode and its button',
    );
    assert.ok(!claim.body.includes('getmode=2'), 'the coin-costing option is never chosen');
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
    assert.equal(seen[before].method, 'GET');
    assert.match(seen[before].url, /action=getcredit/);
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
    assert.equal(seen[before].method, 'GET', 'status never submits the claim');
    assert.match(seen[before].url, /action=getcredit/);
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

  // ── hidden getmode (site changed 2026-12): replay the page's own choice ──
  {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-muchong-checkin-hidden-'));
    await Store.saveCookie(dir, COOKIE);
    hiddenMode = true;
    const before = posts;
    try {
      const result = await C.checkin(dir, { base });
      assert.equal(result.ok, true, 'a hidden getmode must be claimable');
      assert.equal(result.status, 'checked_in');
      const [read, claim] = seen.slice(before);
      assert.equal(read.method, 'GET');
      assert.equal(claim.method, 'POST');
      assert.equal(claim.body, 'formhash=fh-abc&getmode=1&creditsubmit=1', 'the hidden mode replays verbatim');
      assert.ok(!claim.body.includes('getmode=2'), 'the coin-costing option is never chosen');
      assert.ok(!result.message.includes('预选'), 'no misleading preselection warning');
    } finally {
      hiddenMode = false;
    }
  }

  // ── no pre-selected packet: refuse, and submit NOTHING ─────────────────
  // Choosing a packet on the user's behalf can spend 4 of their coins, so an
  // un-pre-selected form is a hard stop, not a default.
  {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-muchong-checkin-nopick-'));
    await Store.saveCookie(dir, COOKIE);
    noPreselect = true;
    const before = posts;
    try {
      const result = await C.checkin(dir, { base });
      assert.equal(result.ok, false);
      assert.equal(result.status, 'failed');
      assert.match(result.message, /预选/);
      assert.equal(posts - before, 1, 'only the read happens');
      assert.equal(seen[before].method, 'GET');
    } finally {
      noPreselect = false;
    }
  }

  // ── a POST the site ignored must never be reported as a claim ───────────
  {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-muchong-checkin-ignored-'));
    await Store.saveCookie(dir, COOKIE);
    claimIgnored = true;
    try {
      const result = await C.checkin(dir, { base });
      assert.equal(result.ok, false, 'a still-claimable page is not a successful claim');
      assert.equal(result.status, 'failed');
      assert.match(result.message, /仍然显示可领取/);
      assert.equal(result.gainedText, null);
    } finally {
      claimIgnored = false;
    }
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