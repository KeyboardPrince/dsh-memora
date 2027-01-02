/** Host wiring for the 5 core model tools (`mind_*`): */

import { dirname } from 'node:path'

import { resolveMemoryBudget } from './config.js'
import { gateMemoryWrite } from './define-tool.js'
import { resolveSoulHome } from './identity.js'
import { recordMemorySearchEvent } from './recall-observability.js'
import {
	listTopicMemories,
	parseTopicAuxRef,
	readMuseFile,
	resolveMusePaths,
	resolveTopicLocation,
	resolveTopicSectionContent,
	resolveWorkspaceMemoryLocation,
	searchMuseNotes,
	writeMuseFile,
} from './muse-files.js'
import { joinSections, normalizeFactPredicate, parseKeyValueBullet, parseSectionBlocks, splitIntoSections } from './consolidate.js'
import {
	museGlobalMemoryTool,
	museIdentityWriteTool,
	museSoulWriteTool,
	museWorkspaceMemoryTool,
	recordDocWrite,
	recordSecretBlocked,
	writeModeSubtitle,
} from './muse-tools.js'
import { mergeContextWindows, MIN_VECTOR_SIMILARITY, searchRaws } from './retrieve.js'
import { ALL_SCOPE, PERSON_SCOPE_KEY, SCOPE_PERSON, SCOPE_PROJECT, scopeForRoot } from './scope.js'
import { basename } from 'node:path'
import { extractRelativeDateAnchor } from './graph.js'
import { computeCodeDrift } from './store-raw.js'
import { captureGitFileBlobs } from './tool-digest.js'

const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const DUPLICATE_SEARCH_WINDOW_MS = 30_000
const DUPLICATE_SEARCH_MESSAGE = '刚已按完全相同条件检索过，结果见上一条检索记录，请直接回答，勿重复搜索。'

/** Module-level origin metadata keyed by row object so `renderSearchMarkdown` can group adjacent hits without mutating `execute` outputs. */
const rowOrigins = new WeakMap()

function roleLabelOf(role) {
	if (role === 'user') return '用户'
	if (role === 'assistant') return '助手'
	return '消息'
}

function clipChars(text, maxChars) {
	const clean = String(text ?? '')
	const chars = Array.from(clean)
	if (chars.length <= maxChars) return clean
	return chars.slice(0, maxChars).join('').replace(/\s+$/, '') + '…'
}

function singleLineClip(text, maxChars) {
	const clean = String(text ?? '').replace(/\s+/g, ' ').trim()
	return clipChars(clean, maxChars)
}

function isDuplicateText(candidate, emittedTexts) {
	const norm = String(candidate ?? '').trim()
	if (norm === '') return true
	for (const seen of emittedTexts) {
		if (norm === seen) return true
		const shorter = norm.length <= seen.length ? norm : seen
		const longer = norm.length <= seen.length ? seen : norm
		if (Array.from(shorter).length >= 20 && longer.includes(shorter)) return true
	}
	return false
}

function recordEmittedText(text, emittedTexts) {
	const norm = String(text ?? '').trim()
	if (norm !== '') emittedTexts.push(norm)
}

function formatSupplementLines(value) {
	const lines = []
	const MAX_TOTAL = 2
	const facts = Array.isArray(value?.facts) ? value.facts : []
	const digests = Array.isArray(value?.digests) ? value.digests : []
	const notes = Array.isArray(value?.notes) ? value.notes : []
	const hasOther = digests.length > 0 || notes.length > 0
	const factCap = hasOther ? 1 : MAX_TOTAL

	let addedFacts = 0
	for (const f of facts) {
		if (addedFacts >= factCap || lines.length >= MAX_TOTAL) break
		const summary = f?.summary || [f?.subject, f?.predicate, f?.object].filter(Boolean).join(' ')
		if (!summary) continue
		const date = typeof f?.date === 'string' && f.date ? f.date.slice(0, 10) + ' ' : ''
		const anchorSuffix =
			typeof f?.dateAnchor === 'string' && f.dateAnchor !== '' && !summary.includes(f.dateAnchor)
				? ' [时间锚点: ' + f.dateAnchor + ']'
				: ''
		lines.push('- [结论] ' + date + singleLineClip(summary, 100) + anchorSuffix)
		addedFacts += 1
	}
	for (const d of digests) {
		if (lines.length >= MAX_TOTAL) break
		const summary = d?.summary || d?.taskHint || ''
		if (!summary) continue
		const date = typeof d?.date === 'string' && d.date ? d.date.slice(0, 10) + ' ' : ''
		const changedNames = Array.isArray(d?.changedFiles)
			? d.changedFiles.filter((p) => typeof p === 'string' && p !== '').slice(0, 2).map((p) => basename(p))
			: []
		const driftSuffix =
			d?.codeDrifted === true
				? changedNames.length > 0
					? ' [文件已变更: ' + changedNames.join(', ') + ']'
					: ' [文件已变更]'
				: ''
		const fixPairs = Array.isArray(d?.fixPairs)
			? d.fixPairs
			: Array.isArray(d?.meta?.fixPairs)
				? d.meta.fixPairs
				: []
		let fixSuffix = ''
		if (fixPairs.length > 0 && fixPairs[0]) {
			const fp = fixPairs[0]
			const cmdPart = typeof fp.fixCmd === 'string' && fp.fixCmd !== '' ? singleLineClip(fp.fixCmd, 48) : ''
			const filePart =
				Array.isArray(fp.files) && fp.files.length > 0
					? fp.files.slice(0, 2).map((p) => basename(String(p))).join(', ')
					: ''
			if (cmdPart !== '' && filePart !== '') fixSuffix = ' 修复参考: ' + cmdPart + '（' + filePart + '）'
			else if (cmdPart !== '') fixSuffix = ' 修复参考: ' + cmdPart
			else if (filePart !== '') fixSuffix = ' 修复参考: ' + filePart
		}
		lines.push('- [工程] ' + date + singleLineClip(summary, 90) + driftSuffix + fixSuffix)
	}
	for (const n of notes) {
		if (lines.length >= MAX_TOTAL) break
		const label = n?.topic
			? '专题 ' + n.topic + (n.heading ? ' > ' + n.heading : '')
			: (n?.file || '笔记')
		const body = singleLineClip(n?.text || '', 80)
		lines.push('- [' + label + '] ' + body)
	}
	return lines
}

function removeFactFromScopeDocs(home, fact) {
	if (!home || !fact || typeof fact.predicate !== 'string' || fact.predicate.trim() === '') return 0
	const normKey = (raw) => {
		let k = normalizeFactPredicate(raw)
		const bold = /^\*\*([\s\S]+?)\*\*$/.exec(k)
		if (bold) k = bold[1]
		return normalizeFactPredicate(k).trim().toLowerCase()
	}
	const normVal = (v) => String(v ?? '').replace(/\s+/g, ' ').trim()
	const sameVal = (a, b) => {
		const na = normVal(a)
		const nb = normVal(b)
		if (na === nb) return true
		const ca = normVal(normalizeFactPredicate(na))
		const cb = normVal(normalizeFactPredicate(nb))
		return ca !== '' && ca === cb
	}
	const targetPred = normKey(fact.predicate)
	if (targetPred === '') return 0

	const docPaths = new Set()
	if (fact.scopeKind === SCOPE_PROJECT) {
		const loc = resolveWorkspaceMemoryLocation(home, { scopeKey: fact.scopeKey })
		if (loc) docPaths.add(loc.path)
		for (const t of listTopicMemories(home, { scopeKey: fact.scopeKey })) docPaths.add(t.path)
	} else {
		docPaths.add(resolveMusePaths(home).globalMemory)
		for (const t of listTopicMemories(home)) docPaths.add(t.path)
	}

	let removedFiles = 0
	for (const docPath of docPaths) {
		const file = readMuseFile(docPath)
		if (!file.exists) continue
		const parsed = splitIntoSections(file.content).map((section) => ({
			section,
			blocks: parseSectionBlocks(section.lines),
		}))
		let removed = 0
		for (const entry of parsed) {
			const removeIndexes = new Set()
			for (const block of entry.blocks) {
				if (block.type !== 'bullet' || block.pointer) continue
				const kv = parseKeyValueBullet(block.parentLine)
				if (!kv) continue
				if (normKey(kv.key) !== targetPred) continue
				if (!sameVal(kv.value, fact.object)) continue
				removeIndexes.add(block.index)
				removed += 1
			}
			if (removeIndexes.size === 0) continue
			const kept = []
			for (const block of entry.blocks) {
				if (removeIndexes.has(block.index)) continue
				kept.push(...block.lines)
			}
			entry.section.lines = kept
		}
		if (removed > 0) {
			const nextContent = joinSections(parsed.map((entry) => entry.section))
			writeMuseFile(docPath, nextContent)
			removedFiles += 1
		}
	}
	return removedFiles
}

function formatDateHead(dateStr) {
	if (typeof dateStr !== 'string' || dateStr === '') return '未知日期'
	return dateStr.slice(0, 10)
}

