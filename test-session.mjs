// Logged-in transport with one failure taxonomy shared by every tool.
// Run: node test-session.mjs   (offline; local fake site, no real muchong traffic)
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const S = await import('./lib/session.mjs');
const Store = await import('./lib/store.mjs');

const COOKIE = 'uchome_auth=TESTONLYDEADBEEF; uchome_sid=TESTONLYSID';
const MARKER = 'MARKER_OK';
const LOGGED_IN_PAGE = '<html><body><div id="um"><a href="home.php?mod=space-uid-42">zhangsan</a><a href="logging.php?action=logout">退出登录</a></div><p>' + MARKER + '</p></body></html>';
const LOGGED_OUT_PAGE = '<html><body><form><input type="password" name="password"></form><p>请先登录</p></body></html>';

let hits = 0;
let last = null;
const server = createServer((req, res) => {
  hits += 1;
  const chunks = [];
  req.on('data', (c) => { chunks.push(c); });
  req.on('end', () => {
    const body = Buffer.concat(chunks);
    const raw = body.toString('latin1');
    last = { method: req.method, url: req.url, headers: req.headers, body: raw };
    if (req.url === '/ok') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(LOGGED_IN_PAGE);
    } else if (req.url === '/out') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(LOGGED_OUT_PAGE);
    } else if (req.url === '/boom') {
      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('server exploded');
    } else if (req.url === '/post') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(LOGGED_IN_PAGE);
    } else {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('nope');
    }
  });
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = 'http://127.0.0.1:' + server.address().port;

// A second origin standing in for `attacker.example`. Anything that reaches it
// with our cookie is a credential leak (review Critical 1).
const foreignHits = [];
const foreign = createServer((req, res) => {
  foreignHits.push({ url: req.url, cookie: req.headers.cookie ?? null });
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(LOGGED_IN_PAGE);
});
await new Promise((resolve) => foreign.listen(0, '127.0.0.1', resolve));
const foreignOrigin = 'http://127.0.0.1:' + foreign.address().port;

async function catchErr(fn) {
  try { await fn(); } catch (err) { return err; }
  throw new Error('expected the call to throw, but it resolved');
}

