/**
 * Transport layer: bare HTTP(S) with cookies, redirects, size/time limits, and
 * page decoding that survives muchong's GBK pages.
 *
 * This module knows nothing about the site. It takes a URL and returns bytes;
 * the parsing layer turns bytes into structure.
 */
import http from 'node:http';
import https from 'node:https';

/**
 * Are two URLs the same origin for credential purposes? Host, scheme and port
 * must all match: an https->http hop keeps the host but would send the cookie
 * in clear text, and a redirect is not consent to that (review Critical 1).
 */
export function sameOrigin(a, b) {
	let u;
	let v;
	try {
		u = new URL(String(a));
		v = new URL(String(b));
	} catch {
		return false;
	}
	return (
		u.protocol === v.protocol &&
		u.hostname.toLowerCase() === v.hostname.toLowerCase() &&
		(u.port || '') === (v.port || '')
	);
}

export const USER_AGENT =
	'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

const DEFAULT_TIMEOUT_MS = 20000;
const DEFAULT_MAX_BYTES = 8 * 1024 * 1024;
const DEFAULT_REDIRECTS = 5;

/** Error carrying a stable `code` so callers can classify by failure kind. */
function fail(code, message, cause) {
	const err = new Error(message);
	err.code = code;
	if (cause) err.cause = cause;
	return err;
}

/**
 * Perform one request (following redirects) and buffer the body.
 *
 * @param {string} url
 * @param {{method?: string, headers?: Record<string,string>, body?: string|Buffer,
 *          cookie?: string, timeoutMs?: number, maxBytes?: number,
 *          redirectsLeft?: number, signal?: AbortSignal}} [opts]
 * @returns {Promise<{status:number, headers:Record<string,string|string[]|undefined>, body:Buffer, url:string}>}
 */
export async function request(url, opts = {}) {
	const method = (opts.method || 'GET').toUpperCase();
	const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
	const redirectsLeft = opts.redirectsLeft ?? DEFAULT_REDIRECTS;

	const headers = { 'user-agent': USER_AGENT, accept: 'text/html,application/xhtml+xml,*/*;q=0.8', ...(opts.headers || {}) };
	if (opts.cookie) headers.cookie = opts.cookie;

	let payload;
	if (opts.body !== undefined && method !== 'GET' && method !== 'HEAD') {
		payload = Buffer.isBuffer(opts.body) ? opts.body : Buffer.from(String(opts.body), 'utf8');
		if (!headers['content-type'] && !headers['Content-Type']) {
			headers['content-type'] = 'application/x-www-form-urlencoded';
		}
		headers['content-length'] = String(payload.length);
	}

	const target = new URL(url);
	const lib = target.protocol === 'https:' ? https : target.protocol === 'http:' ? http : null;
	if (!lib) throw fail('EPROTOCOL', 'Unsupported URL protocol: ' + target.protocol);

	const res = await new Promise((resolve, reject) => {
		const req = lib.request(
			{
				protocol: target.protocol,
				hostname: target.hostname,
				port: target.port || undefined,
				path: (target.pathname || '/') + (target.search || ''),
				method,
				headers,
			},
			(resolve),
		);

		let settled = false;
		const bail = (err) => {
			if (settled) return;
			settled = true;
			req.destroy();
			reject(err);
		};

		req.setTimeout(timeoutMs, () => bail(fail('ETIMEDOUT', 'Request timed out after ' + timeoutMs + 'ms: ' + target.host + target.pathname)));
		req.on('error', (err) => bail(fail('ENETWORK', 'Network error: ' + (err && err.message ? err.message : String(err)), err)));

		if (opts.signal) {
			if (opts.signal.aborted) bail(fail('EABORTED', 'Request aborted'));
			else opts.signal.addEventListener('abort', () => bail(fail('EABORTED', 'Request aborted')), { once: true });
		}

		if (payload) req.write(payload);
		req.end();
	});

	const status = res.statusCode || 0;
	const location = res.headers.location;

	if (status >= 300 && status < 400 && location && redirectsLeft > 0) {
		res.resume();
		const nextUrl = new URL(location, url).toString();
		const nextMethod = status === 307 || status === 308 ? method : 'GET';
		// A redirect is not consent to hand a credential to another host: if the
		// hop leaves this origin, the cookie stays behind (review Critical 1).
		const sameSite = sameOrigin(nextUrl, url);
		const next = {
			...opts,
			method: nextMethod,
			body: nextMethod === 'GET' ? undefined : opts.body,
			redirectsLeft: redirectsLeft - 1,
			...(sameSite ? {} : { cookie: undefined }),
		};
		const followed = await request(nextUrl, next);
		return { ...followed, url: followed.url || nextUrl };
	}

	const body = await new Promise((resolve, reject) => {
		const parts = [];
		let total = 0;
		let settled = false;
		const bail = (err) => {
			if (settled) return;
			settled = true;
			res.destroy();
			reject(err);
		};
		res.on('data', (chunk) => {
			total += chunk.length;
			if (total > maxBytes) {
				bail(fail('EBODYTOOLARGE', 'Response body exceeded ' + maxBytes + ' bytes'));
				return;
			}
			parts.push(chunk);
		});
		res.on('end', () => {
			if (settled) return;
			settled = true;
			resolve(Buffer.concat(parts));
		});
		res.on('error', (err) => bail(fail('ENETWORK', 'Response error: ' + (err && err.message ? err.message : String(err)), err)));
	});

	return { status, headers: res.headers, body, url };
}

