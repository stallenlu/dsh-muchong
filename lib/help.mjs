/**
 * M2 — the literature-request post.
 *
 * Three guards sit in a fixed order, and each one fails *before* any request is
 * sent, which is what the tests assert (zero requests, not just a refusal):
 *
 *   1. diagnosis gate  — no contract, no post (`not_diagnosed`)
 *   2. duplicate gate  — the same title+body may only be posted once (`duplicate`)
 *   3. board gate      — the form must post to fid=158 and nothing else (`wrong_board`)
 *
 * And one structural rule: this module contains exactly one POST. There is no
 * loop and no retry, so one call can never become "a batch".
 */
import { BASE, formPost, MuchongError } from './session.mjs';
import { BOARD, isHelpBoardPath, parseBoardThreads, parseHelpForm, parseReplyList, threadIdOf } from './adapter.mjs';
import { requireDiagnosed } from './diagnose.mjs';
import { readState, writeState, mutateState, contentHash } from './store.mjs';

const HELP_FORM_URL = BASE + '/bbs/post.php?action=newthread&fid=' + BOARD.helpFid;
const TITLE_LIMIT = 80;
const BODY_MIN = 20;

/**
 * Compose the post text and warn about anything that would make it a poor ask.
 * Pure: no I/O, no network.
 */
export function draftHelp(input) {
	const rawTitle = String(input?.title ?? '').trim();
	const rawBody = String(input?.body ?? '').trim();

	const title = rawTitle.startsWith('求文献') ? rawTitle : '求文献：' + rawTitle;
	const body =
		rawBody +
		(rawBody ? '\n\n' : '') +
		'说明：本人因研究需要查找该文献，恳请有权限的虫友应助，仅用于本人学习与研究，不外传、不商用。先行谢过。';

	const warnings = [];
	if (!rawTitle) warnings.push('标题为空：请写清要哪一篇文献（题名或 DOI 都可以）。');
	else if (title.length > TITLE_LIMIT) warnings.push('标题超过 ' + TITLE_LIMIT + ' 字，发帖时可能被截断，建议精简。');
	if (rawBody.length < BODY_MIN) warnings.push('正文少于 ' + BODY_MIN + ' 字：补上题名、作者、年份、期刊或 DOI，应助会快很多。');

	return { title, body, boardPath: '/' + BOARD.helpPath, warnings };
}

/**
 * Resolve the form action to a board id, or null when it is not a muchong
 * new-thread endpoint. Look-alike hosts and plain http are rejected.
 */
function boardIdOf(action) {
	let u;
	try {
		u = new URL(String(action || ''), BASE);
	} catch {
		return null;
	}
	if (u.protocol !== 'https:') return null;
	if (!/^(?:www\.)?muchong\.com$/i.test(u.hostname)) return null;
	// The live form posts to /bbs/post.php (a relative action resolved against
	// /bbs/); older templates use forum.php. Both are the same endpoint.
	if (!/\/(?:bbs\/)?(?:post|forum)\.php$/i.test(u.pathname)) return null;
	if ((u.searchParams.get('mod') || '') !== 'post') return null;
	if ((u.searchParams.get('action') || '') !== 'newthread') return null;
	return u.searchParams.get('fid');
}

/**
 * Append a row to the ledger without dropping concurrent appends.
 * Keyed by hash, so a retry of the same content never duplicates the row.
 */
function appendRow(state, entry) {
	const rows = Array.isArray(state?.published) ? state.published : [];
	const key = entry && entry.hash;
	if (key && rows.some((row) => row && row.hash === key)) return rows;
	return [...rows, entry];
}

/**
 * Record one published row iff this hash is not already recorded.
 * Returns false when another call got there first, so the caller can report
 * `duplicate` instead of silently dropping the second submission.
 */
async function recordOnce(dir, entry) {
	let added = false;
	await mutateState(dir, (current) => {
		const rows = Array.isArray(current.published) ? current.published : [];
		const next = appendRow(current, entry);
		added = next !== rows;
		return { published: next };
	});
	return added;
}

/** The message for a submission that lost the record race. */
async function duplicateFail(hash, dir) {
	const state = await readState(dir);
	const row = (Array.isArray(state.published) ? state.published : []).find((p) => p && p.hash === hash);
	return {
		ok: false,
		status: 'duplicate',
		tid: row?.tid ?? null,
		url: row?.tid ? BASE + '/t-' + row.tid + '-1' : null,
		message:
			'这条求助在提交过程中已经被记录过一次了（同一份内容不会重复跟踪）：请到文献求助版核对；如果确实出现了两条相同主题，保留一条即可。',
	};
}

/**
 * Publish exactly one help thread.
 * @returns {Promise<{ok:boolean, status:string, tid:string|null, url:string|null, message:string}>}
 */
