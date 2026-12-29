/** Mind Markdown model tools: */

import { createHash } from 'node:crypto'

import { extractFactsFromMarkdown, findLongL0Entries } from './consolidate.js'
import {
	GLOBAL_MEMORY_PROMPT_MAX_CHARS,
	MUSE_IDENTITY_FILE,
	MUSE_MEMORY_FILE,
	MUSE_SOUL_FILE,
	WORKSPACE_MEMORY_PROMPT_MAX_CHARS,
	effectiveCharCount,
	listTopicMemories,
	listWorkspaceMemories,
	parseIdentityCard,
	readMuseFile,
	resolveMusePaths,
	resolveTopicLocation,
	resolveWorkspaceMemoryLocation,
	stripHtmlComments,
	writeMuseFile,
} from './muse-files.js'
import { PERSON_SCOPE_KEY, SCOPE_PERSON, SCOPE_PROJECT } from './scope.js'
import { tokenizeForIndex } from './tokenize.js'

const DEFAULT_FACT_COALESCE_WINDOW_MS = 10 * 60 * 1000

/** Extract structured facts from all Markdown documents in one scope (`MEMORY.md` */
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
	'【dsh-memora 维护】MEMORY.md 已注入；自动预召回仅含高置信度事实与专题（静默、不含对话原话与工程流水）；查历史结论或原话调 mind_memory_search。有写权限且非 Plan/只读模式时，仅将跨会话决策、偏好与已验证结论写入 MEMORY.md（长细节入专题，勿记代码改动、测试通过等瞬时流水与未验证猜测）。冲突已核实调 mind_memory_manage(conflict_verified:true)；过时/删除须用户要求并传 user_requested: true。IDENTITY/SOUL 仅在用户明确要求时修改。'

/** The one-line subtitle an activity row shows for a write mode. */
export function writeModeSubtitle(mode, section, upsertKey) {
	if (mode === 'replace') return '局部替换'
	if (mode === 'upsert') {
		return typeof upsertKey === 'string' && upsertKey.trim() !== ''
			? '按键更新「' + upsertKey.trim() + '」'
			: '按键更新'
	}
	if (mode === 'append') {
		return typeof section === 'string' && section.trim() !== ''
			? '追加到「' + section.trim() + '」'
			: '追加到末尾'
	}
	return '整篇覆写'
}

export const MAX_REVERT_PREV_TEXT_BYTES = 32 * 1024
const ACTIVITY_DIFF_MAX_LINES = 8
const ACTIVITY_DIFF_LINE_MAX_CHARS = 160

/** Stable SHA-256 hex digest of a Markdown document for optimistic-lock revert checks. */
export function hashDocumentText(text) {
	return createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex')
}

function clipDiffLine(line) {
	const chars = Array.from(String(line ?? ''))
	if (chars.length <= ACTIVITY_DIFF_LINE_MAX_CHARS) return chars.join('')
	return chars.slice(0, ACTIVITY_DIFF_LINE_MAX_CHARS).join('') + '…'
}

/**
 * Compute a compact, bounded line-level diff summary for full-text writes (`mode === 'text'`),
 * plus optional `prevText` + `postHash` for safe revert when overwriting a non-empty file <= 32 KB.
 */
export function buildTextWriteDiff(prevText, nextText, existedBefore) {
	const prev = typeof prevText === 'string' ? prevText : ''
	const next = typeof nextText === 'string' ? nextText : ''
	const prevLines = prev.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
	const nextLines = next.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)

	const prevCounts = new Map()
	for (const l of prevLines) prevCounts.set(l, (prevCounts.get(l) || 0) + 1)
	const nextCounts = new Map()
	for (const l of nextLines) nextCounts.set(l, (nextCounts.get(l) || 0) + 1)

	const remPrev = new Map(prevCounts)
	const addedAll = []
	for (const l of nextLines) {
		const c = remPrev.get(l) || 0
		if (c > 0) remPrev.set(l, c - 1)
		else addedAll.push(l)
	}
	const remNext = new Map(nextCounts)
	const removedAll = []
	for (const l of prevLines) {
		const c = remNext.get(l) || 0
		if (c > 0) remNext.set(l, c - 1)
		else removedAll.push(l)
	}

	const diff = {
		existedBefore: Boolean(existedBefore),
		addedLines: addedAll.slice(0, ACTIVITY_DIFF_MAX_LINES).map(clipDiffLine),
		removedLines: removedAll.slice(0, ACTIVITY_DIFF_MAX_LINES).map(clipDiffLine),
		addedCount: addedAll.length,
		removedCount: removedAll.length,
	}
	if (
		existedBefore === true &&
		prev.trim() !== '' &&
		Buffer.byteLength(prev, 'utf8') <= MAX_REVERT_PREV_TEXT_BYTES
	) {
		diff.prevText = prev
		diff.postHash = hashDocumentText(next)
	}
	return diff
}

