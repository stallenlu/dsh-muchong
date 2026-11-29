/**
 * panel.mjs —— 给侧栏面板用的同源 HTTP 桥。
 *
 * 面板是浏览器里的 React 组件，拿不到主机模块，所以它只跟这里说话：
 * 导入 Cookie、读状态、跑诊断、改设置。所有真正的活儿仍然落在 store/diagnose/checkin
 * 里，和工具走同一条数据路径，两边看到的东西不会分叉。
 *
 * 两条硬约束：
 * 1) Cookie 只进不出 —— 任何响应都不回显 Cookie 值，连 Cookie 名都不带；
 *    面板能看到的唯一凭据派生信息是 8 位指纹。
 * 2) 只接受同源/本机请求：跨站 fetch、外站 Origin、非 loopback 一律 403。
 */
import { readFileSync } from 'node:fs';
import { POLL_MINUTES } from './config.mjs';
import { diagnose } from './diagnose.mjs';
import { status as readStatus, checkin as runCheckin } from './checkin.mjs';
import {
	resolveDataDir,
	saveCookie,
	loadCookie,
	clearCookie,
	saveBaiduCredentials,
	loadBaiduCredentials,
	clearBaiduCredentials,
	cookieFingerprint,
	readState,
	writeState,
} from './store.mjs';

export const PANEL_PREFIX = '/api/dsh-muchong';

const MAX_BODY = 64 * 1024;

function panelVersion() {
	try {
		const raw = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
		const parsed = JSON.parse(raw);
		return typeof parsed.version === 'string' ? parsed.version : '0.0.0';
	} catch {
		return '0.0.0';
	}
}

/* ───────────────────── 同源 / 本机访问校验 ───────────────────── */

