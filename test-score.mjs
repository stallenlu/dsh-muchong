// M3c: rate the reply that delivered the paper — only on my own thread, once.
// Run: node test-score.mjs   (offline; local fake site)
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const A = await import('./lib/adapter.mjs');
const Score = await import('./lib/score.mjs');
const Store = await import('./lib/store.mjs');

const COOKIE = 'uchome_auth=TESTONLY; uchome_sid=TESTONLY';
const UM = '<div id="um"><a href="home.php?mod=space-uid-42">zhangsan</a><a href="logging.php?action=logout">退出登录</a></div>';
const TID = '16840785';
const PID = '2';

// ── the real karma form, observed on 2026-11-28 ───────────────────────────
// GET misc.php?action=karma&fid=158&tid=...&pid=...&score=1&page=1 returns a
// full page carrying this form; its submit comes back as an AJAX frame.
const KARMA_FORM = '<html><body>' + UM
  + '<form method="post" id="karmaform_2" action="misc.php?action=karma&goto_gid=&ajaxframe_div=__karmaform_2" target="ajaxframe" onSubmit="return kama_validate(this)">'
  + '<input type="hidden" name="formhash" value="fh-karma">'
  + '<input type="text" name="score" value="5">'
  + '<input type="radio" name="help_grade" value="1">'
  + '<input type="radio" name="help_grade" value="3">'
  + '<input type="radio" name="help_grade" value="5">'
  + '<input type="text" name="kamareason" value="">'
  + '<input type="hidden" name="tid" value="' + TID + '">'
  + '<input type="hidden" name="pid" value="' + PID + '">'
  + '<input type="hidden" name="page" value="1">'
  + '<input type="hidden" name="goto_gid" value="">'
  + '<input type="hidden" name="karmasubmit" value="true">'
  + '<input type="submit" name="karmasubmit_btn" value="提 交">'
  + '</form></body></html>';

{
  const f = A.parseKarmaForm(KARMA_FORM);
  assert.equal(f.found, true, 'the karma form is found');
  assert.equal(f.pid, '2', 'the target pid comes from the form id');
  assert.deepEqual(f.helpGrades, ['1', '3', '5'], 'the three star levels are read from the radios');
  assert.deepEqual(f.fields.map((x) => x.name), ['formhash', 'tid', 'pid', 'page', 'goto_gid', 'karmasubmit']);
  assert.deepEqual(f.missing, [], 'the form carries its anti-CSRF token');
}
assert.equal(A.parseKarmaForm('<html></html>').found, false, 'a page with no form is not actionable');
{
  // The live floor carries onclick="return showkarma(158,16840785,2,2);"
  const page = '<tbody id="pid2"><input name="karma_btn_2" value="评分" onclick="return showkarma(158,16840785,2,2);"><div id="karma_2_2"></div></tbody>';
  assert.deepEqual(A.parseKarmaEntries(page), [{ fid: '158', tid: TID, pid: '2', postkey: '2' }]);
  assert.deepEqual(A.parseKarmaEntries('<html></html>'), []);
}

// ── fake site ─────────────────────────────────────────────────────────────
function threadPage(author, withKarma) {
  return '<html><body>' + UM + '<div id="threadtitle">求文献：某论文</div>'
    + '<tbody id="pid1"><div class="pls_user"><h3><a href="space-uid-42">' + author + '</a></h3></div>'
    + '<div class="pls_info">1楼 2026-11-28</div><div class="t_fsz">求助正文</div></tbody>'
    + '<tbody id="pid2"><div class="pls_user"><h3><a href="space-uid-99">Mr_hua</a></h3></div>'
    + '<div class="pls_info">2楼 2026-11-28</div><div class="t_fsz">网盘链接</div>'
    + (withKarma ? '<input name="karma_btn_2" value="评分" onclick="return showkarma(158,' + TID + ',2,2);">' : '')
    + '<div id="karma_2_2"></div></tbody></body></html>';
}
const AJAX_OK = '<script type="text/javascript" charset="gbk">'
  + 'parent.document.getElementById("__karmaform_2").innerHTML = \'<div class="popupmenu_inner">评分成功</div>\';'
  + 'if(typeof parent.ajax_callback == "function"){ parent.ajax_callback("评分成功","","");}</script>';
const AJAX_REFUSE = '<script type="text/javascript" charset="gbk">'
  + 'parent.document.getElementById("__karmaform_2").innerHTML = \'<div class="popupmenu_inner">您所设置的金币不能低于 1</div>\';'
  + 'if(typeof parent.ajax_callback == "function"){ parent.ajax_callback("您所设置的金币不能低于 1","","");}</script>';

let gets = 0;
let karmaPosts = 0;
let karmaGets = 0;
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

let threadAuthor = 'zhangsan';
let withKarma = true;
let karmaRefuse = false;
let noKarmaForm = false;

const server = createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => { chunks.push(c); });
  req.on('end', () => {
    const rawBody = Buffer.concat(chunks).toString('latin1');
    const url = new URL(req.url, 'http://x');
    const send = (page) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(page); };
    gets += 1;
    if (/^\/t-\d+/.test(url.pathname)) return send(threadPage(threadAuthor, withKarma));
    if (url.pathname === '/bbs/misc.php' && url.searchParams.get('action') === 'karma') {
      if (req.method === 'POST') {
        karmaPosts += 1;
        postedBodies.push(rawBody);
        return send(karmaRefuse ? AJAX_REFUSE : AJAX_OK);
      }
      karmaGets += 1;
      if (noKarmaForm) return send('<html><body>' + UM + '<div>评分入口已关闭</div></body></html>');
      return send(KARMA_FORM);
    }
    return send('<html><body>not found</body></html>');
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = 'http://127.0.0.1:' + server.address().port;

async function freshDir(name) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-muchong-score-' + name + '-'));
  await Store.saveCookie(dir, COOKIE);
  await Store.writeState(dir, { diagnosedAt: Date.now(), contract: { self: { username: 'zhangsan' } } });
  return dir;
}
const INPUT = { tid: TID, pid: PID, grade: '5', score: '5', reason: '多谢应助' };

