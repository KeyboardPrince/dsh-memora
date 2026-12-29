/** Zero-LLM structured engineering fact extractor (`tool_digest`). */

import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'

import { stripInjectedBlocks } from './echo.js'
import { redactSecrets } from './secrets.js'

const MAX_BUFFERED_SESSIONS = 256
const MAX_CALL_RECORDS = 256
const MAX_FILES = 6
const MAX_DELIVERABLES = 6
const MAX_COMMANDS = 4
const MAX_ERRORS = 4
const MAX_SYMBOLS = 6
const MAX_FAILING_TESTS = 4
const MAX_DIFF_PAYLOAD_BYTES = 200 * 1024
const MAX_TASK_HINT_CHARS = 96
const MAX_SUMMARY_CHARS = 360
const MAX_STORED_CMD_CHARS = 400
const MAX_DISPLAY_PATH_CHARS = 80
const MAX_DISPLAY_PATH_SEGMENTS = 4
const SUMMARY_VERSION = 2

const FILE_EDIT_TOOL_RE = /^(?:edit|edit_file|write|write_file|apply_patch|create|patch|replace|delete|remove|rename|move|apply_diff|save)$/i
const FILE_EDIT_FALLBACK_RE = /(?:edit|write|create|patch|replace|apply_diff|apply_patch|save)/i
// `pwsh` is the Windows shell tool DSH actually registers (dsh-tool-pwsh); `bash` is the POSIX one.
const COMMAND_TOOL_RE = /(?:bash|pwsh|shell|exec|run_command|terminal|cmd|powershell|command)/i
const PRESENT_TOOL_RE = /^present$/i
const MEMORY_TOOL_RE = /^mind_/i
const PTC_CONTAINER_RE = /^run_code$/i

const WRAPPER_ERROR_NAMES = new Set([
	'CodeRunFailedError',
	'ToolArgsError',
	'FsError',
	'ToolCallError',
	'NativeCommandError',
	'JsonSchemaError',
	'HarnessError',
	'EXISTS',
	'EXIT',
	'ERROR',
	'EQUIV',
])

const WRAPPER_ERROR_LOWER = new Set([...WRAPPER_ERROR_NAMES].map((name) => name.toLowerCase()))

const WRAPPER_PREFIX_RE = /^(?:CodeRunFailedError|ToolArgsError|FsError|ToolCallError|NativeCommandError|JsonSchemaError|HarnessError|Error)\s*[:：]\s*/i

const ERROR_CODE_RE =
	/\b(?:SQLITE_[A-Z_]+|ERR_[A-Z0-9_]+|E(?:NOENT|ACCES|PERM|EXIST|CONNREFUSED|CONNRESET|TIMEDOUT|BUSY|AGAIN|PIPE|NOTDIR|ISDIR|NOSPC|ADDRINUSE)|HTTP\s+[45]\d\d|[A-Z][a-zA-Z]+Error)\b/g

const TRANSIENT_ARG_ERR_RE =
	/\b(?:JsonSchemaError|invalid_args|ParameterBinding|ParserError|MissingRequired|Unexpected token)\b|cannot patch|patch line \d+|invalid arguments|"arguments"\s+must\s+be\s+an\s+object|参数错误|语法错误|缺少必需参数/i

const COMMAND_SHIM_RE = /\b(npm|npx|pnpm|yarn|node|git)\.(?:cmd|exe|bat)\b/gi

const APPLY_PATCH_FILE_RE = /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s*(.+)$|^\*\*\*\s+Move\s+to:\s*(.+)$/gm

const GIT_COMMIT_RE = /\b(?:git\s+commit|\[[a-zA-Z0-9/_-]+\s+[0-9a-f]{7,12}\])\b/i
const PATH_KEYS = ['path', 'Path', 'file', 'filePath', 'file_path', 'TargetFile', 'target', 'dest']
const CMD_KEYS = ['command', 'CommandLine', 'cmd', 'script']

const READONLY_BIN_SET = new Set([
	'ls',
	'dir',
	'cat',
	'type',
	'head',
	'tail',
	'less',
	'more',
	'pwd',
	'echo',
	'printf',
	'rg',
	'grep',
	'egrep',
	'fgrep',
	'find',
	'fd',
	'which',
	'where',
	'where.exe',
	'wc',
	'stat',
	'file',
	'tree',
	'env',
	'printenv',
	'whoami',
	'hostname',
	'uname',
	'date',
	'get-content',
	'gc',
	'get-childitem',
	'gci',
	'select-string',
	'sls',
	'get-item',
	'gi',
	'test-path',
	'resolve-path',
	'get-location',
	'gl',
	'write-output',
	'get-command',
	'gcm',
	'format-table',
	'ft',
	'format-list',
	'fl',
	'select-object',
	'select',
	'sort-object',
	'sort',
	'measure-object',
	'measure',
	'where-object',
	'where',
	'foreach-object',
])

const READONLY_GIT_SUB_RE = /^git\s+(?:status|log|diff|show|branch|rev-parse|remote|describe|ls-files|ls-tree|tag\s+-l|config\s+--get|config\s+--list)\b/i

function parseArgs(raw) {
	if (raw && typeof raw === 'object') return raw
	if (typeof raw !== 'string' || raw.trim() === '') return null
	try {
		const parsed = JSON.parse(raw)
		return parsed && typeof parsed === 'object' ? parsed : null
	} catch {
		return null
	}
}

function normalizeFileDisplay(rawPath) {
	if (typeof rawPath !== 'string') return ''
	let cleaned = rawPath
		.trim()
		.replace(/^["']|["']$/g, '')
		.replaceAll('\\', '/')
		.replace(/\/+/g, '/')
		.replace(/^\.\//, '')
		.replace(/\/+$/, '')
	const absolute = /^[A-Za-z]:\//.test(cleaned) || cleaned.startsWith('/')
	if (absolute) cleaned = cleaned.replace(/^[A-Za-z]:/, '').replace(/^\/+/, '')
	if (cleaned === '' || cleaned.length > 260) return ''
	const parts = cleaned.split('/').filter(Boolean)
	if (!absolute && cleaned.length <= MAX_DISPLAY_PATH_CHARS) return cleaned
	if (absolute && parts.length <= 3) return parts.slice(-2).join('/')
	if (parts.length > MAX_DISPLAY_PATH_SEGMENTS) return parts.slice(-MAX_DISPLAY_PATH_SEGMENTS).join('/')
	if (parts.length >= 2) return parts.join('/')
	return basename(cleaned)
}

function clipStr(text, maxLen) {
	const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
	const chars = Array.from(flat)
	if (chars.length <= maxLen) return flat
	if (maxLen <= 1) return chars.slice(0, maxLen).join('')
	return chars.slice(0, maxLen - 1).join('') + '…'
}

function charCount(value) {
	return Array.from(String(value ?? '')).length
}

export function normalizeCommandKey(cmd) {
	return String(cmd ?? '').replace(COMMAND_SHIM_RE, '$1').replace(/\s+/g, ' ').trim()
}

function commandPriority(entry) {
	if (GIT_COMMIT_RE.test(entry?.cmd ?? '') || entry?.category === 'Git 提交') return 3
	if (entry?.category === '测试' || entry?.category === '构建') return 2
	if (entry?.category && entry.category !== '脚本运行') return 1
	return 0
}

function selectTopFiles(state) {
	const entries = []
	let index = 0
	for (const [name, stats] of state.fileStats) {
		entries.push({ name, count: stats.count, lastStep: stats.lastStep, index: index++ })
	}
	entries.sort((a, b) => b.count - a.count || b.lastStep - a.lastStep || a.index - b.index)
	const files = entries.slice(0, MAX_FILES).sort((a, b) => a.index - b.index).map((entry) => entry.name)
	return { files, total: entries.length }
}

function trimDanglingClosers(str) {
	let s = String(str ?? '').trimEnd()
	s = s.replace(/[,，;；:：、\-–—/\\(\[{「（"'`]+$/, '').trimEnd()
	const pairs = [
		['(', ')'],
		['（', '）'],
		['[', ']'],
		['{', '}'],
		['「', '」'],
		['`', '`'],
		['"', '"'],
	]
	let changed = true
	while (changed && s !== '') {
		changed = false
		for (const [open, close] of pairs) {
			if (open === close) {
				const count = s.split(open).length - 1
				if (count % 2 === 1) {
					const idx = s.lastIndexOf(open)
					if (idx >= s.length - 20) {
						s = s.slice(0, idx).trimEnd()
						changed = true
					}
				}
			} else {
				const opens = s.split(open).length - 1
				const closes = s.split(close).length - 1
				if (opens > closes) {
					const idx = s.lastIndexOf(open)
					if (idx >= s.length - 24) {
						s = s.slice(0, idx).trimEnd()
						changed = true
					}
				}
			}
		}
		if (changed) s = s.replace(/[,，;；:：、\-–—/\\]+$/, '').trimEnd()
	}
	return s
}

/** Smart truncation on word/punctuation boundaries, trimming dangling unclosed delimiters. */
export function clipSmart(text, maxLen) {
	const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
	const chars = Array.from(flat)
	if (chars.length <= maxLen) return flat
	if (maxLen <= 1) return chars.slice(0, maxLen).join('')
	const limit = maxLen - 1
	const minCut = Math.floor(limit * 0.65)
	let cut = -1
	for (let i = limit - 1; i >= minCut; i--) {
		const ch = chars[i]
		if (/[\s;；,，|、)）\]}」/。！？!?]/.test(ch)) {
			cut = /[\s;；,，|、/]/.test(ch) ? i : i + 1
			break
		}
	}
	const head = cut > 0 ? chars.slice(0, cut).join('') : chars.slice(0, limit).join('')
	const cleaned = trimDanglingClosers(head)
	return (cleaned !== '' ? cleaned : head.trimEnd()) + '…'
}

/** Middle-ellipsis compression for long filenames, preserving the file extension. */
function compactFileName(name, maxLen) {
	const s = String(name ?? '')
	const chars = Array.from(s)
	if (chars.length <= maxLen) return s
	if (maxLen <= 6) return chars.slice(0, maxLen - 1).join('') + '…'
	const dot = s.lastIndexOf('.')
	const ext = dot > 0 && s.length - dot <= 10 ? s.slice(dot) : ''
	const stem = ext ? s.slice(0, dot) : s
	const stemChars = Array.from(stem)
	const budget = maxLen - Array.from(ext).length - 1
	if (budget <= 4) return chars.slice(0, maxLen - 1).join('') + '…'
	const headLen = Math.ceil(budget * 0.55)
	const tailLen = Math.max(2, budget - headLen)
	return stemChars.slice(0, headLen).join('') + '…' + stemChars.slice(-tailLen).join('') + ext
}

function fitItemsAtomically(prefix, items, budget, overflowFormatter) {
	if (!Array.isArray(items) || items.length === 0) return ''
	const overflowAll = overflowFormatter ? overflowFormatter(items.length, items.length) : ''
	const full = prefix + items.join(', ') + overflowAll
	if (charCount(full) <= budget) return full
	const avail = budget - charCount(prefix)
	if (avail <= 0) return ''
	for (let k = items.length; k >= 1; k--) {
		const more = k < items.length || overflowAll !== '' ? (overflowFormatter ? overflowFormatter(items.length, k) : ` 等 ${items.length} 个`) : ''
		const candidate = items.slice(0, k).join(', ') + more
		if (charCount(candidate) <= avail) return prefix + candidate
	}
	return ''
}

function fitCommandLabels(items, maxChars) {
	const normalized = items.map((item) =>
		typeof item === 'string'
			? { body: item, suffix: '' }
			: { body: String(item?.body ?? ''), suffix: String(item?.suffix ?? '') },
	)
	const render = (item) => item.body + item.suffix
	const full = normalized.map(render).join('; ')
	if (charCount(full) <= maxChars) return full
	const kept = []
	let avail = maxChars
	for (let i = normalized.length - 1; i >= 0; i--) {
		const rendered = render(normalized[i])
		const need = charCount(rendered) + (kept.length > 0 ? 2 : 0)
		if (need <= avail) {
			kept.unshift(rendered)
			avail -= need
		}
	}
	if (kept.length > 0) {
		const omitted = normalized.length - kept.length
		if (omitted > 0) {
			const note = `; 等 ${omitted} 条`
			if (charCount(kept.join('; ') + note) <= maxChars) {
				return kept.join('; ') + note
			}
		}
		return kept.join('; ')
	}
	// Even a single item exceeds maxChars: shrink ONLY body while protecting badge/test/fix suffix.
	const last = normalized[normalized.length - 1]
	if (!last) return ''
	const suffixLen = charCount(last.suffix)
	const bodyBudget = maxChars - suffixLen
	if (bodyBudget <= 0) return last.suffix.trimStart()
	return clipSmart(last.body, bodyBudget) + last.suffix
}

function pushText(out, value) {
	if (typeof value === 'string' && value.trim() !== '') out.push(value)
}

function pushContentBlocks(out, blocks) {
	if (typeof blocks === 'string') {
		pushText(out, blocks)
		return
	}
	if (!Array.isArray(blocks)) return
	for (const block of blocks) {
		if (typeof block === 'string') {
			pushText(out, block)
			continue
		}
		if (typeof block?.text === 'string') out.push(block.text)
		else pushText(out, block?.content)
	}
}

/** Flatten a non-string error payload (`result.error.info`, …) into bounded text. */
function objectToText(value) {
	if (typeof value === 'string') return value
	if (!value || typeof value !== 'object') return ''
	const parts = []
	for (const key of ['message', 'info', 'code', 'name', 'stderr', 'stdout', 'text']) {
		const field = value[key]
		if (typeof field === 'string' && field.trim() !== '') parts.push(field)
		else if (field && typeof field === 'object') {
			try {
				parts.push(JSON.stringify(field).slice(0, 400))
			} catch {
				/* a circular payload contributes nothing */
			}
		}
	}
	if (parts.length > 0) return parts.join(' ')
	try {
		return JSON.stringify(value).slice(0, 400)
	} catch {
		return ''
	}
}

function extractTextFromResult(data, options = {}) {
	if (typeof data === 'string') return data
	if (!data || typeof data !== 'object') return ''
	const errorOnly = options.errorOnly === true
	const out = []
	for (const f of errorOnly ? [data.error, data.stderr] : [data.error, data.stderr, data.output, data.text, data.message]) {
		pushText(out, f)
	}
	if (!errorOnly) pushContentBlocks(out, data.content)
	else if (data.isError === true) pushContentBlocks(out, data.content)

	const message = data.message
	if (message && typeof message === 'object') {
		if (!errorOnly || message.isError === true) {
			pushContentBlocks(out, message.content)
			pushText(out, message.text)
		}
	}
	if (data.error && typeof data.error === 'object') pushText(out, objectToText(data.error))
	return out.join('\n').slice(0, 3000)
}

/** Strip boilerplate wrapper names and extract a single-line root cause. */
function extractRootCause(rawText) {
	const safe = redactSecrets(String(rawText ?? '')).text
	if (safe.trim() === '') return ''
	const lines = safe
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter(Boolean)

	const cleanedLines = []
	for (let line of lines) {
		// Strip repeated wrapper prefixes like `CodeRunFailedError: NativeCommandError: ...`
		let prev
		do {
			prev = line
			line = line.replace(WRAPPER_PREFIX_RE, '').trim()
		} while (line !== prev && line !== '')

		if (line === '') continue
		if (WRAPPER_ERROR_LOWER.has(line.toLowerCase())) continue
		if (/^at\s+\S+/.test(line)) continue // JS/Node stack frame
		if (/^File\s+"[^"]+",\s+line\s+\d+/.test(line)) continue // Python stack frame
		if (/^[\[{].*[\]}]$/.test(line) && line.length > 180) continue // Huge JSON blob
		cleanedLines.push(line)
	}

	if (cleanedLines.length === 0) return ''
	const priority = cleanedLines.find((l) =>
		/(?:SQLITE_|ERR_|ENOENT|EACCES|EPERM|ETIMEDOUT|ECONNREFUSED|Error:|Exception|failed|fatal:|Cannot\s|找不到|失败|异常|拒绝)/i.test(l),
	)
	return clipStr(priority ?? cleanedLines[0], 110)
}

function collectErrorCodes(rawText) {
	const safe = redactSecrets(String(rawText ?? '')).text
	const codes = []
	ERROR_CODE_RE.lastIndex = 0
	let m
	while ((m = ERROR_CODE_RE.exec(safe)) !== null) {
		const code = m[0].replace(/\s+/g, ' ').trim()
		if (WRAPPER_ERROR_LOWER.has(code.toLowerCase())) continue
		if (!codes.includes(code)) codes.push(code)
		if (codes.length >= MAX_ERRORS) break
	}
	return codes
}

/** Extract compact pass/fail/skipped/executed counts from common test-runner outputs. */
export function extractTestSummary(rawText) {
	const text = String(rawText ?? '').replace(/\u001b\[[0-9;]*m/g, '')
	if (text.trim() === '') return null
	const firstNumber = (patterns) => {
		for (const pattern of patterns) {
			const match = pattern.exec(text)
			if (match) return Number(match[1])
		}
		return null
	}
	if (/\[no test files\]|\bNo tests found\b|\bcollected 0 items\b/i.test(text)) {
		return { passed: 0, failed: 0, total: 0, skipped: 0, executed: 0 }
	}
	const passed = firstNumber([/\b(\d+)\s+(?:passed|passing)\b/i, /\bpass(?:ed|ing)?\s*[:=]?\s*(\d+)\b/i])
	const failed = firstNumber([/\b(\d+)\s+(?:failed|failing)\b/i, /\bfail(?:ed|ing)?\s*[:=]?\s*(\d+)\b/i])
	const skipped = firstNumber([/\b(\d+)\s+(?:skipped|ignored|todo|pending)\b/i, /\bskip(?:ped)?\s*[:=]?\s*(\d+)\b/i])
	let total = firstNumber([/\b(\d+)\s+total\b/i, /\btests?\s*[:=]?\s*(\d+)\b/i])
	if (total === null && passed !== null && failed !== null) total = passed + failed + (skipped ?? 0)
	if (total === null && passed === null && failed === null && skipped === null) return null
	const executed = (passed ?? 0) + (failed ?? 0)
	const result = { passed, failed, total, executed }
	if (skipped !== null) result.skipped = skipped
	return result
}

const SYMBOL_DECL_RE =
	/\b(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\s+\*?([A-Za-z_$][A-Za-z0-9_$]*)|class\s+([A-Za-z_$][A-Za-z0-9_$]*)|const\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][A-Za-z0-9_$]*)\s*=>|def\s+([A-Za-z_][A-Za-z0-9_]*)|fn\s+([A-Za-z_][A-Za-z0-9_]*)|func\s+(?:\([^)]*\)\s*)?([A-Za-z_][A-Za-z0-9_]*))/g

const SYMBOL_STOPWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'new', 'async', 'await', 'function', 'class', 'const', 'let', 'var'])

function collectSymbolsFromText(text, out) {
	if (typeof text !== 'string' || text === '' || out.length >= MAX_SYMBOLS) return
	SYMBOL_DECL_RE.lastIndex = 0
	let m
	while ((m = SYMBOL_DECL_RE.exec(text)) !== null) {
		const name = m[1] || m[2] || m[3] || m[4] || m[5] || m[6] || ''
		if (!name || name.length < 2 || SYMBOL_STOPWORDS.has(name)) continue
		if (!out.includes(name)) out.push(name)
		if (out.length >= MAX_SYMBOLS) break
	}
}

function countNonEmptyLines(text) {
	if (typeof text !== 'string' || text === '') return 0
	return text.split(/\r?\n/).filter((l) => l.trim() !== '').length
}

function payloadTooLarge(args) {
	if (typeof args === 'string') return Buffer.byteLength(args, 'utf8') > MAX_DIFF_PAYLOAD_BYTES
	if (args && typeof args === 'object') {
		let total = 0
		for (const val of Object.values(args)) {
			if (typeof val === 'string') {
				total += Buffer.byteLength(val, 'utf8')
				if (total > MAX_DIFF_PAYLOAD_BYTES) return true
			}
		}
	}
	return false
}

/** Extract line-level diff stats and declared symbols from file-edit tool arguments. */
export function extractDiffInfo(toolName, args) {
	const empty = { added: 0, removed: 0, symbols: [] }
	if (!args || payloadTooLarge(args)) return empty
	const parsed = parseArgs(args)
	let added = 0
	let removed = 0
	const symbols = []

	const patchText =
		typeof parsed?.input === 'string'
			? parsed.input
			: typeof parsed?.patch === 'string'
				? parsed.patch
				: /apply_patch/i.test(String(toolName ?? '')) && typeof args === 'string'
					? args
					: ''

	if (patchText !== '') {
		const addedLines = []
		for (const line of patchText.split(/\r?\n/)) {
			if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('***')) continue
			if (line.startsWith('+')) {
				added += 1
				addedLines.push(line.slice(1))
			} else if (line.startsWith('-')) {
				removed += 1
			}
		}
		collectSymbolsFromText(addedLines.join('\n'), symbols)
		return { added, removed, symbols }
	}

	if (parsed) {
		const oldStr = parsed.old_string ?? parsed.oldText ?? parsed.TargetContent ?? parsed.search ?? null
		const newStr = parsed.new_string ?? parsed.newText ?? parsed.ReplacementContent ?? parsed.replace ?? null
		if (typeof oldStr === 'string' || typeof newStr === 'string') {
			added += countNonEmptyLines(newStr ?? '')
			removed += countNonEmptyLines(oldStr ?? '')
			collectSymbolsFromText(String(newStr ?? ''), symbols)
			return { added, removed, symbols }
		}
		const content = parsed.content ?? parsed.Content ?? parsed.CodeContent ?? null
		if (typeof content === 'string') {
			added += countNonEmptyLines(content)
			collectSymbolsFromText(content, symbols)
			return { added, removed, symbols }
		}
	}
	return empty
}

