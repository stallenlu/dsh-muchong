/**
 * Logged-in transport for muchong.com.
 *
 * Every tool goes through here so the cookie is read, attached and folded into a
 * human-readable failure exactly once. Two rules hold everywhere:
 *
 *   1. No cookie on disk means no request at all (not_logged_in is decided
 *      locally, so a stale plugin can never hammer the site anonymously).
 *   2. A page that renders the login form means the cookie died; the message is
 *      fixed wording so the panel can show it verbatim.
 */
import { request, decodePage, errorMessage } from './http.mjs';
import { parseLoginState, parseAjaxReply, isLoginPrompt, isSiteUrl } from './adapter.mjs';

export { isSiteUrl };
import { loadCookie } from './store.mjs';

export const BASE = 'https://muchong.com';

// There is deliberately no second origin here. The app template host
// (mapi.xmcimg.com) serves the phone client; a cookie taken from a desktop
// browser session is scoped to muchong.com and never reaches it, and the
// desktop daily packet is a plain page under muchong.com/bbs/ (2026-11-27).

/** The one failure taxonomy every tool reports. */
export const STATUSES = Object.freeze([
	'not_logged_in',
	'not_diagnosed',
	'site_changed',
	'network',
	'rate_limited',
	'failed',
]);

const LOGIN_LOST = '小木虫登录已失效：Cookie 过期或未导入，请在本机面板重新导入';
const NO_COOKIE = '尚未导入小木虫 Cookie：请在本机面板重新导入浏览器 Cookie 后再试';
const OFF_SITE = '目标地址不是小木虫域名，已拒绝发送 Cookie：页面里可能存在站外链接，请重新运行结构诊断。';

/**
 * The last gate before a credential leaves the process. Called before the cookie
 * is even read, so a foreign URL costs zero requests and zero exposure.
 */
export function assertSiteUrl(url) {
	if (!isSiteUrl(url)) throw new MuchongError('site_changed', OFF_SITE);
	return url;
}

export class MuchongError extends Error {
	/**
	 * @param {string} status one of STATUSES
	 * @param {string} message human-readable, safe to show as-is
	 * @param {{cause?: unknown}} [meta]
	 */
	constructor(status, message, meta) {
		super(message);
		this.name = 'MuchongError';
		this.status = STATUSES.includes(status) ? status : 'failed';
		if (meta && meta.cause !== undefined) this.cause = meta.cause;
	}
}

/** Rewrite an absolute site URL onto the injected test origin, if any. */
function withBase(url, base) {
	if (!base) return url;
	const target = new URL(url);
	const fake = new URL(base);
	target.protocol = fake.protocol;
	target.host = fake.host;
	return target.toString();
}

function isServerError(status) {
	return typeof status === 'number' && status >= 500;
}

function isRateLimited(status) {
	return status === 429;
}

/**
 * Fetch a page as the logged-in user.
 * @returns {Promise<{status:number, html:string, url:string}>}
 */
export async function loggedInFetch(dir, url, opts = {}) {
	assertSiteUrl(url);
	const cookie = await loadCookie(dir);
	if (!cookie) throw new MuchongError('not_logged_in', NO_COOKIE);

	const target = withBase(url, opts.base);
	let res;
	try {
		res = await request(target, {
			method: 'GET',
			cookie,
			headers: opts.headers,
			timeoutMs: opts.timeoutMs,
			signal: opts.signal,
		});
	} catch (err) {
		if (err && err.code === 'EABORTED') throw err;
		throw new MuchongError('network', '无法访问小木虫：' + errorMessage(err), { cause: err });
	}

	if (isRateLimited(res.status)) {
		throw new MuchongError('rate_limited', '小木虫返回 429：请求过于频繁，请稍后再试');
	}
	if (isServerError(res.status)) {
		throw new MuchongError('network', '小木虫返回 ' + res.status + '：站点暂时不可用，请稍后重试');
	}

	const html = decodePage(res.body, res.headers);
	const state = parseLoginState(html);
	if (!state.loggedIn) throw new MuchongError('not_logged_in', LOGIN_LOST);

	return { status: res.status, html, url: res.url };
}

/**
 * POST a Discuz form as the logged-in user. Fields keep the order the page's
 * own form declared, because Discuz echoes some of them back.
 * @param {{fields: Array<[string,string]>, referer?: string, base?: string}} opts
 * @returns {Promise<{status:number, html:string, url:string}>}
 */
export async function formPost(dir, url, opts = {}) {
	assertSiteUrl(url);
	const cookie = await loadCookie(dir);
	if (!cookie) throw new MuchongError('not_logged_in', NO_COOKIE);

	const fields = Array.isArray(opts.fields) ? opts.fields : [];
	const body = fields.map(([name, value]) => encodeURIComponent(name) + '=' + encodeURIComponent(value ?? '')).join('&');
	const headers = { 'content-type': 'application/x-www-form-urlencoded' };
	if (opts.referer) headers.referer = withBase(opts.referer, opts.base);

	const target = withBase(url, opts.base);
	let res;
	try {
		res = await request(target, {
			method: 'POST',
			cookie,
			headers,
			body,
			timeoutMs: opts.timeoutMs,
			signal: opts.signal,
		});
	} catch (err) {
		if (err && err.code === 'EABORTED') throw err;
		throw new MuchongError('network', '无法提交小木虫表单：' + errorMessage(err), { cause: err });
	}

	if (isRateLimited(res.status)) {
		throw new MuchongError('rate_limited', '小木虫返回 429：请求过于频繁，请稍后再试');
	}
	if (isServerError(res.status)) {
		throw new MuchongError('network', '小木虫返回 ' + res.status + '：站点暂时不可用，请稍后重试');
	}

	const html = decodePage(res.body, res.headers);
	// An AJAX frame reply has no page header, so parseLoginState would call it
	// logged out. Handle it before the login gate; the caller reads ajaxMessage.
	const ajax = parseAjaxReply(html);
	if (ajax) return { status: res.status, html, url: ajax.url || res.url, ajaxMessage: ajax.message };
	// A POST result has no nav/user block, so parseLoginState would call it
	// logged out. Only a decisive login prompt means the cookie died.
	if (isLoginPrompt(html)) throw new MuchongError('not_logged_in', LOGIN_LOST);

	return { status: res.status, html, url: res.url };
}

/** Flatten anything thrown into the {status, message} pair a tool returns. */
export function classify(err) {
	if (err instanceof MuchongError) return { status: err.status, message: err.message };
	if (err && typeof err.message === 'string') return { status: 'failed', message: err.message };
	return { status: 'failed', message: '小木虫请求失败：未知错误' };
}