try {
  // ── happy path: the exact form fields go out, and a ledger row is written ─
  {
    const dir = await freshDir('ok');
    const result = await Score.scoreHelp(dir, INPUT, { base });
    assert.equal(result.ok, true, 'the rating is accepted: ' + result.message);
    assert.equal(result.status, 'scored');
    assert.equal(karmaPosts, 1, 'exactly one POST');
    const fields = new URLSearchParams(decodeGbkBody(postedBodies[0]));
    assert.equal(fields.get('formhash'), 'fh-karma');
    assert.equal(fields.get('help_grade'), '5', 'the chosen star level is submitted');
    assert.equal(fields.get('score'), '5', 'the coin amount is submitted');
    assert.equal(fields.get('kamareason'), '多谢应助');
    assert.equal(fields.get('karmasubmit'), 'true');
    const state = await Store.readState(dir);
    assert.equal(state.scored.length, 1, 'one ledger row');
    assert.equal(state.scored[0].pid, PID);
    assert.equal(state.scored[0].grade, '5');
  }

  // ── idempotency: a second call sends nothing ─────────────────────────────
  {
    const dir = await freshDir('dup');
    const first = await Score.scoreHelp(dir, INPUT, { base });
    assert.equal(first.status, 'scored');
    const beforePosts = karmaPosts;
    const again = await Score.scoreHelp(dir, INPUT, { base });
    assert.equal(again.status, 'already_scored', 'the ledger blocks a second rating');
    assert.equal(karmaPosts, beforePosts, 'no second POST, no second coin charge');
    const state = await Store.readState(dir);
    assert.equal(state.scored.length, 1);
  }

  // ── only three star levels exist ─────────────────────────────────────────
  {
    const dir = await freshDir('grade');
    const beforePosts = karmaPosts;
    const result = await Score.scoreHelp(dir, { ...INPUT, grade: '4' }, { base });
    assert.equal(result.ok, false);
    assert.equal(result.status, 'invalid_grade', 'a level the form does not have is refused');
    assert.equal(karmaPosts, beforePosts, 'nothing is posted');
  }
  // ── coin count must be 1..5 ──────────────────────────────────────────────
  {
    const dir = await freshDir('score');
    const beforePosts = karmaPosts;
    const result = await Score.scoreHelp(dir, { ...INPUT, score: '99' }, { base });
    assert.equal(result.status, 'invalid_score');
    assert.equal(karmaPosts, beforePosts);
  }

  // ── never rate somebody else's thread ────────────────────────────────────
  {
    const dir = await freshDir('foreign');
    threadAuthor = 'someoneElse';
    const beforePosts = karmaPosts;
    try {
      const result = await Score.scoreHelp(dir, INPUT, { base });
      assert.equal(result.status, 'wrong_thread');
      assert.equal(karmaPosts, beforePosts, 'a foreign thread is never rated');
    } finally { threadAuthor = 'zhangsan'; }
  }

  // ── no rating button on that floor: refuse ───────────────────────────────
  {
    const dir = await freshDir('noentry');
    withKarma = false;
    const beforePosts = karmaPosts;
    try {
      const result = await Score.scoreHelp(dir, INPUT, { base });
      assert.equal(result.status, 'no_karma_entry');
      assert.equal(karmaPosts, beforePosts);
    } finally { withKarma = true; }
  }

  // ── the site refuses (e.g. not enough coins): report it, record nothing ──
  {
    const dir = await freshDir('refuse');
    karmaRefuse = true;
    const beforePosts = karmaPosts;
    try {
      const result = await Score.scoreHelp(dir, INPUT, { base });
      assert.equal(result.ok, false);
      assert.equal(result.status, 'failed');
      assert.match(result.message, /金币不能低于 1/);
      assert.equal(karmaPosts - beforePosts, 1, 'the site did see the post');
      const state = await Store.readState(dir);
      assert.equal(state.scored.length, 0, 'a refusal is never recorded, so a retry is safe');
    } finally { karmaRefuse = false; }
  }

  // ── a vanished form is a structural change, not a silent success ─────────
  {
    const dir = await freshDir('drift');
    noKarmaForm = true;
    const beforePosts = karmaPosts;
    try {
      const result = await Score.scoreHelp(dir, INPUT, { base });
      assert.equal(result.status, 'site_changed');
      assert.equal(karmaPosts, beforePosts);
    } finally { noKarmaForm = false; }
  }

  // ── no diagnosis: refuse before any request ──────────────────────────────
  {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-muchong-score-nodiag-'));
    await Store.saveCookie(dir, COOKIE);
    const beforeGets = gets;
    const result = await Score.scoreHelp(dir, INPUT, { base });
    assert.equal(result.status, 'not_diagnosed');
    assert.equal(gets, beforeGets, 'no request before the diagnosis gate');
  }
} finally {
  server.close();
}

console.log('ok test-score');
