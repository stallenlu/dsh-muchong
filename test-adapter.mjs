// Parsing layer tests: pure functions from decoded HTML to structure.
// Run: node test-adapter.mjs   (offline; string literals only)
import assert from 'node:assert/strict';

const A = await import('./lib/adapter.mjs');

// ── fixtures ────────────────────────────────────────────────────────────────
const CHECKIN_PENDING = `<html><body>
<form id="creditform" action="memcp.php?action=getcredit" method="post">
  <input type="hidden" name="formhash" value="FORMHASH123">
</form>
<p>点击拆红包，领取今日积分</p>
</body></html>`;

const CHECKIN_DONE = `<html><body>
<input type="hidden" name="formhash" value="FORMHASH123">
<p>已连续 3 天领取，明天继续</p>
<p>金币: 128</p>
</body></html>`;

const HELP_FORM = `<html><body>
<form id="postform" action="post.php?action=newthread&fid=158" method="post">
  <input type="hidden" name="formhash" value="FORMHASH123">
  <input type="hidden" name="posttime" value="1700000000">
  <input type="hidden" name="fid" value="158">
  <input type="text" name="subject" value="">
</form></body></html>`;

const HELP_FORM_NOFORMHASH = `<html><body>
<form action="post.php?action=newthread&fid=158" method="post">
  <input type="hidden" name="posttime" value="1700000000">
</form></body></html>`;

const REPLY_PAGE = `<html><body>
<div id="threadtitle">求文献：某某论文</div>
<div class="post">
  <div class="authi"><a href="space-uid-1.html">alice</a></div>
  <div class="t_f">第一篇回复</div>
</div>
<div class="post">
  <div class="authi"><a href="space-uid-2.html">bob</a></div>
  <div class="t_f">附件见下</div>
  <a href="forum.php?mod=attachment&aid=abc%2B1">paper.pdf</a> (1.2 MB)
</div>
</body></html>`;

const LOGGED_OUT = `<html><body><form action="logging.php?action=login">
<input type="text" name="username"><input type="password" name="password">
</form><p>请先登录</p></body></html>`;

const LOGGED_IN = `<html><body><div id="um"><a href="space-uid-9.html">zhangsan</a></div>
<p>欢迎回来</p></body></html>`;

const CLOSE_PAGE = `<html><body>
<form action="post.php?action=edit&tid=123" method="post">
  <input type="hidden" name="formhash" value="FORMHASH123">
  <input type="hidden" name="close" value="1">
</form></body></html>`;

// ── BOARD / URL guards (guardrail ①) ────────────────────────────────────────
assert.equal(A.BOARD.helpFid, 158);
assert.equal(A.BOARD.helpPath, 'f-158-1');
// The board guard is split in two live pieces: which *address* is the board
// (host-agnostic, so tests can point it at a local fake site) and which
// *origins* may ever see the cookie. Neither is a decorative export.
assert.equal(A.isHelpBoardPath('https://muchong.com/f-158-1'), true);
assert.equal(A.isHelpBoardPath('https://muchong.com/bbs/f-158-1'), true);
assert.equal(A.isHelpBoardPath('https://muchong.com/forum.php?mod=forumdisplay&fid=158'), true);
assert.equal(A.isHelpBoardPath('https://muchong.com/f-159-1'), false, 'other boards are rejected');
assert.equal(A.isHelpBoardPath('https://muchong.com/notice.php'), false, 'a notice page is not the board');
assert.equal(A.isHelpBoardPath('not a url'), false);
assert.equal(A.isSiteUrl('https://muchong.com/f-158-1'), true);
assert.equal(A.isSiteUrl('https://mapi.xmcimg.com/bbs/memcp.php'), false, 'the app template host is not a page we read');
assert.equal(A.isSiteUrl('https://muchong.com.evil.com/f-158-1'), false, 'look-alike host rejected');
assert.equal(A.isSiteUrl('https://notmuchong.com/f-158-1'), false);
assert.equal(A.isSiteUrl('http://muchong.com/f-158-1'), false, 'plain http rejected');

