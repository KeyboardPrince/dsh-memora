/** Idle silent maintenance & gentle health reminders. */

import { statSync } from 'node:fs'
import { join } from 'node:path'

import { resolveMemoryBudget } from './config.js'
import { consolidateMemory, extractFactsFromMarkdown, findLongL0Entries, isArchivalSectionName } from './consolidate.js'
import {
	effectiveCharCount,
	listTopicMemories,
	listWorkspaceMemories,
	listWorkspaceTopicScopes,
	readMuseFile,
	resolveMusePaths,
	stripHtmlComments,
} from './muse-files.js'
import { PERSON_SCOPE_KEY, SCOPE_PERSON, SCOPE_PROJECT } from './scope.js'
import { slimExpiredAiRaws } from './skeleton-slim.js'
import { pruneConsolidateSnapshots } from './slim-snapshots.js'
import { TOPIC_HEAT_WINDOW_MS, inspectTopicScope } from './topic-health.js'

export const DEFAULT_IDLE_MINUTES = 5
export const IDLE_MIN_INTERVAL_MS = 60_000
export const BUDGET_REMINDER_RATIO = 0.85

function charCount(text) {
	return effectiveCharCount(text)
}

function fileSize(path) {
	try {
		return statSync(path).size
	} catch {
		return 0
	}
}

function safeCall(fn, fallback) {
	try {
		return fn()
	} catch {
		return fallback
	}
}

/** Sync the derived `mem_fact` ledger from the current Markdown documents without modifying any document or fact that the user pinned / wrote manually. */
export function syncDocumentLedger({ home, store, now = Date.now() }) {
	if (!store || typeof store.syncDocumentFacts !== 'function') {
		return { scopes: 0, upserted: 0, unchanged: 0, retired: 0, skipped: true }
	}
	const paths = resolveMusePaths(home)
	const totals = { scopes: 0, upserted: 0, unchanged: 0, retired: 0, coalesced: 0, skipped: false }
	const runScope = (scopeKind, scopeKey, docs, defaultSubject) => {
		const facts = []
		for (const doc of docs) {
			if (!doc || typeof doc.content !== 'string' || doc.content.trim() === '') continue
			facts.push(...extractFactsFromMarkdown(doc.content, doc.defaultSubject ?? defaultSubject))
		}
		const res = safeCall(
			() =>
				store.syncDocumentFacts({
					scopeKind,
					scopeKey,
					facts,
					eventTs: now,
					coalesceWindowMs: 0,
				}),
			null,
		)
		if (res === null || typeof res !== 'object') return
		totals.scopes += 1
		totals.upserted += Number(res.upserted ?? 0)
		totals.unchanged += Number(res.unchanged ?? 0)
		totals.retired += Number(res.retired ?? 0)
		totals.coalesced += Number(res.coalesced ?? 0)
	}
	try {
		const globalDoc = readMuseFile(paths.globalMemory)
		const globalTopics = listTopicMemories(home).map((t) => ({ content: t.content, defaultSubject: t.topic }))
		runScope(SCOPE_PERSON, PERSON_SCOPE_KEY, [globalDoc, ...globalTopics], '全局偏好')
		for (const ws of listWorkspaceMemories(home)) {
			const wsFile = readMuseFile(ws.path)
			const wsTopics = listTopicMemories(home, { scopeKey: ws.scopeKey }).map((t) => ({
				content: t.content,
				defaultSubject: t.topic,
			}))
			runScope(SCOPE_PROJECT, ws.scopeKey, [wsFile, ...wsTopics], ws.workspaceName || '项目记忆')
		}
	} catch {
		// Best-effort: an unreadable doc must never break idle maintenance.
	}
	return totals
}

