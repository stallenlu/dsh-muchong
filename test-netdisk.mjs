// M4: netdisk (pan.baidu.com) delivery — parse link, verify, list, sign, ranged download.
// Offline fake site mirrors the real protocol; no credential ever leaves the fixture.
// Run: node test-netdisk.mjs
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const N = await import('./lib/netdisk.mjs');
const Store = await import('./lib/store.mjs');

const CREDS = { BDUSS: 'TESTBDUSS', STOKEN: 'TESTSTOKEN', BAIDUID: 'TESTBAIDUID:FG=1' };

// The encrypted store written by the panel wins over the legacy plaintext file.
{
  const d = await mkdtemp(join(tmpdir(), 'dsh-muchong-bdstore-'));
  await Store.saveBaiduCredentials(d, CREDS);
  assert.deepEqual(await N.loadBaiduCredentials(d), CREDS, 'bduss.bin is preferred');
}
let shareFileName = '/LH/fixture.pdf';
let injectedLookup = null;
const FILE_BYTES = Buffer.from('%PDF-1.7 netdisk fixture!', 'latin1');
const LINK = 'https://pan.baidu.com/s/1TOKEN123456789?pwd=d287';

let apiBase = '';
let verifyCnt = 0, listCnt = 0, dlCnt = 0, dlRanges = [];
let errnoMode = 'ok';
const SHARE_PAGE = '<html>locals.set({shareid:"48941188575", share_uk:"3684423742", uk:"101078699"});</html>';