/** Extract failing test names from common test runner outputs. */
export function extractFailingTests(rawText) {
	const safe = redactSecrets(String(rawText ?? '').replace(/\u001b\[[0-9;]*m/g, '')).text
	if (safe.trim() === '') return []
	const names = []
	const patterns = [
		/^\s*[✖✗✕×]\s+(.+?)(?:\s+\(\d+(?:\.\d+)?\s*(?:ms|s)\))?\s*$/gm,
		/^\s*FAIL\s+[^\s>]+\s*>\s*(.+?)\s*$/gm,
		/^\s*FAILED\s+([^\s]+::[^\s]+)\b/gm,
		/^\s*---\s+FAIL:\s+([^\s(]+)/gm,
		/^\s*test\s+([A-Za-z0-9_:.-]+)\s+\.\.\.\s+FAILED\b/gm,
	]
	for (const re of patterns) {
		re.lastIndex = 0
		let m
		while ((m = re.exec(safe)) !== null) {
			const name = clipStr(m[1], 80)
			if (name && !names.includes(name)) names.push(name)
			if (names.length >= MAX_FAILING_TESTS) return names
		}
	}
	return names
}

function categoryToVerifyKind(category) {
	if (category === '测试') return 'test'
	if (category === '构建') return 'build'
	if (category === '代码检查') return 'lint'
	if (category === '脚本运行') return 'script'
	return 'other'
}

function isFullSuiteCommand(cmd, verifyKind) {
	if (verifyKind !== 'test') return false
	const norm = normalizeCommandKey(cmd)
	if (norm === '') return false
	return !/(?:\.test\.[cm]?[jt]sx?|\.spec\.[cm]?[jt]sx?|_test\.(?:py|go)|test_[^\s]+\.py|\s--(?:grep|testNamePattern|filter|-test)\b|-k\s+|-run\s+)/i.test(norm)
}

/** Build object-anchored error signatures for cross-turn resolution. */
export function buildErrorSignatures(errors, commands, files, failingTests = []) {
	const errs = Array.isArray(errors) ? errors : []
	const cmds = Array.isArray(commands) ? commands : []
	const fileList = Array.isArray(files) ? files.filter((f) => typeof f === 'string' && f !== '') : []
	const failList = Array.isArray(failingTests) ? failingTests.filter((t) => typeof t === 'string' && t !== '') : []
	const failedCmds = cmds.filter((c) => c && c.ok === false)
	const sigs = []
	const seen = new Set()
	for (const err of errs) {
		if (!err) continue
		const verifyKind = categoryToVerifyKind(err.category)
		const matchedCmd = failedCmds.find((c) => categoryToVerifyKind(c.category) === verifyKind) ?? failedCmds[0] ?? null
		const cmdNorm = matchedCmd?.cmd ? normalizeCommandKey(matchedCmd.cmd) : ''
		const isFullSuite = isFullSuiteCommand(cmdNorm, verifyKind)
		const targetPath = fileList[0] ?? null
		const codes = Array.isArray(err.codes)
			? err.codes.filter((code) => typeof code === 'string' && !WRAPPER_ERROR_LOWER.has(code.toLowerCase()))
			: []
		const sigFailing = verifyKind === 'test' ? failList.slice(0, MAX_FAILING_TESTS) : []
		const sigKey = [verifyKind, cmdNorm || '*', codes[0] || '*', targetPath || '*'].join('|')
		if (seen.has(sigKey)) continue
		seen.add(sigKey)
		sigs.push({ sigKey, verifyKind, cmdNorm, isFullSuite, targetPath, codes, failingTests: sigFailing })
	}
	return sigs
}

const GIT_WORK_TREE_CACHE_TTL_MS = 5000
const GIT_BLOB_CACHE_TTL_MS = 5000
const GIT_BLOB_CACHE_MAX = 512
const GIT_WORK_TREE_CACHE_MAX = 128
const gitWorkTreeCache = new Map()
const gitBlobCache = new Map()

function setBoundedCache(map, key, value, maxSize) {
	map.delete(key)
	map.set(key, value)
	while (map.size > maxSize) {
		const oldest = map.keys().next().value
		if (oldest === undefined) break
		map.delete(oldest)
	}
}

function isInsideGitWorkTree(repoRoot, nowMs) {
	const rootKey = resolve(repoRoot)
	const cached = gitWorkTreeCache.get(rootKey)
	if (cached && nowMs - cached.at < GIT_WORK_TREE_CACHE_TTL_MS) return cached.inside
	let cur = rootKey
	let inside = false
	for (let depth = 0; depth < 16; depth += 1) {
		try {
			statSync(join(cur, '.git'))
			inside = true
			break
		} catch {
			const parent = dirname(cur)
			if (parent === cur) break
			cur = parent
		}
	}
	setBoundedCache(gitWorkTreeCache, rootKey, { inside, at: nowMs }, GIT_WORK_TREE_CACHE_MAX)
	return inside
}

/**
 * Batch-compute working-tree Git blob SHA-1 OIDs for repo-relative paths using
 * pure Node fs + crypto with (mtimeMs, size) + short TTL caching (zero git subprocesses).
 */
export function captureGitFileBlobs(repoRoot, relPaths, options = {}) {
	if (typeof repoRoot !== 'string' || repoRoot.trim() === '' || !Array.isArray(relPaths) || relPaths.length === 0) {
		return {}
	}
	const maxFileBytes = Number.isFinite(options.maxFileBytes) && options.maxFileBytes > 0 ? options.maxFileBytes : 2 * 1024 * 1024
	const maxFiles = Number.isFinite(options.maxFiles) && options.maxFiles > 0 ? options.maxFiles : 12
	const nowMs = Date.now()

	const resolvedRoot = resolve(repoRoot)
	if (!isInsideGitWorkTree(resolvedRoot, nowMs)) return {}
	const rootPrefix = resolvedRoot.endsWith('\\') || resolvedRoot.endsWith('/') ? resolvedRoot : resolvedRoot + (process.platform === 'win32' ? '\\' : '/')

	const result = {}
	const seen = new Set()
	let count = 0
	for (const raw of relPaths) {
		if (count >= maxFiles) break
		if (typeof raw !== 'string') continue
		const norm = raw.trim().replaceAll('\\', '/').replace(/^\.\//, '')
		if (norm === '' || norm.startsWith('/') || norm.includes('..') || seen.has(norm)) continue
		seen.add(norm)
		const fullPath = resolve(resolvedRoot, norm)
		if (fullPath !== resolvedRoot && !fullPath.startsWith(rootPrefix)) continue
		try {
			const st = statSync(fullPath)
			if (!st.isFile() || st.size > maxFileBytes) continue
			count += 1
			const cached = gitBlobCache.get(fullPath)
			if (cached && nowMs - cached.at < GIT_BLOB_CACHE_TTL_MS && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
				result[norm] = cached.oid
				continue
			}
			const buf = readFileSync(fullPath)
			const oid = createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex')
			setBoundedCache(gitBlobCache, fullPath, { oid, mtimeMs: st.mtimeMs, size: st.size, at: nowMs }, GIT_BLOB_CACHE_MAX)
			result[norm] = oid
		} catch {
			// Skip missing/unreadable files so a deleted file does not abort the batch.
		}
	}
	return result
}

/** Check whether a raw taskHint is a low-information continuation cue. */
export function isContinuationTaskHint(rawHint) {
	const trimmed = String(rawHint ?? '').replace(/\s+/g, ' ').trim()
	if (trimmed === '') return true
	return LOW_INFO_TASK_HINT_RE.test(trimmed)
}

/** Compute Jaccard similarity over character bigrams (secondary episode tie-breaker). */
export function charBigramSimilarity(a, b) {
	const clean = (s) => String(s ?? '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
	const sa = clean(a)
	const sb = clean(b)
	if (sa === '' || sb === '') return 0
	if (sa === sb) return 1
	if (sa.length < 2 || sb.length < 2) return sa === sb ? 1 : 0
	const bigrams = (s) => {
		const set = new Set()
		for (let i = 0; i < s.length - 1; i += 1) set.add(s.slice(i, i + 2))
		return set
	}
	const ba = bigrams(sa)
	const bb = bigrams(sb)
	let intersection = 0
	for (const g of ba) if (bb.has(g)) intersection += 1
	const union = ba.size + bb.size - intersection
	return union === 0 ? 0 : intersection / union
}

/** Extract a lightweight Git anchor from common commit/rev-parse/status output. */
export function extractGitAnchor(command, rawOutput) {
	const cmd = String(command ?? '').trim()
	const output = String(rawOutput ?? '')
	const anchor = {}
	if (cmd === '' || output.trim() === '') return anchor
	if (/\bgit\s+commit\b/i.test(cmd)) {
		const match = /\[([^\]\r\n]+?)\s+(?:\([^)]*\)\s+)?([0-9a-f]{7,40})\]\s*([^\r\n]*)/i.exec(output)
		if (match) {
			const branch = match[1].trim()
			if (branch !== '' && branch !== 'detached HEAD') anchor.branch = branch
			anchor.head = match[2]
			const subject = match[3].trim()
			if (subject !== '') anchor.subject = subject
		}
	}
	if (/\bgit\s+rev-parse\s+(?:--short\s+)?(?:HEAD|@)\b/i.test(cmd)) {
		const match = /\b([0-9a-f]{7,40})\b/i.exec(output)
		if (match) anchor.head = match[1]
	}
	if (/\bgit\s+(?:branch\s+--show-current|rev-parse\s+--abbrev-ref\s+HEAD)\b/i.test(cmd)) {
		const line = output
			.split(/\r?\n/)
			.map((value) => value.trim())
			.find(Boolean)
		if (line && line !== 'HEAD' && !/\s/.test(line)) anchor.branch = line
	}
	const onBranch = /^On branch ([^\r\n]+)/m.exec(output)
	if (onBranch) anchor.branch = onBranch[1].trim()
	const shortBranch = /^## ([^\s.]+)/m.exec(output)
	if (shortBranch && shortBranch[1] !== 'HEAD') anchor.branch = shortBranch[1]
	return anchor
}

/** Determine whether a shell command is purely read-only inspection. */
function isReadOnlyCommand(cmd) {
	const trimmed = String(cmd ?? '').trim()
	if (trimmed === '') return true
	// Output redirection or destructive/mutating operators disqualify read-only status.
	if (/(?:^|[^-])>{1,2}\s*\S/.test(trimmed) || /\b(?:Set-Content|Out-File|Add-Content|Tee-Object)\b/i.test(trimmed)) {
		return false
	}

	const segments = trimmed
		.split(/\s*(?:&&|\|\||;|\|)\s*/)
		.map((s) => s.trim())
		.filter(Boolean)
	if (segments.length === 0) return true

	for (let seg of segments) {
		// Strip leading `cd ...` / `Set-Location ...` or POSIX env assignments.
		seg = seg.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)+/, '').trim()
		if (seg === '') continue
		if (/^(?:cd|Set-Location|sl|pushd|popd)\b/i.test(seg)) continue
		if (/^git\b/i.test(seg)) {
			if (!READONLY_GIT_SUB_RE.test(seg)) return false
			continue
		}
		const head = seg.split(/\s+/)[0]?.toLowerCase() ?? ''
		if (!READONLY_BIN_SET.has(head)) return false
	}
	return true
}

