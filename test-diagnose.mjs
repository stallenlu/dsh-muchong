// M0: the read-only structure probe, and the gate every write tool sits behind.
// Run: node test-diagnose.mjs   (offline; local fake site)
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const D = await import('./lib/diagnose.mjs');
const S = await import('./lib/session.mjs');
const Store = await import('./lib/store.mjs');

const COOKIE = 'uchome_auth=TESTONLYDEADBEEF; uchome_sid=TESTONLYSID';

const UM = '<div id="um"><a href="home.php?mod=space-uid-42">zhangsan</a><a href="logging.php?action=logout">退出登录</a></div>';
// The live board page identifies the account in the top nav, not in #um.
const NAV = '<dt class="xmc_fnav">stallenlu<em></em></dt>';
// The desktop red-packet page: server-rendered form, options pre-selected.
// It carries no username marker of its own on the live site, so the account
// name has to come from the board page instead.
const CHECKIN_PAGE = '<html><body>' + NAV + '<form action="memcp.php?action=getcredit" method="post">'
  + '<input type="hidden" name="formhash" value="fh-checkin">'
  + '<label><input type="radio" name="getmode" value="1" checked="checked">每日稳赚型红包</label>'
  + '<label><input type="radio" name="getmode" value="2">每日冒险型红包</label>'
  + '<button type="submit" name="creditsubmit" value="1">领取红包</button></form>'
  + '<span>金币 128</span></body></html>';
const BOARD_PAGE = '<html><body>' + NAV + '<a href="logging.php?action=logout">退出</a>'
  + '<h1>文献求助</h1><a href="space.php?uid=555">someoneElse</a>'
  + '<a href="t-15060481-1-1.html">求一篇论文</a></body></html>';
// The live post page: a password overlay first, then a search box, then the
// real #postform. The action is relative to /bbs/, not /forum.php.
const FORM_PAGE = '<html><body>' + NAV
  + '<form method="post"><input type="hidden" name="passwordversubmit" value="1"></form>'
  + '<form class="xmc_fl" action="//muchong.com/bbs/qing_search.php"><input type="text" name="q"></form>'
  + '<form id="postform" action="post.php?action=newthread&fid=158&topicsubmit=yes" method="post">'
  + '<input type="hidden" name="formhash" value="fh-post">'
  + '<input type="hidden" name="posttime" value="1700000000">'
  + '<textarea name="message"></textarea></form></body></html>';
const THREAD_WITH_AID = '<html><body>' + UM + '<div class="post" id="post_1"><div class="pi">zhangsan 2026-11-26</div>'
  + '<div class="t_f">求一篇论文</div></div>'
  + '<div class="post" id="post_2"><div class="pi">lisi 2026-11-26</div><div class="t_f">已上传</div>'
  + '<a href="forum.php?mod=attachment&amp;aid=Zm9vYmFy&amp;nothumb=yes">paper.pdf</a></div>'
  + '<form action="forum.php?mod=topicadmin&action=close&tid=15060481" method="post">'
  + '<input type="hidden" name="formhash" value="fh-close"><input type="hidden" name="close">'
  + '</form></body></html>';

const OTHER_PAGE = '<html><body>' + UM + '<h1>论坛公告</h1><p>本版块暂无内容</p></body></html>';
// A notice page that still carries a "recent threads" sidebar: thread links alone
// are not proof of the board, and the address is the structural evidence.
const NOTICE_WITH_SIDEBAR = '<html><body>' + UM + '<h1>论坛公告</h1>'
  + '<div class="sidebar"><a href="t-15060481-1-1.html">最新主题</a>'
  + '<a href="t-15060482-1-1.html">另一个主题</a></div></body></html>';