// ── formhash ────────────────────────────────────────────────────────────────
assert.equal(A.extractFormhash(CHECKIN_PENDING), 'FORMHASH123', 'formhash by name= works');
assert.equal(A.extractFormhash('<input id="formhash" value="X9">'), 'X9', 'formhash by id= works');
assert.equal(A.extractFormhash('<html>nothing here</html>'), null);

// ── check-in state ─────────────────────────────────────────────────────────
{
  const s = A.parseCheckinState(CHECKIN_PENDING);
  assert.equal(s.checked, false);
  assert.equal(s.formhash, 'FORMHASH123');
}
{
  const s = A.parseCheckinState(CHECKIN_DONE);
  assert.equal(s.checked, true);
  assert.equal(s.streakDays, 3);
  assert.ok(s.quotaText && s.quotaText.includes('128'), 'quota text carries the number, got: ' + s.quotaText);
}

// ── login state ────────────────────────────────────────────────────────────
assert.equal(A.parseLoginState(LOGGED_OUT).loggedIn, false);
assert.equal(A.parseLoginState(LOGGED_IN).loggedIn, true);
assert.equal(A.parseLoginState(LOGGED_IN).username, 'zhangsan');

// ── help form ──────────────────────────────────────────────────────────────
{
  const f = A.parseHelpForm(HELP_FORM);
  assert.ok(f.action.includes('post.php'), 'action parsed, got: ' + f.action);
  const names = f.fields.map((x) => x.name);
  assert.deepEqual(names.sort(), ['fid', 'formhash', 'posttime']);
  assert.deepEqual(f.missing, []);
  assert.equal(f.fields.find((x) => x.name === 'formhash').value, 'FORMHASH123');
}
{
  const f = A.parseHelpForm(HELP_FORM_NOFORMHASH);
  assert.ok(f.missing.includes('formhash'), 'missing formhash is reported, got: ' + JSON.stringify(f.missing));
}
assert.equal(A.parseHelpForm('<html></html>').action, null);

// ── reply list + attachments ───────────────────────────────────────────────
{
  const r = A.parseReplyList(REPLY_PAGE);
  assert.equal(r.replies.length, 2);
  assert.equal(r.replies[0].author, 'alice');
  assert.equal(r.replies[1].text, '附件见下');
  assert.equal(r.replies[1].attachments.length, 1);
  assert.equal(r.replies[1].attachments[0].aid, 'abc+1', 'URL-encoded aid is decoded');
  assert.equal(r.replies[1].attachments[0].name, 'paper.pdf');
  assert.equal(r.replies[0].attachments.length, 0);
}
assert.deepEqual(A.parseReplyList('<html></html>').replies, []);

// ── close entry ────────────────────────────────────────────────────────────
{
  const c = A.parseCloseEntry(CLOSE_PAGE);
  assert.ok(c.closeForm, 'close form found');
  assert.ok(c.closeForm.action.includes('post.php'));
  assert.equal(c.closeForm.fields.find((x) => x.name === 'close').value, '1');
  assert.equal(c.adoptUrl, null);
}
{
  const c = A.parseCloseEntry('<a href="forum.php?mod=misc&action=adopt&tid=1">采纳最佳答案</a>');
  assert.ok(c.adoptUrl && c.adoptUrl.includes('adopt'), 'adopt entry parsed');
  assert.equal(c.closeForm, null);
}
{
  const c = A.parseCloseEntry('<html><p>nothing to close</p></html>');
  assert.equal(c.closeForm, null);
  assert.equal(c.adoptUrl, null);
  assert.equal(typeof c.note, 'string');
}

// ── thread id ──────────────────────────────────────────────────────────────
assert.equal(A.threadIdOf('https://muchong.com/t-15060481-1'), '15060481');
assert.equal(A.threadIdOf('t-15060481-1-1.html'), '15060481', 'relative Discuz links resolve too');
assert.equal(A.threadIdOf('https://muchong.com/t-15060481.html'), '15060481');
assert.equal(A.threadIdOf('https://muchong.com/bbs/viewthread.php?tid=15060481'), '15060481');
assert.equal(A.threadIdOf('https://muchong.com/f-158-1'), null);