/** Record one real document write in the activity stream. */
export function recordDocWrite(store, input = {}) {
	if (!store || typeof store.recordActivity !== 'function') return null
	try {
		const detail = {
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
		}
		if (typeof input.existedBefore === 'boolean') detail.existedBefore = input.existedBefore
		if (Array.isArray(input.addedLines)) {
			detail.addedLines = input.addedLines
				.filter((l) => typeof l === 'string' && l !== '')
				.slice(0, ACTIVITY_DIFF_MAX_LINES)
				.map(clipDiffLine)
		}
		if (Array.isArray(input.removedLines)) {
			detail.removedLines = input.removedLines
				.filter((l) => typeof l === 'string' && l !== '')
				.slice(0, ACTIVITY_DIFF_MAX_LINES)
				.map(clipDiffLine)
		}
		if (Number.isInteger(input.addedCount) && input.addedCount >= 0) detail.addedCount = input.addedCount
		if (Number.isInteger(input.removedCount) && input.removedCount >= 0) detail.removedCount = input.removedCount
		if (
			typeof input.prevText === 'string' &&
			input.prevText.trim() !== '' &&
			Buffer.byteLength(input.prevText, 'utf8') <= MAX_REVERT_PREV_TEXT_BYTES &&
			typeof input.postHash === 'string' &&
			input.postHash !== ''
		) {
			detail.prevText = input.prevText
			detail.postHash = input.postHash
		}
		return store.recordActivity({
			actor: input.actor === 'user' ? 'user' : 'model',
			kind: input.kind === 'quick_note' ? 'quick_note' : 'doc_write',
			title: typeof input.title === 'string' ? input.title : '',
			subtitle: typeof input.subtitle === 'string' ? input.subtitle : '',
			target: typeof input.target === 'string' ? input.target : '',
			detail,
		})
	} catch {
		return null
	}
}