function json(res, obj, extraHeaders) {
  res.writeHead(200, { 'content-type': 'application/json', ...(extraHeaders || {}) });
  res.end(JSON.stringify(obj));
}
const server = createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const chunks = [];
  req.on('data', (d) => chunks.push(d));
  req.on('end', () => {
    const body = Buffer.concat(chunks).toString('utf8');
    if (errnoMode !== 'ok') {
      // simulate a rejected verify for the failure test
      if (u.pathname === '/share/verify') return json(res, { errno: 12345 });
    }
    if (u.pathname.startsWith('/s/')) {
      res.writeHead(302, { location: '/share/init?surl=TOKEN123456789&pwd=d287' });
      return res.end();
    }
    if (u.pathname === '/share/init') {
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end(SHARE_PAGE);
    }
    if (u.pathname === '/share/verify') {
      verifyCnt += 1;
      assert.ok(u.searchParams.get('surl') === 'TOKEN123456789', 'verify strips leading 1 from surl');
      assert.ok(body.includes('pwd=d287'), 'verify posts the code');
      return json(res, { errno: 0, randsk: 'RANDSK50' }, { 'set-cookie': 'BDCLND=RANDSK50; path=/' });
    }
    if (u.pathname === '/share/list') {
      listCnt += 1;
      assert.ok(u.searchParams.get('shareid') === '48941188575');
      assert.ok(u.searchParams.get('uk') === '3684423742', 'list uses share_uk, not own uk');
      return json(res, { errno: 0, list: [{ fs_id: '159360847598660', path: shareFileName, size: String(FILE_BYTES.length), isdir: '0' }] });
    }
    if (u.pathname === '/share/tplconfig') {
      assert.ok(u.searchParams.get('surl') === '1TOKEN123456789', 'tplconfig keeps leading 1');
      // Real pan.baidu.com nests sign/timestamp under data (verified 2026-11-29).
      return json(res, { errno: 0, data: { sign: 'SIGN', timestamp: 1795914321 }, show_msg: 'success' });
    }
    if (u.pathname === '/api/sharedownload') {
      assert.ok(body.includes('clienttype') === false, 'clienttype is a query param');
      assert.ok(u.searchParams.get('clienttype') === '0', 'sharedownload forces clienttype=0');
      assert.ok(body.includes('fid_list'), 'fid_list is posted');
      assert.ok(u.searchParams.get('sign') === 'SIGN', 'sharedownload uses nested sign from data');
      assert.ok(u.searchParams.get('timestamp') === '1795914321', 'sharedownload uses nested timestamp');
      return json(res, { errno: 0, list: [{ dlink: apiBase + '/dl' }] });
    }
    if (u.pathname === '/dl') {
      dlCnt += 1;
      const range = req.headers.range;
      dlRanges.push(range);
      assert.ok(!!range, 'dlink is fetched with a Range header');
      const m = /bytes=(\d+)-(\d+)/.exec(range);
      const s = Number(m[1]), e = Number(m[2]);
      const part = FILE_BYTES.subarray(s, e + 1);
      res.writeHead(206, { 'content-type': 'application/pdf', 'content-range': 'bytes ' + s + '-' + e + '/' + FILE_BYTES.length });
      return res.end(part);
    }
    res.writeHead(404); res.end('no');
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
apiBase = 'http://127.0.0.1:' + server.address().port;

try {
  // ── link parsing ────────────────────────────────────────────────────
  {
    const p = N.parseBaiduLink('通过网盘分享：' + LINK + ' 提取码：d287');
    assert.ok(p, 'link is recognised');
    assert.equal(p.surl, 'TOKEN123456789');
    assert.equal(p.code, 'd287');
    assert.equal(N.parseBaiduLink('no link here'), null);
  }
  // ── happy path: full protocol, chunked download, file on disk ───────
  {
    const dir = await mkdtemp(join(tmpdir(), 'nd-happy-'));
    const outDir = join(dir, 'out');
    const r = await N.downloadBaiduLink(dir, LINK, { credentials: CREDS, apiBase, outDir, chunkSize: 8 });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.status, 'downloaded', JSON.stringify(r));
    assert.equal(r.files.length, 1);
    assert.deepEqual(await readFile(r.files[0].path), FILE_BYTES, 'chunks reassemble byte-for-byte');
    assert.equal(verifyCnt, 1);
    assert.equal(listCnt, 1);
    assert.equal(dlCnt, 4, '25 bytes / 8-byte chunks = 4 ranged requests');
    assert.ok(dlRanges.includes('bytes=0-7'));
    assert.ok(dlRanges.includes('bytes=16-23'));
    // repeat: no re-download when ledger says the file landed
    const again = await N.downloadBaiduLink(dir, LINK, { credentials: CREDS, apiBase, outDir, chunkSize: 8 });
    assert.equal(again.status, 'already_downloaded');
    assert.equal(dlCnt, 4, 'zero extra dlink requests on repeat');
  }
  // ── friendly, dsh-scihub-style file name ────────────────────────────
  {
    const fields = { authors: 'Siyuan Wei, Jinliang Du', year: '2027', title: 'Carbon diffusion drives BCC/FCC interface migration' };
    const expected = 'Wei (2027) Carbon diffusion drives BCC FCC interface migration.pdf';
    assert.equal(N.friendlyFileName('1-s2.0-S1359645426010724-main.pdf', fields), expected);
    assert.equal(N.friendlyFileName('plain-name.pdf', null), 'plain-name.pdf');

    shareFileName = '/LH/1-s2.0-S1359645426010724-main.pdf';
    injectedLookup = async (ref) => {
      assert.equal(ref, 'S1359645426010724', 'lookup receives the PII extracted from the share name');
      return { ok: true, fields };
    };
    try {
      const dir = await mkdtemp(join(tmpdir(), 'nd-name-'));
      const outDir = join(dir, 'out');
      const r = await N.downloadBaiduLink(dir, LINK, { credentials: CREDS, apiBase, outDir, chunkSize: 8, lookup: injectedLookup });
      assert.equal(r.status, 'downloaded', JSON.stringify(r));
      assert.equal(r.files[0].name, expected, 'the landed file is named for humans');
    } finally { shareFileName = '/LH/fixture.pdf'; injectedLookup = null; }
  }
  // ── missing credentials ─────────────────────────────────────────────
  {
    const dir = await mkdtemp(join(tmpdir(), 'nd-nocred-'));
    const r = await N.downloadBaiduLink(dir, LINK, { apiBase, credentials: null, credPath: join(dir, 'none.key') });
    assert.equal(r.ok, false);
    assert.equal(r.status, 'not_configured');
    assert.match(r.message, /bduss.key/);
  }
  // ── site rejects verify ─────────────────────────────────────────────
  {
    errnoMode = 'bad';
    try {
      const dir = await mkdtemp(join(tmpdir(), 'nd-reject-'));
      const r = await N.downloadBaiduLink(dir, LINK, { credentials: CREDS, apiBase, outDir: dir });
      assert.equal(r.ok, false);
      assert.equal(r.status, 'failed');
    } finally { errnoMode = 'ok'; }
  }
  console.log('ok netdisk (offline fake site)');
} finally {
  await new Promise((r) => server.close(r));
}
