/** The plugin's config schema. */

import { GLOBAL_MEMORY_PROMPT_MAX_CHARS, WORKSPACE_MEMORY_PROMPT_MAX_CHARS } from './muse-files.js'
import { SCOPE_PROJECT } from './scope.js'

/** Marker every Standard Schema implementation carries. */
export const STANDARD_SCHEMA_VERSION = 1

const MIN_BUDGET_CHARS = 200
const SCOPE_KEY_RE = /^[0-9a-f]{12}$/
const ALLOWED_KEYS = new Set([
	'globalMemoryMaxChars',
	'workspaceMemoryMaxChars',
	'workspaceMemoryMaxCharsByKey',
])

function isValidBudgetInt(n) {
	return typeof n === 'number' && Number.isInteger(n) && n >= MIN_BUDGET_CHARS
}

/** Validate the plugin configuration. */
export function validateConfig(value) {
	if (value === undefined || value === null) return { value: {} }
	if (typeof value !== 'object' || Array.isArray(value)) {
		return { issues: [{ message: 'dsh-memora config must be an object' }] }
	}
	const keys = Object.keys(value)
	const unknown = keys.filter((key) => !ALLOWED_KEYS.has(key))
	if (unknown.length > 0) {
		return {
			issues: [
				{
					message:
						'dsh-memora 无需在配置中填写参数，不接受 ' +
						unknown.map((key) => JSON.stringify(key)).join(', '),
				},
			],
		}
	}
	const normalized = {}
	const issues = []
	if (value.globalMemoryMaxChars !== undefined) {
		if (!isValidBudgetInt(value.globalMemoryMaxChars)) {
			issues.push({ message: 'globalMemoryMaxChars 必须是 >= 200 的整数' })
		} else {
			normalized.globalMemoryMaxChars = value.globalMemoryMaxChars
		}
	}
	if (value.workspaceMemoryMaxChars !== undefined) {
		if (!isValidBudgetInt(value.workspaceMemoryMaxChars)) {
			issues.push({ message: 'workspaceMemoryMaxChars 必须是 >= 200 的整数' })
		} else {
			normalized.workspaceMemoryMaxChars = value.workspaceMemoryMaxChars
		}
	}
	if (value.workspaceMemoryMaxCharsByKey !== undefined) {
		const map = value.workspaceMemoryMaxCharsByKey
		if (!map || typeof map !== 'object' || Array.isArray(map)) {
			issues.push({ message: 'workspaceMemoryMaxCharsByKey 必须是对象' })
		} else {
			const out = {}
			for (const [k, v] of Object.entries(map)) {
				if (!SCOPE_KEY_RE.test(k)) {
					issues.push({ message: 'workspaceMemoryMaxCharsByKey 的键必须是 12 位小写十六进制 scopeKey：' + JSON.stringify(k) })
				} else if (!isValidBudgetInt(v)) {
					issues.push({ message: 'workspaceMemoryMaxCharsByKey[' + JSON.stringify(k) + '] 必须是 >= 200 的整数' })
				} else {
					out[k] = v
				}
			}
			normalized.workspaceMemoryMaxCharsByKey = out
		}
	}
	if (issues.length > 0) return { issues }
	return { value: normalized }
}

/** Resolve the effective L0 character budget for a global or workspace scope. */
export function resolveMemoryBudget(config, { scopeKind, scopeKey } = {}) {
	const cfg = config && typeof config === 'object' ? config : {}
	if (scopeKind === SCOPE_PROJECT) {
		const byKey = cfg.workspaceMemoryMaxCharsByKey
		if (byKey && typeof byKey === 'object' && typeof scopeKey === 'string' && isValidBudgetInt(byKey[scopeKey])) {
			return byKey[scopeKey]
		}
		if (isValidBudgetInt(cfg.workspaceMemoryMaxChars)) {
			return cfg.workspaceMemoryMaxChars
		}
		return WORKSPACE_MEMORY_PROMPT_MAX_CHARS
	}
	if (isValidBudgetInt(cfg.globalMemoryMaxChars)) {
		return cfg.globalMemoryMaxChars
	}
	return GLOBAL_MEMORY_PROMPT_MAX_CHARS
}

/** The Cordis-facing schema. */
export const Config = {
	'~standard': {
		version: STANDARD_SCHEMA_VERSION,
		vendor: 'dsh-memora',
		validate: validateConfig,
	},
}

export default Config
