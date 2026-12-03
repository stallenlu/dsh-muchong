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

// ── real thread markup (observed 2026-11-27) ────────────────────────────────
// The live board has no phpBB-style div.post / div.authi / div.t_f at all: each
// floor is a <tbody id="pidN"> block, the author sits in div.pls_user > h3 > a,
// floor+date sit in div.pls_info ("1楼 2013-09-01 20:52:56"), and the body is
// div.t_fsz. The old selectors matched zero segments on every real thread, so
// 应助 detection would have stayed permanently blind. A delivery on this board
// is a netdisk link inside the reply (应助者必读: 上传到公共网络空间), not a
// forum attachment, so both shapes have to be read.
const REAL_REPLY_PAGE = [
  '<html><body>',
  '<tbody id="pid1">',
  '<tr class="pls_mind"><td class="pls_mind">',
  '<div class="pls_user" id="_avatar1"><h3><a href="space.php?uid=933428" class="xmc_red">stallenlu</a></h3>',
  '<p class="xmc_c6"><a href="membertop.php">木虫之王</a></p></div>',
  '</td><td class="plc_mind"><div class="plc_Con">',
  '<h1 class="forum_Tit xmc_bm20">求助SCI论文1篇</h1>',
  '<div class="t_fsz"><table><tr><td>文题: Exploring the health benefits</td></tr></table></div>',
  '</div></td></tr>',
  '<tr><td class="pls_foot"><div class="pls_info"><em><a href="viewthread_archive.php">2026-11-27 08:24:35</a></em></div></td>',
  '<td class="plc_foot"><span class="xmc_fr">1楼</span></td></tr>',
  '</tbody>',
  '<tbody id="pid2">',
  '<tr class="pls_mind"><td class="pls_mind">',
  '<div class="pls_user" id="_avatar2"><h3><a href="space.php?uid=62307" class="xmc_red">杨惟善</a></h3></div>',
  '</td><td class="plc_mind"><div class="plc_Con">',
  '<div class="t_fsz"><table><tr><td>【答案】应助回帖<br>通过网盘分享的文件：10.1080@10408398.2024.2448768.pdf<br>链接: https://pan.baidu.com/s/1q8hX0tvk4_uPW9X3Hkt9uQ?pwd=k8ty 提取码: k8ty</td></tr></table></div>',
  '</div></td></tr>',
  '<tr><td class="pls_foot"><div class="pls_info"><em><a href="viewthread_archive.php">2026-11-27 08:31:02</a></em></div></td>',
  '<td class="plc_foot"><span class="xmc_fr">2楼</span></td></tr>',
  '</tbody>',
  '</body></html>',
].join('');
{
  const r = A.parseReplyList(REAL_REPLY_PAGE);
  assert.equal(r.replies.length, 2, 'each pid tbody is one floor, got ' + r.replies.length);
  assert.equal(r.replies[0].author, 'stallenlu', 'author comes from pls_user h3');
  assert.equal(r.replies[0].floor, '1', 'floor comes from pls_info, not pid order');
  assert.equal(r.replies[0].postedAt, '2026-11-27 08:24:35');
  assert.ok(r.replies[0].text.includes('Exploring the health benefits'), 'body comes from t_fsz');
  assert.equal(r.replies[1].author, '杨惟善');
  assert.equal(r.replies[1].floor, '2');
}
{
  const r = A.parseReplyList(REAL_REPLY_PAGE);
  assert.equal(r.replies[1].links.length, 1, 'the netdisk link is captured');
  assert.equal(r.replies[1].links[0].url, 'https://pan.baidu.com/s/1q8hX0tvk4_uPW9X3Hkt9uQ?pwd=k8ty');
  assert.equal(r.replies[1].links[0].code, 'k8ty', 'the extraction code is captured alongside');
  assert.equal(r.replies[0].links.length, 0);
}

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
{
  // 2026-12 site change: getmode became a hidden input, no radio group. The
  // page itself fixes the safe packet, so replaying it verbatim is safe.
  const hidden = '<html><body><form method="post" action="memcp.php?action=getcredit">'
    + '<input type="hidden" name="formhash" value="REALHASH">'
    + '<input type="hidden" name="getmode" value="1">'
    + '<input type="submit" name="creditsubmit" value="1"></form></body></html>';
  const f = A.parseCreditForm(hidden);
  assert.equal(f.found, true, 'a hidden getmode fixes the packet without a radio choice');
  assert.deepEqual(f.fields.map((x) => x.name), ['formhash', 'getmode'], 'hidden fields keep page order');
  assert.equal(f.mode, null, 'the plugin did not pick an option');
}
assert.equal(A.parseCreditForm('<html></html>').found, false);

// ── the real page through the check-in state parser ─────────────────────────
{
  const s = A.parseCheckinState(CREDIT_REAL);
  assert.equal(s.checked, false, 'an actionable form means the packet is still there');
  assert.equal(s.creditForm.found, true);
  assert.equal(s.quotaText, null, 'the prose "10个金币 的大礼包" is not a balance');
}

