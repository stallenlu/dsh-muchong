/**
 * dsh-muchong — 小木虫互助闭环插件的 Host 半边。
 *
 * Constraints: ESM `.mjs`, no dependencies, no `@deepseek-ai/*` imports, plain
 * JavaScript. Only `node:` builtins are used.
 *
 * Tool set (10):
 *   muchong_status / muchong_checkin / muchong_diagnose / muchong_draft_help /
 *   muchong_publish_help / muchong_backfill_help / muchong_list_replies /
 *   muchong_download / muchong_close_help / muchong_score_help
 *
 * Guardrails baked in and not switchable off: only the user's own account, only
 * the literature-request board, one thread per call, download-before-close, and
 * no write request at all until a read-only diagnosis has confirmed the site
 * contract.
 */
import { Config, CONFIG_DEFAULTS, resolveConfig } from './config.mjs';
import { diagnose } from './diagnose.mjs';
import { status as readStatus, checkin as runCheckin } from './checkin.mjs';
import { backfillPending, publishHelp, resolveDraft } from './help.mjs';
import { listReplies, downloadAttachments, closeHelp } from './assist.mjs';
import { scoreHelp } from './score.mjs';
import { startWatch } from './watch.mjs';
import { resolveDataDir, readState } from './store.mjs';
import { registerPanel } from './panel.mjs';
import { join } from 'node:path';

export { Config };

export const name = 'muchong';
export const inject = ['tools'];

/**
 * A nullable field for the host's enforced JSON Schema subset. That subset
 * accepts ONE scalar `type` per node and rejects `type: ['string','null']`,
 * which would fail the whole plugin at load; `oneOf` is the supported way
 * to say "this value may be null".
 */
const nullable = (type) => ({ oneOf: [{ type: 'null' }, { type }] });

const STATUS_SCHEMA = {
	type: 'object',
	additionalProperties: false,
	properties: {
		ok: { type: 'boolean' },
		loggedIn: { type: 'boolean' },
		checkedToday: nullable('boolean'),
		streakDays: nullable('number'),
		quotaText: nullable('string'),
		fingerprint: nullable('string'),
		diagnosedAt: nullable('number'),
		pendingHelp: { type: 'number' },
		message: { type: 'string' },
	},
	required: ['ok', 'loggedIn', 'message'],
};

const CHECKIN_SCHEMA = {
	type: 'object',
	additionalProperties: false,
	properties: {
		ok: { type: 'boolean' },
		status: { type: 'string' },
		gainedText: nullable('string'),
		streakDays: nullable('number'),
		quotaText: nullable('string'),
		message: { type: 'string' },
	},
	required: ['ok', 'status', 'message'],
};

/** Human-readable text for a tool result (never echoes credentials). */
function renderStatus(value) {
	const lines = [];
	if (typeof value?.message === 'string' && value.message) lines.push(value.message);
	if (value && value.fingerprint) {
		lines.push('账号 Cookie 尾号 ' + value.fingerprint + (value.diagnosedAt ? '，已完成结构诊断' : '，尚未完成结构诊断'));
	}
	return lines.length ? lines.join('\n') : '未获取到状态。';
}

/** Check-in result: one short paragraph, no raw numbers the site did not show. */
function renderCheckin(value) {
	return typeof value?.message === 'string' && value.message ? value.message : '签到结果未知。';
}

const DIAGNOSE_SCHEMA = {
	type: 'object',
	additionalProperties: false,
	properties: {
		ok: { type: 'boolean' },
		loggedIn: { type: 'boolean' },
		message: { type: 'string' },
		contractReady: { type: 'boolean' },
		sections: {
			type: 'array',
			items: {
				type: 'object',
				additionalProperties: false,
				properties: {
					key: { type: 'string' },
					title: { type: 'string' },
					found: { type: 'boolean' },
					note: { type: 'string' },
				},
				required: ['key', 'title', 'found', 'note'],
			},
		},
	},
	required: ['ok', 'loggedIn', 'message', 'contractReady', 'sections'],
};

