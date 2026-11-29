// M3a: reply polling and idempotent attachment download.
// The guards that matter are the request counters: a refusal must produce zero
// attachment requests, and a second download must produce zero new ones.
// Run: node test-assist.mjs   (offline; local fake site)
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const A = await import('./lib/assist.mjs');
const Store = await import('./lib/store.mjs');

const COOKIE = 'uchome_auth=TESTONLYDEADBEEF; uchome_sid=TESTONLYSID';
const TID = '15060481';
const PDF_ONE = Buffer.from('%PDF-1.4 one', 'latin1');
const PDF_TWO = Buffer.from('%PDF-1.4 two', 'latin1');

const UM = '<div id="um"><a href="home.php?mod=space-uid-42">zhangsan</a><a href="logging.php?action=logout">退出登录</a></div>';
// A netdisk answer: the board's normal delivery. Toggle `linkAnswer` to render one
// floor that carries a pan.baidu link and an 提取码 instead of any attachment.
let linkAnswer = null;
function linkReplyHtml() {
  if (!linkAnswer) return '';
  // Both floors are pid tbodies: the live board has no div.post at all, and mixing
  // the two shapes on one page would make postSegments pick only one of them.
  return '<tbody id="pid1"><tr class="pls_mind"><td class="pls_mind">'
    + '<div class="pls_user" id="_avatar1"><h3><a href="space.php?uid=42">' + linkAnswer.owner + '</a></h3></div>'
    + '<div class="pls_info"><em class="xmc_c9">2026-11-27 08:24:35</em></div>'
    + '</td><td class="plc_mind"><div class="plc_Con"><div class="t_fsz">本人求助内容</div></div>'
    + '<div class="plc_foot">1楼</div></td></tr></tbody>'
    + '<tbody id="pid9"><tr class="pls_mind"><td class="pls_mind">'
    + '<div class="pls_user" id="_avatar9"><h3><a href="space.php?uid=99">' + linkAnswer.author + '</a></h3></div>'
    + '<div class="pls_info"><em class="xmc_c9">2026-11-27 08:31:02</em></div>'
    + '</td><td class="plc_mind"><div class="plc_Con"><div class="t_fsz">'
    + '通过网盘分享的文件：paper.pdf 链接: ' + linkAnswer.url + ' 提取码: ' + linkAnswer.code
    + '</div></div><div class="plc_foot">9楼</div></td></tr></tbody>';
}
function threadPage(author, attachments) {
  const posts = attachments.map(function (att) {
    return '<div class="post" id="post_' + att.floor + '">'
      + '<div class="authi"><a href="space-uid-' + att.uid + '">' + att.author + '</a></div>'
      + '<div class="t_f">应助见附件</div>'
      + '<a href="forum.php?mod=attachment&aid=' + att.aid + '">' + att.name + '</a> (' + att.size + ')'
      + '</div>';
  }).join('');
  return '<html><body>' + UM + '<div id="threadtitle">求文献：某综述</div>'
    + '<div class="post" id="post_1"><div class="authi"><a href="space-uid-42">' + author + '</a></div>'
    + '<div class="t_f">本人求助内容</div></div>' + posts + linkReplyHtml() + '</body></html>';
}

const ATTACHMENTS = [
  { floor: 2, uid: 7, author: 'lisi', aid: 'abc+1', name: 'paper-one.pdf', size: '1.2 MB' },
  { floor: 3, uid: 8, author: 'wangwu', aid: 'def+2', name: 'paper-two.pdf', size: '0.4 MB' },
];

let threadGets = 0;
let attachmentGets = 0;
let threadAuthor = 'zhangsan';
let missingAid = null;
let bigAid = null;
const BIG_BYTES = Buffer.alloc(10 * 1024 * 1024, 0x41); // 10 MB: over the 8 MB default
const attachmentPaths = [];

