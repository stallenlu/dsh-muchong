/**
 * Local private state for dsh-muchong, kept outside the repository:
 *
 *   <dataDir>/cookie.key    32 random bytes, mode 0600, encrypts the cookie
 *   <dataDir>/cookie.bin    AES-256-GCM, laid out as iv(12) || tag(16) || cipher
 *   <dataDir>/state.json    diagnosis contract, published/open threads, settings
 *
 * The cookie never touches the repository, the logs, a tool argument or a tool
 * result. The only credential-derived value that may appear in the UI is the
 * 8-hex fingerprint.
 */
import { createCipheriv, createDecipheriv, randomBytes, createHash } from 'node:crypto';
import { mkdir, open, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

const KEY_FILE = 'cookie.key';
const BIN_FILE = 'cookie.bin';
const CORRUPT_FILE = 'cookie.bin.corrupt';
const STATE_FILE = 'state.json';

const IV_LEN = 12;
const TAG_LEN = 16;

/** Where this plugin keeps its private data. An explicit dir always wins. */
export function resolveDataDir(dir) {
	if (typeof dir === 'string' && dir.trim()) return dir;
	const home = process.env.DSH_HOME || join(homedir(), '.dsh');
	return join(home, 'muchong');
}

async function ensureDir(dir) {
	await mkdir(dir, { recursive: true, mode: 0o700 });
	return dir;
}

/** The 32-byte AES key, created on first use with mode 0600. */
async function loadOrCreateKey(dir) {
	const path = join(dir, KEY_FILE);
	try {
		const existing = await readFile(path);
		if (existing.length === 32) return existing;
	} catch {
		/* not there yet (or unreadable): fall through and create it */
	}
	const key = randomBytes(32);
	const handle = await open(path, 'w', 0o600);
	try {
		await handle.writeFile(key);
	} catch (err) {
		await handle.close();
		throw err;
	}
	await handle.close();
	// A pre-existing file created with a wider umask must still end up 0600.
	try {
		const { chmod } = await import('node:fs/promises');
		await chmod(path, 0o600);
	} catch {
		/* best effort: the open() above already asked for 0600 */
	}
	return key;
}

/** The stored key, or null. Never creates one: decrypting is a read. */
async function readKey(dir) {
	try {
		const existing = await readFile(join(dir, KEY_FILE));
		return existing.length === 32 ? existing : null;
	} catch {
		return null;
	}
}

/** sha256 hex, truncated — the only credential-derived value shown to a user. */
export function cookieFingerprint(cookie) {
	return createHash('sha256').update(String(cookie ?? ''), 'utf8').digest('hex').slice(0, 8);
}

/**
 * Encrypt and store the cookie. Returns the fingerprint and the save time, never
 * the cookie itself.
 */
export async function saveCookie(dir, cookieString) {
	if (typeof cookieString !== 'string' || !cookieString.trim()) {
		throw new Error('cookie 不能为空');
	}
	const resolved = await ensureDir(resolveDataDir(dir));
	const key = await loadOrCreateKey(resolved);
	const iv = randomBytes(IV_LEN);
	const cipher = createCipheriv('aes-256-gcm', key, iv);
	const body = Buffer.concat([cipher.update(cookieString, 'utf8'), cipher.final()]);
	const tag = cipher.getAuthTag();
	const blob = Buffer.concat([iv, tag, body]);

	const target = join(resolved, BIN_FILE);
	const tmp = target + '.tmp';
	await writeFile(tmp, blob, { mode: 0o600 });
	await rename(tmp, target);
	return { fingerprint: cookieFingerprint(cookieString), savedAt: Date.now() };
}

/**
 * Decrypt the stored cookie. A missing, unreadable or tampered file yields null
 * (and the broken blob is moved aside as cookie.bin.corrupt) so callers can ask
 * the user to re-import instead of crashing.
 */
export async function loadCookie(dir) {
	const resolved = resolveDataDir(dir);
	const target = join(resolved, BIN_FILE);
	let blob;
	try {
		blob = await readFile(target);
	} catch {
		return null;
	}
	try {
		// Read-only: if the key file is gone, that is a recovery situation, not a
		// reason to mint a new key (which would fail to decrypt anyway and then
		// quarantine a blob the user could still have restored). Only saveCookie
		// is allowed to create the key.
		const key = await readKey(resolved);
		if (!key) return null;
		const iv = blob.subarray(0, IV_LEN);
		const tag = blob.subarray(IV_LEN, IV_LEN + TAG_LEN);
		const body = blob.subarray(IV_LEN + TAG_LEN);
		const decipher = createDecipheriv('aes-256-gcm', key, iv);
		decipher.setAuthTag(tag);
		const out = Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8');
		return out || null;
	} catch {
		try {
			await rename(target, join(resolved, CORRUPT_FILE));
		} catch {
			/* nothing else to do: the caller still gets null */
		}
		return null;
	}
}

/** Forget the cookie but keep the key, so a re-import reuses it. */
export async function clearCookie(dir) {
	const target = join(resolveDataDir(dir), BIN_FILE);
	try {
		await unlink(target);
	} catch {
		/* already gone */
	}
}

/* ── 百度网盘登录凭据（与 Cookie 同一把密钥，独立密文文件） ── */

const BAIDU_BIN_FILE = 'bduss.bin';
const BAIDU_CORRUPT_FILE = 'bduss.bin.corrupt';

/** 三个值拼成一个字符串参与指纹；原文永远不出现在返回值或界面。 */
function baiduFingerprint(creds) {
	return createHash('sha256').update([creds.BDUSS, creds.STOKEN, creds.BAIDUID].join('\n'), 'utf8').digest('hex').slice(0, 8);
}

/**
 * Encrypt BDUSS/STOKEN/BAIDUID into bduss.bin. Returns only the fingerprint.
 */
export async function saveBaiduCredentials(dir, creds) {
	const b = String((creds && creds.BDUSS) || '').trim();
	const s = String((creds && creds.STOKEN) || '').trim();
	const u = String((creds && creds.BAIDUID) || '').trim();
	if (!b || !s) throw new Error('BDUSS 和 STOKEN 不能为空');
	const value = [b, s, u].join('\n');
	const resolved = await ensureDir(resolveDataDir(dir));
	const key = await loadOrCreateKey(resolved);
	const iv = randomBytes(IV_LEN);
	const cipher = createCipheriv('aes-256-gcm', key, iv);
	const body = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
	const blob = Buffer.concat([iv, cipher.getAuthTag(), body]);
	const target = join(resolved, BAIDU_BIN_FILE);
	await writeFile(target + '.tmp', blob, { mode: 0o600 });
	await rename(target + '.tmp', target);
	return { fingerprint: baiduFingerprint({ BDUSS: b, STOKEN: s, BAIDUID: u }), savedAt: Date.now() };
}

/** Decrypt bduss.bin into {BDUSS,STOKEN,BAIDUID}, or null when absent/corrupt. */
export async function loadBaiduCredentials(dir) {
	const resolved = resolveDataDir(dir);
	let blob;
	try {
		blob = await readFile(join(resolved, BAIDU_BIN_FILE));
	} catch {
		return null;
	}
	try {
		const key = await readKey(resolved);
		if (!key) return null;
		const iv = blob.subarray(0, IV_LEN);
		const tag = blob.subarray(IV_LEN, IV_LEN + TAG_LEN);
		const body = blob.subarray(IV_LEN + TAG_LEN);
		const decipher = createDecipheriv('aes-256-gcm', key, iv);
		decipher.setAuthTag(tag);
		const out = Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8');
		const [BDUSS, STOKEN, BAIDUID] = out.split('\n');
		return BDUSS && STOKEN ? { BDUSS, STOKEN, BAIDUID: BAIDUID || '' } : null;
	} catch {
		try {
			await rename(join(resolved, BAIDU_BIN_FILE), join(resolved, BAIDU_CORRUPT_FILE));
		} catch {
			/* best effort */
		}
		return null;
	}
}

export async function clearBaiduCredentials(dir) {
	try {
		await unlink(join(resolveDataDir(dir), BAIDU_BIN_FILE));
	} catch {
		/* already gone */
	}
}

// The single state template. readState keeps only the keys declared here, so a
// field missing from this object is silently dropped on every read — which is
// how the once-per-day check-in guard became a no-op once before.
function emptyState() {
	return {
		diagnosedAt: null,
		contract: null,
		published: [],
		downloaded: [],
		closed: [],
		scored: [],
		settings: {},
		lastTick: null,
		lastCheckinDay: null,
	};
}

/** Read state.json, tolerating a missing or unparseable file. */
export async function readState(dir) {
	const resolved = resolveDataDir(dir);
	let raw;
	try {
		raw = await readFile(join(resolved, STATE_FILE), 'utf8');
	} catch {
		return emptyState();
	}
	try {
		const parsed = JSON.parse(raw);
		const out = emptyState();
		for (const key of Object.keys(out)) {
			if (parsed[key] !== undefined) out[key] = parsed[key];
		}
		return out;
	} catch {
		return emptyState();
	}
}

// Writes are serialised in-process, so concurrent writeState calls cannot
// interleave a read-modify-write and lose a key.
let writeChain = Promise.resolve();

/**
 * Shallow-merge a patch into state.json and write it atomically.
 * @returns {Promise<object>} the merged state
 */
async function flushState(resolved, merged) {
	await ensureDir(resolved);
	const target = join(resolved, STATE_FILE);
	const tmp = target + '.' + process.pid + '.' + Date.now() + '.tmp';
	// tmp+rename is atomic for readers, but without fsync a power cut can leave
	// the renamed file empty. Flush before the rename, not after.
	const handle = await open(tmp, 'w', 0o600);
	try {
		await handle.writeFile(JSON.stringify(merged, null, 2));
		await handle.sync();
	} finally {
		await handle.close();
	}
	await rename(tmp, target);
	return merged;
}

/** Queue one unit of work on the shared write chain. */
function enqueue(run) {
	const next = writeChain.then(run, run);
	// Keep the chain alive even when this caller's write rejects.
	writeChain = next.then(
		() => undefined,
		() => undefined,
	);
	return next;
}

export async function writeState(dir, patch) {
	const resolved = resolveDataDir(dir);
	return enqueue(async () => {
		const current = await readState(resolved);
		const merged = { ...current, ...(patch || {}) };
		return flushState(resolved, merged);
	});
}

/**
 * Read-modify-write that holds the write chain across the *read*.
 *
 * `writeState` merges a fresh read under a patch computed from an earlier one,
 * so a caller that awaits the network between its read and its write can drop
 * a row another caller appended meanwhile. Here `fn` receives the current
 * state and returns the patch while the chain is held, so the couple lands
 * atomically. Return only the keys you own; the rest are merged untouched.
 *
 * `fn` must stay synchronous. The chain is process-wide, so awaiting a network
 * call inside it would stall every other ledger write (including the watcher's
 * own tick) for as long as that request runs.
 * @param {string} dir
 * @param {(current:object) => object} fn
 */
export async function mutateState(dir, fn) {
	const resolved = resolveDataDir(dir);
	return enqueue(async () => {
		const current = await readState(resolved);
		const patch = await fn(current);
		const merged = { ...current, ...(patch || {}) };
		return flushState(resolved, merged);
	});
}

/** Stable content hash for the single-post dedupe guard. */
export function contentHash(title, body) {
	const normal = String(title ?? '').replace(/\s+/g, ' ').trim() + '\u0000' + String(body ?? '').replace(/\s+/g, ' ').trim();
	return createHash('sha256').update(normal, 'utf8').digest('hex').slice(0, 16);
}