const META_SCHEMA = {
	type: 'object',
	additionalProperties: false,
	properties: {
		category: { type: 'string' },
		authors: { type: 'string' },
		title: { type: 'string' },
		journal: { type: 'string' },
		year: { type: 'string' },
		volumePages: { type: 'string' },
		doi: { type: 'string' },
		fulltext: { type: 'string' },
		database: { type: 'string' },
		note: { type: 'string' },
	},
	required: ['category', 'authors', 'title', 'journal', 'year', 'volumePages', 'doi', 'fulltext', 'database', 'note'],
};

const DRAFT_SCHEMA = {
	type: 'object',
	additionalProperties: false,
	properties: {
		title: { type: 'string' },
		body: { type: 'string' },
		boardPath: { type: 'string' },
		warnings: { type: 'array', items: { type: 'string' } },
		meta: META_SCHEMA,
	},
	required: ['title', 'body', 'boardPath', 'warnings', 'meta'],
};

/** The category select's value as the word the user recognises. */
const CATEGORY_LABEL = { '369': '期刊论文', '370': '会议论文', '371': '学位论文', '372': '其他文献' };

/** Draft preview: the exact text that would be posted, then the warnings. */
function renderDraft(value) {
	const lines = ['将要发布到文献求助版（f-158）的帖子：', '标题：' + value.title];
	const meta = value.meta || {};
	const filled = [
		['分类', CATEGORY_LABEL[meta.category] || meta.category],
		['作者', meta.authors],
		['文题', meta.title],
		['期刊', meta.journal],
		['年份', meta.year],
		['卷期页', meta.volumePages],
		['DOI', meta.doi],
		['全文链接', meta.fulltext],
		['数据库', meta.database],
		['备注', meta.note],
	].filter(([, v]) => String(v || '').trim());
	if (filled.length) lines.push('文献字段：' + filled.map(([k, v]) => k + '=' + v).join('；'));
	lines.push('正文：' + value.body);
	for (const warning of value.warnings || []) lines.push('⚠️ ' + warning);
	if (!value.warnings || value.warnings.length === 0) lines.push('草稿已就绪：确认无误后用 muchong_publish_help 发布。');
	return lines.join('\n');
}

const LIST_SCHEMA = {
	type: 'object',
	additionalProperties: false,
	properties: {
		ok: { type: 'boolean' },
		status: { type: 'string' },
		tid: nullable('string'),
		replies: {
			type: 'array',
			items: {
				type: 'object',
				additionalProperties: false,
				properties: {
					floor: nullable('string'),
					author: nullable('string'),
					postedAt: nullable('string'),
					text: { type: 'string' },
					attachments: {
						type: 'array',
						items: {
							type: 'object',
							additionalProperties: false,
							properties: {
								aid: { type: 'string' },
								name: nullable('string'),
								sizeText: nullable('string'),
							},
							required: ['aid', 'name', 'sizeText'],
						},
					},
					links: {
						type: 'array',
						items: {
							type: 'object',
							additionalProperties: false,
							properties: {
								url: { type: 'string' },
								code: nullable('string'),
							},
							required: ['url', 'code'],
						},
					},
				},
				required: ['floor', 'author', 'postedAt', 'text', 'attachments', 'links'],
			},
		},
		newAttachments: {
			type: 'array',
			items: {
				type: 'object',
				additionalProperties: false,
				properties: {
					aid: { type: 'string' },
					name: nullable('string'),
					sizeText: nullable('string'),
				},
				required: ['aid', 'name', 'sizeText'],
			},
		},
		deliveries: {
			type: 'array',
			items: {
				type: 'object',
				additionalProperties: false,
				properties: {
					floor: nullable('string'),
					author: nullable('string'),
					url: { type: 'string' },
					code: nullable('string'),
				},
				required: ['floor', 'author', 'url', 'code'],
			},
		},
		message: { type: 'string' },
	},
	required: ['ok', 'status', 'tid', 'replies', 'newAttachments', 'deliveries', 'message'],
};

/** Reply listing: one paragraph, then one line per delivery (file or netdisk). */
function renderList(value) {
	const lines = [value.message];
	for (const reply of value.replies || []) {
		for (const att of reply.attachments || []) {
			lines.push('· ' + (reply.author || '虫友') + '：' + (att.name || att.aid) + (att.sizeText ? '（' + att.sizeText + '）' : ''));
		}
	}
	for (const one of value.deliveries || []) {
		lines.push('· ' + (one.author || '虫友') + '（' + (one.floor ? one.floor + '楼' : '应助') + '）：' + one.url + (one.code ? ' 提取码 ' + one.code : ''));
	}
	return lines.join('\n');
}