export async function publishHelp(dir, input, opts = {}) {
	const fail = (status, message) => ({ ok: false, status, tid: null, url: null, message });

	const draft = draftHelp(input);
	if (!String(input?.title ?? '').trim() || !String(input?.body ?? '').trim()) {
		return fail('failed', '标题和正文都不能为空：请先说明要哪一篇文献（可用 muchong_draft_help 生成草稿）。');
	}

	// ① diagnosis gate — the only thing that may run before any request.
	let contract;
	try {
		contract = await requireDiagnosed(dir);
	} catch (err) {
		if (err instanceof MuchongError) return fail(err.status, err.message);
		throw err;
	}

	// ② duplicate gate — comparing against what this plugin already posted.
	// This snapshot cannot be the last word: the POST in between is long enough
	// for an overlapping call to pass the same check, so the recording mutation
	// below re-checks the hash and reports `duplicate` instead of a second row.
	const state = await readState(dir);
	const hash = contentHash(draft.title, draft.body);
	const posted = (Array.isArray(state.published) ? state.published : []).find((p) => p && p.hash === hash);
	if (posted) {
		return fail(
			'duplicate',
			'这条求助已经发布过了（' +
				(posted.tid ? '主题 ' + posted.tid : '提交成功但主题号待确认，请到文献求助版核对') +
				'），不会重复发帖。需要再求助请换一篇文献。',
		);
	}

	// ③ board gate — read the form, then prove it posts to fid=158.
	let form;
	try {
		const page = await formPage(dir, opts.base);
		form = parseHelpForm(page.html);
	} catch (err) {
		if (err instanceof MuchongError) return fail(err.status, err.message);
		return fail('failed', '读取发帖页失败：' + describe(err));
	}

	const fid = boardIdOf(form.action);
	if (fid === null || fid !== String(BOARD.helpFid)) {
		return fail(
			'wrong_board',
			'发帖表单指向的不是文献求助版（需要 fid=' + BOARD.helpFid + '），已停止：本插件只在文献求助版发帖。',
		);
	}
	if (!form.action || (form.missing || []).length) {
		return fail(
			'site_changed',
			'发帖表单缺少必要字段：' + (form.missing || []).join('、') + '。站点可能改版了，本次没有发帖，请重新运行结构诊断。',
		);
	}

	// ④ the single POST.
	const fields = form.fields.map((f) => [f.name, f.value]);
	fields.push(['subject', draft.title]);
	fields.push(['message', draft.body]);

	let page;
	try {
		page = await formPost(dir, new URL(form.action, BASE).toString(), {
			base: opts.base,
			referer: HELP_FORM_URL,
			fields,
		});
	} catch (err) {
		if (err instanceof MuchongError) return fail(err.status, err.message);
		return fail('failed', '发帖请求失败：' + describe(err));
	}

	// ⑤ record it, so the dedupe and the reply watcher both have the tid.
	// The post-submit URL is the most reliable address; Discuz result pages also
	// carry unrelated links (related threads, "return to board") that parse.
	const tid = threadIdOf(page.url) || threadIdOf(firstThreadLink(page.html)) || null;
	if (!tid) {
		// The submission already happened, so the thread exists on the site even
		// though its address was not readable. Forgetting it would defeat the
		// duplicate guard (a retry posts a twin — batch-posting territory) and the
		// watcher would never find its attachments, so it is recorded as pending.
		const pendingEntry = { hash, title: draft.title, pending: true, at: Date.now() };
		if (!(await recordOnce(dir, pendingEntry))) return duplicateFail(hash, dir);
		return {
			ok: true,
			status: 'published_pending',
			tid: null,
			url: null,
			message:
				'发帖请求已提交，但结果页里没读到主题地址，无法确认主题号：请到文献求助版人工确认（帖子可能正在审核）。同样的内容不会重复发布。',
		};
	}
	const url = BASE + '/t-' + tid + '-1';
	const entry = { hash, title: draft.title, tid, at: Date.now() };
	if (!(await recordOnce(dir, entry))) return duplicateFail(hash, dir);

	return {
		ok: true,
		status: 'published',
		tid,
		url,
		message: '已发布求助帖：' + draft.title + '（主题 ' + tid + '）。等虫友应助上传后，可以用「应助监测」下载并结帖。',
	};
}

/**
 * Resolve posts recorded as `published_pending`: their result page carried no
 * thread address, so the board listing is the only place the site still says
 * which tid that title became. Matching is exact on the text we posted, and an
 * ambiguous title resolves nothing — guessing could adopt a stranger's thread.
 *
 * @returns {Promise<{ok:boolean, status:string, resolved:Array, message:string}>}
 */
