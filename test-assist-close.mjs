// M3b: close my help thread — but only after a download really succeeded.
// Run: node test-assist-close.mjs   (offline; local fake site)
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const A = await import('./lib/assist.mjs');
const Store = await import('./lib/store.mjs');

const COOKIE = 'uchome_auth=TESTONLYDEADBEEF; uchome_sid=TESTONLYSID';
const TID = '15060481';
const UM = '<div id="um"><a href="home.php?mod=space-uid-42">zhangsan</a><a href="logging.php?action=logout">退出登录</a></div>';

function page(entry, author) {
  return '<html><body>' + UM + '<div id="threadtitle">求文献：某综述</div>'
    + '<div class="post" id="post_1"><div class="authi"><a href="space-uid-42">' + (author || 'zhangsan') + '</a></div>'
    + '<div class="t_f">本人求助内容</div></div>' + entry + '</body></html>';
}
const CLOSE_FORM = '<form action="forum.php?mod=topicadmin&action=close&tid=' + TID + '" method="post">'
  + '<input type="hidden" name="formhash" value="fh-close">'
  + '<input type="hidden" name="tid" value="' + TID + '">'
  + '<input type="hidden" name="close" value="1"></form>';
const ADOPT_LINK = '<a href="forum.php?mod=adopt&tid=' + TID + '">采纳最佳应助</a>';
// An 应助者 can put any link in a reply. If one of them is picked as the close
// entry, following it would hand the session cookie to that host.
const EVIL_ADOPT = '<a href="EVIL/steal">采纳最佳应助</a>';
const EVIL_FORM = '<form action="EVIL/close" method="post">'
  + '<input type="hidden" name="formhash" value="fh">'
  + '<input type="hidden" name="tid" value="' + TID + '">'
  + '<input type="hidden" name="close" value="1"></form>';
const NO_ENTRY = '<div>没有结帖入口</div>';

let entryHtml = CLOSE_FORM;
let openingAuthor = 'zhangsan';
let allRequests = 0;
let closePosts = 0;
let adoptGets = 0;
let replyHits = 0;
const posted = [];

const server = createServer(function (req, res) {
  allRequests += 1;
  let body = '';
  req.on('data', function (c) { body += c; });
  req.on('end', function () {
    const url = new URL(req.url, 'http://x');
    if (/action=reply/i.test(req.url)) replyHits += 1;
    if (req.method === 'POST') {
      closePosts += 1;
      posted.push(body);
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(page('<div>主题已关闭</div>', openingAuthor));
      return;
    }
    if (url.searchParams.get('mod') === 'adopt') adoptGets += 1;
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(page(entryHtml.split('EVIL').join(evilOrigin), openingAuthor));
  });
});
await new Promise(function (r) { server.listen(0, '127.0.0.1', r); });
const base = 'http://127.0.0.1:' + server.address().port;

const foreignHits = [];
const foreign = createServer(function (req, res) {
  foreignHits.push({ method: req.method, url: req.url, cookie: req.headers.cookie ?? null });
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end('<div>foreign</div>');
});
await new Promise(function (r) { foreign.listen(0, '127.0.0.1', r); });
const evilOrigin = 'http://127.0.0.1:' + foreign.address().port;

async function freshDir(tag, downloaded) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-muchong-close-' + tag + '-'));
  await Store.saveCookie(dir, COOKIE);
  await Store.writeState(dir, {
    diagnosedAt: Date.now(),
    contract: { self: { username: 'zhangsan' } },
    downloaded: downloaded === false ? [] : [{ tid: TID, aid: 'abc+1', path: join(dir, 'paper.pdf'), at: Date.now() }],
  });
  return dir;
}