// Parsers never throw on junk.
for (const junk of ['', '<html>', 'null', '\u0000\u0001', '<form']) {
  A.extractFormhash(junk);
  A.parseCheckinState(junk);
  A.parseLoginState(junk);
  A.parseHelpForm(junk);
  A.parseReplyList(junk);
  A.parseCloseEntry(junk);
}

// ── real desktop wording (observed 2026-11-27) ──────────────────────────────
// The red-packet page explains its cycle in prose: "连续6天领取红包后，在每个
// 周期的第7天可以获得 10个金币 的大礼包". That 6 is the CYCLE length, not the
// reader's streak; a loose /连续 N 天/ fallback reported 6 days for a user whose
// last claim was 31 days ago. Only the claimed form ("已连续 N 天") may set it.
{
  const real = '<html><body><div>您上次领取红包是 31 天前，看来你没有连续每天都来领红包哦。'
    + '连续6天领取红包后，在每个周期的第7天可以获得 10个金币 的大礼包，连续周期次数累积1。'
    + '小木虫赠送你一次领取红包的机会，每日一次。</div>'
    + '<div>324 连续周期次数</div>'
    + '<form><input type="hidden" name="formhash" value="REALHASH"></form></body></html>';
  const s = A.parseCheckinState(real);
  assert.equal(s.checked, false, 'the desktop page still shows an unclaimed packet');
  assert.equal(s.streakDays, null, 'the prose cycle length must not become the streak, got: ' + s.streakDays);
  assert.equal(s.formhash, 'REALHASH', 'the real form still yields its formhash');
}

// ── the real red-packet page (observed 2026-11-27) ─────────────────────────
// The desktop claim is a plain server-rendered form on muchong.com: a hidden
// formhash, a radio group where exactly one option is pre-selected (the safe
// "每日稳赚型" packet) and a submit button. The adventure packet can cost the
// user 4 coins, so the plugin submits only what the page itself selected.
const CREDIT_REAL = `<html><body>
<div>您上次领取红包是 31 天前</div>
<form method="post" action="memcp.php?action=getcredit">
  <input type="hidden" name="formhash" value="REALHASH">
  <input type="hidden" name="handlekey" value="credit">
  <label><input type="radio" name="getmode" value="4">客户端限时专享5个金币</label>
  <label><input type="radio" name="getmode" value="1" checked="checked">每日稳赚型红包</label>
  <label><input type="radio" name="getmode" value="2">每日冒险型红包</label>
  <button type="submit" name="creditsubmit" value="1">领取红包</button>
</form></body></html>`;

{
  const f = A.parseCreditForm(CREDIT_REAL);
  assert.equal(f.found, true, 'the real page carries an actionable claim form');
  assert.equal(f.action, 'memcp.php?action=getcredit');
  assert.deepEqual(f.fields.map((x) => x.name), ['formhash', 'handlekey'], 'hidden fields keep page order');
  assert.deepEqual(f.mode, { name: 'getmode', value: '1' }, 'only the option the page pre-selected is used');
  assert.deepEqual(f.submit, { name: 'creditsubmit', value: '1' });
}
{
  // No pre-selected option: refuse. Choosing for the user could cost 4 coins.
  const noChecked = CREDIT_REAL.replace(' checked="checked"', '');
  const f = A.parseCreditForm(noChecked);
  assert.equal(f.mode, null, 'an unchecked radio group yields no mode');
  assert.equal(f.found, false, 'and the form is not actionable');
  assert.ok(f.note.length > 0, 'the refusal explains itself');
}
assert.equal(A.parseCreditForm('<html></html>').found, false);

// ── the real page through the check-in state parser ─────────────────────────
{
  const s = A.parseCheckinState(CREDIT_REAL);
  assert.equal(s.checked, false, 'an actionable form means the packet is still there');
  assert.equal(s.creditForm.found, true);
  assert.equal(s.quotaText, null, 'the prose "10个金币 的大礼包" is not a balance');
}
console.log('ok test-adapter');
