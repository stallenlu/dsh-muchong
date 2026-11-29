// C1: diagnostics must describe the enabled netdisk + rating capabilities.
// Run: node test-diag-ux.mjs   (offline; fake site)
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const D = await import('./lib/diagnose.mjs');
const Store = await import('./lib/store.mjs');

const NAV = '<dt class="xmc_fnav">stallenlu<em></em></dt>';
const PAGE = '<html><body>' + NAV
  + '<form action="memcp.php?action=getcredit" method="post"><input type="hidden" name="formhash" value="fh-checkin">'
  + '<label><input type="radio" name="getmode" value="1" checked>红包</label><button type="submit" name="creditsubmit" value="1">领取</button></form>'
  + '<a href="t-16840785-1-1.html">求文献</a>'
  + '<form id="postform" action="post.php?action=newthread&fid=158&topicsubmit=yes" method="post"><input type="hidden" name="formhash" value="fh-post"></form>'
  + '<div id="threadtitle">求文献：Carbon diffusion</div>'
  + '<div class="post" id="post_1"><div class="authi"><a href="space-uid-933428">stallenlu</a></div><div class="t_f">求文献</div></div>'
  + '<div class="post" id="post_2"><div class="authi"><a href="space-uid-999">Mr_hua</a></div><div class="t_f">'
  + '通过网盘分享的文件：paper.pdf 链接: https://pan.baidu.com/s/1TOKEN123456789?pwd=d287 提取码: d287</div></div>'
  + '<input name="karma_btn_2" value="评分" onclick="showkarma(158,16840785,2,2)">'
  + '</body></html>';

const server = createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(PAGE);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = 'http://127.0.0.1:' + server.address().port;
const dir = await mkdtemp(join(tmpdir(), 'dsh-muchong-diagux-'));

try {
  await Store.saveCookie(dir, 'uchome_auth=TESTONLY; uchome_sid=TESTONLY');
  await Store.writeState(dir, { published: [{ tid: '16840785', title: '求文献：Carbon diffusion' }] });
  const result = await D.diagnose(dir, { base });
  const row = result.sections.find((s) => s.key === 'thread');
  assert.ok(row, 'the self-thread section is present');
  assert.ok(!/站点没有可自动化的结帖入口/.test(row.note), 'stale no-close-entry claim removed: ' + row.note);
  assert.ok(/可以代下|自动代下|由插件代下/.test(row.note), 'the note names enabled netdisk download: ' + row.note);
  assert.ok(/评分/.test(row.note), 'the note names the rating entry that exists: ' + row.note);
} finally {
  server.close();
}
console.log('ok test-diag-ux');
