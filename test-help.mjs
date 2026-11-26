// M2: one help thread, three guards, in a fixed order.
// Run: node test-help.mjs   (offline; local fake site)
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const H = await import('./lib/help.mjs');
const S = await import('./lib/session.mjs');
const Store = await import('./lib/store.mjs');

const COOKIE = 'uchome_auth=TESTONLYDEADBEEF; uchome_sid=TESTONLYSID';
const UM = '<div id="um"><a href="home.php?mod=space-uid-42">zhangsan</a><a href="logging.php?action=logout">退出登录</a></div>';

function formPage(action, withFormhash) {
  return '<html><body>' + UM + '<form action="' + action + '" method="post">'
    + (withFormhash ? '<input type="hidden" name="formhash" value="fh-post">' : '')
    + '<input type="hidden" name="posttime" value="1700000000">'
    + '<textarea name="message"></textarea></form></body></html>';
}
const RESULT_PAGE = '<html><body>' + UM + '<div>发表成功，正在转到主题页</div>'
  + '<a href="t-15060481-1-1.html">查看帖子</a></body></html>';

let gets = 0;
let posts = 0;
const postedBodies = [];
let mode = 'ok'; // ok | brokenForm | wrongBoard
let resultPage = null; // an override for the post-submit page
let listPage = null; // an override for the board listing
const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    const send = (page, type) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(page); void type; };
    if (req.method === 'POST') {
      posts += 1;
      postedBodies.push(body);
      return send(resultPage || RESULT_PAGE);
    }
    gets += 1;
    if (url.pathname === '/forum.php' && url.searchParams.get('action') === 'newthread') {
      if (mode === 'brokenForm') return send(formPage('forum.php?mod=post&action=newthread&fid=158&topicsubmit=yes', false));
      if (mode === 'wrongBoard') return send(formPage('forum.php?mod=post&action=newthread&fid=159&topicsubmit=yes', true));
      return send(formPage('forum.php?mod=post&action=newthread&fid=158&topicsubmit=yes', true));
    }
    if (url.pathname === '/f-158-1') return send(listPage || ('<html><body>' + UM + '<h1>文献求助</h1></body></html>'));
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('nope');
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = 'http://127.0.0.1:' + server.address().port;

const TITLE = '求一篇关于钙钛矿太阳能电池稳定性的综述';
const BODY = '题名：Stability of perovskite solar cells: a review。作者 Smith 等，2024 年，Advanced Materials。感谢应助。';

async function freshDir(prefix) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-muchong-' + prefix + '-'));
  await Store.saveCookie(dir, COOKIE);
  return dir;
}