let hits = 0;
let brokenForm = false;
let wrongBoard = false;
let redirectedAway = false;
const server = createServer((req, res) => {
  hits += 1;
  const url = new URL(req.url, 'http://x');
  let page = null;
  if (url.pathname === '/bbs/memcp.php') page = CHECKIN_PAGE;
  else if (url.pathname === '/f-158-1') {
    if (redirectedAway) { res.writeHead(302, { location: '/notice.php' }); res.end(); return; }
    page = wrongBoard ? OTHER_PAGE : BOARD_PAGE;
  } else if (url.pathname === '/notice.php') page = NOTICE_WITH_SIDEBAR;
  else if (url.pathname === '/bbs/post.php' && url.searchParams.get('action') === 'newthread') {
    page = brokenForm ? FORM_PAGE.replace('<input type="hidden" name="formhash" value="fh-post">', '') : FORM_PAGE;
  } else if (url.pathname.startsWith('/t-')) page = THREAD_WITH_AID;
  if (page === null) { res.writeHead(404, { 'content-type': 'text/plain' }); res.end('nope'); return; }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(page);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = 'http://127.0.0.1:' + server.address().port;

try {
  // ── no cookie: a clean, non-throwing report ─────────────────────────────
  {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-muchong-diag-none-'));
    const before = hits;
    const result = await D.diagnose(dir, { base });
    assert.equal(result.ok, false);
    assert.equal(result.loggedIn, false);
    assert.match(result.message, /未导入/, 'the message says the cookie is missing');
    assert.equal(hits, before, 'a diagnosis without a cookie sends zero requests');
    assert.equal((await Store.readState(dir)).diagnosedAt, null, 'nothing is recorded');
  }

  // ── full diagnosis: four sections, contract written, no credentials ─────
  {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-muchong-diag-ok-'));
    await Store.saveCookie(dir, COOKIE);
    const result = await D.diagnose(dir, { base });

    assert.equal(result.ok, true);
    assert.equal(result.loggedIn, true);
    assert.equal(result.contractReady, true);
    assert.deepEqual(result.sections.map((s) => s.key), ['checkin', 'board', 'helpForm', 'thread']);
    for (const section of result.sections) {
      assert.equal(typeof section.title, 'string');
      assert.equal(typeof section.found, 'boolean');
      assert.equal(typeof section.note, 'string');
      assert.ok(section.note.length > 0, section.key + ' has a human note');
    }

    const c = result.contract;
    assert.equal(c.self.username, 'stallenlu', 'the login name comes from the board page nav');
    assert.equal(c.checkin.hasCreditEntry, true);
    assert.equal(c.checkin.formhashFound, true);
    assert.equal(c.helpForm.action, 'post.php?action=newthread&fid=158&topicsubmit=yes', 'the post form, not the overlay');
    assert.ok(c.helpForm.fields.some((f) => f.name === 'formhash' && f.value === 'fh-post'));
    assert.deepEqual(c.helpForm.missing, []);
    assert.equal(typeof c.capturedAt, 'number');

    const state = await Store.readState(dir);
    assert.equal(typeof state.diagnosedAt, 'number', 'the diagnosis timestamp is persisted');
    assert.equal(state.contract.self.username, 'stallenlu');

    // Review Focus 1: nothing credential-shaped may reach the tool result.
    const serialised = JSON.stringify(result);
    assert.ok(!serialised.includes('TESTONLYDEADBEEF'), 'the cookie value never appears');
    assert.ok(!serialised.includes('uchome_auth'), 'no cookie field name appears');
    assert.ok(!serialised.includes('<html'), 'raw HTML is never echoed back');
  }

  // ── a drifting form is reported, not guessed around ────────────────────
  {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-muchong-diag-broken-'));
    await Store.saveCookie(dir, COOKIE);
    brokenForm = true;
    try {
      const result = await D.diagnose(dir, { base });
      assert.equal(result.ok, true, 'the probe itself still succeeds');
      assert.equal(result.contractReady, false, 'but the contract is not ready');
      const form = result.sections.find((s) => s.key === 'helpForm');
      assert.equal(form.found, false);
      assert.match(form.note, /formhash/, 'the note names the missing field');
      assert.deepEqual(result.contract.helpForm.missing, ['formhash']);
      const state = await Store.readState(dir);
      assert.equal(state.diagnosedAt, null, 'an unusable contract is not recorded as a diagnosis');
    } finally {
      brokenForm = false;
    }
  }

  // ── a page that is NOT the help board keeps the writes disabled ────────
  // The board fetch can succeed and still be the wrong page (a notice page, a
  // redirect, a look-alike). Structured evidence, not a 200, unlocks posting.
  {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-muchong-diag-board-'));
    await Store.saveCookie(dir, COOKIE);
    wrongBoard = true;
    try {
      const result = await D.diagnose(dir, { base });
      const board = result.sections.find((s) => s.key === 'board');
      assert.equal(board.found, false);
      assert.equal(result.contractReady, false);
      const state = await Store.readState(dir);
      assert.equal(state.diagnosedAt, null);
    } finally {
      wrongBoard = false;
    }
  }

  // ── redirected away from the board: sidebar thread links are not proof ──
  {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-muchong-diag-sidebar-'));
    await Store.saveCookie(dir, COOKIE);
    redirectedAway = true;
    try {
      const result = await D.diagnose(dir, { base });
      const board = result.sections.find((s) => s.key === 'board');
      assert.equal(board.found, false, 'a notice page with a recent-threads sidebar is not the board');
      assert.equal(result.contractReady, false);
      assert.equal((await Store.readState(dir)).diagnosedAt, null);
    } finally {
      redirectedAway = false;
    }
  }

  // ── requireDiagnosed gates every write tool ────────────────────────────
  {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-muchong-diag-gate-'));
    const err = await (async () => { try { await D.requireDiagnosed(dir); } catch (e) { return e; } throw new Error('expected a throw'); })();
    assert.equal(err.status, 'not_diagnosed');
    assert.match(err.message, /诊断/);

    await Store.saveCookie(dir, COOKIE);
    await D.diagnose(dir, { base });
    const contract = await D.requireDiagnosed(dir);
    assert.equal(contract.self.username, 'stallenlu', 'a completed diagnosis unlocks the writes');
  }

  // ── no own thread yet: the thread section says so instead of failing ────
  {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-muchong-diag-nothread-'));
    await Store.saveCookie(dir, COOKIE);
    const result = await D.diagnose(dir, { base });
    const thread = result.sections.find((s) => s.key === 'thread');
    assert.equal(thread.found, false);
    assert.match(thread.note, /尚无本人求助帖/);
  }

  // ── with a published thread, replies and attachments are probed ─────────
  {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-muchong-diag-withthread-'));
    await Store.saveCookie(dir, COOKIE);
    await Store.writeState(dir, { published: [{ tid: '15060481', at: 1 }] });
    const result = await D.diagnose(dir, { base });
    const thread = result.sections.find((s) => s.key === 'thread');
    assert.equal(thread.found, true);
    assert.equal(result.contract.replyParse.attachmentFound, true);
    assert.equal(result.contract.closeEntry.hasClose, true);
  }
} finally {
  await new Promise((r) => server.close(r));
}

console.log('ok test-diagnose');
