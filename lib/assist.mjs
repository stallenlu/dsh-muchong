/**
 * M3a — read the answers on my own help thread, and download the files.
 *
 * Two guards run before any attachment request: the diagnosis gate, and the
 * owner check (the opening post must be mine). Downloads are idempotent by
 * ledger: an attachment id already in `state.downloaded` is never fetched
 * again, so repeated polling cannot re-download the same paper.
 */
import { mkdir, writeFile, access } from 'node:fs/promises';
import { join, basename, extname } from 'node:path';
import { request, errorMessage } from './http.mjs';
import { BASE, loggedInFetch, formPost, MuchongError } from './session.mjs';
import { parseReplyList, parseCloseEntry } from './adapter.mjs';
import { requireDiagnosed } from './diagnose.mjs';
import { readState, writeState, loadCookie } from './store.mjs';
import { decodePage } from './http.mjs';
import { downloadBaiduLink } from './netdisk.mjs';

const ATTACHMENT_TIMEOUT_MS = 120000;
// Scanned papers are routinely past the transport's 8 MB default; a false
// `network` failure would read as an outage and hide the real cause.
const ATTACHMENT_MAX_BYTES = 64 * 1024 * 1024;

/** Per-thread serialization: the poll loop and a manual call can overlap. */
const threadLocks = new Map();

function withThreadLock(tid, fn) {
	const key = String(tid);
	const previous = threadLocks.get(key) || Promise.resolve();
	const run = previous.then(fn, fn);
	// Keep the chain alive after a rejection, and drop it once it is the tail.
	const tail = run.then(
		() => {},
		() => {},
	);
	threadLocks.set(key, tail);
	tail.then(() => {
		if (threadLocks.get(key) === tail) threadLocks.delete(key);
	});
	return run;
}

/** A listing-shaped refusal (the download path adds `files` itself). */
function fail(status, message) {
	return { ok: false, status, tid: null, replies: [], newAttachments: [], deliveries: [], message };
}

function describe(err) {
	return err && typeof err.message === 'string' ? err.message : '未知错误';
}

function pageUrl(tid) {
	return BASE + '/t-' + encodeURIComponent(String(tid)) + '-1';
}

function attachmentUrl(aid) {
	return BASE + '/forum.php?mod=attachment&aid=' + encodeURIComponent(aid);
}

/** The opening post's author, which is how we prove the thread is mine. */
function openingAuthor(replies) {
	const first = Array.isArray(replies) ? replies[0] : null;
	return first && typeof first.author === 'string' ? first.author.trim() : null;
}

/**
 * Read one thread page and report its answers plus the attachments that have
 * not been downloaded yet.
 */