try {
  // ── draftHelp: template plus the two boundary warnings ────────────────
  {
    const d = H.draftHelp({ title: TITLE, body: BODY });
    assert.equal(typeof d.title, 'string');
    assert.ok(d.title.includes(TITLE), 'the user title is kept');
    assert.equal(d.boardPath, '/f-158-1');
    assert.ok(Array.isArray(d.warnings));

    const empty = H.draftHelp({ title: '', body: '短' });
    assert.ok(empty.warnings.some((w) => w.includes('标题')), 'an empty title warns');
    assert.ok(empty.warnings.some((w) => w.includes('正文')), 'a short body warns');

    const long = H.draftHelp({ title: '长'.repeat(90), body: BODY });
    assert.ok(long.warnings.some((w) => w.includes('80')), 'an over-long title warns');
  }

  // ── not diagnosed: refused locally, ZERO requests (Review Focus 2) ────
  {
    const dir = await freshDir('help-nodiag');
    const before = { gets, posts };
    const result = await H.publishHelp(dir, { title: TITLE, body: BODY }, { base });
    assert.equal(result.ok, false);
    assert.equal(result.status, 'not_diagnosed');
    assert.match(result.message, /诊断/);
    assert.equal(gets, before.gets, 'no GET before the diagnosis gate');
    assert.equal(posts, before.posts, 'no POST before the diagnosis gate');
  }

  // ── happy path: one GET of the form, exactly one POST ─────────────────
  {
    const dir = await freshDir('help-publish');
    await Store.writeState(dir, { diagnosedAt: Date.now(), contract: { self: { username: 'zhangsan' } } });
    const before = { gets, posts };
    const result = await H.publishHelp(dir, { title: TITLE, body: BODY }, { base });

    assert.equal(result.ok, true);
    assert.equal(result.status, 'published');
    assert.equal(gets - before.gets, 1, 'one form read');
    assert.equal(posts - before.posts, 1, 'exactly one submission — never a loop');
    assert.equal(result.tid, '15060481');
    assert.match(result.url, /t-15060481/);

    const body = postedBodies[postedBodies.length - 1];
    assert.ok(body.includes('formhash=fh-post'), 'the page formhash is posted back');
    const fields = new URLSearchParams(body);
    assert.equal(fields.get('formhash'), 'fh-post');
    assert.ok(fields.get('subject').includes(TITLE), 'the title rides along');
    assert.ok((fields.get('message') || '').length >= BODY.length, 'the body rides along');

    const state = await Store.readState(dir);
    assert.equal(state.published.length, 1);
    assert.equal(state.published[0].tid, '15060481');
    // Dedupe keys on what really went out (template prefixes included), not on the raw input.
    const sent = H.draftHelp({ title: TITLE, body: BODY });
    assert.equal(state.published[0].hash, Store.contentHash(sent.title, sent.body));
    assert.ok(!JSON.stringify(result).includes('TESTONLYDEADBEEF'), 'the cookie never appears');
  }

  // ── a pending row is resolved later, not orphaned for ever ────────────
  // A post whose result page carried no thread address is recorded as
  // pending; the board listing is what can still identify it afterwards.
  {
    const dir = await freshDir('help-pending');
    await Store.writeState(dir, { diagnosedAt: Date.now(), contract: { self: { username: 'zhangsan' } } });
    resultPage = '<html><body>' + UM + '<div>发表成功，但页面没有主题链接</div></body></html>';
    let pending;
    try {
      pending = await H.publishHelp(dir, { title: TITLE, body: BODY }, { base });
    } finally {
      resultPage = null;
    }
    assert.equal(pending.status, 'published_pending');
    const row = (await Store.readState(dir)).published[0];
    assert.equal(row.pending, true);
    assert.equal(row.tid, undefined, 'no tid was invented');

    listPage = '<html><body>' + UM + '<h1>文献求助</h1>'
      + '<a href="t-15060481-1-1.html">' + H.draftHelp({ title: TITLE, body: BODY }).title + '</a>'
      + '<a href="t-15060499-1-1.html">别人的求助</a></body></html>';
    const filled = await H.backfillPending(dir, { base });
    assert.equal(filled.resolved.length, 1, 'the pending row is matched on the board');
    assert.equal(filled.resolved[0].tid, '15060481');
    const after = await Store.readState(dir);
    assert.equal(after.published[0].tid, '15060481');
    assert.equal(after.published[0].pending, false);
    assert.equal(after.published[0].hash, row.hash, 'the duplicate guard key survives');
    listPage = null;
  }

  // ── same content again: duplicate, ZERO new requests ──────────────────
  {
    const dir = await freshDir('help-dup');
    await Store.writeState(dir, { diagnosedAt: Date.now(), contract: { self: { username: 'zhangsan' } } });
    const first = await H.publishHelp(dir, { title: TITLE, body: BODY }, { base });
    assert.equal(first.status, 'published');
    const before = { gets, posts };
    const again = await H.publishHelp(dir, { title: TITLE, body: BODY }, { base });
    assert.equal(again.ok, false);
    assert.equal(again.status, 'duplicate');
    assert.equal(gets, before.gets, 'a duplicate is rejected before any request');
    assert.equal(posts, before.posts, 'a duplicate never posts twice');
    assert.match(again.message, /已经发布/);
  }

  // ── posted, but the result page has no thread link ─────────────────────
  // The thread exists on the site at this point. Forgetting it would defeat
  // the dedupe (a retry posts a twin → batch-posting territory) and the
  // watcher would never find its attachments. So the ledger keeps a pending
  // row that still blocks the same content, and the tool says so plainly.
  {
    const dir = await freshDir('help-notid');
    await Store.writeState(dir, { diagnosedAt: Date.now(), contract: { self: { username: 'zhangsan' } } });
    resultPage = '<html><body>' + UM + '<div>发表成功</div><p>主题正在审核中</p></body></html>';
    try {
      const before = { gets, posts };
      const result = await H.publishHelp(dir, { title: '求一篇待审核的文献', body: BODY }, { base });
      assert.equal(posts - before.posts, 1, 'the post really happened');
      assert.equal(result.ok, true, 'the submission itself succeeded');
      assert.equal(result.status, 'published_pending');
      assert.equal(result.tid, null);
      assert.match(result.message, /待确认|审核/, 'the message tells the user to confirm by hand');

      const state = await Store.readState(dir);
      assert.equal(state.published.length, 1, 'the submission is still recorded');
      assert.equal(state.published[0].pending, true);
      assert.equal(state.published[0].tid, undefined);

      // The dedupe still holds: the same content is never posted twice.
      const after = { gets, posts };
      const again = await H.publishHelp(dir, { title: '求一篇待审核的文献', body: BODY }, { base });
      assert.equal(again.status, 'duplicate');
      assert.equal(posts, after.posts, 'a pending row still blocks a retry');
    } finally {
      resultPage = null;
    }
  }

  // ── drifted form (no formhash): site_changed, zero POST ───────────────
  {
    const dir = await freshDir('help-broken');
    await Store.writeState(dir, { diagnosedAt: Date.now(), contract: { self: { username: 'zhangsan' } } });
    mode = 'brokenForm';
    try {
      const before = { gets, posts };
      const result = await H.publishHelp(dir, { title: TITLE, body: BODY }, { base });
      assert.equal(result.ok, false);
      assert.equal(result.status, 'site_changed');
      assert.match(result.message, /formhash/);
      assert.equal(posts, before.posts, 'a drifted form is never posted to');
      assert.equal((await Store.readState(dir)).published.length, 0, 'nothing is recorded');
    } finally {
      mode = 'ok';
    }
  }

  // ── guardrail ①: a form pointing at another board is refused ──────────
  {
    const dir = await freshDir('help-wrongboard');
    await Store.writeState(dir, { diagnosedAt: Date.now(), contract: { self: { username: 'zhangsan' } } });
    mode = 'wrongBoard';
    try {
      const before = { gets, posts };
      const result = await H.publishHelp(dir, { title: TITLE, body: BODY }, { base });
      assert.equal(result.ok, false);
      assert.equal(result.status, 'wrong_board');
      assert.match(result.message, /文献求助版/);
      assert.equal(posts, before.posts, 'never posts outside the literature board');
    } finally {
      mode = 'ok';
    }
  }

  // ── publish refuses an empty title/body before doing anything ─────────
  {
    const dir = await freshDir('help-empty');
    await Store.writeState(dir, { diagnosedAt: Date.now(), contract: { self: { username: 'zhangsan' } } });
    const before = { gets, posts };
    const result = await H.publishHelp(dir, { title: '  ', body: '  ' }, { base });
    assert.equal(result.ok, false);
    assert.equal(gets, before.gets);
    assert.equal(posts, before.posts);
  }
} finally {
  await new Promise((r) => server.close(r));
}

console.log('ok test-help');
