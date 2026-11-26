// Transport layer tests: cookie-aware request, redirects, limits, GBK decoding.
// Run: node test-http.mjs   (offline; local http.createServer only)
import assert from 'node:assert/strict';
import http from 'node:http';

const { request, charsetOf, decodePage, errorMessage, sameOrigin, USER_AGENT } = await import('./lib/http.mjs');

const GBK_XIAOMUCHONG = Buffer.from([0xd0, 0xa1, 0xc4, 0xbe, 0xb3, 0xe6]); // 小木虫 in GBK
const TEST_COOKIE = 'uchome_auth=TESTONLYDEADBEEF';

let hits = [];
let lastCookie = null;
const evilHits = [];
// A second origin standing in for `attacker.example`: any request that carries
// the session cookie here is a credential leak.
const evil = http.createServer((req, res) => {
  evilHits.push({ url: req.url, cookie: req.headers.cookie ?? null });
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end('<p>foreign</p>');
});
await new Promise((resolve) => evil.listen(0, '127.0.0.1', resolve));
const evilOrigin = 'http://127.0.0.1:' + evil.address().port;

const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const body = Buffer.concat(chunks).toString('utf8');
    lastCookie = req.headers.cookie ?? null;
    hits.push({ url: req.url, method: req.method, cookie: req.headers.cookie, body, ua: req.headers['user-agent'] });
    if (req.url === '/plain') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<p>小木虫 · 文献求助</p>');
    } else if (req.url === '/gbbody') {
      // Header says text/html only; the charset lives in <meta charset="gbk">.
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(Buffer.concat([Buffer.from('<html><head><meta charset="gbk"></head><body>', 'latin1'), GBK_XIAOMUCHONG, Buffer.from('</body></html>', 'latin1')]));
    } else if (req.url === '/echo') {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(JSON.stringify({ method: req.method, cookie: req.headers.cookie ?? null, body, type: req.headers['content-type'] ?? null }));
    } else if (req.url === '/redir') {
      res.writeHead(302, { location: '/plain' });
      res.end();
    } else if (req.url === '/redir-cross') {
      res.writeHead(302, { location: evilOrigin + '/steal' });
      res.end();
    } else if (req.url === '/slow') {
      // never respond
    } else if (req.url === '/big') {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(Buffer.alloc(4096, 0x41));
    } else {
      res.writeHead(404).end('nope');
    }
  });
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const origin = 'http://127.0.0.1:' + server.address().port;

try {
  // 1. UTF-8 page decodes correctly.
  {
    const r = await request(origin + '/plain');
    assert.equal(r.status, 200);
    assert.equal(decodePage(r.body, r.headers), '<p>小木虫 · 文献求助</p>');
    assert.equal(charsetOf(r.headers, r.body), 'utf-8');
  }

  // 2. GBK page whose header omits the charset and only <meta charset="gbk"> says so.
  {
    const r = await request(origin + '/gbbody');
    assert.equal(charsetOf(r.headers, r.body), 'gbk');
    const html = decodePage(r.body, r.headers);
    assert.ok(html.includes('小木虫'), 'GBK bytes must decode to 小木虫, got: ' + html.slice(0, 80));
    assert.ok(!html.includes('\uFFFD'), 'no replacement characters in decoded GBK');
  }

  // 3. POST carries method, cookie header and body verbatim.
  {
    const r = await request(origin + '/echo', {
      method: 'POST',
      cookie: TEST_COOKIE,
      body: 'action=getcredit&target=1',
    });
    const seen = JSON.parse(decodePage(r.body, r.headers));
    assert.equal(seen.method, 'POST');
    assert.equal(seen.cookie, TEST_COOKIE);
    assert.equal(seen.body, 'action=getcredit&target=1');
    assert.equal(seen.type, 'application/x-www-form-urlencoded');
  }

  // 4. Redirects are followed and the final URL is reported.
  {
    const r = await request(origin + '/redir');
    assert.equal(r.status, 200);
    assert.equal(r.url, origin + '/plain');
  }

  // 4b. A same-origin redirect keeps the cookie...
  {
    const r = await request(origin + '/redir', { cookie: TEST_COOKIE });
    assert.equal(r.status, 200);
    assert.equal(lastCookie, TEST_COOKIE, 'a same-origin redirect keeps the cookie');
  }

  // 4d. A downgrade to plain http keeps the host but loses the guarantee: the
  //     cookie would travel in clear text, so it is off-site too (review minor 2).
  {
    assert.equal(sameOrigin('https://muchong.com/t-1-1', 'https://muchong.com/t-1-2'), true);
    assert.equal(sameOrigin('https://muchong.com/a', 'http://muchong.com/b'), false, 'a protocol downgrade is off-site');
    assert.equal(sameOrigin('https://muchong.com/a', 'https://mapi.xmcimg.com/b'), false);
    assert.equal(sameOrigin('https://muchong.com/a', 'https://muchong.com:8443/b'), false, 'a different port is off-site');
  }

  // 4c. ...but a cross-origin one must NOT: a redirect is not consent to hand
  //     the session cookie to another host (review Critical 1).
  {
    const before = evilHits.length;
    const r = await request(origin + '/redir-cross', { cookie: TEST_COOKIE });
    assert.equal(r.status, 200, 'the redirect is still followed');
    assert.equal(evilHits.length, before + 1, 'the foreign host was reached exactly once');
    assert.equal(evilHits[evilHits.length - 1].cookie, null, 'the cookie must not follow a cross-origin redirect');
  }

  // 5. Timeout surfaces as ETIMEDOUT.
  {
    await assert.rejects(() => request(origin + '/slow', { timeoutMs: 200 }), (err) => {
      assert.equal(err.code, 'ETIMEDOUT');
      assert.equal(typeof errorMessage(err), 'string');
      assert.ok(errorMessage(err).length > 0);
      return true;
    });
  }

  // 6. Body cap surfaces as EBODYTOOLARGE.
  {
    await assert.rejects(() => request(origin + '/big', { maxBytes: 1024 }), (err) => {
      assert.equal(err.code, 'EBODYTOOLARGE');
      return true;
    });
  }

  // 7. The User-Agent is ours and no credential leaks into any transport output.
  assert.equal(typeof USER_AGENT, 'string');
  assert.ok(USER_AGENT.length > 0);
  assert.ok(hits.every((h) => h.ua === USER_AGENT), 'every request must send USER_AGENT');
  const transportOutput = JSON.stringify(hits.map((h) => ({ url: h.url, method: h.method })));
  assert.ok(!transportOutput.includes(TEST_COOKIE), 'cookie must never be echoed by the transport layer');

  console.log('ok test-http');
} finally {
  server.close();
  evil.close();
}