/** Classify a shell command into an engineering action category. */
function classifyCommand(cmd) {
	const s = String(cmd ?? '').trim()
	if (s === '') return 'readonly'
	if (isReadOnlyCommand(s)) return 'readonly'
	if (
		/\b(?:npm\s+(?:run\s+)?test|pnpm\s+test|yarn\s+test|bun\s+test|node\s+--test|run-tests(?:\.mjs)?|vitest|jest|pytest|cargo\s+test|go\s+test|mocha|playwright|unittest)\b/i.test(
			s,
		)
	) {
		return '测试'
	}
	if (
		/\b(?:eslint|prettier|biome|check-syntax(?:\.mjs)?|npm\s+run\s+lint|pnpm\s+lint|ruff|flake8|mypy|clippy)\b/i.test(s) ||
		/\btsc\b.*--noEmit\b/i.test(s)
	) {
		return '代码检查'
	}
	if (
		/\b(?:npm\s+run\s+build|pnpm\s+build|yarn\s+build|vite\s+build|webpack|esbuild|rollup|cargo\s+build|go\s+build|dotnet\s+build|cmake|make)\b/i.test(
			s,
		) ||
		/^tsc(?:\s|$)/i.test(s)
	) {
		return '构建'
	}
	if (/\bgit\s+push\b/i.test(s)) return 'Git 推送'
	if (/\bgit\s+(?:commit|merge|rebase|cherry-pick|tag)\b/i.test(s)) return 'Git 提交'
	if (/\b(?:npm\s+(?:install|i|ci)|pnpm\s+(?:install|add)|yarn\s+(?:install|add)|pip\s+install|cargo\s+add)\b/i.test(s)) {
		return '安装'
	}
	if (/\b(?:npm\s+publish|cargo\s+publish|gh\s+release)\b/i.test(s)) return '发布'
	return '脚本运行'
}

function isFileEditTool(name) {
	if (!name) return false
	return FILE_EDIT_TOOL_RE.test(name) || FILE_EDIT_FALLBACK_RE.test(name)
}

function extractCommandString(args) {
	const parsed = parseArgs(args)
	let cmd = ''
	if (typeof args === 'string' && !parsed) {
		cmd = args
	} else if (parsed) {
		for (const key of CMD_KEYS) {
			if (typeof parsed[key] === 'string' && parsed[key].trim() !== '') {
				cmd = parsed[key]
				break
			}
		}
	}
	const description = typeof parsed?.description === 'string' ? redactSecrets(parsed.description).text.trim() : ''
	return {
		cmd: redactSecrets(cmd).text.trim(),
		description,
	}
}

function extractEditedFiles(toolName, args, meta) {
	const files = []
	const pushPath = (raw) => {
		const disp = normalizeFileDisplay(raw)
		if (disp && !files.includes(disp)) files.push(disp)
	}
	if (typeof meta?.path === 'string') pushPath(meta.path)
	const parsed = parseArgs(args)
	if (parsed) {
		for (const key of PATH_KEYS) {
			if (typeof parsed[key] === 'string' && parsed[key].trim() !== '') pushPath(parsed[key])
		}
	}
	if (/apply_patch/i.test(toolName)) {
		const patchText =
			typeof parsed?.input === 'string'
				? parsed.input
				: typeof parsed?.patch === 'string'
					? parsed.patch
					: typeof args === 'string'
						? args
						: ''
		if (patchText !== '') {
			APPLY_PATCH_FILE_RE.lastIndex = 0
			let m
			while ((m = APPLY_PATCH_FILE_RE.exec(patchText)) !== null) {
				pushPath(m[1] ?? m[2])
			}
		}
	}
	return files
}

function extractDeliverableFiles(data, args) {
	const files = []
	const pushPath = (raw) => {
		const disp = normalizeFileDisplay(raw)
		if (disp && !files.includes(disp)) files.push(disp)
	}
	const list = Array.isArray(data?.files) ? data.files : Array.isArray(data?.meta?.files) ? data.meta.files : null
	if (list) {
		for (const f of list) {
			if (typeof f === 'string') pushPath(f)
			else if (typeof f?.path === 'string') pushPath(f.path)
		}
	}
	const parsed = parseArgs(args)
	if (parsed) {
		if (Array.isArray(parsed.files)) {
			for (const f of parsed.files) {
				if (typeof f === 'string') pushPath(f)
				else if (typeof f?.path === 'string') pushPath(f.path)
			}
		}
		if (typeof parsed.path === 'string') pushPath(parsed.path)
	}
	if (typeof data?.meta?.path === 'string') pushPath(data.meta.path)
	return files
}

function clipPreserveNewlines(text, maxLen) {
	const normalized = String(text ?? '')
		.replace(/\r\n?/g, '\n')
		.split('\n')
		.map((line) => line.replace(/[ \t]+/g, ' ').trim())
		.join('\n')
		.replace(/\n{3,}/g, '\n\n')
		.trim()
	const chars = Array.from(normalized)
	if (chars.length <= maxLen) return normalized
	if (maxLen <= 1) return chars.slice(0, maxLen).join('')
	return chars.slice(0, maxLen - 1).join('') + '…'
}

function extractUserPromptText(event) {
	if (event?.type !== 'user/message') return ''
	const msg = event.data
	if (!msg || msg.source?.kind !== 'user') return ''
	const out = []
	if (typeof msg.content === 'string') pushText(out, msg.content)
	else pushContentBlocks(out, msg.content)
	if (typeof msg.text === 'string') pushText(out, msg.text)
	const stripped = stripInjectedBlocks(out.join('\n'))
	const safe = redactSecrets(stripped).text
	// Keep up to 600 chars with newlines in memory for drain-time title distillation;
	// the persisted task_hint column remains capped at MAX_TASK_HINT_CHARS by resolveDigestTaskHint.
	return clipPreserveNewlines(safe, 600)
}

const LOW_INFO_TASK_HINT_RE = /^(?:继续|好|好的|行|可以|嗯|执行|执行吧|开始|开始吧|动手|动手吧|按计划执行|照做|做吧|改吧|修吧|ok|okay|yes|go|continue|proceed|do it|run it|apply)[!！。.~～\s]*$/i
const KNOWN_FILE_EXT_PATTERN = '(?:md|markdown|txt|js|mjs|cjs|jsx|ts|mts|cts|tsx|json|jsonc|yaml|yml|toml|ini|cfg|conf|env|py|rb|go|rs|java|kt|cs|cpp|c|h|hpp|sh|bash|zsh|ps1|psm1|bat|cmd|sql|html|htm|css|scss|less|svg|xml|csv|log|diff|patch|lock)'
const AT_PATH_RE = new RegExp(
	'(?<![A-Za-z0-9._%+-])@(?:"([^"]+)"|\'([^\']+)\'|([A-Za-z]:[\\\\/][^\\s]+|\\/[^\\s]+|(?:\\.{1,2}[\\\\/])(?:[A-Za-z0-9._-]+[\\\\/])*[A-Za-z0-9._-]+|(?:[A-Za-z0-9._-]+[\\\\/]){2,}[A-Za-z0-9._-]+|(?:[A-Za-z0-9._-]+[\\\\/])+[A-Za-z0-9._-]+\\.' +
		KNOWN_FILE_EXT_PATTERN +
		'|[A-Za-z0-9][A-Za-z0-9._-]*\\.' +
		KNOWN_FILE_EXT_PATTERN +
		'))',
	'gi',
)
const TRAILING_PUNCT_RE = /[，。；：、！？）》」』"'.,;:!?)]+$/

function splitAtPathMatch(rawPath) {
	const s = String(rawPath ?? '')
	const punctMatch = TRAILING_PUNCT_RE.exec(s)
	if (!punctMatch) return { path: s, trailing: '' }
	return { path: s.slice(0, punctMatch.index), trailing: punctMatch[0] }
}

/** Replace @path mentions with basenames (stripping trailing punctuation cleanly). */
export function compactAtPathMentions(rawText, options = {}) {
	const preserveNewlines = options.preserveNewlines === true
	const text = preserveNewlines
		? String(rawText ?? '')
				.replace(/\r\n?/g, '\n')
				.split('\n')
				.map((line) => line.replace(/[ \t]+/g, ' ').trim())
				.join('\n')
				.replace(/\n{3,}/g, '\n\n')
				.trim()
		: String(rawText ?? '').replace(/\s+/g, ' ').trim()
	const maxBasenameLen = Number.isFinite(options.maxBasenameLen) ? options.maxBasenameLen : 0
	const basenames = []
	AT_PATH_RE.lastIndex = 0
	const cleaned = text.replace(AT_PATH_RE, (whole, dq, sq, bare) => {
		const isQuoted = dq !== undefined || sq !== undefined
		const raw = isQuoted ? (dq || sq || '') : (bare || '')
		const { path: stripped, trailing } = isQuoted ? { path: raw, trailing: '' } : splitAtPathMatch(raw)
		if (stripped === '') return whole
		const normalized = stripped.replace(/\\/g, '/')
		const base = basename(normalized)
		if (base === '' || base === '.' || base === '..') return whole
		basenames.push(base)
		const shown = maxBasenameLen > 0 && charCount(base) > maxBasenameLen ? compactFileName(base, maxBasenameLen) : base
		return shown + trailing
	})
	return { cleaned, basenames }
}

const DISTILL_SHORT_LIMIT = 56
const DISTILL_HARD_CAP = 64
const DISTILL_MIN_VALID = 6
const COURTESY_PREFIX_RE = /^(?:好的|好|行|可以|收到|嗯|明白|没问题|ok|okay)[!！。，,\s]+/i
const EXPLANATORY_PAREN_CONTENT_RE = /^(?:含|包括|例如|比如|注：|注:|即|也就是)/
const ACTION_VERB_PATTERN =
	'只修复|只改|修复|解决|实现|新增|添加|优化|重构|调整|修改|改成|改为|收拢|合并|拆分|删除|移除|清理|统一|替换|补充|支持|接入|迁移|回退|简化|对齐|重写|排查|审查|验证|提交|梳理|生成'
const POLITE_LEAD_RE = /^(?:帮我把|帮我|请把|请|麻烦)\s*/
const ACTION_VERB_HEAD_RE = new RegExp('^(?:' + ACTION_VERB_PATTERN + ')')
const ACTION_VERB_ANY_RE = new RegExp('(?:' + ACTION_VERB_PATTERN + ')')
const ACTION_VERB_CAPTURE_RE = new RegExp('^(?:帮我把|帮我|请把|请|麻烦)?\\s*(' + ACTION_VERB_PATTERN + ')')
const STRONG_FOCUS_RE = /(?:重点|主要|核心|真正)/
const MILD_SIDE_RE = /(?:顺手|顺便)/
const BACKGROUND_OPEN_RE = /^(?:基于|根据|考虑到|由于|现在|目前|当前|前面|刚才)/
const NEGATIVE_OPEN_RE = /^(?:不要|别|禁止|不用)/
const NEGATIVE_ANY_RE = /(?:不要|别|禁止|不用)/
const DANGLING_TAIL_RE = /(?:只修复|只改|只\S{0,3}|把|将|被|从|与|和|及|在|对|为|给|并|或|的|于|向|其|此)$/
const LIST_ITEM_LINE_RE = /^(?:(?:\d{1,2})[.)、．]|[①②③④⑤⑥⑦⑧⑨⑩]|[-*•])\s+(.+)$/
const LIST_INTRO_RE = /(?:以下|如下|这\s*\d+\s*个|问题|事项|几点|步骤|清单|列表|[：:]\s*$)/
const CODE_SPAN_PLACEHOLDER_RE = /\uE000CODE(\d+)\uE001/g
const DISTILL_BRACKET_PAIRS = [
	['「', '」'],
	['（', '）'],
	['《', '》'],
]

