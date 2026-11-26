/**
 * dsh-muchong — 小木虫互助闭环插件的 Host 半边。
 *
 * Constraints: ESM `.mjs`, no dependencies, no `@deepseek-ai/*` imports, plain
 * JavaScript. Only `node:` builtins are used.
 *
 * Tool set (8):
 *   muchong_status / muchong_checkin / muchong_diagnose / muchong_draft_help /
 *   muchong_publish_help / muchong_list_replies / muchong_download / muchong_close_help
 *
 * Guardrails baked in and not switchable off: only the user's own account, only
 * the literature-request board, one thread per call, download-before-close, and
 * no write request at all until a read-only diagnosis has confirmed the site
 * contract.
 */
import { Config, CONFIG_DEFAULTS, resolveConfig } from './config.mjs';
import { diagnose } from './diagnose.mjs';
import { status as readStatus, checkin as runCheckin } from './checkin.mjs';
import { draftHelp, publishHelp } from './help.mjs';
import { resolveDataDir } from './store.mjs';

export { Config };

export const name = 'muchong';
export const inject = ['tools'];

const STATUS_SCHEMA = {
	type: 'object',
	additionalProperties: false,
	properties: {
		ok: { type: 'boolean' },
		loggedIn: { type: 'boolean' },
		checkedToday: { type: ['boolean', 'null'] },
		streakDays: { type: ['number', 'null'] },
		quotaText: { type: ['string', 'null'] },
		fingerprint: { type: ['string', 'null'] },
		diagnosedAt: { type: ['number', 'null'] },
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
		gainedText: { type: ['string', 'null'] },
		streakDays: { type: ['number', 'null'] },
		quotaText: { type: ['string', 'null'] },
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

const DRAFT_SCHEMA = {
	type: 'object',
	additionalProperties: false,
	properties: {
		title: { type: 'string' },
		body: { type: 'string' },
		boardPath: { type: 'string' },
		warnings: { type: 'array', items: { type: 'string' } },
	},
	required: ['title', 'body', 'boardPath', 'warnings'],
};

/** Draft preview: the exact text that would be posted, then the warnings. */
function renderDraft(value) {
	const lines = ['将要发布到文献求助版（f-158）的帖子：', '标题：' + value.title, '正文：' + value.body];
	for (const warning of value.warnings || []) lines.push('⚠️ ' + warning);
	if (!value.warnings || value.warnings.length === 0) lines.push('草稿已就绪：确认无误后用 muchong_publish_help 发布。');
	return lines.join('\n');
}

const PUBLISH_SCHEMA = {
	type: 'object',
	additionalProperties: false,
	properties: {
		ok: { type: 'boolean' },
		status: { type: 'string' },
		tid: { type: ['string', 'null'] },
		url: { type: ['string', 'null'] },
		message: { type: 'string' },
	},
	required: ['ok', 'status', 'tid', 'url', 'message'],
};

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
 * Plugin entry. Registers the tool surface; later tasks replace the placeholder
 * implementation of `muchong_status`.
 */
export function apply(ctx, rawConfig) {
	const pluginConfig = resolveConfig(rawConfig, CONFIG_DEFAULTS);
	const dataDir = () => resolveDataDir(pluginConfig.dataDir);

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
			'生成文献求助帖草稿（只生成，不发布）：补全「求文献：」标题与礼貌说明，并提示标题过长、正文过短等问题。不会发任何请求。',
		parameters: {
			type: 'object',
			additionalProperties: false,
			properties: {
				title: { type: 'string', description: '文献题名或 DOI，一行说清要哪一篇。' },
				body: { type: 'string', description: '补充信息：作者、年份、期刊、DOI 或链接。' },
			},
			required: ['title', 'body'],
		},
		output: {
			schema: DRAFT_SCHEMA,
			render: (_args, value) => [{ type: 'text', text: renderDraft(value) }],
		},
		timeoutMs: 10000,
		isConcurrencySafe: () => true,
		presentCall: (args) => ({ card: 'generic', title: '小木虫 · 求助草稿', kind: 'fetch', rawInput: args }),
		async execute(args) {
			return draftHelp(args || {});
		},
	});

	ctx.tools.register({
		name: 'muchong_publish_help',
		description:
			'在文献求助版（f-158）发布一条求助帖：先确认已完成结构诊断、这条内容没发过、表单确实指向文献区，三项都过才提交一次。未诊断会直接拒绝且不发请求；同一条内容不会重复发。',
		parameters: {
			type: 'object',
			additionalProperties: false,
			properties: {
				title: { type: 'string', description: '文献题名或 DOI。' },
				body: { type: 'string', description: '作者、年份、期刊、DOI 或链接等补充信息。' },
			},
			required: ['title', 'body'],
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
}