export async function listReplies(dir, tid, opts = {}) {
	let contract;
	try {
		contract = await requireDiagnosed(dir);
	} catch (err) {
		if (err instanceof MuchongError) return fail(err.status, err.message);
		throw err;
	}

	const id = String(tid || '').trim();
	if (!/^\d+$/.test(id)) return fail('failed', '主题号不正确：请传入求助帖地址里的数字（例如 15060481）。');

	let page;
	try {
		page = await loggedInFetch(dir, pageUrl(id), { base: opts.base });
	} catch (err) {
		if (err instanceof MuchongError) return fail(err.status, err.message);
		return fail('failed', '读取主题页失败：' + describe(err));
	}

	const parsed = parseReplyList(page.html);
	const owner = String(contract?.self?.username ?? '').trim();
	if (!owner) return fail('site_changed', '账号诊断里没有记录用户名，无法确认这是不是本人帖子：请重新运行结构诊断。');
	if (openingAuthor(parsed.replies) !== owner) {
		return fail('wrong_thread', '这个主题不是本人发布的求助帖（楼主不是 ' + owner + '），本插件只处理自己发的求助，不会读取他人帖子的附件。');
	}

	const state = await readState(dir);
	const known = new Set((Array.isArray(state.downloaded) ? state.downloaded : []).map((x) => x && x.aid));
	const all = [];
	for (const reply of parsed.replies) {
		for (const att of reply.attachments || []) {
			if (!all.some((x) => x.aid === att.aid)) all.push(att);
		}
	}
	const newAttachments = all.filter((att) => !known.has(att.aid));

	// On this board a 应助 is normally a netdisk link pasted into the reply, not a
	// forum attachment (应助者必读: 应助者请将文献上传到公共网络空间). Surfacing those
	// links is the whole point of the listing; pretending the thread is empty just
	// because it has no `aid=` attachment made every real answer invisible.
	const deliveries = [];
	for (const reply of parsed.replies) {
		for (const link of reply.links || []) {
			if (deliveries.some((x) => x.url === link.url)) continue;
			deliveries.push({
				floor: reply.floor ?? null,
				author: reply.author ?? null,
				url: link.url,
				code: link.code ?? null,
			});
		}
	}

	const parts = [];
	if (all.length > 0) {
		parts.push(newAttachments.length === 0
			? '附件都已下载过（共 ' + all.length + ' 个），无需重复下载。'
			: '发现 ' + newAttachments.length + ' 个还没下载的附件。');
	}
	if (deliveries.length > 0) {
		parts.push('发现 ' + deliveries.length + ' 个网盘应助链接：文献版把文献放在公共网盘里——配置了百度登录凭据时 muchong_download 会自动代下，未配置则列出链接供手动下载。');
	}
	if (parts.length === 0) parts.push('这条求助帖还没有应助：继续等待即可，本插件会按轮询间隔再看。');

	return { ok: true, status: 'ok', tid: id, replies: parsed.replies, newAttachments, deliveries, message: parts.join('') };
}

/** A file name that cannot escape the output directory. */
function buildSafeFileName(att, tid, contentType) {
	const raw = typeof att?.name === 'string' ? att.name.trim() : '';
	let name = raw ? basename(raw).replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_') : '';
	if (!name || name === '.' || name === '..') {
		const aid = String(att?.aid ?? '');
		const stem = (tid || 'thread') + '-' + aid.replace(/[^A-Za-z0-9]/g, '').slice(0, 8);
		const ext = extensionFor(contentType);
		name = stem + ext;
	}
	return name;
}

function extensionFor(contentType) {
	const type = String(contentType || '').toLowerCase();
	if (type.includes('pdf')) return '.pdf';
	if (type.includes('zip')) return '.zip';
	if (type.includes('msword')) return '.doc';
	if (type.includes('officedocument')) return '.docx';
	if (type.includes('html')) return '.html';
	return '.bin';
}

/** Write without ever clobbering: `name (2).pdf`, `name (3).pdf`, ... */
async function writeUniqueFile(dir, name, bytes) {
	await mkdir(dir, { recursive: true });
	const ext = extname(name);
	const stem = ext ? name.slice(0, -ext.length) : name;
	for (let n = 1; n < 1000; n += 1) {
		const candidate = join(dir, n === 1 ? name : stem + ' (' + n + ')' + ext);
		try {
			await access(candidate);
			continue;
		} catch {
			await writeFile(candidate, bytes, { flag: 'wx' });
			return candidate;
		}
	}
	throw new Error('无法为附件生成不重名的文件名');
}

