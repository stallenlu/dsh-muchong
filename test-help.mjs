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

// The live form's shape (2026-11-27): a category select with nothing
// preselected, nine info fields, a reward box, and the radio/checkbox defaults
// the board itself pre-ticks. A post that omits them is the rule-breaking
// "文献信息不全" thread the board closes.
function formPage(action, withFormhash) {
  const info = [1, 2, 3, 4, 5, 6, 7, 9]
    .map((n) => '<input type="text" name="info[' + n + ']" value="">').join('');
  return '<html><body>' + UM + '<form action="' + action + '" method="post">'
    + (withFormhash ? '<input type="hidden" name="formhash" value="fh-post">' : '')
    + '<input type="hidden" name="posttime" value="1700000000">'
    + '<select name="newtypeid"><option value="0">---请选择分类---</option>'
    + '<option value="369">期刊论文</option><option value="370">会议论文</option></select>'
    + info
    + '<select name="info[8]"><option value="请选择">请选择</option>'
    + '<option value="其它外文期刊">其它外文期刊</option></select>'
    + '<input type="text" name="helpcredit" value="5">'
    + '<input type="radio" name="threadtype" value="2" checked>'
    + '<input type="radio" name="threadtype" value="1">'
    + '<input type="checkbox" name="isfollow" value="1" checked>'
    + '<input type="checkbox" name="sendflower" value="50">'
    + '<input type="checkbox" name="disabledbox" value="1" checked disabled>'
    + '<button type="button" name="tmp[]" value="上传图片">上传图片</button>'
    + '<textarea name="message"></textarea></form></body></html>';
}
const RESULT_PAGE = '<html><body>' + UM + '<div>发表成功，正在转到主题页</div>'
  + '<a href="t-15060481-1-1.html">查看帖子</a></body></html>';

// A Crossref work record, served from the same fake host so the lookup path is
// exercised offline too. The DOI it answers to is a fixture, not a real one.
const XREF_DOI = '10.1234/fixture.2024.001';
const XREF = {
  status: 'ok',
  message: {
    DOI: XREF_DOI,
    type: 'journal-article',
    title: ['Stability of perovskite solar cells: a review'],
    'container-title': ['Advanced Materials'],
    publisher: 'Wiley',
    author: [{ given: 'Smith', family: 'J' }, { given: 'Li', family: 'W' }],
    volume: '36',
    issue: '4',
    page: '2200123',
    issued: { 'date-parts': [[2024, 2, 1]] },
  },
};
let xrefGets = 0;

let gets = 0;
let posts = 0;
let threadGets = 0;
const postedBodies = [];
function decodeGbkBody(raw) {
  // GBK multi-byte percent sequences are decoded here; ASCII percent escapes
  // stay literal so URLSearchParams can decode them itself (so %2B stays '+').
  let out = '';
  let i = 0;
  while (i < raw.length) {
    if (raw[i] === '%' && /^[0-9A-F]{2}$/.test(raw.slice(i + 1, i + 3))) {
      const b = parseInt(raw.slice(i + 1, i + 3), 16);
      if (b >= 0x80) {
        const bytes = [];
        while (i < raw.length && raw[i] === '%' && /^[0-9A-F]{2}$/.test(raw.slice(i + 1, i + 3))) {
          const bb = parseInt(raw.slice(i + 1, i + 3), 16);
          if (bb < 0x80) break;
          bytes.push(bb); i += 3;
        }
        out += new TextDecoder('gbk').decode(Uint8Array.from(bytes));
      } else { out += raw.slice(i, i + 3); i += 3; }
    } else { out += raw[i]; i += 1; }
  }
  return out;
}