// ── the real logged-in chrome (observed 2026-11-27) ────────────────────────
// On the live board page the account name is the top-nav <dt class="xmc_fnav">,
// there is no #um at all, and the header still carries a password field for the
// quick-login overlay. Treating any password input as "logged out" reported a
// perfectly valid session as expired, which blocked every tool.
const LOGGED_IN_REAL_CHROME = `<html><body>
<li class="tar_Down_Nav login_thread"><dl><dt class="xmc_fnav">stallenlu<em></em></dt></dl></li>
<input type="text" name="password" placeholder="请输入登陆网站密码">
<a href="logging.php?action=logout&t=1795738099">退出</a>
<a href="space.php?uid=933428">stallenlu</a>
<a href="space.php?uid=933428&view=thread">我的话题</a>
<div class="threadlist"><a href="space.php?uid=555">someoneElse</a></div>
</body></html>`;
// An anonymous page carries the login link and 请先登录, plus other people's threads.
const ANON_REAL = `<html><body><a href="logging.php?action=login">登录</a><p>请先登录</p>
<div class="threadlist"><a href="space.php?uid=555">someoneElse</a></div></body></html>`;

{
  const s = A.parseLoginState(LOGGED_IN_REAL_CHROME);
  assert.equal(s.loggedIn, true, 'a password overlay in the header is not an expired session');
  assert.equal(s.username, 'stallenlu', 'the account name comes from the nav, not from a thread list, got: ' + s.username);
}
assert.equal(A.parseLoginState(ANON_REAL).loggedIn, false, 'logging.php?action=login still means logged out');

// ── boolean attributes (the live page writes `checked`, not checked="checked") ──
// A bare `checked` is a real attribute with an empty value; missing it made the
// plugin refuse a form whose safe option the page had already pre-selected.
{
  const bare = CREDIT_REAL.replace(' checked="checked"', ' checked');
  const f = A.parseCreditForm(bare);
  assert.equal(f.found, true, 'a bare checked attribute still marks the pre-selected packet');
  assert.deepEqual(f.mode, { name: 'getmode', value: '1' }, 'the safe packet is the pre-selected one');
}

// ── the new-thread form is not the first form on the page ───────────────────
// The live post page starts with a password overlay and a search box; the post
// form is the one with id=postform. Taking the first form read the overlay.
{
  const page = '<html><body>'
    + '<form method="post"><input type="hidden" name="passwordversubmit" value="1"></form>'
    + '<form class="xmc_fl" action="//muchong.com/bbs/qing_search.php"><input type="text" name="q"></form>'
    + HELP_FORM + '</body></html>';
  const f = A.parseHelpForm(page);
  assert.ok(String(f.action).includes('post.php'), 'the post form is picked, got: ' + f.action);
  assert.deepEqual(f.fields.map((x) => x.name).sort(), ['fid', 'formhash', 'posttime']);
  assert.deepEqual(f.missing, []);
}

// ── a packet title is not a coin balance ──────────────────────────────────
// The live page has no balance readout at all; "金币红包： 18" is the title of a
// seasonal packet in the bonus table.
assert.equal(A.parseCheckinState('<html><body><p>金币红包： 18</p></body></html>').quotaText, null, 'a packet title is not a balance');
assert.equal(A.parseCheckinState('<html><body><p>金币: 128</p></body></html>').quotaText, '金币: 128');


// ── the already-claimed page (observed 2026-11-27, after a real claim) ──────
// The claimed page says 「已经连续 1 天坚持领取红包了」 and prints the balance as
// 「您现在的金币数: 13817.3」. Neither matched: the streak pattern required
// 「已连续」 with no 经, and the balance label is 金币数, not 金币.
{
  const claimed = '<html><body><div>您已经领取今天的红包啦，坚持哦，已经连续 1 天坚持领取红包了</div>'
    + '<div>连续6天 领取红包后，在每个周期的第7天 可以获得 10 个金币 的大礼包</div>'
    + '<div>您现在的金币数: 13817.3 。要记得明天再来领取哦</div></body></html>';
  const s = A.parseCheckinState(claimed);
  assert.equal(s.checked, true, 'the claimed page has no claim form');
  assert.equal(s.streakDays, 1, 'the streak is read from 已经连续 N 天, got: ' + s.streakDays);
  assert.ok(s.quotaText && s.quotaText.includes('13817.3'), 'the balance label is 金币数, got: ' + s.quotaText);
}

  // ── an AJAX frame reply is a verdict, not a logged-out page ───────────
const AJAX_REPLY = '<script type="text/javascript" charset="gbk">'
  + 'parent.document.getElementById("div_newthread").innerHTML = '
  + "'<div class=\"popupmenu_inner\">" + '您所设置的金币不能低于 5' + "</div>';"
  + "if(typeof parent.ajax_callback == 'function'){ parent.ajax_callback('" + '您所设置的金币不能低于 5' + "','','');}</script>";
assert.deepEqual(A.parseAjaxReply(AJAX_REPLY), { message: '您所设置的金币不能低于 5', url: null });
const AJAX_OK = '<script>parent.document.getElementById("div_newthread").innerHTML = "<div class=popupmenu_inner>发表成功</div>";if(typeof parent.ajax_callback == "function"){ parent.ajax_callback("发表成功","","t-123456-1-1.html");}</script>';
assert.deepEqual(A.parseAjaxReply(AJAX_OK), { message: '发表成功', url: 't-123456-1-1.html' });
assert.equal(A.parseAjaxReply('<html><body><div id="um"></div></body></html>'), null);
assert.equal(A.parseAjaxReply(''), null);
assert.equal(A.isLoginPrompt('<html>请先登录</html>'), true);
assert.equal(A.isLoginPrompt('<a href="logging.php?action=login">登录</a>'), true);
assert.equal(A.isLoginPrompt('<html><div>发表成功</div><a href="t-1-1.html">查看</a></html>'), false);
assert.equal(A.isLoginPrompt('<script>ajax_callback("对不起，您两次发表间隔少于 60 秒，请休息一下哦！")</script>'), false);

console.log('ok test-adapter');
