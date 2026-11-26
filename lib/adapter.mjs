/**
 * Parsing layer: decoded HTML in, structure out. Pure functions only — no IO,
 * no network, no imports. Every piece of knowledge about how muchong lays out
 * its pages lives in this file, so a site redesign is a one-file change.
 *
 * Contract: parsers never throw. When a page does not look like what we expect
 * they return null / empty arrays / an entry in `missing`, and the caller turns
 * that into a 'site_changed' failure instead of guessing.
 */

/** The only board this plugin is allowed to post on (design 2.2 guardrail ①). */
export const BOARD = Object.freeze({ helpFid: 158, helpPath: 'f-158-1' });

const SITE_HOSTS = new Set(['muchong.com', 'www.muchong.com']);

/** Parse every attribute of one tag into a lower-cased key map. */
function attrsOf(tag) {
	const out = {};
	const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'>]+))/g;
	let m;
	while ((m = re.exec(tag))) {
		const key = m[1].toLowerCase();
		if (out[key] === undefined) out[key] = m[3] ?? m[4] ?? m[5] ?? '';
	}
	return out;
}

/** All <input> tags in a fragment, as attribute maps. */
function inputsOf(html) {
	const out = [];
	const re = /<input\b([^>]*)>/gi;
	let m;
	while ((m = re.exec(html))) out.push(attrsOf(m[1]));
	return out;
}

/** The first <form ...> tag in a fragment: its attributes plus its inner HTML. */
function firstFormOf(html) {
	const open = /<form\b([^>]*)>/i.exec(html);
	if (!open) return null;
	const start = open.index + open[0].length;
	const close = html.toLowerCase().indexOf('</form>', start);
	const inner = close === -1 ? html.slice(start) : html.slice(start, close);
	return { attrs: attrsOf(open[1]), inner };
}

/** Collapse whitespace and strip tags — used for one-line human snippets. */
function textOf(html) {
	return String(html || '')
		.replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
		.replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
		.replace(/<[^>]+>/g, ' ')
		.replace(/&nbsp;/gi, ' ')
		.replace(/&amp;/gi, '&')
		.replace(/&lt;/gi, '<')
		.replace(/&gt;/gi, '>')
		.replace(/&quot;/gi, '"')
		.replace(/\s+/g, ' ')
		.trim();
}

