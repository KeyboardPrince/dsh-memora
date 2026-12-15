/**
 * Zero-LLM structured engineering fact extractor (`tool_digest`).
 *
 * Why this exists:
 * `ingest.js` deliberately omits raw tool-call JSON payloads from prose
 * fragments. Without a digest, a turn that edited 3 files, hit `SQLITE_BUSY`,
 * and passed `npm test` gets archived as just "已经修好了，测试通过" — losing
 * every concrete engineering anchor.
 *
 * This module observes tool calls & outcomes per turn with pure deterministic
 * rules (0 LLM calls, 0 token cost, < 0.2ms) and produces one compact,
 * secret-redacted summary + entity list per turn that actually performed
 * engineering actions (file edits, key commands, deliverables, resolved fixes,
 * or real errors).
 *
 * Supports BOTH real DeepSeek Harness PTC events (`tool/ptc-dispatch-start`,
 * `tool/ptc-dispatch`, `deliverables/presented`, `user/message`) AND direct
 * `tool/call` / `tool/result` / `tool/error` / `assistant/message` tool blocks.
 *
 * @module @local/dsh-mind/tool-digest
 */

import { basename } from 'node:path'

import { stripInjectedBlocks } from './echo.js'
import { redactSecrets } from './secrets.js'

const MAX_BUFFERED_SESSIONS = 256
const MAX_CALL_RECORDS = 256
const MAX_FILES = 6
const MAX_DELIVERABLES = 6
const MAX_COMMANDS = 4
const MAX_ERRORS = 4
const MAX_TASK_HINT_CHARS = 48
const MAX_SUMMARY_CHARS = 360

const FILE_EDIT_TOOL_RE = /^(?:edit|edit_file|write|write_file|apply_patch|create|patch|replace|delete|remove|rename|move|apply_diff|save)$/i
const FILE_EDIT_FALLBACK_RE = /(?:edit|write|create|patch|replace|apply_diff|apply_patch|save)/i
// `pwsh` is the Windows shell tool DSH actually registers (dsh-tool-pwsh); `bash` is the POSIX one.
const COMMAND_TOOL_RE = /(?:bash|pwsh|shell|exec|run_command|terminal|cmd|powershell|command)/i
const PRESENT_TOOL_RE = /^present$/i
const MEMORY_TOOL_RE = /^mind_/i
const PTC_CONTAINER_RE = /^run_code$/i