/** Compact Markdown renderer dedicated to `mind_memory_search` tool output. */
export function renderSearchMarkdown(_args, value) {
	if (!value || value.ok !== true) {
		return [{ type: 'text', text: JSON.stringify(value) }]
	}
	if (value.duplicate === true) {
		return [{ type: 'text', text: String(value.message || DUPLICATE_SEARCH_MESSAGE) }]
	}

	// Branch 3: anchor_context mode
	if (value.mode === 'anchor_context') {
		const before = Array.isArray(value.before) ? value.before : []
		const after = Array.isArray(value.after) ? value.after : []
		const anchor = value.anchor ?? null
		const combined = []
		for (const r of before) if (r) combined.push({ row: r, isAnchor: false })
		if (anchor) combined.push({ row: anchor, isAnchor: true })
		for (const r of after) if (r) combined.push({ row: r, isAnchor: false })
		combined.sort((a, b) => {
			const oa = rowOrigins.get(a.row)
			const ob = rowOrigins.get(b.row)
			if (oa && ob && Number.isFinite(oa.seq) && Number.isFinite(ob.seq)) {
				return oa.seq - ob.seq
			}
			return 0
		})
		const anchorId = anchor?.id ? '（' + anchor.id + '）' : ''
		const lines = ['锚点上下文：共 ' + combined.length + ' 条' + anchorId]
		const emittedTexts = []
		let anyTruncated = false
		for (const item of combined) {
			const r = item.row
			const text = String(r?.text ?? '')
			if (!item.isAnchor && isDuplicateText(text, emittedTexts)) continue
			recordEmittedText(text, emittedTexts)
			if (r?.textTruncated === true) anyTruncated = true
			const prefix = item.isAnchor ? '● ' : '  '
			const datePart = typeof r?.date === 'string' && r.date ? r.date.slice(0, 10) + ' ' : ''
			lines.push(prefix + datePart + roleLabelOf(r?.role) + '：' + text)
		}
		if (anyTruncated) {
			lines.push('（部分内容已截断；需完整上下文可传 anchor_raw_id 与 context_depth:3 调本工具）')
		}
		return [{ type: 'text', text: lines.join('\n') }]
	}

	// Branch 4: regular query mode
	const rows = Array.isArray(value.rows) ? value.rows : []
	const supplements = formatSupplementLines(value)
	const totalHits = Number.isFinite(value.hits) ? value.hits : rows.length

	if (rows.length === 0) {
		if (supplements.length === 0) {
			const msg = typeof value.message === 'string' && value.message !== '' ? value.message : '原话库里没找到相关记录。'
			const hint = typeof value.hint === 'string' && value.hint !== '' ? value.hint : '可尝试换用更短的核心名词或实体词重试。'
			return [{ type: 'text', text: msg + ' ' + hint }]
		}
		return [{ type: 'text', text: ['原话未命中，但有以下相关记录：', ...supplements].join('\n') }]
	}

	// Branch 4b: context_depth >= 2 merged context spans
	if (Array.isArray(value.contextSpans) && value.contextSpans.length > 0) {
		const anchorIds = new Set(rows.map((r) => r?.id).filter(Boolean))
		const outLines = ['检索结果：共命中 ' + totalHits + ' 条（上下文 ' + value.contextSpans.length + ' 段）']
		const emittedTexts = []
		let anyTruncated = value.contextTruncated === true
		for (let si = 0; si < value.contextSpans.length; si += 1) {
			const span = value.contextSpans[si]
			const spanRows = Array.isArray(span?.rows) ? span.rows : []
			if (spanRows.length === 0) continue
			const firstDate = formatDateHead(spanRows[0]?.date)
			outLines.push('[上下文 ' + (si + 1) + '] ' + firstDate + (span?.sessionId ? '（' + span.sessionId + '）' : ''))
			for (const r of spanRows) {
				if (!r) continue
				const isAnchor = anchorIds.has(r.id)
				const bodyText = String(r.text ?? '')
				if (!isAnchor && isDuplicateText(bodyText, emittedTexts)) continue
				if (r.textTruncated === true) anyTruncated = true
				recordEmittedText(bodyText, emittedTexts)
				outLines.push((isAnchor ? '● ' : '  ') + roleLabelOf(r.role) + '：' + bodyText)
			}
		}
		if (supplements.length > 0) {
			outLines.push('相关记录：')
			for (const line of supplements) outLines.push(line)
		}
		if (anyTruncated) {
			outLines.push('（部分内容已截断；需完整上下文可传 anchor_raw_id 与 context_depth:3 调本工具）')
		}
		return [{ type: 'text', text: outLines.join('\n') }]
	}

	const headerExtras = []
	if (value.fallbackScope === 'all') headerExtras.push('已回退跨项目检索')
	const since = value.filters?.since
	const until = value.filters?.until
	if (Number.isFinite(since) || Number.isFinite(until)) {
		headerExtras.push('含时间范围筛选')
	}
	const extraSuffix = headerExtras.length > 0 ? '，' + headerExtras.join('，') : ''
	const outLines = [
		'检索结果：共命中 ' + totalHits + ' 条（以下原话命中 ' + rows.length + ' 条' + extraSuffix + '）',
	]

	// Group same-session adjacent hits (seq gap <= 2) in original row order.
	const groups = []
	for (const row of rows) {
		const origin = rowOrigins.get(row)
		const sessionId = origin?.sessionId ?? null
		const seq = origin?.seq
		let target = null
		if (sessionId !== null && Number.isFinite(seq)) {
			for (const g of groups) {
				if (g.sessionId !== sessionId) continue
				if (g.items.some((it) => Number.isFinite(it.seq) && Math.abs(it.seq - seq) <= 2)) {
					target = g
					break
				}
			}
		}
		if (target) {
			target.items.push({ row, seq })
		} else {
			groups.push({ sessionId, items: [{ row, seq }] })
		}
	}

	const emittedTexts = []
	let anyTruncated = false

	for (let gi = 0; gi < groups.length; gi += 1) {
		const g = groups[gi]
		g.items.sort((a, b) => {
			if (Number.isFinite(a.seq) && Number.isFinite(b.seq)) return a.seq - b.seq
			return 0
		})
		const firstRow = g.items[0].row
		outLines.push('[片段 ' + (gi + 1) + '] ' + formatDateHead(firstRow?.date) + '（' + (firstRow?.id ?? '') + '）')

		for (const { row: r } of g.items) {
			const bodyText = String(r?.text ?? '')
			const bodyCharLen = Array.from(bodyText).length
			if (r?.textTruncated === true) anyTruncated = true

			// Predecessor: hidden for long user hits; only shown if user hit < 30 chars and not duplicate.
			const prev = r?.context?.prev
			if (prev && r?.role === 'user' && bodyCharLen < 30) {
				const prevClip = clipChars(prev.text, 120)
				if (!isDuplicateText(prevClip, emittedTexts)) {
					outLines.push('  前·' + roleLabelOf(prev.role) + '：' + prevClip)
					recordEmittedText(prevClip, emittedTexts)
				}
			}

			// Main hit line
			outLines.push('● ' + roleLabelOf(r?.role) + '：' + bodyText)
			recordEmittedText(bodyText, emittedTexts)

			// Matched excerpt: ONLY when text is truncated and excerpt is not already contained in bodyText.
			if (r?.textTruncated === true && typeof r?.matchedExcerpt === 'string' && r.matchedExcerpt !== '') {
				if (!bodyText.includes(r.matchedExcerpt)) {
					const exc = singleLineClip(r.matchedExcerpt, 300)
					if (!isDuplicateText(exc, emittedTexts)) {
						outLines.push('  ↳ 命中段：' + exc)
						recordEmittedText(exc, emittedTexts)
					}
				}
			}

			// Successor (context.next)
			const next = r?.context?.next
			if (next && typeof next.text === 'string' && next.text !== '') {
				const isAssistantHit = r?.role === 'assistant'
				const shouldShowNext = isAssistantHit || (r?.role === 'user' && next.role === 'assistant')
				if (shouldShowNext) {
					const maxNext = isAssistantHit ? 1000 : 500
					const rawNext = next.text
					const clippedNext = Array.from(rawNext).length > maxNext ? clipChars(rawNext, maxNext) : rawNext
					const wasTruncated = r?.context?.nextTruncated === true || Array.from(rawNext).length > maxNext
					if (wasTruncated) anyTruncated = true
					if (!isDuplicateText(clippedNext, emittedTexts)) {
						outLines.push('  ↳ ' + roleLabelOf(next.role) + '：' + clippedNext + (wasTruncated ? '（截断）' : ''))
						recordEmittedText(clippedNext, emittedTexts)
					}
				}
			}
		}
	}

	if (supplements.length > 0) {
		outLines.push('相关记录：')
		for (const line of supplements) outLines.push(line)
	}
	if (anyTruncated) {
		outLines.push('（部分内容已截断；需完整上下文可传 anchor_raw_id 与 context_depth:3 调本工具）')
	}
	return [{ type: 'text', text: outLines.join('\n') }]
}

/** Parse a time bound (epoch ms, numeric string, YYYY-MM-DD local closed bound, or ISO 8601). */
export function parseTimeBound(value, edge = 'start') {
	if (typeof value === 'number') {
		if (Number.isFinite(value)) return { ok: true, ts: value }
		return { ok: false, code: 'invalid_time_bound', message: `Invalid numeric timestamp: ${value}` }
	}
	if (typeof value !== 'string' || value.trim() === '') {
		return { ok: false, code: 'invalid_time_bound', message: 'Time bound must be a non-empty date string or epoch ms.' }
	}
	const str = value.trim()
	if (/^-?\d+$/.test(str)) {
		const num = Number(str)
		if (Number.isFinite(num)) return { ok: true, ts: num }
	}
	const dateMatch = DATE_ONLY_RE.exec(str)
	if (dateMatch) {
		const y = Number(dateMatch[1])
		const m = Number(dateMatch[2])
		const d = Number(dateMatch[3])
		const dt = edge === 'end'
			? new Date(y, m - 1, d, 23, 59, 59, 999)
			: new Date(y, m - 1, d, 0, 0, 0, 0)
		if (dt.getFullYear() !== y || dt.getMonth() !== m - 1 || dt.getDate() !== d) {
			return { ok: false, code: 'invalid_time_bound', message: `Invalid calendar date: ${str}` }
		}
		return { ok: true, ts: dt.getTime() }
	}
	const parsed = Date.parse(str)
	if (!Number.isFinite(parsed)) {
		return { ok: false, code: 'invalid_time_bound', message: `Invalid date/time string: ${str}` }
	}
	return { ok: true, ts: parsed }
}

/** Track which tools are mounted in which scope, and why a mount failed. */
export function createToolStatusTracker(expectedCount) {
	const total = Number.isInteger(expectedCount) && expectedCount > 0 ? expectedCount : 0
	const globalMounted = new Set()
	const agentMounted = new Map()
	const failures = new Map()
	let globalError = null

	const scopeKeyOf = (scopeKey) => (typeof scopeKey === 'string' && scopeKey !== '' ? scopeKey : String(scopeKey))

	const agentKeyOf = (agent) => {
		if (agent === null || agent === undefined) return null
		if (typeof agent === 'string') return agent === '' ? null : agent
		if (typeof agent === 'object') {
			const id = agent.id
			if (typeof id === 'string' && id !== '') return id
			return agent
		}
		return agent
	}

	return {
		total,
		markMounted(scopeKind, scopeKey, toolName) {
			if (scopeKind === 'agent') {
				const key = scopeKeyOf(scopeKey)
				const mounted = agentMounted.get(key) ?? new Set()
				mounted.add(toolName)
				agentMounted.set(key, mounted)
				return
			}
			globalMounted.add(toolName)
		},
		markUnmounted(scopeKind, scopeKey, toolName) {
			if (scopeKind === 'agent') {
				const key = scopeKeyOf(scopeKey)
				const mounted = agentMounted.get(key)
				if (mounted === undefined) return
				mounted.delete(toolName)
				if (mounted.size === 0) agentMounted.delete(key)
				return
			}
			globalMounted.delete(toolName)
		},
		markFailed(toolName, reason) {
			failures.set(String(toolName), String(reason ?? ''))
		},
		setGlobalError(reason) {
			globalError = reason === null || reason === undefined || reason === '' ? null : String(reason)
		},
		/** A partial mount never counts as live: advertising the notice to an agent that is missing one tool would send the model to a tool that is not there. */
		isLiveFor(agent) {
			if (total === 0) return false
			if (globalMounted.size === total) return true
			const key = agentKeyOf(agent)
			if (key === null) return false
			const mounted = agentMounted.get(key)
			return mounted !== undefined && mounted.size === total
		},
		snapshot() {
			const okCount = globalMounted.size
			return {
				live: total > 0 && okCount === total,
				okCount,
				total,
				globalError,
				failures: Object.fromEntries(failures),
			}
		},
	}
}

