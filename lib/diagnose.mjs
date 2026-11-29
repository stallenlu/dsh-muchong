/**
 * M0 — the read-only structure probe, and the gate every write tool sits behind.
 *
 * A Discuz site can change its form action, hidden fields or reply markup at any
 * time. Rather than hard-coding those, this probe reads four pages once, records
 * what it actually saw into `state.contract`, and lets every later write refuse
 * to run (`not_diagnosed`) until a contract exists. When the contract later
 * drifts, tools stop with `site_changed` instead of guessing.
 *
 * The probe is read-only: four GETs, no form submissions. Its report is
 * structure only — section titles, ✅/⚠️ and one human sentence each. No HTML, no
 * cookie, no personal text ever leaves this module.
 */
import { BASE, loggedInFetch, MuchongError } from './session.mjs';
import { BOARD, isHelpBoardPath, parseLoginState, parseCheckinState, parseHelpForm, parseReplyList, parseCloseEntry } from './adapter.mjs';
import { readState, writeState } from './store.mjs';

const CHECKIN_URL = BASE + '/bbs/memcp.php?action=getcredit';
const BOARD_URL = BASE + '/' + BOARD.helpPath;
const HELP_FORM_URL = BASE + '/bbs/post.php?action=newthread&fid=' + BOARD.helpFid;

function threadUrl(tid) {
	return BASE + '/t-' + tid + '-1';
}

/**
 * Read the four structure pages and record the contract.
 * Never throws for a missing cookie or a drifting site: the caller renders the
 * report, so a partial answer is more useful than an exception.
 *
 * @returns {Promise<{ok:boolean, loggedIn:boolean, message:string, sections:Array, contract:object|null, contractReady:boolean}>}
 */
