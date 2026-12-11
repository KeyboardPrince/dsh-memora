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
 * engineering actions (file edits, shell commands, errors, git operations).
 *
 * @module @local/dsh-mind/tool-digest
 */

import { basename } from 'node:path'

import { redactSecrets } from './secrets.js'

const MAX_BUFFERED_SESSIONS = 256
const MAX_CALL_NAMES = 256
const MAX_FILES = 6
const MAX_COMMANDS = 3
const MAX_ERRORS = 4
const MAX_SUMMARY_CHARS = 280

const FILE_EDIT_TOOL_RE = /(?:edit|write|create|patch|replace|delete|remove|rename|move|apply_diff|save)/i
// `pwsh` is the Windows shell tool DSH actually registers (dsh-tool-pwsh); `bash` is the POSIX one.
const COMMAND_TOOL_RE = /(?:bash|pwsh|shell|exec|run_command|terminal|cmd|powershell|command)/i
const MEMORY_TOOL_RE = /^mind_/i

const ERROR_CODE_RE = /\b(?:SQLITE_[A-Z_]+|E[A-Z]{3,12}|ERR_[A-Z0-9_]+|HTTP\s+[45]\d\d|[A-Z][a-zA-Z]+Error)\b/g
const GIT_COMMIT_RE = /\b(?:git\s+commit|\[[a-zA-Z0-9/_-]+\s+[0-9a-f]{7,12}\])\b/i
const PATH_KEYS = ['path', 'Path', 'file', 'filePath', 'file_path', 'TargetFile', 'target', 'dest']
const CMD_KEYS = ['command', 'CommandLine', 'cmd', 'script']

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
	const cleaned = rawPath.trim().replaceAll('\\', '/')
	if (cleaned === '' || cleaned.length > 260) return ''
	const parts = cleaned.split('/').filter(Boolean)
	if (parts.length >= 2) return parts.slice(-2).join('/')
	return basename(cleaned)
}

function clipStr(text, maxLen) {
	const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
	const chars = Array.from(flat)
	return chars.length > maxLen ? chars.slice(0, maxLen).join('') + '…' : flat
}

function pushText(out, value) {
	if (typeof value === 'string' && value.trim() !== '') out.push(value)
}