const DOWNLOAD_SCHEMA = {
	type: 'object',
	additionalProperties: false,
	properties: {
		ok: { type: 'boolean' },
		status: { type: 'string' },
		tid: nullable('string'),
		files: {
			type: 'array',
			items: {
				type: 'object',
				additionalProperties: false,
				properties: {
					aid: { type: 'string' },
					path: { type: 'string' },
					bytes: { type: 'number' },
					name: { type: 'string' },
				},
				required: ['aid', 'path', 'bytes', 'name'],
			},
		},
		deliveries: {
			type: 'array',
			items: {
				type: 'object',
				additionalProperties: false,
				properties: {
					floor: nullable('string'),
					author: nullable('string'),
					url: { type: 'string' },
					code: nullable('string'),
				},
				required: ['floor', 'author', 'url', 'code'],
			},
		},
		message: { type: 'string' },
	},
	required: ['ok', 'status', 'tid', 'files', 'deliveries', 'message'],
};

/** Download result: the paragraph already names every file and every link. */
function renderDownload(value) {
	const lines = [value.message];
	for (const file of value.files || []) lines.push('· ' + file.path + '（' + file.bytes + ' 字节）');
	for (const one of value.deliveries || []) {
		lines.push('· ' + (one.author || '虫友') + '：' + one.url + (one.code ? ' 提取码 ' + one.code : ''));
	}
	return lines.join('\n');
}

const CLOSE_SCHEMA = {
	type: 'object',
	additionalProperties: false,
	properties: {
		ok: { type: 'boolean' },
		status: { type: 'string' },
		tid: nullable('string'),
		message: { type: 'string' },
	},
	required: ['ok', 'status', 'tid', 'message'],
};

/** Close result: one paragraph. */
function renderClose(value) {
	return typeof value?.message === 'string' && value.message ? value.message : '结帖结果未知。';
}

const SCORE_SCHEMA = {
	type: 'object',
	additionalProperties: false,
	properties: {
		ok: { type: 'boolean' },
		status: { type: 'string' },
		tid: nullable('string'),
		pid: nullable('string'),
		grade: nullable('string'),
		message: { type: 'string' },
	},
	required: ['ok', 'status', 'tid', 'pid', 'grade', 'message'],
};

/** Score result: one paragraph. */
function renderScore(value) {
	return typeof value?.message === 'string' && value.message ? value.message : '评分结果未知。';
}

const PUBLISH_SCHEMA = {
	type: 'object',
	additionalProperties: false,
	properties: {
		ok: { type: 'boolean' },
		status: { type: 'string' },
		tid: nullable('string'),
		url: nullable('string'),
		message: { type: 'string' },
	},
	required: ['ok', 'status', 'tid', 'url', 'message'],
};

const BACKFILL_SCHEMA = {
	type: 'object',
	additionalProperties: false,
	properties: {
		ok: { type: 'boolean' },
		status: { type: 'string' },
		resolved: {
			type: 'array',
			items: {
				type: 'object',
				additionalProperties: false,
				properties: { hash: { type: 'string' }, tid: { type: 'string' } },
				required: ['hash', 'tid'],
			},
		},
		message: { type: 'string' },
	},
	required: ['ok', 'status', 'resolved', 'message'],
};

/** Backfill result: the message plus how many posts were matched. */
function renderBackfill(value) {
	const lines = [value.message];
	for (const hit of value.resolved || []) lines.push('主题 ' + hit.tid + ' 已确认');
	return lines.join('\n');
}

/** Publish result: one paragraph; the URL only when a thread really exists. */
function renderPublish(value) {
	const lines = [value.message];
	if (value.url) lines.push('主题地址：' + value.url);
	return lines.join('\n');
}