/** Run one silent maintenance pass with low-risk housekeeping. */
export function runIdleMaintenance(options = {}) {
	const nowMs = Number.isFinite(options.now) ? options.now : Date.now()
	const store = options.store ?? null
	const home = options.home
	const DAY_MS = 86_400_000
	const aiSlimDays = Number.isFinite(options.aiSlimDays) ? Math.max(0, Math.floor(options.aiSlimDays)) : 30
	const trashDays = Number.isFinite(options.trashDays) ? Math.max(0, Math.floor(options.trashDays)) : 30
	const autoConsolidate = options.autoConsolidate !== false
	const snapshotMaxKeep = Number.isFinite(options.snapshotMaxKeep) ? Math.max(1, Math.floor(options.snapshotMaxKeep)) : 25
	const snapshotMaxAgeDays = Number.isFinite(options.snapshotMaxAgeDays)
		? Math.max(0, options.snapshotMaxAgeDays)
		: 14
	const report = {
		at: nowMs,
		documentsTouched: 0,
		snapshotsPruned: { removed: 0, kept: 0 },
		aiSlimmed: null,
		coldVectorsUnloaded: null,
		trashPurged: 0,
		autoConsolidated: null,
		echo: null,
		segmentedFts: 0,
		ledger: null,
		factsPruned: null,
		optimized: false,
		indexResumeRequested: false,
	}

	if (typeof home === 'string' && home !== '') {
		report.snapshotsPruned = safeCall(
			() => pruneConsolidateSnapshots(home, { maxKeep: snapshotMaxKeep, maxAgeMs: snapshotMaxAgeDays * DAY_MS, now: nowMs }),
			{ removed: 0, kept: 0 },
		)
	}

	if (store) {
		if (aiSlimDays > 0 && typeof store.db?.prepare === 'function') {
			report.aiSlimmed = safeCall(() => slimExpiredAiRaws(store, { days: aiSlimDays, now: nowMs }), null)
			const unloadedCount = Array.isArray(report.aiSlimmed?.unloadedIds) ? report.aiSlimmed.unloadedIds.length : 0
			if (unloadedCount > 0 && typeof store.recordActivity === 'function') {
				safeCall(
					() =>
						store.recordActivity({
							actor: 'system',
							kind: 'cleanup',
							title: '自动卸载过期 AI 长回复',
							subtitle: `已将 ${unloadedCount} 条超过 ${aiSlimDays} 天未引用的 AI 长回复移入回收站`,
							target: 'trash',
							detail: { kind: 'ai_slim', days: aiSlimDays, unloaded: unloadedCount },
						}),
					null,
				)
			}
		}
		if (Number.isFinite(options.coldVectorDays) && options.coldVectorDays > 0 && typeof store.unloadColdRawVectors === 'function') {
			report.coldVectorsUnloaded = safeCall(
				() => store.unloadColdRawVectors({ coldDays: Math.floor(options.coldVectorDays), now: nowMs }),
				null,
			)
		}
		if (trashDays > 0 && typeof store.purgeDeletedRaws === 'function') {
			report.trashPurged = Number(
				safeCall(() => store.purgeDeletedRaws({ olderThanMs: trashDays * DAY_MS, now: nowMs }), 0) ?? 0,
			)
			if (report.trashPurged > 0 && typeof store.recordActivity === 'function') {
				safeCall(
					() =>
						store.recordActivity({
							actor: 'system',
							kind: 'cleanup',
							title: '自动清空到期回收站',
							subtitle: `已永久清除 ${report.trashPurged} 条超过 ${trashDays} 天的回收站原话`,
							target: 'trash',
							detail: { kind: 'trash_purge', days: trashDays, purged: report.trashPurged },
						}),
					null,
				)
			}
		}
		if (typeof store.rechunkLegacyRawChunks === 'function') {
			report.rechunked = safeCall(() => store.rechunkLegacyRawChunks(), null)
		}
		if (typeof store.stripEchoRaws === 'function') {
			report.echo = safeCall(() => store.stripEchoRaws(), null)
		}
		if (typeof store.syncSegmentedFts === 'function') {
			report.segmentedFts = Number(safeCall(() => store.syncSegmentedFts(), 0) ?? 0)
		}
		if (typeof store.ensureDigestSearchIndex === 'function') {
			report.digestSearchRebuilt = Number(safeCall(() => store.ensureDigestSearchIndex(), 0) ?? 0)
		}
		if (typeof store.pruneStaleAuxEmbeddings === 'function') {
			report.staleAuxVectors = Number(safeCall(() => store.pruneStaleAuxEmbeddings(), 0) ?? 0)
		}
		report.ledger = syncDocumentLedger({ home, store, now: nowMs })
		if (typeof store.pruneHistoricalFacts === 'function') {
			report.factsPruned = safeCall(() => store.pruneHistoricalFacts({ now: nowMs }), null)
		}
		try {
			store.db?.exec('PRAGMA optimize')
			report.optimized = true
		} catch {
			// Best-effort SQLite stats refresh.
		}
		try {
			store.db
				?.prepare(
					"INSERT INTO meta (key, value, updated_at) VALUES ('last_idle_maintenance_at', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
				)
				.run(String(nowMs), nowMs)
		} catch {
			// Meta table may be absent in mocked stores.
		}
	}
	const budgetConfig = options.budgetConfig
	if (autoConsolidate && typeof home === 'string' && home !== '') {
		const preview = safeCall(
			() => consolidateMemory({ home, store, dryRun: true, autoSafeOnly: true, allWorkspaces: true, now: nowMs, budgetConfig }),
			null,
		)
		if (preview && !preview.snapshotError) {
			const docs = [preview.global, ...(preview.workspaces ?? [])].filter(Boolean)
			const nearBudget = docs.some((doc) => {
				const budget = Number(doc.budget) || 0
				return budget > 0 && Number(doc.charsBefore) / budget >= BUDGET_REMINDER_RATIO
			})
			const hasSafeChanges = Number(preview.deduplicated) > 0 || (preview.shardedTopics?.length ?? 0) > 0
			if (nearBudget || hasSafeChanges) {
				const applied = safeCall(
					() => consolidateMemory({ home, store, dryRun: false, autoSafeOnly: true, allWorkspaces: true, now: nowMs, budgetConfig }),
					null,
				)
				if (applied && !applied.dryRun && !applied.snapshotError && (applied.changedFiles?.length ?? 0) > 0) {
					report.autoConsolidated = applied
					report.documentsTouched = applied.changedFiles.length
				}
			}
		}
	}
	if (typeof options.onResumeIndex === 'function') {
		try {
			options.onResumeIndex()
			report.indexResumeRequested = true
		} catch {
			// Best-effort resume of unfinished embedding work.
		}
	}
	return report
}