const WRAPPER_ERROR_NAMES = new Set([
	'CodeRunFailedError',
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

const WRAPPER_PREFIX_RE = /^(?:CodeRunFailedError|ToolCallError|NativeCommandError|JsonSchemaError|HarnessError|Error)\s*[:：]\s*/i

const ERROR_CODE_RE =
	/\b(?:SQLITE_[A-Z_]+|ERR_[A-Z0-9_]+|E(?:NOENT|ACCES|PERM|EXIST|CONNREFUSED|CONNRESET|TIMEDOUT|BUSY|AGAIN|PIPE|NOTDIR|ISDIR|NOSPC|ADDRINUSE)|HTTP\s+[45]\d\d|[A-Z][a-zA-Z]+Error)\b/g

const TRANSIENT_ARG_ERR_RE =
	/\b(?:JsonSchemaError|invalid_args|ParameterBinding|ParserError|MissingRequired|Unexpected token)\b|参数错误|语法错误|缺少必需参数/i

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
	const cleaned = rawPath.trim().replace(/^["']|["']$/g, '').replaceAll('\\', '/')
	if (cleaned === '' || cleaned.length > 260) return ''
	const parts = cleaned.split('/').filter(Boolean)
	if (parts.length >= 2) return parts.slice(-2).join('/')
	return basename(cleaned)
}

function clipStr(text, maxLen) {
	const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
	const chars = Array.from(flat)
	if (chars.length <= maxLen) return flat
	if (maxLen <= 1) return chars.slice(0, maxLen).join('')
	return chars.slice(0, maxLen - 1).join('') + '…'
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
		if (WRAPPER_ERROR_NAMES.has(line)) continue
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
		if (WRAPPER_ERROR_NAMES.has(code)) continue
		if (!codes.includes(code)) codes.push(code)
		if (codes.length >= MAX_ERRORS) break
	}
	return codes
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
	return clipStr(safe, MAX_TASK_HINT_CHARS)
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
	return label + badge
}

/**
 * Identify legacy boilerplate-only digests (only `遇到错误:` with wrapper or
 * false-positive regex tokens >= 50%, zero real edits/commands/deliverables/taskHint/explanation)
 * so cleanup can purge them safely while preserving real error digests.
 *
 * @param summary - digest summary string.
 * @param entities - optional entity array.
 * @param taskHint - optional taskHint string.
 * @param options - optional `{ metaJson }`; when explicitly empty, legacy pre-meta
 *   shell-only error summaries (pure identifier lists) are still purged.
 * @returns true when the digest is purely legacy wrapper/false-positive noise.
 */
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
			deliverables: new Set(),
			commands: [],
			entities: new Set(),
			callRecords: new Map(),
			hasPtcDispatch: false,
			stepCounter: 0,
			timeline: [],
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
				for (const disp of edited) {
					if (state.files.size < MAX_FILES) {
						state.files.add(disp)
						state.entities.add(disp)
					}
				}
				state.timeline.push({ kind: 'edit', step, files: edited })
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
				if (state.commands.length < MAX_COMMANDS) {
					state.commands.push(cmdEntry)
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
			const edited = extractEditedFiles(toolName, args, meta)
			if (edited.length > 0) {
				let addedNewEdit = false
				for (const disp of edited) {
					if (!state.files.has(disp) && state.files.size < MAX_FILES) {
						state.files.add(disp)
						state.entities.add(disp)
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
		const codes = collectErrorCodes(errText)
		const cause = extractRootCause(errText) || (codes.length > 0 ? codes[0] : '')
		if (cause === '' && codes.length === 0) return

		if (PTC_CONTAINER_RE.test(toolName) && state.hasPtcDispatch && state.timeline.some((t) => t.kind === 'error')) {
			// Sub-dispatch already captured the real inner failure; skip outer run_code wrapper echo.
			return
		}

		for (const code of codes) state.entities.add(code)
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

	/**
	 * Fold error -> edit -> passing check sequences into resolved experiences and
	 * discard transient arg/syntax typos that immediately succeeded on retry.
	 */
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

	/**
	 * Drain accumulated engineering actions for one finished turn into a compact
	 * digest object, or `null` when no meaningful engineering tool ran.
	 */
	function drain(sessionId) {
		const state = sessions.get(sessionId)
		if (state === undefined) return null
		sessions.delete(sessionId)

		const { unresolvedErrors, fixedCauses, fixedCommands } = resolveTimelineErrors(state)

		const parts = []
		if (state.files.size > 0) parts.push('修改文件: ' + [...state.files].join(', '))
		if (state.deliverables.size > 0) parts.push('交付文件: ' + [...state.deliverables].join(', '))
		if (state.commands.length > 0) {
			const cmdLabels = state.commands.map((entry) => {
				let label = formatCommandDisplay(entry)
				if (fixedCommands.has(entry) && fixedCauses.length > 0) {
					label += `（修复了 ${clipStr(fixedCauses[0], 48)}）`
				}
				return label
			})
			parts.push('执行命令: ' + cmdLabels.join('; '))
		} else if (fixedCauses.length > 0) {
			parts.push(`测试通过 ✓（修复了 ${clipStr(fixedCauses[0], 48)}）`)
		}
		if (unresolvedErrors.length > 0) {
			parts.push('遇到错误: ' + unresolvedErrors.map((e) => e.cause).join('; '))
		}

		// Choice A: read-only inspection commands alone (no edits, deliverables, key commands, fixes, or real errors)
		// must NOT emit a digest.
		if (parts.length === 0) return null

		if (state.taskHint) {
			parts.push('任务: ' + state.taskHint)
		}

		const rawSummary = clipStr(parts.join('；'), MAX_SUMMARY_CHARS)
		const safeSummary = redactSecrets(rawSummary).text
		if (safeSummary === '') return null

		// Session dedup: skip consecutive identical digests in the same session.
		if (lastEmittedBySession.get(sessionId) === safeSummary) return null
		rememberEmitted(sessionId, safeSummary)

		const status = unresolvedErrors.length > 0 ? 'error' : fixedCauses.length > 0 ? 'fixed' : 'ok'

		return {
			summary: safeSummary,
			entities: [...state.entities],
			seq: state.seq,
			ts: state.ts ?? Date.now(),
			taskHint: state.taskHint || '',
			status,
			meta: {
				files: [...state.files],
				deliverables: [...state.deliverables],
				commands: state.commands.map((c) => ({
					category: c.category,
					cmd: clipStr(c.cmd, 64),
					description: c.description,
					ok: c.ok,
				})),
				fixed: fixedCauses,
				errors: unresolvedErrors.map((e) => e.cause),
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
