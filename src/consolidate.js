/** Zero-LLM deterministic Sleep-Time Consolidation engine (consolidateMemory). */

import { createHash } from 'node:crypto'

import { resolveMemoryBudget } from './config.js'

import {
	GLOBAL_MEMORY_PROMPT_MAX_CHARS,
	WORKSPACE_MEMORY_PROMPT_MAX_CHARS,
	deleteTopicMemory,
	effectiveCharCount,
	extractTopicLinks,
	listTopicMemories,
	listWorkspaceMemories,
	readMuseFile,
	resolveMusePaths,
	resolveTopicLocation,
	resolveWorkspaceMemoryLocation,
	stripHtmlComments,
	topicSlug,
	writeMuseFile,
} from './muse-files.js'
import { PERSON_SCOPE_KEY, SCOPE_PERSON, SCOPE_PROJECT } from './scope.js'
import { detectSecret } from './secrets.js'
import { createConsolidateSnapshot } from './slim-snapshots.js'
import { tokenizeForIndex } from './tokenize.js'

export const CORE_SECTIONS = new Set(['关于你', '这是什么', '项目定位', '核心边界'])
export const SOFT_CORE_SECTIONS = new Set(['当前状态', '当前高层状态'])
const SHARD_TRIGGER_RATIO = 0.85
const SHARD_TARGET_RATIO = 0.75
const HOT_DATE_WINDOW_MS = 7 * 86_400_000
const SIMILARITY_THRESHOLD = 0.68
const SEMANTIC_DUPLICATE_THRESHOLD = 0.86
const SEMANTIC_CONFLICT_THRESHOLD = 0.72

/** Labels whose bullet entries must never be auto-deleted or moved. */
export const PROTECTED_LABELS = Object.freeze([
	'注意',
	'避坑',
	'踩坑',
	'原则',
	'待办',
	'建议',
	'提醒',
	'风险',
	'禁止',
	'约定',
])

export const PINNED_LINE_RE = /\[pin\]|📌/i
const TOP_BULLET_RE = /^[-*•]\s+/
const INDENTED_LINE_RE = /^[ \t]+\S/
const POINTER_RE = /详见专题分片[：:]/
const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/
const FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/

function matchCodeFenceOpen(line) {
	const match = FENCE_OPEN_RE.exec(String(line ?? ''))
	if (match === null) return null
	if (match[1][0] === '`' && match[2].includes('`')) return null
	return { char: match[1][0], len: match[1].length }
}

function isCodeFenceClose(line, fence) {
	if (fence === null) return false
	const match = FENCE_CLOSE_RE.exec(String(line ?? ''))
	if (match === null) return false
	return match[1][0] === fence.char && match[1].length >= fence.len
}