/** Render the probe report as "title — ✅/—/⚠️ — one sentence" lines. */
function renderDiagnose(value) {
	const lines = [value.message];
	for (const section of value.sections || []) {
		const mark = section.found ? '✅' : /失败|改版|不一致/.test(section.note) ? '⚠️' : '—';
		lines.push(mark + ' ' + section.title + '：' + section.note);
	}
	if (value.contractReady === false && value.ok) {
		lines.push('写操作（发帖/下载/结帖）保持禁用，直到结构诊断通过。');
	}
	return lines.join('\n');
}

/**
 * Where downloaded papers land: the session's working directory, under
 * `muchong/` (kept apart from dsh-scihub's `scihub/`, per design G4).
 */
async function resolveOutDir(ctx, exec) {
	const service = ctx.get('workingDirectory');
	if (service) {
		try {
			if (exec && exec.agent) return await service.ensure(exec.agent, exec.signal);
		} catch {
			// fall through to the default directory
		}
		if (service.defaultDirectory) return service.defaultDirectory;
	}
	return process.cwd();
}

/**
 * Plugin entry. Registers the tool surface; later tasks replace the placeholder
 * implementation of `muchong_status`.
 */
export function apply(ctx, rawConfig) {
	const pluginConfig = resolveConfig(rawConfig, CONFIG_DEFAULTS);
	const dataDir = () => resolveDataDir(pluginConfig.dataDir);

	// The poll loop only exists when the user asked for one (pollMinutes > 0).
	// It is owned by ctx.effect so a reload or an unplug disposes the timer —
	// a leaked poll loop would keep hitting the site with nobody watching.
	// The panel can change the interval at runtime, so the loop is restartable.
	let stopPolling = null;
	let pollingDisposed = false;
	const applyPolling = (minutes) => {
		if (stopPolling) {
			stopPolling();
			stopPolling = null;
		}
		if (pollingDisposed) return;
		const every = Number(minutes);
		if (!(every > 0)) return;
		const watch = startWatch(ctx, {
			dir: dataDir(),
			pollMinutes: every,
			checkinEnabled: pluginConfig.checkinEnabled,
			// The loop has no tool execution to borrow a working directory from,
			// so it asks the same service the tools use. Without this the papers
			// land next to the process cwd and the tools' files land elsewhere.
			outDirFor: () => resolveOutDir(ctx, null),
		});
		stopPolling = () => watch.stop();
	};
	const launchPolling = () => {
		pollingDisposed = false;
		// The saved panel setting wins over the config file: the panel is where
		// a user actually turns this on or off.
		readState(dataDir()).then(
			(state) => {
				if (pollingDisposed) return;
				const saved = (state && state.settings) || {};
				applyPolling(saved.pollMinutes !== undefined ? saved.pollMinutes : pluginConfig.pollMinutes);
			},
			() => applyPolling(pluginConfig.pollMinutes),
		);
		return () => {
			pollingDisposed = true;
			if (stopPolling) {
				stopPolling();
				stopPolling = null;
			}
		};
	};
	if (typeof ctx.effect === 'function') ctx.effect(launchPolling, 'dsh-muchong: help watcher');
	else launchPolling();

	// The panel talks to the host through the same-origin bridge; it never
	// holds the cookie itself, only its fingerprint.
	registerPanel(ctx, {
		dir: pluginConfig.dataDir,
		pollMinutes: pluginConfig.pollMinutes,
		checkinEnabled: pluginConfig.checkinEnabled,
		onSettings: (settings) => applyPolling(settings.pollMinutes),
	});

	ctx.tools.register({
		name: 'muchong_status',
		description:
			'小木虫账号现状（只读）：是否已登录、今天是否已领积分、连续天数、当前金币，以及是否已完成结构诊断。不会发任何写请求。',
		parameters: { type: 'object', additionalProperties: false, properties: {} },
		output: {
			schema: STATUS_SCHEMA,
			render: (_args, value) => [{ type: 'text', text: renderStatus(value) }],
		},
		timeoutMs: 30000,
		isConcurrencySafe: () => true,
		presentCall: () => ({ card: 'generic', title: '小木虫 · 账号状态', kind: 'fetch' }),
		async execute() {
			return readStatus(dataDir());
		},
	});

	ctx.tools.register({
		name: 'muchong_checkin',
		description:
			'领取小木虫每日积分（幂等）：先读真实积分面板，今天已领就直接返回，不会重复领取；没领才提交一次领取。只读积分页，不发帖、不回帖。',
		parameters: { type: 'object', additionalProperties: false, properties: {} },
		output: {
			schema: CHECKIN_SCHEMA,
			render: (_args, value) => [{ type: 'text', text: renderCheckin(value) }],
		},
		timeoutMs: 60000,
		isConcurrencySafe: () => false,
		presentCall: () => ({ card: 'generic', title: '小木虫 · 每日积分', kind: 'fetch' }),
		async execute() {
			return runCheckin(dataDir());
		},
	});

	ctx.tools.register({
		name: 'muchong_diagnose',
		description:
			'结构诊断（只读）：读取积分页、文献求助版、发帖表单与本人求助帖，确认站点结构是否可用，并把契约记录下来。未通过诊断前，发帖/下载/结帖都不会真正发请求。只回结构结论，不回 HTML 与 Cookie。',
		parameters: { type: 'object', additionalProperties: false, properties: {} },
		output: {
			schema: DIAGNOSE_SCHEMA,
			render: (_args, value) => [{ type: 'text', text: renderDiagnose(value) }],
		},
		timeoutMs: 60000,
		isConcurrencySafe: () => false,
		presentCall: () => ({ card: 'generic', title: '小木虫 · 结构诊断', kind: 'fetch' }),
		async execute() {
			const result = await diagnose(dataDir());
			return {
				ok: result.ok,
				loggedIn: result.loggedIn,
				message: result.message,
				contractReady: result.contractReady,
				sections: result.sections,
			};
		},
	});

	ctx.tools.register({
		name: 'muchong_draft_help',
		description:
			'生成文献求助帖草稿（只生成，不发布）：贴 DOI、文章链接或题名即可，会先查 Crossref/OpenAlex 补全作者、文题、期刊、年份、卷期页、数据库，再拼成符合文献求助版要求的帖子（含 info 字段），并提示缺失项。不会向小木虫发任何请求。',
		parameters: {
			type: 'object',
			additionalProperties: false,
			properties: {
				ref: { type: 'string', description: 'DOI、文章链接或题名：插件会据此补全文献信息（推荐直接贴 DOI）。' },
				title: { type: 'string', description: '帖子标题（题名）；留空时用 ref 查到的题名。' },
				body: { type: 'string', description: '补充说明：为什么需要、用途等（可留空）。' },
				category: { type: 'string', description: '文献类型：369 期刊论文、370 会议论文、371 学位论文、372 其他文献；留空按查到的类型判断。' },
				authors: { type: 'string', description: '作者（留空自动补全）。' },
				journal: { type: 'string', description: '期刊名（留空自动补全）。' },
				year: { type: 'string', description: '年份（留空自动补全）。' },
				volumePages: { type: 'string', description: '卷(期), 起止页码（留空自动补全）。' },
				doi: { type: 'string', description: 'DOI（留空自动补全）。' },
				fulltext: { type: 'string', description: '全文链接（留空自动补全）。' },
				database: { type: 'string', description: '数据库名（留空自动判断）。' },
				note: { type: 'string', description: '特别说明。' },
			},
			required: ['ref'],
		},
		output: {
			schema: DRAFT_SCHEMA,
			render: (_args, value) => [{ type: 'text', text: renderDraft(value) }],
		},
		// PII links (e.g. a ScienceDirect /pii/ URL) need an Elsevier lookup plus a
		// Crossref fill (~7s measured); 10s was too tight. DOI-only lookups stay fast.
		timeoutMs: 30000,
		isConcurrencySafe: () => true,
		presentCall: (args) => ({ card: 'generic', title: '小木虫 · 求助草稿', kind: 'fetch', rawInput: args }),
		async execute(args) {
			const { draft } = await resolveDraft(args || {}, {});
			return draft;
		},
	});

	ctx.tools.register({
		name: 'muchong_publish_help',
		description:
			'在文献求助版（f-158）发布一条求助帖：先确认已完成结构诊断、这条内容没发过、表单确实指向文献区，三项都过才提交一次。提交时会带上分类与 info 字段（作者/文题/期刊/年份/卷期页/DOI/链接/数据库），否则版规会判为「文献信息不全」并关帖。正式发帖前建议先跑 muchong_draft_help 核对草稿。未诊断会直接拒绝且不发请求；同一条内容不会重复发。',
		parameters: {
			type: 'object',
			additionalProperties: false,
			properties: {
				ref: { type: 'string', description: 'DOI、文章链接或题名：插件会据此补全文献信息（推荐直接贴 DOI）。' },
				title: { type: 'string', description: '帖子标题（题名）；留空时用 ref 查到的题名。' },
				body: { type: 'string', description: '补充说明（可留空）。' },
				category: { type: 'string', description: '文献类型：369 期刊论文、370 会议论文、371 学位论文、372 其他文献。' },
				authors: { type: 'string', description: '作者（留空自动补全）。' },
				journal: { type: 'string', description: '期刊名（留空自动补全）。' },
				year: { type: 'string', description: '年份（留空自动补全）。' },
				volumePages: { type: 'string', description: '卷(期), 起止页码。' },
				doi: { type: 'string', description: 'DOI。' },
				fulltext: { type: 'string', description: '全文链接。' },
				database: { type: 'string', description: '数据库名。' },
				note: { type: 'string', description: '特别说明。' },
			},
			required: ['ref'],
		},
		output: {
			schema: PUBLISH_SCHEMA,
			render: (_args, value) => [{ type: 'text', text: renderPublish(value) }],
		},
		timeoutMs: 60000,
		isConcurrencySafe: () => false,
		presentCall: (args) => ({ card: 'generic', title: '小木虫 · 发布求助', kind: 'fetch', rawInput: args }),
		async execute(args) {
			return publishHelp(dataDir(), args || {});
		},
	});

	ctx.tools.register({
		name: 'muchong_backfill_help',
		description:
			'确认「已提交但没读到主题号」的求助帖：读一次文献求助版，按你发出去的标题在列表里找唯一匹配，把主题号补回本地台账。找不到唯一匹配就什么都不改（同一标题的多条帖子也可能来自别人，猜错会跟踪错帖）。',
		parameters: {
			type: 'object',
			additionalProperties: false,
			properties: {},
		},
		output: {
			schema: BACKFILL_SCHEMA,
			render: (_args, value) => [{ type: 'text', text: renderBackfill(value) }],
		},
		timeoutMs: 60000,
		isConcurrencySafe: () => false,
		presentCall: () => ({ card: 'generic', title: '小木虫 · 确认主题号', kind: 'fetch' }),
		async execute() {
			return backfillPending(dataDir(), {});
		},
	});

	ctx.tools.register({
		name: 'muchong_list_replies',
		description:
			'查看本人求助帖下的应助回复（只读）：列出每条回复、论坛附件及回复正文里的网盘应助链接与提取码。配置了百度登录凭据时可用 muchong_download 自动代下网盘文件，否则需手动打开链接；拿到文献后可用 muchong_score_help 给应助楼层评分。只处理本人发布的求助帖。',
		parameters: {
			type: 'object',
			additionalProperties: false,
			properties: {
				tid: { type: 'string', description: '求助帖主题号，取自帖子地址 /t-<tid>-1。' },
			},
			required: ['tid'],
		},
		output: {
			schema: LIST_SCHEMA,
			render: (_args, value) => [{ type: 'text', text: renderList(value) }],
		},
		timeoutMs: 60000,
		isConcurrencySafe: () => true,
		presentCall: (args) => ({ card: 'generic', title: '小木虫 · 应助回复', kind: 'fetch', rawInput: args }),
		async execute(args) {
			const result = await listReplies(dataDir(), args?.tid);
			return {
				ok: result.ok,
				status: result.status,
				tid: result.tid,
				replies: result.replies,
				newAttachments: result.newAttachments,
				deliveries: result.deliveries || [],
				message: result.message,
			};
		},
	});

	ctx.tools.register({
		name: 'muchong_download',
		description:
			'查看/下载本人求助帖的应助（幂等）：论坛附件会下载到工作目录的 muchong/ 下；文献版的应助通常是回复正文里的百度网盘链接（如 pan.baidu.com），若本机数据目录已配置 bduss.key 则插件会自动代下链接里的文件（1MB 分块、已下载不重复），否则列出链接和提取码供手动下载。只处理本人发布的求助帖。',
		parameters: {
			type: 'object',
			additionalProperties: false,
			properties: {
				tid: { type: 'string', description: '求助帖主题号。' },
				outDir: { type: 'string', description: '可选：保存目录，默认是工作目录下的 muchong/。' },
			},
			required: ['tid'],
		},
		output: {
			schema: DOWNLOAD_SCHEMA,
			render: (_args, value) => [{ type: 'text', text: renderDownload(value) }],
		},
		timeoutMs: 300000,
		isConcurrencySafe: () => false,
		presentCall: (args) => ({ card: 'generic', title: '小木虫 · 下载应助附件', kind: 'fetch', rawInput: args }),
		async execute(args, exec) {
			const input = { tid: args?.tid };
			if (args?.outDir) input.outDir = args.outDir;
			else input.outDir = join(await resolveOutDir(ctx, exec), 'muchong');
			const result = await downloadAttachments(dataDir(), input);
			return {
				ok: result.ok,
				status: result.status,
				tid: result.tid,
				files: result.files,
				deliveries: result.deliveries || [],
				message: result.message,
			};
		},
	});

	ctx.tools.register({
		name: 'muchong_close_help',
		description:
			'结束本人的文献求助帖（结帖）：只有这条求助里已经成功下载过应助内容才会执行，未下载会直接拒绝且不发请求。只会按帖子自身的结帖表单或「采纳最佳应助」入口操作；站点没有这类入口时，可用 muchong_score_help 给提供文献的楼层评分（1~5 金币、星级 1/3/5，同一楼层只评一次）来收尾，绝不用回帖代替结帖。',
		parameters: {
			type: 'object',
			additionalProperties: false,
			properties: {
				tid: { type: 'string', description: '求助帖主题号。' },
			},
			required: ['tid'],
		},
		output: {
			schema: CLOSE_SCHEMA,
			render: (_args, value) => [{ type: 'text', text: renderClose(value) }],
		},
		timeoutMs: 60000,
		isConcurrencySafe: () => false,
		presentCall: (args) => ({ card: 'generic', title: '小木虫 · 结帖', kind: 'fetch', rawInput: args }),
		async execute(args) {
			const result = await closeHelp(dataDir(), args?.tid);
			return { ok: result.ok, status: result.status, tid: result.tid, message: result.message };
		},
	});
	ctx.tools.register({
		name: 'muchong_score_help',
		description:
			'给本人求助帖的应助楼层评分（结帖）：先核对是本人主题、楼层确有评分入口、星级与小木虫表单一致，再提交一次评分；同一楼层只评分一次，金币不足或表单变化会如实报错，绝不静默重试。',
		parameters: {
			type: 'object',
			additionalProperties: false,
			properties: {
				tid: { type: 'string', description: '求助帖主题号，取自帖子地址 /t-<tid>-1。' },
				pid: { type: 'string', description: '应助楼层号，取自该楼的评分按钮 showkarma(...,<pid>,...)。' },
				grade: { type: 'string', description: '满意度：1=★有帮助、3=★★★很有帮助、5=★★★★★最佳答案；默认 5。' },
				score: { type: 'string', description: '奖励金币，1 到 5 的整数；默认 5。' },
				reason: { type: 'string', description: '评分说明（可留空）。' },
			},
			required: ['tid', 'pid'],
		},
		output: {
			schema: SCORE_SCHEMA,
			render: (_args, value) => [{ type: 'text', text: renderScore(value) }],
		},
		timeoutMs: 60000,
		isConcurrencySafe: () => false,
		presentCall: (args) => ({ card: 'generic', title: '小木虫 · 应助评分', kind: 'fetch', rawInput: args }),
		async execute(args) {
			const result = await scoreHelp(dataDir(), {
				tid: args?.tid,
				pid: args?.pid,
				grade: args?.grade,
				score: args?.score,
				reason: args?.reason,
			});
			return {
				ok: result.ok,
				status: result.status,
				tid: result.tid,
				pid: result.pid,
				grade: result.grade,
				message: result.message,
			};
		},
	});
}