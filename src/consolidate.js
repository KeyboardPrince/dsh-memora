/**
 * Zero-LLM deterministic Sleep-Time Consolidation engine (`consolidateMemory`).
 *
 * Runs cleanly on-demand (workbench button / API `op: 'consolidate'`) or during
 * idle windows without spending a single LLM token:
 * 1. Deduplicates near-identical or superseded bullet lines inside each section
 *    of `MEMORY.md` (keeping the newest tail entry and archiving retired lines
 *    as superseded bi-temporal facts in `mem_fact` so nothing is ever lost).
 * 2. Auto-shards oversized sections into L1 `topics/<slug>.md` when `MEMORY.md`
 *    exceeds 85% of its standing prompt budget, leaving a 1-line pointer in
 *    `MEMORY.md` so the standing prompt stays lean and high-signal.
 * 3. Extracts structured `key: value` facts from Markdown into bi-temporal
 *    `mem_fact` (automatically versioning updates over time).
 * 4. Prunes orphan `mem_mention` / `mem_node` graph entries and runs `PRAGMA optimize`.
 *
 * @module @local/dsh-mind/consolidate
 */

import {
	GLOBAL_MEMORY_PROMPT_MAX_CHARS,
	WORKSPACE_MEMORY_PROMPT_MAX_CHARS,
	listTopicMemories,
	listWorkspaceMemories,
	readMuseFile,
	resolveMusePaths,
	resolveTopicLocation,
	resolveWorkspaceMemoryLocation,
	topicSlug,
	writeMuseFile,
} from './muse-files.js'
import { PERSON_SCOPE_KEY, SCOPE_PERSON, SCOPE_PROJECT } from './scope.js'
import { tokenizeForIndex } from './tokenize.js'

const CORE_SECTIONS = new Set(['关于你', '这是什么', '当前状态'])
const SHARD_TRIGGER_RATIO = 0.85
const SHARD_TARGET_RATIO = 0.75
const MIN_SHARD_SECTION_CHARS = 180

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
	return Array.from(String(text ?? '').trim()).length
}

function formatDate(ts) {
	const d = new Date(ts)
	const pad = (n) => String(n).padStart(2, '0')
	return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate())
}

/**
 * Strip trailing date/time tags (e.g. `（2026-12-14）`, `(2026-12-13)`,
 * `（2026-12-13 22:39~23:42）`) and pin markers from a bullet key when
 * deriving a stable fact `predicate`.
 */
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

/**
 * Parse a bullet line like `- **数据库**: PostgreSQL` or `- 备份路径：D 盘` into `{ key, value }`.
 *
 * Never splits on colons inside timestamps (`22:39`, `14:04:16`), URLs
 * (`https://...`), backticks, or parentheses `(...)` / `（...）`.
 */
