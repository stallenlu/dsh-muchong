// Task 11: the poll loop that turns "an answer appeared" into "file downloaded,
// thread closed" — and does nothing at all without a passing diagnosis.
// Run: node test-watch.mjs   (offline; local fake site)
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const W = await import('./lib/watch.mjs');
const Store = await import('./lib/store.mjs');

const COOKIE = 'uchome_auth=TESTONLYDEADBEEF; uchome_sid=TESTONLYSID';
const TID = '15060481';
const PDF = Buffer.from('%PDF-1.4 watched', 'latin1');
const UM = '<div id="um"><a href="home.php?mod=space-uid-42">zhangsan</a><a href="logging.php?action=logout">退出登录</a></div>';

let hasAttachment = true;
let attachmentStatus = 200;
let closePosts = 0;
let attachmentGets = 0;
let threadGets = 0;
let creditReads = 0;
let creditClaims = 0;
let creditClaimed = false;

// The desktop red-packet page: a server-rendered form with its options already
// pre-selected (the 冒险型 one would cost the user coins).
const UNCHECKED_PAGE = '<html><body>' + UM + '<form action="memcp.php?action=getcredit" method="post">'
  + '<input type="hidden" name="formhash" value="fh-checkin">'
  + '<label><input type="radio" name="getmode" value="1" checked="checked">每日稳赚型红包</label>'
  + '<label><input type="radio" name="getmode" value="2">每日冒险型红包</label>'
  + '<button type="submit" name="creditsubmit" value="1">领取红包</button></form>'
  + '<span>金币 128</span></body></html>';
const CHECKED_PAGE = '<html><body>' + UM + '<span>已连续 3 天领取</span><span>金币 158</span></body></html>';

function threadPage() {
  const att = hasAttachment
    ? '<div class="post" id="post_2"><div class="authi"><a href="space-uid-7">lisi</a></div>'
      + '<div class="t_f">应助见附件</div>'
      + '<a href="forum.php?mod=attachment&aid=watched1">paper.pdf</a> (1.2 MB)</div>'
    : '';
  return '<html><body>' + UM + '<div id="threadtitle">求文献：某综述</div>'
    + '<div class="post" id="post_1"><div class="authi"><a href="space-uid-42">zhangsan</a></div>'
    + '<div class="t_f">本人求助内容</div></div>' + att
    + '<form action="forum.php?mod=topicadmin&action=close&tid=' + TID + '" method="post">'
      + '<input type="hidden" name="formhash" value="fh-close">'
      + '<input type="hidden" name="close" value="1"></form>'
    + '</body></html>';
}

const server = createServer(function (req, res) {
  const url = new URL(req.url, 'http://x');
  let body = '';
  req.on('data', function (c) { body += c; });
  req.on('end', function () {
    if (url.searchParams.get('mod') === 'attachment') {
      attachmentGets += 1;
      res.writeHead(attachmentStatus, { 'content-type': attachmentStatus === 200 ? 'application/pdf' : 'text/html' });
      res.end(attachmentStatus === 200 ? PDF : 'not found');
      return;
    }
    if (url.pathname === '/bbs/memcp.php') {
      // The panel is a GET of the page; the claim is the POST of its form.
      const claiming = req.method === 'POST' && /creditsubmit=1/.test(body);
      if (claiming) {
        creditClaims += 1;
        creditClaimed = true;
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(CHECKED_PAGE);
        return;
      }
      creditReads += 1;
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(creditClaimed ? CHECKED_PAGE : UNCHECKED_PAGE);
      return;
    }
    if (url.pathname === '/f-158-1') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<html><body>' + UM + '<h1>文献求助</h1>'
        + '<a href="t-' + TID + '-1-1.html">求文献：某综述</a>'
        + '<a href="t-15060499-1-1.html">别人的求助</a></body></html>');
      return;
    }
    if (req.method === 'POST') {
      closePosts += 1;
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(threadPage());
      return;
    }
    threadGets += 1;
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(threadPage());
  });
});
await new Promise(function (r) { server.listen(0, '127.0.0.1', r); });
const base = 'http://127.0.0.1:' + server.address().port;

async function freshDir(tag, diagnosed, pendingRow) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-muchong-watch-' + tag + '-'));
  await Store.saveCookie(dir, COOKIE);
  const state = { published: [pendingRow || { hash: 'h1', title: '求文献：某综述', tid: TID, at: Date.now() }] };
  if (diagnosed !== false) {
    state.diagnosedAt = Date.now();
    state.contract = { self: { username: 'zhangsan' } };
  }
  await Store.writeState(dir, state);
  return dir;
}