/** Record one guard refusal: the target and the rule label, never the match. */
export function recordSecretBlocked(store, target, rule) {
	if (!store || typeof store.recordActivity !== 'function') return null
	const safeTarget = typeof target === 'string' ? target : ''
	const safeRule = typeof rule === 'string' ? rule : (typeof rule?.rule === 'string' ? rule.rule : '')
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
	return effectiveCharCount(content)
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
			message: label + '里找不到 old_text 这段原文，原文件没有改动。请先不带写入参数（或仅传 topic）调用本工具读出全文后再逐字复制。',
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

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/
const STRICT_KEY_BULLET_RE = /^[-*•]\s+(?:\*\*([^*:\n：]+)\*\*\s*[:：]|([^:\n：]+?)\s*[:：])/

/** Strictly upsert one single-line `- **key**：value` slot within a target section. */
export function upsertSectionKey(current, section, upsertKey, value) {
	if (typeof section !== 'string') {
		return { ok: false, code: 'invalid_args', message: 'upsert 需要非空 section 字符串。' }
	}
	const trimmedSection = section.trim()
	if (trimmedSection === '' || CONTROL_CHAR_RE.test(trimmedSection)) {
		return { ok: false, code: 'invalid_args', message: 'section 不能为空且不能包含换行或控制字符。' }
	}
	const parsedSection = parseSection(trimmedSection)
	if (!parsedSection || CONTROL_CHAR_RE.test(parsedSection.title)) {
		return { ok: false, code: 'invalid_args', message: 'section 标题无效。' }
	}

	if (typeof upsertKey !== 'string') {
		return { ok: false, code: 'invalid_args', message: 'upsert_key 必须是字符串。' }
	}
	const trimmedKey = upsertKey.trim()
	const keyLen = Array.from(trimmedKey).length
	if (
		keyLen < 1 ||
		keyLen > 80 ||
		CONTROL_CHAR_RE.test(trimmedKey) ||
		trimmedKey.includes('**') ||
		trimmedKey.includes(':') ||
		trimmedKey.includes('：')
	) {
		return { ok: false, code: 'invalid_args', message: 'upsert_key 必须为 1–80 字，且不能包含换行、控制字符、** 或冒号。' }
	}

	if (typeof value !== 'string') {
		return { ok: false, code: 'invalid_args', message: 'value 必须是字符串。' }
	}
	if (/[\r\n]/.test(value)) {
		return { ok: false, code: 'multiline_value_not_supported', message: 'upsert 的 value 不支持多行文本，请改为单行或使用 old_text/new_text。' }
	}
	const trimmedValue = value.trim()
	const valLen = Array.from(trimmedValue).length
	if (valLen < 1 || valLen > 400 || CONTROL_CHAR_RE.test(trimmedValue)) {
		return { ok: false, code: 'invalid_args', message: 'value 必须为 1–400 字，且不能包含控制字符。' }
	}

	const targetKeyLower = trimmedKey.toLowerCase()
	const writtenLine = '- **' + trimmedKey + '**：' + trimmedValue
	const lines = String(current ?? '').split(/\r?\n/)
	let secStart = -1
	let secLevel = 0
	let secEnd = lines.length
	for (let i = 0; i < lines.length; i += 1) {
		const m = /^(#{1,6})\s+(.*?)\s*$/.exec(lines[i].trim())
		if (!m) continue
		if (secStart < 0) {
			if (m[2].trim().toLowerCase() === parsedSection.title.toLowerCase()) {
				secStart = i
				secLevel = m[1].length
			}
		} else if (m[1].length <= secLevel) {
			secEnd = i
			break
		}
	}

	if (secStart < 0) {
		const heading = '#'.repeat(parsedSection.level) + ' ' + parsedSection.title
		const next = appendAtEnd(String(current ?? ''), heading + '\n' + writtenLine)
		return {
			ok: true,
			mode: 'upsert',
			content: next,
			upsertKey: trimmedKey,
			replacedLine: null,
			writtenLine,
		}
	}

	const matchIndices = []
	for (let i = secStart + 1; i < secEnd; i += 1) {
		const line = lines[i]
		if (/^\s/.test(line)) continue
		const km = STRICT_KEY_BULLET_RE.exec(line)
		if (!km) continue
		const extracted = (km[1] ?? km[2] ?? '').trim().toLowerCase()
		if (extracted === targetKeyLower) {
			matchIndices.push(i)
		}
	}

	if (matchIndices.length > 1) {
		return {
			ok: false,
			code: 'ambiguous_match',
			message: '小节「' + parsedSection.title + '」里存在 ' + matchIndices.length + ' 条同名键「' + trimmedKey + '」，请先清理重复项。',
		}
	}

	if (matchIndices.length === 1) {
		const idx = matchIndices[0]
		const nextLine = idx + 1 < secEnd ? lines[idx + 1] : ''
		if (nextLine !== '' && /^\s+\S/.test(nextLine)) {
			return {
				ok: false,
				code: 'multiline_value_not_supported',
				message: '键「' + trimmedKey + '」下方包含缩进续行，不支持单槽覆盖，请改用 old_text/new_text。',
			}
		}
		const replacedLine = lines[idx]
		lines[idx] = writtenLine
		return {
			ok: true,
			mode: 'upsert',
			content: lines.join('\n'),
			upsertKey: trimmedKey,
			replacedLine,
			writtenLine,
		}
	}

	let insertAt = secEnd
	while (insertAt > secStart + 1 && lines[insertAt - 1].trim() === '') {
		insertAt -= 1
	}
	lines.splice(insertAt, 0, writtenLine)
	return {
		ok: true,
		mode: 'upsert',
		content: lines.join('\n'),
		upsertKey: trimmedKey,
		replacedLine: null,
		writtenLine,
	}
}

/** Decide what a call wants: a read, or one of the mutually exclusive writes. */
function planWrite(args, current, label, options = {}) {
	const allowAppend = options.allowAppend !== false
	const modes = []
	if (hasValue(args?.text)) modes.push('text')
	if (hasValue(args?.old_text) || hasValue(args?.new_text)) modes.push('replace')
	if (hasValue(args?.append)) modes.push('append')
	if (hasValue(args?.upsert_key) || hasValue(args?.value)) modes.push('upsert')
	if (modes.length > 1) {
		return {
			ok: false,
			code: 'invalid_args',
			message: 'text、old_text/new_text、append、upsert_key/value 四种写入方式只能选一种。',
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

	if (modes[0] === 'upsert') {
		if (!allowAppend) {
			return { ok: false, code: 'invalid_args', message: label + '不支持 upsert_key，只能整篇覆写或精准替换。' }
		}
		return upsertSectionKey(current, args.section, args.upsert_key, args.value)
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

/** Advisory write-time near-budget ratio (does not affect auto-sharding 0.85 or panel reminders 0.85). */
export const WRITE_NEAR_BUDGET_RATIO = 0.75

/** The standing-injection overflow warning shown to the model after a write. */
function budgetFields(content, maxChars) {
	const charCount = charCountOf(content)
	const truncatedInPrompt = charCount > maxChars
	const ratio = maxChars > 0 ? Number((charCount / maxChars).toFixed(4)) : 0
	const nearBudget = maxChars > 0 && charCount >= Math.ceil(maxChars * WRITE_NEAR_BUDGET_RATIO)
	const fields = { truncatedInPrompt, nearBudget, charCount, maxChars, ratio }
	if (truncatedInPrompt) {
		fields.warning =
			'当前文档共 ' + charCount + ' 字，已超出常驻注入上限（' + maxChars + ' 字）' +
			(charCount - maxChars) + ' 字，下轮注入会优先保留置顶与最新尾部条目，较早条目可能被省略；请精简或拆入 topic 专题。'
	} else if (nearBudget) {
		fields.warning =
			'已接近常驻注入上限（' + charCount + '/' + maxChars + ' 字，' +
			Math.round(ratio * 100) + '%），建议将长细节拆入 topic 专题以保持 L0 精简。'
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

/** Smart Upsert Gate: detect existing lines in `currentContent` that are highly similar to newly appended text (possible duplicates or superseded facts). */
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

function runMemoryFileTool({
	home,
	filePath,
	file,
	label,
	args,
	options,
	scopeKind,
	scopeKey,
	workspaceName,
	budgetLimit,
	extraFields,
	readExtra,
}) {
	const existing = readMuseFile(filePath)
	const plan = planWrite(args, existing.content, label)
	if (plan.mode === 'read') {
		return {
			ok: true,
			file,
			...extraFields,
			path: filePath,
			note: existing.exists ? { text: existing.content, updatedAt: existing.updatedAt, edited: false } : null,
			...(typeof readExtra === 'function' ? readExtra() : {}),
		}
	}
	if (!plan.ok) return plan
	const prevCharCount = charCountOf(existing.content)
	const saved = writeMuseFile(filePath, plan.content)
	if (!saved.ok) return saved
	const docSubject =
		extraFields?.topic ||
		(scopeKind === SCOPE_PROJECT ? workspaceName || '项目记忆' : '全局偏好')
	const normKey = (s) =>
		String(s ?? '').replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32))
	const beforeMap = new Map()
	for (const f of extractFactsFromMarkdown(existing.content, docSubject)) {
		const k = normKey(f.subject) + '\0' + normKey(f.predicate)
		beforeMap.set(k, f.object)
	}
	const syncRes = syncMuseScopeFacts({
		home,
		store: options?.store,
		scopeKind,
		scopeKey,
		workspaceName,
		sourceRawIds: options?.sourceRawIds,
		eventTs: options?.eventTs,
		coalesceWindowMs: options?.coalesceWindowMs,
	})
	const writtenFactIds = []
	if (syncRes?.idByKey) {
		const seenIds = new Set()
		for (const f of extractFactsFromMarkdown(saved.content, docSubject)) {
			const k = normKey(f.subject) + '\0' + normKey(f.predicate)
			if (beforeMap.get(k) === f.object) continue
			const fid = syncRes.idByKey[k]
			if (typeof fid === 'string' && fid !== '' && !seenIds.has(fid)) {
				seenIds.add(fid)
				writtenFactIds.push(fid)
			}
		}
	}
	const sizeFields = budgetLimit
		? budgetFields(saved.content, budgetLimit)
		: { charCount: charCountOf(saved.content), truncatedInPrompt: false }
	const longEntryFields = {}
	if (budgetLimit) {
		const prevLines = new Set(
			stripHtmlComments(String(existing.content ?? ''))
				.split(/\r?\n/)
				.map((l) => l.trim())
				.filter(Boolean),
		)
		const newLongEntries = findLongL0Entries(saved.content).filter((e) => !prevLines.has(e.line))
		if (newLongEntries.length > 0) {
			const maxEntryChars = Math.max(...newLongEntries.map((e) => e.chars))
			longEntryFields.longEntryHint =
				'本次写入含 ' +
				newLongEntries.length +
				' 条较长条目（最长 ' +
				maxEntryChars +
				' 字），建议后续顺手拆入 topic 专题（L0 仅留一行短指针），无需立即二次调用。'
		}
	}
	return {
		ok: true,
		wrote: true,
		mode: plan.mode,
		file,
		...extraFields,
		path: saved.path,
		note: { text: saved.content, updatedAt: saved.updatedAt, edited: false },
		prevCharCount,
		writtenFactIds,
		...sizeFields,
		...longEntryFields,
		...(plan.mode === 'text' ? { _activityDiff: buildTextWriteDiff(existing.content, saved.content, existing.exists) } : {}),
		...(plan.mode === 'upsert'
			? {
					upsertKey: plan.upsertKey,
					replacedLine: plan.replacedLine,
					writtenLine: plan.writtenLine,
				}
			: {}),
		...conflictFields(plan.mode, existing.content, args?.append),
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
		return runMemoryFileTool({
			home,
			filePath: loc.path,
			file: 'topics/' + loc.topic + '.md',
			label: '全体专题「' + loc.topic + '」',
			args,
			options,
			scopeKind: SCOPE_PERSON,
			scopeKey: PERSON_SCOPE_KEY,
			extraFields: { topic: loc.topic },
		})
	}

	const paths = resolveMusePaths(home)
	return runMemoryFileTool({
		home,
		filePath: paths.globalMemory,
		file: MUSE_MEMORY_FILE,
		label: '全体记忆',
		args,
		options,
		scopeKind: SCOPE_PERSON,
		scopeKey: PERSON_SCOPE_KEY,
		budgetLimit: Number.isInteger(options?.budgetLimit) && options.budgetLimit >= 200 ? options.budgetLimit : GLOBAL_MEMORY_PROMPT_MAX_CHARS,
		readExtra: () => {
			const workspaces = listWorkspaceMemories(home).map((row) => ({
				scopeKey: row.scopeKey,
				workspaceName: row.workspaceName,
				updatedAt: row.updatedAt,
				text: row.content.slice(0, 600),
			}))
			const topics = listTopicMemories(home).map((row) => ({ topic: row.topic, updatedAt: row.updatedAt }))
			return { workspaces, ...(topics.length > 0 ? { topics } : {}) }
		},
	})
}

/** Read or update `~/.dsh/mind/workspaces/<slug>-<key>/MEMORY.md` (or a workspace L1 topic shard `topics/<topic>.md`). */
export function museWorkspaceMemoryTool(home, target = {}, args = {}, options = {}) {
	const loc = resolveWorkspaceMemoryLocation(home, target)
	if (loc === null) {
		return { ok: false, code: 'no_project', message: '当前会话不在任何项目工作区，没有「本项目记忆」可写。' }
	}
	const wsExtra = { scopeKey: loc.scopeKey, workspaceName: loc.workspaceName }
	const rawTopic = typeof args?.topic === 'string' ? args.topic.trim() : ''
	if (rawTopic !== '') {
		const topicLoc = resolveTopicLocation(home, { ...target, scopeKey: loc.scopeKey, topic: rawTopic })
		if (topicLoc === null) {
			return { ok: false, code: 'invalid_topic', message: '无效的专题名称，请使用中文、字母、数字或连字符。' }
		}
		return runMemoryFileTool({
			home,
			filePath: topicLoc.path,
			file: 'topics/' + topicLoc.topic + '.md',
			label: '本项目专题「' + topicLoc.topic + '」',
			args,
			options,
			scopeKind: SCOPE_PROJECT,
			scopeKey: loc.scopeKey,
			workspaceName: loc.workspaceName,
			extraFields: { topic: topicLoc.topic, ...wsExtra },
		})
	}

	return runMemoryFileTool({
		home,
		filePath: loc.path,
		file: MUSE_MEMORY_FILE,
		label: '本项目记忆',
		args,
		options,
		scopeKind: SCOPE_PROJECT,
		scopeKey: loc.scopeKey,
		workspaceName: loc.workspaceName,
		budgetLimit: Number.isInteger(options?.budgetLimit) && options.budgetLimit >= 200 ? options.budgetLimit : WORKSPACE_MEMORY_PROMPT_MAX_CHARS,
		extraFields: wsExtra,
		readExtra: () => {
			const topics = listTopicMemories(home, { scopeKey: loc.scopeKey }).map((row) => ({ topic: row.topic, updatedAt: row.updatedAt }))
			return topics.length > 0 ? { topics } : {}
		},
	})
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
		...(plan.mode === 'text' ? { _activityDiff: buildTextWriteDiff(existing.content, saved.content, existing.exists) } : {}),
		updatedAt: saved.updatedAt,
		charCount: charCountOf(saved.content),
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