export async function diagnose(dir, opts = {}) {
	const base = opts.base;
	const sections = [];

	let checkin = null;
	let board = null;
	let helpForm = null;
	let thread = null;
	// The account name comes from the first page we already have in hand — it is
	// the only identity anchor ("only the user's own thread"), so no extra request.
	let username = null;

	// ── 1. credit / check-in page ──────────────────────────────────────────
	try {
		const page = await loggedInFetch(dir, CHECKIN_URL, { base });
		checkin = parseCheckinState(page.html);
		username = username || parseLoginState(page.html).username || null;
		// Evidence is the claim form (readable, pre-selected, submittable), not a
		// token that happens to sit on the page.
		const found = Boolean(checkin.creditForm?.found || checkin.checked);
		sections.push({
			key: 'checkin',
			title: '每日积分入口',
			found,
			note: found
				? checkin.checked
					? '已读到积分页，今天已领取' + (checkin.streakDays ? '（连续 ' + checkin.streakDays + ' 天）' : '')
					: '已读到积分页的领取表单，今天尚未领取（红包类型按页面预选：' + (checkin.creditForm?.mode?.value ?? '?') + '）'
				: '积分页里没找到领取入口，站点可能改版了',
		});
	} catch (err) {
		if (err instanceof MuchongError && err.status === 'not_logged_in') {
			return {
				ok: false,
				loggedIn: false,
				message: err.message,
				sections: [{ key: 'login', title: '登录态', found: false, note: '未导入有效的 Cookie，无法读取任何页面' }],
				contract: null,
				contractReady: false,
			};
		}
		sections.push({ key: 'checkin', title: '每日积分入口', found: false, note: '读取积分页失败：' + describe(err) });
	}

	// ── 2. literature-request board ────────────────────────────────────────
	try {
		const page = await loggedInFetch(dir, BOARD_URL, { base });
		// Structural evidence, not a keyword: a help board lists threads (or
		// links them relatively). A notice page, a redirect or a look-alike can
		// answer 200 and still be the wrong page — a 200 unlocks nothing.
		// The address must be the board *and* the page must look like one: after a
		// redirect the final URL is the evidence, not the fact that it answered 200.
		const looksLikeBoard = isHelpBoardPath(page.url) && (hasThreadLinks(page.html) || hasHelpBoardForm(page.html));
		board = { looksLikeBoard };
		// The live credit page carries no identity marker; the board page always
		// renders the account nav, so that is where the name is read from.
		if (looksLikeBoard) username = parseLoginState(page.html).username || username;
		sections.push({
			key: 'board',
			title: '文献求助版',
			found: looksLikeBoard,
			note: looksLikeBoard ? '文献求助版可以正常读取' : '打开的不是文献求助版，已停止（不会在别的版块发帖）',
		});
	} catch (err) {
		sections.push({ key: 'board', title: '文献求助版', found: false, note: '读取文献求助版失败：' + describe(err) });
	}

	// ── 3. new-thread form ─────────────────────────────────────────────────
	try {
		const page = await loggedInFetch(dir, HELP_FORM_URL, { base });
		helpForm = parseHelpForm(page.html);
		const missing = helpForm.missing || [];
		const found = Boolean(helpForm.action) && missing.length === 0;
		sections.push({
			key: 'helpForm',
			title: '发帖表单',
			found,
			note: found
				? '发帖表单字段齐全，可以按页面自带的字段发布求助'
				: missing.length
					? '发帖表单缺少必要字段：' + missing.join('、') + '（站点改版时会这样）'
					: '发帖页里没找到可提交的表单，站点可能改版了',
		});
	} catch (err) {
		sections.push({ key: 'helpForm', title: '发帖表单', found: false, note: '读取发帖页失败：' + describe(err) });
	}

	// ── 4. own thread (only if one was published) ──────────────────────────
	const state = await readState(dir);
	const published = Array.isArray(state.published) ? state.published : [];
	const own = published.length ? published[published.length - 1] : null;
	if (!own || !own.tid) {
		sections.push({
			key: 'thread',
			title: '本人求助帖',
			found: false,
			note: '尚无本人求助帖，发布后重新诊断即可校验回复与附件结构',
		});
	} else {
		try {
			const page = await loggedInFetch(dir, threadUrl(own.tid), { base });
			const replies = parseReplyList(page.html);
			const close = parseCloseEntry(page.html);
			const attachmentFound = replies.replies.some((r) => Array.isArray(r.attachments) && r.attachments.length > 0);
			// The board delivers through netdisk links, so an `aid=`-only check would
			// report "no answer" on a thread that already has one.
			const deliveryCount = replies.replies.reduce((n, r) => n + (Array.isArray(r.links) ? r.links.length : 0), 0);
			thread = {
				tid: String(own.tid),
				replyCount: replies.replies.length,
				attachmentFound,
				deliveryCount,
				closeEntry: { hasClose: Boolean(close.closeForm), hasAdopt: Boolean(close.adoptUrl) },
			};
			const found = replies.replies.length > 0 || Boolean(close.closeForm || close.adoptUrl);
			sections.push({
				key: 'thread',
				title: '本人求助帖',
				found,
				note: found
					? '已读到本人求助帖：' +
						replies.replies.length +
						' 层回复，' +
						(attachmentFound ? '论坛附件可识别' : '没有论坛附件') +
						(deliveryCount ? '，' + deliveryCount + ' 个网盘应助链接可识别' : '，暂未发现网盘应助链接') +
						(close.closeForm || close.adoptUrl ? '，结帖入口可用' : '，可用 muchong_score_help 给应助楼层评分；网盘应助在配置了百度凭据后可自动代下')
					: '本人求助帖里既没读到回复，也没找到结帖入口，站点可能改版了',
			});
		} catch (err) {
			sections.push({ key: 'thread', title: '本人求助帖', found: false, note: '读取本人求助帖失败：' + describe(err) });
		}
	}

	// ── the contract, and whether it is safe to enable writes ──────────────
	const contract = {
		self: { username },
		checkin: {
			hasCreditEntry: Boolean(checkin && (checkin.formhash || checkin.checked)),
			formhashFound: Boolean(checkin && checkin.formhash),
		},
		helpForm: {
			action: helpForm ? helpForm.action || null : null,
			fields: helpForm ? helpForm.fields || [] : [],
			missing: helpForm ? helpForm.missing || [] : ['action'],
		},
		replyParse: { attachmentFound: thread ? thread.attachmentFound : false },
		closeEntry: thread ? thread.closeEntry : { hasClose: false, hasAdopt: false },
		capturedAt: Date.now(),
	};

	const contractReady =
		Boolean(contract.helpForm.action) &&
		contract.helpForm.missing.length === 0 &&
		contract.checkin.hasCreditEntry === true &&
		Boolean(username) &&
		board?.looksLikeBoard === true;

	if (contractReady) {
		await writeState(dir, { diagnosedAt: Date.now(), contract });
	}

	return {
		ok: true,
		loggedIn: Boolean(username),
		message: contractReady
			? '结构诊断完成，可以开始使用：每日积分、求助发布、应助下载与结帖均已就绪。'
			: '结构诊断完成，但站点结构与预期不一致（见下方小节）：发布、下载、结帖会保持禁用，直到结构恢复。',
		sections,
		contract,
		contractReady,
	};
}

/** A thread link means a board listing, not a notice page. */
function hasThreadLinks(html) {
	const re = /href\s*=\s*["'][^"']*t-(\d+)(?:[-.?#"'])/gi;
	const seen = new Set();
	let m;
	while ((m = re.exec(String(html || '')))) {
		seen.add(m[1]);
		if (seen.size >= 1) return true;
	}
	return false;
}

/** The board's own new-thread form (fid=158) is equally conclusive. */
function hasHelpBoardForm(html) {
	return /action=["'][^"']*fid=158\b/i.test(String(html || ''));
}

function describe(err) {
	const result = err && typeof err.message === 'string' ? err.message : '未知错误';
	return result;
}

/**
 * The write gate: every tool that posts, downloads or closes calls this first.
 * @returns {Promise<object>} the recorded contract
 */
export async function requireDiagnosed(dir) {
	const state = await readState(dir);
	if (!state.diagnosedAt || !state.contract) {
		throw new MuchongError(
			'not_diagnosed',
			'尚未完成账号诊断：请先在面板导入 Cookie 并运行一次结构诊断，之后才会真正发帖/下载/结帖',
		);
	}
	return state.contract;
}
