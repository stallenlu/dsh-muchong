// Local private state: encrypted cookie at rest and the dedupe ledger.
// Run: node test-store.mjs   (offline; mkdtemp only)
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, stat, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const S = await import('./lib/store.mjs');

const COOKIE = 'uchome_auth=TESTONLYDEADBEEF; uchome_sid=TESTONLYSID';
const dir = await mkdtemp(join(tmpdir(), 'dsh-muchong-store-'));

// ── cookie round-trip + at-rest hygiene (Review Focus 1) ────────────────────
const saved = await S.saveCookie(dir, COOKIE);
assert.equal(typeof saved.fingerprint, 'string');
assert.equal(saved.fingerprint.length, 8);
assert.equal(typeof saved.savedAt, 'number');

assert.equal(await S.loadCookie(dir), COOKIE);

const keyStat = await stat(join(dir, 'cookie.key'));
// NTFS has no POSIX permission bits: asked-for 0600 surfaces as 0666 on Windows,
// so the mode assertion only runs where the platform can actually honour it.
if (process.platform !== 'win32') {
  assert.equal(keyStat.mode & 0o777, 0o600, 'the key file must be 0600, got ' + (keyStat.mode & 0o777).toString(8));
}
assert.equal(keyStat.size, 32, 'key is 32 random bytes');

const cipher = await readFile(join(dir, 'cookie.bin'));
assert.ok(!cipher.toString('latin1').includes('TESTONLYDEADBEEF'), 'ciphertext must not contain the cookie');
assert.ok(!cipher.toString('latin1').includes('uchome_auth'), 'ciphertext must not contain a cookie name');

// ── corrupt ciphertext degrades to null and gets quarantined ───────────────
{
  const bad = await mkdtemp(join(tmpdir(), 'dsh-muchong-corrupt-'));
  await S.saveCookie(bad, COOKIE);
  const bytes = await readFile(join(bad, 'cookie.bin'));
  bytes[bytes.length - 1] ^= 0xff;
  await writeFile(join(bad, 'cookie.bin'), bytes);
  assert.equal(await S.loadCookie(bad), null, 'tampered ciphertext must not decrypt');
  const names = await readdir(bad);
  assert.ok(names.includes('cookie.bin.corrupt'), 'tampered file is renamed aside, got: ' + names.join(','));
  assert.ok(!names.includes('cookie.bin'), 'the broken ciphertext is moved away');
}

// ── a lost key must not mint a new one over a recoverable cookie ──────────
// The old behaviour created a fresh key, failed to decrypt, and renamed the
// blob to .corrupt — destroying a file the user could still have recovered.
{
  const lost = await mkdtemp(join(tmpdir(), 'dsh-muchong-nokey-'));
  await S.saveCookie(lost, COOKIE);
  await unlink(join(lost, 'cookie.key'));
  assert.equal(await S.loadCookie(lost), null, 'without its key the cookie is unreadable');
  const names = await readdir(lost);
  assert.ok(names.includes('cookie.bin'), 'the ciphertext is preserved for recovery');
  assert.ok(!names.includes('cookie.bin.corrupt'), 'a missing key is not corruption');
  assert.ok(!names.includes('cookie.key'), 'reading must not create a key: ' + names.join(','));
}

// ── clearCookie keeps the key ──────────────────────────────────────────────
{
  const d2 = await mkdtemp(join(tmpdir(), 'dsh-muchong-clear-'));
  await S.saveCookie(d2, COOKIE);
  await S.clearCookie(d2);
  assert.equal(await S.loadCookie(d2), null);
  const names = await readdir(d2);
  assert.ok(names.includes('cookie.key'), 'the key survives clearCookie');
  assert.ok(!names.includes('cookie.bin'));
}

// ── the day marker the poll loop relies on must survive a read ────────────
// readState only keeps keys the template declares, so a field missing from the
// template is silently dropped on every read — the once-per-day check-in guard
// would then be a permanent no-op and refetch the panel every tick.
{
  const dayDir = await mkdtemp(join(tmpdir(), 'dsh-muchong-daymark-'));
  await S.writeState(dayDir, { lastCheckinDay: '2026-11-26' });
  const once = await S.readState(dayDir);
  assert.equal(once.lastCheckinDay, '2026-11-26', 'the check-in day marker is readable back');
  await S.writeState(dayDir, { lastTick: { at: 1 } });
  const twice = await S.readState(dayDir);
  assert.equal(twice.lastCheckinDay, '2026-11-26', 'an unrelated write must not erase it');
}

