/**
 * M1 — the daily credit claim.
 *
 * The claim is idempotent by construction, not by trusting a local date stamp:
 * the first request reads the real credit panel, and if it already says "已连续 N
 * 天" we return immediately. A second call the same day therefore stops after
 * that one read instead of submitting anything, and the site's own state stays
 * the single source of truth.
 *
 * Check-in does not need the diagnosis gate (it publishes nothing publicly), but
 * it does need a cookie.
 */
import { MAPI_BASE, formPost, MuchongError } from './session.mjs';
import { parseCheckinState } from './adapter.mjs';
import { loadCookie, cookieFingerprint, readState } from './store.mjs';

const CREDIT_URL = MAPI_BASE + '/bbs/memcp.php';
const READ_BODY = [['action', 'getcredit'], ['_tpl', 'app'], ['target', '1']];

const NO_COOKIE = '尚未导入小木虫 Cookie：请在本机面板重新导入浏览器 Cookie 后再试';

function checkinFields(formhash) {
	return [
		['getmode', '1'],
		['creditsubmit', '1'],
		['formhash', formhash],
	];
}

/** How many recorded posts still have no confirmed thread id. */
function pendingCount(state) {
	const rows = Array.isArray(state?.published) ? state.published : [];
	return rows.filter((row) => row && row.pending === true).length;
}

/** One read of the credit panel. */
async function readPanel(dir, base) {
	return formPost(dir, CREDIT_URL, { base, fields: READ_BODY });
}

/**
 * Read-only account snapshot.
 * @returns {Promise<{ok:boolean, loggedIn:boolean, checkedToday:boolean|null, streakDays:number|null, quotaText:string|null, fingerprint:string|null, diagnosedAt:number|null, message:string}>}
 */
export async function status(dir, opts = {}) {
	// Read the ledger first: the pending count is local, and a user who just
	// cleared a broken cookie still needs to see the post that is stuck.
	const state = await readState(dir);
	const cookie = await loadCookie(dir);
	if (!cookie) {
		return {
			ok: false,
			loggedIn: false,
			checkedToday: null,
			streakDays: null,
			quotaText: null,
			fingerprint: null,
			diagnosedAt: state.diagnosedAt ?? null,
			pendingHelp: pendingCount(state),
			message: NO_COOKIE,
		};
	}

	const fingerprint = cookieFingerprint(cookie);
	try {
		const page = await readPanel(dir, opts.base);
		const parsed = parseCheckinState(page.html);
		const streak = parsed.streakDays ? '（已连续 ' + parsed.streakDays + ' 天）' : '';
		const quota = parsed.quotaText ? '，' + parsed.quotaText : '';
		return {
			ok: true,
			loggedIn: true,
			checkedToday: parsed.checked,
			streakDays: parsed.streakDays,
			quotaText: parsed.quotaText,
			fingerprint,
			diagnosedAt: state.diagnosedAt ?? null,
			pendingHelp: pendingCount(state),
			message: parsed.checked
				? '今天已领取积分' + streak + quota
				: '今天还没领取积分' + quota + '，可以运行「每日积分」领取',
		};
	} catch (err) {
		const failure = describeFailure(err);
		return {
			ok: false,
			loggedIn: failure.status !== 'not_logged_in',
			checkedToday: null,
			streakDays: null,
			quotaText: null,
			fingerprint,
			diagnosedAt: state.diagnosedAt ?? null,
			pendingHelp: pendingCount(state),
			message: failure.message,
		};
	}
}

/**
 * Claim today's credit, at most once.
 * @returns {Promise<{ok:boolean, status:string, gainedText:string|null, streakDays:number|null, quotaText:string|null, message:string}>}
 */
let claimChain = Promise.resolve();

export async function checkin(dir, opts = {}) {
	// Read-then-write across an await: two clicks on the panel button could both
	// see "unclaimed" and both submit. Serialize the whole claim.
	const run = claimChain.then(
		() => claimOnce(dir, opts),
		() => claimOnce(dir, opts),
	);
	claimChain = run.then(
		() => undefined,
		() => undefined,
	);
	return run;
}

async function claimOnce(dir, opts = {}) {
	const cookie = await loadCookie(dir);
	if (!cookie) {
		return {
			ok: false,
			status: 'not_logged_in',
			gainedText: null,
			streakDays: null,
			quotaText: null,
			message: NO_COOKIE,
		};
	}

	try {
		const before = parseCheckinState((await readPanel(dir, opts.base)).html);
		if (before.checked) {
			return {
				ok: true,
				status: 'already_checked',
				gainedText: null,
				streakDays: before.streakDays,
				quotaText: before.quotaText,
				message:
					'今天已经领取过积分' +
					(before.streakDays ? '（已连续 ' + before.streakDays + ' 天）' : '') +
					(before.quotaText ? '，' + before.quotaText : '') +
					'。没有重复领取。',
			};
		}

		if (!before.formhash) {
			return {
				ok: false,
				status: 'failed',
				gainedText: null,
				streakDays: before.streakDays,
				quotaText: before.quotaText,
				message: '积分页里没有找到领取所需的 formhash，站点可能改版了：本次没有提交领取，请运行结构诊断。',
			};
		}

		const after = parseCheckinState((await formPost(dir, CREDIT_URL, {
			base: opts.base,
			fields: checkinFields(before.formhash),
		})).html);

		const gained = gainedFrom(before, after);
		return {
			ok: true,
			status: 'checked_in',
			gainedText: gained,
			streakDays: after.streakDays,
			quotaText: after.quotaText,
			message:
				'今天还没领，已为你领取' +
				(gained ? '，+' + gained : '') +
				(after.streakDays ? '（已连续 ' + after.streakDays + ' 天）' : '') +
				(after.quotaText ? '，' + after.quotaText : '') +
				'。',
		};
	} catch (err) {
		const failure = describeFailure(err);
		return {
			ok: false,
			status: failure.status === 'not_logged_in' ? 'not_logged_in' : 'failed',
			gainedText: null,
			streakDays: null,
			quotaText: null,
			message: failure.message,
		};
	}
}

/** How much this claim added, when both panels quote a number. */
function gainedFrom(before, after) {
	const a = numberIn(after.quotaText);
	const b = numberIn(before.quotaText);
	if (a === null || b === null || a <= b) return null;
	return a - b;
}

function numberIn(text) {
	const m = /(\d+)/.exec(String(text ?? ''));
	return m ? Number(m[1]) : null;
}

function describeFailure(err) {
	if (err instanceof MuchongError) return { status: err.status, message: err.message };
	return { status: 'failed', message: '领取积分失败：' + (err && err.message ? err.message : '未知错误') };
}