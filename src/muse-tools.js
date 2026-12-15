/**
 * Mind Markdown model tools:
 *
 * - `museGlobalMemoryTool` — read/write `~/.dsh/mind/MEMORY.md`
 * - `museWorkspaceMemoryTool` — read/write `~/.dsh/mind/workspaces/<slug>-<key>/MEMORY.md`
 * - `museIdentityWriteTool` — read/write `~/.dsh/mind/IDENTITY.md` (write requires `user_requested: true`)
 * - `museSoulWriteTool` — read/write `~/.dsh/mind/SOUL.md` (write requires `user_requested: true`)
 *
 * Three mutually exclusive write shapes exist on the two MEMORY.md tools:
 * `text` (whole document), `old_text` + `new_text` (exact single replacement)
 * and `append` (+ optional `section`, appended at a section's end).
 *
 * Every write enforces secret detection (`detectSecret`) and atomic write.
 *
 * @module @local/dsh-mind/muse-tools
 */

import { extractFactsFromMarkdown } from './consolidate.js'
import {
	GLOBAL_MEMORY_PROMPT_MAX_CHARS,
	MUSE_IDENTITY_FILE,
	MUSE_MEMORY_FILE,
	MUSE_SOUL_FILE,
	WORKSPACE_MEMORY_PROMPT_MAX_CHARS,
	listTopicMemories,
	listWorkspaceMemories,
	parseIdentityCard,
	readMuseFile,
	resolveMusePaths,
	resolveTopicLocation,
	resolveWorkspaceMemoryLocation,
	writeMuseFile,
} from './muse-files.js'
import { PERSON_SCOPE_KEY, SCOPE_PERSON, SCOPE_PROJECT } from './scope.js'
import { tokenizeForIndex } from './tokenize.js'

const DEFAULT_FACT_COALESCE_WINDOW_MS = 10 * 60 * 1000

/**
 * Extract structured facts from all Markdown documents in one scope (`MEMORY.md`
 * plus its `topics/*.md` shards) and atomically sync them to `mem_fact`.
 *
 * Guarded and non-throwing: doc writes must never fail because of fact sync.
 *
 * @param options - `{ home, store, scopeKind?, scopeKey?, workspaceName?, sourceRawIds?, eventTs?, coalesceWindowMs? }`.
 * @returns sync result from `store.syncDocumentFacts`, or `null` when skipped/unavailable.
 */
export function syncMuseScopeFacts(options = {}) {
	const store = options?.store
	if (!store || typeof store.syncDocumentFacts !== 'function') return null
	try {
		const isProject = options.scopeKind === SCOPE_PROJECT
		const scopeKind = isProject ? SCOPE_PROJECT : SCOPE_PERSON
		const scopeKey = isProject ? String(options.scopeKey ?? '') : PERSON_SCOPE_KEY
		if (isProject && scopeKey === '') return null

		const home = options.home
		const facts = []
		if (isProject) {
			const wsLoc = resolveWorkspaceMemoryLocation(home, {
				scopeKey,
				workspaceName: options.workspaceName,
			})
			if (wsLoc !== null) {
				const mainFile = readMuseFile(wsLoc.path)
				if (mainFile.exists && mainFile.content.trim() !== '') {
					facts.push(...extractFactsFromMarkdown(mainFile.content, wsLoc.workspaceName || '项目记忆'))
				}
			}
			for (const topic of listTopicMemories(home, { scopeKey })) {
				facts.push(...extractFactsFromMarkdown(topic.content, topic.topic))
			}
		} else {
			const paths = resolveMusePaths(home)
			const mainFile = readMuseFile(paths.globalMemory)
			if (mainFile.exists && mainFile.content.trim() !== '') {
				facts.push(...extractFactsFromMarkdown(mainFile.content, '全局偏好'))
			}
			for (const topic of listTopicMemories(home)) {
				facts.push(...extractFactsFromMarkdown(topic.content, topic.topic))
			}
		}

		return store.syncDocumentFacts({
			scopeKind,
			scopeKey,
			facts,
			sourceRawIds: Array.isArray(options.sourceRawIds) ? options.sourceRawIds : [],
			eventTs: Number.isFinite(options.eventTs) ? options.eventTs : Date.now(),
			coalesceWindowMs: Number.isFinite(options.coalesceWindowMs)
				? options.coalesceWindowMs
				: DEFAULT_FACT_COALESCE_WINDOW_MS,
		})
	} catch {
		return null
	}
}