const postedPaths = [];
let mode = 'ok'; // ok | brokenForm | wrongBoard
let resultPage = null; // an override for the post-submit page
// Some boards answer a POST with an AJAX frame script instead of a result
// page. The live literature board does this (action carries
// ajaxframe_div=div_newthread), so a test override must serve one too.
let ajaxReply = null; // { ok:boolean, tid?:string }
let listPage = null; // an override for the board listing
let redirectAway = false; // the board listing lands on a notice page instead
let threadAuthor = 'zhangsan'; // who opened /t-<tid>-1
let postDelay = 0; // ms the submission hangs before answering
let failingTid = null; // a candidate thread whose page errors
let successNoNav = false; // a POST result with no login markers (the live success frame)
function threadPage(author) {
  return '<html><body>' + UM + '<div id="threadtitle">某帖</div>'
    + '<div class="post" id="post_1"><div class="authi"><a href="space-uid-1">' + author + '</a></div>'
    + '<div class="t_f">正文</div></div></body></html>';
}
const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const chunks = [];
  req.on('data', (c) => { chunks.push(c); });
  req.on('end', () => {
    const body = Buffer.concat(chunks).toString('latin1');
    const send = (page, type) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(page); void type; };
    if (req.method === 'POST') {
      posts += 1;
      postedBodies.push(body);
      postedPaths.push(url.pathname);
      let page = resultPage || RESULT_PAGE;
      if (successNoNav) page = '<html><body><div>发表成功</div><a href="t-18888888-1-1.html">查看帖子</a></body></html>';
      if (ajaxReply) {
        const msg = ajaxReply.ok ? '发表成功' : '您所设置的金币不能低于 5';
        const tid = ajaxReply.tid;
        page = '<script type="text/javascript" charset="gbk">'
          + 'parent.document.getElementById("div_newthread").innerHTML = '
          + "'<div class=\"popupmenu_inner\">" + msg + "</div>';"
          + "if(typeof parent.ajax_callback == 'function'){ parent.ajax_callback('" + msg + "','',"
          + (ajaxReply.ok && tid ? "'t-" + tid + "-1-1.html'" : "''") + ");}</script>"
          + (tid ? '<a href="t-' + tid + '-1-1.html">查看帖子</a>' : '');
      }
      if (postDelay) return setTimeout(() => send(page), postDelay);
      return send(page);
    }
    gets += 1;
    if ((url.pathname === '/bbs/post.php' || url.pathname === '/forum.php') && url.searchParams.get('action') === 'newthread') {
      if (mode === 'brokenForm') return send(formPage('forum.php?mod=post&action=newthread&fid=158&topicsubmit=yes', false));
      if (mode === 'wrongBoard') return send(formPage('forum.php?mod=post&action=newthread&fid=159&topicsubmit=yes', true));
      // The live board (2026-11-27) posts to /bbs/post.php with NO mod=post
      // parameter. A gate that demands mod=post would refuse the real form.
      if (mode === 'liveForm') return send(formPage('post.php?action=newthread&fid=158&logid=0&topicsubmit=yes&ajaxframe_div=div_newthread', true));
      return send(formPage('forum.php?mod=post&action=newthread&fid=158&topicsubmit=yes', true));
    }
    if (url.pathname === '/f-158-1') {
      if (redirectAway) { res.writeHead(302, { location: '/notice.php' }); res.end(''); return; }
      return send(listPage || ('<html><body>' + UM + '<h1>文献求助</h1></body></html>'));
    }
    if (/^\/t-\d+-1$/.test(url.pathname)) {
      threadGets += 1;
      const tid = url.pathname.split('-')[1];
      if (tid === failingTid) { res.writeHead(500, { 'content-type': 'text/plain' }); res.end('boom'); return; }
      return send(threadPage(threadAuthor));
    }
    if (url.pathname === '/notice.php') return send('<html><body>' + UM + '<h1>论坛公告</h1></body></html>');
    if (url.pathname.startsWith('/xr/works/')) {
      xrefGets += 1;
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify(XREF));
    }
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('nope');
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = 'http://127.0.0.1:' + server.address().port;