function pushContentBlocks(out, blocks) {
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

function extractTextFromResult(data) {
	if (typeof data === 'string') return data
	if (!data || typeof data !== 'object') return ''
	const out = []
	for (const f of [data.error, data.stderr, data.output, data.text, data.message]) pushText(out, f)
	pushContentBlocks(out, data.content)
	// DSH appends tool/result as { turn, step, message: { content: [...], isError } }:
	// the result blocks live under `data.message.content`, not `data.content`.
	const message = data.message
	if (message && typeof message === 'object') {
		pushContentBlocks(out, message.content)
		pushText(out, message.text)
	}
	// `error` may be an object (`result.error.info`) rather than a string.
	if (data.error && typeof data.error === 'object') pushText(out, objectToText(data.error))
	return out.join('\n').slice(0, 2000)
}

/**
 * Extract tool calls from one session event (`tool/call` or `assistant/message` tool blocks).
 */
function extractToolCalls(event) {
	if (!event || typeof event !== 'object') return []
	if (event.type === 'tool/call' && event.data) {
		return [{ name: String(event.data.name ?? ''), args: event.data.arguments ?? event.data.input ?? null, callId: event.data.callId ?? null }]
	}
	if (event.type === 'assistant/message' && Array.isArray(event.data?.message?.content)) {
		const calls = []
		for (const block of event.data.message.content) {
			if (block?.type === 'tool-call' || block?.type === 'tool_use') {
				calls.push({ name: String(block.name ?? ''), args: block.arguments ?? block.input ?? null, callId: block.id ?? block.toolCallId ?? null })
			}
		}
		return calls
	}
	return []
}

/**
 * Create a per-session engineering tool digest collector.
 */
export function createToolDigestBuffer() {
	const sessions = new Map()

	function stateFor(id) {
		let state = sessions.get(id)
		if (state !== undefined) {
			sessions.delete(id)
			sessions.set(id, state)
			return state
		}
		state = { files: new Set(), commands: [], errors: new Set(), entities: new Set(), callNames: new Map(), seq: null, ts: null }
		sessions.set(id, state)
		while (sessions.size > MAX_BUFFERED_SESSIONS) {
			const oldest = sessions.keys().next().value
			if (oldest === undefined) break
			sessions.delete(oldest)
		}
		return state
	}

	function record(sessionId, event) {
		if (typeof sessionId !== 'string' || sessionId === '' || !event) return
		const calls = extractToolCalls(event)
		const isResult = event.type === 'tool/result' || event.type === 'tool/error'
		if (calls.length === 0 && !isResult) return

		const state = stateFor(sessionId)
		if (Number.isFinite(event.seq)) state.seq = event.seq
		if (Number.isFinite(event.time)) state.ts = event.time

		for (const call of calls) {
			if (call.name && call.callId !== null && call.callId !== undefined) {
				if (state.callNames.size >= MAX_CALL_NAMES) state.callNames.clear()
				state.callNames.set(String(call.callId), call.name)
			}
			if (!call.name || MEMORY_TOOL_RE.test(call.name)) continue
			const parsed = parseArgs(call.args)
			if (FILE_EDIT_TOOL_RE.test(call.name) && parsed) {
				for (const key of PATH_KEYS) {
					if (typeof parsed[key] === 'string' && parsed[key].trim() !== '') {
						const disp = normalizeFileDisplay(parsed[key])
						if (disp && state.files.size < MAX_FILES) {
							state.files.add(disp)
							state.entities.add(disp)
						}
					}
				}
			}
			if (COMMAND_TOOL_RE.test(call.name)) {
				let cmd = ''
				if (typeof call.args === 'string' && !parsed) {
					cmd = call.args
				} else if (parsed) {
					for (const key of CMD_KEYS) {
						if (typeof parsed[key] === 'string' && parsed[key].trim() !== '') {
							cmd = parsed[key]
							break
						}
					}
				}
				const safeCmd = redactSecrets(cmd).text
				if (safeCmd && state.commands.length < MAX_COMMANDS) {
					const shortCmd = clipStr(safeCmd, 64)
					state.commands.push(shortCmd)
					if (GIT_COMMIT_RE.test(safeCmd)) state.entities.add('git-commit')
				}
			}
		}

		if (isResult && event.data) {
			// A host tool/result carries no tool name, only the callId of its tool/call.
			const data = event.data
			const callId = data.callId ?? data.message?.toolCallId ?? data.message?.source?.callId ?? null
			const known = callId !== null && callId !== undefined ? state.callNames.get(String(callId)) : undefined
			const toolName = String(data.name ?? known ?? '')
			if (MEMORY_TOOL_RE.test(toolName)) return
			const text = redactSecrets(extractTextFromResult(event.data)).text
			if (text !== '') {
				ERROR_CODE_RE.lastIndex = 0
				let m
				while ((m = ERROR_CODE_RE.exec(text)) !== null) {
					if (state.errors.size >= MAX_ERRORS) break
					const code = m[0].trim()
					state.errors.add(code)
					state.entities.add(code)
				}
			}
		}
	}

	/**
	 * Drain accumulated engineering actions for one finished turn into a compact
	 * digest object, or `null` when no meaningful engineering tool ran.
	 */
	function drain(sessionId) {
		const state = sessions.get(sessionId)
		if (state === undefined) return null
		sessions.delete(sessionId)

		const parts = []
		if (state.files.size > 0) parts.push('修改文件: ' + [...state.files].join(', '))
		if (state.commands.length > 0) parts.push('执行命令: ' + state.commands.map((c) => '`' + c + '`').join('; '))
		if (state.errors.size > 0) parts.push('遇到错误: ' + [...state.errors].join(', '))

		if (parts.length === 0) return null
		const rawSummary = clipStr(parts.join('；'), MAX_SUMMARY_CHARS)
		const safeSummary = redactSecrets(rawSummary).text
		return {
			summary: safeSummary,
			entities: [...state.entities],
			seq: state.seq,
			ts: state.ts ?? Date.now(),
		}
	}

	function clear(sessionId) {
		sessions.delete(sessionId)
	}

	return { record, drain, clear }
}

export default createToolDigestBuffer