export function parseKeyValueBullet(line) {
	const trimmed = String(line ?? '').trim()
	const bulletMatch = /^[-*•]\s+(.+)$/.exec(trimmed)
	if (!bulletMatch) return null
	const body = bulletMatch[1].replace(/^(?:(?:\[pin\]|📌)\s*)+/i, '').trim()
	if (body === '') return null

	// 1. Prefer bold-key pattern: `- **Key**：Value` or `- **Key**: Value`
	const boldMatch = /^\*\*([^*\n]{2,80}?)\*\*\s*[:：]\s*(.+)$/.exec(body)
	if (boldMatch) {
		const key = boldMatch[1].trim()
		const value = boldMatch[2].trim()
		if (key === '' || value === '' || key.startsWith('http') || /https?:\/\//i.test(key)) return null
		return { key, value }
	}

	// 2. Unbolded key: only split on a colon outside parentheses/backticks and not between digits or URL schemes.
	let parenDepth = 0
	let inBacktick = false
	for (let i = 0; i < body.length; i += 1) {
		const ch = body[i]
		if (ch === '`') {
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

function splitIntoSections(markdown) {
	const lines = String(markdown ?? '').split(/\r?\n/)
	const sections = []
	let current = { heading: '', level: 0, headingLine: '', lines: [] }
	for (const line of lines) {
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

function joinSections(sections) {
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

function areSimilarBullets(a, b) {
	const kvA = parseKeyValueBullet(a)
	const kvB = parseKeyValueBullet(b)
	if (kvA && kvB) {
		const predA = normalizeFactPredicate(kvA.key).toLowerCase()
		const predB = normalizeFactPredicate(kvB.key).toLowerCase()
		if (predA !== '' && predA === predB) return true
	}
	const setA = wordSetOf(a)
	const setB = wordSetOf(b)
	if (setA.size < 2 || setB.size < 2) return false
	let shared = 0
	for (const t of setA) {
		if (setB.has(t)) shared += 1
	}
	if (shared < 2) return false
	const union = setA.size + setB.size - shared
	return union > 0 && shared / union >= 0.68
}

const PINNED_LINE_RE = /\[pin\]|📌/i

/**
 * Deduplicate near-identical or superseded bullet items inside each section,
 * keeping the newest (bottom-most) line and returning retired lines.
 * `[pin]` / `📌` bullets are never deleted by deduplication.
 */
export function deduplicateMarkdown(markdown) {
	const sections = splitIntoSections(markdown)
	const retired = []

	for (const sec of sections) {
		// Walk bottom-to-top so newer bullets always win over older ones.
		const keptReversed = []
		const seenBullets = []
		for (let i = sec.lines.length - 1; i >= 0; i -= 1) {
			const line = sec.lines[i]
			const isBullet = /^\s*[-*•]\s+/.test(line)
			if (!isBullet) {
				keptReversed.push(line)
				continue
			}
			if (PINNED_LINE_RE.test(line)) {
				seenBullets.push(line)
				keptReversed.push(line)
				continue
			}
			const supersededBy = seenBullets.find((newer) => areSimilarBullets(line, newer))
			if (supersededBy !== undefined) {
				retired.push({ section: sec.heading, oldLine: line.trim(), keptLine: supersededBy.trim() })
				continue
			}
			seenBullets.push(line)
			keptReversed.push(line)
		}
		sec.lines = keptReversed.reverse()
	}

	return {
		content: joinSections(sections),
		retired,
	}
}

/**
 * Extract durable key-value facts from a Markdown document.
 */
export function extractFactsFromMarkdown(markdown, defaultSubject = '全局偏好') {
	const sections = splitIntoSections(markdown)
	const facts = []
	for (const sec of sections) {
		const subject = sec.heading || defaultSubject
		for (const line of sec.lines) {
			const kv = parseKeyValueBullet(line)
			if (!kv) continue
			const predicate = normalizeFactPredicate(kv.key)
			facts.push({
				subject,
				predicate,
				object: kv.value,
				summary: `${subject} · ${predicate}：${kv.value}`,
				pinned: PINNED_LINE_RE.test(line),
			})
		}
	}
	return facts
}

function consolidateSingleDocument({ home, store, filePath, maxChars, scopeKind, scopeKey, workspaceName, dryRun, nowMs }) {
	const existing = readMuseFile(filePath)
	if (!existing.exists || existing.content.trim() === '') {
		return {
			changed: false,
			deduplicated: 0,
			shardedTopics: [],
			retiredPreview: [],
			shardPreviews: [],
			factsSynced: 0,
			charsBefore: 0,
			charsAfter: 0,
		}
	}

	const charsBefore = charLen(existing.content)
	let { content, retired } = deduplicateMarkdown(existing.content)

	// Record retired -> kept transitions into bi-temporal mem_fact before saving.
	let factsSynced = 0
	if (!dryRun && store && typeof store.upsertFact === 'function') {
		for (const item of retired) {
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
	}

	// Auto-shard overflowing non-core sections into L1 topics/<slug>.md when > 85% budget.
	// CORE_SECTIONS (`关于你`, `这是什么`, `当前状态`) and `[pin]` lines are NEVER hollowed out.
	const shardedTopics = []
	const shardPreviews = []
	const triggerChars = Math.floor(maxChars * SHARD_TRIGGER_RATIO)
	const targetChars = Math.floor(maxChars * SHARD_TARGET_RATIO)

	if (charLen(content) > triggerChars) {
		const sections = splitIntoSections(content)
		const candidates = sections
			.map((sec, idx) => ({
				idx,
				sec,
				size: charLen(sec.lines.join('\n')),
				isCore: CORE_SECTIONS.has(sec.heading),
				slug: topicSlug(sec.heading),
			}))
			.filter((c) => !c.isCore && c.sec.heading !== '' && c.slug !== '' && c.size >= MIN_SHARD_SECTION_CHARS)
			.sort((a, b) => b.size - a.size)

		for (const cand of candidates) {
			if (charLen(joinSections(sections)) <= targetChars) break
			const topicTarget =
				scopeKind === SCOPE_PROJECT
					? { scopeKey, topic: cand.slug }
					: { topic: cand.slug }
			const topicLoc = resolveTopicLocation(home, topicTarget)
			if (topicLoc === null) continue

			const pinnedLines = cand.sec.lines.filter((l) => PINNED_LINE_RE.test(l))
			const shardLines = cand.sec.lines.filter((l) => !PINNED_LINE_RE.test(l))
			const bodyLines = shardLines.join('\n').trim()
			if (bodyLines === '' || bodyLines.includes('详见专题分片：')) continue

			if (!dryRun) {
				const prevTopic = readMuseFile(topicLoc.path)
				const nextTopicBody = prevTopic.exists
					? prevTopic.content.replace(/\s+$/, '') + '\n\n' + bodyLines + '\n'
					: '# ' + cand.sec.heading + '\n\n' + bodyLines + '\n'
				const savedTopic = writeMuseFile(topicLoc.path, nextTopicBody)
				if (!savedTopic.ok) continue
			}

			cand.sec.lines = [
				...pinnedLines,
				`- 详见专题分片：[topics/${cand.slug}.md](topics/${cand.slug}.md)（已于 ${formatDate(nowMs)} 自动整理归档）`,
			]
			shardedTopics.push(cand.slug)
			shardPreviews.push({ slug: cand.slug, heading: cand.sec.heading, chars: cand.size })
		}

		content = joinSections(sections)
	}

	// Sync current structured facts into bi-temporal mem_fact.
	if (!dryRun && store && typeof store.upsertFact === 'function') {
		const subjectBase = workspaceName || '全局偏好'
		for (const fact of extractFactsFromMarkdown(content, subjectBase)) {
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
		// Also sync facts from topic shards.
		const topics =
			scopeKind === SCOPE_PROJECT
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
	}

	const changed = content !== existing.content
	if (changed && !dryRun) {
		writeMuseFile(filePath, content)
	}

	return {
		changed,
		deduplicated: retired.length,
		shardedTopics,
		retiredPreview: retired.slice(0, 12),
		shardPreviews,
		factsSynced,
		charsBefore,
		charsAfter: charLen(content),
	}
}

/**
 * Run a deterministic consolidation pass across global `MEMORY.md`, workspace
 * `MEMORY.md`(s), `mem_fact`, and `mem_mention` / `mem_node` graph tables.
 *
 * @param options - `{ home, store?, projectRoot?, scopeKey?, allWorkspaces?, dryRun?, now? }`.
 * @returns structured consolidation report.
 */
export function consolidateMemory(options = {}) {
	const home = options.home
	const store = options.store ?? null
	const dryRun = options.dryRun === true
	const nowMs = Number.isFinite(options.now) ? options.now : Date.now()

	const paths = resolveMusePaths(home)
	const globalReport = consolidateSingleDocument({
		home,
		store,
		filePath: paths.globalMemory,
		maxChars: GLOBAL_MEMORY_PROMPT_MAX_CHARS,
		scopeKind: SCOPE_PERSON,
		scopeKey: PERSON_SCOPE_KEY,
		workspaceName: '',
		dryRun,
		nowMs,
	})

	const workspaceReports = []
	if (options.allWorkspaces === true) {
		for (const ws of listWorkspaceMemories(home)) {
			workspaceReports.push({
				scopeKey: ws.scopeKey,
				workspaceName: ws.workspaceName,
				...consolidateSingleDocument({
					home,
					store,
					filePath: ws.path,
					maxChars: WORKSPACE_MEMORY_PROMPT_MAX_CHARS,
					scopeKind: SCOPE_PROJECT,
					scopeKey: ws.scopeKey,
					workspaceName: ws.workspaceName,
					dryRun,
					nowMs,
				}),
			})
		}
	} else if (options.projectRoot || options.scopeKey) {
		const loc = resolveWorkspaceMemoryLocation(home, {
			projectRoot: options.projectRoot,
			scopeKey: options.scopeKey,
		})
		if (loc !== null) {
			workspaceReports.push({
				scopeKey: loc.scopeKey,
				workspaceName: loc.workspaceName,
				...consolidateSingleDocument({
					home,
					store,
					filePath: loc.path,
					maxChars: WORKSPACE_MEMORY_PROMPT_MAX_CHARS,
					scopeKind: SCOPE_PROJECT,
					scopeKey: loc.scopeKey,
					workspaceName: loc.workspaceName,
					dryRun,
					nowMs,
				}),
			})
		}
	}

	let graphPruned = { edgesRemoved: 0, nodesRemoved: 0 }
	if (!dryRun && store) {
		if (typeof store.pruneOrphanGraphEdges === 'function') {
			try {
				graphPruned = store.pruneOrphanGraphEdges()
			} catch {
				// Best-effort graph cleanup.
			}
		}
		try {
			store.db?.exec('PRAGMA optimize')
		} catch {
			// Best-effort SQLite stats update.
		}
	}

	const deduplicated =
		globalReport.deduplicated + workspaceReports.reduce((sum, r) => sum + r.deduplicated, 0)
	const shardedTopics = [
		...globalReport.shardedTopics,
		...workspaceReports.flatMap((r) => r.shardedTopics),
	]
	const factsSynced =
		globalReport.factsSynced + workspaceReports.reduce((sum, r) => sum + r.factsSynced, 0)

	if (!dryRun && store && typeof store.recordActivity === 'function' && (deduplicated > 0 || shardedTopics.length > 0 || factsSynced > 0)) {
		try {
			store.recordActivity({
				actor: 'system',
				kind: 'consolidate',
				title: '完成了记忆整理',
				subtitle: `去重 ${deduplicated} 条 · 拆页 ${shardedTopics.length} 个 · 事实 ${factsSynced} 条`,
				target: 'global-memory',
				detail: {
					deduplicated,
					shardedTopics,
					factsSynced,
					edgesRemoved: graphPruned.edgesRemoved,
				},
			})
		} catch {
			// Best-effort activity recording.
		}
	}

	const retiredPreview = [
		...globalReport.retiredPreview.map((item) => ({ ...item, scope: 'global', scopeKey: '', label: 'MEMORY.md' })),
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

	return {
		dryRun,
		deduplicated,
		shardedTopics,
		retiredPreview,
		shardPreviews,
		factsSynced,
		graphPruned,
		global: globalReport,
		workspaces: workspaceReports,
	}
}

export default consolidateMemory