/** Fetch one attachment as the logged-in user; the body is raw bytes. */
async function fetchAttachment(dir, aid, opts) {
	const cookie = await loadCookie(dir);
	if (!cookie) throw new MuchongError('not_logged_in', '登录已失效：请在面板重新导入 Cookie');
	const url = attachmentUrl(aid);
	const target = opts.base ? rewriteBase(url, opts.base) : url;
	const limit = Number.isFinite(opts.maxBytes) ? opts.maxBytes : ATTACHMENT_MAX_BYTES;
	let res;
	try {
		res = await request(target, {
			method: 'GET',
			cookie,
			timeoutMs: ATTACHMENT_TIMEOUT_MS,
			maxBytes: limit,
			signal: opts.signal,
		});
	} catch (err) {
		if (err && err.code === 'EABORTED') throw err;
		if (err && err.code === 'EBODYTOOLARGE') {
			// A real cause, not an outage: say so instead of blaming the network.
			throw new MuchongError(
				'failed',
				'附件超过单次下载上限（' + Math.round(limit / 1024 / 1024) + ' MB），已跳过：请在浏览器里手动下载。',
				{ cause: err },
			);
		}
		throw new MuchongError('network', '下载附件失败：' + errorMessage(err), { cause: err });
	}
	if (res.status === 404) return null;
	if (res.status === 401 || res.status === 403) {
		throw new MuchongError('not_logged_in', '下载附件被拒绝（可能登录已失效或没有权限）：请在面板重新导入 Cookie');
	}
	if (res.status === 429) throw new MuchongError('rate_limited', '小木虫返回 429：请求过于频繁，请稍后再试');
	if (res.status >= 500) throw new MuchongError('network', '小木虫返回 ' + res.status + '：站点暂时不可用，请稍后重试');
	if (res.status >= 400) return null;
	const contentType = String(res.headers?.['content-type'] || '');
	if (contentType.includes('text/html')) {
		const html = decodePage(res.body, res.headers);
		if (/登录|没有权限|不能下载/.test(html.slice(0, 4096))) {
			throw new MuchongError('not_logged_in', '附件页要求重新登录（或没有下载权限）：请在面板重新导入 Cookie');
		}
	}
	return { bytes: res.body, contentType };
}

function rewriteBase(url, base) {
	const target = new URL(url);
	const fake = new URL(base);
	target.protocol = fake.protocol;
	target.host = fake.host;
	return target.toString();
}

/**
 * Download every not-yet-downloaded attachment of one thread.
 * `status`: downloaded | already_downloaded | partial | wrong_thread | ...
 */
export async function downloadAttachments(dir, input, opts = {}) {
	return withThreadLock(input?.tid, () => downloadAttachmentsIn(dir, input, opts));
}