export async function backfillPending(dir, opts = {}) {
	const fail = (status, message) => ({ ok: false, status, resolved: [], message });
	let contract;
	try {
		contract = await requireDiagnosed(dir);
	} catch (err) {
		if (err instanceof MuchongError) return fail(err.status, err.message);
		throw err;
	}

	const state = await readState(dir);
	const published = Array.isArray(state.published) ? state.published : [];
	// A row without a hash cannot be deduped and would violate the tool schema,
	// so it is reported as unmatchable rather than silently emitted.
	const pending = published.filter((p) => p && p.pending === true && p.title && p.hash);
	if (pending.length === 0) return { ok: true, status: 'nothing_to_do', resolved: [], message: '没有待确认主题号的求助帖。' };

	const owner = String(contract?.self?.username ?? '').trim();
	if (!owner) return fail('site_changed', '账号诊断里没有记录用户名，无法确认帖子是不是本人的：请重新运行结构诊断。');

	let page;
	try {
		const { loggedInFetch } = await import('./session.mjs');
		page = await loggedInFetch(dir, BASE + '/' + BOARD.helpPath, { base: opts.base });
	} catch (err) {
		if (err instanceof MuchongError) return fail(err.status, err.message);
		return fail('failed', '读取文献求助版失败：' + describe(err));
	}

	// diagnose refuses a page whose address is not the board; the same rule
	// applies here, or a redirect into a notice page with a 'latest threads'
	// sidebar would be scanned for titles and could adopt a stranger's thread.
	if (!isHelpBoardPath(page.url)) {
		return fail('site_changed', '打开的不是文献求助版（可能被重定向了），本次没有确认任何主题号：请重新运行结构诊断。');
	}

	const listed = parseBoardThreads(page.html);
	const resolved = [];
	const bound = new Map();
	// One candidate's transport error must not throw away bindings already
	// verified: the next tick would redo the same work and still report nothing.
	let firstError = null;

	for (const p of pending) {
		const want = String(p.title).trim();
		const hits = listed.filter((t) => t.title.trim() === want);
		if (hits.length !== 1) continue;
		const candidate = hits[0].tid;
		// Exact title + unique is only proof while my own thread is on page one.
		// The opener is the check that actually holds, and it is the same one
		// listReplies/closeHelp run before touching anyone's thread.
		let opener = null;
		try {
			const { loggedInFetch } = await import('./session.mjs');
			const thread = await loggedInFetch(dir, BASE + '/t-' + candidate + '-1', { base: opts.base });
			const parsed = parseReplyList(thread.html);
			opener = parsed.replies?.[0]?.author ? String(parsed.replies[0].author).trim() : null;
		} catch (err) {
			if (err instanceof MuchongError && !firstError) firstError = err;
			continue;
		}
		if (opener !== owner) continue;
		bound.set(p.hash, candidate);
		resolved.push({ hash: p.hash, tid: candidate });
	}

	if (resolved.length === 0) {
		if (firstError) return fail(firstError.status, firstError.message);
		return {
			ok: true,
			status: 'not_found_yet',
			resolved: [],
			message: '文献求助版上还没有唯一匹配到你标题的帖子：可能仍在审核，稍后会自动再试；同名帖或他人帖不会猜。',
		};
	}

	// The GETs above take time; the rows are patched onto whatever is current
		// rather than onto the snapshot they were matched against.
	await mutateState(dir, (current) => {
		const rows = Array.isArray(current.published) ? current.published : [];
		return {
			published: rows.map((row) => {
				// Only a row still awaiting a tid may be bound: a concurrent run
				// may already have confirmed it, and that answer is just as valid.
				if (!row || row.pending !== true || !bound.has(row.hash)) return row;
				return { ...row, tid: bound.get(row.hash), pending: false };
			}),
		};
	});

	return {
		ok: true,
		status: 'resolved',
		resolved,
		message: '已确认 ' + resolved.length + ' 条待确认求助帖的主题号，应助监测可以跟踪它们了。',
	};
}
/** The form page, fetched through the shared logged-in transport. */
async function formPage(dir, base) {
	const { loggedInFetch } = await import('./session.mjs');
	return loggedInFetch(dir, HELP_FORM_URL, { base });
}

/**
 * The first thread link on a result page. Discuz emits these relative
 * (`t-1234-1-1.html`) as often as absolute, so every href is offered to
 * `threadIdOf` rather than matched with one brittle pattern.
 */
function firstThreadLink(html) {
	const re = /href\s*=\s*["']([^"']+)["']/gi;
	let m;
	while ((m = re.exec(String(html || '')))) {
		if (threadIdOf(m[1])) return m[1];
	}
	return null;
}

function describe(err) {
	return err && typeof err.message === 'string' ? err.message : '未知错误';
}