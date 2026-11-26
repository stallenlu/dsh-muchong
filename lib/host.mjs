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

export { Config };

export const name = 'muchong';
export const inject = ['tools'];

const STATUS_SCHEMA = {
	type: 'object',
	additionalProperties: false,
	properties: {
		ok: { type: 'boolean' },
		status: { type: 'string' },
		message: { type: 'string' },
	},
	required: ['ok', 'status', 'message'],
};

/** Human-readable text for a tool result (never echoes credentials). */
function renderStatus(value) {
	return typeof value?.message === 'string' && value.message ? value.message : '未获取到状态。';
}

/**
 * Plugin entry. Registers the tool surface; later tasks replace the placeholder
 * implementation of `muchong_status`.
 */
export function apply(ctx, rawConfig) {
	const pluginConfig = resolveConfig(rawConfig, CONFIG_DEFAULTS);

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
			return {
				ok: false,
				status: 'not_configured',
				message: '小木虫插件已加载，但账号与站点结构尚未配置：请在本机面板导入 Cookie 并运行结构诊断。',
			};
		},
	});

	void pluginConfig;
}