async function downloadAttachmentsIn(dir, input, opts = {}) {
	const listed = await listReplies(dir, input?.tid, opts);
	if (!listed.ok) return { ...listed, files: [] };

	if (listed.newAttachments.length === 0) {
		const deliveries = listed.deliveries || [];
		// The literature board usually delivers through pan.baidu.com links.
		// Fetch the first share with the logged-in credentials in bduss.key;
		// if credentials are absent, surface the links instead of faking a file.
		if (deliveries.length > 0) {
			const link = deliveries.find((d) => /pan\.baidu\.com\/s\//i.test(d.url || ''));
			if (link && !opts.noNetdisk) {
				try {
					const net = await downloadBaiduLink(dir, link.url + (link.code ? '?pwd=' + link.code : ''), {
						credentials: opts.credentials, credPath: opts.credPath,
						apiBase: opts.netdiskBase, outDir: input?.outDir, chunkSize: opts.chunkSize, tid: listed.tid,
					});
					// No credentials is not a failure: surface the links for manual download.
					const status = net.status === 'not_configured' ? 'link_only' : net.status;
					return {
						ok: status === 'link_only' ? true : net.ok, status, tid: listed.tid,
						replies: listed.replies, newAttachments: [], deliveries,
						files: net.files || [],
						message: status === 'link_only'
							? net.message + ' 链接：' + deliveries.map((d) => d.url + (d.code ? ' 提取码 ' + d.code : '')).join('；')
							: net.message,
					};
				} catch (err) {
					return { ok: false, status: 'failed', tid: listed.tid, replies: listed.replies, newAttachments: [], deliveries, files: [], message: '网盘下载失败：' + (err && err.message ? err.message : String(err)) };
				}
			}
			return {
				ok: true, status: 'link_only', tid: listed.tid,
				replies: listed.replies, newAttachments: [], deliveries, files: [],
				message: '这条求助的应助是网盘链接：请在浏览器里打开下面的链接（提取码一并列出）下载，或在本机数据目录的 bduss.key 写入百度登录凭据后由插件代下。',
			};
		}
		return {
			ok: true,
			status: 'already_downloaded',
			tid: listed.tid,
			replies: listed.replies,
			newAttachments: [],
			deliveries: [],
			files: [],
			message: listed.message,
		};
	}

	const outDir = input?.outDir || join(process.cwd(), 'muchong');
	const files = [];
	const failures = [];

	for (const att of listed.newAttachments) {
		let fetched;
		try {
			fetched = await fetchAttachment(dir, att.aid, opts);
		} catch (err) {
			if (err instanceof MuchongError && (err.status === 'not_logged_in' || err.status === 'rate_limited')) {
				return { ...fail(err.status, err.message), tid: listed.tid, replies: listed.replies, files };
			}
			failures.push({ aid: att.aid, name: att.name, reason: describe(err) });
			continue;
		}
		if (!fetched) {
			failures.push({ aid: att.aid, name: att.name, reason: '附件链接返回 404（可能已被删除或需要权限）' });
			continue;
		}

		const name = buildSafeFileName(att, listed.tid, fetched.contentType);
		const path = await writeUniqueFile(outDir, name, fetched.bytes);
		files.push({ aid: att.aid, path, bytes: fetched.bytes.length, name });
	}

	if (files.length) {
		const state = await readState(dir);
		const previous = Array.isArray(state.downloaded) ? state.downloaded : [];
		const added = files.map((f) => ({ tid: listed.tid, aid: f.aid, path: f.path, name: f.name, at: Date.now() }));
		await writeState(dir, { downloaded: [...previous, ...added] });
	}

	if (files.length === 0) {
		return {
			ok: false,
			status: 'failed',
			tid: listed.tid,
			replies: listed.replies,
			newAttachments: listed.newAttachments,
			deliveries: listed.deliveries || [],
			files,
			message: '附件下载失败：' + failures.map((f) => (f.name || f.aid) + ' — ' + f.reason).join('；'),
		};
	}

	const summary = '已下载 ' + files.length + ' 个附件到 ' + outDir + '：' + files.map((f) => basename(f.path)).join('、');
	const suffix = failures.length ? '；另有 ' + failures.length + ' 个失败：' + failures.map((f) => (f.name || f.aid)).join('、') : '';
	return {
		ok: failures.length === 0,
		status: failures.length ? 'partial' : 'downloaded',
		tid: listed.tid,
		replies: listed.replies,
		newAttachments: listed.newAttachments,
		deliveries: listed.deliveries || [],
		files,
		failures,
		message: summary + suffix,
	};
}

/**
 * Close my own help thread, but only once a download from it succeeded.
 *
 * The ordering is the guarantee: the ledger is checked before any request, and
 * a thread with no close form and no adopt link is reported as `site_changed`
 * rather than closed by replying — this plugin never posts a reply.
 *
 * @returns {Promise<{ok:boolean, status:string, tid:string|null, message:string}>}
 */
export async function closeHelp(dir, tid, opts = {}) {
	const fail = (status, message) => ({ ok: false, status, tid: null, message });

	// ① diagnosis gate.
	let contract;
	try {
		contract = await requireDiagnosed(dir);
	} catch (err) {
		if (err instanceof MuchongError) return fail(err.status, err.message);
		throw err;
	}

	const id = String(tid || '').trim();
	if (!/^\d+$/.test(id)) return fail('failed', '主题号不正确：请传入求助帖地址里的数字（例如 15060481）。');

	// ② the download gate — the core rule: nothing closes before a file landed.
	const state = await readState(dir);
	const downloaded = (Array.isArray(state.downloaded) ? state.downloaded : []).filter((x) => x && x.tid === id);
	if (downloaded.length === 0) {
		return fail(
			'not_downloaded',
			'这条求助还没有成功下载过应助内容，不会结帖：请先用 muchong_download 获取应助——文献版通常是网盘链接，配置了百度登录凭据时插件会自动代下；确认拿到文献后，用 muchong_score_help 给提供文献的楼层评分（同一楼层只评一次）。',
		);
	}
	const closedBefore = (Array.isArray(state.closed) ? state.closed : []).find((x) => x && x.tid === id);
	if (closedBefore) {
		return { ok: true, status: 'already_closed', tid: id, message: '这条求助之前已经结帖了，本次不再提交。' };
	}

	// ③ read the thread once: owner check and close entry come from the same page.
	let page;
	try {
		page = await loggedInFetch(dir, pageUrl(id), { base: opts.base });
	} catch (err) {
		if (err instanceof MuchongError) return fail(err.status, err.message);
		return fail('failed', '读取主题页失败：' + describe(err));
	}

	const owner = String(contract?.self?.username ?? '').trim();
	const parsed = parseReplyList(page.html);
	if (!owner) return fail('site_changed', '账号诊断里没有记录用户名，无法确认这是不是本人帖子：请重新运行结构诊断。');
	if (openingAuthor(parsed.replies) !== owner) {
		return fail('wrong_thread', '这个主题不是本人发布的求助帖（楼主不是 ' + owner + '），不会结帖。');
	}

	const entry = parseCloseEntry(page.html);

	// ④a close form: submit exactly its own fields, once.
	if (entry.closeForm) {
		try {
			await formPost(dir, new URL(entry.closeForm.action || pageUrl(id), BASE).toString(), {
				base: opts.base,
				referer: pageUrl(id),
				fields: (entry.closeForm.fields || []).map((f) => [f.name, f.value]),
			});
		} catch (err) {
			if (err instanceof MuchongError) return fail(err.status, err.message);
			return fail('failed', '结帖请求失败：' + describe(err));
		}
		await recordClosed(dir, id, 'form');
		return { ok: true, status: 'closed', tid: id, message: '已按结帖表单关闭求助帖（主题 ' + id + '）。' };
	}

	// ④b adopt link: follow it once.
	if (entry.adoptUrl) {
		try {
			await loggedInFetch(dir, new URL(entry.adoptUrl, BASE).toString(), { base: opts.base });
		} catch (err) {
			if (err instanceof MuchongError) return fail(err.status, err.message);
			return fail('failed', '采纳应助失败：' + describe(err));
		}
		await recordClosed(dir, id, 'adopt');
		return { ok: true, status: 'closed', tid: id, message: '已通过「采纳最佳应助」结束求助（主题 ' + id + '）。' };
	}

	// ④c neither entry — stop. Replying is not a closing mechanism here.
	// Live check (2026-11-27): the desktop board exposes no closing or rating
	// control at all — misc.php?action=rate answers 未定义操作 for every parameter
	// shape, forum.php is 404, and the owner's own thread carries only 回复/编辑/
	// 通知版主处理 plus 设置悬赏金币. So an honest answer is: this cannot be
	// automated, do it in the browser — not a guess at a hidden endpoint.
	return fail(
		'not_supported',
		'这楼没有找到结帖表单或「采纳最佳应助」入口。文献版真正的结帖方式是给应助楼层评分（★有帮助 / ★★★很有帮助 / ★★★★★最佳答案），金币会按版规转给应助者：请用 muchong_score_help 给提供文献的楼层评分，或到网页自行评分。本插件不会用回帖代替结帖。',
	);
}

async function recordClosed(dir, tid, via) {
	const state = await readState(dir);
	const previous = Array.isArray(state.closed) ? state.closed : [];
	await writeState(dir, { closed: [...previous, { tid, via, at: Date.now() }] });
}