/** Build the 5 `mind_*` tool registrations without touching any host scope. */
export function createModelToolRegistrations(deps) {
	const {
		defineTool,
		memoryEnabled,
		memoryWriteEnabled = memoryEnabled,
		sessionWriteAllowed = () => true,
		projectRootForSession,
		getStore,
		embedQuery,
		getMinSimilarity = () => MIN_VECTOR_SIMILARITY,
		onIdentitySaved,
		recentTurnRawIdsForSession,
		onMemoryRetired,
		onSemanticWrite,
		onAuxDirty,
		budgetConfig,
		observabilityHome,
		dedupeIdenticalSearch = true,
	} = deps

	const lastSearchBySession = new Map()
	let noteWriteVersion = 0

	const defineMemoryTool = (definition, isWrite, gateOptions) =>
		defineTool(
			gateMemoryWrite(
				definition,
				memoryEnabled,
				isWrite,
				(exec, args) => {
					if (memoryWriteEnabled() === false && args?.user_requested !== true) {
						return {
							ok: false,
							code: 'memory_auto_record_off',
							message: '自动记录已关闭；仅当用户明确要求（user_requested=true）时模型才可写入，你仍可在工作台手动编辑。',
						}
					}
					const agentObj = exec?.agent ?? null
					const sessionObj = exec?.agent?.session ?? exec?.session
					const sessionId = typeof sessionObj?.id === 'string' ? sessionObj.id : ''
					if ((sessionId !== '' || agentObj !== null) && sessionWriteAllowed(sessionId, sessionObj, args, agentObj) === false) {
						return {
							ok: false,
							code: 'session_read_only',
							message: '当前会话处于只读或暂停模式，模型不能写入记忆。',
						}
					}
					return null
				},
				gateOptions,
			),
		)
	/** Any of the four write shapes counts as a write, so the switch can gate them too. */
	const isWrite = (args) => {
		const a = args ?? {}
		return (
			(a.text !== undefined && a.text !== null) ||
			(a.old_text !== undefined && a.old_text !== null) ||
			(a.new_text !== undefined && a.new_text !== null) ||
			(a.append !== undefined && a.append !== null) ||
			(a.upsert_key !== undefined && a.upsert_key !== null) ||
			(a.value !== undefined && a.value !== null)
		)
	}

	const DAY_MS = 86_400_000

	const pad2 = (n) => String(n).padStart(2, '0')
	/** `YYYY-MM-DD HH:mm` in local time, or null when the row carries no timestamp. */
	const formatRowDate = (ts) => {
		if (!Number.isFinite(ts)) return null
		const d = new Date(ts)
		return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes())
	}
	const SEARCH_ROW_TEXT_MAX_CHARS = 900
	const SEARCH_ROW_TEXT_HEAD_CHARS = 600
	const SEARCH_ROW_TEXT_TAIL_CHARS = 300
	const clipSearchRowText = (text) => {
		const chars = Array.from(String(text ?? ''))
		if (chars.length <= SEARCH_ROW_TEXT_MAX_CHARS) {
			return { text: chars.join(''), truncated: false, chars: chars.length }
		}
		const omitted = chars.length - SEARCH_ROW_TEXT_HEAD_CHARS - SEARCH_ROW_TEXT_TAIL_CHARS
		const marker = '\n…（中间省略 ' + omitted + ' 字）…\n'
		return {
			text:
				chars.slice(0, SEARCH_ROW_TEXT_HEAD_CHARS).join('') +
				marker +
				chars.slice(chars.length - SEARCH_ROW_TEXT_TAIL_CHARS).join(''),
			truncated: true,
			chars: chars.length,
		}
	}
	const searchRowOf = (row) => {
		const clipped = clipSearchRowText(row.text)
		const out = {
			id: row.id,
			role: row.role,
			text: clipped.text,
			ts: Number.isFinite(row.ts) ? row.ts : null,
			date: formatRowDate(row.ts),
		}
		if (clipped.truncated) {
			out.textTruncated = true
			out.textChars = clipped.chars
		}
		if (
			typeof row.matchedExcerpt === 'string' &&
			row.matchedExcerpt !== '' &&
			(row.matchedExcerpt !== row.text || Number.isInteger(row.matchedChunkIdx))
		) {
			out.matchedExcerpt = row.matchedExcerpt
		}
		if (Number.isInteger(row.matchedChunkIdx)) {
			out.matchedChunkIdx = row.matchedChunkIdx
		}
		if (row.sessionId !== undefined || row.seq !== undefined) {
			rowOrigins.set(out, { sessionId: row.sessionId ?? null, seq: row.seq })
		}
		return out
	}

	const snapshotActiveScopeFacts = (store, scopeKind, scopeKey) => {
		if (typeof onMemoryRetired !== 'function' || !store?.db) return []
		try {
			return store.db
				.prepare('SELECT id, summary FROM mem_fact WHERE scope_kind = ? AND scope_key = ? AND valid_to IS NULL')
				.all(scopeKind, scopeKey)
		} catch {
			return []
		}
	}

	const notifyRetiredScopeFacts = (store, beforeFacts, reason) => {
		if (typeof onMemoryRetired !== 'function' || !store?.db || !Array.isArray(beforeFacts) || beforeFacts.length === 0) return
		try {
			const ids = beforeFacts.map((f) => f.id)
			const retiredRows = store.db
				.prepare('SELECT id, summary FROM mem_fact WHERE valid_to IS NOT NULL AND id IN (SELECT value FROM json_each(?))')
				.all(JSON.stringify(ids))
			if (retiredRows.length === 0) return
			onMemoryRetired({
				factIds: retiredRows.map((r) => r.id),
				labels: retiredRows.map((r) => r.summary),
				items: retiredRows.map((r) => ({ ref: 'fact:' + r.id, id: r.id, summary: r.summary, reason })),
			})
		} catch {
			// Best-effort obsolete notification.
		}
	}

	/** How much of one neighbouring turn is kept beside a hit. */
	const NEIGHBOR_MAX_CHARS = 600
	const NEIGHBOR_USER_NEXT_MAX_CHARS = 1000

	const clipNeighbor = (text, maxChars = NEIGHBOR_MAX_CHARS) => {
		const chars = Array.from(String(text ?? ''))
		if (chars.length > maxChars) {
			return { text: chars.slice(0, maxChars).join(''), truncated: true }
		}
		return { text: chars.join(''), truncated: false }
	}

	/** Attach the turn before and after each hit, from the hit's own session. */
	const withNeighbors = (store, rows, anchors, options = {}) => {
		const keptIds = new Set(rows.map((row) => row.id))
		const maxTs = Number.isFinite(options?.maxTs) ? options.maxTs : undefined
		return rows.map((row) => {
			const anchor = anchors.get(row.id)
			if (anchor === undefined) return row
			const neighborOpts = {
				...(maxTs !== undefined ? { maxTs } : {}),
				anchorRole: row.role,
			}
			const { prev, next } = store.getRawNeighbors(anchor.sessionId, anchor.seq, neighborOpts)
			const context = {}
			if (prev !== null && !keptIds.has(prev.id)) {
				const clipped = clipNeighbor(prev.text, NEIGHBOR_MAX_CHARS)
				context.prev = { role: prev.role, text: clipped.text }
			}
			if (next !== null && !keptIds.has(next.id)) {
				const nextLimit = next.role === 'user' ? NEIGHBOR_USER_NEXT_MAX_CHARS : NEIGHBOR_MAX_CHARS
				const clipped = clipNeighbor(next.text, nextLimit)
				context.next = { role: next.role, text: clipped.text }
				if (clipped.truncated) context.nextTruncated = true
			}
			if (Object.keys(context).length === 0) return row
			const nextObj = { ...row, context }
			const origin = rowOrigins.get(row)
			if (origin) rowOrigins.set(nextObj, origin)
			return nextObj
		})
	}

	const output = {
		schema: { type: 'json' },
		render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
	}

	const noteWriteOutput = {
		schema: output.schema,
		render: (_args, value) => {
			if (!value || value.ok !== true) {
				return [{ type: 'text', text: JSON.stringify(value) }]
			}
			if (value.wrote === true) {
				const compact = { ...value }
				if (compact.note && typeof compact.note === 'object') {
					const { text: _omitted, ...restNote } = compact.note
					compact.note = restNote
				}
				if (typeof compact.text === 'string') delete compact.text
				if ('_activityDiff' in compact) delete compact._activityDiff
				return [{ type: 'text', text: JSON.stringify(compact) }]
			}
			const fromNote = value.note !== null && typeof value.note === 'object' && typeof value.note.text === 'string'
			const body = fromNote ? value.note.text : (typeof value.text === 'string' ? value.text : '')
			const fileLabel =
				typeof value.file === 'string' && value.file !== ''
					? value.file
					: (value.topic ? 'topic:' + value.topic : 'memory')
			const metaParts = [fileLabel, Array.from(body).length + ' 字']
			if (value.note === null) metaParts.push('文件尚未创建')
			if (Array.isArray(value.topics) && value.topics.length > 0) {
				const names = value.topics.map((t) => t && t.topic).filter(Boolean).join('、')
				if (names) metaParts.push('专题：' + names)
			}
			if (Array.isArray(value.workspaces) && value.workspaces.length > 0) {
				const names = value.workspaces.map((w) => w && (w.workspaceName || w.scopeKey)).filter(Boolean).join('、')
				if (names) metaParts.push('工作区：' + names)
			}
			const head = '[memora 只读] ' + metaParts.join(' | ') + '\n---\n'
			const renderedBody = value.note === null ? '（目标文件不存在，写入后将自动创建）' : (body || '（空）')
			return [{ type: 'text', text: head + renderedBody }]
		},
	}

	const searchOutput = {
		schema: output.schema,
		render: renderSearchMarkdown,
	}

	const REASON_DESCRIPTION = '可选：6–12 字变更摘要（显示在动态流）。'

	/** Record one document-tool call in the activity stream. */
	const trackDocWrite = (result, args, target, fallbackTitle) => {
		if (!result || typeof result !== 'object') return
		const store = getStore()
		if (result.ok !== true || result.wrote !== true) {
			if (result.code === 'secret_refused') recordSecretBlocked(store, target, result.secret)
			return
		}
		const reason = typeof args?.reason === 'string' ? args.reason.trim() : ''
		const isUpsert = result.mode === 'upsert'
		const activityDiff = result._activityDiff && typeof result._activityDiff === 'object' ? result._activityDiff : null
		if ('_activityDiff' in result) delete result._activityDiff
		recordDocWrite(store, {
			actor: 'model',
			kind: 'doc_write',
			target,
			title: reason !== '' ? reason : fallbackTitle,
			subtitle: writeModeSubtitle(result.mode, args?.section, args?.upsert_key),
			mode: result.mode,
			file: result.file,
			scopeKey: result.scopeKey ?? '',
			section: args?.section,
			oldText: isUpsert ? (result.replacedLine ?? undefined) : args?.old_text,
			newText: isUpsert ? (result.replacedLine !== null ? result.writtenLine : undefined) : args?.new_text,
			appendText: isUpsert ? (result.replacedLine === null ? result.writtenLine : undefined) : args?.append,
			charCount: result.charCount,
			prevCharCount: result.prevCharCount,
			truncatedInPrompt: result.truncatedInPrompt,
			...(activityDiff ?? {}),
		})
	}

	const registrations = []
	const add = (toolName, factory, label) => {
		registrations.push([toolName, factory, label])
	}

	const REPLACE_PARAMS = {
		old_text: { type: 'string', description: '要替换的唯一原文片段。' },
		new_text: { type: 'string', description: '替换后的内容（空串=删除）。' },
	}

	const executeNoteWrite = ({ isProject, args, exec }) => {
		const session = exec?.agent?.session
		const root = isProject ? projectRootForSession(session) : null
		const projectScope = root ? scopeForRoot(root) : null
		const writing = isWrite(args)
		const store = writing ? getStore() : null
		const beforeFacts =
			writing && store && (!isProject || projectScope)
				? snapshotActiveScopeFacts(store, isProject ? SCOPE_PROJECT : SCOPE_PERSON, isProject ? projectScope.key : PERSON_SCOPE_KEY)
				: []
		const sourceRawIds =
			writing && typeof recentTurnRawIdsForSession === 'function' ? recentTurnRawIdsForSession(session?.id) : []
		const budgetLimit = resolveMemoryBudget(budgetConfig, {
			scopeKind: isProject ? SCOPE_PROJECT : SCOPE_PERSON,
			scopeKey: isProject ? projectScope?.key : undefined,
		})
		const opts = writing ? { store, sourceRawIds, budgetLimit } : { budgetLimit }
		const result = isProject
			? museWorkspaceMemoryTool(resolveSoulHome(), { projectRoot: root ?? '', scopeKey: projectScope?.key ?? '' }, args, opts)
			: museGlobalMemoryTool(resolveSoulHome(), args, opts)
		if (writing && store && result?.ok && result?.wrote) {
			notifyRetiredScopeFacts(store, beforeFacts, isProject ? '项目记忆已更新' : '全局记忆已更新')
		}
		const topic = typeof result?.topic === 'string' && result.topic !== '' ? result.topic : ''
		if (writing && result?.ok && result?.wrote && session?.id && typeof onSemanticWrite === 'function') {
			const writtenRefs = []
			if (topic !== '') {
				writtenRefs.push(isProject ? 'topic:workspace:' + topic : 'topic:global:' + topic)
			}
			for (const fid of Array.isArray(result.writtenFactIds) ? result.writtenFactIds : []) {
				if (typeof fid === 'string' && fid !== '') writtenRefs.push('fact:' + fid)
			}
			if (writtenRefs.length > 0) onSemanticWrite(session.id, writtenRefs)
		}
		if (writing && result?.ok && result?.wrote) {
			noteWriteVersion += 1
		}
		if (writing && result?.ok && result?.wrote && typeof onAuxDirty === 'function') {
			try {
				onAuxDirty()
			} catch {}
		}
		const target = isProject
			? (topic ? 'topic:ws:' + (projectScope?.key ?? '') + ':' + topic : 'ws:' + (projectScope?.key ?? ''))
			: (topic ? 'topic:global:' + topic : 'global-memory')
		const fallbackTitle = isProject
			? (topic ? '更新了本项目专题 ' + topic + '.md' : '更新了本项目 MEMORY.md')
			: (topic ? '更新了全局专题 ' + topic + '.md' : '更新了全体 MEMORY.md')
		trackDocWrite(result, args, target, fallbackTitle)
		return result
	}

	add(
		'mind_project_note_write',
		(tools) =>
			tools.register(
				defineMemoryTool(
					{
						name: 'mind_project_note_write',
						isConcurrencySafe: (args) => !isWrite(args),
						description:
							'读写本项目 MEMORY.md（L0 常驻：项目定位/当前高层状态/核心边界）或专题 topics/<topic>.md（长细节放此，顶部写 `> 适用范围：...` <=50字）。' +
							'不带写入参数=只读。禁写瞬时流水（commit hash/测试通过数/未 push/工作区干净）。' +
							'写入四选一：upsert_key+value+section（单槽首选）、old_text + new_text（原地替换）、append、text（仅大幅整理）。',
						parameters: {
							text: { type: 'string', description: '整篇覆写全文。' },
							...REPLACE_PARAMS,
							append: { type: 'string', description: '追加正文。' },
							upsert_key: { type: 'string', description: '单槽键名（1–80字，配合 section+value）。' },
							value: { type: 'string', description: '单槽新值（1–400字单行，配合 section+upsert_key）。' },
							section: { type: 'string', description: '目标小节标题（如「## 当前高层状态」）。' },
							topic: { type: 'string', description: '专题名（读写 topics/<topic>.md，不占常驻预算）。' },
							reason: { type: 'string', description: REASON_DESCRIPTION },
							user_requested: { type: 'boolean', description: '用户明确要求写入时置 true。' },
						},
						output: noteWriteOutput,
						async execute(args, exec) {
							return executeNoteWrite({ isProject: true, args, exec })
						},
					},
					isWrite,
				),
			),
		'dsh-memora: 项目记忆工具',
	)

	add(
		'mind_global_note_write',
		(tools) =>
			tools.register(
				defineMemoryTool(
					{
						name: 'mind_global_note_write',
						isConcurrencySafe: (args) => !isWrite(args),
						description:
							'读写全体 MEMORY.md（`## 关于你` 放个人偏好，`## 跨项目规则` 放跨项目约定；单项目写本项目记忆）或全局专题（顶部写 `> 适用范围：...` <=50字）。' +
							'不带写入参数=只读。禁写瞬时流水（commit hash/测试通过数/未 push/工作区干净）。' +
							'写入四选一：upsert_key+value+section、old_text + new_text、append、text。',
						parameters: {
							text: { type: 'string', description: '整篇覆写全文。' },
							...REPLACE_PARAMS,
							append: { type: 'string', description: '追加正文。' },
							upsert_key: { type: 'string', description: '单槽键名（1–80字，配合 section+value）。' },
							value: { type: 'string', description: '单槽新值（1–400字单行，配合 section+upsert_key）。' },
							section: { type: 'string', description: '目标小节标题（如「## 关于你」「## 跨项目规则」）。' },
							topic: { type: 'string', description: '专题名（读写 topics/<topic>.md，不占常驻预算）。' },
							reason: { type: 'string', description: REASON_DESCRIPTION },
							user_requested: { type: 'boolean', description: '用户明确要求写入时置 true。' },
						},
						output: noteWriteOutput,
						async execute(args, exec) {
							return executeNoteWrite({ isProject: false, args, exec })
						},
					},
					isWrite,
				),
			),
		'dsh-memora: 全体记忆工具',
	)

	add(
		'mind_identity_write',
		(tools) =>
			tools.register(
				defineMemoryTool({
					name: 'mind_identity_write',
					isConcurrencySafe: (args) => !isWrite(args),
					description:
						'读写 IDENTITY.md（名字/称呼/角色/风格）。仅用户明确要求时传 user_requested: true 写入（text 或 old_text+new_text）；不带写入参数=只读。',
					parameters: {
						text: { type: 'string', description: '整篇覆写全文。' },
						...REPLACE_PARAMS,
						user_requested: { type: 'boolean', description: '用户明确要求修改时置 true，否则拒绝。' },
						reason: { type: 'string', description: REASON_DESCRIPTION },
					},
					output: noteWriteOutput,
					async execute(args) {
						const result = museIdentityWriteTool(resolveSoulHome(), args, { onSaved: onIdentitySaved })
						trackDocWrite(result, args, 'identity', '更新了 IDENTITY.md')
						return result
					},
				}, isWrite),
			),
		'dsh-memora: 身份文件工具',
	)

	add(
		'mind_soul_write',
		(tools) =>
			tools.register(
				defineMemoryTool({
					name: 'mind_soul_write',
					isConcurrencySafe: (args) => !isWrite(args),
					description:
						'读写 SOUL.md（核心原则/边界/表达规范）。仅用户明确要求时传 user_requested: true 写入（text 或 old_text+new_text）；不带写入参数=只读。',
					parameters: {
						text: { type: 'string', description: '整篇覆写全文。' },
						...REPLACE_PARAMS,
						user_requested: { type: 'boolean', description: '用户明确要求修改时置 true，否则拒绝。' },
						reason: { type: 'string', description: REASON_DESCRIPTION },
					},
					output: noteWriteOutput,
					async execute(args) {
						const result = museSoulWriteTool(resolveSoulHome(), args, { onSaved: onIdentitySaved })
						trackDocWrite(result, args, 'soul', '更新了 SOUL.md')
						return result
					},
				}, isWrite),
			),
		'dsh-memora: 原则文件工具',
	)

	add(
		'mind_memory_search',
		(tools) =>
			tools.register(
				defineTool({
					name: 'mind_memory_search',
					isConcurrencySafe: () => true,
					timeoutMs: 15_000,
					description:
						'自动预召回不含历史对话原话与工程流水；本工具检索长期记忆、结论演进与原话（支持语义 hybrid、精确 exact、时点 as_of、演进链 include_history、anchor_raw_id 展开上下文）。' +
						'query 只写 2–4 个核心名词/实体，勿照抄整句。同一问题检索 1 次即可，无结果换更短核心词再试 1 次；不同独立问题可并行检索，30 秒内相同查询直接返回缓存结果。',
					parameters: {
						query: { type: 'string', description: '2–4 个核心关键词（与 anchor_raw_id 互斥；支持引号短语与 -排除词）。' },
						anchor_raw_id: { type: 'string', description: '按原话 ID 展开同会话上下文（与 query 互斥）。' },
						context_depth: { type: 'integer', description: '前后展开条数（1–8；查询默认 1，锚点默认 3）。' },
						limit: { type: 'integer', description: '返回条数（1–8，默认 6）。' },
						mode: { type: 'string', enum: ['auto', 'exact', 'hybrid'], description: 'auto（默认自动路由）、exact 或 hybrid。' },
						role: { type: 'string', enum: ['user', 'assistant'], description: '按原话角色过滤。' },
						scope: { type: 'string', enum: ['auto', 'all'], description: 'auto（当前工作区优先，默认）或 all（跨工作区）。' },
						days: { type: 'integer', description: '仅查最近 N 天（与 since 互斥）。' },
						since: { type: 'string', description: '起始时间（YYYY-MM-DD / ISO / ms）。' },
						until: { type: 'string', description: '截止时间（YYYY-MM-DD / ISO / ms）。' },
						as_of: { type: 'string', description: '回溯指定时点的事实快照（YYYY-MM-DD / ISO / ms）。' },
						include_history: { type: 'boolean', description: '包含已替代历史事实及演进链。' },
					},
					output: searchOutput,
					async execute(args, exec) {
						const startedAt = Date.now()
						const result = await (async () => {
						if (exec?.signal?.aborted) {
							return {
								ok: false,
								code: 'aborted',
								message: '检索已取消。',
							}
						}
						if (typeof memoryEnabled === 'function' && memoryEnabled() === false) {
							return {
								ok: false,
								code: 'memory_off',
								message: '记忆开关已关闭，未读取历史记忆。',
							}
						}
						const a = args ?? {}
						const session = exec?.agent?.session
						const query = typeof a.query === 'string' ? a.query.trim() : ''
						const anchorRawId = typeof a.anchor_raw_id === 'string' ? a.anchor_raw_id.trim() : ''
						const hasQuery = query !== ''
						const hasAnchor = anchorRawId !== ''
						if ((!hasQuery && !hasAnchor) || (hasQuery && hasAnchor)) {
							return {
								ok: false,
								code: 'invalid_arguments',
								message: 'query 与 anchor_raw_id 必须且只能传一个。',
								examples: [
									{ query: 'ECONNRESET_TIMEOUT', mode: 'exact' },
									{ anchor_raw_id: 'r_example123', context_depth: 3 },
								],
							}
						}
						const store = getStore()
						const root = projectRootForSession(session)
						const projectScope = root ? scopeForRoot(root) : null
						const wantAll = a.scope === 'all'
						const primaryScope = wantAll
							? ALL_SCOPE
							: (projectScope ?? { kind: SCOPE_PERSON, key: PERSON_SCOPE_KEY })

						// Validate context_depth (integer 1..8 when provided)
						let contextDepth = hasAnchor ? 3 : 1
						if (a.context_depth !== undefined && a.context_depth !== null) {
							if (!Number.isInteger(a.context_depth) || a.context_depth < 1 || a.context_depth > 8) {
								return {
									ok: false,
									code: 'invalid_arguments',
									message: 'context_depth 必须是 1 到 8 之间的整数。',
								}
							}
							contextDepth = a.context_depth
						}

						// --- ANCHOR CONTEXT MODE ---
						if (hasAnchor) {
							const disallowed = ['mode', 'since', 'until', 'days', 'as_of', 'role', 'include_history'].filter(
								(k) => a[k] !== undefined && a[k] !== null,
							)
							if (disallowed.length > 0) {
								return {
									ok: false,
									code: 'invalid_arguments',
									message: `锚点上下文模式不支持以下参数：${disallowed.join(', ')}`,
									examples: [{ anchor_raw_id: anchorRawId, context_depth: 3, scope: 'auto' }],
								}
							}
							const sessionId = typeof session?.id === 'string' ? session.id : ''
							const anchorCacheKey =
								dedupeIdenticalSearch && sessionId !== ''
									? sessionId +
										'\0' +
										JSON.stringify({
											anchor: anchorRawId,
											scope: wantAll ? 'all' : (projectScope?.key ?? 'person'),
											contextDepth,
											rawRev: typeof store.getRawListRevision === 'function' ? store.getRawListRevision() : '0',
										})
									: null
							if (anchorCacheKey !== null) {
								const prev = lastSearchBySession.get(anchorCacheKey)
								if (prev && prev.payload && Date.now() - prev.at <= DUPLICATE_SEARCH_WINDOW_MS) {
									return { ...prev.payload, cached: true }
								}
							}
							const resolved = store.resolveRawAnchorContext({
								anchorId: anchorRawId,
								depth: contextDepth,
								scope: primaryScope,
								includePerson: true,
							})
							if (!resolved.ok) return resolved
							const anchorPayload = {
								ok: true,
								mode: 'anchor_context',
								anchor: searchRowOf(resolved.anchor),
								before: resolved.before.map(searchRowOf),
								after: resolved.after.map(searchRowOf),
								filters: { scope: wantAll ? 'all' : 'auto', contextDepth },
							}
							if (anchorCacheKey !== null) {
								lastSearchBySession.delete(anchorCacheKey)
								lastSearchBySession.set(anchorCacheKey, { payload: anchorPayload, at: Date.now() })
								while (lastSearchBySession.size > 200) {
									const oldest = lastSearchBySession.keys().next().value
									if (oldest === undefined) break
									lastSearchBySession.delete(oldest)
								}
							}
							return anchorPayload
						}

						const modeArg = typeof a.mode === 'string' && a.mode.trim() !== '' ? a.mode.trim() : undefined
						if (modeArg !== undefined && modeArg !== 'auto' && modeArg !== 'exact' && modeArg !== 'hybrid') {
							return { ok: false, code: 'invalid_arguments', message: 'mode 仅支持 exact、hybrid 或 auto。' }
						}
						const role = typeof a.role === 'string' && a.role.trim() !== '' ? a.role.trim() : undefined
						if (role !== undefined && role !== 'user' && role !== 'assistant') {
							return { ok: false, code: 'invalid_arguments', message: 'role 仅支持 user 或 assistant。' }
						}
						const daysRaw = a.days
						const hasDays = daysRaw !== undefined && daysRaw !== null
						const days = Number.isInteger(daysRaw) ? daysRaw : Number.parseInt(String(daysRaw ?? ''), 10)
						if (hasDays && (!Number.isInteger(days) || days <= 0)) {
							return { ok: false, code: 'invalid_days', message: 'days 必须是正整数（表示最近多少天）。' }
						}
						const hasSince = a.since !== undefined && a.since !== null && String(a.since).trim() !== ''
						if (hasDays && hasSince) {
							return { ok: false, code: 'invalid_time_range', message: 'days 与 since 不能同时传入。' }
						}
						let sinceTs = hasDays ? Date.now() - days * DAY_MS : null
						if (hasSince) {
							const parsedSince = parseTimeBound(a.since, 'start')
							if (!parsedSince.ok) return parsedSince
							sinceTs = parsedSince.ts
						}
						let untilTs = null
						if (a.until !== undefined && a.until !== null && String(a.until).trim() !== '') {
							const parsedUntil = parseTimeBound(a.until, 'end')
							if (!parsedUntil.ok) return parsedUntil
							untilTs = parsedUntil.ts
						}
						let asOfTs = null
						if (a.as_of !== undefined && a.as_of !== null && String(a.as_of).trim() !== '') {
							const parsedAsOf = parseTimeBound(a.as_of, 'end')
							if (!parsedAsOf.ok) return parsedAsOf
							asOfTs = parsedAsOf.ts
						}
						if (sinceTs !== null && untilTs !== null && sinceTs > untilTs) {
							return { ok: false, code: 'invalid_time_range', message: '时间范围非法：要求 since <= until。' }
						}
						if (untilTs !== null && asOfTs !== null && untilTs > asOfTs) {
							return { ok: false, code: 'invalid_time_range', message: '时间范围非法：要求 until <= as_of。' }
						}
						if (sinceTs !== null && asOfTs !== null && sinceTs > asOfTs) {
							return { ok: false, code: 'invalid_time_range', message: '时间范围非法：要求 since <= as_of。' }
						}
						const effectiveUntil = untilTs ?? asOfTs ?? null
						const includeHistory = a.include_history === true
						const activeMinSim = (() => {
							try {
								const v = typeof getMinSimilarity === 'function' ? getMinSimilarity() : MIN_VECTOR_SIMILARITY
								return Number.isFinite(v) ? v : MIN_VECTOR_SIMILARITY
							} catch {
								return MIN_VECTOR_SIMILARITY
							}
						})()
						const limit =
							a.limit !== undefined && a.limit !== null && Number.isFinite(Number(a.limit))
								? Math.max(1, Math.min(8, Math.floor(Number(a.limit))))
								: 6
						const sessionId = typeof session?.id === 'string' ? session.id : ''
						const buildSearchCacheKey = () =>
							dedupeIdenticalSearch && sessionId !== ''
								? sessionId +
									'\0' +
									JSON.stringify({
										q: query,
										anchor: null,
										mode: modeArg ?? 'auto',
										role: role ?? null,
										scope: wantAll ? 'all' : (projectScope?.key ?? 'person'),
										days: hasDays ? days : null,
										since: hasDays ? null : sinceTs,
										until: effectiveUntil,
										asOf: asOfTs,
										includeHistory,
										contextDepth,
										limit,
										minSim: activeMinSim,
										noteRev: noteWriteVersion,
										factRev: typeof store.getFactRevision === 'function' ? store.getFactRevision() : '0',
										rawRev: typeof store.getRawListRevision === 'function' ? store.getRawListRevision() : '0',
										digestRev: typeof store.getDigestRevision === 'function' ? store.getDigestRevision() : '0',
									})
								: null
						const searchCacheKey = buildSearchCacheKey()
						if (searchCacheKey !== null) {
							const prev = lastSearchBySession.get(searchCacheKey)
							if (prev && prev.payload && Date.now() - prev.at <= DUPLICATE_SEARCH_WINDOW_MS) {
								return { ...prev.payload, cached: true }
							}
						}
						const queryVector =
							typeof embedQuery === 'function'
								? await (exec?.signal ? embedQuery(query, { signal: exec.signal }) : embedQuery(query)).catch(() => null)
								: null
						if (exec?.signal?.aborted) {
							return {
								ok: false,
								code: 'aborted',
								message: '检索已取消。',
							}
						}

						const result = searchRaws(store, {
							query,
							mode: modeArg,
							role,
							scope: primaryScope,
							includePerson: true,
							since: sinceTs ?? undefined,
							until: effectiveUntil ?? undefined,
							queryVector,
							minSimilarity: activeMinSim,
							limit,
						})
						if (result.invalidQuery) {
							return { ok: false, code: result.invalidQuery.code, message: result.invalidQuery.message }
						}
						const rows = []
						const anchors = new Map()
						const pushRow = (row) => {
							if (rows.some((item) => item.id === row.id)) return
							rows.push(searchRowOf(row))
							anchors.set(row.id, { sessionId: row.sessionId, seq: row.seq })
						}
						result.rows.forEach(pushRow)
						let fallbackScope = null
						if (!wantAll && projectScope && rows.length === 0) {
							const globalRes = searchRaws(store, {
								query,
								mode: modeArg,
								role,
								scope: undefined,
								includePerson: true,
								since: sinceTs ?? undefined,
								until: effectiveUntil ?? undefined,
								queryVector,
								minSimilarity: activeMinSim,
								limit,
							})
							for (const row of globalRes.rows) {
								pushRow(row)
								fallbackScope = 'all'
							}
						}
						const effectiveScope = wantAll || fallbackScope === 'all' ? ALL_SCOPE : primaryScope
						const kept = rows.slice(0, limit)
						const maxTsOpt = effectiveUntil !== null ? { maxTs: effectiveUntil } : undefined
						let answered = kept
						let contextSpans = null
						let contextTruncated = false
						if (contextDepth === 1) {
							answered = withNeighbors(store, kept, anchors, maxTsOpt)
						} else if (typeof store.getRawContextWindow === 'function') {
							const windows = []
							for (const row of kept) {
								const anchor = anchors.get(row.id)
								if (!anchor) continue
								const toSpanRow = (rawRow) => {
									const out = searchRowOf(rawRow)
									out.sessionId = rawRow.sessionId ?? anchor.sessionId
									out.seq = rawRow.seq
									return out
								}
								const anchorOut = Object.assign({}, row, { sessionId: anchor.sessionId, seq: anchor.seq })
								const win = store.getRawContextWindow({
									sessionId: anchor.sessionId,
									seq: anchor.seq,
									depthBefore: contextDepth,
									depthAfter: contextDepth,
									scope: effectiveScope,
									includePerson: true,
									maxTs: effectiveUntil ?? undefined,
								})
								windows.push({
									sessionId: anchor.sessionId,
									rows: [...win.before.map(toSpanRow), anchorOut, ...win.after.map(toSpanRow)],
								})
							}
							const merged = mergeContextWindows(windows, { maxTotalRows: 24 })
							contextSpans = merged.spans
							contextTruncated = merged.truncated
						}
						const home = resolveSoulHome()
						const notesSkippedReason =
							asOfTs !== null ? 'as_of_active' : (sinceTs !== null || effectiveUntil !== null ? 'time_range_active' : null)
						const notes =
							sinceTs === null && effectiveUntil === null && asOfTs === null
								? searchMuseNotes(home, {
										query,
										scopeKey: projectScope?.key,
										allWorkspaces: wantAll || fallbackScope === 'all',
										minScore: 1.2,
										limit: 4,
									})
								: []
						const rawDigests =
							typeof store.searchToolDigests === 'function'
								? store.searchToolDigests({
										query,
										scope: effectiveScope,
										includePerson: true,
										since: sinceTs ?? undefined,
										until: effectiveUntil ?? undefined,
										limit: 3,
									})
								: []
						const belongsToProject = (d) => Boolean(projectScope?.key && d && d.scopeKey === projectScope.key)
						const driftPaths = new Set()
						for (const d of rawDigests) {
							if (!belongsToProject(d)) continue
							const blobs = d.meta?.fileBlobs
							if (blobs && typeof blobs === 'object' && !Array.isArray(blobs)) {
								for (const p of Object.keys(blobs)) driftPaths.add(p)
							}
						}
						const currentWorkingBlobs =
							root && driftPaths.size > 0
								? captureGitFileBlobs(root, [...driftPaths], { maxFiles: Math.max(12, driftPaths.size) })
								: {}
						const digests = rawDigests.map((d) => {
							const drift = belongsToProject(d) ? computeCodeDrift(d, currentWorkingBlobs) : { drifted: null, changedFiles: [] }
							return {
								id: d.id,
								summary: d.summary,
								entities: d.entities,
								status: d.status ?? null,
								taskHint: d.taskHint ?? null,
								meta: d.meta ?? null,
								sourceRawIds: d.sourceRawIds ?? [],
								episodeId: d.episodeId ?? null,
								supersededBy: d.supersededBy ?? null,
								supersessionReason: d.supersessionReason ?? null,
								codeDrifted: drift.drifted,
								...(drift.drifted === true && drift.changedFiles.length > 0 ? { changedFiles: drift.changedFiles.slice(0, 2) } : {}),
								...(Array.isArray(d.meta?.fixPairs) && d.meta.fixPairs.length > 0 ? { fixPairs: d.meta.fixPairs } : {}),
								gitBranch: d.gitBranch ?? null,
								gitHead: d.gitHead ?? null,
								resolution: d.meta?.resolution ?? null,
								ts: d.ts,
								date: formatRowDate(d.ts),
							}
						})
						const factIncludeHistory = includeHistory && asOfTs === null
						const facts =
							typeof store.searchFacts === 'function'
								? store
										.searchFacts({
											query,
											scope: effectiveScope,
											includePerson: true,
											atTs: asOfTs ?? undefined,
											includeHistory: factIncludeHistory,
											limit: 4,
										})
										.map((f) => ({
											id: f.id,
											scopeKind: f.scopeKind,
											scopeKey: f.scopeKey,
											subject: f.subject,
											predicate: f.predicate,
											object: f.object,
											summary: f.summary,
											validFrom: f.validFrom,
											validTo: f.validTo ?? null,
											date: formatRowDate(f.validFrom),
											active: f.active,
											...(f.dateAnchor ? { dateAnchor: f.dateAnchor } : {}),
										}))
								: []

						const hasQueryVec =
							ArrayBuffer.isView(queryVector) || (Array.isArray(queryVector) && queryVector.length > 0)
						if (hasQueryVec && typeof store.searchAuxByVector === 'function') {
							try {
								const auxHits = store.searchAuxByVector({
									vector: queryVector,
									scope: effectiveScope,
									refTypes: sinceTs !== null || effectiveUntil !== null || asOfTs !== null ? ['fact', 'digest'] : ['fact', 'digest', 'topic'],
									limit: 12,
									minScore: activeMinSim,
									includePerson: true,
									atTs: asOfTs ?? undefined,
									includeHistory: factIncludeHistory,
								})
								for (const hit of auxHits) {
									if (hit.refType === 'fact' && facts.length < 6 && !facts.some((f) => f.id === hit.refId) && store.db) {
										const row = store.db
											.prepare(
												'SELECT id, scope_kind AS scopeKind, scope_key AS scopeKey, subject, predicate, object, summary, valid_from AS validFrom, valid_to AS validTo, event_ts AS eventTs FROM mem_fact WHERE id = ?',
											)
											.get(hit.refId)
										if (row) {
											const validAtAsOf =
												asOfTs === null
													? factIncludeHistory || row.validTo === null
													: Number(row.validFrom) <= asOfTs && (row.validTo === null || Number(row.validTo) > asOfTs)
											if (validAtAsOf) {
												const dateAnchor = extractRelativeDateAnchor(row.summary || row.object, Number.isFinite(row.eventTs) && row.eventTs > 0 ? row.eventTs : row.validFrom)
												facts.push({
													id: row.id,
													scopeKind: row.scopeKind,
													scopeKey: row.scopeKey,
													subject: row.subject,
													predicate: row.predicate,
													object: row.object,
													summary: row.summary,
													validFrom: row.validFrom,
													validTo: row.validTo ?? null,
													date: formatRowDate(row.validFrom),
													active: row.validTo === null,
													similarity: hit.similarity,
													...(dateAnchor ? { dateAnchor } : {}),
												})
											}
										}
									} else if (
										hit.refType === 'digest' &&
										digests.length < 4 &&
										!digests.some((d) => d.id === hit.refId) &&
										store.db
									) {
										const decoded = typeof store.getToolDigest === 'function' ? store.getToolDigest(hit.refId) : null
										const row =
											decoded && decoded.deletedAt == null && decoded.retiredAt == null ? decoded : null
										const inSince = sinceTs === null || (Number.isFinite(row?.ts) && row.ts >= sinceTs)
										const inUntil = effectiveUntil === null || (Number.isFinite(row?.ts) && row.ts <= effectiveUntil)
										if (row && inSince && inUntil) {
											const rowInProject = Boolean(projectScope?.key && row.scopeKey === projectScope.key)
											const rowBlobs = rowInProject ? row.meta?.fileBlobs : null
											const rowPaths =
												rowBlobs && typeof rowBlobs === 'object' && !Array.isArray(rowBlobs)
													? Object.keys(rowBlobs)
													: []
											const rowWorkingBlobs =
												root && rowPaths.length > 0
													? captureGitFileBlobs(root, rowPaths, { maxFiles: Math.max(12, rowPaths.length) })
													: {}
											const drift = rowInProject ? computeCodeDrift(row, rowWorkingBlobs) : { drifted: null, changedFiles: [] }
											digests.push({
												id: row.id,
												summary: row.summary,
												entities: row.entities ?? [],
												status: row.status ?? null,
												taskHint: row.taskHint ?? null,
												meta: row.meta ?? null,
												sourceRawIds: row.sourceRawIds ?? [],
												codeDrifted: drift.drifted,
												...(drift.drifted === true && drift.changedFiles.length > 0
													? { changedFiles: drift.changedFiles.slice(0, 2) }
													: {}),
												...(Array.isArray(row.meta?.fixPairs) && row.meta.fixPairs.length > 0
													? { fixPairs: row.meta.fixPairs }
													: {}),
												ts: row.ts,
												date: formatRowDate(row.ts),
												similarity: hit.similarity,
											})
										}
									} else if (hit.refType === 'topic' && sinceTs === null && effectiveUntil === null && asOfTs === null && notes.length < 4) {
										const parsed = parseTopicAuxRef(hit.refId)
										if (!parsed) continue
										const already = notes.some(
											(n) =>
												n.topic === parsed.topic &&
												(n.scope ?? 'global') === parsed.scope &&
												(n.scopeKey ?? '') === (parsed.scopeKey ?? ''),
										)
										if (already) continue
										const loc = resolveTopicLocation(
											home,
											parsed.scope === 'workspace'
												? { scopeKey: parsed.scopeKey, topic: parsed.topic }
												: { topic: parsed.topic },
										)
										const file = loc ? readMuseFile(loc.path) : null
										if (file && file.exists) {
											const sec = resolveTopicSectionContent(file.content, parsed.sectionIndex, parsed.windowIndex ?? null)
											notes.push({
												scope: parsed.scope,
												...(parsed.scopeKey ? { scopeKey: parsed.scopeKey } : {}),
												topic: parsed.topic,
												...(sec.heading ? { heading: sec.heading } : {}),
												text: sec.fullText.slice(0, 400),
												updatedAt: file.updatedAt,
												similarity: hit.similarity,
											})
										}
									}
								}
							} catch {
								// Best-effort aux vector enrichment.
							}
						}

						if (includeHistory && facts.length > 0 && typeof store.getFactHistory === 'function') {
							const chainCache = new Map()
							for (const f of facts) {
								const sk = f.scopeKind ?? SCOPE_PERSON
								const sv = sk === SCOPE_PROJECT ? (f.scopeKey ?? '') : PERSON_SCOPE_KEY
								const cacheKey = `${sk}\0${sv}\0${String(f.subject).toLowerCase()}\0${String(f.predicate).toLowerCase()}`
								let chain = chainCache.get(cacheKey)
								if (chain === undefined) {
									try {
										chain = store
											.getFactHistory({ subject: f.subject, predicate: f.predicate, scope: { kind: sk, key: sv } })
											.filter((h) => asOfTs === null || Number(h.validFrom) <= asOfTs)
											.map((h) => ({
												id: h.id,
												object: h.object,
												summary: h.summary,
												validFrom: h.validFrom,
												validTo: h.validTo ?? null,
												active: h.validTo === null,
											}))
									} catch {
										chain = []
									}
									chainCache.set(cacheKey, chain)
								}
								f.history = chain
							}
						}

						if (typeof store.recordTopicHit === 'function') {
							const countedTopics = new Set()
							for (const note of notes) {
								if (!note?.topic) continue
								const scopeKey = note.scope === 'workspace' ? (note.scopeKey ?? projectScope?.key ?? '') : 'person'
								const key = scopeKey + '\0' + note.topic
								if (countedTopics.has(key)) continue
								countedTopics.add(key)
								try {
									store.recordTopicHit({ scopeKey, topic: note.topic })
								} catch {
									// Best-effort topic heat tracking.
								}
							}
						}

						const totalHits = kept.length + notes.length + digests.length + facts.length
						if (kept.length > 0 && typeof store.touchRawUsage === 'function') {
							try {
								store.touchRawUsage(kept.map((r) => r.id))
							} catch {
								// Best-effort usage renewal.
							}
						}

						const filters = {
							mode: modeArg ?? 'auto',
							effectiveMode: result.effectiveMode ?? 'hybrid',
							autoRoutedExact: result.autoRoutedExact === true,
							role: role ?? null,
							scope: wantAll ? 'all' : (fallbackScope ?? 'auto'),
							since: sinceTs,
							until: effectiveUntil,
							asOf: asOfTs,
							includeHistory,
							contextDepth,
							contextBounds: { minTs: null, maxTs: effectiveUntil },
						}

						try {
							store.recordActivity({
								actor: 'model',
								kind: 'search',
								title: '检索原话「' + query + '」',
								subtitle:
									'命中 ' + totalHits + ' 条' + (!hasDays ? '' : ' · 最近 ' + days + ' 天'),
								target: '',
								detail: {
									query,
									scope: wantAll ? 'all' : 'auto',
									days: hasDays ? days : null,
									hits: totalHits,
									rows: kept.slice(0, 5).map((row) => ({
										id: row.id,
										role: row.role,
										text: String(row.text ?? '').slice(0, 160),
										date: row.date,
									})),
								},
							})
						} catch {
							// The stream is best-effort; the search result still answers.
						}

						if (totalHits === 0) {
							return {
								ok: true,
								query,
								hits: 0,
								filters,
								...(notesSkippedReason ? { notesSkippedReason } : {}),
								message: sinceTs === null ? '原话库里没找到相关记录。' : '指定时间范围内没找到相关原话。',
								hint: '可尝试换用更短的核心名词或实体词重试。',
							}
						}
						const payload = {
							ok: true,
							query,
							hits: totalHits,
							filters,
							...(fallbackScope ? { fallbackScope } : {}),
							...(notesSkippedReason ? { notesSkippedReason } : {}),
							rows: answered,
							...(contextSpans !== null ? { contextSpans, contextTruncated } : {}),
							...(notes.length > 0 ? { notes } : {}),
							...(facts.length > 0 ? { facts } : {}),
							...(digests.length > 0 ? { digests } : {}),
						}
						if (searchCacheKey !== null && totalHits > 0) {
							const postSearchCacheKey = buildSearchCacheKey() ?? searchCacheKey
							lastSearchBySession.delete(postSearchCacheKey)
							lastSearchBySession.set(postSearchCacheKey, { payload, at: Date.now() })
							while (lastSearchBySession.size > 200) {
								const oldest = lastSearchBySession.keys().next().value
								if (oldest === undefined) break
								lastSearchBySession.delete(oldest)
							}
						}
						return payload
						})()
						if (result && result.ok === true) {
							try {
								const durationMs = Math.max(0, Date.now() - startedAt)
								const a = args ?? {}
								let obsTarget = null
								if (observabilityHome !== undefined) {
									obsTarget = { home: observabilityHome }
								} else {
									const store = getStore()
									const dbPath = typeof store?.db?.location === 'function' ? store.db.location() : null
									if (typeof dbPath === 'string' && dbPath !== '' && dbPath !== ':memory:') {
										obsTarget = { mindDir: dirname(dbPath) }
									}
								}
								if (obsTarget !== null) {
									recordMemorySearchEvent(
										{
											sessionId: exec?.agent?.session?.id ?? exec?.session?.id ?? '',
											mode: typeof a.mode === 'string' && a.mode.trim() !== '' ? a.mode.trim() : 'hybrid',
											isAnchor: typeof a.anchor_raw_id === 'string' && a.anchor_raw_id.trim() !== '',
											hits: Number.isFinite(result.hits)
												? result.hits
												: result.mode === 'anchor_context'
													? 1 + (Array.isArray(result.before) ? result.before.length : 0) + (Array.isArray(result.after) ? result.after.length : 0)
													: Array.isArray(result.rows)
														? result.rows.length
														: 0,
											durationMs,
										},
										obsTarget,
									)
								}
							} catch {
								// Observability is strictly best-effort and must never affect search results.
							}
						}
						return result
					},
				}),
			),
		'dsh-memora: 原话检索工具',
	)

	add(
		'mind_memory_manage',
		(tools) =>
			tools.register(
				defineMemoryTool(
					{
						name: 'mind_memory_manage',
						description:
							'管理本地记忆（原话/工程摘要/结论）。删除、清理、恢复或标记过时须用户明确要求并传 user_requested: true；已核实与现状冲突的旧结论可直接调 retract_fact(conflict_verified:true, ids, reason)。' +
							'query 命中 >10 条未传 confirm_batch:true 时仅预览；purge_trash 自动保护被现行结论引用的原话。',
						parameters: {
							action: {
								type: 'string',
								required: true,
								enum: ['trash_raw', 'retire_raw', 'restore_raw', 'purge_trash', 'trash_digest', 'retire_digest', 'retract_fact'],
								description: '管理动作。',
							},
							user_requested: { type: 'boolean', description: '用户明确要求时置 true。' },
							conflict_verified: { type: 'boolean', description: '仅 retract_fact：已核实与现状冲突时置 true（须配 ids+reason）。' },
							ids: { type: 'array', items: { type: 'string' }, description: '目标记录 ID 列表。' },
							query: { type: 'string', description: '按关键词匹配（无 ids 时用，最多 50 条）。' },
							scope: { type: 'string', enum: ['project', 'global', 'all'], description: '范围（默认 all）。' },
							days: { type: 'number', description: '仅匹配最近 N 天。' },
							role: { type: 'string', enum: ['user', 'assistant'], description: '按原话角色过滤。' },
							dry_run: { type: 'boolean', description: '仅预览不执行。' },
							confirm_batch: { type: 'boolean', description: '确认 >10 条批量操作。' },
							force_cited: { type: 'boolean', description: 'purge_trash 默认 true：解除工程摘要引用，保留现行结论引用。' },
							reason: { type: 'string', description: '简短审计说明。' },
						},
						output,
						async execute(args, exec) {
							const a = args !== null && typeof args === 'object' ? args : {}
							const isVerifiedConflictRetract =
								a.action === 'retract_fact' &&
								a.conflict_verified === true &&
								Array.isArray(a.ids) &&
								a.ids.some((id) => typeof id === 'string' && id.trim() !== '') &&
								typeof a.reason === 'string' &&
								a.reason.trim() !== ''
							if (a.user_requested !== true && !isVerifiedConflictRetract) {
								return {
									ok: false,
									code: 'user_requested_required',
									message:
										a.action === 'retract_fact' && a.conflict_verified === true
											? '冲突淘汰 retract_fact 必须同时提供明确的 ids 和 reason。'
											: '只有用户明确要求时才能清理或删除记忆：请传 user_requested: true。',
								}
							}
							const action = typeof a.action === 'string' ? a.action.trim() : ''
							const allowed = new Set(['trash_raw', 'retire_raw', 'restore_raw', 'purge_trash', 'trash_digest', 'retire_digest', 'retract_fact'])
							if (!allowed.has(action)) {
								return { ok: false, code: 'invalid_action', message: '未知的清理动作：' + (action || '（空）') + '。' }
							}
							const store = getStore()
							if (!store) return { ok: false, code: 'store_unavailable', message: '本地记忆库不可用。' }

							const scope = a.scope === 'project' || a.scope === 'global' ? a.scope : 'all'
							const session = exec?.agent?.session ?? exec?.session
							const projectRoot = projectRootForSession(session)
							if (scope === 'project' && !projectRoot) {
								return { ok: false, code: 'no_project', message: '当前会话不在项目工作区，无法按 project 范围操作。' }
							}
							const explicitIds = Array.isArray(a.ids)
								? [...new Set(a.ids.filter((id) => typeof id === 'string' && id.trim() !== '').map((id) => id.trim()))]
								: []
							const query = typeof a.query === 'string' ? a.query.trim() : ''
							let since = null
							if (a.days !== undefined && a.days !== null) {
								const days = Number(a.days)
								if (!Number.isFinite(days) || days <= 0) {
									return { ok: false, code: 'invalid_days', message: 'days 必须是正数。' }
								}
								since = Date.now() - days * DAY_MS
							}
							const isRawAction = action === 'trash_raw' || action === 'retire_raw' || action === 'restore_raw'
							let role = null
							if (isRawAction && a.role !== undefined && a.role !== null && a.role !== '') {
								if (a.role !== 'user' && a.role !== 'assistant') {
									return { ok: false, code: 'invalid_role', message: 'role 只能是 user 或 assistant。' }
								}
								role = a.role
							}
							if (action !== 'purge_trash' && explicitIds.length === 0 && query === '') {
								return { ok: false, code: 'missing_targets', message: '请提供 ids 或 query 指定要处理的记录。' }
							}

							const scopeFilter =
								scope === 'all'
									? null
									: scope === 'global'
										? { sql: 'scope_kind = ?', args: [SCOPE_PERSON] }
										: { sql: 'scope_kind = ? AND scope_key = ?', args: [SCOPE_PROJECT, scopeForRoot(projectRoot).key] }
							const likeWord = (word) => '%' + word.replace(/[\\%_]/g, '\\$&') + '%'
							const resolveByQuery = () => {
								const db = store.db
								if (!db) return []
								const words = query.split(/\s+/).filter(Boolean)
								const where = []
								const params = []
								if (isRawAction) {
									where.push(action === 'trash_raw' ? 'deleted_at IS NULL' : action === 'retire_raw' ? 'deleted_at IS NULL AND retired_at IS NULL' : '(deleted_at IS NOT NULL OR retired_at IS NOT NULL)')
									for (const word of words) {
										where.push("text LIKE ? ESCAPE '\\'")
										params.push(likeWord(word))
									}
									if (scopeFilter) {
										where.push(scopeFilter.sql)
										params.push(...scopeFilter.args)
									}
									if (since !== null) {
										where.push('ts >= ?')
										params.push(since)
									}
									if (role !== null) {
										where.push('role = ?')
										params.push(role)
									}
									return db
										.prepare('SELECT id, text AS preview, ts FROM raw WHERE ' + where.join(' AND ') + ' ORDER BY ts DESC, rowid DESC LIMIT ?')
										.all(...params, 50)
										.map((row) => ({ id: row.id, preview: String(row.preview ?? '').slice(0, 120), ts: row.ts }))
								}
								if (action === 'trash_digest' || action === 'retire_digest') {
									where.push(action === 'trash_digest' ? 'deleted_at IS NULL' : 'deleted_at IS NULL AND retired_at IS NULL')
									for (const word of words) {
										where.push("(COALESCE(summary, '') || ' ' || COALESCE(task_hint, '') || ' ' || COALESCE(entities, '')) LIKE ? ESCAPE '\\'")
										params.push(likeWord(word))
									}
									if (scopeFilter) {
										where.push(scopeFilter.sql)
										params.push(...scopeFilter.args)
									}
									if (since !== null) {
										where.push('ts >= ?')
										params.push(since)
									}
									return db
										.prepare('SELECT id, summary AS preview, ts FROM tool_digest WHERE ' + where.join(' AND ') + ' ORDER BY ts DESC, rowid DESC LIMIT ?')
										.all(...params, 50)
										.map((row) => ({ id: row.id, preview: String(row.preview ?? '').slice(0, 120), ts: row.ts }))
								}
								where.push('valid_to IS NULL')
								for (const word of words) {
									where.push("(COALESCE(summary, '') || ' ' || COALESCE(subject, '') || ' ' || COALESCE(predicate, '') || ' ' || COALESCE(object, '')) LIKE ? ESCAPE '\\'")
									params.push(likeWord(word))
								}
								if (scopeFilter) {
									where.push(scopeFilter.sql)
									params.push(...scopeFilter.args)
								}
								if (since !== null) {
									where.push('valid_from >= ?')
									params.push(since)
								}
								return db
									.prepare('SELECT id, summary AS preview, valid_from AS ts FROM mem_fact WHERE ' + where.join(' AND ') + ' ORDER BY valid_from DESC, rowid DESC LIMIT ?')
									.all(...params, 50)
									.map((row) => ({ id: row.id, preview: String(row.preview ?? '').slice(0, 120), ts: row.ts }))
							}

							let matched = []
							let autoDryRun = false
							if (action !== 'purge_trash') {
								if (explicitIds.length > 0) {
									if (scopeFilter !== null && store.db) {
										const table = isRawAction ? 'raw' : (action === 'trash_digest' || action === 'retire_digest' ? 'tool_digest' : 'mem_fact')
										const placeholders = explicitIds.map(() => '?').join(', ')
										const scopeRows = store.db
											.prepare('SELECT id, scope_kind AS scopeKind, scope_key AS scopeKey FROM ' + table + ' WHERE id IN (' + placeholders + ')')
											.all(...explicitIds)
										for (const sr of scopeRows) {
											const ok =
												scope === 'global'
													? sr.scopeKind === SCOPE_PERSON
													: sr.scopeKind === SCOPE_PROJECT && sr.scopeKey === scopeFilter.args[1]
											if (!ok) {
												return {
													ok: false,
													code: 'out_of_scope',
													message: '指定 ids 包含当前 project/global 范围之外的记录，已拒绝以防跨项目误删。',
												}
											}
										}
									}
									matched = explicitIds.map((id) => ({ id }))
								} else {
									matched = resolveByQuery()
									autoDryRun = matched.length > 10 && a.confirm_batch !== true
								}
							}
							const dryRun = a.dry_run === true || autoDryRun
							if (dryRun) {
								return {
									ok: true,
									action,
									dry_run: true,
									preview: true,
									matched: matched.length,
									ids: matched.map((item) => item.id),
									items: matched.slice(0, 10),
									...(autoDryRun ? { confirm_batch_required: true } : {}),
									message:
										'预览（dry_run）：匹配 ' + matched.length + ' 条记录，尚未执行任何更改。' +
										(autoDryRun ? '超过 10 条，如确认执行请传 confirm_batch: true。' : ''),
								}
							}

							const at = Date.now()
							const reason = typeof a.reason === 'string' ? a.reason.trim() : ''
							const auditReason = reason || '用户明确要求清理记忆'
							const affectedIds = []
							const affectedItems = []
							let counts = null
							if (action === 'trash_raw' || action === 'retire_raw') {
								for (const item of matched) {
									const before = typeof store.getRaw === 'function' ? store.getRaw(item.id, { includeDeleted: true }) : null
									const ok = action === 'trash_raw' ? store.softDeleteRaw(item.id, at) : store.retireRaw(item.id, at)
									if (ok) {
										affectedIds.push(item.id)
										affectedItems.push({ id: item.id, summary: String(before?.text ?? item.id).slice(0, 120) })
									}
								}
							} else if (action === 'restore_raw') {
								for (const item of matched) {
									let ok = false
									if (typeof store.restoreRaw === 'function' && store.restoreRaw(item.id)) ok = true
									if (typeof store.unretireRaw === 'function' && store.unretireRaw(item.id)) ok = true
									if (ok) affectedIds.push(item.id)
								}
							} else if (action === 'trash_digest' || action === 'retire_digest') {
								const method =
									action === 'trash_digest'
										? typeof store.softDeleteToolDigest === 'function'
											? store.softDeleteToolDigest
											: store.deleteToolDigest
										: store.retireToolDigest
								for (const item of matched) {
									const before = typeof store.getToolDigest === 'function' ? store.getToolDigest(item.id) : null
									const ok = typeof method === 'function' ? method.call(store, item.id, at) : false
									if (ok) {
										affectedIds.push(item.id)
										affectedItems.push({ id: item.id, summary: String(before?.summary ?? item.id).slice(0, 120) })
									}
								}
							} else if (action === 'retract_fact') {
								const home = resolveSoulHome()
								for (const item of matched) {
									const fact = store.retractFact(item.id, at)
									if (!fact) continue
									try {
										removeFactFromScopeDocs(home, fact)
									} catch {
										// Best-effort Markdown cleanup so syncDocumentLedger does not resurrect the retracted fact.
									}
									affectedIds.push(item.id)
									affectedItems.push({ id: item.id, summary: String(fact.summary ?? item.id).slice(0, 120) })
								}
								if (affectedIds.length > 0 && typeof onAuxDirty === 'function') {
									try {
										onAuxDirty()
									} catch {}
								}
							} else if (action === 'purge_trash') {
								let beforeTrashed = []
								try {
									if (store.db) beforeTrashed = store.db.prepare('SELECT id, text FROM raw WHERE deleted_at IS NOT NULL').all()
								} catch {}
								const res =
									typeof store.purgeDeletedRawsDetailed === 'function'
										? store.purgeDeletedRawsDetailed({ all: true, detachDigestRefs: a.force_cited !== false })
										: { removed: Number(store.purgeDeletedRaws({ all: true }) ?? 0), skippedCited: 0, detachedDigests: 0 }
								counts = {
									removed: Number(res?.removed ?? 0),
									skippedCited: Number(res?.skippedCited ?? 0),
									detachedDigests: Number(res?.detachedDigests ?? 0),
								}
								let remainingIds = null
								try {
									if (store.db) remainingIds = new Set(store.db.prepare('SELECT id FROM raw WHERE deleted_at IS NOT NULL').all().map((row) => row.id))
								} catch {}
								if (remainingIds !== null) {
									for (const row of beforeTrashed) {
										if (remainingIds.has(row.id)) continue
										affectedIds.push(row.id)
										affectedItems.push({ id: row.id, summary: String(row.text ?? row.id).slice(0, 120) })
									}
								}
							}

							const affected =
								action === 'purge_trash'
									? counts.removed
									: affectedIds.length
							const labels = { trash_raw: '移入回收站原话', retire_raw: '标为过时原话', restore_raw: '恢复原话', purge_trash: '彻底清理回收站原话', trash_digest: '移入回收站工程摘要', retire_digest: '标为过时工程摘要', retract_fact: '撤回现行结论' }
							const actionLabel = labels[action]
							let message = ''
							if (action === 'purge_trash') {
								message = '已' + actionLabel + ' ' + counts.removed + ' 条'
								if (counts.skippedCited > 0) message += '；另有 ' + counts.skippedCited + ' 条仍被现行时间线结论引用，已保留'
								if (counts.detachedDigests > 0) message += '；同时解除了 ' + counts.detachedDigests + ' 条工程摘要的引用'
								message += '。'
							} else if (affected > 0) {
								const shown = affectedIds.slice(0, 12).join(', ')
								message = '已' + actionLabel + ' ' + affected + ' 条：' + shown + (affectedIds.length > 12 ? ' 等' : '') + '。'
							} else {
								message = '没有匹配到可' + actionLabel + '的记录。'
							}

							if (action !== 'purge_trash' && affectedIds.length > 0 && typeof onMemoryRetired === 'function') {
								const items = affectedItems.map((item) => ({ ...item, reason: auditReason }))
								try {
									if (action === 'trash_raw' || action === 'retire_raw') {
										onMemoryRetired({ rawIds: affectedIds, labels: items.map((i) => i.summary), items: items.map((i) => ({ ref: 'raw:' + i.id, id: i.id, summary: i.summary, reason: i.reason })) })
									} else if (action === 'trash_digest' || action === 'retire_digest') {
										onMemoryRetired({ digestIds: affectedIds, labels: items.map((i) => i.summary), items: items.map((i) => ({ ref: 'digest:' + i.id, id: i.id, summary: i.summary, reason: i.reason })) })
									} else if (action === 'retract_fact') {
										onMemoryRetired({ factIds: affectedIds, labels: items.map((i) => i.summary), items: items.map((i) => ({ ref: 'fact:' + i.id, id: i.id, summary: i.summary, reason: i.reason })) })
									}
								} catch {}
							} else if (action === 'purge_trash' && affectedIds.length > 0 && typeof onMemoryRetired === 'function') {
								try {
									onMemoryRetired({
										rawIds: affectedIds,
										labels: affectedItems.map((i) => i.summary),
										items: affectedItems.map((i) => ({ ref: 'raw:' + i.id, id: i.id, summary: i.summary, reason: auditReason })),
									})
								} catch {}
							}

							const mutated = action === 'purge_trash' ? counts.removed > 0 || counts.detachedDigests > 0 : affectedIds.length > 0
							if (mutated) noteWriteVersion += 1
							let activityId = null
							if (mutated && typeof store.recordActivity === 'function') {
								try {
									activityId = store.recordActivity({
										actor: 'model',
										kind: 'manage',
										title: '清理记忆：' + actionLabel,
										subtitle: reason !== '' ? reason : message.slice(0, 80),
										target: action === 'purge_trash' ? 'trash' : affectedIds[0] ? (action.endsWith('_digest') ? 'digest:' : action === 'retract_fact' ? 'fact:' : 'raw:') + affectedIds[0] : '',
										detail: { action, ids: affectedIds, affected, ...(counts ?? {}), reason: auditReason },
									})
								} catch {}
							}
							return {
								ok: true,
								action,
								dry_run: false,
								matched: action === 'purge_trash' ? undefined : matched.length,
								affected,
								ids: affectedIds,
								...(counts ?? {}),
								...(activityId !== null ? { activityId } : {}),
								message,
							}
						},
					},
					(args) => args?.dry_run !== true,
					{ requireMemoryEnabled: () => true },
				),
			),
		'dsh-memora: 记忆清理工具',
	)

	return registrations
}

