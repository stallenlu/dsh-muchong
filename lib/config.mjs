/**
 * Minimal Standard Schema config helper.
 *
 * Cordis reads `runtime.Config['~standard'].validate(config)`; a plugin that
 * exports a plain object without `~standard` throws at load time. We cannot
 * import `@deepseek-ai/schemastery` here: this package lives outside the
 * profile's node_modules tree, so bare imports of `@deepseek-ai/*` fail with
 * ERR_MODULE_NOT_FOUND. A hand-rolled Standard Schema keeps the plugin
 * dependency-free.
 */

/** Fill in the defaults for anything the caller left out. */
export function resolveConfig(raw, defaults) {
	const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
	const value = {};
	for (const [key, fallback] of Object.entries(defaults)) {
		value[key] = input[key] === undefined ? fallback : input[key];
	}
	return value;
}

/**
 * @param {Record<string, unknown>} defaults default value per key
 * @param {(value: Record<string, unknown>) => string[]} [check] returns issue messages
 */
export function config(defaults, check) {
	return {
		'~standard': {
			version: 1,
			vendor: 'dsh-muchong',
			validate(raw) {
				const value = resolveConfig(raw, defaults);
				if (check) {
					const issues = check(value);
					if (issues.length) {
						return { issues: issues.map((message) => ({ message, path: [] })) };
					}
				}
				return { value };
			},
		},
	};
}

/** Polling ladder. 0 = automatic polling off; every other value is minutes. */
export const POLL_MINUTES = Object.freeze([0, 5, 10, 15, 30, 60]);

export const CONFIG_DEFAULTS = Object.freeze({
	pollMinutes: 5,
	checkinEnabled: true,
	dataDir: '',
});

export const Config = config(CONFIG_DEFAULTS, (value) => {
	const issues = [];
	if (!POLL_MINUTES.includes(value.pollMinutes)) {
		issues.push('pollMinutes must be one of 0/5/10/15/30/60 (0 turns automatic polling off)');
	}
	if (typeof value.checkinEnabled !== 'boolean') {
		issues.push('checkinEnabled must be a boolean');
	}
	if (typeof value.dataDir !== 'string') {
		issues.push('dataDir must be a string');
	}
	return issues;
});
