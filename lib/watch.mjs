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

const DEFAULT_INTERVAL_MS = 5 * 60_000;

function intervalOf(cfg) {
	if (Number.isFinite(cfg?.intervalMs) && cfg.intervalMs > 0) return cfg.intervalMs;
	const minutes = Number.isFinite(cfg?.pollMinutes) ? cfg.pollMinutes : 5;
	return minutes > 0 ? minutes * 60_000 : DEFAULT_INTERVAL_MS;
}

function describe(err) {
	return err && typeof err.message === 'string' ? err.message : '未知错误';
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
		if (running) return { at: Date.now(), checked: 0, downloaded: 0, closed: 0, skipped: true, error: null, ticks };
		running = true;
		try {
			const state = await readState(dir);
			if (!state.diagnosedAt || !state.contract) {
				ticks += 1;
				const idle = { at: Date.now(), checked: 0, downloaded: 0, closed: 0, skipped: true, error: null, ticks };
				await writeState(dir, { lastTick: idle });
				return idle;
			}

			const threads = (Array.isArray(state.published) ? state.published : []).filter((p) => p && /^\d+$/.test(String(p.tid)));
			let downloaded = 0;
			let closed = 0;
			const errors = [];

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
					if (outDir) input.outDir = outDir;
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

	schedule();

	return { stop, tick };
}