function parseAuthority(value) {
	if (typeof value !== 'string' || !value) return null;
	try {
		return new URL('http://' + value.replace(/^https?:\/\//, ''));
	} catch {
		return null;
	}
}

function isLoopback(h) {
	return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]' || h === '0.0.0.0';
}

function isAllowed(req) {
	const headers = req.headers || {};
	const u = parseAuthority(headers.host || '');
	if (!u) return false;
	// 浏览器从别的站点发起的跨站请求一律拒绝
	if (headers['sec-fetch-site'] === 'cross-site') return false;
	if (headers.origin) {
		try {
			if (new URL(headers.origin).host !== u.host) return false;
		} catch {
			return false;
		}
	}
	if (isLoopback(u.hostname)) {
		const ra = req.socket && req.socket.remoteAddress;
		if (!ra) return true;
		return isLoopback(String(ra).replace(/^::ffff:/, ''));
	}
	// 绑到具体网卡时，Host 必须就是本机地址
	const la = req.socket && req.socket.localAddress;
	if (typeof la === 'string' && la !== '0.0.0.0' && la !== '::') {
		const local = parseAuthority(la.indexOf(':') >= 0 ? '[' + la + ']' : la);
		if (local && local.hostname === u.hostname) return true;
	}
	return false;
}

function authRejection(req, connection) {
	if (!connection || typeof connection.requestRejection !== 'function') return undefined;
	try {
		const r = connection.requestRejection(req);
		return r == null ? undefined : r;
	} catch {
		return 503;
	}
}

function writeJson(res, status, body) {
	res.writeHead(status, {
		'content-type': 'application/json; charset=utf-8',
		'referrer-policy': 'no-referrer',
		'cache-control': 'no-store',
	});
	res.end(JSON.stringify(body));
}

async function readJsonBody(req) {
	const chunks = [];
	let size = 0;
	for await (const chunk of req) {
		size += chunk.length;
		if (size > MAX_BODY) return undefined;
		chunks.push(chunk);
	}
	if (!chunks.length) return {};
	try {
		const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
		return parsed && typeof parsed === 'object' ? parsed : undefined;
	} catch {
		return undefined;
	}
}

/* ───────────────────────── 设置 ───────────────────────── */

function settingsOf(cfg, state) {
	const saved = (state && state.settings) || {};
	return {
		pollMinutes: saved.pollMinutes !== undefined ? saved.pollMinutes : cfg.pollMinutes,
		checkinEnabled: saved.checkinEnabled !== undefined ? saved.checkinEnabled : cfg.checkinEnabled,
	};
}

/* ───────────────────────── 各路由 ───────────────────────── */

async function handleStatus(cfg, req) {
	const dir = resolveDataDir(cfg.dir);
	const state = await readState(dir);
	const cookie = await loadCookie(dir);
	const baidu = await loadBaiduCredentials(dir);
	const settings = settingsOf(cfg, state);
	const url = new URL('http://localhost' + (req.url || '/'));
	const live = url.searchParams.get('live') === '1';

	const base = {
		ok: true,
		loggedIn: Boolean(cookie),
		fingerprint: cookie ? cookieFingerprint(cookie) : null,
		baiduConfigured: Boolean(baidu),
		baiduFingerprint: baidu ? cookieFingerprint([baidu.BDUSS, baidu.STOKEN, baidu.BAIDUID].join('\n')) : null,
		diagnosedAt: state.diagnosedAt ?? null,
		pollMinutes: settings.pollMinutes,
		checkinEnabled: settings.checkinEnabled,
		checkedToday: null,
		streakDays: null,
		quotaText: null,
		pendingHelp: (Array.isArray(state.published) ? state.published : []).filter((row) => row && row.pending === true).length,
	};

	if (!cookie) {
		return {
			...base,
			message: '还没有导入小木虫 Cookie：先在面板里粘贴浏览器 Cookie，再跑一次结构诊断。',
		};
	}

	// 默认只读本地快照（面板可以随时轮询，不会替你访问站点）。
	// 面板上「刷新」按钮带上 ?live=1 才真的去读一次积分页。
	if (!live) {
		const checked = state.checkedToday ?? null;
		return {
			...base,
			checkedToday: checked,
			message: (state.diagnosedAt
				? '已导入 Cookie（尾号 ' + base.fingerprint + '）并完成结构诊断。'
				: '已导入 Cookie（尾号 ' + base.fingerprint + '），但还没跑结构诊断：发帖、下载、结帖都不会真正发请求。')
				+ (base.pendingHelp
					? ' 另有 ' + base.pendingHelp + ' 条求助帖已提交但还没确认主题号：插件会自动再试，也可用「确认主题号」手动跑一次。'
					: ''),
		};
	}

	try {
		const liveStatus = await readStatus(dir, { base: cfg.base });
		return {
			...base,
			loggedIn: liveStatus.loggedIn,
			checkedToday: liveStatus.checkedToday,
			streakDays: liveStatus.streakDays,
			quotaText: liveStatus.quotaText,
			diagnosedAt: liveStatus.diagnosedAt ?? base.diagnosedAt,
			message: liveStatus.message,
		};
	} catch (err) {
		return {
			...base,
			message: '读取积分页失败：' + (err && err.message ? err.message : String(err)),
		};
	}
}

async function handleCookieImport(cfg, req, res) {
	const body = await readJsonBody(req);
	if (!body) {
		writeJson(res, 400, { ok: false, message: '请求格式错误：需要 JSON 对象。' });
		return;
	}
	const cookie = typeof body.cookie === 'string' ? body.cookie.trim() : '';
	if (!cookie) {
		writeJson(res, 400, { ok: false, message: 'Cookie 是空的：请把浏览器里小木虫的整段 Cookie 粘进来。' });
		return;
	}
	if (cookie.length > 8192) {
		writeJson(res, 400, { ok: false, message: 'Cookie 太长（超过 8KB）：请确认粘的是 Cookie，而不是整段请求头。' });
		return;
	}
	const dir = resolveDataDir(cfg.dir);
	await saveCookie(dir, cookie);
	// 只回指纹，不回 Cookie 本身，也不回 Cookie 名。
	writeJson(res, 200, {
		ok: true,
		fingerprint: cookieFingerprint(cookie),
		message: 'Cookie 已加密保存到本机。下一步：跑一次结构诊断，诊断通过后发帖/下载/结帖才会真正执行。',
	});
}

async function handleCookieDelete(cfg, res) {
	await clearCookie(resolveDataDir(cfg.dir));
	writeJson(res, 200, { ok: true, message: '已删除本机保存的 Cookie。' });
}

async function handleBaiduImport(cfg, req, res) {
	const body = await readJsonBody(req);
	if (!body) {
		writeJson(res, 400, { ok: false, message: '请求格式错误：需要 JSON 对象。' });
		return;
	}
	const BDUSS = typeof body.BDUSS === 'string' ? body.BDUSS.trim() : '';
	const STOKEN = typeof body.STOKEN === 'string' ? body.STOKEN.trim() : '';
	const BAIDUID = typeof body.BAIDUID === 'string' ? body.BAIDUID.trim() : '';
	if (!BDUSS || !STOKEN) {
		writeJson(res, 400, { ok: false, message: 'BDUSS 和 STOKEN 不能为空：这两个值都要从浏览器的百度网盘 Cookie 里复制。' });
		return;
	}
	const dir = resolveDataDir(cfg.dir);
	const { fingerprint } = await saveBaiduCredentials(dir, { BDUSS, STOKEN, BAIDUID });
	writeJson(res, 200, {
		ok: true,
		fingerprint,
		message: '百度网盘凭据已加密保存到本机（指纹 ' + fingerprint + '）。应助里的网盘链接现在可以由插件自动代下。',
	});
}

async function handleBaiduDelete(cfg, res) {
	await clearBaiduCredentials(resolveDataDir(cfg.dir));
	writeJson(res, 200, { ok: true, message: '已删除本机保存的百度网盘凭据。' });
}

async function handleDiagnose(cfg, res) {
	const dir = resolveDataDir(cfg.dir);
	try {
		const result = await diagnose(dir, { base: cfg.base });
		writeJson(res, 200, {
			ok: result.ok,
			loggedIn: result.loggedIn !== false,
			message: result.message,
			sections: result.sections,
			contractReady: Boolean(result.contractReady),
		});
	} catch (err) {
		writeJson(res, 200, {
			ok: false,
			loggedIn: false,
			message: '结构诊断失败：' + (err && err.message ? err.message : String(err)),
			sections: [],
			contractReady: false,
		});
	}
}

async function handleCheckin(cfg, res) {
	const dir = resolveDataDir(cfg.dir);
	try {
		const result = await runCheckin(dir, { base: cfg.base });
		writeJson(res, 200, result);
	} catch (err) {
		writeJson(res, 200, {
			ok: false,
			status: 'failed',
			gainedText: null,
			streakDays: null,
			quotaText: null,
			message: '领取积分失败：' + (err && err.message ? err.message : String(err)),
		});
	}
}

async function handleSettings(cfg, req, res) {
	const body = await readJsonBody(req);
	if (!body) {
		writeJson(res, 400, { ok: false, message: '请求格式错误：需要 JSON 对象。' });
		return;
	}
	const dir = resolveDataDir(cfg.dir);
	const state = await readState(dir);
	const current = settingsOf(cfg, state);
	const next = { ...current };

	if (body.checkinEnabled !== undefined) {
		if (typeof body.checkinEnabled !== 'boolean') {
			writeJson(res, 400, { ok: false, message: 'checkinEnabled 只能是 true 或 false。' });
			return;
		}
		next.checkinEnabled = body.checkinEnabled;
	}

	if (body.pollMinutes !== undefined) {
		if (!POLL_MINUTES.includes(body.pollMinutes)) {
			writeJson(res, 400, {
				ok: false,
				message: '轮询间隔只能选这几档：' + POLL_MINUTES.join(' / ') + ' 分钟（0 = 关闭）。',
			});
			return;
		}
		next.pollMinutes = body.pollMinutes;
	}

	await writeState(dir, { settings: next });
	if (typeof cfg.onSettings === 'function') {
		try {
			cfg.onSettings(next);
		} catch {
			/* 设置已经存下了，重启轮询失败不该把这次保存判成失败 */
		}
	}
	writeJson(res, 200, {
		ok: true,
		pollMinutes: next.pollMinutes,
		checkinEnabled: next.checkinEnabled,
		message:
			next.pollMinutes > 0
				? '设置已保存：每 ' + next.pollMinutes + ' 分钟检查一次本人的求助帖。'
				: '设置已保存：自动检查已关闭，需要时手动运行即可。',
	});
}

/* ───────────────────────── 注册 ───────────────────────── */

/**
 * Register the panel bridge on the host web server.
 * @param {object} ctx cordis context
 * @param {{dir?:string, base?:string, pollMinutes?:number, checkinEnabled?:boolean, onSettings?:(s:object)=>void}} cfg
 */
export function registerPanel(ctx, cfg = {}) {
	const routes = [
		{
			kind: 'exact',
			path: PANEL_PREFIX + '/ping',
			methods: ['GET'],
			handler: async (req, res) => {
				writeJson(res, 200, { ok: true, version: panelVersion() });
			},
		},
		{
			kind: 'exact',
			path: PANEL_PREFIX + '/status',
			methods: ['GET'],
			handler: async (req, res) => {
				writeJson(res, 200, await handleStatus(cfg, req));
			},
		},
		{
			kind: 'exact',
			path: PANEL_PREFIX + '/cookie',
			methods: ['POST', 'DELETE'],
			handler: async (req, res) => {
				if (req.method === 'DELETE') return handleCookieDelete(cfg, res);
				return handleCookieImport(cfg, req, res);
			},
		},
		{
			kind: 'exact',
			path: PANEL_PREFIX + '/baidu',
			methods: ['POST', 'DELETE'],
			handler: async (req, res) => {
				if (req.method === 'DELETE') return handleBaiduDelete(cfg, res);
				return handleBaiduImport(cfg, req, res);
			},
		},
		{
			kind: 'exact',
			path: PANEL_PREFIX + '/diagnose',
			methods: ['POST'],
			handler: async (req, res) => handleDiagnose(cfg, res),
		},
		{
			kind: 'exact',
			path: PANEL_PREFIX + '/checkin',
			methods: ['POST'],
			handler: async (req, res) => handleCheckin(cfg, res),
		},
		{
			kind: 'exact',
			path: PANEL_PREFIX + '/settings',
			methods: ['POST'],
			handler: async (req, res) => handleSettings(cfg, req, res),
		},
	];

	// A bare context (unit tests, headless tool-only setups) has no inject;
	// there is no web server to attach to, so the bridge is simply absent.
	if (typeof ctx.inject !== 'function') return;

	ctx.inject(['webServer', 'connection'], (sctx) =>
		sctx.effect(() => {
			let server;
			let connection;
			try {
				server = sctx.get('webServer');
			} catch {
				return () => {};
			}
			// `get` returns undefined (rather than throwing) when the service is
			// absent in this composition; without this guard the first register()
			// throws and every route is silently missing.
			if (!server || typeof server.register !== 'function') return () => {};
			try {
				connection = sctx.get('connection');
			} catch {
				connection = undefined;
			}

			const stops = [];
			for (const entry of routes) {
				const { methods, ...route } = entry;
				const guarded = {
					...route,
					handler: async (req, res) => {
						const rejection = authRejection(req, connection);
						if (rejection !== undefined) {
							writeJson(res, rejection, { ok: false, message: '需要先在宿主里完成身份验证。' });
							return;
						}
						if (!isAllowed(req)) {
							writeJson(res, 403, { ok: false, message: '拒绝跨站请求：面板只接受同源或本机访问。' });
							return;
						}
						if (!methods.includes(req.method)) {
							writeJson(res, 405, { ok: false, message: '不支持这个请求方法。' });
							return;
						}
						try {
							await route.handler(req, res);
						} catch (err) {
							writeJson(res, 500, { ok: false, message: '面板请求处理失败：' + (err && err.message ? err.message : String(err)) });
						}
					},
				};
				try {
					const stop = server.register(guarded);
					if (typeof stop === 'function') stops.push(stop);
				} catch (e) {
					console.error('muchong: panel route registration failed', e);
				}
			}

			return () => {
				for (const stop of stops) {
					try {
						stop();
					} catch {
						/* already gone */
					}
				}
			};
		}, 'muchong: panel bridge'),
	);
}