const TITLE = '求一篇关于钙钛矿太阳能电池稳定性的综述';
const BODY = '题名：Stability of perovskite solar cells: a review。作者 Smith 等，2024 年，Advanced Materials。感谢应助。';
// The citation the caller (or a DOI lookup) supplies for the structured fields.
// The thread subject doubles as 文题, so the fixture deliberately has no
// separate title key — resolveDraft derives 文题 from the subject.
const CITE = {
  authors: 'Smith J, Li W',
  journal: 'Advanced Materials',
  year: '2024',
  doi: '10.1002/adma.202401234',
};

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
    const result = await H.publishHelp(dir, { title: TITLE, body: BODY, ...CITE }, { base });

    assert.equal(result.ok, true);
    assert.equal(result.status, 'published');
    assert.equal(gets - before.gets, 1, 'one form read');
    assert.equal(posts - before.posts, 1, 'exactly one submission — never a loop');
    assert.equal(result.tid, '15060481');
    assert.match(result.url, /t-15060481/);

    const body = postedBodies[postedBodies.length - 1];
    assert.ok(body.includes('formhash=fh-post'), 'the page formhash is posted back');
    const fields = new URLSearchParams(decodeGbkBody(body));
    assert.equal(fields.get('formhash'), 'fh-post');
    assert.ok(fields.get('subject').includes(TITLE), 'the title rides along');
    assert.ok((fields.get('message') || '').length >= BODY.length, 'the body rides along');

    // The whole form is submitted the way a browser would — the category, the
    // citation fields, the reward and the board's own pre-ticked defaults — not
    // just the hidden token plus the text.
    assert.equal(fields.get('newtypeid'), '369', 'the category is selected, not left on 请选择分类');
    assert.equal(fields.get('info[1]'), CITE.authors, 'the authors fill 作者');
    assert.equal(fields.get('info[2]'), TITLE, '文题 is derived from the subject');
    assert.equal(fields.get('info[3]'), CITE.journal, 'the journal fills 期刊名');
    assert.equal(fields.get('info[4]'), '2024', 'the year is carried into info[4]');
    assert.equal(fields.get('info[6]'), CITE.doi, 'the DOI fills info[6]');
    assert.equal(fields.get('helpcredit'), '5', 'the page reward default survives');
    assert.equal(fields.get('threadtype'), '2', 'the board pre-ticks 求助帖 and it is sent');
    assert.equal(fields.get('isfollow'), '1', 'a pre-ticked checkbox is submitted');
    assert.equal(fields.get('sendflower'), null, 'an unticked checkbox is not submitted');
    assert.equal(fields.get('disabledbox'), null, 'a disabled control is never submitted');
    assert.equal(fields.get('tmp[]'), null, 'a button is not submitted when nothing was clicked');
    assert.equal(fields.getAll('newtypeid').length, 1, 'no field is emitted twice');

    const state = await Store.readState(dir);
    assert.equal(state.published.length, 1);
    assert.equal(state.published[0].tid, '15060481');
    // Dedupe keys on what really went out (template prefixes and the citation
    // block included), not on the raw input.
    const sent = (await H.resolveDraft({ title: TITLE, body: BODY, ...CITE })).draft;
    assert.equal(state.published[0].hash, Store.contentHash(sent.title, sent.body));
    assert.ok(!JSON.stringify(result).includes('TESTONLYDEADBEEF'), 'the cookie never appears');
  }

  // ── a DOI alone is enough: the citation is resolved, then posted ──────
  // This is the path a user actually takes ("here's the DOI, post it"), so it
  // must fill the board's info fields without the user typing them.
  {
    const dir = await freshDir('help-doi');
    await Store.writeState(dir, { diagnosedAt: Date.now(), contract: { self: { username: 'zhangsan' } } });
    const before = { gets, posts, xrefGets };
    const result = await H.publishHelp(
      dir,
      { ref: XREF_DOI, body: '这篇文献用于我的课题研究。' },
      { base, meta: { crossrefBase: base + '/xr', openalexBase: base + '/xr' } },
    );
    assert.equal(result.ok, true, 'a DOI alone is enough to publish: ' + result.message);
    assert.equal(posts - before.posts, 1);
    assert.equal(xrefGets - before.xrefGets, 1, 'the DOI is looked up exactly once');

    const fields = new URLSearchParams(decodeGbkBody(postedBodies[postedBodies.length - 1]));
    assert.equal(fields.get('newtypeid'), '369', 'a journal article is filed as 期刊论文');
    assert.equal(fields.get('info[1]'), 'Smith J, Li W', 'the authors come from the lookup');
    assert.equal(fields.get('info[2]'), 'Stability of perovskite solar cells: a review');
    assert.equal(fields.get('info[3]'), 'Advanced Materials');
    assert.equal(fields.get('info[4]'), '2024');
    assert.equal(fields.get('info[5]'), '36(4), 2200123');
    assert.equal(fields.get('info[6]'), XREF_DOI);
    assert.equal(fields.get('info[8]'), 'John Wiley+Blackwell');
    assert.match(fields.get('message'), /文题：Stability of perovskite/, 'the body repeats the citation for the responders');
    assert.match(fields.get('subject'), /^求文献：/, 'the subject keeps the board convention');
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

  // ── backfill must not bind a stranger's thread ─────────────────────────
  // Exact-title + unique is only proof while *your* thread is visible. The
  // thread page's opening author is the check that actually holds.
  {
    const dir = await freshDir('help-backfill-owner');
    await Store.writeState(dir, { diagnosedAt: Date.now(), contract: { self: { username: 'zhangsan' } } });
    resultPage = '<html><body>' + UM + '<div>发表成功</div></body></html>';
    try { await H.publishHelp(dir, { title: TITLE, body: BODY }, { base }); } finally { resultPage = null; }
    const draft = H.draftHelp({ title: TITLE, body: BODY });
    listPage = '<html><body>' + UM + '<a href="t-15060999-1-1.html">' + draft.title + '</a></body></html>';
    threadAuthor = 'lisi';
    try {
      const filled = await H.backfillPending(dir, { base });
      assert.equal(filled.resolved.length, 0, 'a stranger\'s identically titled thread is not adopted');
      assert.equal(filled.status, 'not_found_yet');
      const row = (await Store.readState(dir)).published[0];
      assert.equal(row.tid, undefined, 'no tid is written without checking the opener');
      assert.equal(row.pending, true);
    } finally { threadAuthor = 'zhangsan'; listPage = null; }
  }

  // ── the listing that is not the board yields nothing ────────────────────
  // diagnose refuses a notice page; backfill must apply the same rule, else a
  // redirect into a page with a 'latest threads' sidebar is parsed for titles.
  {
    const dir = await freshDir('help-backfill-offboard');
    await Store.writeState(dir, { diagnosedAt: Date.now(), contract: { self: { username: 'zhangsan' } } });
    resultPage = '<html><body>' + UM + '<div>发表成功</div></body></html>';
    try { await H.publishHelp(dir, { title: TITLE, body: BODY }, { base }); } finally { resultPage = null; }
    redirectAway = true;
    const before = threadGets;
    try {
      const filled = await H.backfillPending(dir, { base });
      assert.equal(filled.resolved.length, 0, 'off-board content is not matched');
      assert.equal(filled.status, 'site_changed', 'a redirect off the board is refused, not silently missed');
      assert.match(filled.message, /文献求助版/);
      assert.equal(threadGets, before, 'no candidate thread is even fetched');
    } finally { redirectAway = false; }
  }

  // ── two threads sharing the title: refuse to guess ──────────────────────
  {
    const dir = await freshDir('help-backfill-ambiguous');
    await Store.writeState(dir, { diagnosedAt: Date.now(), contract: { self: { username: 'zhangsan' } } });
    resultPage = '<html><body>' + UM + '<div>发表成功</div></body></html>';
    try { await H.publishHelp(dir, { title: TITLE, body: BODY }, { base }); } finally { resultPage = null; }
    const draft = H.draftHelp({ title: TITLE, body: BODY });
    listPage = '<html><body>' + UM
      + '<a href="t-15060481-1-1.html">' + draft.title + '</a>'
      + '<a href="t-15060482-1-1.html">' + draft.title + '</a></body></html>';
    try {
      const filled = await H.backfillPending(dir, { base });
      assert.equal(filled.resolved.length, 0, 'a duplicated title is not a unique match');
      assert.equal((await Store.readState(dir)).published[0].tid, undefined);
    } finally { listPage = null; }
  }

  // ── a pending row without a hash is never emitted into the schema ───────
  {
    const dir = await freshDir('help-backfill-nohash');
    await Store.writeState(dir, {
      diagnosedAt: Date.now(),
      contract: { self: { username: 'zhangsan' } },
      published: [{ title: H.draftHelp({ title: TITLE, body: BODY }).title, pending: true, at: Date.now() }],
    });
    const draft = H.draftHelp({ title: TITLE, body: BODY });
    listPage = '<html><body>' + UM + '<a href="t-15060481-1-1.html">' + draft.title + '</a></body></html>';
    try {
      const filled = await H.backfillPending(dir, { base });
      for (const item of filled.resolved) {
        assert.equal(typeof item.hash, 'string', 'every emitted row carries a hash');
        assert.ok(item.hash.length > 0, 'the hash is not empty');
      }
    } finally { listPage = null; }
  }

  // ── a second submission of the same content is refused at record time ────
  // The pre-POST duplicate check reads before the POST, so two overlapping
  // calls both pass it. The recording mutation is the last gate: it must say
  // `duplicate` rather than drop the second thread from the ledger silently.
  {
    const dir = await freshDir('help-same-race');
    await Store.writeState(dir, { diagnosedAt: Date.now(), contract: { self: { username: 'zhangsan' } } });
    postDelay = 80;
    try {
      const [a, b] = await Promise.all([
        H.publishHelp(dir, { title: TITLE, body: BODY }, { base }),
        H.publishHelp(dir, { title: TITLE, body: BODY }, { base }),
      ]);
      assert.deepEqual([a.status, b.status].sort(), ['duplicate', 'published'], 'exactly one call records the post');
      const state = await Store.readState(dir);
      assert.equal(state.published.length, 1, 'the ledger holds one row, not two');
    } finally { postDelay = 0; }
  }

  // ── one candidate's error does not discard the others ───────────────────
  {
    const dir = await freshDir('help-partial');
    const dr = H.draftHelp({ title: TITLE, body: BODY });
    await Store.writeState(dir, {
      diagnosedAt: Date.now(),
      contract: { self: { username: 'zhangsan' } },
      published: [
        { hash: 'h-good', title: dr.title, pending: true },
        { hash: 'h-bad', title: dr.title + '-B', pending: true },
      ],
    });
    listPage = '<html><body>' + UM + '<h1>文献求助</h1>'
      + '<a href="t-15060481-1-1.html">' + dr.title + '</a>'
      + '<a href="t-15060482-1-1.html">' + dr.title + '-B</a></body></html>';
    failingTid = '15060482';
    try {
      const filled = await H.backfillPending(dir, { base });
      assert.equal(filled.status, 'resolved', 'the healthy candidate still binds');
      assert.equal(filled.resolved.length, 1);
      const state = await Store.readState(dir);
      assert.equal(state.published.find((x) => x.hash === 'h-good').tid, '15060481');
      assert.equal(state.published.find((x) => x.hash === 'h-bad').pending, true, 'the failed one stays pending for the next tick');
    } finally { failingTid = null; listPage = null; }
  }

  // ── when every candidate fails, the error is reported, not hidden ───────
  {
    const dir = await freshDir('help-allfail');
    const dr = H.draftHelp({ title: TITLE, body: BODY });
    await Store.writeState(dir, {
      diagnosedAt: Date.now(),
      contract: { self: { username: 'zhangsan' } },
      published: [{ hash: 'h-bad', title: dr.title, pending: true }],
    });
    listPage = '<html><body>' + UM + '<a href="t-15060483-1-1.html">' + dr.title + '</a></body></html>';
    failingTid = '15060483';
    try {
      const filled = await H.backfillPending(dir, { base });
      assert.equal(filled.ok, false, 'a site error is not reported as not_found_yet');
      assert.equal(filled.resolved.length, 0);
    } finally { failingTid = null; listPage = null; }
  }

  // ── a publish landing during a backfill keeps both rows ─────────────────
  // Both paths are read-modify-write around an await; without a single
  // serialised mutation one of the two appends is overwritten and its hash
  // vanishes — at which point a retry posts a twin.
  {
    const dir = await freshDir('help-race');
    await Store.writeState(dir, { diagnosedAt: Date.now(), contract: { self: { username: 'zhangsan' } } });
    resultPage = '<html><body>' + UM + '<div>发表成功</div></body></html>';
    try { await H.publishHelp(dir, { title: TITLE, body: BODY }, { base }); } finally { resultPage = null; }
    const draft = H.draftHelp({ title: TITLE, body: BODY });
    listPage = '<html><body>' + UM + '<a href="t-15060481-1-1.html">' + draft.title + '</a></body></html>';
    postDelay = 80;
    try {
      const filling = H.backfillPending(dir, { base });
      const publishing = H.publishHelp(dir, { title: '求另一篇完全不同的文献', body: BODY + '（第二篇，内容不同）' }, { base });
      await Promise.all([filling, publishing]);
    } finally { listPage = null; postDelay = 0; }
    const state = await Store.readState(dir);
    assert.equal(state.published.length, 2, 'the backfill and the publish both survive');
    const backfilled = state.published.find((x) => x.pending === false);
    assert.ok(backfilled, 'the resolved row kept its binding');
    assert.equal(backfilled.tid, '15060481');
    assert.equal(new Set(state.published.map((x) => x.hash)).size, 2, 'both hashes survive, so neither retry is possible');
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

  // ── the live /bbs/post.php form (no mod=post) is accepted ──────────────
  {
    const dir = await freshDir('help-liveform');
    await Store.writeState(dir, { diagnosedAt: Date.now(), contract: { self: { username: 'zhangsan' } } });
    mode = 'liveForm';
    try {
      const before = { gets, posts };
      const result = await H.publishHelp(dir, { title: '求一篇真实表单形态的文献', body: BODY }, { base });
      assert.equal(result.ok, true, 'the live post.php action is a valid literature board');
      assert.notEqual(result.status, 'wrong_board');
      assert.equal(posts - before.posts, 1, 'it posts exactly once');
    } finally {
      mode = 'ok';
    }
  }

  // ── a successful POST reply with no login markers is still a success ───
  // The live AJAX frame has no nav/user block. If the transport insists on
  // seeing one, every successful post would be reported as a lost login.
  {
    const dir = await freshDir('help-success-no-nav');
    await Store.writeState(dir, { diagnosedAt: Date.now(), contract: { self: { username: 'zhangsan' } } });
    mode = 'liveForm';
    successNoNav = true;
    try {
      const result = await H.publishHelp(dir, { title: '求一篇没有导航标记的文献', body: BODY }, { base });
      assert.equal(result.ok, true, 'a result page without nav markers is not a lost login: ' + result.message);
      assert.equal(result.tid, '18888888', 'the thread id is read from the success page');
    } finally {
      successNoNav = false;
      mode = 'ok';
    }
  }

  // ── a relative action resolves against /bbs/, not the site root ───────
  // The live form's action is "post.php?..." with no /bbs/ prefix. Resolving
  // it against BASE yields https://muchong.com/post.php — a 404 that the
  // transport mistakes for a lost login. It must resolve against the page.
  {
    const dir = await freshDir('help-action-path');
    await Store.writeState(dir, { diagnosedAt: Date.now(), contract: { self: { username: 'zhangsan' } } });
    mode = 'liveForm';
    const before = postedPaths.length;
    try {
      const result = await H.publishHelp(dir, { title: '求一篇校验相对路径的文献', body: BODY }, { base });
      assert.equal(result.ok, true, 'the post succeeds: ' + result.message);
      assert.equal(postedPaths[before], '/bbs/post.php', 'the relative action resolves under /bbs/');
    } finally {
      mode = 'ok';
    }
  }

  // ── an AJAX reply is not a lost login ──────────────────────────────────
  // The live post.php writes its verdict into an iframe via a script
  // fragment. Treating that fragment as a logged-out page is what blocked
  // every real submission: the site never rendered a login form at all.
  {
    const dir = await freshDir('help-ajax-ok');
    await Store.writeState(dir, { diagnosedAt: Date.now(), contract: { self: { username: 'zhangsan' } } });
    ajaxReply = { ok: true, tid: '18999999' };
    try {
      const result = await H.publishHelp(dir, { title: '求AJAX回执文献', body: BODY }, { base });
      assert.equal(result.ok, true, 'an AJAX success reply is not not_logged_in');
      assert.notEqual(result.status, 'not_logged_in');
      assert.equal(result.tid, '18999999', 'the thread link inside the AJAX page is read');
    } finally {
      ajaxReply = null;
    }
  }

  {
    const dir = await freshDir('help-ajax-fail');
    await Store.writeState(dir, { diagnosedAt: Date.now(), contract: { self: { username: 'zhangsan' } } });
    ajaxReply = { ok: false };
    try {
      const before = { gets, posts };
      const result = await H.publishHelp(dir, { title: '求被拒文献', body: BODY }, { base });
      assert.equal(result.ok, false);
      assert.notEqual(result.status, 'not_logged_in', 'a rejection is not a lost login');
      assert.match(result.message, /金币不能低于 5/, 'the site own reason is shown');
      assert.equal(posts - before.posts, 1, 'the one POST did happen');
      assert.equal((await Store.readState(dir)).published.length, 0, 'a rejected post is not recorded');
    } finally {
      ajaxReply = null;
    }
  }

  // ── an AJAX acceptance with no readable tid is still recorded ────────
  // Reporting it as failed would invite a retry and post a twin thread.
  {
    const dir = await freshDir('help-ajax-pending');
    await Store.writeState(dir, { diagnosedAt: Date.now(), contract: { self: { username: 'zhangsan' } } });
    ajaxReply = { ok: true, tid: null };
    try {
      const result = await H.publishHelp(dir, { title: '求无地址AJAX文献', body: BODY }, { base });
      assert.equal(result.ok, true, 'a successful AJAX reply without a tid is not a failure');
      assert.equal(result.status, 'published_pending');
      assert.equal((await Store.readState(dir)).published.length, 1, 'it is recorded so a retry is refused');
    } finally {
      ajaxReply = null;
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