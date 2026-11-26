/**
 * The poll loop: the only thing in this plugin that runs on its own.
 *
 * One tick walks the threads this account published, downloads anything new,
 * and closes a thread only when a download really succeeded. It never throws
 * into the timer: a failure is recorded on `lastTick.error` and the loop moves
 * to the next thread. Ticks do not overlap, and nothing runs at all until the
 * structure diagnosis has passed.
 */
import { readState, writeState } from './store.mjs';
import { listReplies, downloadAttachments, closeHelp } from './assist.mjs';
import { backfillPending } from './help.mjs';
import { checkin } from './checkin.mjs';

const DEFAULT_INTERVAL_MS = 5 * 60_000;

function intervalOf(cfg) {
	if (Number.isFinite(cfg?.intervalMs) && cfg.intervalMs > 0) return cfg.intervalMs;
	const minutes = Number.isFinite(cfg?.pollMinutes) ? cfg.pollMinutes : 5;
	return minutes > 0 ? minutes * 60_000 : DEFAULT_INTERVAL_MS;
}

function describe(err) {
	return err && typeof err.message === 'string' ? err.message : '未知错误';
}

/** Local calendar day, so the daily claim happens once per day, not per tick. */
function dayKey(at) {
	const d = new Date(at);
	return d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate();
}

/**
 * Should this tick claim the daily credit? The panel switch wins; without a
 * saved switch the configured default decides. Either way it is at most one
 * claim per calendar day, and only after a passing diagnosis.
 */
function checkinEnabled(state, cfg) {
	const saved = state && state.settings ? state.settings.checkinEnabled : undefined;
	if (saved !== undefined) return saved !== false;
	return cfg?.checkinEnabled !== false;
}

/**
 * Start polling.
 * @returns {{ stop: () => void, tick: () => Promise<object> }}
 */
export function startWatch(_ctx, cfg = {}) {
	const dir = cfg.dir;
	const opts = { base: cfg.base };
	const outDir = cfg.outDir;
	let timer = null;
	let running = false;
	let stopped = false;
	let ticks = 0;

	async function tick() {
		if (running) return { at: Date.now(), checked: 0, downloaded: 0, closed: 0, checkedIn: false, backfilled: 0, skipped: true, error: null, ticks };
		running = true;
		try {
			const state = await readState(dir);
			if (!state.diagnosedAt || !state.contract) {
				ticks += 1;
				const idle = { at: Date.now(), checked: 0, downloaded: 0, closed: 0, checkedIn: false, backfilled: 0, skipped: true, error: null, ticks };
				await writeState(dir, { lastTick: idle });
				return idle;
			}

			const errors = [];

			// The daily credit is part of the loop, not a separate chore: the panel
			// switch means what it says. At most one attempt per calendar day, and a
			// failure here is reported without stopping the thread work below.
			let checkedIn = false;
			const day = dayKey(Date.now());
			if (checkinEnabled(state, cfg) && state.lastCheckinDay !== day) {
				try {
					const claimed = await checkin(dir, opts);
					checkedIn = claimed.ok === true;
					if (!claimed.ok) errors.push('每日积分：' + claimed.message);
					else await writeState(dir, { lastCheckinDay: day });
				} catch (err) {
					errors.push('每日积分：' + describe(err));
				}
			}

			// Where this tick's files go: the caller's resolver first (the loop has
			// no tool execution to borrow a working directory from).
			let tickOutDir = outDir;
			if (!tickOutDir && typeof cfg.outDirFor === 'function') {
				try {
					tickOutDir = await cfg.outDirFor();
				} catch (err) {
					errors.push('输出目录：' + describe(err));
				}
			}

			// A post recorded without a thread id (its result page carried no
			// address) is resolved from the board listing before the walk, so the
			// duplicate guard and the tracker both see a real tid.
			let backfilled = 0;
			let live = state;
			if ((Array.isArray(state.published) ? state.published : []).some((p) => p && p.pending === true)) {
				try {
					const filled = await backfillPending(dir, opts);
					backfilled = filled.resolved ? filled.resolved.length : 0;
					if (backfilled) live = await readState(dir);
					else if (filled.status !== 'nothing_to_do' && filled.status !== 'not_found_yet') errors.push(filled.message);
				} catch (err) {
					errors.push('待确认主题号：' + describe(err));
				}
			}

			const threads = (Array.isArray(live.published) ? live.published : []).filter((p) => p && /^\d+$/.test(String(p.tid)));
			let downloaded = 0;
			let closed = 0;

			for (const thread of threads) {
				const tid = String(thread.tid);
				try {
					const listed = await listReplies(dir, tid, opts);
					if (!listed.ok) {
						if (listed.status !== 'wrong_thread') errors.push(tid + '：' + listed.message);
						continue;
					}
					if (listed.newAttachments.length === 0) continue;

					const input = { tid };
					if (tickOutDir) input.outDir = tickOutDir;
					const fetched = await downloadAttachments(dir, input, opts);
					if (fetched.files && fetched.files.length) downloaded += fetched.files.length;
					if (!fetched.ok || !fetched.files || fetched.files.length === 0) {
						errors.push(tid + '：' + fetched.message);
						continue;
					}

					const done = await closeHelp(dir, tid, opts);
					if (done.status === 'closed' || done.status === 'already_closed') closed += 1;
					else errors.push(tid + '：' + done.message);
				} catch (err) {
					errors.push(tid + '：' + describe(err));
				}
			}

			ticks += 1;
			const result = {
				at: Date.now(),
				checked: threads.length,
				downloaded,
				closed,
				checkedIn,
				backfilled,
				skipped: false,
				error: errors.length ? errors.join('；') : null,
				ticks,
			};
			await writeState(dir, { lastTick: result });
			return result;
		} finally {
			running = false;
		}
	}

	function schedule() {
		if (stopped) return;
		timer = setTimeout(async () => {
			if (stopped) return;
			try {
				await tick();
			} catch {
				/* tick() already absorbs its own errors; never let one kill the loop */
			}
			schedule();
		}, intervalOf(cfg));
		if (typeof timer.unref === 'function') timer.unref();
	}

	function stop() {
		stopped = true;
		if (timer) {
			clearTimeout(timer);
			timer = null;
		}
	}

	if (cfg.immediate) {
		// An opt-in first tick: the panel's "run now" should not wait a full
		// interval, but the default stays quiet until the first period elapses.
		void tick().catch(() => {
			/* tick() absorbs its own errors; this guard only covers the writeState edge */
		});
	}
	schedule();

	return { stop, tick };
}