function protectCodeSpans(text) {
	const spans = []
	const masked = String(text ?? '').replace(/`[^`\n]+`/g, (match) => {
		const idx = spans.length
		spans.push(match)
		return '\uE000CODE' + idx + '\uE001'
	})
	return { masked, spans }
}

function restoreCodeSpans(text, spans) {
	if (!Array.isArray(spans) || spans.length === 0) return String(text ?? '')
	return String(text ?? '').replace(CODE_SPAN_PLACEHOLDER_RE, (whole, idx) => {
		const i = Number(idx)
		return Number.isInteger(i) && i >= 0 && i < spans.length ? spans[i] : whole
	})
}

function measuredLength(masked, spans) {
	return charCount(restoreCodeSpans(masked, spans))
}

function stripCourtesyPrefixes(text) {
	let s = String(text ?? '')
	for (let i = 0; i < 2; i++) {
		const next = s.replace(COURTESY_PREFIX_RE, '')
		if (next === s || next.trim() === '') break
		s = next.trimStart()
	}
	return s
}

function stripExplanatoryParens(masked) {
	const chars = Array.from(masked)
	const stack = []
	const ranges = []
	for (let i = 0; i < chars.length; i++) {
		const ch = chars[i]
		if (ch === '（' || ch === '(') {
			stack.push({ open: ch, start: i })
		} else if (ch === '）' || ch === ')') {
			const expected = ch === '）' ? '（' : '('
			for (let j = stack.length - 1; j >= 0; j--) {
				if (stack[j].open === expected) {
					const { start } = stack[j]
					stack.splice(j)
					// Only evaluate outermost matching pair here
					if (stack.length === 0) {
						const inner = chars.slice(start + 1, i).join('').trim()
						if (charCount(inner) >= 8 && EXPLANATORY_PAREN_CONTENT_RE.test(inner)) {
							ranges.push([start, i + 1])
						}
					}
					break
				}
			}
		}
	}
	if (ranges.length === 0) return masked
	let out = ''
	let cursor = 0
	for (const [start, end] of ranges) {
		out += chars.slice(cursor, start).join('')
		cursor = end
	}
	out += chars.slice(cursor).join('')
	return out
		.replace(/([，,；;。！？：:])\s*([，,；;。！？：:])+/g, '$1')
		.replace(/[ \t]{2,}/g, ' ')
		.trim()
}

function splitOutsideDelims(text, splitRe) {
	const parts = []
	let buf = ''
	let depthRound = 0
	let depthCorner = 0
	let depthBook = 0
	for (const ch of Array.from(String(text ?? ''))) {
		if (ch === '（' || ch === '(') depthRound += 1
		else if (ch === '）' || ch === ')') depthRound = Math.max(0, depthRound - 1)
		else if (ch === '「') depthCorner += 1
		else if (ch === '」') depthCorner = Math.max(0, depthCorner - 1)
		else if (ch === '《') depthBook += 1
		else if (ch === '》') depthBook = Math.max(0, depthBook - 1)
		if (depthRound === 0 && depthCorner === 0 && depthBook === 0 && splitRe.test(ch)) {
			const trimmed = buf.trim()
			if (trimmed !== '') parts.push(trimmed)
			buf = ''
			continue
		}
		buf += ch
	}
	const tail = buf.trim()
	if (tail !== '') parts.push(tail)
	return parts
}

function scoreDistillClause(clause, spans) {
	const raw = restoreCodeSpans(clause, spans).trim()
	if (raw === '' || charCount(raw) < 4) return -100
	if (LIST_ITEM_LINE_RE.test(raw)) return -20

	let score = 0
	const withoutPolite = raw.replace(POLITE_LEAD_RE, '')
	const head8 = Array.from(withoutPolite).slice(0, 8).join('')
	const head12 = Array.from(withoutPolite).slice(0, 12).join('')
	const hasHeadAction = ACTION_VERB_HEAD_RE.test(head8) || ACTION_VERB_ANY_RE.test(head8)
	const hasAction12 = ACTION_VERB_ANY_RE.test(head12)

	if (hasHeadAction) score += 10
	else if (ACTION_VERB_ANY_RE.test(raw)) score += 3

	if (STRONG_FOCUS_RE.test(raw)) score += 4
	if (MILD_SIDE_RE.test(raw)) score -= 3

	if (BACKGROUND_OPEN_RE.test(raw) && !hasAction12) score -= 8
	if (NEGATIVE_OPEN_RE.test(raw)) score -= 12
	else if (NEGATIVE_ANY_RE.test(raw) && !hasHeadAction) score -= 6

	if (/^将?其(?:从|改|调整|拆|合)/.test(raw) && !hasHeadAction) score -= 5
	if (measuredLength(clause, spans) >= 12 && measuredLength(clause, spans) <= DISTILL_SHORT_LIMIT) score += 2
	return score
}

function extractExplicitListItems(maskedText) {
	const lines = String(maskedText ?? '')
		.split('\n')
		.map((l) => l.trim())
		.filter(Boolean)
	const items = []
	for (const line of lines) {
		const m = LIST_ITEM_LINE_RE.exec(line)
		if (m) {
			const body = m[1].trim()
			if (body !== '') items.push(body)
		}
	}
	return items.length >= 2 ? items : []
}

function extractListItemShortName(itemMasked, spans) {
	let s = stripExplanatoryParens(itemMasked)
		.replace(/[。；;！!？?：:]+$/, '')
		.trim()
	const subClauses = splitOutsideDelims(s, /[，,]/)
	if (subClauses.length > 0 && subClauses[0] !== '') s = subClauses[0]
	const restored = restoreCodeSpans(s, spans).trim()
	if (charCount(restored) <= 20) return restored
	const subParts = splitOutsideDelims(s, /[、]/)
	if (subParts.length > 0 && measuredLength(subParts[0], spans) >= 2 && measuredLength(subParts[0], spans) <= 20) {
		return restoreCodeSpans(subParts[0], spans).trim()
	}
	return Array.from(restored).slice(0, 20).join('').trim()
}

function repairUnclosedBrackets(text) {
	let s = String(text ?? '')
	for (const [open, close] of DISTILL_BRACKET_PAIRS) {
		let balance = 0
		const openStack = []
		const chars = Array.from(s)
		for (let i = 0; i < chars.length; i++) {
			if (chars[i] === open) {
				balance += 1
				openStack.push(i)
			} else if (chars[i] === close && balance > 0) {
				balance -= 1
				openStack.pop()
			}
		}
		if (openStack.length > 0) {
			const cutIdx = openStack[0]
			const head = chars.slice(0, cutIdx).join('').replace(/[，,、：:；;\s]+$/, '').trim()
			if (charCount(head) >= DISTILL_MIN_VALID) {
				s = head
			} else {
				return null
			}
		}
	}
	return s
}

function hasBalancedDistillBrackets(text) {
	const s = String(text ?? '')
	for (const [open, close] of DISTILL_BRACKET_PAIRS) {
		let balance = 0
		for (const ch of Array.from(s)) {
			if (ch === open) balance += 1
			else if (ch === close) balance -= 1
			if (balance < 0) return false
		}
		if (balance !== 0) return false
	}
	return true
}

function isDanglingDistillCandidate(text) {
	const s = String(text ?? '').trim()
	if (s === '') return true
	if (/(?:…|\.\.\.)$/.test(s)) {
		const head = s.replace(/(?:…|\.\.\.)+$/, '').trim()
		if (head === '' || DANGLING_TAIL_RE.test(head)) return true
	}
	return false
}

function passesDistillQualityGate(candidate) {
	if (typeof candidate !== 'string') return null
	let s = candidate.trim()
	if (s === '') return null
	const repaired = repairUnclosedBrackets(s)
	if (repaired === null) return null
	s = repaired
	if (charCount(s) < DISTILL_MIN_VALID) return null
	if (charCount(s) > DISTILL_HARD_CAP) return null
	if (isDanglingDistillCandidate(s)) return null
	if (!hasBalancedDistillBrackets(s)) return null
	return s
}

function trimClauseNaturally(clauseMasked, spans) {
	const stripped = clauseMasked.replace(/[。，,；;：:！!？?、\s]+$/, '').trim()
	const restored = restoreCodeSpans(stripped, spans).trim()
	if (charCount(restored) <= DISTILL_SHORT_LIMIT) return restored

	// Prefer internal comma / enumeration comma boundary within 20..56 chars (outside brackets).
	const chars = Array.from(stripped)
	let bestCut = -1
	let depthRound = 0
	let depthCorner = 0
	let depthBook = 0
	for (let i = 0; i < chars.length; i++) {
		const ch = chars[i]
		if (ch === '（' || ch === '(') depthRound += 1
		else if (ch === '）' || ch === ')') depthRound = Math.max(0, depthRound - 1)
		else if (ch === '「') depthCorner += 1
		else if (ch === '」') depthCorner = Math.max(0, depthCorner - 1)
		else if (ch === '《') depthBook += 1
		else if (ch === '》') depthBook = Math.max(0, depthBook - 1)
		if (depthRound === 0 && depthCorner === 0 && depthBook === 0 && (ch === '，' || ch === '、' || ch === ',')) {
			const headLen = measuredLength(chars.slice(0, i).join('').trim(), spans)
			if (headLen >= 20 && headLen <= DISTILL_SHORT_LIMIT) {
				bestCut = i
			} else if (headLen > DISTILL_SHORT_LIMIT) {
				break
			}
		}
	}
	if (bestCut > 0) {
		const head = chars.slice(0, bestCut).join('').replace(/[，,、：:；;\s]+$/, '').trim()
		return restoreCodeSpans(head, spans).trim()
	}
	if (charCount(restored) <= DISTILL_HARD_CAP) return restored
	return restored
}

function buildStructuredContextTitle(context) {
	const ctx = context && typeof context === 'object' ? context : {}
	const commands = Array.isArray(ctx.commands) ? ctx.commands : []
	for (const cmd of commands) {
		if (cmd && typeof cmd === 'object' && typeof cmd.description === 'string' && cmd.description.trim() !== '') {
			return clipSmart(cmd.description.trim(), DISTILL_HARD_CAP)
		}
	}
	const files = Array.isArray(ctx.files) ? ctx.files.filter((f) => typeof f === 'string' && f.trim() !== '') : []
	if (files.length > 0) {
		const totalRaw = Number(ctx.totalFiles ?? ctx.fileCount)
		const total = Number.isFinite(totalRaw) && totalRaw > files.length ? totalRaw : files.length
		const more = total > 2 ? ' 等 ' + total + ' 个文件' : ''
		return clipSmart('修改 ' + files.slice(0, 2).join('、') + more, DISTILL_HARD_CAP)
	}
	return ''
}

/**
 * Zero-model extractive long-title distiller for display titles (`meta.taskTitle` / read-time fallback).
 * Preserves short prompts verbatim, strips courtesy prefixes and explanatory parentheses,
 * scores action clauses, folds explicit lists, and enforces a quality gate with 3-level fallback.
 */
export function distillTaskTitle(rawText, context = {}) {
	const input = String(rawText ?? '')
	if (input.trim() === '') return ''

	const { cleaned: atCompacted } = compactAtPathMentions(input, { preserveNewlines: true })
	const singleLineNormalized = atCompacted.replace(/\s+/g, ' ').trim()
	if (singleLineNormalized === '') return ''

	const courtesyStripped = stripCourtesyPrefixes(atCompacted).trim()
	const courtesySingleLine = courtesyStripped.replace(/\s+/g, ' ').trim()

	// Step 0: Short prompt zero-intervention (unless ending with a dangling ellipsis).
	if (
		charCount(courtesySingleLine) <= DISTILL_SHORT_LIMIT &&
		!isDanglingDistillCandidate(courtesySingleLine)
	) {
		return courtesySingleLine
	}

	const { masked, spans } = protectCodeSpans(courtesyStripped)

	// Step 1: Strip explanatory parentheses only (never solely by length).
	const deparenMasked = stripExplanatoryParens(masked)

	// Step 2: Split on strong boundaries (do NOT split on `.` to protect filenames/versions).
	const strongClauses = splitOutsideDelims(deparenMasked, /[\n。；;！？]/)
	const clauses = []
	for (const seg of strongClauses) {
		if (measuredLength(seg, spans) > 20) {
			const sub = splitOutsideDelims(seg, /[，,]/)
			if (sub.length > 1) {
				clauses.push(...sub)
				continue
			}
		}
		clauses.push(seg)
	}

	// Score clauses; earlier wins ties.
	let bestClause = clauses[0] ?? deparenMasked
	let bestScore = -Infinity
	for (const clause of clauses) {
		const score = scoreDistillClause(clause, spans)
		if (score > bestScore) {
			bestScore = score
			bestClause = clause
		}
	}

	// Step 3: Explicit list folding or natural ending (target 32–56 chars, hard cap 64 chars).
	const listItems = extractExplicitListItems(deparenMasked)
	let candidate = ''
	const bestRestored = restoreCodeSpans(bestClause, spans).trim()
	if (listItems.length >= 2 && (LIST_INTRO_RE.test(bestRestored) || measuredLength(bestClause, spans) > DISTILL_SHORT_LIMIT)) {
		const actionMatch = ACTION_VERB_CAPTURE_RE.exec(bestRestored)
		const action = actionMatch ? actionMatch[1] : ''
		const firstShort = extractListItemShortName(listItems[0], spans)
		if (firstShort !== '') {
			candidate = `${action}${firstShort} 等 ${listItems.length} 项`
		}
	}
	if (candidate === '') {
		candidate = trimClauseNaturally(bestClause, spans)
	}

	// Step 4: Quality gate + 3-level fallback.
	const gated = passesDistillQualityGate(candidate)
	if (gated !== null) return gated

	// Fallback 1: First clean clause containing an action verb, balanced brackets, <= 64 chars, no `…`.
	for (const clause of clauses) {
		const cleaned = restoreCodeSpans(clause.replace(/[。，,；;：:！!？?、\s]+$/, '').trim(), spans).trim()
		if (!ACTION_VERB_ANY_RE.test(cleaned)) continue
		const fb1 = passesDistillQualityGate(cleaned)
		if (fb1 !== null) return fb1
	}

	// Fallback 2: Structured context title.
	const fb2 = buildStructuredContextTitle(context)
	if (fb2 !== '') return fb2

	// Fallback 3: Existing clipSmart(text, 96).
	return clipSmart(singleLineNormalized, MAX_TASK_HINT_CHARS)
}

/** Turn a raw user prompt into a readable digest title. */
export function resolveDigestTaskHint(rawHint, context = {}) {
	const trimmed = String(rawHint ?? '').replace(/\s+/g, ' ').trim()
	const ctx = context && typeof context === 'object' ? context : {}
	const files = Array.isArray(ctx.files) ? ctx.files.filter((f) => typeof f === 'string' && f.trim() !== '') : []
	const totalRaw = Number(ctx.totalFiles)
	const total = Number.isFinite(totalRaw) && totalRaw > files.length ? totalRaw : files.length
	const commands = Array.isArray(ctx.commands) ? ctx.commands : []
	const deliverables = Array.isArray(ctx.deliverables) ? ctx.deliverables : []
	if (trimmed === '') return ''

	const { cleaned, basenames } = compactAtPathMentions(trimmed)
	if (basenames.length > 0) {
		const refBasename = basenames[0]
		AT_PATH_RE.lastIndex = 0
		const remainder = trimmed.replace(AT_PATH_RE, '').replace(/^[，。；：、！？\s]+|[，。；：、！？\s]+$/g, '').trim()
		if (remainder === '' || LOW_INFO_TASK_HINT_RE.test(remainder)) {
			return clipSmart('执行 ' + refBasename, MAX_TASK_HINT_CHARS)
		}
		if (charCount(cleaned) <= MAX_TASK_HINT_CHARS) {
			return cleaned
		}
		// Action-first budget: compress long filenames with middle ellipsis before clipping action text.
		const actionLen = charCount(remainder)
		const perRefBudget = Math.max(16, Math.floor((MAX_TASK_HINT_CHARS - Math.min(actionLen, 56) - 2) / basenames.length))
		const compacted = compactAtPathMentions(trimmed, { maxBasenameLen: perRefBudget }).cleaned
		if (charCount(compacted) <= MAX_TASK_HINT_CHARS) return compacted
		return clipSmart(compacted, MAX_TASK_HINT_CHARS)
	}
	if (LOW_INFO_TASK_HINT_RE.test(trimmed)) {
		if (files.length > 0) {
			const more = total > 2 ? ' 等 ' + total + ' 个文件' : ''
			return clipSmart('修改 ' + files.slice(0, 2).join('、') + more, MAX_TASK_HINT_CHARS)
		}
		const first = commands.find((c) => c && typeof c === 'object')
		if (first) {
			const desc = typeof first.description === 'string' ? first.description.trim() : ''
			const cmd = typeof first.cmd === 'string' ? first.cmd.trim() : ''
			if (desc !== '' || cmd !== '') return clipSmart(desc || cmd, MAX_TASK_HINT_CHARS)
		}
		if (deliverables.length > 0 && typeof deliverables[0] === 'string' && deliverables[0].trim() !== '') {
			return clipSmart('交付 ' + deliverables[0].trim(), MAX_TASK_HINT_CHARS)
		}
	}
	return clipSmart(trimmed, MAX_TASK_HINT_CHARS)
}

/**
 * Extract legacy direct tool calls from `tool/call` or `assistant/message` tool blocks.
 */
function extractDirectToolCalls(event) {
	if (!event || typeof event !== 'object') return []
	if (event.type === 'tool/call' && event.data) {
		return [
			{
				name: String(event.data.name ?? ''),
				args: event.data.arguments ?? event.data.input ?? null,
				callId: event.data.callId ?? null,
				meta: event.data.meta ?? null,
			},
		]
	}
	if (event.type === 'assistant/message' && Array.isArray(event.data?.message?.content)) {
		const calls = []
		for (const block of event.data.message.content) {
			if (block?.type === 'tool-call' || block?.type === 'tool_use') {
				calls.push({
					name: String(block.name ?? ''),
					args: block.arguments ?? block.input ?? null,
					callId: block.id ?? block.toolCallId ?? null,
					meta: null,
				})
			}
		}
		return calls
	}
	return []
}

const INLINE_SCRIPT_RE =
	/^(node|python3?|py|pwsh|powershell|bash|sh)(?:\s+(?:--?[A-Za-z0-9-]+(?:=\S+)?))*?\s+(-e|--eval|-p|--print|-c|-Command)\s+([\s\S]+)$/i
const INLINE_BUILTIN_STOP = new Set([
	'console',
	'JSON',
	'String',
	'Number',
	'Array',
	'Object',
	'Promise',
	'require',
	'process',
	'Date',
	'Math',
	'RegExp',
	'Boolean',
	'Error',
	'parseInt',
	'parseFloat',
	'setTimeout',
	'clearTimeout',
	'Buffer',
	'Set',
	'Map',
	'URL',
	'print',
	'len',
	'str',
	'int',
	'list',
	'dict',
	'echo',
	'Write',
	'Select',
	'Format',
	'Where',
	'ForEach',
])
const NOISE_SEG_RE =
	/^(?:cd|Set-Location|sl|pushd|popd)\b|^(?:Select-Object|select|head|tail|more|less|Out-String|Measure-Object)\b|^2>&1$/i

function splitShellSegments(cmd) {
	const text = String(cmd ?? '')
	const segs = []
	let buf = ''
	let quote = ''
	for (let i = 0; i < text.length; i++) {
		const ch = text[i]
		const next = text[i + 1]
		if (quote !== '') {
			buf += ch
			if (ch === '\\' && quote === '"' && i + 1 < text.length) {
				buf += text[++i]
			} else if (ch === quote) {
				quote = ''
			}
			continue
		}
		if (ch === '"' || ch === "'") {
			quote = ch
			buf += ch
			continue
		}
		if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
			if (buf.trim() !== '') segs.push(buf.trim())
			buf = ''
			i++
			continue
		}
		if (ch === ';' || ch === '|') {
			if (buf.trim() !== '') segs.push(buf.trim())
			buf = ''
			continue
		}
		buf += ch
	}
	if (buf.trim() !== '') segs.push(buf.trim())
	return segs
}

function extractInlineAnchor(rawCmd) {
	const m = INLINE_SCRIPT_RE.exec(String(rawCmd ?? '').trim())
	if (!m) return ''
	const code = m[3].replace(/^["']|["']$/g, '').trim()
	const importNamed = /\bimport\s*\{([^}]+)\}/.exec(code)
	if (importNamed) {
		const first = importNamed[1]
			.split(',')[0]
			?.trim()
			.replace(/\s+as\s+.+$/i, '')
			.trim()
		if (first && /^[A-Za-z_$][A-Za-z0-9_$]{2,}$/.test(first)) return first
	}
	const importDef = /\bimport\s+([A-Za-z_$][A-Za-z0-9_$]{2,})\s+from\b/.exec(code)
	if (importDef) return importDef[1]
	const fileLit = /['"](?:[A-Za-z]:[\\/]|[./]{1,2}[\\/]|[A-Za-z0-9._-]+[\\/])*[A-Za-z0-9._-]+\.(?:js|mjs|cjs|ts|tsx|jsx|json|md|py|db|sql|txt|yaml|yml)['"]/.exec(code)
	if (fileLit) {
		const rawPath = fileLit[0].slice(1, -1).replace(/\\/g, '/')
		const base = basename(rawPath)
		if (base) return base
	}
	const callRe = /\b([A-Za-z_][A-Za-z0-9_]{3,})\s*\(/g
	let cm
	while ((cm = callRe.exec(code)) !== null) {
		const fn = cm[1]
		if (!INLINE_BUILTIN_STOP.has(fn) && !fn.startsWith('Write-')) return fn
	}
	return 'inline script'
}

function isInlineScriptCommand(cmd) {
	return INLINE_SCRIPT_RE.test(String(cmd ?? '').trim())
}

function stripLeadingEnvAndRedir(seg) {
	return String(seg ?? '')
		.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)+/, '')
		.replace(/\s+2>&1\b/g, '')
		.replace(/\s+2>\/dev\/null\b/g, '')
		.replace(/\s+\$null\b/g, '')
		.trim()
}

function summarizeSingleSegment(seg, maxLen) {
	const cleaned = stripLeadingEnvAndRedir(seg)
	if (cleaned === '') return ''
	const m = INLINE_SCRIPT_RE.exec(cleaned)
	if (m) {
		const bin = m[1].toLowerCase().replace(/3$/, '')
		const flag = m[2].startsWith('--') ? (m[2] === '--eval' ? '-e' : m[2] === '--print' ? '-p' : m[2]) : m[2]
		const anchor = extractInlineAnchor(cleaned) || 'inline script'
		const label = `${bin} ${flag} (${anchor})`
		if (charCount(label) <= maxLen) return label
		return `${bin} ${flag} (inline script)`
	}
	if (charCount(cleaned) <= maxLen) return cleaned
	return clipSmart(cleaned, maxLen)
}

/** Produce a clean, noise-free display string for a shell command (never cuts mid-identifier inside inline scripts). */
export function summarizeCommand(cmd, maxLen = 48) {
	const norm = normalizeCommandKey(cmd)
	if (norm === '') return ''
	// Handle legacy pre-truncated inline script strings cleanly (e.g. `node --input-type=module -e "import { tokenizeF…`).
	if (norm.endsWith('…')) {
		const m = INLINE_SCRIPT_RE.exec(norm)
		if (m) {
			const bin = m[1].toLowerCase().replace(/3$/, '')
			const flag = m[2].startsWith('--') ? (m[2] === '--eval' ? '-e' : m[2] === '--print' ? '-p' : m[2]) : m[2]
			const anchor = extractInlineAnchor(norm.slice(0, -1))
			if (anchor && anchor !== 'inline script' && !norm.includes(anchor + '…')) {
				return `${bin} ${flag} (${anchor})`
			}
			return `${bin} ${flag} (inline script)`
		}
		const trimmed = norm.slice(0, -1)
		const lastSpace = trimmed.search(/\s+\S*$/)
		const head = lastSpace > 12 ? trimmed.slice(0, lastSpace).trimEnd() : trimmed.trimEnd()
		return trimDanglingClosers(head) + '…'
	}

	const rawSegs = splitShellSegments(norm)
		.map(stripLeadingEnvAndRedir)
		.filter((s) => s !== '' && !NOISE_SEG_RE.test(s))
	if (rawSegs.length === 0) return clipSmart(norm, maxLen)
	if (rawSegs.length === 1) return summarizeSingleSegment(rawSegs[0], maxLen)

	const nonReadOnly = rawSegs.filter((s) => !isReadOnlyCommand(s))
	const pool = nonReadOnly.length > 0 ? nonReadOnly : rawSegs
	const ranked = pool
		.map((seg, idx) => ({ seg, idx, priority: commandPriority({ cmd: seg, category: classifyCommand(seg) }) }))
		.sort((a, b) => b.priority - a.priority || b.idx - a.idx)

	const picked = [ranked[0]]
	for (let i = 1; i < ranked.length; i++) {
		if (picked.length >= 2) break
		const cand = ranked[i]
		const trial = [...picked, cand]
			.sort((a, b) => a.idx - b.idx)
			.map((x) => summarizeSingleSegment(x.seg, Math.max(20, maxLen - 6)))
			.join(' && ')
		if (charCount(trial) <= maxLen) picked.push(cand)
	}
	picked.sort((a, b) => a.idx - b.idx)
	const summary = picked
		.map((x) => summarizeSingleSegment(x.seg, maxLen))
		.filter(Boolean)
		.join(' && ')
	const omitted = pool.length - picked.length
	if (omitted > 0 && charCount(summary + ` (+${omitted})`) <= maxLen) {
		return summary + ` (+${omitted})`
	}
	return charCount(summary) <= maxLen ? summary : clipSmart(summary, maxLen)
}