/**
 * Decide how to decode a page: the HTTP charset wins, then a `<meta charset>`
 * sniff over the first 2 KB (read as latin1 so the sniff itself cannot fail).
 * gb2312 / gbk / gb18030 all normalise to 'gbk'.
 *
 * @param {Record<string, any>} headers
 * @param {Buffer} body
 * @returns {'gbk'|'utf-8'}
 */
export function charsetOf(headers, body) {
	const normalize = (raw) => {
		const value = String(raw || '').toLowerCase();
		if (!value) return null;
		if (value.includes('gb2312') || value.includes('gbk') || value.includes('gb18030')) return 'gbk';
		if (value.includes('utf-8') || value.includes('utf8')) return 'utf-8';
		return null;
	};

	const contentType = headers && (headers['content-type'] || headers['Content-Type']);
	if (contentType) {
		const match = /charset\s*=\s*["']?([^"'\s;]+)/i.exec(String(contentType));
		const fromHeader = match && normalize(match[1]);
		if (fromHeader) return fromHeader;
	}

	const head = Buffer.isBuffer(body) ? body.subarray(0, 2048).toString('latin1') : String(body || '').slice(0, 2048);
	const metaCharset = /<meta[^>]+charset\s*=\s*["']?\s*([a-zA-Z0-9_-]+)/i.exec(head);
	if (metaCharset) {
		const fromMeta = normalize(metaCharset[1]);
		if (fromMeta) return fromMeta;
	}
	return 'utf-8';
}

/**
 * Decode a page body using the charset `charsetOf` decides.
 *
 * @param {Buffer} body
 * @param {Record<string, any>} headers
 * @returns {string}
 */
export function decodePage(body, headers) {
	const charset = charsetOf(headers, body);
	const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body ?? ''), 'utf8');
	try {
		return new TextDecoder(charset === 'gbk' ? 'gbk' : 'utf-8').decode(buf);
	} catch {
		// A runtime without the GBK table: fall back rather than throwing at the caller.
		return buf.toString('utf8');
	}
}

/** One human-readable line for any thrown value. */
export function errorMessage(err) {
	if (!err) return '未知错误';
	if (typeof err === 'string') return err;
	const code = err.code ? '[' + err.code + '] ' : '';
	return code + (err.message || String(err));
}