try {
  // ── first tick: one download, one close ───────────────────────────────
  {
    const dir = await freshDir('first');
    const outDir = join(dir, 'out');
    const watch = W.startWatch({}, { dir, base, intervalMs: 60000, outDir, immediate: false });

    const first = await watch.tick();
    assert.equal(first.checked, 1);
    assert.equal(first.downloaded, 1);
    assert.equal(first.closed, 1);
    assert.equal(closePosts, 1, 'exactly one close after a successful download');
    assert.deepEqual(await readFile(join(outDir, 'paper.pdf')), PDF);

    const state = await Store.readState(dir);
    assert.equal(state.lastTick.closed, 1);

    // ── second tick: nothing new, so no download and no second close ───
    const beforeAtt = attachmentGets;
    const second = await watch.tick();
    assert.equal(second.downloaded, 0);
    assert.equal(second.closed, 0);
    assert.equal(closePosts, 1, 'closing is not repeated on an idle tick');
    assert.equal(attachmentGets, beforeAtt, 'no re-download of a known attachment');

    watch.stop();
  }

  // ── checkinEnabled: the daily credit is claimed by the loop itself ────
  {
    const dir = await freshDir('credit');
    await Store.writeState(dir, { settings: { checkinEnabled: true, pollMinutes: 5 } });
    creditClaimed = false;
    const beforeReads = creditReads;
    const beforeClaims = creditClaims;
    const watch = W.startWatch({}, { dir, base, intervalMs: 60000, outDir: join(dir, 'out') });
    const tick = await watch.tick();
    assert.equal(creditReads - beforeReads, 1, 'the loop reads the points panel once');
    assert.equal(creditClaims - beforeClaims, 1, 'and claims the credit when it is unclaimed');
    assert.equal(tick.checkedIn, true, 'the tick reports the claim');
    watch.stop();

    // The switch is honoured: off means zero points traffic.
    const offDir = await freshDir('credit-off');
    await Store.writeState(offDir, { settings: { checkinEnabled: false, pollMinutes: 5 } });
    const offReads = creditReads;
    const offClaims = creditClaims;
    const offWatch = W.startWatch({}, { dir: offDir, base, intervalMs: 60000, outDir: join(offDir, 'out') });
    await offWatch.tick();
    assert.equal(creditReads, offReads, 'checkinEnabled:false sends no points request');
    assert.equal(creditClaims, offClaims, 'checkinEnabled:false claims nothing');
    offWatch.stop();
    creditClaimed = true;
  }

  // ── the loop, not just the tools, lands files in the session workspace ──
  {
    const dir = await freshDir('outdir');
    const calls = [];
    const watch = W.startWatch({}, {
      dir,
      base,
      intervalMs: 60000,
      outDirFor: async () => { calls.push('resolved'); return join(dir, 'session-cwd'); },
    });
    const tick = await watch.tick();
    assert.equal(tick.downloaded, 1);
    assert.equal(calls.length, 1, 'the loop asks where the session workspace is');
    assert.deepEqual(await readFile(join(dir, 'session-cwd', 'paper.pdf')), PDF, 'the file lands where the resolver said');
    watch.stop();
  }

  // ── immediate: an opt-in first tick happens without waiting ───────────
  {
    const dir = await freshDir('immediate');
    const watch = W.startWatch({}, { dir, base, intervalMs: 60000, outDir: join(dir, 'out'), immediate: true });
    await new Promise(function (r) { setTimeout(r, 150); });
    const seen = await Store.readState(dir);
    assert.ok(seen.lastTick && seen.lastTick.ticks >= 1, 'immediate:true ticks once right away');
    watch.stop();
  }

  // ── attachment 404: no close, the failure is reported ────────────────
  {
    const dir = await freshDir('404');
    hasAttachment = true;
    attachmentStatus = 404;
    const before = closePosts;
    const watch = W.startWatch({}, { dir, base, intervalMs: 60000, outDir: join(dir, 'out'), immediate: false });
    const tick = await watch.tick();
    assert.equal(tick.closed, 0, 'a failed download must not close the thread');
    assert.equal(closePosts, before);
    assert.ok(tick.error && tick.error.includes(TID), 'the tick reports which thread failed: ' + JSON.stringify(tick.error));
    watch.stop();
    attachmentStatus = 200;
  }

  // ── no diagnosis: not one write request ──────────────────────────────
  {
    const dir = await freshDir('nodiag', false);
    const beforeClose = closePosts;
    const beforeAtt = attachmentGets;
    const beforeThread = threadGets;
    const watch = W.startWatch({}, { dir, base, intervalMs: 60000, outDir: join(dir, 'out'), immediate: false });
    const tick = await watch.tick();
    assert.equal(tick.skipped, true);
    assert.equal(closePosts, beforeClose);
    assert.equal(attachmentGets, beforeAtt);
    assert.equal(threadGets, beforeThread, 'an undiagnosed account does not even read threads');
    watch.stop();
  }

  // ── a pending post is resolved from the board, then tracked ──────────
  {
    const dir = await freshDir('pending', true, { hash: 'h2', title: '求文献：某综述', pending: true, at: Date.now() });
    const watch = W.startWatch({}, { dir, base, intervalMs: 60000, outDir: join(dir, 'out') });
    const tick = await watch.tick();
    assert.equal(tick.backfilled, 1, 'the listing resolves the missing thread id');
    assert.equal(tick.checked, 1, 'and the thread is tracked in the same tick');
    assert.equal(tick.downloaded, 1);
    assert.equal(tick.closed, 1);
    const state = await Store.readState(dir);
    assert.equal(state.published[0].tid, TID);
    assert.equal(state.published[0].pending, false);
    watch.stop();
  }

  // ── timer: ticks on its own, and stop() really stops it ──────────────
  {
    const dir = await freshDir('timer');
    const watch = W.startWatch({}, { dir, base, intervalMs: 40, outDir: join(dir, 'out'), immediate: false });
    await new Promise(function (r) { setTimeout(r, 200); });
    const seen = await Store.readState(dir);
    assert.ok(seen.lastTick && seen.lastTick.at, 'the timer ran at least one tick');
    assert.ok(seen.lastTick.ticks >= 1, 'the timer has ticked at least once');

    // stop() may land while one tick is in flight: let that one settle, then
    // watch for a while — the counter must not move again.
    watch.stop();
    await new Promise(function (r) { setTimeout(r, 100); });
    const settled = await Store.readState(dir);
    const count = settled.lastTick.ticks;
    await new Promise(function (r) { setTimeout(r, 200); });
    const after = await Store.readState(dir);
    assert.equal(after.lastTick.ticks, count, 'stop() prevents further ticks');
  }
} finally {
  server.close();
}

console.log('ok test-watch');