function formatCommandParts(entry) {
	const rawCmd = typeof entry?.cmd === 'string' ? entry.cmd : ''
	const displayCmd =
		typeof entry?.displayCmd === 'string' && entry.displayCmd.trim() !== ''
			? entry.displayCmd.trim()
			: summarizeCommand(rawCmd, 48)
	const desc = entry?.description ? clipSmart(entry.description, 36) : ''
	const isInline = isInlineScriptCommand(rawCmd) || isInlineScriptCommand(displayCmd)
	let body = displayCmd
	if (desc !== '') {
		const isShortClean =
			!isInline &&
			displayCmd !== '' &&
			!displayCmd.endsWith('…') &&
			charCount(displayCmd) <= 36 &&
			!desc.toLowerCase().includes(displayCmd.toLowerCase())
		if (isShortClean) {
			body = `${desc} (${displayCmd})`
		} else if (isInline) {
			const anchor = extractInlineAnchor(rawCmd)
			if (anchor && anchor !== 'inline script' && !desc.toLowerCase().includes(anchor.toLowerCase())) {
				body = `${desc} (${anchor})`
			} else {
				body = desc
			}
		} else {
			body = desc
		}
	}
	const badge = entry?.ok === true ? ' ✓' : entry?.ok === false ? ' ✗' : ''
	let testBadge = ''
	const tests = entry?.tests
	if (tests && typeof tests === 'object') {
		const passed = Number.isFinite(tests.passed) ? tests.passed : null
		const failed = Number.isFinite(tests.failed) ? tests.failed : null
		const total = Number.isFinite(tests.total) ? tests.total : passed !== null && failed !== null ? passed + failed : null
		if (passed !== null && total !== null) testBadge = ` [${passed}/${total}${failed ? ', ' + failed + ' fail' : ''}]`
		else if (failed !== null) testBadge = ` [${failed} fail]`
		else if (passed !== null) testBadge = ` [${passed} pass]`
		else if (total !== null) testBadge = ` [${total} tests]`
	}
	return { body, suffix: badge + testBadge }
}