/** Prompt guidance telling the conversation model how to maintain Mind Markdown files. */
export const MUSE_MAINTAIN_NOTICE =
	'【dsh-memora 维护】全体/项目 MEMORY.md 已注入背景；需查历史原话时调 mind_memory_search。' +
	'回复前若出现值得长期记住的偏好、结论或约定，优先用增量方式更新对应 MEMORY.md 并附简短 reason；' +
	'IDENTITY.md 与 SOUL.md 仅在用户明确要求时修改。'

/**
 * The one-line subtitle an activity row shows for a write mode.
 *
 * @param mode - `'replace' | 'append' | 'text'`.
 * @param section - the optional `section` argument of an append.
 * @returns the subtitle.
 */
export function writeModeSubtitle(mode, section) {
	if (mode === 'replace') return '局部替换'
	if (mode === 'append') {
		return typeof section === 'string' && section.trim() !== ''
			? '追加到「' + section.trim() + '」'
			: '追加到末尾'
	}
	return '整篇覆写'
}

/**
 * Record one real document write in the activity stream.
 *
 * `detail` carries exactly what an in-place expand and a one-click revert need
 * — the arguments themselves, never the whole file — so the stream stays small
 * and a revert can match the exact bytes that were written.
 *
 * @param store - the opened store, or anything without `recordActivity`.
 * @param input - the write's shape and outcome.
 * @returns the new row's id, or null when nothing was recorded.
 */
export function recordDocWrite(store, input = {}) {
	if (!store || typeof store.recordActivity !== 'function') return null
	try {
		return store.recordActivity({
			actor: input.actor === 'user' ? 'user' : 'model',
			kind: input.kind === 'quick_note' ? 'quick_note' : 'doc_write',
			title: typeof input.title === 'string' ? input.title : '',
			subtitle: typeof input.subtitle === 'string' ? input.subtitle : '',
			target: typeof input.target === 'string' ? input.target : '',
			detail: {
				mode: typeof input.mode === 'string' ? input.mode : 'text',
				file: typeof input.file === 'string' ? input.file : '',
				scopeKey: typeof input.scopeKey === 'string' ? input.scopeKey : '',
				section: typeof input.section === 'string' ? input.section : '',
				oldText: typeof input.oldText === 'string' ? input.oldText : '',
				newText: typeof input.newText === 'string' ? input.newText : '',
				appendText: typeof input.appendText === 'string' ? input.appendText : '',
				charCount: Number.isFinite(input.charCount) ? input.charCount : 0,
				prevCharCount: Number.isFinite(input.prevCharCount) ? input.prevCharCount : 0,
				truncatedInPrompt: input.truncatedInPrompt === true,
			},
		})
	} catch {
		return null
	}
}

/**
 * Record one guard refusal: the target and the rule label, never the match.
 *
 * @param store - the opened store, or anything without `recordActivity`.
 * @param target - the document / store the guard refused.
 * @param rule - the pattern family label from `detectSecret`.
 * @returns the new row's id, or null when nothing was recorded.
 */
export function recordSecretBlocked(store, target, rule) {
	if (!store || typeof store.recordActivity !== 'function') return null
	const safeTarget = typeof target === 'string' ? target : ''
	const safeRule = typeof rule === 'string' ? rule : ''
	try {
		return store.recordActivity({
			actor: 'guard',
			kind: 'secret_blocked',
			title: '拦截了敏感密钥',
			subtitle: safeRule,
			target: safeTarget,
			detail: { target: safeTarget, rule: safeRule },
		})
	} catch {
		return null
	}
}