/** Discuz's anti-CSRF token, seen either as id="formhash" or name="formhash". */
export function extractFormhash(html) {
	const s = String(html || '');
	const byId = /<input\b[^>]*\bid\s*=\s*["']formhash["'][^>]*>/i.exec(s);
	if (byId) {
		const value = attrsOf(byId[0]).value;
		if (value) return value;
	}
	const byName = /<input\b[^>]*\bname\s*=\s*["']formhash["'][^>]*>/i.exec(s);
	if (byName) {
		const value = attrsOf(byName[0]).value;
		if (value) return value;
	}
	return null;
}

/**
 * Whether the page is a logged-in view, and who the visitor is.
 *
 * Conservative by design: an explicit login form (or 请先登录) wins over anything
 * else, and a page with neither a logout affordance nor a username is reported
 * as logged out so no write path ever runs on an unconfirmed session.
 */
export function parseLoginState(html) {
	const s = String(html || '');
	const hasPasswordField = /<input\b[^>]*\btype\s*=\s*["']password["']/i.test(s);
	const isLoginPage = /logging\.php\?action=login/i.test(s) || /请先登录|请登录后/i.test(textOf(s));
	if (hasPasswordField || isLoginPage) return { loggedIn: false, username: null };

	const um = /<div[^>]*\bid\s*=\s*["']um["'][^>]*>([\s\S]{0,600}?)<\/div>/i.exec(s);
	const scope = um ? um[1] : s;
	const named = /<a\b[^>]*\bhref\s*=\s*["'][^"']*space-uid-\d+[^"']*["'][^>]*>([^<]{1,40})<\/a>/i.exec(scope);
	const strong = /\bclass\s*=\s*["'][^"']*\bxw1\b[^"']*["'][^>]*>([^<]{1,40})</i.exec(scope);
	const picked = named || strong;
	const username = picked && picked[1] ? picked[1].trim() : null;

	const hasLogout = /logging\.php\?action=logout/i.test(s) || /退出登录|退出论坛/i.test(textOf(s));
	if (username || hasLogout) return { loggedIn: true, username: username || null };
	return { loggedIn: false, username: null };
}

/** All hrefs in a fragment with their inner text. */
function linksOf(html) {
	const out = [];
	const re = /<a\b([^>]*)>([\s\S]{0,200}?)<\/a>/gi;
	let m;
	while ((m = re.exec(html))) {
		const attrs = attrsOf(m[1]);
		if (attrs.href) out.push({ href: attrs.href, text: textOf(m[2]), title: attrs.title || '' });
	}
	return out;
}

/**
 * The daily credit panel: whether today was already claimed, the streak, and
 * the credit readout. "点击拆红包" means not yet claimed; "已连续 N 天" the
 * opposite.
 */
export function parseCheckinState(html) {
	const s = String(html || '');
	const text = textOf(s);
	const checked = /已连续|已领取|今日已领|明天再来/.test(text) && !/点击拆红包/.test(text);
	// Only the claimed form may set the streak. The unclaimed page explains the
	// cycle in prose ("连续6天领取红包后，在每个周期的第7天…"); a loose match on
	// that sentence reports 6 days of streak to someone who last claimed 31
	// days ago (observed on the real desktop page 2026-11-27).
	const streakMatch = /已连续\s*(\d+)\s*天/.exec(text);
	const quotaMatch = /金币[^0-9]{0,6}(\d+)/.exec(text) || /(\d+)\s*金币/.exec(text);
	return {
		checked: Boolean(checked),
		streakDays: streakMatch ? Number(streakMatch[1]) : null,
		quotaText: quotaMatch ? quotaMatch[0].trim() : null,
		formhash: extractFormhash(s),
	};
}

/** Required hidden fields for a new-thread post; a missing one is a contract break. */
const REQUIRED_HELP_FIELDS = ['formhash'];

/**
 * The new-thread form: where it posts and which hidden fields it needs.
 * Returns action:null when no post form is on the page at all.
 */
export function parseHelpForm(html) {
	const form = firstFormOf(String(html || ''));
	if (!form) return { action: null, fields: [], missing: REQUIRED_HELP_FIELDS.slice() };
	const fields = inputsOf(form.inner)
		.filter((a) => (a.type || '').toLowerCase() === 'hidden' && a.name)
		.map((a) => ({ name: a.name, value: a.value ?? '' }));
	const present = new Set(fields.map((f) => f.name));
	const missing = REQUIRED_HELP_FIELDS.filter((name) => !present.has(name));
	return { action: form.attrs.action || null, fields, missing };
}

/** Split a thread page into per-post fragments. */
function postSegments(html) {
	const s = String(html || '');
	const starts = [];
	const re = /<div\b[^>]*\bclass\s*=\s*["'][^"']*\bpost\b[^"']*["'][^>]*>/gi;
	let m;
	while ((m = re.exec(s))) starts.push(m.index);
	if (!starts.length) {
		const byId = /<div\b[^>]*\bid\s*=\s*["']post_\d+["'][^>]*>/gi;
		while ((m = byId.exec(s))) starts.push(m.index);
		starts.sort((a, b) => a - b);
	}
	return starts.map((start, i) => s.slice(start, i + 1 < starts.length ? starts[i + 1] : s.length));
}

/** Attachment links inside one post fragment. */
function attachmentsOf(segment) {
	const out = [];
	const re = /<a\b([^>]*)>([\s\S]{0,120}?)<\/a>/gi;
	let m;
	while ((m = re.exec(segment))) {
		const attrs = attrsOf(m[1]);
		const href = attrs.href || '';
		const aid = /[?&](?:amp;)?aid=([^&"'\s]+)/i.exec(href);
		if (!aid) continue;
		let decoded = aid[1];
		try {
			decoded = decodeURIComponent(aid[1]);
		} catch {
			/* keep the raw form when it is not valid percent-encoding */
		}
		const name = textOf(m[2]) || attrs.title || '';
		const sizeMatch = /(\d+(?:\.\d+)?\s*(?:[KMG]B|字节))/i.exec(segment.slice(m.index));
		out.push({ aid: decoded, name: name || null, sizeText: sizeMatch ? sizeMatch[1] : null });
	}
	return out;
}

/**
 * The replies of one thread, each with its own attachments. Attachment ids come
 * from `forum.php?mod=attachment&aid=...` and are percent-decoded.
 */
export function parseReplyList(html) {
	const s = String(html || '');
	const tidMatch = /\btid=(\d+)/.exec(s) || /\bt-(\d+)-/.exec(s);
	const replies = postSegments(s).map((segment) => {
		const authorLink = linksOf(segment).find((l) => /space-uid-\d+/.test(l.href));
		const authorBlock = /<div\b[^>]*\bclass\s*=\s*["'][^"']*\bauthi\b[^"']*["'][^>]*>([\s\S]{0,300}?)<\/div>/i.exec(segment);
		const bodyMatch = /<div\b[^>]*\bclass\s*=\s*["'][^"']*\bt_f\b[^"']*["'][^>]*>([\s\S]*?)<\/div>/i.exec(segment);
		const floorMatch = /\bpost_(\d+)/.exec(segment) || /#\s*(\d+)\s*(?:楼|<)/.exec(segment);
		const dateMatch = /(\d{4}-\d{1,2}-\d{1,2}(?:\s+\d{1,2}:\d{2})?)/.exec(segment);
		return {
			floor: floorMatch ? floorMatch[1] : null,
			author: authorLink ? authorLink.text : authorBlock ? textOf(authorBlock[1]) : null,
			postedAt: dateMatch ? dateMatch[1] : null,
			text: bodyMatch ? textOf(bodyMatch[1]) : '',
			attachments: attachmentsOf(segment),
		};
	});
	return { tid: tidMatch ? tidMatch[1] : null, replies };
}

/**
 * Threads listed on a board page, as {tid, title}. Used to resolve a post whose
 * own result page carried no address: the listing is the only place the site
 * tells us which tid our title became.
 */
export function parseBoardThreads(html) {
	const s = String(html || '');
	const out = [];
	const seen = new Set();
	const re = /<a\b([^>]*)>([\s\S]{0,300}?)<\/a>/gi;
	let m;
	while ((m = re.exec(s))) {
		const attrs = attrsOf(m[1]);
		const tid = attrs.href ? threadIdOf(attrs.href) : null;
		if (!tid || seen.has(tid)) continue;
		const title = textOf(m[2]);
		if (!title) continue;
		seen.add(tid);
		out.push({ tid, title });
	}
	return out;
}

/**
 * How this thread can be closed: a form to submit, or a "采纳最佳应助" link.
 * `note` is a one-line human explanation for the diagnosis panel.
 */
export function parseCloseEntry(html) {
	const s = String(html || '');
	const forms = [];
	const re = /<form\b([^>]*)>([\s\S]*?)<\/form>/gi;
	let m;
	while ((m = re.exec(s))) forms.push({ attrs: attrsOf(m[1]), inner: m[2] });

	let closeForm = null;
	for (const form of forms) {
		const fields = inputsOf(form.inner)
			.filter((a) => a.name)
			.map((a) => ({ name: a.name, value: a.value ?? '' }));
		const names = new Set(fields.map((f) => f.name));
		const looksClosable = names.has('close') || names.has('moderate') || names.has('closed') || /action=(?:close|edit|moderate)\b/i.test(form.attrs.action || '');
		if (looksClosable && fields.length) {
			closeForm = { action: form.attrs.action || null, fields };
			break;
		}
	}

	const adopt = linksOf(s).find((l) => /adopt|采纳|最佳答案|选为最佳/.test(l.href + ' ' + l.text + ' ' + l.title));
	const adoptUrl = adopt ? adopt.href : null;

	let note;
	if (closeForm && adoptUrl) note = '该帖同时提供结帖表单与采纳应助入口，结帖优先走表单。';
	else if (closeForm) note = '找到结帖表单，可以按表单字段结帖。';
	else if (adoptUrl) note = '没有结帖表单，但有「采纳最佳应助」入口，将按该入口结帖。';
	else note = '没有找到结帖或采纳入口；为避免误操作，不会改用回帖方式结帖。';
	return { closeForm, adoptUrl, note };
}

/**
 * Which origins may ever receive the session cookie. The forum lives on
 * muchong.com; the daily-points endpoint is a separate host (mapi.xmcimg.com).
 * Everything else — look-alike hosts, plain http, a link an 应助者 pasted into a
 * reply — is not the site and must never see the cookie.
 */
const EXTRA_SITE_HOSTS = new Set(['mapi.xmcimg.com']);

export function isSiteUrl(url) {
	let u;
	try {
		u = new URL(String(url));
	} catch {
		return false;
	}
	if (u.protocol !== 'https:') return false;
	const host = u.hostname.toLowerCase();
	return SITE_HOSTS.has(host) || EXTRA_SITE_HOSTS.has(host);
}

/**
 * Is this the literature-request board by its *address*? Host-agnostic on
 * purpose: the same page shape is served from several hosts and the transport
 * already decides who may be talked to. Accepts f-158 listings and the
 * forumdisplay view of fid=158; a notice page elsewhere is not the board even
 * if it carries links to threads.
 */
export function isHelpBoardPath(url) {
	let u;
	try {
		u = new URL(String(url));
	} catch {
		return false;
	}
	if (/\/f-158-(?:\d+)?/.test(u.pathname)) return true;
	if (/\/forum\.php$/i.test(u.pathname)) {
		return u.searchParams.get('mod') === 'forumdisplay' && u.searchParams.get('fid') === String(BOARD.helpFid);
	}
	return false;
}


/** Thread id from either /t-<tid>-<page> or viewthread.php?tid=<tid>. */
export function threadIdOf(url) {
	const s = String(url || '');
	// Discuz thread URLs come as t-1234-1-1.html, /t-1234-1, t-1234.html or ?tid=1234.
	const byPath = /(?:^|\/)t-(\d+)(?:[-.?#]|$)/.exec(s);
	if (byPath) return byPath[1];
	const byQuery = /[?&]tid=(\d+)/.exec(s);
	return byQuery ? byQuery[1] : null;
}