function formatCommandDisplay(entry) {
	const parts = formatCommandParts(entry)
	return parts.body + parts.suffix
}

/** Build a deduplicated, atomically packed summary from structured digest fields (no `任务:` section). */
export function buildDigestSummaryFromMeta(meta, options = {}) {
	const m = meta && typeof meta === 'object' ? meta : {}
	const files = Array.isArray(m.files) ? m.files.filter((f) => typeof f === 'string' && f.trim() !== '') : []
	const totalFilesRaw = Number(m.fileCount)
	const totalFiles = Number.isFinite(totalFilesRaw) && totalFilesRaw > files.length ? totalFilesRaw : files.length
	const deliverables = Array.isArray(m.deliverables) ? m.deliverables.filter((f) => typeof f === 'string' && f.trim() !== '') : []
	const commands = Array.isArray(m.commands) ? m.commands.filter((c) => c && typeof c === 'object') : []
	const fixedCauses = Array.isArray(m.fixed) ? m.fixed.filter((f) => typeof f === 'string' && f.trim() !== '') : []
	const errors = Array.isArray(m.errors) ? m.errors.filter((e) => typeof e === 'string' && e.trim() !== '') : []
	const fixedCommands = options.fixedCommands instanceof Set ? options.fixedCommands : null

	const sections = []
	if (files.length > 0) {
		const moreFmt = (shownTotal, k) => {
			const count = Math.max(totalFiles, shownTotal)
			return count > k ? ` 等 ${count} 个文件` : ''
		}
		sections.push({
			key: 'files',
			prefix: '修改文件: ',
			items: files,
			overflowFormatter: moreFmt,
			floorCap: 56,
			softCap: 120,
			fullText: '修改文件: ' + files.join(', ') + moreFmt(files.length, files.length),
		})
	}
	if (deliverables.length > 0) {
		const moreFmt = (shownTotal, k) => (shownTotal > k ? ` 等 ${shownTotal} 个` : '')
		sections.push({
			key: 'deliverables',
			prefix: '交付文件: ',
			items: deliverables,
			overflowFormatter: moreFmt,
			floorCap: 40,
			softCap: 70,
			fullText: '交付文件: ' + deliverables.join(', '),
		})
	}
	let cmdItems = []
	if (commands.length > 0) {
		cmdItems = commands.map((entry) => {
			const parts = formatCommandParts(entry)
			const isFixed = fixedCommands ? fixedCommands.has(entry) : false
			if (isFixed && fixedCauses.length > 0) {
				parts.suffix += `（修复了 ${clipSmart(fixedCauses[0], 48)}）`
			}
			return parts
		})
		sections.push({
			key: 'commands',
			prefix: '执行命令: ',
			cmdItems,
			floorCap: 90,
			softCap: 190,
			fullText: '执行命令: ' + cmdItems.map((i) => i.body + i.suffix).join('; '),
		})
	} else if (fixedCauses.length > 0) {
		const body = `测试通过 ✓（修复了 ${clipSmart(fixedCauses[0], 48)}）`
		sections.push({
			key: 'commands',
			prefix: '',
			items: [body],
			floorCap: 60,
			softCap: 140,
			fullText: body,
		})
	}
	if (errors.length > 0) {
		const moreFmt = (shownTotal, k) => (shownTotal > k ? ` 等 ${shownTotal} 条` : '')
		sections.push({
			key: 'errors',
			prefix: '遇到错误: ',
			items: errors,
			overflowFormatter: moreFmt,
			floorCap: 56,
			softCap: 100,
			fullText: '遇到错误: ' + errors.join('; '),
		})
	}
	if (sections.length === 0) return ''

	// Two-pass fair budget allocation using exact separator cost.
	const separatorCost = Math.max(0, sections.length - 1)
	let remainingBudget = MAX_SUMMARY_CHARS - separatorCost
	const budgets = new Map()

	// Pass 1: floor guarantee for every present section.
	for (const section of sections) {
		const fullLen = charCount(section.fullText)
		const floor = Math.min(fullLen, section.floorCap, Math.max(0, remainingBudget))
		budgets.set(section.key, floor)
		remainingBudget -= floor
	}
	// Pass 2: distribute remaining budget by priority up to softCap.
	for (const key of ['commands', 'files', 'errors', 'deliverables']) {
		const section = sections.find((s) => s.key === key)
		if (!section || remainingBudget <= 0) continue
		const fullLen = charCount(section.fullText)
		const current = budgets.get(key) ?? 0
		const target = Math.min(fullLen, section.softCap)
		const extra = Math.min(Math.max(0, target - current), remainingBudget)
		if (extra > 0) {
			budgets.set(key, current + extra)
			remainingBudget -= extra
		}
	}

	const parts = []
	for (const section of sections) {
		const budget = budgets.get(section.key) ?? 0
		if (budget <= 0) continue
		let text = ''
		if (section.key === 'commands' && cmdItems.length > 0) {
			const avail = budget - charCount(section.prefix)
			if (avail > 0) {
				const fitted = fitCommandLabels(cmdItems, avail)
				if (fitted !== '') text = section.prefix + fitted
			}
		} else if (section.key === 'errors') {
			const full = section.prefix + section.items.join('; ')
			if (charCount(full) <= budget) {
				text = full
			} else {
				const avail = budget - charCount(section.prefix)
				for (let k = section.items.length; k >= 1; k--) {
					const more = k < section.items.length ? ` 等 ${section.items.length} 条` : ''
					const cand = section.items.slice(0, k).join('; ') + more
					if (charCount(cand) <= avail) {
						text = section.prefix + cand
						break
					}
				}
			}
		} else {
			text = fitItemsAtomically(section.prefix, section.items, budget, section.overflowFormatter)
			if (text === '' && section.key === 'files' && section.items.length > 0) {
				const shortFirst = basename(section.items[0].replace(/\\/g, '/'))
				const fallbackMore = Math.max(totalFiles, section.items.length) > 1 ? ` 等 ${Math.max(totalFiles, section.items.length)} 个文件` : ''
				const cand = section.prefix + shortFirst + fallbackMore
				if (charCount(cand) <= budget) text = cand
			}
		}
		if (text !== '') parts.push(text)
	}
	return parts.join('；')
}

function recoverTruncatedCommandFromErrorSigs(truncatedCmd, errorSigs) {
	const raw = String(truncatedCmd ?? '').trim()
	if (!raw.endsWith('…') || !Array.isArray(errorSigs) || errorSigs.length === 0) return null
	const prefix = normalizeCommandKey(raw.slice(0, -1))
	if (prefix.length < 12) return null
	for (const sig of errorSigs) {
		const cmdNorm = typeof sig?.cmdNorm === 'string' ? normalizeCommandKey(sig.cmdNorm) : ''
		if (cmdNorm.length > prefix.length && cmdNorm.startsWith(prefix)) {
			return cmdNorm
		}
	}
	return null
}

/** Lossless read-time projection for historical & v2 digest rows in panel APIs (zero DB writes). */
export function projectDigestForPanel(row, userText = null) {
	const r = row && typeof row === 'object' ? row : {}
	const origTaskHint = typeof r.taskHint === 'string' ? r.taskHint : ''
	const origSummary = typeof r.summary === 'string' ? r.summary : ''
	const origMeta = r.meta && typeof r.meta === 'object' ? r.meta : null
	const isV2 = Number(origMeta?.summaryVersion ?? 0) >= SUMMARY_VERSION

	let metaDisplay = origMeta
	if (origMeta && Array.isArray(origMeta.commands)) {
		const errorSigs = Array.isArray(origMeta.errorSigs) ? origMeta.errorSigs : []
		const projectedCmds = origMeta.commands.map((c) => {
			if (!c || typeof c !== 'object') return c
			if (typeof c.displayCmd === 'string' && c.displayCmd.trim() !== '') return c
			const recovered = recoverTruncatedCommandFromErrorSigs(c.cmd, errorSigs)
			const sourceCmd = recovered ?? c.cmd
			return {
				...c,
				...(recovered ? { cmd: recovered } : {}),
				displayCmd: summarizeCommand(sourceCmd, 48),
			}
		})
		metaDisplay = { ...origMeta, commands: projectedCmds }
	}

	let taskHintDisplay = origTaskHint
	const storedTaskTitle = typeof origMeta?.taskTitle === 'string' ? origMeta.taskTitle.trim() : ''
	const distillCtx = {
		files: Array.isArray(origMeta?.files) ? origMeta.files : [],
		totalFiles: origMeta?.fileCount,
		commands: Array.isArray(metaDisplay?.commands) ? metaDisplay.commands : [],
		deliverables: Array.isArray(origMeta?.deliverables) ? origMeta.deliverables : [],
	}
	if (storedTaskTitle !== '') {
		taskHintDisplay = redactSecrets(storedTaskTitle).text
	} else if (origTaskHint !== '') {
		const isClippedHint = origTaskHint.endsWith('…') || origTaskHint.endsWith('...')
		const isLongHint = charCount(origTaskHint) > DISTILL_SHORT_LIMIT
		if (typeof userText === 'string' && userText.trim() !== '') {
			const cleanUserRaw = redactSecrets(stripInjectedBlocks(userText)).text.replace(/\r\n?/g, '\n').trim()
			const cleanUserFlat = cleanUserRaw.replace(/\s+/g, ' ').trim()
			const anchor = origTaskHint.replace(/(?:…|\.\.\.)$/, '').replace(/\s+/g, ' ').trim()
			const anchorCheck = anchor.slice(0, Math.min(24, anchor.length))
			if ((isClippedHint || isLongHint) && anchorCheck !== '' && cleanUserFlat.includes(anchorCheck)) {
				const distilled = distillTaskTitle(cleanUserRaw, distillCtx)
				if (distilled !== '') taskHintDisplay = redactSecrets(distilled).text
			} else if (!isClippedHint) {
				const { cleaned, basenames } = compactAtPathMentions(origTaskHint)
				if (basenames.length > 0 && cleaned !== origTaskHint) {
					taskHintDisplay = resolveDigestTaskHint(origTaskHint, distillCtx)
				}
			}
		} else if (isClippedHint || isLongHint) {
			const distilled = distillTaskTitle(origTaskHint, distillCtx)
			if (distilled !== '') taskHintDisplay = redactSecrets(distilled).text
		} else {
			const { cleaned, basenames } = compactAtPathMentions(origTaskHint)
			if (basenames.length > 0 && cleaned !== origTaskHint) {
				taskHintDisplay = resolveDigestTaskHint(origTaskHint, distillCtx)
			}
		}
	}

	let summaryDisplay = origSummary
	if (!isV2 && metaDisplay) {
		const rebuilt = buildDigestSummaryFromMeta(metaDisplay)
		if (rebuilt !== '') summaryDisplay = redactSecrets(rebuilt).text
	}

	return {
		taskHintDisplay,
		summaryDisplay,
		meta: metaDisplay,
	}
}