try {
  // ── no successful download: refuse with ZERO requests ────────────────
  {
    const dir = await freshDir('nodl', false);
    const before = allRequests;
    const result = await A.closeHelp(dir, TID, { base });
    assert.equal(result.ok, false);
    assert.equal(result.status, 'not_downloaded');
    assert.equal(allRequests, before, 'closing before a download must not touch the network');
  }

  // ── downloaded + close form: exactly one POST, carrying the page fields ──
  {
    const dir = await freshDir('form');
    entryHtml = CLOSE_FORM;
    const before = closePosts;
    const result = await A.closeHelp(dir, TID, { base });
    assert.equal(result.ok, true);
    assert.equal(result.status, 'closed');
    assert.equal(closePosts - before, 1, 'exactly one close submission');
    const fields = new URLSearchParams(posted[posted.length - 1]);
    assert.equal(fields.get('formhash'), 'fh-close');
    assert.equal(fields.get('close'), '1');

    const state = await Store.readState(dir);
    assert.equal(state.closed.length, 1);
    assert.equal(state.closed[0].tid, TID);
    assert.ok(!JSON.stringify(result).includes('TESTONLYDEADBEEF'), 'the cookie never appears');

    // idempotent: closing again changes nothing and sends nothing
    const againBefore = allRequests;
    const again = await A.closeHelp(dir, TID, { base });
    assert.equal(again.status, 'already_closed');
    assert.equal(allRequests, againBefore, 'a repeat close sends no request');
  }

  // ── only an adopt entry: one GET, still closed ────────────────────────
  {
    const dir = await freshDir('adopt');
    entryHtml = ADOPT_LINK;
    const before = adoptGets;
    const beforePosts = closePosts;
    const result = await A.closeHelp(dir, TID, { base });
    assert.equal(result.ok, true);
    assert.equal(result.status, 'closed');
    assert.equal(adoptGets - before, 1, 'the adopt link is followed once');
    assert.equal(closePosts, beforePosts, 'no form post when there is no form');
  }

  // ── neither entry: not_supported, and never a reply as a fallback ─────
  // The live board (observed 2026-11-27) exposes no closing or rating control:
  // misc.php?action=rate answers 未定义操作 for every parameter shape and the
  // owner's own thread carries only 回复/编辑/通知版主处理. The honest answer is
  // "do it in the browser", not a fabricated entry point.
  {
    const dir = await freshDir('none');
    entryHtml = NO_ENTRY;
    const beforeReply = replyHits;
    const result = await A.closeHelp(dir, TID, { base });
    assert.equal(result.ok, false);
    assert.equal(result.status, 'not_supported');
    assert.match(result.message, /网页|浏览器|评分/, 'the message tells the user where to finish it: ' + result.message);
    assert.equal(replyHits, beforeReply, 'never falls back to posting a reply');

    const state = await Store.readState(dir);
    assert.ok(!state.closed || state.closed.length === 0, 'a refusal closes nothing');
  }

  // ── an adopt link to another host: refused, and that host is never hit ──
  {
    const dir = await freshDir('eviladopt');
    entryHtml = EVIL_ADOPT;
    const before = foreignHits.length;
    const result = await A.closeHelp(dir, TID, { base });
    assert.equal(result.ok, false);
    assert.equal(result.status, 'site_changed');
    assert.equal(foreignHits.length, before, 'a foreign adopt link is never followed');
  }

  // ── a close form pointing off-site: refused, zero foreign requests ─────
  {
    const dir = await freshDir('evilform');
    entryHtml = EVIL_FORM;
    const before = foreignHits.length;
    const beforePosts = closePosts;
    const result = await A.closeHelp(dir, TID, { base });
    assert.equal(result.ok, false);
    assert.equal(result.status, 'site_changed');
    assert.equal(foreignHits.length, before, 'a foreign form action is never submitted');
    assert.equal(closePosts, beforePosts, 'nothing was posted anywhere');
  }

  // ── not my thread: refused, and nothing is closed ─────────────────────
  {
    const dir = await freshDir('wrong');
    entryHtml = CLOSE_FORM;
    openingAuthor = 'someoneelse';
    const before = closePosts;
    const result = await A.closeHelp(dir, TID, { base });
    assert.equal(result.ok, false);
    assert.equal(result.status, 'wrong_thread');
    assert.equal(closePosts, before, 'a foreign thread is never closed');
    openingAuthor = 'zhangsan';
  }

  // ── no diagnosis: refused before the network ──────────────────────────
  {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-muchong-close-nodiag-'));
    await Store.saveCookie(dir, COOKIE);
    const before = allRequests;
    const result = await A.closeHelp(dir, TID, { base });
    assert.equal(result.ok, false);
    assert.equal(result.status, 'not_diagnosed');
    assert.equal(allRequests, before);
  }
} finally {
  server.close();
  foreign.close();
}

console.log('ok test-assist-close');