try {
  // The site's real origin, not the fake base.
  assert.equal(S.BASE, 'https://muchong.com');
  // One origin only: the app template host is not a page this plugin reads.
  assert.equal(S.MAPI_BASE, undefined, 'the app template host must not come back');
  assert.equal(typeof S.MuchongError, 'function');

  const dir = await mkdtemp(join(tmpdir(), 'dsh-muchong-session-'));
  const empty = await mkdtemp(join(tmpdir(), 'dsh-muchong-session-empty-'));
  await Store.saveCookie(dir, COOKIE);

  // ── no cookie means not_logged_in and ZERO network traffic ──────────────
  {
    const before = hits;
    const err = await catchErr(() => S.loggedInFetch(empty, S.BASE + '/ok', { base }));
    assert.equal(hits, before, 'a missing cookie must not touch the network');
    assert.ok(err instanceof S.MuchongError, 'throws MuchongError, got ' + err);
    assert.equal(err.status, 'not_logged_in');
    assert.match(err.message, /重新导入/);
  }

  // ── a logged-in page comes back decoded with the cookie attached ───────
  {
    const page = await S.loggedInFetch(dir, S.BASE + '/ok', { base });
    assert.equal(page.status, 200);
    assert.equal(typeof page.html, 'string');
    assert.ok(page.html.includes(MARKER), 'the html is returned, not a Buffer');
    assert.ok(last.headers.cookie.includes('TESTONLYDEADBEEF'), 'the stored cookie is sent');
    assert.ok(String(last.headers['user-agent']).includes('Mozilla'), 'a browser UA is sent');
  }

  // ── a logged-out page is not_logged_in with the fixed wording ──────────
  {
    const err = await catchErr(() => S.loggedInFetch(dir, S.BASE + '/out', { base }));
    assert.equal(err.status, 'not_logged_in');
    assert.equal(err.message, '小木虫登录已失效：Cookie 过期或未导入，请在本机面板重新导入');
  }

  // ── 5xx and connection failures are both network ───────────────────────
  {
    const err = await catchErr(() => S.loggedInFetch(dir, S.BASE + '/boom', { base }));
    assert.equal(err.status, 'network');
    assert.match(err.message, /500/);
  }
  {
    const err = await catchErr(() => S.loggedInFetch(dir, S.BASE + '/ok', { base: 'http://127.0.0.1:1' }));
    assert.equal(err.status, 'network');
  }

  // ── formPost: form encoding, field order, referer ──────────────────────
  {
    const page = await S.formPost(dir, S.BASE + '/post', {
      base,
      referer: S.BASE + '/f-158-1',
      fields: [['formhash', 'abc123'], ['subject', '求一篇文献'], ['message', '正文'], ['topicsubmit', 'yes']],
    });
    assert.equal(page.status, 200);
    assert.equal(last.method, 'POST');
    assert.match(String(last.headers['content-type']), /^application\/x-www-form-urlencoded/);
    assert.equal(last.body, 'formhash=abc123&subject=' + '%C7%F3%D2%BB%C6%AA%CE%C4%CF%D7' + '&message=' + '%D5%FD%CE%C4' + '&topicsubmit=yes', 'fields keep their form order');

    // Chinese form values must be percent-encoded in GBK: Discuz decodes the
    // urlencoded body as GBK, so UTF-8 bytes show up as mojibake in the reply.
    {
      await S.formPost(dir, S.BASE + '/post', { base, fields: [['kamareason', '多谢应助']] });
      const gbk = Uint8Array.from([0xb6, 0xe0, 0xd0, 0xbb, 0xd3, 0xa6, 0xd6, 0xfa]);
      const expected = Array.from(gbk, (b) => '%' + b.toString(16).toUpperCase().padStart(2, '0')).join('');
      assert.equal(last.body, 'kamareason=' + expected, 'Chinese fields are encoded as GBK bytes, not UTF-8');
    }
    assert.equal(last.headers.referer, undefined, 'a form post without referer sends none');
  }
  {
    const err = await catchErr(() => S.formPost(empty, S.BASE + '/post', { base, fields: [['a', '1']] }));
    assert.equal(err.status, 'not_logged_in', 'formPost needs a cookie too');
  }

  // ── the site guard: only muchong hosts may carry the cookie ───────────
  {
    assert.equal(S.isSiteUrl(S.BASE + '/t-1-1'), true, 'the site itself is allowed');
    assert.equal(S.isSiteUrl('https://mapi.xmcimg.com/bbs/memcp.php'), false, 'the app template host is not a page we read');
    assert.equal(S.isSiteUrl('https://www.muchong.com/bbs/memcp.php?action=getcredit'), true, 'www is the same site');
    assert.equal(S.isSiteUrl('http://muchong.com/t-1-1'), false, 'plain http is not the site');
    assert.equal(S.isSiteUrl('https://muchong.com.evil.example/t-1-1'), false, 'a look-alike host is not the site');
    assert.equal(S.isSiteUrl('https://evil.example/'), false);
    assert.equal(S.isSiteUrl('not a url'), false);
    assert.equal(S.isSiteUrl(null), false);
  }

  // ── ...and a foreign URL is refused BEFORE any request, cookie in hand ──
  {
    const before = foreignHits.length;
    const err = await catchErr(() => S.loggedInFetch(dir, foreignOrigin + '/steal'));
    assert.equal(err.status, 'site_changed', 'a foreign host is a site change, not a network error');
    assert.match(err.message, /站外|不是小木虫|域名/);
    assert.equal(foreignHits.length, before, 'the foreign host is never contacted');
  }
  {
    const before = foreignHits.length;
    const err = await catchErr(() => S.formPost(dir, foreignOrigin + '/post', { fields: [['a', '1']] }));
    assert.equal(err.status, 'site_changed');
    assert.equal(foreignHits.length, before, 'formPost also refuses before the network');
  }

  // ── classify flattens anything into {status, message} ──────────────────
  {
    assert.deepEqual(S.classify(new S.MuchongError('site_changed', '版式变了')), { status: 'site_changed', message: '版式变了' });
    assert.deepEqual(S.classify(new Error('boom')), { status: 'failed', message: 'boom' });
    assert.equal(S.classify(null).status, 'failed');
    assert.equal(S.classify('weird').status, 'failed');
  }
} finally {
  await new Promise((resolve) => server.close(resolve));
  await new Promise((resolve) => foreign.close(resolve));
}

console.log('ok test-session');