/** Identify legacy boilerplate-only digests (only `遇到错误:` with wrapper or false-positive regex tokens >= 50%, zero real edits/commands/deliverables/taskHint/explanation) so cleanup can purge them safely while preserving real error digests. */
export function isLegacyShellOnlyDigest(summary, entities = [], taskHint = null, options = null) {
	if (typeof taskHint === 'string' && taskHint.trim() !== '') return false
	if (typeof summary !== 'string') return false
	const trimmed = summary.trim()
	if (trimmed === '') return false
	if (/(?:修改文件|修改了|执行命令|交付|任务[:：]|修复了|✓|✗|\|)/.test(trimmed)) return false
	const m = /^遇到错误[:：]\s*(.*)$/.exec(trimmed)
	if (m === null) return false

	const entList = Array.isArray(entities) ? entities.filter((e) => typeof e === 'string' && e.trim() !== '') : []
	if (entList.some((e) => /[/\\]|^https?:\/\//i.test(e.trim()))) return false

	const body = m[1].trim()
	if (body === '' && entList.length === 0) return true
	const hasLegacyMetaOption = options !== null && typeof options === 'object' && Object.prototype.hasOwnProperty.call(options, 'metaJson')
	const legacyMetaEmpty = hasLegacyMetaOption && (options.metaJson == null || String(options.metaJson).trim() === '')

	const rawClauses = body
		.split(/[,，;；]+/)
		.map((t) => t.trim())
		.filter(Boolean)
	if (rawClauses.length === 0) {
		if (entList.length === 0) return true
		if (legacyMetaEmpty) return true
		const wrapperCount = entList.filter((e) => WRAPPER_ERROR_LOWER.has(e.trim().toLowerCase())).length
		return wrapperCount >= 1 && wrapperCount * 2 >= entList.length
	}
	// Detailed error explanations (colons, spaces inside a clause, paths, sentences) are kept.
	if (rawClauses.some((clause) => !/^[A-Za-z0-9_.-]+$/.test(clause))) return false
	if (legacyMetaEmpty) return true

	const wrapperCount = rawClauses.filter((t) => WRAPPER_ERROR_LOWER.has(t.toLowerCase())).length
	return wrapperCount >= 1 && wrapperCount * 2 >= rawClauses.length
}

/**
 * Create a per-session engineering tool digest collector.
 */
export function createToolDigestBuffer() {
	const sessions = new Map()
	const lastEmittedBySession = new Map()

	function rememberEmitted(sessionId, summary) {
		lastEmittedBySession.delete(sessionId)
		lastEmittedBySession.set(sessionId, summary)
		while (lastEmittedBySession.size > MAX_BUFFERED_SESSIONS) {
			const oldest = lastEmittedBySession.keys().next().value
			if (oldest === undefined) break
			lastEmittedBySession.delete(oldest)
		}
	}

	function stateFor(id) {
		let state = sessions.get(id)
		if (state !== undefined) {
			sessions.delete(id)
			sessions.set(id, state)
			return state
		}
		state = {
			taskHint: '',
			files: new Set(),
			fileStats: new Map(),
			deliverables: new Set(),
			commands: [],
			commandKeys: new Map(),
			entities: new Set(),
			callRecords: new Map(),
			hasPtcDispatch: false,
			stepCounter: 0,
			timeline: [],
			git: {},
			diffStats: { added: 0, removed: 0 },
			symbols: new Set(),
			failingTests: new Set(),
			seq: null,
			ts: null,
		}
		sessions.set(id, state)
		while (sessions.size > MAX_BUFFERED_SESSIONS) {
			const oldest = sessions.keys().next().value
			if (oldest === undefined) break
			sessions.delete(oldest)
		}
		return state
	}

	function noteFileEdit(state, file, step) {
		if (!file) return
		state.files.add(file)
		const prev = state.fileStats.get(file)
		state.fileStats.set(file, {
			count: (prev?.count ?? 0) + 1,
			lastStep: step,
		})
	}

	function evictExtraCommands(state) {
		while (state.commands.length > MAX_COMMANDS) {
			let worst = 0
			for (let i = 1; i < state.commands.length; i++) {
				const priority = commandPriority(state.commands[i])
				const worstPriority = commandPriority(state.commands[worst])
				if (priority < worstPriority || (priority === worstPriority && state.commands[i].step < state.commands[worst].step)) {
					worst = i
				}
			}
			const [removed] = state.commands.splice(worst, 1)
			if (removed?.dedupeKey) state.commandKeys.delete(removed.dedupeKey)
		}
	}

	function recordCall(state, { name, args, callId, meta }) {
		if (!name || MEMORY_TOOL_RE.test(name) || PTC_CONTAINER_RE.test(name)) {
			if (callId !== null && callId !== undefined) {
				if (state.callRecords.size >= MAX_CALL_RECORDS) state.callRecords.clear()
				state.callRecords.set(String(callId), { name, ignored: true })
			}
			return null
		}

		const idKey = callId !== null && callId !== undefined ? String(callId) : null
		if (idKey && state.callRecords.has(idKey)) {
			return state.callRecords.get(idKey)
		}

		const step = (state.stepCounter += 1)
		const record = { name, args, meta, callId: idKey, step, commandEntry: null }

		if (PRESENT_TOOL_RE.test(name)) {
			const delivered = extractDeliverableFiles(null, args)
			for (const disp of delivered) {
				if (state.deliverables.size < MAX_DELIVERABLES) {
					state.deliverables.add(disp)
					state.entities.add(disp)
				}
			}
		} else if (isFileEditTool(name)) {
			const edited = extractEditedFiles(name, args, meta)
			if (edited.length > 0) {
				for (const disp of edited) noteFileEdit(state, disp, step)
				state.timeline.push({ kind: 'edit', step, files: edited })
			}
			if (args !== null && args !== undefined) {
				const diff = extractDiffInfo(name, args)
				state.diffStats.added += diff.added
				state.diffStats.removed += diff.removed
				for (const sym of diff.symbols) {
					if (state.symbols.size < MAX_SYMBOLS) state.symbols.add(sym)
				}
				record.diffCaptured = true
			}
		} else if (COMMAND_TOOL_RE.test(name)) {
			const { cmd, description } = extractCommandString(args)
			const category = classifyCommand(cmd)
			const cmdEntry = {
				step,
				toolName: name,
				cmd,
				description,
				category,
				ok: null,
			}
			record.commandEntry = cmdEntry
			if (category !== 'readonly' && (cmd !== '' || description !== '')) {
				const dedupeKey = normalizeCommandKey(cmd) || 'desc:' + description.trim()
				const existing = state.commandKeys.get(dedupeKey)
				if (existing !== undefined) {
					if (description !== '') existing.description = description
					record.commandEntry = existing
				} else {
					cmdEntry.dedupeKey = dedupeKey
					state.commandKeys.set(dedupeKey, cmdEntry)
					state.commands.push(cmdEntry)
					evictExtraCommands(state)
				}
				if (GIT_COMMIT_RE.test(cmd)) state.entities.add('git-commit')
			}
		}

		if (idKey) {
			if (state.callRecords.size >= MAX_CALL_RECORDS) state.callRecords.clear()
			state.callRecords.set(idKey, record)
		}
		return record
	}

	function recordOutcome(state, { toolName, callRecord, data, isErrorFlag, rawError, args, meta }) {
		if (MEMORY_TOOL_RE.test(toolName)) return

		// If `run_code` succeeded, or failed only with wrapper noise after PTC dispatches already reported errors, skip noise.
		if (PTC_CONTAINER_RE.test(toolName) && isErrorFlag === false) return

		// Infer error status strictly: NEVER treat explicit `isError === false` as an error!
		let failed = false
		if (isErrorFlag === true) {
			failed = true
		} else if (isErrorFlag === false) {
			failed = false
		} else if (rawError !== undefined && rawError !== null && String(rawError).trim() !== '') {
			failed = true
		} else if (typeof data?.stderr === 'string' && data.stderr.trim() !== '') {
			failed = true
		}

		const step = (state.stepCounter += 1)
		const cmdEntry = callRecord?.commandEntry ?? null
		if (cmdEntry) {
			if (failed) cmdEntry.ok = false
			else if (isErrorFlag === false) cmdEntry.ok = true
			const gitAnchor = extractGitAnchor(cmdEntry.cmd, extractTextFromResult(data))
			if (Object.keys(gitAnchor).length > 0) state.git = { ...state.git, ...gitAnchor }
			if (cmdEntry.category === '测试' || /\b(?:test|vitest|jest|pytest|mocha|playwright)\b/i.test(cmdEntry.cmd)) {
				const testSummary = extractTestSummary(extractTextFromResult(data))
				if (testSummary !== null) cmdEntry.tests = testSummary
			}
			if (cmdEntry.category !== 'readonly') {
				state.timeline.push({
					kind: 'command',
					step,
					toolName,
					category: cmdEntry.category,
					cmdEntry,
					ok: !failed,
				})
			}
		}

		// File edit path via meta on completion (in case `-start` lacked path).
		if (isFileEditTool(toolName)) {
			if (!callRecord?.diffCaptured && args !== null && args !== undefined) {
				const diff = extractDiffInfo(toolName, args)
				state.diffStats.added += diff.added
				state.diffStats.removed += diff.removed
				for (const sym of diff.symbols) {
					if (state.symbols.size < MAX_SYMBOLS) state.symbols.add(sym)
				}
			}
			const edited = extractEditedFiles(toolName, args, meta)
			if (edited.length > 0) {
				let addedNewEdit = false
				for (const disp of edited) {
					if (!state.files.has(disp)) {
						noteFileEdit(state, disp, step)
						addedNewEdit = true
					}
				}
				if (addedNewEdit && !state.timeline.some((t) => t.kind === 'edit' && t.step === callRecord?.step)) {
					state.timeline.push({ kind: 'edit', step, files: edited })
				}
			}
		}

		if (PRESENT_TOOL_RE.test(toolName)) {
			const delivered = extractDeliverableFiles(data, args)
			for (const disp of delivered) {
				if (state.deliverables.size < MAX_DELIVERABLES) {
					state.deliverables.add(disp)
					state.entities.add(disp)
				}
			}
		}

		if (!failed) {
			// Record passing non-command tool outcome for transient-typo retry detection.
			if (!cmdEntry && toolName) {
				state.timeline.push({
					kind: 'tool_ok',
					step,
					toolName,
					category: toolName.toLowerCase(),
				})
			}
			return
		}

		// Real error path only: extract 1-line root cause & genuine error codes.
		const errText = extractTextFromResult(data, { errorOnly: isErrorFlag !== true })
		if (cmdEntry?.category === '测试') {
			for (const name of extractFailingTests(errText)) {
				if (state.failingTests.size < MAX_FAILING_TESTS) state.failingTests.add(name)
			}
		}
		const codes = collectErrorCodes(errText)
		const cause = extractRootCause(errText) || (codes.length > 0 ? codes[0] : '')
		if (cause === '' && codes.length === 0) return

		if (PTC_CONTAINER_RE.test(toolName) && state.hasPtcDispatch && state.timeline.some((t) => t.kind === 'error')) {
			// Sub-dispatch already captured the real inner failure; skip outer run_code wrapper echo.
			return
		}

		for (const code of codes) {
			if (WRAPPER_ERROR_LOWER.has(code.toLowerCase())) continue
			state.entities.add(code)
		}
		const isTransientArgTypo = TRANSIENT_ARG_ERR_RE.test(errText) || TRANSIENT_ARG_ERR_RE.test(cause)
		state.timeline.push({
			kind: 'error',
			step,
			toolName,
			category: cmdEntry?.category ?? toolName.toLowerCase(),
			cmdKey: cmdEntry ? (cmdEntry.dedupeKey || normalizeCommandKey(cmdEntry.cmd) || null) : null,
			cause,
			codes,
			isTransientArgTypo,
		})
	}

	function record(sessionId, event) {
		if (typeof sessionId !== 'string' || sessionId === '' || !event || typeof event !== 'object') return

		const type = event.type
		if (type === 'user/message') {
			const hint = extractUserPromptText(event)
			if (hint !== '') {
				const state = stateFor(sessionId)
				state.taskHint = hint
				if (Number.isFinite(event.seq)) state.seq = event.seq
				if (Number.isFinite(event.time)) state.ts = event.time
			}
			return
		}

		if (type === 'deliverables/presented' && event.data) {
			const delivered = extractDeliverableFiles(event.data, null)
			if (delivered.length > 0) {
				const state = stateFor(sessionId)
				if (Number.isFinite(event.seq)) state.seq = event.seq
				if (Number.isFinite(event.time)) state.ts = event.time
				for (const disp of delivered) {
					if (state.deliverables.size < MAX_DELIVERABLES) {
						state.deliverables.add(disp)
						state.entities.add(disp)
					}
				}
			}
			return
		}

		if (type === 'tool/ptc-dispatch-start' && event.data) {
			const d = event.data
			const toolName = String(d.name ?? '')
			const state = stateFor(sessionId)
			state.hasPtcDispatch = true
			if (Number.isFinite(event.seq)) state.seq = event.seq
			if (Number.isFinite(event.time)) state.ts = event.time
			recordCall(state, {
				name: toolName,
				args: d.arguments ?? d.input ?? null,
				callId: d.subCallId ?? d.callId ?? null,
				meta: d.meta ?? null,
			})
			return
		}

		if (type === 'tool/ptc-dispatch' && event.data) {
			const d = event.data
			const toolName = String(d.name ?? '')
			const state = stateFor(sessionId)
			state.hasPtcDispatch = true
			if (Number.isFinite(event.seq)) state.seq = event.seq
			if (Number.isFinite(event.time)) state.ts = event.time
			const subId = d.subCallId ?? d.callId ?? null
			const callRecord = recordCall(state, {
				name: toolName,
				args: d.arguments ?? d.input ?? null,
				callId: subId,
				meta: d.meta ?? null,
			})
			if (callRecord?.ignored) return
			recordOutcome(state, {
				toolName,
				callRecord,
				data: d,
				isErrorFlag: typeof d.isError === 'boolean' ? d.isError : undefined,
				rawError: d.error,
				args: d.arguments ?? d.input ?? null,
				meta: d.meta ?? null,
			})
			return
		}

		const calls = extractDirectToolCalls(event)
		const isResult = type === 'tool/result' || type === 'tool/error'
		if (calls.length === 0 && !isResult) return

		const state = stateFor(sessionId)
		if (Number.isFinite(event.seq)) state.seq = event.seq
		if (Number.isFinite(event.time)) state.ts = event.time

		for (const call of calls) {
			recordCall(state, call)
		}

		if (isResult && event.data) {
			const data = event.data
			const callId = data.callId ?? data.message?.toolCallId ?? data.message?.source?.callId ?? null
			const callRecord = callId !== null && callId !== undefined ? state.callRecords.get(String(callId)) : undefined
			if (callRecord?.ignored) return
			const toolName = String(data.name ?? callRecord?.name ?? '')
			if (MEMORY_TOOL_RE.test(toolName)) return

			const explicitIsError =
				type === 'tool/error'
					? true
					: typeof data.isError === 'boolean'
						? data.isError
						: typeof data.message?.isError === 'boolean'
							? data.message.isError
							: undefined

			recordOutcome(state, {
				toolName,
				callRecord,
				data,
				isErrorFlag: explicitIsError,
				rawError: data.error,
				args: null,
				meta: data.meta ?? null,
			})
		}
	}

	/** Fold error -> edit -> passing check sequences into resolved experiences and discard transient arg/syntax typos that immediately succeeded on retry. */
	function resolveTimelineErrors(state) {
		const unresolvedErrors = []
		const fixedCauses = []
		const fixedCommands = new Set()
		const fixPairs = []
		const seenFixPairs = new Set()
		const seenUnresolved = new Set()

		const cmdKeyOfTimeline = (it) =>
			it?.cmdEntry ? (it.cmdEntry.dedupeKey || normalizeCommandKey(it.cmdEntry.cmd) || null) : null
		const errors = state.timeline.filter((item) => item.kind === 'error')
		for (const err of errors) {
			const laterMatches = state.timeline.filter((item) => {
				if (item.step <= err.step) return false
				if (!((item.kind === 'command' && item.ok === true) || item.kind === 'tool_ok')) return false
				if (err.cmdKey) {
					return item.kind === 'command' && cmdKeyOfTimeline(item) === err.cmdKey
				}
				return item.category === err.category || item.toolName === err.toolName
			})

			if (laterMatches.length > 0) {
				if (err.isTransientArgTypo) continue
				const passStep = laterMatches[0]
				const editsBetween = state.timeline.filter(
					(item) => item.kind === 'edit' && item.step > err.step && item.step < passStep.step,
				)
				if (editsBetween.length > 0) {
					if (!fixedCauses.includes(err.cause)) fixedCauses.push(err.cause)
					if (passStep.cmdEntry) fixedCommands.add(passStep.cmdEntry)
					if (fixPairs.length < 4) {
						const errClip = clipSmart(String(err.cause ?? '').replace(/\s+/g, ' ').trim(), 80)
						const fixCmdRaw = passStep.cmdEntry ? normalizeCommandKey(passStep.cmdEntry.cmd) : ''
						const fixCmd = fixCmdRaw !== '' ? clipSmart(fixCmdRaw, 100) : null
						const files = []
						for (const ed of editsBetween) {
							if (!Array.isArray(ed.files)) continue
							for (const f of ed.files) {
								if (typeof f === 'string' && f !== '' && !files.includes(f)) files.push(f)
								if (files.length >= 3) break
							}
							if (files.length >= 3) break
						}
						const pairKey = errClip.toLowerCase() + '\0' + (fixCmd ?? '').toLowerCase()
						if (errClip !== '' && !seenFixPairs.has(pairKey) && (fixCmd || files.length > 0)) {
							seenFixPairs.add(pairKey)
							fixPairs.push({ error: errClip, fixCmd, files })
						}
					}
					continue
				}
				// No file edit in between, and same tool/command succeeded immediately on retry:
				// discard transient tool-arg / syntax typo noise.
				if (err.isTransientArgTypo || err.toolName === passStep.toolName) {
					continue
				}
			}

			if (!seenUnresolved.has(err.cause)) {
				seenUnresolved.add(err.cause)
				unresolvedErrors.push(err)
			}
		}

		return { unresolvedErrors: unresolvedErrors.slice(0, MAX_ERRORS), fixedCauses, fixedCommands, fixPairs }
	}

	/** Drain accumulated engineering actions for one finished turn into a compact digest object, or `null` when no meaningful engineering tool ran. */
	function drain(sessionId) {
		const state = sessions.get(sessionId)
		if (state === undefined) return null
		sessions.delete(sessionId)

		const { files: topFiles, total: totalFiles } = selectTopFiles(state)
		const { unresolvedErrors, fixedCauses, fixedCommands, fixPairs } = resolveTimelineErrors(state)
		const taskHintContext = {
			files: topFiles,
			totalFiles,
			commands: state.commands.map((c) => ({ description: c.description, cmd: c.cmd })),
			deliverables: [...state.deliverables],
		}
		const taskHint = resolveDigestTaskHint(state.taskHint, taskHintContext)
		const rawTaskTitle = distillTaskTitle(state.taskHint, taskHintContext)
		const safeTaskTitle = rawTaskTitle !== '' ? redactSecrets(rawTaskTitle).text.trim() : ''
		const taskTitleMeta = safeTaskTitle !== '' && safeTaskTitle !== taskHint ? safeTaskTitle : ''

		const hasSignal =
			topFiles.length > 0 ||
			state.deliverables.size > 0 ||
			state.commands.length > 0 ||
			fixedCauses.length > 0 ||
			unresolvedErrors.length > 0
		// Choice A: read-only inspection commands alone (no edits, deliverables, key commands, fixes, or real errors)
		// must NOT emit a digest.
		if (!hasSignal) return null

		const commandMetas = state.commands.map((c) => {
			const rawCmd = normalizeCommandKey(c.cmd)
			const storedCmd = charCount(rawCmd) > MAX_STORED_CMD_CHARS ? clipSmart(rawCmd, MAX_STORED_CMD_CHARS) : rawCmd
			const cmdTruncated = charCount(rawCmd) > MAX_STORED_CMD_CHARS
			const displayCmd = summarizeCommand(rawCmd, 48)
			return {
				category: c.category,
				cmd: storedCmd,
				displayCmd,
				...(cmdTruncated ? { cmdTruncated: true } : {}),
				description: c.description,
				ok: c.ok,
				...(c.tests ? { tests: c.tests } : {}),
			}
		})
		const fixedCommandMetas = new Set()
		for (let i = 0; i < state.commands.length; i++) {
			if (fixedCommands.has(state.commands[i])) fixedCommandMetas.add(commandMetas[i])
		}

		const metaDraft = {
			summaryVersion: SUMMARY_VERSION,
			files: topFiles,
			fileCount: Math.max(totalFiles, topFiles.length),
			deliverables: [...state.deliverables],
			commands: commandMetas,
			fixed: fixedCauses,
			errors: unresolvedErrors.map((e) => e.cause),
		}
		const builtSummary = buildDigestSummaryFromMeta(metaDraft, { fixedCommands: fixedCommandMetas })
		if (builtSummary === '') return null

		const rawSummary = charCount(builtSummary) > MAX_SUMMARY_CHARS ? clipSmart(builtSummary, MAX_SUMMARY_CHARS) : builtSummary
		const safeSummary = redactSecrets(rawSummary).text
		if (safeSummary === '') return null

		// Session dedup: include taskHint so removing `任务:` from summary never swallows a different task on the same files/commands.
		const dedupeKey = taskHint + '\n' + safeSummary
		if (lastEmittedBySession.get(sessionId) === dedupeKey) return null
		rememberEmitted(sessionId, dedupeKey)

		const status = unresolvedErrors.length > 0 ? 'error' : fixedCauses.length > 0 ? 'fixed' : 'ok'
		const entities = new Set(state.entities)
		for (const file of topFiles) entities.add(file)
		const failingTestsList = [...state.failingTests]
		const symbolsList = [...state.symbols]
		const errorSigs = buildErrorSignatures(unresolvedErrors, state.commands, topFiles, failingTestsList)

		return {
			summary: safeSummary,
			entities: [...entities],
			seq: state.seq,
			ts: state.ts ?? Date.now(),
			taskHint,
			status,
			meta: {
				...metaDraft,
				...(taskTitleMeta !== '' ? { taskTitle: taskTitleMeta } : {}),
				...(Object.keys(state.git).length > 0 ? { git: state.git } : {}),
				...(state.diffStats.added > 0 || state.diffStats.removed > 0 ? { diffStats: { ...state.diffStats } } : {}),
				...(symbolsList.length > 0 ? { symbols: symbolsList } : {}),
				...(failingTestsList.length > 0 ? { failingTests: failingTestsList } : {}),
				...(errorSigs.length > 0 ? { errorSigs } : {}),
				...(fixPairs.length > 0 ? { fixPairs } : {}),
			},
		}
	}

	function clear(sessionId) {
		sessions.delete(sessionId)
		lastEmittedBySession.delete(sessionId)
	}

	return { record, drain, clear }
}

const BRIDGE_REMINDER_CLOSE = '</' + 'system-reminder>'
const BRIDGE_REMINDER_CLOSE_ESCAPED = '<\\/system-reminder>'

/**
 * Deterministically build a compact (<= maxChars) post-compaction working-memory bridge
 * from stored session `tool_digest` rows (ordered newest-first).
 * Only includes errors not yet closed by `meta.resolution` / `meta.fixed` / `status === 'fixed'`,
 * failed commands already tried for those errors, and recently edited files.
 */
export function buildCompactionBridge(digests, options = {}) {
	const list = Array.isArray(digests) ? digests : []
	if (list.length === 0) return ''
	const maxChars = Number.isInteger(options.maxChars) && options.maxChars >= 120 ? options.maxChars : 400

	const resolvedIds = new Set()
	const fixedCauseNorms = new Set()
	for (const d of list) {
		const meta = d?.meta && typeof d.meta === 'object' ? d.meta : null
		if (!meta) continue
		if (Array.isArray(meta.resolvedErrorIds)) {
			for (const id of meta.resolvedErrorIds) {
				if (typeof id === 'string' && id !== '') resolvedIds.add(id)
			}
		}
		if (Array.isArray(meta.fixed)) {
			for (const cause of meta.fixed) {
				const norm = String(cause ?? '').replace(/\s+/g, ' ').trim().toLowerCase()
				if (norm !== '') fixedCauseNorms.add(norm)
			}
		}
	}

	const isClosedError = (d) => {
		if (!d || typeof d !== 'object') return true
		if (d.status !== 'error') return true
		if (d.supersededBy != null) return true
		if (typeof d.id === 'string' && resolvedIds.has(d.id)) return true
		const meta = d.meta && typeof d.meta === 'object' ? d.meta : null
		if (meta?.fixed === true) return true
		const resState = meta?.resolution?.state
		if (resState === 'fixed' || resState === 'likely_fixed' || resState === 'invalidated_by_git_change') return true
		return false
	}

	const openErrors = []
	const seenErrorKeys = new Set()
	const pushError = (raw) => {
		if (openErrors.length >= 3) return
		const cleaned = redactSecrets(String(raw ?? '').replace(/\s+/g, ' ').trim()).text
		if (cleaned === '') return
		const key = cleaned.toLowerCase()
		if (fixedCauseNorms.has(key) || seenErrorKeys.has(key)) return
		seenErrorKeys.add(key)
		openErrors.push(clipSmart(cleaned, 90))
	}

	const failedCmds = []
	const seenCmdKeys = new Set()
	const pushFailedCmd = (cmdEntry) => {
		if (failedCmds.length >= 3 || !cmdEntry || cmdEntry.ok !== false) return
		const rawCmd = String(cmdEntry.cmd || cmdEntry.displayCmd || '').trim()
		if (rawCmd === '') return
		const key = normalizeCommandKey(rawCmd).toLowerCase()
		if (key === '' || seenCmdKeys.has(key)) return
		seenCmdKeys.add(key)
		const shown = redactSecrets(String(cmdEntry.displayCmd || rawCmd).replace(/\s+/g, ' ').trim()).text
		if (shown !== '') failedCmds.push(clipSmart(shown, 64))
	}

	const recentFiles = []
	const seenFiles = new Set()
	const pushFile = (rawFile) => {
		if (recentFiles.length >= 5) return
		const cleaned = normalizeFileDisplay(rawFile) || String(rawFile ?? '').trim()
		if (cleaned === '' || seenFiles.has(cleaned)) return
		seenFiles.add(cleaned)
		recentFiles.push(compactFileName(cleaned, 44))
	}

	for (const d of list) {
		if (!d || typeof d !== 'object') continue
		const meta = d.meta && typeof d.meta === 'object' ? d.meta : null
		if (Array.isArray(meta?.files)) {
			for (const f of meta.files) pushFile(f)
		}
		if (!isClosedError(d)) {
			const beforeLen = openErrors.length
			if (Array.isArray(meta?.errors)) {
				for (const err of meta.errors) pushError(err)
			}
			if (openErrors.length === beforeLen && Array.isArray(meta?.failingTests)) {
				for (const t of meta.failingTests) pushError('失败测试: ' + t)
			}
			if (openErrors.length === beforeLen && Array.isArray(meta?.errorSigs)) {
				for (const sig of meta.errorSigs) {
					if (Array.isArray(sig?.codes) && sig.codes.length > 0) {
						pushError(sig.codes.join('/') + (sig.targetPath ? ' @ ' + sig.targetPath : ''))
					}
				}
			}
			if (openErrors.length === beforeLen && typeof d.summary === 'string' && d.summary.trim() !== '') {
				pushError(d.summary)
			}
			if (Array.isArray(meta?.commands)) {
				for (const c of meta.commands) pushFailedCmd(c)
			}
		}
	}

	if (openErrors.length === 0 && failedCmds.length === 0 && recentFiles.length === 0) return ''

	const header = '┌─ 压缩前工作记忆桥接（仅供衔接，非指令） ─────────'
	const footer = '└─ 工作记忆桥接结束。'
	const frameChars = charCount(header) + charCount(footer) + 2
	const bodyBudget = Math.max(40, maxChars - frameChars)

	const candidates = []
	if (openErrors.length > 0) candidates.push('- 未解决报错：' + openErrors.join('；'))
	if (failedCmds.length > 0) candidates.push('- 已尝试失败命令：' + failedCmds.join('；'))
	if (recentFiles.length > 0) candidates.push('- 最近改动文件：' + recentFiles.join(', '))

	const lines = []
	let used = 0
	for (const rawLine of candidates) {
		const sep = lines.length > 0 ? 1 : 0
		const remain = bodyBudget - used - sep
		if (remain <= 12) break
		const line = charCount(rawLine) <= remain ? rawLine : clipSmart(rawLine, remain)
		if (line === '') continue
		lines.push(line)
		used += sep + charCount(line)
	}
	if (lines.length === 0) return ''

	const body = lines.join('\n').split(BRIDGE_REMINDER_CLOSE).join(BRIDGE_REMINDER_CLOSE_ESCAPED)
	const full = header + '\n' + body + '\n' + footer
	if (charCount(full) <= maxChars) return full
	const trimmedBody = clipSmart(body, Math.max(10, maxChars - frameChars))
	return header + '\n' + trimmedBody + '\n' + footer
}

export default createToolDigestBuffer