const server = createServer(function (req, res) {
  const url = new URL(req.url, 'http://x');
  if (url.searchParams.get('mod') === 'attachment') {
    attachmentGets += 1;
    const aid = url.searchParams.get('aid');
    attachmentPaths.push(req.url);
    if (aid === missingAid) { res.writeHead(404, { 'content-type': 'text/html' }); res.end('not found'); return; }
    if (aid === bigAid) {
      res.writeHead(200, { 'content-type': 'application/pdf', 'content-length': String(BIG_BYTES.length) });
      res.end(BIG_BYTES);
      return;
    }
    const bytes = aid === 'abc+1' ? PDF_ONE : PDF_TWO;
    res.writeHead(200, { 'content-type': 'application/pdf', 'content-length': String(bytes.length) });
    res.end(bytes);
    return;
  }
  threadGets += 1;
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(threadPage(threadAuthor, ATTACHMENTS));
});
await new Promise(function (r) { server.listen(0, '127.0.0.1', r); });
const base = 'http://127.0.0.1:' + server.address().port;

async function freshDir(tag) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-muchong-' + tag + '-'));
  await Store.saveCookie(dir, COOKIE);
  await Store.writeState(dir, { diagnosedAt: Date.now(), contract: { self: { username: 'zhangsan' } } });
  return dir;
}

