/** Zero-LLM structured engineering fact extractor (`tool_digest`). */

import { execFileSync } from 'node:child_process'
import { statSync } from 'node:fs'
import { basename, join } from 'node:path'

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
const MAX_TASK_HINT_CHARS = 48
const MAX_SUMMARY_CHARS = 360
const MAX_DISPLAY_PATH_CHARS = 80
const MAX_DISPLAY_PATH_SEGMENTS = 4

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

function clipSectionText(prefix, body, budget) {
	const full = prefix + body
	if (charCount(full) <= budget) return full
	const avail = budget - charCount(prefix)
	if (avail <= 0) return ''
	const clipped = clipStr(body, avail)
	return clipped === '' ? '' : prefix + clipped
}

function fitCommandLabels(labels, maxChars) {
	const full = labels.join('; ')
	if (charCount(full) <= maxChars) return full
	let avail = maxChars
	const kept = []
	for (let i = labels.length - 1; i >= 0; i--) {
		const label = labels[i]
		const need = charCount(label) + (kept.length > 0 ? 2 : 0)
		if (need <= avail) {
			kept.unshift(label)
			avail -= need
		} else if (kept.length === 0 && avail > 0) {
			const clipped = clipStr(label, avail)
			if (clipped !== '') kept.unshift(clipped)
			avail = 0
			break
		}
	}
	return kept.join('; ')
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

const GIT_OID_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i

/** Batch-compute working-tree Git blob OIDs for repo-relative paths in ONE git call. */
export function captureGitFileBlobs(repoRoot, relPaths, options = {}) {
	if (typeof repoRoot !== 'string' || repoRoot.trim() === '' || !Array.isArray(relPaths) || relPaths.length === 0) {
		return {}
	}
	const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 150
	const maxFileBytes = Number.isFinite(options.maxFileBytes) && options.maxFileBytes > 0 ? options.maxFileBytes : 2 * 1024 * 1024
	const maxFiles = Number.isFinite(options.maxFiles) && options.maxFiles > 0 ? options.maxFiles : 12

	const validRelPaths = []
	const seen = new Set()
	for (const raw of relPaths) {
		if (validRelPaths.length >= maxFiles) break
		if (typeof raw !== 'string') continue
		const norm = raw.trim().replaceAll('\\', '/').replace(/^\.\//, '')
		if (norm === '' || norm.startsWith('/') || norm.includes('..') || seen.has(norm)) continue
		seen.add(norm)
		try {
			const st = statSync(join(repoRoot, norm))
			if (st.isFile() && st.size <= maxFileBytes) validRelPaths.push(norm)
		} catch {
			// Skip missing/unreadable files so a deleted file does not abort the batch.
		}
	}
	if (validRelPaths.length === 0) return {}

	try {
		const safeDir = repoRoot.replaceAll('\\', '/')
		execFileSync('git', ['-c', `safe.directory=${safeDir}`, 'rev-parse', '--is-inside-work-tree'], {
			cwd: repoRoot,
			encoding: 'utf8',
			timeout: timeoutMs,
			stdio: ['ignore', 'pipe', 'ignore'],
		})
		const out = execFileSync('git', ['-c', `safe.directory=${safeDir}`, 'hash-object', '--', ...validRelPaths], {
			cwd: repoRoot,
			encoding: 'utf8',
			timeout: timeoutMs,
			stdio: ['ignore', 'pipe', 'ignore'],
		})
		const lines = out
			.split(/\r?\n/)
			.map((l) => l.trim())
			.filter(Boolean)
		if (lines.length !== validRelPaths.length) return {}
		const result = {}
		for (let i = 0; i < validRelPaths.length; i += 1) {
			if (!GIT_OID_RE.test(lines[i])) return {}
			result[validRelPaths[i]] = lines[i]
		}
		return result
	} catch {
		return {}
	}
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

function extractUserPromptText(event) {
	if (event?.type !== 'user/message') return ''
	const msg = event.data
	if (!msg || msg.source?.kind !== 'user') return ''
	const out = []
	if (typeof msg.content === 'string') pushText(out, msg.content)
	else pushContentBlocks(out, msg.content)
	if (typeof msg.text === 'string') pushText(out, msg.text)
	const stripped = stripInjectedBlocks(out.join(' '))
	const safe = redactSecrets(stripped).text
	// Keep enough raw text for drain-time title resolution (e.g. a long @path mention);
	// the final title is clipped to MAX_TASK_HINT_CHARS by resolveDigestTaskHint.
	return clipStr(safe, 240)
}

const LOW_INFO_TASK_HINT_RE = /^(?:继续|好|好的|行|可以|嗯|执行|执行吧|开始|开始吧|动手|动手吧|按计划执行|照做|做吧|改吧|修吧|ok|okay|yes|go|continue|proceed|do it|run it|apply)[!！。.~～\s]*$/i
const AT_PATH_RE = /@(?:"([^"]+)"|'([^']+)'|([A-Za-z]:[\\/][^\s]+|\/[^\s]+))/g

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

	let refBasename = ''
	const cleaned = trimmed.replace(AT_PATH_RE, (_whole, dq, sq, bare) => {
		const p = dq || sq || bare || ''
		const normalized = String(p).replace(/\\/g, '/')
		const base = basename(normalized)
		if (refBasename === '' && base !== '') refBasename = base
		return base
	})
	if (refBasename !== '') {
		const remainder = trimmed.replace(AT_PATH_RE, '').trim()
		if (remainder === '' || LOW_INFO_TASK_HINT_RE.test(remainder)) return clipStr('执行 ' + refBasename, MAX_TASK_HINT_CHARS)
		return clipStr(cleaned.trim(), MAX_TASK_HINT_CHARS)
	}
	if (LOW_INFO_TASK_HINT_RE.test(trimmed)) {
		if (files.length > 0) {
			const more = total > 2 ? ' 等 ' + total + ' 个文件' : ''
			return clipStr('修改 ' + files.slice(0, 2).join('、') + more, MAX_TASK_HINT_CHARS)
		}
		const first = commands.find((c) => c && typeof c === 'object')
		if (first) {
			const desc = typeof first.description === 'string' ? first.description.trim() : ''
			const cmd = typeof first.cmd === 'string' ? first.cmd.trim() : ''
			if (desc !== '' || cmd !== '') return clipStr(desc || cmd, MAX_TASK_HINT_CHARS)
		}
		if (deliverables.length > 0 && typeof deliverables[0] === 'string' && deliverables[0].trim() !== '') {
			return clipStr('交付 ' + deliverables[0].trim(), MAX_TASK_HINT_CHARS)
		}
	}
	return clipStr(trimmed, MAX_TASK_HINT_CHARS)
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

function formatCommandDisplay(entry) {
	const shortCmd = clipStr(entry.cmd, 48)
	const desc = entry.description ? clipStr(entry.description, 36) : ''
	let label = shortCmd
	if (desc !== '') {
		if (shortCmd !== '' && !desc.toLowerCase().includes(shortCmd.toLowerCase())) {
			label = `${desc} (${shortCmd})`
		} else {
			label = desc
		}
	}
	const badge = entry.ok === true ? ' ✓' : entry.ok === false ? ' ✗' : ''
	let testBadge = ''
	const tests = entry.tests
	if (tests && typeof tests === 'object') {
		const passed = Number.isFinite(tests.passed) ? tests.passed : null
		const failed = Number.isFinite(tests.failed) ? tests.failed : null
		const total = Number.isFinite(tests.total) ? tests.total : passed !== null && failed !== null ? passed + failed : null
		if (passed !== null && total !== null) testBadge = ` [${passed}/${total}${failed ? ', ' + failed + ' fail' : ''}]`
		else if (failed !== null) testBadge = ` [${failed} fail]`
		else if (passed !== null) testBadge = ` [${passed} pass]`
		else if (total !== null) testBadge = ` [${total} tests]`
	}
	return label + badge + testBadge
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
		const seenUnresolved = new Set()

		const errors = state.timeline.filter((item) => item.kind === 'error')
		for (const err of errors) {
			const laterMatches = state.timeline.filter(
				(item) =>
					item.step > err.step &&
					((item.kind === 'command' && item.ok === true) || item.kind === 'tool_ok') &&
					(item.category === err.category || item.toolName === err.toolName),
			)

			if (laterMatches.length > 0) {
				if (err.isTransientArgTypo) continue
				const passStep = laterMatches[0]
				const editedInBetween = state.timeline.some(
					(item) => item.kind === 'edit' && item.step > err.step && item.step < passStep.step,
				)
				if (editedInBetween) {
					if (!fixedCauses.includes(err.cause)) fixedCauses.push(err.cause)
					if (passStep.cmdEntry) fixedCommands.add(passStep.cmdEntry)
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

		return { unresolvedErrors: unresolvedErrors.slice(0, MAX_ERRORS), fixedCauses, fixedCommands }
	}

	/** Drain accumulated engineering actions for one finished turn into a compact digest object, or `null` when no meaningful engineering tool ran. */
	function drain(sessionId) {
		const state = sessions.get(sessionId)
		if (state === undefined) return null
		sessions.delete(sessionId)

		const { files: topFiles, total: totalFiles } = selectTopFiles(state)
		const { unresolvedErrors, fixedCauses, fixedCommands } = resolveTimelineErrors(state)
		const taskHint = resolveDigestTaskHint(state.taskHint, {
			files: topFiles,
			totalFiles,
			commands: state.commands.map((c) => ({ description: c.description, cmd: c.cmd })),
			deliverables: [...state.deliverables],
		})

		const sections = []
		if (topFiles.length > 0) {
			const more = totalFiles > MAX_FILES ? ` 等 ${totalFiles} 个文件` : ''
			sections.push({ key: 'files', prefix: '修改文件: ', body: topFiles.join(', ') + more, softCap: 130 })
		}
		if (state.deliverables.size > 0) {
			sections.push({ key: 'deliverables', prefix: '交付文件: ', body: [...state.deliverables].join(', '), softCap: 80 })
		}
		let cmdLabels = []
		if (state.commands.length > 0) {
			cmdLabels = state.commands.map((entry) => {
				let label = formatCommandDisplay(entry)
				if (fixedCommands.has(entry) && fixedCauses.length > 0) {
					label += `（修复了 ${clipStr(fixedCauses[0], 48)}）`
				}
				return label
			})
			sections.push({ key: 'commands', prefix: '执行命令: ', body: cmdLabels.join('; '), softCap: 240 })
		} else if (fixedCauses.length > 0) {
			sections.push({ key: 'commands', prefix: '', body: `测试通过 ✓（修复了 ${clipStr(fixedCauses[0], 48)}）`, softCap: 240 })
		}
		if (unresolvedErrors.length > 0) {
			sections.push({ key: 'errors', prefix: '遇到错误: ', body: unresolvedErrors.map((e) => e.cause).join('; '), softCap: 100 })
		}
		// Choice A: read-only inspection commands alone (no edits, deliverables, key commands, fixes, or real errors)
		// must NOT emit a digest.
		if (sections.length === 0) return null
		if (taskHint) {
			sections.push({ key: 'task', prefix: '任务: ', body: taskHint, softCap: 56 })
		}

		// Reserve each section's share before joining so a long file list cannot starve commands.
		const separatorCost = Math.max(0, sections.length - 1)
		let remainingBudget = MAX_SUMMARY_CHARS - separatorCost
		const budgets = new Map()
		for (const key of ['commands', 'files', 'errors', 'task', 'deliverables']) {
			const section = sections.find((candidate) => candidate.key === key)
			if (section === undefined) continue
			if (remainingBudget <= 0) {
				budgets.set(key, 0)
				continue
			}
			const fullLen = charCount(section.prefix + section.body)
			const budget = Math.min(fullLen, section.softCap, remainingBudget)
			budgets.set(key, budget)
			remainingBudget -= budget
		}
		const parts = []
		for (const section of sections) {
			const budget = budgets.get(section.key) ?? 0
			if (budget <= 0) continue
			let text = ''
			if (section.key === 'commands' && state.commands.length > 0) {
				const avail = budget - charCount(section.prefix)
				if (avail > 0) {
					const fitted = fitCommandLabels(cmdLabels, avail)
					if (fitted !== '') text = section.prefix + fitted
				}
			} else {
				text = clipSectionText(section.prefix, section.body, budget)
			}
			if (text !== '') parts.push(text)
		}
		if (parts.length === 0) return null

		const rawSummary = clipStr(parts.join('；'), MAX_SUMMARY_CHARS)
		const safeSummary = redactSecrets(rawSummary).text
		if (safeSummary === '') return null

		// Session dedup: skip consecutive identical digests in the same session.
		if (lastEmittedBySession.get(sessionId) === safeSummary) return null
		rememberEmitted(sessionId, safeSummary)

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
				files: topFiles,
				fileCount: Math.max(totalFiles, topFiles.length),
				deliverables: [...state.deliverables],
				commands: state.commands.map((c) => ({
					category: c.category,
					cmd: clipStr(c.cmd, 64),
					description: c.description,
					ok: c.ok,
					...(c.tests ? { tests: c.tests } : {}),
				})),
				fixed: fixedCauses,
				errors: unresolvedErrors.map((e) => e.cause),
				...(Object.keys(state.git).length > 0 ? { git: state.git } : {}),
				...(state.diffStats.added > 0 || state.diffStats.removed > 0 ? { diffStats: { ...state.diffStats } } : {}),
				...(symbolsList.length > 0 ? { symbols: symbolsList } : {}),
				...(failingTestsList.length > 0 ? { failingTests: failingTestsList } : {}),
				...(errorSigs.length > 0 ? { errorSigs } : {}),
			},
		}
	}

	function clear(sessionId) {
		sessions.delete(sessionId)
		lastEmittedBySession.delete(sessionId)
	}

	return { record, drain, clear }
}

export default createToolDigestBuffer