let segInstance = null
function wordSetOf(text) {
	if (segInstance === null && typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
		try {
			segInstance = new Intl.Segmenter('zh-CN', { granularity: 'word' })
		} catch {
			segInstance = false
		}
	}
	const out = new Set()
	if (segInstance) {
		for (const item of segInstance.segment(String(text ?? ''))) {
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

function charLen(text) {
	return effectiveCharCount(text)
}

function formatDate(ts) {
	const d = new Date(ts)
	const pad = (n) => String(n).padStart(2, '0')
	return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate())
}

function normalizeForChars(text) {
	return String(text ?? '')
		.toLowerCase()
		.replace(/[\s\p{P}\p{S}]+/gu, '')
}

function charBigramSet(text) {
	const s = normalizeForChars(text)
	const set = new Set()
	if (s.length === 0) return set
	if (s.length === 1) {
		set.add(s)
		return set
	}
	for (let i = 0; i < s.length - 1; i += 1) set.add(s.slice(i, i + 2))
	return set
}

function jaccard(setA, setB) {
	if (setA.size === 0 || setB.size === 0) return 0
	let shared = 0
	for (const t of setA) if (setB.has(t)) shared += 1
	if (shared === 0) return 0
	const union = setA.size + setB.size - shared
	return union > 0 ? shared / union : 0
}

function wordSimilarity(a, b) {
	const wa = wordSetOf(a)
	const wb = wordSetOf(b)
	if (wa.size < 2 || wb.size < 2) return 0
	let shared = 0
	for (const t of wa) if (wb.has(t)) shared += 1
	if (shared < 2) return 0
	const union = wa.size + wb.size - shared
	return union > 0 ? shared / union : 0
}

function bigramSimilarity(a, b) {
	return jaccard(charBigramSet(a), charBigramSet(b))
}

function textSimilarity(a, b) {
	const na = normalizeForChars(a)
	const nb = normalizeForChars(b)
	if (na !== '' && na === nb) return 1
	if (na === '' || nb === '') return 0
	return Math.max(wordSimilarity(a, b), bigramSimilarity(a, b))
}

function normalizeVector(vec) {
	if (vec === null || vec === undefined || typeof vec !== 'object') return null
	if (typeof vec.length !== 'number' || vec.length === 0) return null
	const out = new Float64Array(vec.length)
	let norm = 0
	for (let i = 0; i < vec.length; i += 1) {
		const v = Number(vec[i])
		if (!Number.isFinite(v)) return null
		out[i] = v
		norm += v * v
	}
	if (!(norm > 0)) return null
	const inv = 1 / Math.sqrt(norm)
	for (let i = 0; i < out.length; i += 1) out[i] *= inv
	return out
}

function cosineSimilarity(a, b) {
	if (!a || !b || a.length !== b.length || a.length === 0) return null
	let dot = 0
	for (let i = 0; i < a.length; i += 1) dot += a[i] * b[i]
	if (!Number.isFinite(dot)) return null
	return Math.max(-1, Math.min(1, dot))
}

function isRawVectorList(input) {
	if (!Array.isArray(input) || input.length === 0) return false
	const first = input[0]
	if (Array.isArray(first)) return first.length > 0 && typeof first[0] === 'number'
	return ArrayBuffer.isView(first)
}

function buildVectorLookup(input) {
	const map = new Map()
	if (!input) return map
	const add = (text, vec) => {
		if (typeof text !== 'string' || text.trim() === '') return
		const unit = normalizeVector(vec)
		if (unit === null) return
		map.set(text.trim(), unit)
	}
	if (input instanceof Map) {
		for (const [key, vec] of input.entries()) add(key, vec)
		return map
	}
	if (Array.isArray(input)) {
		if (isRawVectorList(input)) return map
		for (const item of input) {
			if (Array.isArray(item) && item.length === 2 && typeof item[0] === 'string') {
				add(item[0], item[1])
			} else if (item && typeof item === 'object') {
				const text = item.text ?? item.line ?? item.content ?? item.oldLine ?? item.keptLine
				const vec = item.vector ?? item.embedding ?? item.vec
				if (typeof text === 'string') add(text, vec)
			}
		}
		return map
	}
	if (typeof input === 'object') {
		for (const [key, vec] of Object.entries(input)) add(key, vec)
	}
	return map
}

function vectorForBlock(lookup, block) {
	if (!lookup || typeof lookup.get !== 'function' || lookup.size === 0) return null
	return lookup.get(block.text.trim()) ?? lookup.get(block.parentLine.trim()) ?? null
}

/** Strip trailing date/time tags (e.g. （2026-12-14）, (2026-12-13), （2026-12-13 22:39~23:42）) and pin markers from a bullet key when deriving a stable fact predicate. */
export function normalizeFactPredicate(key) {
	const trimmed = String(key ?? '').trim()
	if (trimmed === '') return ''
	let cleaned = trimmed
	let prev
	do {
		prev = cleaned
		cleaned = cleaned
			.replace(/\s*(?:\[pin\]|📌)\s*$/i, '')
			.replace(
				/\s*[（(\[]\s*\d{2,4}[-/年]\d{1,2}(?:[-/月]\d{1,2}日?)?(?:\s+\d{1,2}:\d{2}(?::\d{2})?(?:\s*[~～\-—]\s*(?:\d{2,4}[-/年]\d{1,2}(?:[-/月]\d{1,2}日?)?\s+)?\d{1,2}:\d{2}(?::\d{2})?)?)?\s*[）)\]]\s*$/,
				'',
			)
			.trim()
	} while (cleaned !== prev && cleaned !== '')
	return cleaned !== '' ? cleaned : trimmed
}

/** Parse a bullet line like - **数据库**: PostgreSQL or - 备份路径：D 盘 into { key, value }. */
export function parseKeyValueBullet(line) {
	const trimmed = String(line ?? '').trim()
	const bulletMatch = /^[-*•]\s+(.+)$/.exec(trimmed)
	if (!bulletMatch) return null
	const body = bulletMatch[1].replace(/^(?:(?:\[pin\]|📌)\s*)+/i, '').trim()
	if (body === '') return null

	const boldMatch = /^\*\*([^*\n]{2,80}?)\*\*\s*[:：]\s*(.+)$/.exec(body)
	if (boldMatch) {
		const key = boldMatch[1].trim()
		const value = boldMatch[2].trim()
		if (key === '' || value === '' || key.startsWith('http') || /https?:\/\//i.test(key)) return null
		return { key, value }
	}

	let parenDepth = 0
	let inBacktick = false
	for (let i = 0; i < body.length; i += 1) {
		const ch = body[i]
		if (ch === '\x60') {
			inBacktick = !inBacktick
			continue
		}
		if (inBacktick) continue
		if (ch === '(' || ch === '（') {
			parenDepth += 1
			continue
		}
		if (ch === ')' || ch === '）') {
			if (parenDepth > 0) parenDepth -= 1
			continue
		}
		if (parenDepth > 0) continue

		if (ch === '：' || ch === ':') {
			if (ch === ':') {
				const prev = i > 0 ? body[i - 1] : ''
				const next = i + 1 < body.length ? body[i + 1] : ''
				if (/\d/.test(prev) && /\d/.test(next)) continue
				if (body.slice(i, i + 3) === '://') continue
			}
			const key = body.slice(0, i).trim()
			const value = body.slice(i + 1).trim()
			const keyChars = Array.from(key).length
			if (keyChars < 2 || keyChars > 60) return null
			if (value === '' || key.startsWith('http') || /https?:\/\//i.test(key)) return null
			return { key, value }
		}
	}
	return null
}

export function splitIntoSections(markdown) {
	const lines = String(markdown ?? '').split(/\r?\n/)
	const sections = []
	let current = { heading: '', level: 0, headingLine: '', lines: [] }
	let fence = null
	for (const line of lines) {
		if (fence !== null) {
			current.lines.push(line)
			if (isCodeFenceClose(line, fence)) fence = null
			continue
		}
		const open = matchCodeFenceOpen(line)
		if (open !== null) {
			current.lines.push(line)
			fence = open
			continue
		}
		const m = /^(#{1,3})\s+(.*)$/.exec(line.trim())
		if (m && m[1].length >= 2) {
			sections.push(current)
			current = { heading: m[2].trim(), level: m[1].length, headingLine: line, lines: [] }
		} else {
			current.lines.push(line)
		}
	}
	sections.push(current)
	return sections
}

export function joinSections(sections) {
	const blocks = []
	for (const sec of sections) {
		const parts = []
		if (sec.headingLine) parts.push(sec.headingLine)
		parts.push(...sec.lines)
		const text = parts.join('\n').replace(/^\n+|\n+$/g, '')
		if (text !== '') blocks.push(text)
	}
	return blocks.length > 0 ? blocks.join('\n\n') + '\n' : ''
}

function labelsOfBulletLine(line) {
	const out = []
	const kv = parseKeyValueBullet(line)
	if (kv) out.push(kv.key)
	const body = String(line ?? '')
		.trim()
		.replace(/^[-*•]\s+/, '')
		.replace(/^(?:\[pin\]|📌)\s*/i, '')
	const bold = /^\*\*([^*\n]{1,80}?)\*\*/.exec(body)
	if (bold) out.push(bold[1])
	const tag = /^[【\[]([^】\]]{1,80})[】\]]/.exec(body)
	if (tag) out.push(tag[1])
	return out
}

export function isProtectedLabelLine(line) {
	const labels = labelsOfBulletLine(line)
	for (const label of labels) {
		for (const word of PROTECTED_LABELS) {
			if (label.includes(word)) return true
		}
	}
	const body = String(line ?? '')
		.trim()
		.replace(/^[-*•]\s+/, '')
		.replace(/^(?:\[pin\]|📌)\s*/i, '')
	for (const word of PROTECTED_LABELS) {
		if (body.startsWith(word)) return true
	}
	return false
}

export const L0_LONG_ENTRY_MIN_CHARS = 300
const TOPIC_POINTER_LINE_RE = /详见专题|topics\//i

/**
 * Find oversized non-protected bullet lines in an L0 MEMORY.md document.
 * Exempts `[pin]`/`📌`, protected-label lines, and topic-pointer lines.
 */
export function findLongL0Entries(markdown, options = {}) {
	const minChars = Number.isInteger(options?.minChars) && options.minChars > 0 ? options.minChars : L0_LONG_ENTRY_MIN_CHARS
	const stripped = stripHtmlComments(String(markdown ?? ''))
	const out = []
	let fence = null
	for (const rawLine of stripped.split(/\r?\n/)) {
		if (fence !== null) {
			const trimmed = rawLine.trim()
			if (trimmed.startsWith(fence.char.repeat(fence.len)) && trimmed.slice(fence.len).replaceAll(fence.char, '').trim() === '') {
				fence = null
			}
			continue
		}
		const opened = matchCodeFenceOpen(rawLine)
		if (opened !== null) {
			fence = opened
			continue
		}
		const line = rawLine.trim()
		if (!/^[-*•]\s+/.test(line)) continue
		if (PINNED_LINE_RE.test(line)) continue
		if (isProtectedLabelLine(line)) continue
		if (TOPIC_POINTER_LINE_RE.test(line)) continue
		const chars = Array.from(line).length
		if (chars < minChars) continue
		out.push({
			line,
			chars,
			snippet: Array.from(line).slice(0, 40).join(''),
		})
	}
	return out
}

export function parseSectionBlocks(lines) {
	const blocks = []
	let i = 0
	while (i < lines.length) {
		const line = lines[i]
		const fenceOpen = matchCodeFenceOpen(line)
		if (fenceOpen !== null) {
			const blockLines = [line]
			i += 1
			while (i < lines.length) {
				const cur = lines[i]
				blockLines.push(cur)
				i += 1
				if (isCodeFenceClose(cur, fenceOpen)) break
			}
			blocks.push({
				index: blocks.length,
				type: 'raw',
				lines: blockLines,
				text: blockLines.join('\n'),
				parentLine: line,
				pointer: false,
				pinned: false,
				protectedLabel: false,
				protected: false,
			})
			continue
		}
		if (TOP_BULLET_RE.test(line)) {
			const blockLines = [line]
			i += 1
			while (i < lines.length) {
				const cur = lines[i]
				if (INDENTED_LINE_RE.test(cur)) {
					blockLines.push(cur)
					i += 1
					continue
				}
				if (cur.trim() === '') {
					let j = i + 1
					while (j < lines.length && lines[j].trim() === '') j += 1
					if (j < lines.length && INDENTED_LINE_RE.test(lines[j])) {
						while (i < j) {
							blockLines.push(lines[i])
							i += 1
						}
						continue
					}
				}
				break
			}
			const text = blockLines.join('\n')
			const parentLine = line.trim()
			const pointer = POINTER_RE.test(parentLine)
			const pinned = PINNED_LINE_RE.test(text)
			const protectedLabel = blockLines.some((l) => isProtectedLabelLine(l))
			blocks.push({
				index: blocks.length,
				type: pointer ? 'pointer' : 'bullet',
				lines: blockLines,
				text,
				parentLine,
				pointer,
				pinned,
				protectedLabel,
				protected: pinned || protectedLabel,
			})
		} else {
			blocks.push({
				index: blocks.length,
				type: 'raw',
				lines: [line],
				text: line,
				parentLine: line,
				pointer: false,
				pinned: false,
				protectedLabel: false,
				protected: false,
			})
			i += 1
		}
	}
	return blocks
}

function isDedupeEligible(block) {
	return block.type === 'bullet' && !block.pointer && !block.pinned && !block.protectedLabel
}

function classifyPair(oldBlock, newBlock, lookup) {
	const topicSlugsOf = (text) => new Set(extractTopicLinks(String(text ?? '')).map((link) => link.slug))
	const oldTopics = topicSlugsOf(oldBlock.text)
	const newTopics = topicSlugsOf(newBlock.text)
	if (oldTopics.size > 0 && newTopics.size > 0) {
		const sameTopics = oldTopics.size === newTopics.size && [...oldTopics].every((slug) => newTopics.has(slug))
		if (!sameTopics) return null
	}
	const oldKv = parseKeyValueBullet(oldBlock.parentLine)
	const newKv = parseKeyValueBullet(newBlock.parentLine)
	const oldKey = oldKv ? normalizeFactPredicate(oldKv.key).toLowerCase() : ''
	const newKey = newKv ? normalizeFactPredicate(newKv.key).toLowerCase() : ''
	const wordSim = wordSimilarity(oldBlock.text, newBlock.text)
	const bigramSim = bigramSimilarity(oldBlock.text, newBlock.text)
	const simLine = Math.max(wordSim, bigramSim)
	const vecOld = vectorForBlock(lookup, oldBlock)
	const vecNew = vectorForBlock(lookup, newBlock)
	const sem = vecOld !== null && vecNew !== null ? cosineSimilarity(vecOld, vecNew) : null

	if (oldKv && newKv && oldKey !== '' && oldKey === newKey) {
		if (normalizeForChars(oldKv.value) === normalizeForChars(newKv.value)) {
			return { kind: 'duplicate', similarity: 1, reason: '同主题同取值' }
		}
		if (sem !== null) {
			if (sem >= SEMANTIC_DUPLICATE_THRESHOLD) {
				return { kind: 'duplicate', similarity: sem, reason: '同主题且语义相近' }
			}
			return { kind: 'conflict', similarity: sem, reason: '同主题但取值不同' }
		}
		// Different version numbers, ports, paths or identifiers are a real value
		// conflict even when the surrounding wording is nearly identical.
		const tokensOf = (text) => String(text ?? '').toLowerCase().match(/[a-z0-9]+/g) ?? []
		const oldTokens = tokensOf(oldKv.value)
		const newTokens = tokensOf(newKv.value)
		const tokensSame = oldTokens.length === newTokens.length && oldTokens.every((tok, i) => tok === newTokens[i])
		if (!tokensSame) {
			return { kind: 'conflict', similarity: sem !== null ? sem : simLine, reason: '同主题但取值不同' }
		}
		const simVal = textSimilarity(oldKv.value, newKv.value)
		if (simVal >= SIMILARITY_THRESHOLD) {
			return { kind: 'duplicate', similarity: simVal, reason: '同主题且取值相近' }
		}
		return { kind: 'conflict', similarity: simLine, reason: '同主题但取值不同' }
	}

	if (oldKv && newKv && oldKey !== newKey) {
		// Differently-keyed structured facts are separate entities (e.g. prod vs
		// staging cache URLs); never auto-retire one as a duplicate even when
		// semantic cosine exceeds SEMANTIC_DUPLICATE_THRESHOLD.
		const valuesEqual = normalizeForChars(oldKv.value) === normalizeForChars(newKv.value)
		if (valuesEqual) {
			if (simLine >= SIMILARITY_THRESHOLD || (sem !== null && sem >= SEMANTIC_DUPLICATE_THRESHOLD)) {
				return {
					kind: 'conflict',
					similarity: sem !== null ? Math.max(sem, simLine) : simLine,
					reason: '不同主题但取值相同',
				}
			}
			return null
		}
		const bothBold =
			/^[-*•]\s+(?:(?:\[pin\]|📌)\s*)*\*\*[^*\n]{2,80}?\*\*\s*[:：]/.test(String(oldBlock.parentLine ?? '').trim()) &&
			/^[-*•]\s+(?:(?:\[pin\]|📌)\s*)*\*\*[^*\n]{2,80}?\*\*\s*[:：]/.test(String(newBlock.parentLine ?? '').trim())
		if (bothBold) {
			if (sem !== null && sem >= SEMANTIC_CONFLICT_THRESHOLD) {
				const simVal = textSimilarity(oldKv.value, newKv.value)
				if (simVal < SIMILARITY_THRESHOLD) {
					return { kind: 'conflict', similarity: sem, reason: '主题相近但取值不一致' }
				}
			}
			return null
		}
	}

	if (sem !== null && sem >= SEMANTIC_DUPLICATE_THRESHOLD) {
		return { kind: 'duplicate', similarity: sem, reason: '语义相近' }
	}
	if (oldKv && newKv && oldKey !== newKey) {
		return null
	} else if (simLine >= SIMILARITY_THRESHOLD) {
		return { kind: 'duplicate', similarity: simLine, reason: '字面高度相似' }
	}
	if (oldKv && newKv && sem !== null && sem >= SEMANTIC_CONFLICT_THRESHOLD) {
		const valuesEqual = normalizeForChars(oldKv.value) === normalizeForChars(newKv.value)
		const simVal = textSimilarity(oldKv.value, newKv.value)
		if (!valuesEqual && simVal < SIMILARITY_THRESHOLD) {
			return { kind: 'conflict', similarity: sem, reason: '主题相近但取值不一致' }
		}
	}
	return null
}

function makeCandidateId(scope, scopeKey, section, kind, oldBlock, keptBlock) {
	const seed = JSON.stringify([
		scope,
		scopeKey,
		section,
		kind,
		oldBlock.index,
		oldBlock.text.trim(),
		keptBlock.index,
		keptBlock.text.trim(),
	])
	return 'c_' + createHash('sha1').update(seed).digest('hex').slice(0, 12)
}

/** Deduplicate near-identical bullets inside each section, keeping the newest (bottom-most) block and returning retired items. */
export function deduplicateMarkdown(markdown, options = {}) {
	const sections = splitIntoSections(markdown)
	const retired = []
	const items = []
	const protectedEntries = []
	const lookup = options.vectorLookup instanceof Map ? options.vectorLookup : buildVectorLookup(options.semanticVectors)
	const scope = typeof options.scope === 'string' ? options.scope : 'global'
	const scopeKey = typeof options.scopeKey === 'string' ? options.scopeKey : ''
	const selectedIds = Array.isArray(options.selectedIds) ? options.selectedIds : null

	for (const sec of sections) {
		const blocks = parseSectionBlocks(sec.lines)
		for (const block of blocks) {
			if (block.type === 'pointer') continue
			if (block.pinned || block.protectedLabel) {
				protectedEntries.push({
					section: sec.heading,
					line: block.parentLine,
					block: block.text.trim(),
					protected: true,
					reason: block.pinned ? 'pin' : 'protected_label',
				})
			}
		}

		const seen = []
		const candidates = []
		for (let i = blocks.length - 1; i >= 0; i -= 1) {
			const block = blocks[i]
			if (!isDedupeEligible(block)) continue
			let bestDup = null
			let bestConflict = null
			for (const newer of seen) {
				const rel = classifyPair(block, newer, lookup)
				if (!rel) continue
				if (rel.kind === 'duplicate') {
					if (bestDup === null || rel.similarity > bestDup.similarity) {
						bestDup = { ...rel, newer }
					}
				} else if (bestConflict === null || rel.similarity > bestConflict.similarity) {
					bestConflict = { ...rel, newer }
				}
			}
			const chosen = bestDup ?? bestConflict
			if (chosen !== null) {
				const id = makeCandidateId(scope, scopeKey, sec.heading, chosen.kind, block, chosen.newer)
				const oldKv = parseKeyValueBullet(block.parentLine)
				const newKv = parseKeyValueBullet(chosen.newer.parentLine)
				const groupKey = oldKv && newKv
					? 'key:' + normalizeFactPredicate(oldKv.key).toLowerCase()
					: 'sec:' + sec.heading
				const item = {
					id,
					section: sec.heading,
					scope,
					scopeKey,
					kind: chosen.kind,
					oldLine: block.parentLine,
					keptLine: chosen.newer.parentLine,
					oldBlock: block.text.trim(),
					keptBlock: chosen.newer.text.trim(),
					similarity: chosen.similarity,
					defaultSelected: chosen.kind === 'duplicate',
					selected: false,
					group: groupKey,
					reason: chosen.reason,
					protected: false,
				}
				items.push(item)
				candidates.push({ item, blockIndex: block.index })
			}
			// Auto-retired duplicates are not added to seen so older duplicates
			// always point at the newest surviving block. Conflicts stay kept.
			if (bestDup === null) seen.push(block)
		}

		const retireIds = new Set()
		for (const cand of candidates) {
			const id = cand.item.id
			if (selectedIds !== null) {
				if (selectedIds.includes(id)) retireIds.add(id)
			} else if (cand.item.kind === 'duplicate' && cand.item.defaultSelected) {
				retireIds.add(id)
			}
		}
		const removeIndices = new Set()
		for (const cand of candidates) {
			const selected = retireIds.has(cand.item.id)
			cand.item.selected = selected
			if (selected) {
				removeIndices.add(cand.blockIndex)
				retired.push({ ...cand.item })
			}
		}
		const keptLines = []
		for (const block of blocks) {
			if (removeIndices.has(block.index)) continue
			keptLines.push(...block.lines)
		}
		sec.lines = keptLines
	}

	return {
		content: joinSections(sections),
		retired,
		items,
		protectedEntries,
		protectedSkipped: protectedEntries.length,
	}
}

const ARCHIVAL_SECTION_RE =
	/^(?:历史|归档|已过时|已归档|历史状态|历史记录|历史版本|archive|archived|history|historical|deprecated|obsolete)(?:[\s·\-_:：/（(]|$)/i

export function isArchivalSectionName(name) {
	const text = typeof name === 'string' ? name.trim() : ''
	return text !== '' && ARCHIVAL_SECTION_RE.test(text)
}

/** Extract durable key-value facts from a Markdown document. */
export function extractFactsFromMarkdown(markdown, defaultSubject = '全局偏好', options = {}) {
	const includeArchived = options?.includeArchived === true
	if (!includeArchived && isArchivalSectionName(defaultSubject)) return []
	const sections = splitIntoSections(markdown)
	const facts = []
	for (const sec of sections) {
		const subject = sec.heading || defaultSubject
		if (!includeArchived && isArchivalSectionName(subject)) continue
		let fence = null
		for (const line of sec.lines) {
			if (fence !== null) {
				if (isCodeFenceClose(line, fence)) fence = null
				continue
			}
			const open = matchCodeFenceOpen(line)
			if (open !== null) {
				fence = open
				continue
			}
			if (POINTER_RE.test(line)) continue
			const kv = parseKeyValueBullet(line)
			if (!kv) continue
			const predicate = normalizeFactPredicate(kv.key)
			facts.push({
				subject,
				predicate,
				object: kv.value,
				summary: subject + ' · ' + predicate + '：' + kv.value,
				pinned: PINNED_LINE_RE.test(line),
			})
		}
	}
	return facts
}

const TAIL_DATE_RE = /[（(\[]\s*(\d{2,4})[-/年](\d{1,2})(?:[-/月](\d{1,2})日?)?(?:\s+\d{1,2}:\d{2}(?::\d{2})?(?:\s*[~～\-—]\s*(?:\d{2,4}[-/年]\d{1,2}(?:[-/月]\d{1,2}日?)?\s+)?\d{1,2}:\d{2}(?::\d{2})?)?)?\s*[）)\]]\s*$/
const FULL_DATE_RE = /(?<!\d)(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})日?/g

function dateMsFromParts(year, month, day) {
	if (year < 100) year += 2000
	if (month < 1 || month > 12 || day < 1 || day > 31) return null
	const ts = Date.UTC(year, month - 1, day)
	const d = new Date(ts)
	if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) return null
	return ts
}

export function extractTailDateMs(block) {
	const sources = []
	const kv = parseKeyValueBullet(block.parentLine)
	if (kv) sources.push(kv.key)
	sources.push(
		block.parentLine
			.replace(/^[-*•]\s+/, '')
			.replace(/^(?:\[pin\]|📌)\s*/i, ''),
	)
	for (const source of sources) {
		const m = TAIL_DATE_RE.exec(String(source).trim())
		if (!m) continue
		const ts = dateMsFromParts(Number(m[1]), Number(m[2]), m[3] ? Number(m[3]) : 1)
		if (ts !== null) return ts
	}
	return Number.POSITIVE_INFINITY
}

function extractLatestDateMsFromText(text) {
	const source = String(text ?? '')
	let latest = null
	const tail = TAIL_DATE_RE.exec(source.trim())
	if (tail) latest = dateMsFromParts(Number(tail[1]), Number(tail[2]), tail[3] ? Number(tail[3]) : 1)
	FULL_DATE_RE.lastIndex = 0
	let m
	while ((m = FULL_DATE_RE.exec(source)) !== null) {
		const ts = dateMsFromParts(Number(m[1]), Number(m[2]), Number(m[3]))
		if (ts !== null && (latest === null || ts > latest)) latest = ts
	}
	FULL_DATE_RE.lastIndex = 0
	return latest
}

export function extractBlockDateMs(block) {
	const sources = []
	const kv = parseKeyValueBullet(block?.parentLine)
	if (kv && kv.key) sources.push(kv.key)
	const parentLine = String(block?.parentLine ?? '')
		.replace(/^[-*•]\s+/, '')
		.replace(/^(?:\[pin\]|📌)\s*/i, '')
	sources.push(parentLine)
	if (block && typeof block.text === 'string') sources.push(block.text)
	let latest = null
	for (const source of sources) {
		const ts = extractLatestDateMsFromText(source)
		if (ts !== null && (latest === null || ts > latest)) latest = ts
	}
	return latest === null ? Number.POSITIVE_INFINITY : latest
}

function coldBucket(item) {
	if (!Number.isFinite(item.dateMs)) return 1
	return item.freshDate === true ? 2 : 0
}

export function compareCold(a, b) {
	const tierDiff = (a.tier ?? 0) - (b.tier ?? 0)
	if (tierDiff !== 0) return tierDiff
	const aHas = Number.isFinite(a.dateMs)
	const bHas = Number.isFinite(b.dateMs)
	if (aHas && bHas) {
		if (a.dateMs !== b.dateMs) return a.dateMs - b.dateMs
	} else {
		const bucketDiff = coldBucket(a) - coldBucket(b)
		if (bucketDiff !== 0) return bucketDiff
	}
	if (a.chars !== b.chars) return b.chars - a.chars
	if (a.position !== b.position) return a.position - b.position
	if (a.blockIndex !== b.blockIndex) return a.blockIndex - b.blockIndex
	return a.sectionIndex - b.sectionIndex
}

/** Build a short deterministic pointer summary from archived blocks by taking each bullet's leading key/title (dates and Markdown stripped), up to three. */
export function buildTopicPointerSummary(blocks, maxChars = 32) {
	const rawLimit = Number(maxChars)
	const limit = Number.isFinite(rawLimit) && rawLimit >= 4 ? Math.floor(rawLimit) : 32
	const candidates = []
	const seen = new Set()
	for (const block of Array.isArray(blocks) ? blocks : []) {
		let raw = typeof block === 'string' ? block : (block?.parentLine ?? block?.text ?? '')
		raw = String(raw ?? '')
			.split(/\r?\n/)
			.map((line) => line.trim())
			.find((line) => line !== '') ?? ''
		if (raw === '') continue
		raw = raw
			.replace(/^(?:>\s*)?(?:[-*•+]|\d+[.)])\s+/, '')
			.replace(/^\[[ xX]\]\s*/, '')
			.replace(
				/^[\[【(（]?\d{4}[-/年]\d{1,2}[-/月]\d{1,2}日?[\]】)）]?\s*(?:\d{1,2}:\d{2}(?::\d{2})?)?\s*(?:[·•\-—|]\s*)?/,
				'',
			)
			.replace(/!\[[^\]]*\]\([^)]*\)/g, '')
			.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
			.replace(/[*_~`]/g, '')
			.replace(/<[^>]+>/g, '')
			.replace(/^(?:\[pin\]|📌)\s*/i, '')
			.trim()
		let candidate = raw
		const colon = raw.search(/[：:]/)
		if (colon > 0) candidate = raw.slice(0, colon)
		candidate = candidate
			.replace(/^[#>\s]+/, '')
			.replace(/\s+/g, ' ')
			.replace(/[，,。.;；]+$/g, '')
			.trim()
		if (candidate === '') candidate = raw.replace(/\s+/g, ' ').trim()
		if (candidate === '') continue
		const key = candidate.toLowerCase()
		if (seen.has(key)) continue
		seen.add(key)
		candidates.push(candidate)
		if (candidates.length >= 3) break
	}
	if (candidates.length === 0) return ''
	const sep = '、'
	const sepChars = Array.from(sep).length
	let chosen = candidates.slice(0, 3)
	const totalChars = (items) =>
		items.reduce((sum, item) => sum + Array.from(item).length, 0) + sepChars * Math.max(0, items.length - 1)
	if (totalChars(chosen) > limit) {
		const budget = Math.max(1, Math.floor((limit - sepChars * (chosen.length - 1)) / chosen.length))
		chosen = chosen
			.map((item) => {
				const chars = Array.from(item)
				return chars.length > budget ? chars.slice(0, budget).join('').trimEnd() : item
			})
			.filter((item) => item !== '')
	}
	let out = chosen.join(sep)
	if (Array.from(out).length > limit) out = Array.from(out).slice(0, limit).join('').trimEnd()
	return out
}

function buildShardedContent(sections, sectionPlans, movedBySection, nowMs) {
	const nextSections = sections.map((sec, idx) => {
		const moveSet = movedBySection.get(idx)
		if (!moveSet || moveSet.size === 0) return sec
		const sp = sectionPlans[idx]
		const kept = []
		for (const block of sp.blocks) {
			if (moveSet.has(block.index)) continue
			if (block.type === 'pointer') continue
			kept.push(...block.lines)
		}
		while (kept.length > 0 && kept[kept.length - 1].trim() === '') kept.pop()
		const slug = sp.slug
		const movedBlocks = sp.blocks.filter((block) => moveSet.has(block.index))
		const summary = buildTopicPointerSummary(movedBlocks) || sp.topicTitle || slug
		kept.push(
			'- 详见专题分片：[topics/' + slug + '.md](topics/' + slug + '.md)（含：' + summary + '；' + formatDate(nowMs) + ' 归档）',
		)
		return { ...sec, lines: kept }
	})
	return joinSections(nextSections)
}

function collectBlockTextsInContent(markdown) {
	const out = new Set()
	for (const sec of splitIntoSections(markdown)) {
		for (const block of parseSectionBlocks(sec.lines)) {
			if (block.type !== 'bullet' || block.pointer) continue
			const key = block.text.trim()
			if (key !== '') out.add(key)
		}
	}
	return out
}

function stripTrailingDateTag(text) {
	let value = String(text ?? '').trim()
	let previous
	do {
		previous = value
		value = value
			.replace(/\s*[（(\[]\s*\d{2,4}[-/年]\d{1,2}(?:[-/月]\d{1,2}日?)?(?:\s+\d{1,2}:\d{2}(?::\d{2})?)?\s*[）)\]]\s*$/, '')
			.trim()
	} while (value !== previous && value !== '')
	return value
}

function stripLeadingDateTag(text) {
	return String(text ?? '').replace(
		/^\s*(?:[-*•]\s+)?(?:\[pin\]|📌)?\s*[\[【(（]?\d{4}[-/年]\d{1,2}[-/月]\d{1,2}日?[\]】)）]?\s*/,
		'',
	)
}

function comparableBlockText(blockText) {
	const lines = String(blockText ?? '').split(/\r?\n/)
	if (lines.length > 0) lines[0] = stripTrailingDateTag(stripLeadingDateTag(lines[0]))
	return normalizeForChars(lines.join('\n'))
}

function collectComparableBlockTexts(markdown) {
	const out = new Set()
	for (const sec of splitIntoSections(markdown)) {
		for (const block of parseSectionBlocks(sec.lines)) {
			if (block.type !== 'bullet' || block.pointer) continue
			const key = comparableBlockText(block.text)
			if (key !== '') out.add(key)
		}
	}
	return out
}

function tagPromotedBlockWithDate(blockText, nowMs) {
	const date = formatDate(nowMs)
	const lines = String(blockText ?? '').split(/\r?\n/)
	if (lines.length === 0) return ''
	const first = lines[0].replace(/\s+$/, '')
	if (first.endsWith('（' + date + '）')) return lines.join('\n')
	lines[0] = first + '（' + date + '）'
	return lines.join('\n')
}

function analyzeTopicContent(content) {
	const sections = splitIntoSections(content)
	const bullets = []
	let hasNonBulletContent = false
	for (let sectionIndex = 0; sectionIndex < sections.length; sectionIndex += 1) {
		for (const block of parseSectionBlocks(sections[sectionIndex].lines)) {
			if (block.type === 'bullet' && !block.pointer) {
				bullets.push({ sectionIndex, blockIndex: block.index, block })
			} else if (block.type === 'raw') {
				const trimmed = block.text.trim()
				if (trimmed !== '' && !/^#{1,6}\s+/.test(trimmed) && !/^<!--[\s\S]*-->$/.test(trimmed)) {
					hasNonBulletContent = true
				}
			} else {
				hasNonBulletContent = true
			}
		}
	}
	const totalChars = bullets.reduce((sum, item) => sum + charLen(item.block.text), 0)
	return { bullets, totalChars, hasNonBulletContent }
}

function removeTopicBlocks(content, selectedKeys) {
	const sections = splitIntoSections(content)
	for (let sectionIndex = 0; sectionIndex < sections.length; sectionIndex += 1) {
		const kept = []
		for (const block of parseSectionBlocks(sections[sectionIndex].lines)) {
			if (selectedKeys.has(sectionIndex + ':' + block.index)) continue
			kept.push(...block.lines)
		}
		sections[sectionIndex] = { ...sections[sectionIndex], lines: kept }
	}
	return joinSections(sections)
}

function insertBlocksAtTopicPointer(mainContent, slug, blockTexts, removePointer) {
	const sections = splitIntoSections(mainContent)
	const needle = 'topics/' + slug + '.md'
	const blockLines = blockTexts.map((text) => String(text).split(/\r?\n/))
	let inserted = false
	let touched = false
	for (const sec of sections) {
		const next = []
		for (const line of sec.lines) {
			const isPointer = POINTER_RE.test(line) && line.includes(needle)
			if (isPointer) {
				if (!inserted && blockLines.length > 0) {
					for (const block of blockLines) next.push(...block)
					inserted = true
				}
				touched = true
				if (removePointer) continue
			}
			next.push(line)
		}
		sec.lines = next
	}
	if (!inserted && blockLines.length > 0) {
		let sec = sections[sections.length - 1]
		if (!sec || !sec.headingLine) {
			sections.push({ heading: '跨项目规则', level: 2, headingLine: '## 跨项目规则', lines: [] })
			sec = sections[sections.length - 1]
		}
		while (sec.lines.length > 0 && sec.lines[sec.lines.length - 1].trim() === '') sec.lines.pop()
		if (sec.lines.length > 0) sec.lines.push('')
		for (const block of blockLines) sec.lines.push(...block)
		touched = true
	}
	if (!touched) return { content: mainContent, inserted: false, removedPointer: false }
	return { content: joinSections(sections), inserted, removedPointer: removePointer }
}

function topicHeatHitCount(store, target, slug, nowMs) {
	if (!store || typeof store.getTopicHeat !== 'function') return 0
	let heat
	try {
		heat = store.getTopicHeat({ windowMs: HOT_DATE_WINDOW_MS, now: nowMs })
	} catch {
		return 0
	}
	if (!heat || typeof heat !== 'object') return 0
	const scopeKeys = target.scopeKind === SCOPE_PROJECT
		? [target.storeScopeKey]
		: ['person', '', 'global', target.storeScopeKey]
	const cutoff = nowMs - HOT_DATE_WINDOW_MS
	const hits = new Set()
	for (const scopeKey of new Set(scopeKeys)) {
		const key = scopeKey + ':' + slug
		const value = typeof heat.get === 'function' ? heat.get(key) : heat[key]
		if (!Array.isArray(value)) continue
		for (const ts of value) {
			const stamp = Number(ts)
			if (Number.isFinite(stamp) && stamp >= cutoff) hits.add(stamp)
		}
	}
	return hits.size
}

function promoteAndFoldTopics({ home, store, target, content, nowMs, existingTopicWrites = [] }) {
	const result = {
		content,
		promotedTopics: [],
		foldedTopics: [],
		topicWrites: existingTopicWrites.map((write) => ({ ...write })),
	}
	const maxChars = Number(target.maxChars)
	if (!(maxChars > 0) || charLen(content) / maxChars >= SHARD_TARGET_RATIO) return result
	const triggerChars = Math.floor(maxChars * SHARD_TRIGGER_RATIO)
	let mainContent = content
	const writesByPath = new Map(result.topicWrites.map((write) => [write.path, write]))
	let topics = []
	try {
		topics = target.scopeKind === SCOPE_PROJECT
			? listTopicMemories(home, { scopeKey: target.storeScopeKey })
			: listTopicMemories(home)
	} catch {
		topics = []
	}
	for (const topic of topics) {
		if (!(charLen(mainContent) / maxChars < SHARD_TARGET_RATIO)) break
		const slug = topicSlug(topic.topic) || topic.topic
		if (!slug || typeof topic.content !== 'string') continue
		const originalContent = topic.content
		let topicContent = originalContent
		let promoted = false
		let folded = false
		let analyzed = analyzeTopicContent(topicContent)
		const hits = topicHeatHitCount(store, target, slug, nowMs)
		if (hits >= 3 && analyzed.bullets.length > 0 && charLen(mainContent) / maxChars < SHARD_TARGET_RATIO) {
			const ranked = analyzed.bullets.slice().sort((a, b) => {
				const da = extractBlockDateMs(a.block)
				const db = extractBlockDateMs(b.block)
				const va = Number.isFinite(da) ? da : Number.NEGATIVE_INFINITY
				const vb = Number.isFinite(db) ? db : Number.NEGATIVE_INFINITY
				if (vb !== va) return vb - va
				return b.sectionIndex - a.sectionIndex || b.blockIndex - a.blockIndex
			})
			const existing = collectComparableBlockTexts(mainContent)
			const selected = []
			let candidateMain = mainContent
			for (const candidate of ranked) {
				if (selected.length >= 2) break
				const key = comparableBlockText(candidate.block.text)
				if (key === '' || existing.has(key)) continue
				const tagged = tagPromotedBlockWithDate(candidate.block.text, nowMs)
				const nextMain = insertBlocksAtTopicPointer(candidateMain, slug, [tagged], false).content
				if (charLen(nextMain) > triggerChars) continue
				existing.add(key)
				selected.push(candidate)
				candidateMain = nextMain
			}
			if (selected.length > 0) {
				mainContent = candidateMain
				const selectedKeys = new Set(selected.map((candidate) => candidate.sectionIndex + ':' + candidate.blockIndex))
				topicContent = removeTopicBlocks(topicContent, selectedKeys)
				result.promotedTopics.push(slug)
				promoted = true
				analyzed = analyzeTopicContent(topicContent)
			}
		}
		const tiny = analyzed.bullets.length === 0 || (analyzed.bullets.length <= 2 && analyzed.totalChars <= 300)
		if (tiny && !analyzed.hasNonBulletContent) {
			const empty = analyzed.bullets.length === 0
			if (empty || charLen(mainContent) / maxChars < SHARD_TARGET_RATIO) {
				const remaining = analyzed.bullets
					.slice()
					.sort((a, b) => a.sectionIndex - b.sectionIndex || a.blockIndex - b.blockIndex)
				const existing = collectComparableBlockTexts(mainContent)
				const foldedBlocks = []
				for (const item of remaining) {
					const key = comparableBlockText(item.block.text)
					if (key !== '' && existing.has(key)) continue
					if (key !== '') existing.add(key)
					foldedBlocks.push(item.block.text)
				}
				const candidateMain = insertBlocksAtTopicPointer(mainContent, slug, foldedBlocks, true).content
				if (empty || charLen(candidateMain) <= triggerChars) {
					mainContent = candidateMain
					result.foldedTopics.push(slug)
					folded = true
				}
			}
		}
		if (promoted && !folded && topicContent !== originalContent) {
			writesByPath.set(topic.path, {
				path: topic.path,
				existed: true,
				originalContent,
				content: topicContent,
				changed: true,
			})
		} else if (folded) {
			const deleteTarget = target.scopeKind === SCOPE_PROJECT
				? { topic: slug, scopeKey: target.storeScopeKey }
				: { topic: slug }
			writesByPath.set(topic.path, {
				path: topic.path,
				existed: true,
				originalContent,
				content: '',
				changed: true,
				delete: true,
				deleteTarget,
			})
		}
	}
	result.content = mainContent
	result.topicWrites = [...writesByPath.values()]
	return result
}

function planSharding({ home, content, scopeKind, scopeKey, scopeDisplay, scopeDisplayKey, maxChars, nowMs, conflictLines = null }) {
	const empty = {
		content,
		changed: false,
		shardedTopics: [],
		shardPreviews: [],
		moves: [],
		topicWrites: [],
	}
	const triggerChars = Math.floor(maxChars * SHARD_TRIGGER_RATIO)
	const targetChars = Math.floor(maxChars * SHARD_TARGET_RATIO)
	if (charLen(content) <= triggerChars) return empty

	const sections = splitIntoSections(content)
	const sectionPlans = sections.map((sec, idx) => {
		const blocks = parseSectionBlocks(sec.lines)
		const isCore = CORE_SECTIONS.has(sec.heading)
		const isSoftCore = SOFT_CORE_SECTIONS.has(sec.heading)
		const slug = isSoftCore ? '历史状态' : topicSlug(sec.heading)
		const topicTitle = isSoftCore ? '历史状态' : sec.heading
		let topicLoc = null
		if (!isCore && sec.heading.trim() !== '' && slug !== '') {
			topicLoc = scopeKind === SCOPE_PROJECT
				? resolveTopicLocation(home, { scopeKey, topic: slug })
				: resolveTopicLocation(home, { topic: slug })
		}
		const movable = !isCore && topicLoc !== null
			? blocks.filter((b) =>
					b.type === 'bullet' &&
					!b.pointer &&
					!b.pinned &&
					!b.protectedLabel &&
					!(conflictLines instanceof Set && conflictLines.has(b.parentLine.trim())),
				)
			: []
		return { idx, sec, blocks, isCore, isSoftCore, slug, topicTitle, topicLoc, movable }
	})

	let globalOrder = 0
	for (const sp of sectionPlans) {
		for (const block of sp.blocks) {
			block.globalOrder = globalOrder
			globalOrder += 1
		}
	}
	const candidates = []
	for (const sp of sectionPlans) {
		if (sp.movable.length < 2) continue
		const cap = Math.floor(sp.movable.length / 2)
		if (cap < 1) continue
		for (const block of sp.movable) {
			candidates.push({
				sectionIndex: sp.idx,
				blockIndex: block.index,
				position: block.globalOrder,
				block,
				chars: charLen(block.text),
				dateMs: extractBlockDateMs(block),
				freshDate: false,
				tier: sp.isSoftCore ? 1 : 0,
				sectionCap: cap,
			})
		}
	}
	if (candidates.length === 0) return empty
	let maxDateMs = Number.NEGATIVE_INFINITY
	for (const cand of candidates) {
		if (Number.isFinite(cand.dateMs) && cand.dateMs > maxDateMs) maxDateMs = cand.dateMs
	}
	if (Number.isFinite(maxDateMs)) {
		for (const cand of candidates) {
			if (!Number.isFinite(cand.dateMs) || cand.dateMs < maxDateMs) continue
			if (!Number.isFinite(nowMs) || nowMs - cand.dateMs <= HOT_DATE_WINDOW_MS) cand.freshDate = true
		}
	}
	candidates.sort(compareCold)

	const movedBySection = new Map()
	let accepted = 0
	let finalContent = content
	for (const cand of candidates) {
		let set = movedBySection.get(cand.sectionIndex)
		if (!set) {
			set = new Set()
			movedBySection.set(cand.sectionIndex, set)
		}
		if (set.size >= cand.sectionCap) continue
		set.add(cand.blockIndex)
		accepted += 1
		const built = buildShardedContent(sections, sectionPlans, movedBySection, nowMs)
		finalContent = built
		if (charLen(built) <= targetChars) break
	}
	if (accepted === 0) return empty

	const groups = new Map()
	for (const sp of sectionPlans) {
		const set = movedBySection.get(sp.idx)
		if (!set || set.size === 0) continue
		const path = sp.topicLoc.path
		let group = groups.get(path)
		if (!group) {
			group = { path, slug: sp.slug, heading: sp.topicTitle, blocks: [] }
			groups.set(path, group)
		}
		for (const block of sp.blocks) {
			if (set.has(block.index)) group.blocks.push(block)
		}
	}

	const topicWrites = []
	for (const group of groups.values()) {
		const prev = readMuseFile(group.path)
		const existed = prev.exists
		const originalContent = prev.content
		let baseContent = prev.content
		let baseChanged = false
		if (prev.exists && prev.content.trim() !== '') {
			const dd = deduplicateMarkdown(prev.content, { scope: scopeDisplay, scopeKey: scopeDisplayKey })
			if (dd.retired.length > 0) {
				baseContent = dd.content
				baseChanged = true
			}
		}
		const existingTexts = collectBlockTextsInContent(baseContent)
		const appendBlocks = []
		for (const block of group.blocks) {
			const key = block.text.trim()
			if (existingTexts.has(key)) continue
			existingTexts.add(key)
			appendBlocks.push(block.text)
		}
		let finalTopic
		if (prev.exists && prev.content.trim() !== '') {
			if (baseChanged || appendBlocks.length > 0) {
				let head = baseContent.replace(/\s+$/, '')
				if (appendBlocks.length > 0) head = (head ? head + '\n\n' : '') + appendBlocks.join('\n\n')
				finalTopic = head + '\n'
			} else {
				finalTopic = prev.content
			}
		} else if (appendBlocks.length > 0) {
			finalTopic = '# ' + group.heading + '\n\n' + appendBlocks.join('\n\n') + '\n'
		} else {
			finalTopic = prev.content
		}
		if (finalTopic !== prev.content && detectSecret(finalTopic) !== null) {
			return empty
		}
		if (finalTopic !== prev.content) {
			topicWrites.push({
				path: group.path,
				existed,
				originalContent,
				content: finalTopic,
				changed: true,
			})
		}
	}

	const moves = []
	const shardPreviews = []
	const shardedTopics = []
	for (const sp of sectionPlans) {
		const set = movedBySection.get(sp.idx)
		if (!set || set.size === 0) continue
		const movedBlocks = sp.blocks.filter((b) => set.has(b.index))
		let movedChars = 0
		for (const block of movedBlocks) {
			const chars = charLen(block.text)
			movedChars += chars
			moves.push({
				scope: scopeDisplay,
				scopeKey: scopeDisplayKey,
				slug: sp.slug,
				heading: sp.sec.heading,
				lines: block.lines.slice(),
				text: block.text.trim(),
				chars,
			})
		}
		shardPreviews.push({
			slug: sp.slug,
			heading: sp.sec.heading,
			chars: movedChars,
			movedCount: movedBlocks.length,
		})
		if (!shardedTopics.includes(sp.slug)) shardedTopics.push(sp.slug)
	}

	return {
		content: finalContent,
		changed: finalContent !== content,
		shardedTopics,
		shardPreviews,
		moves,
		topicWrites,
	}
}

function resolveConsolidationTargets(home, options = {}) {
	const paths = resolveMusePaths(home)
	const budgetConfig = options.budgetConfig
	const targets = [
		{
			scope: 'global',
			scopeKind: SCOPE_PERSON,
			storeScopeKey: PERSON_SCOPE_KEY,
			displayScopeKey: '',
			workspaceName: '',
			label: 'MEMORY.md',
			filePath: paths.globalMemory,
			maxChars: resolveMemoryBudget(budgetConfig, { scopeKind: SCOPE_PERSON }),
		},
	]
	const addWorkspace = (ws) => {
		targets.push({
			scope: 'workspace',
			scopeKind: SCOPE_PROJECT,
			storeScopeKey: ws.scopeKey,
			displayScopeKey: ws.scopeKey,
			workspaceName: ws.workspaceName ?? '',
			label: (ws.workspaceName || ws.scopeKey) + ' / MEMORY.md',
			filePath: ws.path,
			maxChars: resolveMemoryBudget(budgetConfig, { scopeKind: SCOPE_PROJECT, scopeKey: ws.scopeKey }),
		})
	}
	if (options.allWorkspaces === true) {
		for (const ws of listWorkspaceMemories(home)) addWorkspace(ws)
	} else if (options.projectRoot || options.scopeKey) {
		const loc = resolveWorkspaceMemoryLocation(home, {
			projectRoot: options.projectRoot,
			scopeKey: options.scopeKey,
		})
		if (loc !== null) addWorkspace(loc)
	}
	return targets
}

function mergeTopicWrites(baseWrites = [], extraWrites = []) {
	const byPath = new Map()
	const order = []
	for (const tw of baseWrites) {
		if (!tw || typeof tw.path !== 'string') continue
		byPath.set(tw.path, { ...tw })
		order.push(tw.path)
	}
	for (const tw of extraWrites) {
		if (!tw || typeof tw.path !== 'string') continue
		const prev = byPath.get(tw.path)
		if (!prev) {
			byPath.set(tw.path, { ...tw })
			order.push(tw.path)
			continue
		}
		if (tw.delete === true) {
			byPath.set(tw.path, {
				...tw,
				existed: prev.existed,
				originalContent: prev.originalContent,
			})
			continue
		}
		// Merge extra appended blocks onto base write's content without duplicating or losing preimage.
		const existingTexts = collectBlockTextsInContent(prev.content ?? '')
		const baseOriginal = typeof tw.originalContent === 'string' ? tw.originalContent : ''
		const extraRaw = typeof tw.content === 'string' ? tw.content : ''
		const extraSuffix = extraRaw.startsWith(baseOriginal)
			? extraRaw.slice(baseOriginal.length)
			: extraRaw
		const extraBlocks = []
		for (const sec of splitIntoSections(extraSuffix)) {
			for (const block of parseSectionBlocks(sec.lines)) {
				if (block.type !== 'bullet') continue
				const key = block.text.trim()
				if (key === '' || existingTexts.has(key)) continue
				existingTexts.add(key)
				extraBlocks.push(block.text)
			}
		}
		let mergedContent = prev.content ?? ''
		if (extraBlocks.length > 0) {
			const head = mergedContent.replace(/\s+$/, '')
			mergedContent = (head ? head + '\n\n' : '') + extraBlocks.join('\n\n') + '\n'
		}
		byPath.set(tw.path, {
			...prev,
			content: mergedContent,
			changed: mergedContent !== prev.originalContent,
		})
	}
	return order.map((p) => byPath.get(p))
}

/** Deterministically archive dated stale bullets in soft-core status sections into `topics/历史状态.md`. */
export function archiveStaleStateEntries({
	home,
	content,
	scopeKind,
	scopeKey,
	scopeDisplay = '',
	scopeDisplayKey = '',
	archiveStaleDays = 0,
	nowMs = Date.now(),
	conflictLines = null,
}) {
	const days = Number.isInteger(archiveStaleDays) && archiveStaleDays > 0 ? archiveStaleDays : 0
	const empty = {
		content,
		changed: false,
		archivedCount: 0,
		moves: [],
		topicWrites: [],
		shardedTopics: [],
		archivePreview: [],
	}
	if (days <= 0 || typeof content !== 'string' || content.trim() === '') return empty

	const cutoffMs = nowMs - days * 86_400_000
	const dateLabel = formatDate(nowMs)
	const sections = splitIntoSections(content)
	const staleBlocks = []
	const movedBySection = new Map()

	for (let sIdx = 0; sIdx < sections.length; sIdx += 1) {
		const sec = sections[sIdx]
		if (!SOFT_CORE_SECTIONS.has(sec.heading)) continue
		const blocks = parseSectionBlocks(sec.lines)
		for (const block of blocks) {
			if (block.type !== 'bullet' || block.pointer || block.pinned || block.protectedLabel) continue
			if (conflictLines instanceof Set && conflictLines.has(block.parentLine.trim())) continue
			const blockMs = extractBlockDateMs(block)
			if (blockMs === null || !(blockMs < cutoffMs)) continue
			let set = movedBySection.get(sIdx)
			if (!set) {
				set = new Set()
				movedBySection.set(sIdx, set)
			}
			set.add(block.index)
			staleBlocks.push({ sIdx, heading: sec.heading, block })
		}
	}

	if (staleBlocks.length === 0) return empty

	const topicLoc = scopeKind === SCOPE_PROJECT
		? resolveTopicLocation(home, { scopeKey, topic: '历史状态' })
		: resolveTopicLocation(home, { topic: '历史状态' })
	if (topicLoc === null) return empty

	const prev = readMuseFile(topicLoc.path)
	const existed = prev.exists
	const originalContent = prev.content
	const existingTexts = collectBlockTextsInContent(prev.content)
	const appendBlocks = []
	for (const item of staleBlocks) {
		const key = item.block.text.trim()
		if (existingTexts.has(key)) continue
		existingTexts.add(key)
		appendBlocks.push(item.block.text)
	}
	let finalTopic = prev.content
	if (appendBlocks.length > 0) {
		if (prev.exists && prev.content.trim() !== '') {
			finalTopic = prev.content.replace(/\s+$/, '') + '\n\n' + appendBlocks.join('\n\n') + '\n'
		} else {
			finalTopic = '# 历史状态\n\n' + appendBlocks.join('\n\n') + '\n'
		}
	}
	if (finalTopic !== prev.content && detectSecret(finalTopic) !== null) {
		return empty
	}

	const pointerLine = '- 详见专题分片：[topics/历史状态.md](topics/历史状态.md)（' + dateLabel + ' 归档）'
	for (const [sIdx, set] of movedBySection.entries()) {
		const sec = sections[sIdx]
		const blocks = parseSectionBlocks(sec.lines)
		const keptLines = []
		let hasHistoryPointer = false
		for (const block of blocks) {
			if (set.has(block.index)) continue
			if (/topics\/历史状态\.md/.test(block.text)) hasHistoryPointer = true
			keptLines.push(...block.lines)
		}
		if (!hasHistoryPointer) {
			while (keptLines.length > 0 && keptLines[keptLines.length - 1].trim() === '') keptLines.pop()
			if (keptLines.length > 0) keptLines.push('')
			keptLines.push(pointerLine)
		}
		sec.lines = keptLines
	}

	const nextContent = joinSections(sections)
	const moves = staleBlocks.map(({ heading, block }) => {
		const chars = charLen(block.text)
		return {
			scope: scopeDisplay,
			scopeKey: scopeDisplayKey,
			slug: '历史状态',
			heading,
			lines: block.lines.slice(),
			text: block.text.trim(),
			chars,
			reason: 'stale_state',
		}
	})
	const topicWrites = finalTopic !== prev.content
		? [{
				path: topicLoc.path,
				existed,
				originalContent,
				content: finalTopic,
				changed: true,
			}]
		: []

	return {
		content: nextContent,
		changed: nextContent !== content,
		archivedCount: staleBlocks.length,
		moves,
		topicWrites,
		shardedTopics: ['历史状态'],
		archivePreview: moves.slice(0, 20),
	}
}

function emptyPlan(target, existing) {
	return {
		target,
		filePath: target.filePath,
		existed: existing.exists,
		existingContent: existing.content,
		charsBefore: 0,
		finalContent: existing.content,
		changed: false,
		deduplicated: 0,
		retired: [],
		retiredPreview: [],
		items: [],
		radar: [],
		conflicts: [],
		protectedEntries: [],
		protectedSkipped: 0,
		shardedTopics: [],
		promotedTopics: [],
		foldedTopics: [],
		shardPreviews: [],
		archivedStaleCount: 0,
		archivePreview: [],
		moves: [],
		movePreviews: [],
		topicWrites: [],
		plannedChangedFiles: [],
		factsSynced: 0,
	}
}

function planDocument({ home, target, options, nowMs, vectorLookup }) {
	const existing = readMuseFile(target.filePath)
	if (!existing.exists || existing.content.trim() === '') return emptyPlan(target, existing)
	const charsBefore = charLen(existing.content)
	const dedup = deduplicateMarkdown(existing.content, {
		scope: target.scope,
		scopeKey: target.displayScopeKey,
		selectedIds: options.autoSafeOnly === true ? undefined : options.selectedIds,
		vectorLookup,
	})
	const items = dedup.items.map((it) => ({
		...it,
		scope: target.scope,
		scopeKey: target.displayScopeKey,
		label: target.label,
	}))
	const retired = dedup.retired.map((it) => ({
		...it,
		scope: target.scope,
		scopeKey: target.displayScopeKey,
		label: target.label,
	}))
	const protectedEntries = (dedup.protectedEntries ?? []).map((entry) => ({
		...entry,
		scope: target.scope,
		scopeKey: target.displayScopeKey,
		label: target.label,
	}))
	const conflictLines = options.autoSafeOnly === true
		? new Set(items.filter((it) => it.kind === 'conflict').flatMap((it) => [it.oldLine.trim(), it.keptLine.trim()]))
		: null
	const archive = archiveStaleStateEntries({
		home,
		content: dedup.content,
		scopeKind: target.scopeKind,
		scopeKey: target.storeScopeKey,
		scopeDisplay: target.scope,
		scopeDisplayKey: target.displayScopeKey,
		archiveStaleDays: options.archiveStaleDays,
		nowMs,
		conflictLines,
	})
	const shard = planSharding({
		home,
		content: archive.content,
		scopeKind: target.scopeKind,
		scopeKey: target.storeScopeKey,
		scopeDisplay: target.scope,
		scopeDisplayKey: target.displayScopeKey,
		maxChars: target.maxChars,
		nowMs,
		conflictLines,
	})
	let finalContent = shard.content
	let promotedTopics = []
	let foldedTopics = []
	let topicWrites = mergeTopicWrites(archive.topicWrites, shard.topicWrites)
	const combinedShardedTopics = [...new Set([...archive.shardedTopics, ...shard.shardedTopics])]
	const combinedMoves = [...archive.moves, ...shard.moves]
	if (charLen(finalContent) / target.maxChars < SHARD_TARGET_RATIO) {
		const flow = promoteAndFoldTopics({
			home,
			store: options.store,
			target,
			content: finalContent,
			nowMs,
			existingTopicWrites: topicWrites,
		})
		finalContent = flow.content
		promotedTopics = flow.promotedTopics
		foldedTopics = flow.foldedTopics
		topicWrites = flow.topicWrites
	}
	const changed = finalContent !== existing.content
	const plannedChangedFiles = []
	if (changed) plannedChangedFiles.push(target.filePath)
	for (const tw of topicWrites) {
		if (tw.changed && !plannedChangedFiles.includes(tw.path)) plannedChangedFiles.push(tw.path)
	}
	const conflicts = items.filter((it) => it.kind === 'conflict')
	return {
		target,
		filePath: target.filePath,
		existed: existing.exists,
		existingContent: existing.content,
		charsBefore,
		finalContent,
		changed,
		deduplicated: retired.length,
		retired,
		retiredPreview: retired.slice(0, 12),
		items,
		radar: items,
		conflicts,
		protectedEntries,
		protectedSkipped: protectedEntries.length,
		shardedTopics: combinedShardedTopics,
		promotedTopics,
		foldedTopics,
		shardPreviews: shard.shardPreviews,
		archivedStaleCount: archive.archivedCount,
		archivePreview: archive.archivePreview,
		moves: combinedMoves,
		movePreviews: combinedMoves,
		topicWrites,
		plannedChangedFiles,
		factsSynced: 0,
	}
}

function syncPlanFacts({ home, store, plan, target, nowMs }) {
	if (!store || typeof store.upsertFact !== 'function') return 0
	const scopeKind = target.scopeKind
	const scopeKey = target.storeScopeKey
	const workspaceName = target.workspaceName
	let factsSynced = 0

	// Only record bitemporal old->new history for explicit conflicts, not ordinary duplicate dedupes.
	for (const item of plan.retired) {
		if (item?.kind !== 'conflict') continue
		const oldKv = parseKeyValueBullet(item.oldLine)
		const newKv = parseKeyValueBullet(item.keptLine)
		const oldPred = oldKv ? normalizeFactPredicate(oldKv.key) : ''
		const newPred = newKv ? normalizeFactPredicate(newKv.key) : ''
		if (oldKv && newKv && oldPred !== '' && oldPred.toLowerCase() === newPred.toLowerCase()) {
			try {
				store.upsertFact({
					scopeKind,
					scopeKey,
					subject: item.section || (workspaceName || '全局偏好'),
					predicate: oldPred,
					object: oldKv.value,
					origin: 'doc',
					forceVersion: true,
					eventTs: nowMs - 1,
				})
				store.upsertFact({
					scopeKind,
					scopeKey,
					subject: item.section || (workspaceName || '全局偏好'),
					predicate: newPred,
					object: newKv.value,
					origin: 'doc',
					forceVersion: true,
					eventTs: nowMs,
				})
				factsSynced += 1
			} catch {
				// Skip secret-refused or invalid lines cleanly.
			}
		}
	}

	const subjectBase = workspaceName || '全局偏好'
	for (const fact of extractFactsFromMarkdown(plan.finalContent, subjectBase)) {
		try {
			const res = store.upsertFact({
				scopeKind,
				scopeKey,
				subject: fact.subject,
				predicate: fact.predicate,
				object: fact.object,
				summary: fact.summary,
				pinned: fact.pinned,
				eventTs: nowMs,
			})
			if (!res.unchanged) factsSynced += 1
		} catch {
			// Best-effort fact sync.
		}
	}
	const topics = scopeKind === SCOPE_PROJECT
		? listTopicMemories(home, { scopeKey })
		: listTopicMemories(home)
	for (const t of topics) {
		for (const fact of extractFactsFromMarkdown(t.content, t.topic)) {
			try {
				const res = store.upsertFact({
					scopeKind,
					scopeKey,
					subject: fact.subject,
					predicate: fact.predicate,
					object: fact.object,
					summary: fact.summary,
					pinned: fact.pinned,
					eventTs: nowMs,
				})
				if (!res.unchanged) factsSynced += 1
			} catch {
				// Best-effort topic fact sync.
			}
		}
	}
	return factsSynced
}

function serializeDocReport(plan, changedFiles) {
	return {
		label: plan.target.label,
		budget: plan.target.maxChars,
		changed: plan.changed,
		deduplicated: plan.deduplicated,
		shardedTopics: plan.shardedTopics,
		promotedTopics: plan.promotedTopics ?? [],
		foldedTopics: plan.foldedTopics ?? [],
		retiredPreview: plan.retiredPreview,
		shardPreviews: plan.shardPreviews,
		archivedStaleCount: plan.archivedStaleCount ?? 0,
		archivePreview: plan.archivePreview ?? [],
		factsSynced: plan.factsSynced ?? 0,
		charsBefore: plan.charsBefore,
		charsAfter: charLen(plan.finalContent),
		moves: plan.moves,
		movePreviews: plan.movePreviews,
		items: plan.items,
		radar: plan.radar,
		conflicts: plan.conflicts,
		protectedSkipped: plan.protectedSkipped,
		protectedEntries: plan.protectedEntries,
		protectedLabels: [...PROTECTED_LABELS],
		changedFiles,
	}
}

function collectCandidateTexts(markdown) {
	const out = []
	const seen = new Set()
	for (const sec of splitIntoSections(markdown)) {
		for (const block of parseSectionBlocks(sec.lines)) {
			if (!isDedupeEligible(block)) continue
			const text = block.text.trim()
			if (text === '' || seen.has(text)) continue
			seen.add(text)
			out.push(text)
		}
	}
	return out
}

function runConsolidation(options = {}, targetLookups = null) {
	const home = options.home
	const store = options.store ?? null
	const dryRun = options.dryRun === true
	const nowMs = Number.isFinite(options.now) ? options.now : Date.now()
	const targets = resolveConsolidationTargets(home, options)
	const baseLookup = buildVectorLookup(options.semanticVectors)

	const plans = targets.map((target) => {
		let lookup = baseLookup
		if (baseLookup.size === 0 && isRawVectorList(options.semanticVectors)) {
			const existing = readMuseFile(target.filePath)
			if (existing.exists && existing.content.trim() !== '') {
				const texts = collectCandidateTexts(existing.content)
				const positional = new Map()
				const limit = Math.min(texts.length, options.semanticVectors.length)
				for (let i = 0; i < limit; i += 1) {
					const unit = normalizeVector(options.semanticVectors[i])
					if (unit !== null) positional.set(texts[i], unit)
				}
				lookup = positional
			}
		}
		const extra = targetLookups?.get(target.filePath)
		if (extra && extra.size > 0) {
			lookup = new Map(lookup)
			for (const [text, vec] of extra.entries()) lookup.set(text, vec)
		}
		return planDocument({ home, target, options, nowMs, vectorLookup: lookup })
	})

	const plannedFiles = []
	{
		const seen = new Set()
		for (const plan of plans) {
			for (const p of plan.plannedChangedFiles) {
				if (seen.has(p)) continue
				seen.add(p)
				plannedFiles.push(p)
			}
		}
	}

	let snapshotId = null
	let snapshotError = null
	let aborted = false
	const actualChangedFiles = []
	const actualSeen = new Set()
	const pushActual = (p) => {
		if (actualSeen.has(p)) return
		actualSeen.add(p)
		actualChangedFiles.push(p)
	}

	if (!dryRun) {
		if (plannedFiles.length > 0) {
			const preimages = []
			const preSeen = new Set()
			const addPre = (path, existed, content) => {
				if (preSeen.has(path)) return
				preSeen.add(path)
				preimages.push({ path, existed, content })
			}
			for (const plan of plans) {
				if (plan.changed) addPre(plan.filePath, plan.existed, plan.existingContent)
				for (const tw of plan.topicWrites) {
					if (tw.changed) addPre(tw.path, tw.existed, tw.originalContent)
				}
			}
			try {
				const snapshotDedup = plans.reduce((sum, p) => sum + p.deduplicated, 0)
				const snapshotShards = plans.flatMap((p) => p.shardedTopics ?? [])
				const snapshotFacts = plans.reduce((sum, p) => sum + (p.factsSynced ?? 0), 0)
				const snap = createConsolidateSnapshot(home, preimages, {
					kind: 'consolidate',
					deduplicated: snapshotDedup,
					shardedTopics: snapshotShards,
					factsSynced: snapshotFacts,
					changedFiles: preimages.map((item) => item.path),
				})
				snapshotId = snap.snapshotId
			} catch (error) {
				snapshotError = String(error?.message ?? error)
				aborted = true
			}
		}

		if (!aborted) {
			for (const plan of plans) {
				let ok = true
				const writtenTopics = []
				for (const tw of plan.topicWrites) {
					if (!tw.changed) continue
					const res = tw.delete === true
						? deleteTopicMemory(home, tw.deleteTarget)
						: writeMuseFile(tw.path, tw.content)
					if (!res || res.ok !== true) {
						ok = false
						break
					}
					if (tw.delete === true && typeof store?.deleteAuxEmbedding === 'function') {
						const slug = res.topic || tw.deleteTarget?.topic
						if (slug) {
							const refId = tw.deleteTarget?.scopeKey ? 'ws:' + tw.deleteTarget.scopeKey + ':' + slug : 'global:' + slug
							try { store.deleteAuxEmbedding('topic', refId) } catch {}
						}
					}
					writtenTopics.push(tw.path)
				}
				if (!ok) {
					plan.committed = false
					if (writtenTopics.length > 0) {
						plan.partialFailure = true
						plan.actualChangedFiles = []
						for (const p of writtenTopics) {
							pushActual(p)
							plan.actualChangedFiles.push(p)
						}
					}
					continue
				}
				if (plan.changed) {
					const res = writeMuseFile(plan.filePath, plan.finalContent)
					if (!res.ok) {
						plan.committed = false
						if (writtenTopics.length > 0) {
							plan.partialFailure = true
							plan.actualChangedFiles = []
							for (const p of writtenTopics) {
								pushActual(p)
								plan.actualChangedFiles.push(p)
							}
						}
						continue
					}
				}
				plan.committed = true
				plan.actualChangedFiles = []
				if (plan.changed) {
					pushActual(plan.filePath)
					plan.actualChangedFiles.push(plan.filePath)
				}
				for (const p of writtenTopics) {
					pushActual(p)
					plan.actualChangedFiles.push(p)
				}
			}
			for (const plan of plans) {
				if (plan.committed === false) continue
				plan.factsSynced = syncPlanFacts({ home, store, plan, target: plan.target, nowMs })
				if ((plan.archivedStaleCount ?? 0) > 0 && store && typeof store.syncDocumentFacts === 'function') {
					try {
						const scopeKind = plan.target.scopeKind
						const scopeKey = plan.target.storeScopeKey
						const subjectBase = plan.target.workspaceName || '全局偏好'
						const activeFacts = []
						const mainDoc = readMuseFile(plan.filePath)
						if (mainDoc.exists && mainDoc.content.trim() !== '') {
							activeFacts.push(...extractFactsFromMarkdown(mainDoc.content, subjectBase))
						}
						const topics = listTopicMemories(
							home,
							scopeKind === SCOPE_PROJECT ? { scopeKey } : {},
						)
						for (const topic of topics) {
							if (!topic || isArchivalSectionName(topic.topic)) continue
							activeFacts.push(...extractFactsFromMarkdown(topic.content, topic.topic))
						}
						store.syncDocumentFacts({
							scopeKind,
							scopeKey,
							facts: activeFacts,
							eventTs: nowMs,
						})
					} catch {
						// Best-effort retirement of archived status facts.
					}
				}
			}
		}
	}

	if (dryRun) {
		for (const plan of plans) {
			plan.actualChangedFiles = plan.plannedChangedFiles.slice()
		}
	}

	if (!dryRun && !aborted && store) {
		try {
			store.db?.exec('PRAGMA optimize')
		} catch {
			// Best-effort SQLite stats update.
		}
	}

	const deduplicated = plans.reduce((sum, p) => sum + p.deduplicated, 0)
	const shardedTopics = plans.flatMap((p) => p.shardedTopics)
	const promotedTopics = [...new Set(plans.flatMap((p) => p.promotedTopics ?? []))]
	const foldedTopics = [...new Set(plans.flatMap((p) => p.foldedTopics ?? []))]
	const factsSynced = plans.reduce((sum, p) => sum + (p.factsSynced ?? 0), 0)
	const shardTargets = []
	const shardTargetKeys = new Set()
	for (const plan of plans) {
		const scope = plan.target.scope === 'workspace' ? 'workspace' : 'global'
		const scopeKey = scope === 'workspace' ? plan.target.displayScopeKey : ''
		for (const slug of plan.shardedTopics ?? []) {
			const key = scope + '\0' + scopeKey + '\0' + slug
			if (shardTargetKeys.has(key)) continue
			shardTargetKeys.add(key)
			shardTargets.push({ slug, scope, scopeKey })
		}
	}

	const globalPlan = plans.find((p) => p.target.scope === 'global')
	const workspacePlans = plans.filter((p) => p.target.scope === 'workspace')
	const docChangedFiles = (plan) => {
		if (dryRun) return plan.plannedChangedFiles.slice()
		if (aborted) return []
		if (plan.committed === false && plan.partialFailure !== true) return []
		return (plan.actualChangedFiles ?? []).slice()
	}
	const globalReport = serializeDocReport(globalPlan, docChangedFiles(globalPlan))
	const workspaceReports = workspacePlans.map((plan) => ({
		scopeKey: plan.target.displayScopeKey,
		workspaceName: plan.target.workspaceName || plan.target.displayScopeKey,
		...serializeDocReport(plan, docChangedFiles(plan)),
	}))
	const overBudgetDocs = [globalReport, ...workspaceReports].flatMap((rep) => {
		const budget = Number(rep.budget) || 0
		if (budget <= 0 || !(Number(rep.charsAfter) > budget * SHARD_TRIGGER_RATIO)) return []
		return [{
			label: rep.label || 'MEMORY.md',
			chars: Number(rep.charsAfter),
			budget,
			ratio: Number((Number(rep.charsAfter) / budget).toFixed(4)),
		}]
	})

	const changedWorkspaces = workspaceReports.filter((r) => r.changed || (r.deduplicated ?? 0) > 0 || (r.shardedTopics ?? []).length > 0 || (r.promotedTopics ?? []).length > 0 || (r.foldedTopics ?? []).length > 0)
	const globalUnchanged = !globalReport.changed && (globalReport.deduplicated ?? 0) === 0 && (globalReport.shardedTopics ?? []).length === 0 && (globalReport.promotedTopics ?? []).length === 0 && (globalReport.foldedTopics ?? []).length === 0
	const onlySingleWorkspace = workspaceReports.length === 1 && changedWorkspaces.length === 1 && globalUnchanged
	const activityScopeKey = onlySingleWorkspace ? workspaceReports[0].scopeKey : ''
	if (!dryRun && !aborted) {
		try {
			store?.db
				?.prepare(
					"INSERT INTO meta (key, value, updated_at) VALUES ('last_consolidation_at', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
				)
				.run(String(nowMs), nowMs)
		} catch {
			// Optional metadata on mocked or older stores.
		}
	}
	if (!dryRun && !aborted && store && typeof store.recordActivity === 'function' && (deduplicated > 0 || shardedTopics.length > 0 || promotedTopics.length > 0 || foldedTopics.length > 0 || factsSynced > 0)) {
		try {
			let activitySubtitle = '去重 ' + deduplicated + ' 条 · 拆页 ' + shardedTopics.length + ' 个 · 事实 ' + factsSynced + ' 条'
			if (promotedTopics.length > 0) activitySubtitle += ' · 回升 ' + promotedTopics.length + ' 个专题'
			if (foldedTopics.length > 0) activitySubtitle += ' · 回并 ' + foldedTopics.length + ' 个专题'
			store.recordActivity({
				actor: 'system',
				kind: 'consolidate',
				title: '完成了记忆整理',
				subtitle: activitySubtitle,
				target: activityScopeKey !== '' ? 'ws:' + activityScopeKey : 'global-memory',
				detail: {
					deduplicated,
					shardedTopics,
					promotedTopics,
					foldedTopics,
					shardTargets,
					factsSynced,
					scopeKey: activityScopeKey,
					snapshotId,
					auto: options.autoSafeOnly === true,
				},
			})
		} catch {
			// Best-effort activity recording.
		}
	}

	const retiredPreview = [
		...globalReport.retiredPreview.map((item) => ({
			...item,
			scope: 'global',
			scopeKey: '',
			label: 'MEMORY.md',
		})),
		...workspaceReports.flatMap((r) =>
			(r.retiredPreview ?? []).map((item) => ({
				...item,
				scope: 'workspace',
				scopeKey: r.scopeKey,
				label: (r.workspaceName || r.scopeKey) + ' / MEMORY.md',
			})),
		),
	].slice(0, 20)
	const shardPreviews = [
		...globalReport.shardPreviews.map((item) => ({ ...item, scope: 'global', scopeKey: '', workspaceName: '' })),
		...workspaceReports.flatMap((r) =>
			(r.shardPreviews ?? []).map((item) => ({
				...item,
				scope: 'workspace',
				scopeKey: r.scopeKey,
				workspaceName: r.workspaceName || r.scopeKey,
			})),
		),
	]
	const items = [
		...globalReport.items,
		...workspaceReports.flatMap((r) => r.items),
	]
	const conflicts = items.filter((item) => item.kind === 'conflict')
	const moves = [
		...globalReport.moves,
		...workspaceReports.flatMap((r) => r.moves),
	]
	const protectedEntries = [
		...globalReport.protectedEntries,
		...workspaceReports.flatMap((r) => r.protectedEntries),
	]
	const protectedSkipped = globalReport.protectedSkipped + workspaceReports.reduce((sum, r) => sum + r.protectedSkipped, 0)
	const changedFiles = dryRun ? plannedFiles.slice() : (aborted ? [] : actualChangedFiles.slice())

	const archivedStaleCount = plans.reduce((sum, p) => sum + (p.archivedStaleCount ?? 0), 0)
	const archivePreview = plans.flatMap((p) => p.archivePreview ?? []).slice(0, 20)
	const report = {
		dryRun,
		deduplicated,
		shardedTopics,
		promotedTopics,
		foldedTopics,
		archivedStaleCount,
		archivePreview,
		shardTargets,
		retiredPreview,
		shardPreviews,
		factsSynced,
		global: globalReport,
		workspaces: workspaceReports,
		snapshotId,
		changedFiles,
		protectedSkipped,
		protectedLabels: [...PROTECTED_LABELS],
		protectedEntries,
		moves,
		movePreviews: moves,
		items,
		radar: items,
		conflicts,
		overBudgetDocs,
	}
	if (snapshotError !== null) report.snapshotError = snapshotError
	return report
}

/** Run a deterministic consolidation pass synchronously across global MEMORY.md, selected workspace MEMORY.md(s), topics, facts and graph tables. */
export function consolidateMemory(options = {}) {
	return runConsolidation(options, null)
}

/** Async semantic-enhanced consolidation entry. */
export async function consolidateMemoryWithSemantic(options = {}) {
	const targets = resolveConsolidationTargets(options.home, options)
	const embed = options.embedPassages
	const byTarget = new Map()
	if (typeof embed === 'function') {
		for (const target of targets) {
			const existing = readMuseFile(target.filePath)
			if (!existing.exists || existing.content.trim() === '') {
				byTarget.set(target.filePath, new Map())
				continue
			}
			const texts = collectCandidateTexts(existing.content)
			if (texts.length === 0) {
				byTarget.set(target.filePath, new Map())
				continue
			}
			let vectors = null
			try {
				vectors = await embed(texts)
			} catch {
				vectors = null
			}
			const map = new Map()
			if (Array.isArray(vectors)) {
				const limit = Math.min(texts.length, vectors.length)
				for (let i = 0; i < limit; i += 1) {
					const unit = normalizeVector(vectors[i])
					if (unit !== null) map.set(texts[i], unit)
				}
			}
			byTarget.set(target.filePath, map)
		}
	}
	return runConsolidation(options, byTarget)
}

export default consolidateMemory