/** Mount every registration into one scope, all or nothing. */
export function mountModelToolsInScope(targetScope, registrations, tracker, options = {}) {
	const {
		scopeKind = 'global',
		scopeKey = 'root',
		label = 'dsh-memora: tools',
		logger,
		logSafely,
		errorForWarning,
		getStore,
		onDispose,
	} = options

	return targetScope.effect(() => {
		const offs = []
		const mounted = []
		try {
			for (const [toolName, factory] of registrations) {
				offs.push(factory(targetScope.tools))
				mounted.push(toolName)
				tracker.markMounted(scopeKind, scopeKey, toolName)
			}
		} catch (error) {
			// The tool that threw is the one right after the ones that already registered.
			const failedName = registrations[offs.length]?.[0] ?? registrations[0]?.[0] ?? 'unknown'
			for (let i = offs.length - 1; i >= 0; i -= 1) {
				try {
					if (typeof offs[i] === 'function') offs[i]()
				} catch {
					// A half-registered tool must not block the rollback of the rest.
				}
			}
			for (const toolName of mounted) tracker.markUnmounted(scopeKind, scopeKey, toolName)
			offs.length = 0
			mounted.length = 0


			const reason = typeof errorForWarning === 'function' ? errorForWarning(error) : String(error?.message ?? error)
			tracker.markFailed(failedName, reason)
			if (typeof logSafely === 'function') {
				logSafely(logger, 'warn', 'dsh-memora: 工具没有注册上：' + failedName + '：' + reason)
			}
			try {
				const store = typeof getStore === 'function' ? getStore() : null
				store?.recordActivity?.({
					actor: 'plugin',
					kind: 'tool_register_failed',
					title: '记忆工具注册失败：' + failedName,
					subtitle: reason,
					target: scopeKind + ':' + scopeKey,
					detail: { scopeKind, scopeKey, tool: failedName },
				})
			} catch {
				// The activity stream is best-effort; the tracker already holds the reason.
			}
		}

		return () => {
			for (let i = offs.length - 1; i >= 0; i -= 1) {
				try {
					if (typeof offs[i] === 'function') offs[i]()
				} catch {
					// Unregistering is best-effort on teardown.
				}
			}
			for (const toolName of mounted) tracker.markUnmounted(scopeKind, scopeKey, toolName)
			try {
				onDispose?.()
			} catch {
				// The outer map cleanup is best-effort too.
			}
		}
	}, label)
}
