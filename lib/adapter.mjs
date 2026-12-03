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

/**
 * Parse every attribute of one tag into a lower-cased key map.
 *
 * Boolean attributes are real attributes with an empty value: the live site
 * writes `<input ... checked>`, not `checked="checked"`. Dropping them made a
 * pre-selected radio invisible, so the plugin refused a form it should accept.
 */
function attrsOf(tag) {
	const out = {};
	const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'>]+))/g;
	let m;
	while ((m = re.exec(tag))) {
		const key = m[1].toLowerCase();
		if (out[key] === undefined) out[key] = m[3] ?? m[4] ?? m[5] ?? '';
	}
	const bare = /(^|\s)(checked|disabled|selected|multiple|readonly|required)(?=[\s/>]|$)/gi;
	while ((m = bare.exec(tag))) {
		const key = m[2].toLowerCase();
		if (out[key] === undefined) out[key] = '';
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

/** Every <form ...> in a page, with its own inner HTML. */
function formsOf(html) {
	const s = String(html || '');
	const out = [];
	const re = /<form\b([^>]*)>/gi;
	let m;
	while ((m = re.exec(s))) {
		const start = m.index + m[0].length;
		const close = s.toLowerCase().indexOf('</form>', start);
		out.push({ attrs: attrsOf(m[1]), inner: close === -1 ? s.slice(start) : s.slice(start, close) });
	}
	return out;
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
export function isLoginPrompt(html) {
  const s = String(html || '');
  return /logging\.php\?action=login/i.test(s) || /请先登录|请登录后|请先登陆|请登陆后/i.test(textOf(s));
}

export function parseLoginState(html) {
	const s = String(html || '');
	// A login *link* is decisive. A password input is not: the live header keeps
	// a quick-login overlay on every page, including logged-in ones, so treating
	// it as proof of an expired session reported valid cookies as dead.
	const isLoginPage = /logging\.php\?action=login/i.test(s) || /请先登录|请登录后/i.test(textOf(s));
	if (isLoginPage) return { loggedIn: false, username: null };

	const um = /<div[^>]*\bid\s*=\s*["']um["'][^>]*>([\s\S]{0,600}?)<\/div>/i.exec(s);
	// The nav name is the only self-identifying anchor on the live template;
	// every thread row links to someone's profile the same way, so a bare
	// space-uid anchor anywhere in the page could be a stranger.
	const nav = /<dt\b[^>]*\bclass\s*=\s*["'][^"']*\bxmc_fnav\b[^"']*["'][^>]*>([^<]{1,40})</i.exec(s);
	const scope = um ? um[1] : s;
	const named = /<a\b[^>]*\bhref\s*=\s*["'][^"']*space-uid-\d+[^"']*["'][^>]*>([^<]{1,40})<\/a>/i.exec(scope);
	const strong = /\bclass\s*=\s*["'][^"']*\bxw1\b[^"']*["'][^>]*>([^<]{1,40})</i.exec(scope);
	const picked = nav || named || strong;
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
 * The daily credit panel: whether today was already claimed, the streak, the
 * credit readout, and the claim form itself.
 *
 * The strongest signal is the form: a page that still offers a submittable
 * red packet has one left to claim. Wording alone is only a fallback, because
 * the unclaimed desktop page also explains the cycle in prose.
 */
export function parseCheckinState(html) {
	const s = String(html || '');
	const text = textOf(s);
	const creditForm = parseCreditForm(s);
	const claimedWording = /已连续|已领取|今日已领|明天再来/.test(text) && !/点击拆红包/.test(text);
	const checked = creditForm.found ? false : claimedWording;
	// Only the claimed form may set the streak. The unclaimed page explains the
	// cycle in prose ("连续6天领取红包后，在每个周期的第7天…"); a loose match on
	// that sentence reports 6 days of streak to someone who last claimed 31
	// days ago (observed on the real desktop page 2026-11-27).
	// Claimed page (observed 2026-11-27): 「已经连续 1 天坚持领取红包了」.
	const streakMatch = /已(?:经)?连续\s*(\d+)\s*天/.exec(text);
	// Only a labelled balance counts: the live page has no balance readout, and
	// "金币红包： 18" is the title of a seasonal packet in the bonus table.
	// A printed balance is "金币: 128" or "金币 158"; "金币红包： 18" is a packet
	// title (the word continues), and "10个金币 的大礼包" is prose about a bonus.
	const quotaMatch = /(?:金币数|金币|积分)\s*[:：]?\s*([\d.]+)/.exec(text) || /([\d.]+)\s*(?:个)?金币\s*$/.exec(text);
	return {
		checked: Boolean(checked),
		streakDays: streakMatch ? Number(streakMatch[1]) : null,
		quotaText: quotaMatch ? quotaMatch[0].trim() : null,
		formhash: creditForm.fields.find((f) => f.name === 'formhash')?.value || extractFormhash(s),
		creditForm,
	};
}

/**
 * The daily red-packet form, read the way every other form here is read: from
 * the page in hand, never from hard-coded field names.
 *
 * Two properties are load-bearing:
 *   1. Only hidden inputs are replayed verbatim (formhash and friends).
 *   2. The packet option is whatever the page itself pre-selected. The page
 *      offers a 每日冒险型 packet that can cost the user 4 coins; picking a
 *      radio ourselves would be spending someone else's money, so an
 *      unchecked radio group is refused. Since 2026-12 the site may instead
 *      fix the packet in a hidden getmode input; with no radio group at all
 *      there is nothing to guess, so that hidden field is replayed verbatim.
 *
 * @returns {{found:boolean, action:string|null, fields:Array<{name:string,value:string}>, mode:{name:string,value:string}|null, submit:{name:string,value:string}|null, note:string}}
 */
export function parseCreditForm(html) {
	const s = String(html || '');
	let refused = null;
	for (const form of formsOf(s)) {
		const inputs = inputsOf(form.inner);
		const hidden = inputs.filter((a) => (a.type || '').toLowerCase() === 'hidden' && a.name);
		const formhash = hidden.find((a) => a.name === 'formhash');
		const radios = inputs.filter((a) => (a.type || '').toLowerCase() === 'radio' && a.name);
		const checkedRadio = radios.find((a) => a.checked !== undefined);
		// 2026-12: the site can fix the packet through a hidden getmode instead
		// of a checked radio. With no radio group there is nothing to guess —
		// the hidden field already carries the page's own choice, replayed
		// verbatim. A radio group with no checked option still refuses: picking
		// one could spend coins on the 冒险型 packet.
		const hasRadios = radios.length > 0;
		const submitInput = inputs.find((a) => (a.type || '').toLowerCase() === 'submit' && a.name);
		let submit = submitInput ? { name: submitInput.name, value: submitInput.value ?? '' } : null;
		if (!submit) {
			const buttons = [];
			const re = /<button\b([^>]*)>/gi;
			let bm;
			while ((bm = re.exec(form.inner))) buttons.push(attrsOf(bm[1]));
			const named = buttons.find((a) => a.name);
			if (named) submit = { name: named.name, value: named.value ?? '' };
		}
		// The claim form is the one carrying the token and a way to submit it.
		if (!formhash && !submit) continue;
		if (!form.attrs.action) { refused = '领取表单没有 action，站点可能改版了'; continue; }
		if (!formhash) { refused = '领取表单里没有 formhash，站点可能改版了'; continue; }
		if (!submit) { refused = '领取表单里没有找到提交按钮，站点可能改版了'; continue; }
		if (hasRadios && !checkedRadio) {
			refused = '领取页没有预选红包类型：为避免替你选到可能扣金币的「冒险型」，本次没有提交';
			continue;
		}
		return {
			found: true,
			action: form.attrs.action,
			fields: hidden.map((a) => ({ name: a.name, value: a.value ?? '' })),
			mode: checkedRadio ? { name: checkedRadio.name, value: checkedRadio.value ?? '' } : null,
			submit,
			note: checkedRadio
				? '已读到领取表单：按页面预选的红包类型提交'
				: '已读到领取表单：红包类型由页面隐藏字段固定，按原样提交',
		};
	}
	return {
		found: false,
		action: null,
		fields: [],
		mode: null,
		submit: null,
		note: refused || '这一页没有找到领取红包的表单，可能今天已经领过，或者站点改版了',
	};
}

/** The <option> children of one <select>, with their selected flag. */
function optionsOf(inner) {
	const out = [];
	const re = /<option\b([^>]*)>([\s\S]*?)<\/option>/gi;
	let m;
	while ((m = re.exec(String(inner || '')))) {
		const attrs = attrsOf(m[1]);
		const label = textOf(m[2]);
		out.push({
			value: attrs.value === undefined ? label : attrs.value,
			label,
			selected: attrs.selected !== undefined,
		});
	}
	return out;
}

/**
 * Every named control inside a form fragment — input, textarea and select.
 *
 * The live post form is not a handful of hidden inputs: it carries a category
 * select, nine info fields, a reward field and a dozen radio/checkbox controls
 * whose checked defaults the browser submits. Posting only the hidden fields
 * produced a rule-breaking post (the board closes 文献信息不全 threads), so the
 * whole control set is read here and submitted the way a browser would.
 */
function controlsOf(html) {
	const s = String(html || '');
	const out = [];
	let m;
	const input = /<input\b([^>]*)>/gi;
	while ((m = input.exec(s))) {
		const attrs = attrsOf(m[1]);
		const type = (attrs.type || 'text').toLowerCase();
		const implicit = type === 'checkbox' || type === 'radio' ? 'on' : '';
		out.push({
			name: attrs.name || '',
			type,
			value: attrs.value === undefined ? implicit : attrs.value,
			checked: attrs.checked !== undefined,
			disabled: attrs.disabled !== undefined,
			options: [],
		});
	}
	const area = /<textarea\b([^>]*)>([\s\S]*?)<\/textarea>/gi;
	while ((m = area.exec(s))) {
		const attrs = attrsOf(m[1]);
		out.push({
			name: attrs.name || '',
			type: 'textarea',
			// A browser drops exactly one leading newline after the start tag.
			value: m[2].replace(/^\r?\n/, ''),
			checked: false,
			disabled: attrs.disabled !== undefined,
			options: [],
		});
	}
	const select = /<select\b([^>]*)>([\s\S]*?)<\/select>/gi;
	while ((m = select.exec(s))) {
		const attrs = attrsOf(m[1]);
		out.push({
			name: attrs.name || '',
			type: 'select',
			value: '',
			checked: false,
			disabled: attrs.disabled !== undefined,
			options: optionsOf(m[2]),
		});
	}
	return out.filter((c) => c.name);
}

/** Required hidden fields for a new-thread post; a missing one is a contract break. */
const REQUIRED_HELP_FIELDS = ['formhash'];

/**
 * The new-thread form: where it posts and which hidden fields it needs.
 * Returns action:null when no post form is on the page at all.
 */
export function parseHelpForm(html) {
	const all = formsOf(String(html || ''));
	// The live post page opens with a password overlay and a search box; the
	// post form is the one with id=postform (or, failing that, the form that
	// carries the anti-CSRF token). The first form on the page is the overlay.
	const form =
		all.find((f) => (f.attrs.id || '') === 'postform') ||
		all.find((f) => /\bname\s*=\s*["']formhash["']/i.test(f.inner)) ||
		firstFormOf(String(html || ''));
	if (!form) return { action: null, fields: [], missing: REQUIRED_HELP_FIELDS.slice(), controls: [] };
	const fields = inputsOf(form.inner)
		.filter((a) => (a.type || '').toLowerCase() === 'hidden' && a.name)
		.map((a) => ({ name: a.name, value: a.value ?? '' }));
	const present = new Set(fields.map((f) => f.name));
	const missing = REQUIRED_HELP_FIELDS.filter((name) => !present.has(name));
	return { action: form.attrs.action || null, fields, missing, controls: controlsOf(form.inner) };
}

/**
 * Split a thread page into per-post fragments.
 *
 * The live board (observed 2026-11-27) has no phpBB-style div.post at all: every
 * floor is a `<tbody id="pidN">` block. Matching only div.post returned zero
 * segments on every real thread, which would have kept 应助 detection blind
 * forever, so the pid tbody is the primary shape and div.post stays as a
 * fallback for the older markup.
 */
function postSegments(html) {
	const s = String(html || '');
	const starts = [];
	const re = /<tbody\b[^>]*\bid\s*=\s*["']pid\d+["'][^>]*>/gi;
	let m;
	while ((m = re.exec(s))) starts.push(m.index);
	if (!starts.length) {
		const legacy = /<div\b[^>]*\bclass\s*=\s*["'][^"']*\bpost\b[^"']*["'][^>]*>/gi;
		while ((m = legacy.exec(s))) starts.push(m.index);
	}
	if (!starts.length) {
		const byId = /<div\b[^>]*\bid\s*=\s*["']post_\d+["'][^>]*>/gi;
		while ((m = byId.exec(s))) starts.push(m.index);
	}
	starts.sort((a, b) => a - b);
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
 * Netdisk deliveries pasted into a reply.
 *
 * On this board a 应助 is not a forum attachment: 应助者必读 requires "将文献上传到
 * 公共网络空间", and real answered threads carry a pan.baidu.com link plus an
 * extraction code in the reply text (observed 2026-11-27). The link itself is
 * wrapped in muchong's redirector (url.php?s=<base64>), so the real target has
 * to be decoded — the wrapper is useless to the user and hides the host.
 */
function deliveryLinksOf(segmentText) {
	const out = [];
	const seen = new Set();
	const re = /(https?:\/\/[^\s"'<>()\]]+)/gi;
	let m;
	while ((m = re.exec(segmentText))) {
		let url = m[1].replace(/[.,;。，；）)】\]]+$/, '');
		const wrapped = /[?&](?:amp;)?s=([A-Za-z0-9%+/=_-]+)/.exec(url);
		if (/\/url\.php/i.test(url) && wrapped) {
			try {
				const decoded = Buffer.from(decodeURIComponent(wrapped[1]), 'base64').toString('utf8');
				if (/^https?:\/\//i.test(decoded)) url = decoded;
			} catch {
				/* not a redirector payload we can decode — keep the raw href */
			}
		}
		if (!/^https?:\/\//i.test(url)) continue;
		if (/\/(?:bbs\/)?(?:forum|post|space|misc|memcp|logging|home|url)\.php/i.test(url)) continue;
		if (/muchong\.com/i.test(url)) continue;
		if (seen.has(url)) continue;
		seen.add(url);
		out.push({ url, code: null });
	}
	// "提取码: k8ty" follows the link; pair each code with the nearest link.
	const codeRe = /(?:提取码|密码|访问码)\s*[:：]?\s*([0-9a-zA-Z]{4,8})/g;
	while ((m = codeRe.exec(segmentText))) {
		const code = m[1];
		const owner = out.find((l) => !l.code);
		if (owner) owner.code = code;
		else if (out.length) out[out.length - 1].code = code;
	}
	return out;
}

/**
 * The replies of one thread, each with its own attachments and deliveries.
 *
 * Floor number is read from `pls_info` ("1楼"), not from the pid order: the live
 * page emits pid blocks out of order, so positional numbering would mislabel
 * every quote. Author comes from `div.pls_user h3 a` and the body from `t_fsz`.
 */
export function parseReplyList(html) {
	const s = String(html || '');
	const tidMatch = /\btid=(\d+)/.exec(s) || /\bt-(\d+)-/.exec(s);
	const replies = postSegments(s).map((segment) => {
		const authorBlock = /<(?:div|td)\b[^>]*\bclass\s*=\s*["'][^"']*\bpls_user\b[^"']*["'][^>]*>[\s\S]{0,240}?<a\b[^>]*>([\s\S]{0,60}?)<\/a>/i.exec(segment);
		const authorLink = linksOf(segment).find((l) => /space-uid-\d+/.test(l.href));
		const legacyAuthor = /<div\b[^>]*\bclass\s*=\s*["'][^"']*\bauthi\b[^"']*["'][^>]*>([\s\S]{0,300}?)<\/div>/i.exec(segment);
		const bodyMatch =
			/<div\b[^>]*\bclass\s*=\s*["'][^"']*\bt_fsz\b[^"']*["'][^>]*>([\s\S]*?)<\/div>/i.exec(segment) ||
			/<div\b[^>]*\bclass\s*=\s*["'][^"']*\bt_f\b[^"']*["'][^>]*>([\s\S]*?)<\/div>/i.exec(segment);
		const infoBlock = /<div\b[^>]*\bclass\s*=\s*["'][^"']*\bpls_info\b[^"']*["'][^>]*>([\s\S]{0,400}?)<\/div>/i.exec(segment);
		const infoText = infoBlock ? textOf(infoBlock[1]) : '';
		const floorText = /(\d+)\s*楼/.exec(infoText) || /(\d+)\s*楼/.exec(textOf(segment));
		const legacyFloor = /\bpost_(\d+)/.exec(segment) || /#\s*(\d+)\s*(?:楼|<)/.exec(segment);
		const dateMatch = /(\d{4}-\d{1,2}-\d{1,2}(?:\s+\d{1,2}:\d{2}(?::\d{2})?)?)/.exec(infoText) || /(\d{4}-\d{1,2}-\d{1,2}(?:\s+\d{1,2}:\d{2})?)/.exec(segment);
		const body = bodyMatch ? textOf(bodyMatch[1]) : '';
		return {
			floor: floorText ? floorText[1] : legacyFloor ? legacyFloor[1] : null,
			author: authorBlock ? textOf(authorBlock[1]) : authorLink ? authorLink.text : legacyAuthor ? textOf(legacyAuthor[1]) : null,
			postedAt: dateMatch ? dateMatch[1] : null,
			text: body,
			attachments: attachmentsOf(segment),
			links: deliveryLinksOf(body),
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
 * The rating buttons attached to each reply. On the live thread a 应助 floor
 * carries onclick="return showkarma(fid,tid,pid,postkey);" — that (not a guess
 * at misc.php parameters) is where the rating entry really lives.
 */
export function parseKarmaEntries(html) {
  const s = String(html || '');
  const out = [];
  const seen = new Set();
  const re = /showkarma\s*\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)/gi;
  let m;
  while ((m = re.exec(s))) {
    const key = m[3];
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ fid: m[1], tid: m[2], pid: m[3], postkey: m[4] });
  }
  return out;
}

/**
 * The karma form returned by misc.php?action=karma. Its submit is an AJAX
 * frame, so the answer has to be read with parseAjaxReply, not parseLoginState.
 */
export function parseKarmaForm(html) {
  const s = String(html || '');
  const all = formsOf(s);
  const form = all.find((f) => (f.attrs.id || '').startsWith('karmaform_'))
    || all.find((f) => /action=karma/i.test(f.attrs.action || ''));
  if (!form) return { found: false, action: null, pid: null, fields: [], helpGrades: [], missing: ['formhash'] };
  const fields = inputsOf(form.inner)
    .filter((a) => (a.type || '').toLowerCase() === 'hidden' && a.name)
    .map((a) => ({ name: a.name, value: a.value ?? '' }));
  const present = new Set(fields.map((f) => f.name));
  const pidFromForm = /(?:^|_)karmaform_(\d+)/.exec(form.attrs.id || '');
  const pidField = fields.find((f) => f.name === 'pid');
  const helpGrades = [];
  const gradeRe = /<input\b[^>]*\bname\s*=\s*["']help_grade["'][^>]*>/gi;
  let gm;
  while ((gm = gradeRe.exec(form.inner))) {
    const v = /(?:^|\s)value\s*=\s*["']([^"']*)["']/i.exec(gm[0]);
    if (v && !helpGrades.includes(v[1])) helpGrades.push(v[1]);
  }
  return {
    found: true,
    action: form.attrs.action || null,
    pid: pidFromForm ? pidFromForm[1] : pidField ? pidField.value : null,
    fields,
    helpGrades,
    missing: ['formhash'].filter((name) => !present.has(name)),
  };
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
 * Which origins may ever receive the session cookie. Everything else —
 * look-alike hosts, plain http, a link an 应助者 pasted into a reply — is not
 * the site and must never see the cookie.
 *
 * The app template host (mapi.xmcimg.com) used to be allowed here on the
 * theory that the daily packet lived there. It does not: the desktop claim is
 * a plain form on muchong.com/bbs/memcp.php (observed 2026-11-27), and a cookie
 * copied out of a browser session is scoped to muchong.com anyway.
 */

export function isSiteUrl(url) {
	let u;
	try {
		u = new URL(String(url));
	} catch {
		return false;
	}
	if (u.protocol !== 'https:') return false;
	const host = u.hostname.toLowerCase();
	return SITE_HOSTS.has(host);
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


/**
 * A POST into the board's AJAX frame comes back as a script that writes the
 * outcome into div_newthread, not as a result page. It has no header, so
 * parseLoginState always calls it logged out — which is why every real
 * submission used to be misreported as an expired cookie (2026-11-28).
 * Returns null for ordinary pages, {message, url} for an AJAX verdict. `url`
 * is the thread address the callback passes on success (empty on refusal).
 */
export function parseAjaxReply(html) {
  const s = String(html || '');
  const isAjax = /parent\.document\.getElementById\s*\(/i.test(s)
    && (/ajax_callback\s*\(/i.test(s) || /popupmenu_inner/i.test(s));
  if (!isAjax) return null;
  let message = null;
  const popup = /popupmenu_inner[^>]*>([\s\S]{0,200}?)<\/div>/i.exec(s);
  if (popup) message = textOf(popup[1]);
  let url = null;
  const cb = /ajax_callback\s*\(([\s\S]{0,400}?)\)/i.exec(s);
  if (cb) {
    const args = cb[1];
    const msgM = /^\s*(['"])([\s\S]{0,200}?)\1/.exec(args);
    if (msgM && !message) message = textOf(msgM[2]);
    // The thread address is a later argument; there are two empty strings
    // before it, so a lazy two-group match would stop early and miss it.
    const threadM = /['"]([^'"]*t-\d+[^'"]*)['"]/i.exec(args);
    if (threadM) url = textOf(threadM[1]);
    const tidM = /(?:viewthread\.php\?tid=|tid=)(\d+)/i.exec(args);
    if (!url && tidM) url = 't-' + tidM[1] + '-1';
  }
  if (!message) {
    const one = /ajax_callback\s*\(\s*(['"])([\s\S]{0,200}?)\1/i.exec(s);
    if (one) message = textOf(one[2]);
  }
  return { message: message || null, url };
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