/** Decide whether an idle window has opened since the last pass. Pure function. */
export function shouldRunIdleMaintenance(input = {}) {
	if (input.enabled === false) return false
	const nowMs = Number(input.now)
	if (!Number.isFinite(nowMs)) return false
	const idleMs = Math.max(IDLE_MIN_INTERVAL_MS, Number(input.idleMs) || DEFAULT_IDLE_MINUTES * 60_000)
	const lastActivityAt = Number(input.lastActivityAt) || 0
	const lastRunAt = Number(input.lastRunAt) || 0
	if (lastActivityAt <= 0) return false
	if (nowMs - lastActivityAt < idleMs) return false
	if (lastRunAt >= lastActivityAt) return false
	return true
}

/** Gentle, read-only health reminders shown in the UI. Nothing here mutates. */
export function computeHealthReminders(options = {}) {
	const home = options.home
	const store = options.store ?? null
	const budgetConfig = options.budgetConfig
	const nowMs = Number.isFinite(options.now) ? options.now : Date.now()
	const reminders = []
	const paths = resolveMusePaths(home)
	const inspectDoc = (scope, scopeKey, label, filePath, budget) => {
		const file = safeCall(() => readMuseFile(filePath), { exists: false, content: '' })
		if (!file.exists) return null
		const chars = charCount(file.content)
		const ratio = budget > 0 ? chars / budget : 0
		const entry = { scope, scopeKey, label, chars, budget, ratio: Number(ratio.toFixed(4)), updatedAt: file.updatedAt ?? null }
		if (ratio >= BUDGET_REMINDER_RATIO) {
			reminders.push({
				id: 'budget:' + scope + ':' + (scopeKey || 'global'),
				kind: 'budget',
				severity: ratio >= 1 ? 'warn' : 'info',
				scope,
				scopeKey,
				label,
				chars,
				budget,
				ratio: entry.ratio,
				message: label + ' 已用 ' + Math.round(ratio * 100) + '% 预算，可预览后整理',
			})
		}
		return entry
	}
	const docs = []
	const globalDoc = inspectDoc(SCOPE_PERSON, PERSON_SCOPE_KEY, '全体记忆', paths.globalMemory, resolveMemoryBudget(budgetConfig, { scopeKind: SCOPE_PERSON }))
	if (globalDoc) docs.push(globalDoc)
	for (const ws of safeCall(() => listWorkspaceMemories(home), [])) {
		const entry = inspectDoc(
			SCOPE_PROJECT,
			ws.scopeKey,
			ws.workspaceName || ws.scopeKey,
			ws.path,
			resolveMemoryBudget(budgetConfig, { scopeKind: SCOPE_PROJECT, scopeKey: ws.scopeKey }),
		)
		if (entry) docs.push(entry)
	}
	reminders.sort((a, b) => b.ratio - a.ratio || b.chars - a.chars || a.id.localeCompare(b.id))

	const GENERIC_HEADING_RE = /^(?:关键约定与踩坑|跨项目记忆|其他|杂项)$/
	const TRANSIENT_PATTERNS = [
		/\bcommit\s+[0-9a-f]{7,40}\b/i,
		/\b(?:main|head)\s*=\s*[0-9a-f]{7,40}\b/i,
		/\b\d+\s*\/\s*\d+\s+tests?\b/i,
		/\b\d+\s+tests?\s+passed\b/i,
		/\d+\s*个?测试(?:全部)?通过/,
		/未\s*push/i,
		/工作区干净/,
	]
	const diagnostics = []
	let genericHeadings = 0
	let transientSnapshots = 0
	let topicOverlaps = 0
	let longEntries = 0
	let soulOverlaps = 0
	let brokenTopicLinks = 0
	let orphanTopics = 0
	let similarTopics = 0
	let bloatedTopics = 0
	const topicHeat =
		store && typeof store.getTopicHeat === 'function'
			? safeCall(() => store.getTopicHeat({ windowMs: TOPIC_HEAT_WINDOW_MS, now: nowMs }), null)
			: null

	const substantiveSetOf = (markdown) => {
		const out = new Set()
		for (const rawLine of stripHtmlComments(String(markdown ?? '')).split(/\r?\n/)) {
			const line = rawLine.trim()
			if (line === '' || /^#{1,6}\s+/.test(line) || /详见专题分片/.test(line)) continue
			if (Array.from(line).length >= 12) out.add(line)
		}
		return out
	}

	const soulFile = safeCall(() => readMuseFile(paths.soul), { exists: false, content: '' })
	const soulLines = soulFile.exists ? substantiveSetOf(soulFile.content) : new Set()

	const inspectDiagnosticsForDoc = (scope, scopeKey, label, filePath, topicTarget) => {
		const file = safeCall(() => readMuseFile(filePath), { exists: false, content: '', updatedAt: null })
		const topics = safeCall(() => listTopicMemories(home, topicTarget), [])
		if (file.exists) {
			const stripped = stripHtmlComments(String(file.content ?? ''))
			const lines = stripped.split(/\r?\n/)
			for (const rawLine of lines) {
				const line = rawLine.trim()
				const hMatch = /^#{2,6}\s+(.+)$/.exec(line)
				if (hMatch) {
					const heading = hMatch[1].trim()
					if (GENERIC_HEADING_RE.test(heading)) {
						genericHeadings += 1
						diagnostics.push({
							id: 'generic_heading:' + scope + ':' + (scopeKey || 'global') + ':' + heading,
							kind: 'generic_heading',
							severity: 'info',
							scope,
							scopeKey,
							label,
							message: label + ' 存在宽泛标题「' + heading + '」，建议改为具体职责标题',
						})
					}
					continue
				}
				if (line === '' || /详见专题分片/.test(line)) continue
				if (TRANSIENT_PATTERNS.some((re) => re.test(line))) {
					transientSnapshots += 1
					const snippet = Array.from(line).slice(0, 40).join('')
					diagnostics.push({
						id: 'transient_snapshot:' + scope + ':' + (scopeKey || 'global') + ':' + snippet,
						kind: 'transient_snapshot',
						severity: 'info',
						scope,
						scopeKey,
						label,
						message: label + ' 包含瞬时快照条目：' + snippet,
					})
				}
			}

			for (const entry of findLongL0Entries(file.content)) {
				longEntries += 1
				diagnostics.push({
					id: 'long_entry:' + scope + ':' + (scopeKey || 'global') + ':' + entry.snippet,
					kind: 'long_entry',
					severity: 'info',
					scope,
					scopeKey,
					label,
					chars: entry.chars,
					message: label + ' 存在超长条目（' + entry.chars + ' 字），建议拆入专题并保留短指针：' + entry.snippet,
				})
			}

			const docLines = substantiveSetOf(file.content)
			if (docLines.size > 0 && soulLines.size > 0) {
				for (const line of docLines) {
					if (soulLines.has(line)) {
						soulOverlaps += 1
						const snippet = Array.from(line).slice(0, 40).join('')
						diagnostics.push({
							id: 'soul_overlap:' + scope + ':' + (scopeKey || 'global') + ':' + snippet,
							kind: 'soul_overlap',
							severity: 'info',
							scope,
							scopeKey,
							label,
							message: label + ' 与 SOUL.md 存在重复行，建议从 MEMORY.md 去重：' + snippet,
						})
					}
				}
			}
			if (docLines.size > 0) {
				for (const topic of topics) {
					if (!topic || isArchivalSectionName(topic.topic)) continue
					const topicLines = substantiveSetOf(topic.content)
					for (const line of topicLines) {
						if (docLines.has(line)) {
							topicOverlaps += 1
							const snippet = Array.from(line).slice(0, 40).join('')
							diagnostics.push({
								id: 'topic_overlap:' + scope + ':' + (scopeKey || 'global') + ':' + topic.topic + ':' + snippet,
								kind: 'topic_overlap',
								severity: 'info',
								scope,
								scopeKey,
								label,
								message: label + ' 与专题「' + topic.topic + '」存在重复行：' + snippet,
							})
						}
					}
				}
			}
		}

		const topicReport = inspectTopicScope({
			scope,
			scopeKey,
			label,
			memory: {
				content: file.exists ? String(file.content ?? '') : '',
				updatedAt: file.exists ? (file.updatedAt ?? null) : null,
			},
			topics,
			heat: topicHeat,
			nowMs,
		})
		diagnostics.push(...topicReport.diagnostics)
		brokenTopicLinks += topicReport.metrics.brokenTopicLinks
		orphanTopics += topicReport.metrics.orphanTopics
		similarTopics += topicReport.metrics.similarTopics
		bloatedTopics += topicReport.metrics.bloatedTopics
	}

	inspectDiagnosticsForDoc(SCOPE_PERSON, PERSON_SCOPE_KEY, '全体记忆', paths.globalMemory, {})
	for (const ws of safeCall(() => listWorkspaceTopicScopes(home), [])) {
		inspectDiagnosticsForDoc(
			SCOPE_PROJECT,
			ws.scopeKey,
			ws.workspaceName || ws.scopeKey,
			ws.memoryPath,
			{ scopeKey: ws.scopeKey },
		)
	}

	const activeFactsByScope = {}
	safeCall(() => {
		if (!store?.db || typeof store.db.prepare !== 'function') return
		const rows = store.db
			.prepare('SELECT scope_kind, scope_key, COUNT(*) AS cnt FROM mem_fact WHERE valid_to IS NULL GROUP BY scope_kind, scope_key')
			.all()
		for (const row of Array.isArray(rows) ? rows : []) {
			const sk = (row.scope_kind || '') + ':' + (row.scope_key || '')
			activeFactsByScope[sk] = Number(row.cnt ?? 0)
			diagnostics.push({
				id: 'active_facts:' + sk,
				kind: 'active_facts',
				severity: 'info',
				scope: row.scope_kind || '',
				scopeKey: row.scope_key || '',
				label: row.scope_key || 'global',
				message: sk + ' 当前活跃事实数：' + Number(row.cnt ?? 0),
			})
		}
	}, undefined)

	diagnostics.sort(
		(a, b) =>
			a.kind.localeCompare(b.kind) ||
			String(a.scopeKey ?? '').localeCompare(String(b.scopeKey ?? '')) ||
			a.id.localeCompare(b.id),
	)

	let dbBytes = 0
	let walBytes = 0
	let vecBytes = 0
	const dbPath = typeof store?.path === 'string' ? store.path : join(paths.root, 'mind.db')
	dbBytes = fileSize(dbPath)
	walBytes = fileSize(dbPath + '-wal')
	vecBytes = fileSize(join(paths.root, 'mind.vec.bin'))
	const engine = safeCall(() => (typeof store?.getEngineStats === 'function' ? store.getEngineStats() : null), null)

	let lastMaintenanceAt = null
	let lastConsolidationAt = null
	try {
		const row = store?.db?.prepare("SELECT value FROM meta WHERE key = 'last_idle_maintenance_at'").get()
		if (row && Number.isFinite(Number(row.value))) lastMaintenanceAt = Number(row.value)
	} catch {
		// optional meta
	}
	try {
		const row = store?.db?.prepare("SELECT value FROM meta WHERE key = 'last_consolidation_at'").get()
		if (row && Number.isFinite(Number(row.value))) lastConsolidationAt = Number(row.value)
	} catch {
		// optional meta
	}
	let consolidationPreview = null
	if (typeof home === 'string' && home !== '') {
		consolidationPreview = safeCall(
			() =>
				consolidateMemory({
					home,
					store,
					dryRun: true,
					autoSafeOnly: true,
					allWorkspaces: true,
					budgetConfig,
				}),
			null,
		)
	}
	const safeChanges = consolidationPreview
		? Number(consolidationPreview.deduplicated ?? 0) +
			(Array.isArray(consolidationPreview.shardedTopics) ? consolidationPreview.shardedTopics.length : 0)
		: 0
	const consolidation = {
		lastAt: lastConsolidationAt,
		conflictCount: Array.isArray(consolidationPreview?.conflicts) ? consolidationPreview.conflicts.length : 0,
		safeChanges,
		protectedSkipped: Number(consolidationPreview?.protectedSkipped ?? 0),
	}

	return {
		reminders,
		diagnostics,
		metrics: {
			genericHeadings,
			transientSnapshots,
			topicOverlaps,
			longEntries,
			soulOverlaps,
			brokenTopicLinks,
			orphanTopics,
			similarTopics,
			bloatedTopics,
			activeFactsByScope,
		},
		health: {
			docs,
			storage: { dbBytes, walBytes, vecBytes, totalBytes: dbBytes + walBytes + vecBytes },
			engine: engine
				? {
						raws: Number(engine.raws ?? 0),
						embeddedRaws: Number(engine.embeddedRaws ?? 0),
						chunks: Number(engine.chunks ?? 0),
						digests: Number(engine.digests ?? 0),
						activeFacts: Number(engine.activeFacts ?? 0),
						supersededFacts: Number(engine.supersededFacts ?? 0),
						totalFacts: Number(engine.totalFacts ?? 0),
						nodes: Number(engine.nodes ?? 0),
						edges: Number(engine.edges ?? 0),
					}
				: null,
			lastMaintenanceAt,
			consolidation,
		},
	}
}

export default runIdleMaintenance