try {
  // ── list: two attachments nobody has downloaded yet ──────────────────
  {
    const dir = await freshDir('assist-list');
    const result = await A.listReplies(dir, TID, { base });
    assert.equal(result.ok, true);
    assert.equal(result.tid, TID);
    assert.equal(result.replies.length, 3, 'the original post plus two answers');
    assert.equal(result.newAttachments.length, 2);
    assert.deepEqual(result.newAttachments.map(function (x) { return x.aid; }), ['abc+1', 'def+2']);
    assert.equal(result.newAttachments[0].name, 'paper-one.pdf');
    assert.ok(!JSON.stringify(result).includes('TESTONLYDEADBEEF'), 'the cookie never appears');
  }

  // ── download: bytes land on disk, ledger remembers them ───────────────
  {
    const dir = await freshDir('assist-dl');
    const outDir = join(dir, 'out');
    const before = attachmentGets;
    const result = await A.downloadAttachments(dir, { tid: TID, outDir }, { base });

    assert.equal(result.ok, true);
    assert.equal(result.status, 'downloaded');
    assert.equal(result.files.length, 2);
    assert.equal(attachmentGets - before, 2, 'one request per attachment, no retries');

    const first = await readFile(result.files[0].path);
    assert.deepEqual(first, PDF_ONE);
    const second = await readFile(result.files[1].path);
    assert.deepEqual(second, PDF_TWO);

    const state = await Store.readState(dir);
    assert.equal(state.downloaded.length, 2);
    assert.equal(state.downloaded[0].aid, 'abc+1');
    assert.equal(state.downloaded[0].tid, TID);

    // second download of the same aids: nothing new, zero requests
    const again = await A.downloadAttachments(dir, { tid: TID, outDir }, { base });
    assert.equal(again.ok, true);
    assert.equal(again.status, 'already_downloaded');
    assert.equal(attachmentGets - before, 2, 'a repeat must not re-download');

    // and the listing now reports no new attachments
    const listed = await A.listReplies(dir, TID, { base });
    assert.equal(listed.newAttachments.length, 0);

    const files = await readdir(outDir);
    assert.equal(files.length, 2, 'the second run adds no duplicate file');
  }

  // ── two callers at once: no duplicate file, no duplicate ledger row ────
  // The tool is not concurrency-safe, but the poll loop has its own timer, so
  // a manual download can overlap a tick. Two passes must not produce
  // paper (2).pdf plus two ledger rows for the same aid.
  {
    const dir = await freshDir('assist-race');
    const outDir = join(dir, 'out');
    const [a, b] = await Promise.all([
      A.downloadAttachments(dir, { tid: TID, outDir }, { base }),
      A.downloadAttachments(dir, { tid: TID, outDir }, { base }),
    ]);
    assert.ok(a.files.length + b.files.length <= 2, 'the two passes do not both download everything');
    const state = await Store.readState(dir);
    const aids = state.downloaded.map(function (x) { return x.aid; });
    assert.equal(new Set(aids).size, aids.length, 'no attachment is recorded twice: ' + JSON.stringify(aids));
    const files = await readdir(outDir);
    assert.equal(files.length, new Set(files).size);
    assert.equal(files.length, aids.length, 'one file per recorded attachment');
  }

  // ── a >8MB scan: the attachment path must allow big PDFs ───────────────
  // A scanned paper is routinely larger than the transport default. Failing
  // it as `network` would look like an outage and hide the real cause.
  {
    const dir = await freshDir('assist-big');
    bigAid = 'abc+1';
    try {
      const result = await A.downloadAttachments(dir, { tid: TID, outDir: join(dir, 'out') }, { base });
      assert.ok(result.files.some(function (f) { return f.bytes === BIG_BYTES.length; }), 'the 10 MB attachment lands: ' + JSON.stringify(result.files.map(function (f) { return f.bytes; })));
    } finally {
      bigAid = null;
    }
  }

  // ── an oversized attachment is a size problem, not an outage ───────────
  {
    const dir = await freshDir('assist-oversize');
    const result = await A.downloadAttachments(dir, { tid: TID, outDir: join(dir, 'out') }, { base, maxBytes: 4 });
    assert.equal(result.ok, false);
    assert.equal(result.status, 'failed', 'a too-large attachment is not a network failure');
    assert.match(result.message, /上限|过大|尺寸/, 'the message names the size limit: ' + result.message);
  }

  // ── not my thread: refused before any attachment request ──────────────
  {
    const dir = await freshDir('assist-wrong');
    threadAuthor = 'someoneelse';
    const before = attachmentGets;
    const result = await A.downloadAttachments(dir, { tid: TID, outDir: join(dir, 'out') }, { base });

    assert.equal(result.ok, false);
    assert.equal(result.status, 'wrong_thread');
    assert.equal(attachmentGets, before, 'a foreign thread must not fetch attachments');
    threadAuthor = 'zhangsan';
  }

  // ── one attachment 404: the other still lands, ledger stays honest ────
  {
    const dir = await freshDir('assist-404');
    missingAid = 'def+2';
    const result = await A.downloadAttachments(dir, { tid: TID, outDir: join(dir, 'out') }, { base });
    missingAid = null;

    assert.equal(result.ok, false);
    assert.equal(result.status, 'partial');
    assert.equal(result.files.length, 1);

    const state = await Store.readState(dir);
    assert.equal(state.downloaded.length, 1, 'a failed attachment is never recorded');
    assert.equal(state.downloaded[0].aid, 'abc+1');
  }

  // ── a netdisk answer without credentials: listed honestly, not faked ───
  // The literature board delivers through 网盘 links in the reply body, not
  // forum attachments. The plugin must surface the link and refuse to pretend a
  // file landed — writing it into the download ledger would break the close gate.
  {
    const dir = await freshDir('assist-link');
    linkAnswer = { owner: 'zhangsan', author: 'yangweishan', url: 'https://pan.baidu.com/s/1q8hX0tvk4_uPW9X3Hkt9uQ?pwd=k8ty', code: 'k8ty' };
    try {
      const listed = await A.listReplies(dir, TID, { base });
      assert.equal(listed.deliveries.length, 1, 'the netdisk link is reported: ' + JSON.stringify(listed.deliveries));
      assert.equal(listed.deliveries[0].url, linkAnswer.url);
      assert.equal(listed.deliveries[0].code, 'k8ty');
      assert.match(listed.message, /网盘/, 'the message explains where the paper is: ' + listed.message);

      const outDir = join(dir, 'out');
      const beforeAtt = attachmentGets;
      const result = await A.listReplies(dir, TID, { base });
      assert.equal(result.deliveries.length, 1);
      assert.equal(attachmentGets, beforeAtt, 'listing never fetches anything');

      const down = await A.downloadAttachments(dir, { tid: TID, outDir, credPath: join(dir, 'none.key') }, { base });
      assert.equal(down.status, 'link_only');
      assert.equal(down.files.length, 0, 'a netdisk link is not a downloaded file');
      assert.equal(down.deliveries[0].url, linkAnswer.url);

      const state = await Store.readState(dir);
      assert.equal(state.downloaded.length, 0, 'a link is never written into the download ledger');
    } finally {
      linkAnswer = null;
    }
  }

  // ── no diagnosis: zero requests of any kind ───────────────────────────
  {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-muchong-assist-nodiag-'));
    await Store.saveCookie(dir, COOKIE);
    const beforeThread = threadGets;
    const beforeAtt = attachmentGets;
    const result = await A.listReplies(dir, TID, { base });
    assert.equal(result.ok, false);
    assert.equal(result.status, 'not_diagnosed');
    assert.equal(threadGets, beforeThread, 'the gate sits in front of the network');
    assert.equal(attachmentGets, beforeAtt);
  }
} finally {
  server.close();
}

console.log('ok test-assist');