// ── fingerprint: short, stable, not a cookie substring ─────────────────────
{
  const fp1 = S.cookieFingerprint(COOKIE);
  const fp2 = S.cookieFingerprint(COOKIE);
  assert.equal(fp1, fp2, 'fingerprint is stable');
  assert.equal(fp1.length, 8);
  assert.ok(!COOKIE.includes(fp1), 'fingerprint must not be a slice of the cookie');
  assert.notEqual(S.cookieFingerprint(COOKIE + ';x=1'), fp1, 'different cookies get different fingerprints');
}

// ── ledger: defaults, shallow merge, atomic write ──────────────────────────
{
  const d3 = await mkdtemp(join(tmpdir(), 'dsh-muchong-state-'));
  const empty = await S.readState(d3);
  assert.deepEqual(empty.published, []);
  assert.deepEqual(empty.downloaded, []);
  assert.deepEqual(empty.closed, []);
  assert.equal(empty.diagnosedAt, null);

  await S.writeState(d3, { diagnosedAt: 111, contract: { self: { username: 'zhangsan' } } });
  await S.writeState(d3, { settings: { pollMinutes: 15 } });
  const merged = await S.readState(d3);
  assert.equal(merged.diagnosedAt, 111, 'shallow merge keeps earlier keys');
  assert.equal(merged.contract.self.username, 'zhangsan');
  assert.equal(merged.settings.pollMinutes, 15);

  const raw = await readFile(join(d3, 'state.json'), 'utf8');
  assert.doesNotThrow(() => JSON.parse(raw), 'state.json is valid JSON');
  const names = await readdir(d3);
  assert.ok(!names.some((n) => n.endsWith('.tmp')), 'no temp file left behind, got: ' + names.join(','));

  // Concurrent writes must leave a parseable file.
  await Promise.all([
    S.writeState(d3, { closed: [{ tid: '1' }] }),
    S.writeState(d3, { lastTick: { at: 1 } }),
    S.writeState(d3, { published: [{ tid: '2' }] }),
  ]);
  const after = JSON.parse(await readFile(join(d3, 'state.json'), 'utf8'));
  assert.equal(typeof after, 'object');
  assert.ok(Array.isArray(after.published));
}

// ── content hash: 16 hex chars, stable, normalises whitespace ─────────────
{
  const h1 = S.contentHash('求文献：某论文', '正文内容内容内容');
  assert.equal(h1.length, 16);
  assert.equal(h1, S.contentHash('求文献：某论文', '正文内容内容内容'));
  assert.equal(h1, S.contentHash('  求文献：某论文 ', '正文内容内容内容\n'), 'whitespace is normalised');
  assert.notEqual(h1, S.contentHash('求文献：另一篇', '正文内容内容内容'));
}

// ── resolveDataDir honours DSH_HOME ────────────────────────────────────────
{
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = dir;
  try {
    assert.equal(S.resolveDataDir(''), join(dir, 'muchong'));
    assert.equal(S.resolveDataDir('/custom/path'), '/custom/path');
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
  }
}


// ── mutateState: the read happens inside the write chain ───────────────────
// A read-modify-write that reads before awaiting (backfill's GET, publish's
// POST) can overwrite a row written meanwhile — losing the hash the duplicate
// guard depends on. mutateState reads inside the chain so both appends land.
{
  const d4 = await mkdtemp(join(tmpdir(), 'dsh-muchong-mutate-'));
  await S.writeState(d4, { published: [{ hash: 'a', tid: '1' }] });
  const slow = S.mutateState(d4, async (cur) => {
    await new Promise((r) => setTimeout(r, 60));
    return { published: [...cur.published, { hash: 'b', tid: '2' }] };
  });
  const fast = S.mutateState(d4, async (cur) => {
    return { published: [...cur.published, { hash: 'c', tid: '3' }] };
  });
  await Promise.all([slow, fast]);
  const after = await S.readState(d4);
  assert.deepEqual(after.published.map((p) => p.hash).sort(), ['a', 'b', 'c'], 'neither concurrent append is lost');

  // A patch returned from mutateState still shallow-merges untouched keys.
  await S.mutateState(d4, () => ({ lastTick: { at: 9 } }));
  const kept = await S.readState(d4);
  assert.equal(kept.lastTick.at, 9);
  assert.equal(kept.published.length, 3, 'mutating one key leaves the others alone');
}

console.log('ok test-store');