function hasValue(value) {
	return value !== undefined && value !== null
}

/** Characters of one Markdown document, counted the way the budget counts them. */
function charCountOf(content) {
	return Array.from(String(content ?? '').trim()).length
}

/** Heading level + title of an optional `section` argument (`## 关于你` or `关于你`). */
function parseSection(section) {
	if (typeof section !== 'string' || section.trim() === '') return null
	const match = /^\s*(#{1,6})?\s*(.*?)\s*$/.exec(section)
	const title = match?.[2] ?? ''
	if (title === '') return null
	return { level: match?.[1] ? match[1].length : 2, title }
}

function appendAtEnd(current, block) {
	const head = current.replace(/\s+$/, '')
	const tail = block.replace(/\s+$/, '')
	if (head === '') return tail + '\n'
	return head + '\n\n' + tail + '\n'
}

/** Append `body` at the end of `section`, creating the section when it is missing. */
function appendToSection(current, body, section) {
	const parsed = parseSection(section)
	const text = typeof current === 'string' ? current : ''
	if (parsed === null) return appendAtEnd(text, body)

	const lines = text.split(/\r?\n/)
	let start = -1
	let level = parsed.level
	for (let i = 0; i < lines.length; i += 1) {
		const heading = /^(#{2,3})\s+(.*)$/.exec(lines[i])
		if (heading === null || heading[2].trim() !== parsed.title) continue
		start = i
		level = heading[1].length
		break
	}
	if (start < 0) {
		return appendAtEnd(text, '#'.repeat(parsed.level) + ' ' + parsed.title + '\n\n' + body)
	}

	let end = lines.length
	for (let j = start + 1; j < lines.length; j += 1) {
		const heading = /^(#{1,6})\s+/.exec(lines[j])
		if (heading !== null && heading[1].length <= level) {
			end = j
			break
		}
	}
	let insertAt = end
	while (insertAt > start + 1 && lines[insertAt - 1].trim() === '') insertAt -= 1
	const block = ['', ...body.replace(/\s+$/, '').split(/\r?\n/)]
	if (insertAt < lines.length) block.push('')
	lines.splice(insertAt, 0, ...block)
	const next = lines.join('\n')
	return next.endsWith('\n') ? next : next + '\n'
}

/** Replace the one exact occurrence of `oldText`, refusing anything ambiguous. */
function replaceOnce(current, oldText, newText, label) {
	if (typeof oldText !== 'string' || oldText === '') {
		return { ok: false, code: 'invalid_args', message: 'old_text 必须是非空字符串。' }
	}
	if (typeof newText !== 'string') {
		return { ok: false, code: 'invalid_args', message: 'new_text 必须是字符串；删除这一段时传空字符串。' }
	}
	const first = current.indexOf(oldText)
	if (first < 0) {
		return {
			ok: false,
			code: 'not_found',
			message: label + '里找不到 old_text 这段原文，原文件没有改动。请先读出原文再逐字复制。',
		}
	}
	if (current.indexOf(oldText, first + oldText.length) >= 0) {
		return {
			ok: false,
			code: 'ambiguous_match',
			message: label + '里 old_text 出现了不止一处，无法确定改哪一段，原文件没有改动。请把 old_text 写长一些（带上前后文）再试。',
		}
	}
	const next = current.slice(0, first) + newText + current.slice(first + oldText.length)
	if (next.trim() === '') {
		return { ok: false, code: 'empty_text', message: label + '替换后整篇文档变成空的，已拒绝写入。' }
	}
	return { ok: true, content: next }
}

/**
 * Decide what a call wants: a read, or one of the mutually exclusive writes.
 *
 * @returns `{ mode: 'read' }`, `{ ok: false, code, message }` or `{ ok: true, mode, content }`.
 */
function planWrite(args, current, label, options = {}) {
	const allowAppend = options.allowAppend !== false
	const modes = []
	if (hasValue(args?.text)) modes.push('text')
	if (hasValue(args?.old_text) || hasValue(args?.new_text)) modes.push('replace')
	if (hasValue(args?.append)) modes.push('append')
	if (modes.length > 1) {
		return {
			ok: false,
			code: 'invalid_args',
			message: 'text、old_text/new_text、append 三种写入方式只能选一种。',
		}
	}
	if (modes.length === 0) return { mode: 'read' }

	if (modes[0] === 'text') {
		const body = typeof args.text === 'string' ? args.text : ''
		if (body.trim() === '') return { ok: false, code: 'empty_text', message: label + '正文是空的，没有写入。' }
		return { ok: true, mode: 'text', content: body }
	}

	if (modes[0] === 'replace') {
		if (!hasValue(args.old_text) || !hasValue(args.new_text)) {
			return { ok: false, code: 'invalid_args', message: 'old_text 与 new_text 必须同时给出。' }
		}
		const replaced = replaceOnce(current, args.old_text, args.new_text, label)
		if (!replaced.ok) return replaced
		return { ok: true, mode: 'replace', content: replaced.content }
	}

	if (!allowAppend) {
		return { ok: false, code: 'invalid_args', message: label + '不支持 append，只能整篇覆写或精准替换。' }
	}
	if (typeof args.append !== 'string' || args.append.trim() === '') {
		return { ok: false, code: 'invalid_args', message: 'append 必须是非空字符串。' }
	}
	if (hasValue(args.section) && typeof args.section !== 'string') {
		return { ok: false, code: 'invalid_args', message: 'section 必须是字符串（例如「## 关于你」）。' }
	}
	const appended = appendToSection(current, args.append, args.section)
	if (appended.trim() === '') return { ok: false, code: 'empty_text', message: label + '追加后整篇文档是空的，没有写入。' }
	return { ok: true, mode: 'append', content: appended }
}

/** The standing-injection overflow warning shown to the model after a write. */
function budgetFields(content, maxChars) {
	const charCount = charCountOf(content)
	const truncatedInPrompt = charCount > maxChars
	const fields = { truncatedInPrompt, charCount, maxChars }
	if (truncatedInPrompt) {
		fields.warning =
			'当前文档共 ' + charCount + ' 字，已超出常驻注入上限（' + maxChars + ' 字）' +
			(charCount - maxChars) + ' 字；超出上限的末尾内容下轮不会被注入。请尽快精简或合并旧条目后再写入。'
	}
	return fields
}

let noteWordSegmenter = null
function wordTokenSet(text) {
	if (noteWordSegmenter === null && typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
		try {
			noteWordSegmenter = new Intl.Segmenter('zh-CN', { granularity: 'word' })
		} catch {
			noteWordSegmenter = false
		}
	}
	const out = new Set()
	if (noteWordSegmenter) {
		for (const item of noteWordSegmenter.segment(String(text ?? ''))) {
			if (!item.isWordLike) continue
			const w = item.segment.trim().toLowerCase()
			if (w.length >= 2) out.add(w)
		}
	} else {
		for (const tok of tokenizeForIndex(text).split(/\s+/)) {
			if (tok.length >= 2) out.add(tok)
		}
	}
	return out
}

/**
 * Smart Upsert Gate: detect existing lines in `currentContent` that are highly
 * similar to newly appended text (possible duplicates or superseded facts).
 */
function findSimilarExistingEntries(currentContent, appendedText) {
	if (typeof currentContent !== 'string' || currentContent.trim() === '') return []
	if (typeof appendedText !== 'string' || appendedText.trim() === '') return []
	const newTokens = wordTokenSet(appendedText)
	if (newTokens.size < 2) return []

	const matches = []
	for (const rawLine of currentContent.split(/\r?\n/)) {
		const line = rawLine.trim()
		if (line === '' || /^#{1,6}\s+/.test(line) || /^<!--/.test(line)) continue
		const lineTokens = wordTokenSet(line)
		if (lineTokens.size < 2) continue
		let shared = 0
		for (const tok of newTokens) {
			if (lineTokens.has(tok)) shared += 1
		}
		if (shared < 2) continue
		const union = newTokens.size + lineTokens.size - shared
		const jaccard = union > 0 ? shared / union : 0
		const overlap = shared / Math.min(newTokens.size, lineTokens.size)
		if (jaccard >= 0.35 || overlap >= 0.5) {
			matches.push({ line, score: Math.max(jaccard, overlap) })
		}
	}
	matches.sort((a, b) => b.score - a.score)
	return matches.slice(0, 3).map((m) => m.line)
}

function conflictFields(mode, existingContent, appendedText) {
	if (mode !== 'append') return {}
	const similarExisting = findSimilarExistingEntries(existingContent, appendedText)
	if (similarExisting.length === 0) return {}
	return {
		similarExisting,
		conflictHint:
			'检测到文档中已有相似条目；若本次属于偏好/结论更新，建议改用 old_text + new_text 原地替换旧条目，避免新旧冲突。',
	}
}

/**
 * Read or update `~/.dsh/mind/MEMORY.md` (or an L1 topic shard `topics/<topic>.md`).
 */
export function museGlobalMemoryTool(home, args = {}, options = {}) {
	const rawTopic = typeof args?.topic === 'string' ? args.topic.trim() : ''
	if (rawTopic !== '') {
		const loc = resolveTopicLocation(home, { topic: rawTopic })
		if (loc === null) {
			return { ok: false, code: 'invalid_topic', message: '无效的专题名称，请使用中文、字母、数字或连字符。' }
		}
		const existing = readMuseFile(loc.path)
		const label = '全体专题「' + loc.topic + '」'
		const plan = planWrite(args, existing.content, label)
		if (plan.mode === 'read') {
			return {
				ok: true,
				file: 'topics/' + loc.topic + '.md',
				topic: loc.topic,
				path: loc.path,
				note: existing.exists ? { text: existing.content, updatedAt: existing.updatedAt, edited: false } : null,
			}
		}
		if (!plan.ok) return plan
		const prevCharCount = charCountOf(existing.content)
		const saved = writeMuseFile(loc.path, plan.content)
		if (!saved.ok) return saved
		syncMuseScopeFacts({
			home,
			store: options?.store,
			scopeKind: SCOPE_PERSON,
			scopeKey: PERSON_SCOPE_KEY,
			sourceRawIds: options?.sourceRawIds,
			eventTs: options?.eventTs,
			coalesceWindowMs: options?.coalesceWindowMs,
		})
		return {
			ok: true,
			wrote: true,
			mode: plan.mode,
			file: 'topics/' + loc.topic + '.md',
			topic: loc.topic,
			path: saved.path,
			note: { text: saved.content, updatedAt: saved.updatedAt, edited: false },
			prevCharCount,
			charCount: charCountOf(saved.content),
			truncatedInPrompt: false,
			...conflictFields(plan.mode, existing.content, args?.append),
		}
	}

	const paths = resolveMusePaths(home)
	const existing = readMuseFile(paths.globalMemory)
	const plan = planWrite(args, existing.content, '全体记忆')
	if (plan.mode === 'read') {
		const workspaces = listWorkspaceMemories(home).map((row) => ({
			scopeKey: row.scopeKey,
			workspaceName: row.workspaceName,
			updatedAt: row.updatedAt,
			text: row.content.slice(0, 600),
		}))
		const topics = listTopicMemories(home).map((row) => ({
			topic: row.topic,
			updatedAt: row.updatedAt,
		}))
		return {
			ok: true,
			file: MUSE_MEMORY_FILE,
			path: paths.globalMemory,
			note: existing.exists ? { text: existing.content, updatedAt: existing.updatedAt, edited: false } : null,
			workspaces,
			...(topics.length > 0 ? { topics } : {}),
		}
	}
	if (!plan.ok) return plan
	const prevCharCount = charCountOf(existing.content)
	const saved = writeMuseFile(paths.globalMemory, plan.content)
	if (!saved.ok) return saved
	syncMuseScopeFacts({
		home,
		store: options?.store,
		scopeKind: SCOPE_PERSON,
		scopeKey: PERSON_SCOPE_KEY,
		sourceRawIds: options?.sourceRawIds,
		eventTs: options?.eventTs,
		coalesceWindowMs: options?.coalesceWindowMs,
	})
	return {
		ok: true,
		wrote: true,
		mode: plan.mode,
		file: MUSE_MEMORY_FILE,
		path: saved.path,
		note: { text: saved.content, updatedAt: saved.updatedAt, edited: false },
		prevCharCount,
		...budgetFields(saved.content, GLOBAL_MEMORY_PROMPT_MAX_CHARS),
		...conflictFields(plan.mode, existing.content, args?.append),
	}
}

/**
 * Read or update `~/.dsh/mind/workspaces/<slug>-<key>/MEMORY.md` (or a workspace
 * L1 topic shard `topics/<topic>.md`).
 */
export function museWorkspaceMemoryTool(home, target = {}, args = {}, options = {}) {
	const loc = resolveWorkspaceMemoryLocation(home, target)
	if (loc === null) {
		return { ok: false, code: 'no_project', message: '当前会话不在任何项目工作区，没有「本项目记忆」可写。' }
	}
	const rawTopic = typeof args?.topic === 'string' ? args.topic.trim() : ''
	if (rawTopic !== '') {
		const topicLoc = resolveTopicLocation(home, { ...target, scopeKey: loc.scopeKey, topic: rawTopic })
		if (topicLoc === null) {
			return { ok: false, code: 'invalid_topic', message: '无效的专题名称，请使用中文、字母、数字或连字符。' }
		}
		const existing = readMuseFile(topicLoc.path)
		const label = '本项目专题「' + topicLoc.topic + '」'
		const plan = planWrite(args, existing.content, label)
		if (plan.mode === 'read') {
			return {
				ok: true,
				file: 'topics/' + topicLoc.topic + '.md',
				topic: topicLoc.topic,
				scopeKey: loc.scopeKey,
				workspaceName: loc.workspaceName,
				path: topicLoc.path,
				note: existing.exists ? { text: existing.content, updatedAt: existing.updatedAt, edited: false } : null,
			}
		}
		if (!plan.ok) return plan
		const prevCharCount = charCountOf(existing.content)
		const saved = writeMuseFile(topicLoc.path, plan.content)
		if (!saved.ok) return saved
		syncMuseScopeFacts({
			home,
			store: options?.store,
			scopeKind: SCOPE_PROJECT,
			scopeKey: loc.scopeKey,
			workspaceName: loc.workspaceName,
			sourceRawIds: options?.sourceRawIds,
			eventTs: options?.eventTs,
			coalesceWindowMs: options?.coalesceWindowMs,
		})
		return {
			ok: true,
			wrote: true,
			mode: plan.mode,
			file: 'topics/' + topicLoc.topic + '.md',
			topic: topicLoc.topic,
			scopeKey: loc.scopeKey,
			workspaceName: loc.workspaceName,
			path: saved.path,
			note: { text: saved.content, updatedAt: saved.updatedAt, edited: false },
			prevCharCount,
			charCount: charCountOf(saved.content),
			truncatedInPrompt: false,
			...conflictFields(plan.mode, existing.content, args?.append),
		}
	}

	const existing = readMuseFile(loc.path)
	const plan = planWrite(args, existing.content, '本项目记忆')
	if (plan.mode === 'read') {
		const topics = listTopicMemories(home, { scopeKey: loc.scopeKey }).map((row) => ({
			topic: row.topic,
			updatedAt: row.updatedAt,
		}))
		return {
			ok: true,
			file: MUSE_MEMORY_FILE,
			scopeKey: loc.scopeKey,
			workspaceName: loc.workspaceName,
			path: loc.path,
			note: existing.exists ? { text: existing.content, updatedAt: existing.updatedAt, edited: false } : null,
			...(topics.length > 0 ? { topics } : {}),
		}
	}
	if (!plan.ok) return plan
	const prevCharCount = charCountOf(existing.content)
	const saved = writeMuseFile(loc.path, plan.content)
	if (!saved.ok) return saved
	syncMuseScopeFacts({
		home,
		store: options?.store,
		scopeKind: SCOPE_PROJECT,
		scopeKey: loc.scopeKey,
		workspaceName: loc.workspaceName,
		sourceRawIds: options?.sourceRawIds,
		eventTs: options?.eventTs,
		coalesceWindowMs: options?.coalesceWindowMs,
	})
	return {
		ok: true,
		wrote: true,
		mode: plan.mode,
		file: MUSE_MEMORY_FILE,
		scopeKey: loc.scopeKey,
		workspaceName: loc.workspaceName,
		path: saved.path,
		note: { text: saved.content, updatedAt: saved.updatedAt, edited: false },
		prevCharCount,
		...budgetFields(saved.content, WORKSPACE_MEMORY_PROMPT_MAX_CHARS),
		...conflictFields(plan.mode, existing.content, args?.append),
	}
}

/**
 * Read or update a global or workspace L1 topic shard `topics/<topic>.md`.
 */
export function museTopicWriteTool(home, target = {}, args = {}, options = {}) {
	const topic = typeof args?.topic === 'string' && args.topic.trim() !== ''
		? args.topic.trim()
		: (typeof target?.topic === 'string' ? target.topic.trim() : '')
	if (topic === '') {
		return { ok: false, code: 'invalid_topic', message: '无效的专题名称，请使用中文、字母、数字或连字符。' }
	}
	const hasWorkspace =
		target?.scopeKind === SCOPE_PROJECT ||
		(typeof target?.projectRoot === 'string' && target.projectRoot.trim() !== '') ||
		(typeof target?.scopeKey === 'string' && target.scopeKey.trim() !== '')
	if (hasWorkspace) {
		return museWorkspaceMemoryTool(home, target, { ...args, topic }, options)
	}
	return museGlobalMemoryTool(home, { ...args, topic }, options)
}

function readOrWritePersonaFile(filePath, fileName, args = {}, options = {}) {
	const existing = readMuseFile(filePath)
	const isIdentity = fileName === MUSE_IDENTITY_FILE
	const plan = planWrite(args, existing.content, fileName, { allowAppend: false })
	if (plan.mode === 'read') {
		return {
			ok: true,
			file: fileName,
			path: filePath,
			exists: existing.exists,
			text: existing.content,
			updatedAt: existing.updatedAt,
			card: isIdentity ? parseIdentityCard(existing.content) : undefined,
		}
	}

	if (args.user_requested !== true) {
		return {
			ok: false,
			code: 'user_request_required',
			message: fileName + ' 平时不可主动修改；只有在用户明确要求修改时，才能带上 user_requested: true 写入。',
		}
	}
	if (!plan.ok) return plan

	const prevCharCount = charCountOf(existing.content)
	const saved = writeMuseFile(filePath, plan.content)
	if (!saved.ok) return saved
	if (typeof options.onSaved === 'function') options.onSaved()
	return {
		ok: true,
		wrote: true,
		mode: plan.mode,
		file: fileName,
		path: saved.path,
		text: saved.content,
		updatedAt: saved.updatedAt,
		prevCharCount,
		card: isIdentity ? parseIdentityCard(saved.content) : undefined,
	}
}

/**
 * Read or (when explicitly requested by the user) update `~/.dsh/mind/IDENTITY.md`.
 */
export function museIdentityWriteTool(home, args = {}, options = {}) {
	const paths = resolveMusePaths(home)
	return readOrWritePersonaFile(paths.identity, MUSE_IDENTITY_FILE, args, options)
}

/**
 * Read or (when explicitly requested by the user) update `~/.dsh/mind/SOUL.md`.
 */
export function museSoulWriteTool(home, args = {}, options = {}) {
	const paths = resolveMusePaths(home)
	return readOrWritePersonaFile(paths.soul, MUSE_SOUL_FILE, args, options)
}
