/** Host half of the `dsh-mind` workbench panel & sidebar inspector. */

import { spawn } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { basename, isAbsolute, relative } from 'node:path'

import { resolveMemoryBudget } from './config.js'
import { runDeepDream } from './deep-dream.js'
import { createDreamModelCache, resolveDreamModelEfforts } from './dream-models.js'
import { runDreamSelftest } from './dream-selftest.js'
import {
	consolidateMemory,
	consolidateMemoryWithSemantic,
	joinSections,
	normalizeFactPredicate,
	parseKeyValueBullet,
	parseSectionBlocks,
	splitIntoSections,
} from './consolidate.js'
import { EMBED_CLOSED, EMBED_IDLE, EMBED_LOADING, EMBED_READY, EMBED_UNAVAILABLE } from './embed-protocol.js'
import { parseTimeBound } from './host-tools.js'
import { recordRecallMuteEvent } from './recall-observability.js'
import { computeCodeDrift } from './store-raw.js'
import { captureGitFileBlobs, projectDigestForPanel } from './tool-digest.js'
import { findProjectRootOrNull, resetIdentityCache, resolveSoulHome } from './identity.js'
import {
	GLOBAL_MEMORY_PROMPT_MAX_CHARS,
	WORKSPACE_MEMORY_PROMPT_MAX_CHARS,
	defaultWorkspaceMemoryTemplate,
	deleteTopicMemory,
	deleteWorkspaceMemory,
	effectiveCharCount,
	ensureMuseFiles,
	isValidWorkspaceScopeKey,
	listTopicMemories,
	listTopicStats,
	listWorkspaceMemories,
	parseIdentityCard,
	readMuseFile,
	resolveMusePaths,
	resolveTopicLocation,
	resolveWorkspaceMemoryLocation,
	topicSlug,
	writeMuseFile,
} from './muse-files.js'
import { isLearnableNoise } from './noise.js'
import {
	backupDatabase,
	backupFileName,
	buildFullArchiveBuffer,
	buildJsonExport,
	handleImportJson,
 	MAX_ARCHIVE_COMPRESSED_BYTES,
	renderReadableBackupMarkdown,
	restoreFullArchiveBuffer,
} from './panel-export.js'
import {
	PanelSettingsCorruptError,
	readPanelSettings,
	readPanelSettingsCached,
	writePanelSettings,
} from './panel-settings.js'
import {
	buildTextWriteDiff,
	hashDocumentText,
	museGlobalMemoryTool,
	museWorkspaceMemoryTool,
	recordDocWrite,
	recordSecretBlocked,
	syncMuseScopeFacts,
	writeModeSubtitle,
} from './muse-tools.js'
import { cleanExpiredRaws, normalizeRawKeepDays } from './raw-keep.js'
import { RECALL_PRESET_VALUES } from './recall-presets.js'
import { computeHealthReminders, runIdleMaintenance, syncDocumentLedger } from './maintenance.js'
import { previewExpiredAiRaws, slimExpiredAiRaws } from './skeleton-slim.js'
import { inspectConsolidateSnapshot, listConsolidateSnapshots, undoConsolidation } from './slim-snapshots.js'
import { searchRaws } from './retrieve.js'
import { PERSON_SCOPE_KEY, SCOPE_PERSON, SCOPE_PROJECT, scopeKeyForPath } from './scope.js'
import { secretRefusal } from './secrets.js'
import { SecretRefusedError } from './store.js'
import { extractSearchTerms } from './tokenize.js'

// The settings surface stays importable from `panel.js`.
export {
	PANEL_SETTINGS_FILE,
	PanelSettingsCorruptError,
	readPanelSettings,
	readPanelSettingsCached,
	resetPanelSettingsCache,
	writePanelSettings,
} from './panel-settings.js'

/** The one route the panel calls. */
export const PANEL_ROUTE = '/api/dsh-mind/memory'

const RAW_PAGE_SIZE = 50
const DAY_MS = 86_400_000

function json(body, status = 200) {
	return new Response(JSON.stringify(body), {
		status,
		headers: { 'content-type': 'application/json; charset=utf-8' },
	})
}


function projectFromCwd(cwd) {
	if (typeof cwd !== 'string' || cwd.trim() === '') return null
	try {
		const root = findProjectRootOrNull(cwd)
		if (!root) return null
		return { root, key: scopeKeyForPath(root), name: basename(root) }
	} catch {
		return null
	}
}

/** The memory-tool mount state the host reports, or null when the host cannot answer. */
function toolStateOf(toolStatus) {
	if (typeof toolStatus !== 'function') return null
	try {
		const value = toolStatus()
		return value !== null && typeof value === 'object' ? value : null
	} catch {
		return null
	}
}

function vectorStateOf(embeddingStatus) {
	if (typeof embeddingStatus !== 'function') return { state: EMBED_UNAVAILABLE, ready: false }
	try {
		const status = embeddingStatus()
		const state = status?.state ?? EMBED_UNAVAILABLE
		const out = { state, ready: state === EMBED_READY, reason: status?.reason ?? null }
		if (status?.rebuilding === true) {
			out.rebuilding = true
			out.targetModel = status.targetModel ?? null
			out.doneCount = Number(status.doneCount) || 0
			out.totalCount = Number(status.totalCount) || 0
		}
		if (typeof status?.profileKey === 'string') out.profileKey = status.profileKey
		if (typeof status?.modelId === 'string') out.modelId = status.modelId
		if (status?.rerank && typeof status.rerank === 'object') {
			out.rerank = {
				state: typeof status.rerank.state === 'string' ? status.rerank.state : 'idle',
				cached: status.rerank.cached === true,
			}
		}
		return out
	} catch {
		return { state: EMBED_CLOSED, ready: false }
	}
}

function readRecentActivity(store) {
	if (!store || typeof store.listActivity !== 'function') return []
	try {
		const rows = store.listActivity({ limit: 30 })
		if (!Array.isArray(rows)) return []
		return rows.map((row) => {
			if (!row || typeof row !== 'object' || !row.detail || typeof row.detail !== 'object') return row
			if (!('prevText' in row.detail)) return row
			const { prevText, ...restDetail } = row.detail
			const canRevertText =
				typeof prevText === 'string' &&
				prevText.trim() !== '' &&
				typeof restDetail.postHash === 'string' &&
				restDetail.postHash !== ''
			return {
				...row,
				detail: canRevertText ? { ...restDetail, canRevertText: true } : restDetail,
			}
		})
	} catch {
		return []
	}
}

/** Characters of one Markdown document, counted the way the budget counts them. */
function charCountOf(content) {
	return effectiveCharCount(content)
}

/**
 * The global `MEMORY.md` is addressed by the workbench document key
 * (`global-memory`) and by the older file names (`global`, `memory`,
 * `memory.md`). All of them mean the same document, and a host half newer or
 * older than the cached client bundle must still save it.
 */
function isGlobalMemoryFile(file) {
	return file === 'global' || file === 'global-memory' || file === 'memory' || file === 'memory.md'
}

/** The activity `target` of one of the four Markdown documents. */
function documentTarget(file, scopeKey) {
	if (file === 'identity' || file === 'identity.md') return 'identity'
	if (file === 'soul' || file === 'soul.md') return 'soul'
	if (file === 'workspace') return typeof scopeKey === 'string' && scopeKey !== '' ? 'ws:' + scopeKey : ''
	if (isGlobalMemoryFile(file)) return 'global-memory'
	return ''
}

/** The absolute path an activity `target` names, or '' when it names none. */
function pathForTarget(home, target) {
	const paths = resolveMusePaths(home)
	if (target === 'identity') return paths.identity
	if (target === 'soul') return paths.soul
	if (target === 'global-memory') return paths.globalMemory
	if (typeof target === 'string' && target.startsWith('ws:')) {
		const loc = resolveWorkspaceMemoryLocation(home, { scopeKey: target.slice(3) })
		return loc === null ? '' : loc.path
	}
	if (typeof target === 'string' && target.startsWith('topic:global:')) {
		const loc = resolveTopicLocation(home, { topic: target.slice('topic:global:'.length) })
		return loc === null ? '' : loc.path
	}
	if (typeof target === 'string' && target.startsWith('topic:ws:')) {
		const rest = target.slice('topic:ws:'.length)
		const sep = rest.indexOf(':')
		if (sep <= 0) return ''
		const loc = resolveTopicLocation(home, { scopeKey: rest.slice(0, sep), topic: rest.slice(sep + 1) })
		return loc === null ? '' : loc.path
	}
	return ''
}

const HEALTH_CACHE_TTL_MS = 300_000

function normalizeFactValue(value) {
	return String(value ?? '').replace(/\s+/g, ' ').trim()
}

function normalizeFactKey(raw) {
	let key = normalizeFactPredicate(raw)
	const bold = /^\*\*([\s\S]+?)\*\*$/.exec(key)
	if (bold) key = bold[1]
	return normalizeFactPredicate(key).trim().toLowerCase()
}

function sameFactValue(docValue, factValue) {
	const docNorm = normalizeFactValue(docValue)
	const factNorm = normalizeFactValue(factValue)
	if (docNorm === factNorm) return true
	const docClean = normalizeFactValue(normalizeFactPredicate(docNorm))
	const factClean = normalizeFactValue(normalizeFactPredicate(factNorm))
	return docClean !== '' && docClean === factClean
}

function parseFactBlocks(markdown) {
	return splitIntoSections(markdown).map((section, sectionIndex) => ({
		section,
		sectionIndex,
		blocks: parseSectionBlocks(section.lines),
	}))
}

function planFactDocRemoval(markdown, fact) {
	const targetPredicate = normalizeFactKey(fact.predicate)
	if (targetPredicate === '') return null
	let removed = 0
	const removedBlocks = []
	const removedWithSections = []
	const parsed = parseFactBlocks(markdown)
	for (const entry of parsed) {
		const headingLine = typeof entry.section?.headingLine === 'string' ? entry.section.headingLine.trim() : ''
		const fallbackLine = Array.isArray(entry.section?.lines) && typeof entry.section.lines[0] === 'string'
			? entry.section.lines[0].trim()
			: ''
		const heading = /^#{1,3}\s+/.test(headingLine)
			? headingLine
			: (/^#{1,3}\s+/.test(fallbackLine) ? fallbackLine : '')
		const removeIndexes = new Set()
		for (const block of entry.blocks) {
			if (block.type !== 'bullet' || block.pointer) continue
			const kv = parseKeyValueBullet(block.parentLine)
			if (!kv) continue
			if (normalizeFactKey(kv.key) !== targetPredicate) continue
			if (!sameFactValue(kv.value, fact.object)) continue
			removeIndexes.add(block.index)
			removed += 1
			removedBlocks.push(block.text)
			removedWithSections.push({ heading, text: block.text })
		}
		if (removeIndexes.size === 0) continue
		const kept = []
		for (const block of entry.blocks) {
			if (removeIndexes.has(block.index)) continue
			kept.push(...block.lines)
		}
		entry.section.lines = kept
	}
	if (removed === 0) return null
	return { nextContent: joinSections(parsed.map((entry) => entry.section)), removedBlocks, removedWithSections }
}

function removeFactBlocksFromMarkdown(markdown, fact) {
	const plan = planFactDocRemoval(markdown, fact)
	return plan === null ? null : plan.nextContent
}

function collectFactDocRemovals(resolvedHome, fact) {
	const docPaths = new Set()
	if (fact.scopeKind === SCOPE_PROJECT) {
		const loc = resolveWorkspaceMemoryLocation(resolvedHome, { scopeKey: fact.scopeKey })
		if (loc) docPaths.add(loc.path)
		for (const t of listTopicMemories(resolvedHome, { scopeKey: fact.scopeKey })) docPaths.add(t.path)
	} else {
		docPaths.add(resolveMusePaths(resolvedHome).globalMemory)
		for (const t of listTopicMemories(resolvedHome)) docPaths.add(t.path)
	}
	const root = resolveMusePaths(resolvedHome).root
	const affected = []
	for (const docPath of docPaths) {
		const file = readMuseFile(docPath)
		if (!file.exists) continue
		const plan = planFactDocRemoval(file.content, fact)
		if (plan === null) continue
		const label = relative(root, docPath).replace(/\\/g, '/') || basename(docPath)
		affected.push({ path: docPath, label, removedBlocks: plan.removedBlocks, removedWithSections: plan.removedWithSections, nextContent: plan.nextContent })
	}
	return affected
}

function publicDocRemovals(entries) {
	return entries.map((entry) => ({ path: entry.path, label: entry.label, removedBlocks: entry.removedBlocks }))
}

function findActiveFactById(store, id) {
	if (!store || typeof store.listFacts !== 'function') return null
	for (let offset = 0; ; offset += 200) {
		const page = store.listFacts({ status: 'active', limit: 200, offset })
		const rows = Array.isArray(page?.rows) ? page.rows : []
		const hit = rows.find((row) => row && row.id === id)
		if (hit) return hit
		const total = Number(page?.total)
		if (rows.length < 200 || !Number.isFinite(total) || offset + rows.length >= total) return null
	}
}

function upsertFactBlockInMarkdown(markdown, { predicate, object, subject }) {
	const subjectNorm = String(subject ?? '').trim().toLowerCase()
	const predicateNorm = normalizeFactKey(predicate)
	if (subjectNorm === '' || predicateNorm === '') return null
	let updated = false
	const parsed = parseFactBlocks(markdown)
	for (const entry of parsed) {
		if (String(entry.section.heading ?? '').trim().toLowerCase() !== subjectNorm) continue
		const match = entry.blocks.find((block) => {
			if (block.type !== 'bullet' || block.pointer) return false
			const kv = parseKeyValueBullet(block.parentLine)
			return kv !== null && normalizeFactKey(kv.key) === predicateNorm
		})
		if (!match) continue
		const pinMatch = /(?:\[pin\]|📌)/i.exec(match.parentLine)
		const pinPrefix = pinMatch ? pinMatch[0] + ' ' : ''
		const parentLine = '- ' + pinPrefix + '**' + predicate + '**：' + String(object).replace(/\r?\n/g, ' ')
		const nextLines = []
		for (const block of entry.blocks) {
			if (block.index === match.index) nextLines.push(parentLine, ...block.lines.slice(1))
			else nextLines.push(...block.lines)
		}
		entry.section.lines = nextLines
		updated = true
		break
	}
	if (!updated) return null
	return joinSections(parsed.map((entry) => entry.section))
}

function openDirectoryDefault(dir) {
	const command = process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open'
	const child = spawn(command, [dir], { detached: true, stdio: 'ignore' })
	child.on('error', () => {})
	if (typeof child.unref === 'function') child.unref()
}

/** Record one panel action that is not a document write; never throws. */
function recordPanelActivity(store, entry) {
	if (!store || typeof store.recordActivity !== 'function') return null
	try {
		return store.recordActivity(entry)
	} catch {
		return null
	}
}

function topicMetaOf(rows) {
	return (Array.isArray(rows) ? rows : []).map((row) => ({
		topic: row.topic,
		path: row.path,
		updatedAt: row.updatedAt ?? null,
		chars: charCountOf(row.content),
	}))
}

// Lightweight metadata-only topic listing: stat() each shard without reading its full body.
function topicStatsOf(rows) {
	return (Array.isArray(rows) ? rows : []).map((row) => ({
		topic: row.topic,
		path: row.path,
		updatedAt: row.updatedAt ?? null,
		bytes: row.bytes ?? null,
		chars: null,
	}))
}

function readMuseView(home, project, store, options = {}) {
	const resolvedHome = home ?? resolveSoulHome()
	const inspectorOnly = options.inspectorOnly === true
	try {
		ensureMuseFiles({
			home: resolvedHome,
			store,
			seedTemplates: process.env.SOUL_NO_SEED_TEMPLATES !== '1',
		})
	} catch {
		// Best-effort init; panel must still open.
	}
	const paths = resolveMusePaths(resolvedHome)
	const soul = readMuseFile(paths.soul)
	const identity = readMuseFile(paths.identity)
	const globalMemory = readMuseFile(paths.globalMemory)
	const globalTopics = topicStatsOf(listTopicStats(resolvedHome))

	const activeKey = typeof project?.key === 'string' ? project.key : ''
	let workspaceRows = []
	if (!inspectorOnly) {
		const existingWorkspaces = listWorkspaceMemories(resolvedHome)
		workspaceRows = existingWorkspaces.map((row) => ({
			scopeKey: row.scopeKey,
			workspaceName: row.workspaceName,
			path: row.path,
			updatedAt: row.updatedAt,
			content: row.content,
			template: defaultWorkspaceMemoryTemplate(row.workspaceName),
			exists: true,
			active: activeKey !== '' && row.scopeKey === activeKey,
			topics: topicStatsOf(listTopicStats(resolvedHome, { scopeKey: row.scopeKey })),
		}))
	}

	if (activeKey !== '' && !workspaceRows.some((row) => row.scopeKey === activeKey)) {
		const activeLoc = resolveWorkspaceMemoryLocation(resolvedHome, {
			projectRoot: project?.root ?? '',
			scopeKey: activeKey,
		})
		if (activeLoc !== null) {
			const activeFile = inspectorOnly ? readMuseFile(activeLoc.path) : null
			workspaceRows.unshift({
				scopeKey: activeLoc.scopeKey,
				workspaceName: activeLoc.workspaceName,
				path: activeLoc.path,
				updatedAt: activeFile?.exists ? activeFile.updatedAt : null,
				content: activeFile?.exists ? activeFile.content : '',
				template: defaultWorkspaceMemoryTemplate(activeLoc.workspaceName),
				exists: Boolean(activeFile?.exists),
				active: true,
				topics: topicStatsOf(listTopicStats(resolvedHome, { scopeKey: activeLoc.scopeKey })),
			})
		}
	} else if (activeKey !== '') {
		workspaceRows.sort((a, b) => (b.active ? 1 : 0) - (a.active ? 1 : 0) || (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
	}

	const targetScopeKey = project?.key ?? workspaceRows[0]?.scopeKey ?? ''
	const targetRoot = project?.root ?? ''
	const targetName = project?.key ? '' : (workspaceRows[0]?.workspaceName ?? '')
	const wsLoc =
		targetScopeKey !== '' || targetRoot !== ''
			? resolveWorkspaceMemoryLocation(resolvedHome, {
					projectRoot: targetRoot,
					scopeKey: targetScopeKey,
					workspaceName: targetName,
				})
			: null
	const wsFile = wsLoc !== null ? readMuseFile(wsLoc.path) : null
	const wsTopics =
		wsLoc !== null
			? (workspaceRows.find((w) => w.scopeKey === wsLoc.scopeKey)?.topics ??
				topicStatsOf(listTopicStats(resolvedHome, { scopeKey: wsLoc.scopeKey })))
			: []
	const workspaceMemory =
		wsLoc !== null
			? {
					exists: wsFile.exists,
					path: wsLoc.path,
					scopeKey: wsLoc.scopeKey,
					workspaceName: wsLoc.workspaceName,
					content: wsFile.exists ? wsFile.content : '',
					template: defaultWorkspaceMemoryTemplate(wsLoc.workspaceName),
					updatedAt: wsFile.updatedAt,
					active: activeKey !== '' && wsLoc.scopeKey === activeKey,
					readonly: false,
					topics: wsTopics,
				}
			: null

	return {
		dataDir: paths.root,
		budgets: {
			globalMemory: resolveMemoryBudget(options.budgetConfig, { scopeKind: SCOPE_PERSON }),
			workspaceMemory: resolveMemoryBudget(options.budgetConfig, { scopeKind: SCOPE_PROJECT, scopeKey: wsLoc?.scopeKey ?? targetScopeKey }),
		},
		soul,
		identity: {
			...identity,
			card: parseIdentityCard(identity.content),
		},
		globalMemory,
		globalTopics,
		workspaceMemory,
		workspaces: workspaceRows,
		legacyProjectSoul: null,
		activity: readRecentActivity(store),
	}
}

function engineStatsOf(store, muse) {
	const base =
		store && typeof store.getEngineStats === 'function'
			? (() => {
					try {
						return store.getEngineStats()
					} catch {
						return null
					}
				})()
			: null
	const globalTopicCount = Array.isArray(muse?.globalTopics) ? muse.globalTopics.length : 0
	const wsTopicCount = Array.isArray(muse?.workspaces)
		? muse.workspaces.reduce((sum, w) => sum + (Array.isArray(w?.topics) ? w.topics.length : 0), 0)
		: 0
	return {
		raws: Number(base?.raws ?? 0),
		embeddedRaws: Number(base?.embeddedRaws ?? 0),
		chunks: Number(base?.chunks ?? 0),
		digests: Number(base?.digests ?? 0),
		activeFacts: Number(base?.activeFacts ?? 0),
		supersededFacts: Number(base?.supersededFacts ?? 0),
		totalFacts: Number(base?.totalFacts ?? 0),
		nodes: Number(base?.nodes ?? 0),
		edges: Number(base?.edges ?? 0),
		topics: globalTopicCount + wsTopicCount,
	}
}

function rawSnippetOf(row, terms) {
	const excerpt = typeof row.matchedExcerpt === 'string' && row.matchedExcerpt.trim() !== ''
		? row.matchedExcerpt.trim()
		: String(row.text ?? '')
	const fullText = String(row.text ?? '')
	const maxChars = 180
	if (!Array.isArray(terms) || terms.length === 0) {
		const source = excerpt || fullText
		const head = Array.from(source.slice(0, maxChars * 2 + 1))
		return head.length > maxChars ? head.slice(0, maxChars).join('').trimEnd() + '…' : source
	}
	const findHit = (text) => {
		const lower = text.toLowerCase()
		let best = -1
		for (const term of terms) {
			const index = lower.indexOf(term.toLowerCase())
			if (index < 0) continue
			if (best < 0 || index < best) best = index
		}
		return best
	}
	let source = excerpt || fullText
	let hit = findHit(source)
	if (hit < 0 && excerpt !== '' && excerpt !== fullText) {
		const fullHit = findHit(fullText)
		if (fullHit >= 0) {
			source = fullText
			hit = fullHit
		}
	}
	if (hit < 0) {
		const head = Array.from(source.slice(0, maxChars * 2 + 1))
		return head.length > maxChars ? head.slice(0, maxChars).join('').trimEnd() + '…' : source
	}
	const startUnit = Math.max(0, hit - 48)
	const before = Array.from(source.slice(startUnit, hit))
	const lead = before.slice(-24)
	const omittedBefore = startUnit > 0 || before.length > lead.length
	const remaining = Math.max(1, maxChars - lead.length)
	const tailWindow = Array.from(source.slice(hit, hit + remaining * 2 + 2))
	const tail = tailWindow.slice(0, remaining)
	return (omittedBefore ? '…' : '') + lead.join('') + tail.join('').trimEnd() + (tailWindow.length > remaining ? '…' : '')
}

function rawRowOf(row, terms = [], options = {}) {
	const excerpt = typeof row.matchedExcerpt === 'string' ? row.matchedExcerpt.trim() : ''
	const compact = options.compact === true
	const out = {
		id: row.id,
		...(compact ? {} : { text: row.text }),
		snippet: rawSnippetOf(row, terms),
		role: row.role ?? 'user',
		ts: row.ts ?? null,
		deletedAt: row.deletedAt ?? null,
		retiredAt: row.retiredAt ?? null,
		scopeKind: row.scopeKind,
		scopeKey: row.scopeKey,
		sessionId: row.sessionId ?? '',
		workspaceName: typeof row.workspaceName === 'string' ? row.workspaceName : '',
		refCount: Number.isFinite(row.refCount) ? row.refCount : 0,
		citingTexts: Array.isArray(row.citingTexts) ? row.citingTexts : [],
		trace: null,
	}
	if (typeof row.matchKind === 'string' && row.matchKind !== '') out.matchKind = row.matchKind
	if (excerpt !== '') out.matchedExcerpt = excerpt
	return out
}

function factDetailKey(row) {
	const scopeKind = row?.scopeKind === SCOPE_PROJECT || row?.scopeKind === 'workspace' ? SCOPE_PROJECT : SCOPE_PERSON
	const scopeKey = scopeKind === SCOPE_PROJECT ? String(row?.scopeKey ?? '') : PERSON_SCOPE_KEY
	return [scopeKind, scopeKey, String(row?.subject ?? '').toLowerCase(), String(row?.predicate ?? '').toLowerCase()].join('\u0000')
}

function factDetailOf(store, row) {
	let tierScope
	if (row?.scopeKind === SCOPE_PROJECT && typeof row.scopeKey === 'string' && row.scopeKey !== '') {
		tierScope = { kind: SCOPE_PROJECT, key: row.scopeKey }
	} else if (row?.scopeKind === SCOPE_PERSON) {
		tierScope = { kind: SCOPE_PERSON, key: PERSON_SCOPE_KEY }
	}
	const rawHistory = store.getFactHistory({
		subject: row?.subject ?? '',
		predicate: row?.predicate ?? '',
		scope: tierScope,
	})
	const history = []
	for (const item of rawHistory) {
		const prev = history[history.length - 1]
		if (prev !== undefined && prev.object === item.object) {
			prev.active = item.active
			prev.pinned = item.pinned
			prev.validTo = item.validTo
			prev.id = item.id
			prev.sourceRawIds = [...new Set([...(prev.sourceRawIds ?? []), ...(item.sourceRawIds ?? [])])]
			prev.duplicateCount = Number(prev.duplicateCount ?? 1) + 1
			continue
		}
		history.push({ ...item, duplicateCount: 1 })
	}
	const sourceIds = [...new Set(rawHistory.flatMap((item) => item.sourceRawIds ?? []))].slice(0, 8)
	const fetchedRaws =
		sourceIds.length > 0 && typeof store.getRawsByIds === 'function'
			? store.getRawsByIds(sourceIds, { includeDeleted: true, includeRetired: true })
			: []
	const byId = new Map(fetchedRaws.map((item) => [item.id, item]))
	const sourceRaws = sourceIds.map((id) => {
		const raw = byId.get(id)
		if (!raw) return { id, tombstone: true, status: 'missing' }
		if (raw.deletedAt !== null && raw.deletedAt !== undefined) {
			return { id, tombstone: true, status: 'deleted', deletedAt: raw.deletedAt, ts: raw.ts ?? null, role: raw.role ?? 'user' }
		}
		if (raw.retiredAt !== null && raw.retiredAt !== undefined) {
			return { id, tombstone: true, status: 'retired', retiredAt: raw.retiredAt, ts: raw.ts ?? null, role: raw.role ?? 'user' }
		}
		return rawRowOf(raw)
	})
	return {
		key: factDetailKey(row),
		rowId: row?.id ?? '',
		history,
		rawHistory,
		rawHistoryCount: rawHistory.length,
		sourceRaws,
	}
}

function encodeTimelineCursor(cursor) {
	if (!cursor || typeof cursor !== 'object') return null
	return Buffer.from(
		JSON.stringify({
			p: cursor.pinned === true ? 1 : 0,
			t: Number.isFinite(cursor.tier) ? cursor.tier : 0,
			s: Number.isFinite(cursor.score) ? cursor.score : 0,
			v: Number(cursor.validFrom),
			i: String(cursor.id ?? ''),
		}),
		'utf8',
	).toString('base64url')
}

function decodeTimelineCursor(raw) {
	if (typeof raw !== 'string' || raw === '' || raw.length > 1024) return null
	try {
		const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'))
		if (parsed === null || typeof parsed !== 'object') return null
		const validFrom = Number(parsed.v)
		const score = Number(parsed.s)
		const tier = Number(parsed.t)
		if (!Number.isFinite(validFrom) || !Number.isFinite(score) || !Number.isInteger(tier)) return null
		if (typeof parsed.i !== 'string' || parsed.i === '') return null
		return {
			pinned: parsed.p === 1,
			tier,
			score,
			validFrom,
			id: parsed.i,
		}
	} catch {
		return null
	}
}

function encodeRawCursor(cursor) {
	if (!cursor || typeof cursor !== 'object') return null
	return Buffer.from(
		JSON.stringify({
			t: Number.isInteger(cursor.tier) ? cursor.tier : 0,
			s: Number.isFinite(cursor.score) ? cursor.score : 0,
			ts: Number(cursor.ts),
			r: Number(cursor.rowid),
		}),
		'utf8',
	).toString('base64url')
}

function decodeRawCursor(raw) {
	if (typeof raw !== 'string' || raw === '' || raw.length > 1024) return null
	try {
		const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'))
		if (parsed === null || typeof parsed !== 'object') return null
		const tier = Number(parsed.t)
		const score = Number(parsed.s)
		const ts = Number(parsed.ts)
		const rowid = Number(parsed.r)
		if (!Number.isInteger(tier) || !Number.isFinite(score) || !Number.isFinite(ts) || !Number.isInteger(rowid)) {
			return null
		}
		return { tier, score, ts, rowid }
	} catch {
		return null
	}
}

function databaseRevision(store) {
	if (typeof store.getFactRevision === 'function') return store.getFactRevision()
	const db = store.db
	// Force SQLite to pin the read snapshot before reading fallback counters.
	db.prepare('SELECT 1 FROM mem_fact LIMIT 1').get()
	const dataVersion = Number(db.prepare('PRAGMA data_version').get()?.data_version ?? 0)
	const changes = Number(db.prepare('SELECT total_changes() AS n').get()?.n ?? 0)
	return dataVersion + ':' + changes
}

function rawCountsOf(store) {
	const row = store.db
		.prepare(
			`SELECT
				SUM(CASE WHEN deleted_at IS NULL AND retired_at IS NULL AND role = 'user' THEN 1 ELSE 0 END) AS userCount,
				SUM(CASE WHEN deleted_at IS NULL AND retired_at IS NULL THEN 1 ELSE 0 END) AS allCount,
				SUM(CASE WHEN deleted_at IS NULL AND retired_at IS NOT NULL THEN 1 ELSE 0 END) AS retiredCount,
				SUM(CASE WHEN deleted_at IS NOT NULL THEN 1 ELSE 0 END) AS deletedCount
			FROM raw`,
		)
		.get()
	const deletedCount = Number(row?.deletedCount ?? 0)
	const retiredCount = Number(row?.retiredCount ?? 0)
	let digestsCount = 0
	let digestsRetiredCount = 0
	try {
		const dRow = store.db
			.prepare(
				`SELECT
					SUM(CASE WHEN deleted_at IS NULL AND retired_at IS NULL THEN 1 ELSE 0 END) AS activeCount,
					SUM(CASE WHEN deleted_at IS NULL AND retired_at IS NOT NULL THEN 1 ELSE 0 END) AS retiredCount
				FROM tool_digest`,
			)
			.get()
		digestsCount = Number(dRow?.activeCount ?? 0)
		digestsRetiredCount = Number(dRow?.retiredCount ?? 0)
	} catch {}
	return {
		user: Number(row?.userCount ?? 0),
		all: Number(row?.allCount ?? 0),
		digests: digestsCount,
		digestsRetired: digestsRetiredCount,
		retired: retiredCount,
		deleted: deletedCount,
		trash: deletedCount,
	}
}

function rawQueryOf(params) {
	const query = params.get('q') ?? ''
	const roleParam = params.get('role') ?? ''
	const statusParam = params.get('status') ?? ''
	const deleted =
		statusParam === 'deleted' ||
		statusParam === 'trash' ||
		roleParam === 'deleted' ||
		roleParam === 'trash' ||
		params.get('deleted') === '1' ||
		params.get('deleted') === 'true'
	const retired = !deleted && (statusParam === 'retired' || roleParam === 'retired')
	const status = deleted ? 'deleted' : retired ? 'retired' : statusParam === 'all' ? 'all' : 'active'
	const role = roleParam === 'user' || roleParam === 'assistant' ? roleParam : ''
	const id = params.get('id') ?? ''
	const limitRaw = Number.parseInt(params.get('limit') ?? '', 10)
	const offsetRaw = Number.parseInt(params.get('offset') ?? '', 10)
	const daysRaw = Number.parseInt(params.get('days') ?? '', 10)
	const limit = Number.isInteger(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 200) : RAW_PAGE_SIZE
	const offset = Number.isInteger(offsetRaw) && offsetRaw >= 0 ? offsetRaw : 0
	const days = Number.isInteger(daysRaw) && daysRaw > 0 ? Math.min(daysRaw, 3650) : 0
	const modeParam = (params.get('mode') ?? '').trim().toLowerCase()
	const hasExplicitMode = modeParam === 'exact' || modeParam === 'hybrid'
	const mode = modeParam === 'hybrid' ? 'hybrid' : 'exact'
	const sinceParam = (params.get('since') ?? '').trim()
	const untilParam = (params.get('until') ?? '').trim()
	if (days > 0 && sinceParam !== '') {
		return { invalidTimeRange: true, message: 'days and since are mutually exclusive' }
	}
	let since = days > 0 ? Date.now() - days * DAY_MS : undefined
	if (sinceParam !== '') {
		const parsed = parseTimeBound(sinceParam, 'start')
		if (!parsed.ok) return { invalidTimeRange: true, message: parsed.message }
		since = parsed.ts
	}
	let until
	if (untilParam !== '') {
		const parsed = parseTimeBound(untilParam, 'end')
		if (!parsed.ok) return { invalidTimeRange: true, message: parsed.message }
		until = parsed.ts
	}
	if (since !== undefined && until !== undefined && since > until) {
		return { invalidTimeRange: true, message: 'since must be <= until' }
	}
	return { query, role, deleted, retired, status, id, limit, offset, days, since, until, mode, hasExplicitMode }
}

function resolveRawTierScope(params) {
	const scopeParam = (params.get('scope') ?? '').trim()
	const scopeKeyParam = (params.get('scopeKey') ?? '').trim()
	if (scopeParam === 'global' || scopeParam === 'person') {
		return { kind: SCOPE_PERSON, key: PERSON_SCOPE_KEY }
	}
	if (scopeParam === 'workspace' && scopeKeyParam !== '' && isValidWorkspaceScopeKey(scopeKeyParam)) {
		return { kind: SCOPE_PROJECT, key: scopeKeyParam }
	}
	return undefined
}

function rawPageOf(store, params) {
	const parsed = rawQueryOf(params)
	if (parsed.invalidTimeRange) return parsed
	const { query, role, deleted, status, id, limit, offset, since, until } = parsed
	const tierScope = resolveRawTierScope(params)

	const page = store.listRawPage({
		query,
		role,
		includeDeleted: deleted,
		status,
		since,
		until,
		scope: tierScope,
		limit,
		offset,
		id: id || undefined,
	})
	const rows = page.rows.map(rawRowOf)
	if (status === 'deleted' && rows.length > 0 && typeof store.citationsForRawIds === 'function') {
		const cites = store.citationsForRawIds(rows.map((r) => r.id), { activeOnly: true, factOnly: true })
		for (const row of rows) {
			const info = cites.get(row.id)
			row.factRefCount = info ? (Array.isArray(info.citingFacts) && info.citingFacts.length > 0 ? info.citingFacts.length : info.count) : 0
		}
	}

	return {
		rows,
		raws: rows,
		total: page.total,
		limit,
		offset,
		hasMore: offset + rows.length < page.total,
		counts: rawCountsOf(store),
		cleanup: [],
	}
}

/** The semantic/segmented Quotes Search page: segmented FTS5 + graph + optional vector RRF. */
async function hybridRawPage(store, params, embedQuery, getMinSimilarity) {
	const parsed = rawQueryOf(params)
	if (parsed.invalidTimeRange) return parsed
	const { query, role, deleted, retired, id, limit, offset, since, until } = parsed
	if (query.trim() === '' || deleted || retired || id !== '') return null

	let queryVector = null
	const semanticDisabled = params.get('semantic') === '0'
	const semanticOnly = params.get('semanticOnly') === '1'
	const compact = params.get('compact') === '1'
	const includeDetail = params.get('includeDetail') === '1' || params.get('includeDetail') === 'true'
	const detailId = (params.get('detailId') ?? '').trim()
	if (!semanticDisabled && typeof embedQuery === 'function') {
		try {
			queryVector = await embedQuery(query)
		} catch {
			queryVector = null
		}
	}
	const hasValidVector = Boolean(
		queryVector && (ArrayBuffer.isView(queryVector) || (Array.isArray(queryVector) && queryVector.length > 0)),
	)

	const tierScope = resolveRawTierScope(params)

	let hits = []
	try {
		// Role and time-window filtering are pushed directly into SQL/vector indexes.
		// One row past the page is the sentinel that tells the caller more rows exist.
		const pool = Math.max(offset + limit + 1, 51)
		hits = searchRaws(store, {
			query,
			mode: 'hybrid',
			scope: tierScope,
			includePerson: tierScope ? false : true,
			queryVector: hasValidVector ? queryVector : undefined,
			minSimilarity: typeof getMinSimilarity === 'function' ? getMinSimilarity() : undefined,
			role: role || undefined,
			since,
			until,
			limit: pool,
			includeMatchKind: true,
			semanticOnly,
		}).rows
	} catch {
		return null
	}
	const filtered = role === '' ? hits : hits.filter((row) => (row.role ?? 'user') === role)
	const total = filtered.length
	const snippetTerms = extractSearchTerms(query, { dropStopWords: true })
	const rows = filtered.slice(offset, offset + limit).map((row) => rawRowOf(row, snippetTerms, { compact }))
	const hasMore = filtered.length > offset + limit
	let detail = null
	if (includeDetail && offset === 0 && rows.length > 0) {
		const target = (detailId !== '' && rows.find((row) => row.id === detailId)) || rows[0]
		if (target && typeof store.getRaw === 'function') {
			const full = store.getRaw(target.id, { includeDeleted: true })
			if (full) {
				if (detailId !== '' && target.id === detailId && full.deletedAt == null && full.retiredAt == null) {
					try {
						store.touchRawUsage?.([full.id])
					} catch {}
				}
				detail = rawRowOf(full, snippetTerms, { compact: false })
				detail.refCount =
					typeof store.countRawCitations === 'function'
						? Number(store.countRawCitations(target.id, { activeOnly: true }) ?? 0)
						: 0
			}
		}
	}

	return {
		rows,
		raws: rows,
		total,
		limit,
		offset,
		hasMore,
		nextOffset: hasMore ? offset + rows.length : null,
		nextCursor: null,
		revision: '',
		// `total` is the candidate-pool size, not a COUNT(*): the hybrid page can
		// only say whether more rows exist.
		approximateTotal: true,
		paginationMode: 'pool',
		mode: 'hybrid',
		...(compact ? { compact: true } : {}),
		...(detail ? { detail } : {}),
		counts: rawCountsOf(store),
		cleanup: [],
	}
}

async function pagedRawPage(store, params, embedQuery, getMinSimilarity) {
	const parsed = rawQueryOf(params)
	if (parsed.invalidTimeRange) return parsed
	const { query, role, deleted, retired, status, id, limit, offset, since, until, mode } = parsed
	const semanticOnly = params.get('semanticOnly') === '1'
	const queryText = query.trim()
	const terms = queryText === '' ? [] : extractSearchTerms(query, { dropStopWords: true })
	if (queryText !== '' && terms.length === 0) terms.push(queryText)
	if (semanticOnly) {
		const related = await hybridRawPage(store, params, embedQuery, getMinSimilarity)
		if (related === null || related.invalidTimeRange) return related
		const rows = (related.rows || []).map((row) => ({
			...rawRowOf(row, terms, { compact: true }),
			related: true,
		}))
		return {
			...related,
			rows,
			raws: rows,
			compact: true,
			approximateTotal: true,
			paginationMode: 'pool',
			nextCursor: null,
			hasMore: related.hasMore === true,
		}
	}
	if (mode === 'hybrid' && queryText !== '' && !deleted && !retired && id === '') {
		return hybridRawPage(store, params, embedQuery, getMinSimilarity)
	}

	if (queryText !== '' && !deleted && !retired && id === '' && typeof store.searchRawLiteralPage === 'function') {
		store.syncSegmentedFts?.()
	}
	const cursorRaw = (params.get('cursor') ?? '').trim()
	const cursor = cursorRaw === '' ? null : decodeRawCursor(cursorRaw)
	if (cursorRaw !== '' && cursor === null) return { invalidCursor: true }
	const expectedRevision = (params.get('revision') ?? '').trim()
	if (cursor !== null && expectedRevision === '') return { invalidRevision: true }
	const includeDetail = params.get('includeDetail') === '1' || params.get('includeDetail') === 'true'
	const detailId = (params.get('detailId') ?? '').trim()

	const work = () => {
		const revision =
			typeof store.getRawListRevision === 'function' ? store.getRawListRevision() : String(store.db.totalChanges?.() ?? 0)
		if (cursor !== null && expectedRevision !== '' && expectedRevision !== revision) {
			return { stale: true, revision }
		}
		let page
		const tierScope = resolveRawTierScope(params)
		if (queryText !== '' && !deleted && !retired && id === '' && typeof store.searchRawLiteralPage === 'function') {
			page = store.searchRawLiteralPage({
				query,
				exact: true,
				scope: tierScope,
				includePerson: tierScope ? false : true,
				role: role || undefined,
				since,
				until,
				limit,
				offset,
				cursor,
			})
		} else if (queryText === '' && id === '' && typeof store.listRawBrowsePage === 'function') {
			page = store.listRawBrowsePage({
				role,
				status,
				includeDeleted: deleted,
				since,
				until,
				scope: tierScope,
				limit,
				offset,
				cursor,
			})
		} else {
			page = rawPageOf(store, params)
		}
		const compactRows = page.rows.map((row) => {
			const compactRow = rawRowOf(row, terms, { compact: true })
			if (queryText !== '' && !compactRow.matchKind) compactRow.matchKind = 'keyword'
			return compactRow
		})
		if (status === 'deleted' && compactRows.length > 0 && typeof store.citationsForRawIds === 'function') {
			const cites = store.citationsForRawIds(compactRows.map((r) => r.id), { activeOnly: true, factOnly: true })
			for (const row of compactRows) {
				const info = cites.get(row.id)
				row.factRefCount = info ? (Array.isArray(info.citingFacts) && info.citingFacts.length > 0 ? info.citingFacts.length : info.count) : 0
			}
		}
		let detail = null
		let touchDetailId = ''
		if (includeDetail && compactRows.length > 0) {
			const target =
				(detailId !== '' && compactRows.find((row) => row.id === detailId)) || compactRows[0]
			if (target && typeof store.getRaw === 'function') {
				const full = store.getRaw(target.id, { includeDeleted: true })
				if (full) {
					if (detailId !== '' && target.id === detailId && full.deletedAt == null && full.retiredAt == null) {
						touchDetailId = full.id
					}
					detail = rawRowOf(full, terms, { compact: false })
					detail.refCount =
						typeof store.countRawCitations === 'function'
							? Number(store.countRawCitations(target.id, { activeOnly: true }) ?? 0)
							: 0
					if (typeof store.citationsForRawIds === 'function') {
						const factCite = store.citationsForRawIds([target.id], { activeOnly: true, factOnly: true }).get(target.id)
						detail.factRefCount = factCite ? (Array.isArray(factCite.citingFacts) && factCite.citingFacts.length > 0 ? factCite.citingFacts.length : factCite.count) : 0
						detail.citedFacts = factCite && Array.isArray(factCite.citingFacts) ? factCite.citingFacts.slice(0, 3) : []
					}
				}
			}
		}
		return {
			stale: false,
			revision,
			page,
			rows: compactRows,
			detail,
			touchDetailId,
			counts: rawCountsOf(store),
		}
	}
	const snapshot = typeof store.readSnapshot === 'function' ? store.readSnapshot(work) : work()
	if (snapshot.stale) return snapshot
	if (snapshot.touchDetailId && typeof store.touchRawUsage === 'function') {
		try {
			store.touchRawUsage([snapshot.touchDetailId])
		} catch {}
	}
	const page = snapshot.page
	return {
		rows: snapshot.rows,
		raws: snapshot.rows,
		total: page.total,
		limit,
		offset,
		hasMore: page.hasMore === true,
		nextCursor: encodeRawCursor(page.nextCursor),
		revision: snapshot.revision,
		detail: snapshot.detail,
		compact: true,
		approximateTotal: false,
		paginationMode: 'cursor',
		mode: 'exact',
		counts: snapshot.counts,
		cleanup: [],
	}
}

function digestListRowOf(row, terms, userText = null) {
	const { sourceRawIds: _sourceRawIds, ...rest } = row
	const projected = projectDigestForPanel(row, userText)
	const meta = projected.meta && typeof projected.meta === 'object' ? projected.meta : {}
	const extra = []
	for (const field of ['files', 'commands', 'errors', 'deliverables', 'symbols', 'failingTests']) {
		const value = meta[field]
		const list = Array.isArray(value) ? value : value === undefined ? [] : [value]
		for (const item of list) {
			if (typeof item === 'string') extra.push(item)
			else if (item && typeof item === 'object') {
				for (const key of ['path', 'file', 'name', 'filename', 'description', 'displayCmd', 'cmd', 'command', 'message', 'error', 'reason', 'summary', 'title']) {
					if (typeof item[key] === 'string') extra.push(item[key])
				}
			}
		}
	}
	const searchable = [String(row.summary ?? ''), String(projected.summaryDisplay ?? ''), String(row.taskHint ?? ''), String(projected.taskHintDisplay ?? ''), ...extra].join(' ')
	return {
		...rest,
		...(projected.meta !== null ? { meta: projected.meta } : {}),
		taskHintDisplay: projected.taskHintDisplay,
		summaryDisplay: projected.summaryDisplay,
		snippet: rawSnippetOf({ text: searchable }, terms),
	}
}

function annotateDigestDrift(rows, project) {
	const list = Array.isArray(rows) ? rows : []
	const projectRoot = project && typeof project.root === 'string' && project.root !== '' ? project.root : null
	const projectKey = project && typeof project.key === 'string' && project.key !== '' ? project.key : null
	const belongsToProject = (row) => Boolean(projectRoot && projectKey && row && row.scopeKey === projectKey)
	const driftPaths = new Set()
	if (projectRoot) {
		for (const row of list) {
			if (!belongsToProject(row)) continue
			const blobs = row.meta?.fileBlobs
			if (blobs && typeof blobs === 'object' && !Array.isArray(blobs)) {
				for (const p of Object.keys(blobs)) driftPaths.add(p)
			}
		}
	}
	const paths = [...driftPaths]
	const currentWorkingBlobs =
		projectRoot && paths.length > 0 ? captureGitFileBlobs(projectRoot, paths, { maxFiles: Math.max(12, paths.length) }) : {}
	return list.map((row) => {
		if (!belongsToProject(row)) return { ...row, codeDrifted: null }
		const drift = computeCodeDrift(row, currentWorkingBlobs)
		return {
			...row,
			codeDrifted: drift.drifted,
			...(drift.drifted === true && drift.changedFiles.length > 0 ? { changedFiles: drift.changedFiles.slice(0, 3) } : {}),
		}
	})
}

async function pagedDigestPage(store, params, project = null) {
	const query = (params.get('q') ?? '').trim()
	const limitRaw = Number.parseInt(params.get('limit') ?? '', 10)
	const limit = Number.isInteger(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 200) : RAW_PAGE_SIZE
	const offsetRaw = Number.parseInt(params.get('offset') ?? '', 10)
	const offset = Number.isInteger(offsetRaw) && offsetRaw >= 0 ? offsetRaw : 0
	const status = params.get('status') ?? 'all'
	const scopeParam = params.get('scope') ?? 'all'
	const scopeKey = (params.get('scopeKey') ?? '').trim()
	if (scopeKey !== '' && !isValidWorkspaceScopeKey(scopeKey)) return { invalidScope: true }
	let tierScope
	if (scopeParam === 'workspace' && scopeKey !== '') tierScope = { kind: SCOPE_PROJECT, key: scopeKey }
	else if (scopeParam === 'global') tierScope = { kind: SCOPE_PERSON, key: PERSON_SCOPE_KEY }
	const daysRaw = Number.parseInt(params.get('days') ?? '', 10)
	const days = Number.isInteger(daysRaw) && daysRaw > 0 ? Math.min(daysRaw, 3650) : 0
	const sinceParam = (params.get('since') ?? '').trim()
	const untilParam = (params.get('until') ?? '').trim()
	if (days > 0 && sinceParam !== '') {
		return { invalidTimeRange: true, message: 'days and since are mutually exclusive' }
	}
	let since = days > 0 ? Date.now() - days * DAY_MS : undefined
	if (sinceParam !== '') {
		const parsed = parseTimeBound(sinceParam, 'start')
		if (!parsed.ok) return { invalidTimeRange: true, message: `invalid since: ${sinceParam}` }
		since = parsed.ts
	}
	let until
	if (untilParam !== '') {
		const parsed = parseTimeBound(untilParam, 'end')
		if (!parsed.ok) return { invalidTimeRange: true, message: `invalid until: ${untilParam}` }
		until = parsed.ts
	}
	if (since !== undefined && until !== undefined && since > until) {
		return { invalidTimeRange: true, message: 'since must be <= until' }
	}
	const cursorRaw = (params.get('cursor') ?? '').trim()
	const cursor = cursorRaw === '' ? null : decodeRawCursor(cursorRaw)
	if (cursorRaw !== '' && cursor === null) return { invalidCursor: true }
	const expectedRevision = (params.get('revision') ?? '').trim()
	if (cursor !== null && expectedRevision === '') return { invalidRevision: true }
	const includeDetail = params.get('includeDetail') === '1' || params.get('includeDetail') === 'true'
	const detailId = (params.get('detailId') ?? '').trim()
	const terms = query === '' ? [] : extractSearchTerms(query, { dropStopWords: true })
	if (query !== '' && terms.length === 0) terms.push(query)

	const work = () => {
		const revision =
			typeof store.getDigestRevision === 'function' ? store.getDigestRevision() : String(store.db.totalChanges?.() ?? 0)
		if (cursor !== null && expectedRevision !== '' && expectedRevision !== revision) {
			return { stale: true, revision }
		}
		const page = store.listToolDigestPage({
			query,
			scope: tierScope,
			status,
			since,
			until,
			limit,
			offset,
			cursor,
		})
		const rows = annotateDigestDrift(page.rows.map((row) => digestListRowOf(row, terms)), project)
		let detail = null
		if (includeDetail && (rows.length > 0 || detailId !== '')) {
			const exact = detailId !== '' && typeof store.getToolDigest === 'function' ? store.getToolDigest(detailId) : null
			const target = exact || (detailId !== '' && rows.find((row) => row.id === detailId)) || rows[0]
			if (target) {
				const full = exact || page.rows.find((row) => row.id === target.id) || target
				const turnRaws = typeof store.getDigestTurnRaws === 'function' ? store.getDigestTurnRaws(full) : []
				const turnRawList = Array.isArray(turnRaws) ? turnRaws : []
				const userRaw = turnRawList.find((r) => r && r.role === 'user' && typeof r.text === 'string' && r.text.trim() !== '')
				detail = {
					id: full.id,
				row: annotateDigestDrift([digestListRowOf(full, terms, userRaw ? userRaw.text : null)], project)[0],
					turnRaws: turnRawList.map(rawRowOf),
				}
			}
		}
		return { stale: false, revision, page, rows, detail }
	}
	const snapshot = typeof store.readSnapshot === 'function' ? store.readSnapshot(work) : work()
	if (snapshot.stale) return snapshot
	return {
		rows: snapshot.rows,
		total: snapshot.page.total,
		limit,
		offset,
		hasMore: snapshot.page.hasMore === true,
		nextCursor: encodeRawCursor(snapshot.page.nextCursor),
		revision: snapshot.revision,
		detail: snapshot.detail,
	}
}


export function panelFailureMessage(error) {
	if (error instanceof SecretRefusedError) return secretRefusal(error.rule)
	if (error instanceof PanelSettingsCorruptError) return '设置文件已损坏，请检查 panel-settings.json'
	return '操作失败：' + (error?.message || String(error))
}

/**
 * Create the fetch handler for `/api/dsh-mind/memory`.
 */
export function createPanelHandler(options = {}) {
	const {
		getStore,
		home,
		resolveSessionCwd,
		embeddingStatus,
		embedQuery,
		embedPassages,
		getMinSimilarity,
		onIdentitySaved,
		onMemoryRetired,
		toolStatus,
		onResumeIndex,
		getSessionRecall,
		getSessionMode,
		setSessionMode,
		openExternalDir,
		closeStore,
		reopenStore,
		budgetConfig,
		getLlm,
		dreamModelCache,
		inFlightByScope,
	} = options

	const modelCache =
		dreamModelCache && typeof dreamModelCache.list === 'function'
			? dreamModelCache
			: createDreamModelCache(() => (typeof getLlm === 'function' ? getLlm() : null), { ttlMs: 60_000, timeoutMs: 3_000 })
	const dreamLocks = inFlightByScope instanceof Map ? inFlightByScope : new Map()
	let dreamSelftestRunning = false

	const dreamUndoneKey = (snapshotId) => 'dream:undone:' + snapshotId

	const isDreamSnapshotUndone = (store, snapshotId) => {
		if (!store?.db || typeof store.db.prepare !== 'function' || !snapshotId) return false
		try {
			const row = store.db.prepare('SELECT value FROM meta WHERE key = ?').get(dreamUndoneKey(snapshotId))
			if (row) return true
		} catch {}
		try {
			const rows = store.db.prepare("SELECT detail_json, reverted FROM activity WHERE kind = 'dream'").all()
			for (const r of rows) {
				if (!r || Number(r.reverted) !== 1) continue
				try {
					const detail = JSON.parse(String(r.detail_json ?? '{}'))
					if (detail?.snapshotId === snapshotId) return true
				} catch {}
			}
		} catch {}
		return false
	}

	const markDreamActivitiesReverted = (store, snapshotId) => {
		if (!store?.db || typeof store.db.prepare !== 'function' || !snapshotId) return
		try {
			const rows = store.db.prepare("SELECT id, detail_json, reverted FROM activity WHERE kind = 'dream' AND reverted = 0").all()
			for (const r of rows) {
				try {
					const detail = JSON.parse(String(r.detail_json ?? '{}'))
					if (detail?.snapshotId === snapshotId) {
						store.markActivityReverted?.(r.id)
					}
				} catch {}
			}
		} catch {}
	}

	const collectUndoneDreamSnapshotIds = (store) => {
		const undone = new Set()
		if (!store?.db || typeof store.db.prepare !== 'function') return undone
		try {
			const metaRows = store.db.prepare("SELECT key FROM meta WHERE key LIKE 'dream:undone:%'").all()
			for (const r of metaRows) {
				if (r && typeof r.key === 'string') undone.add(r.key.slice('dream:undone:'.length))
			}
		} catch {}
		try {
			const actRows = store.db.prepare("SELECT detail_json FROM activity WHERE kind = 'dream' AND reverted = 1").all()
			for (const r of actRows) {
				try {
					const detail = JSON.parse(String(r?.detail_json ?? '{}'))
					if (detail && typeof detail.snapshotId === 'string' && detail.snapshotId !== '') undone.add(detail.snapshotId)
				} catch {}
			}
		} catch {}
		return undone
	}

	const unmarkDreamSnapshotUndone = (store, targetSnapshotId) => {
		if (!store?.db || typeof store.db.prepare !== 'function' || !targetSnapshotId) return
		try {
			store.db.prepare('DELETE FROM meta WHERE key = ?').run(dreamUndoneKey(targetSnapshotId))
		} catch {}
		try {
			const rows = store.db.prepare("SELECT id, detail_json FROM activity WHERE kind = 'dream' AND reverted = 1").all()
			for (const r of rows) {
				try {
					const detail = JSON.parse(String(r.detail_json ?? '{}'))
					if (detail?.snapshotId === targetSnapshotId) {
						store.db.prepare('UPDATE activity SET reverted = 0 WHERE id = ?').run(r.id)
					}
				} catch {}
			}
		} catch {}
	}

	const attachSnapshotWorkspaceNames = (rows, resolvedHome, project = null) => {
		if (!Array.isArray(rows) || rows.length === 0) return rows
		const resolveWsName = buildWorkspaceNameResolver(resolvedHome, project)
		for (const row of rows) {
			const s = row?.summary
			const scopeKind = s?.scopeKind
			const scopeKey = s?.scopeKey
			if (scopeKind === SCOPE_PROJECT && typeof scopeKey === 'string' && scopeKey !== '') {
				const name = resolveWsName(scopeKind, scopeKey) || scopeKey
				row.workspaceName = name
				if (s) s.workspaceName = name
			} else if (row && !('workspaceName' in row)) {
				row.workspaceName = null
			}
		}
		return rows
	}

	const computeSnapshotRisk = (resolvedHome, inspected) => {
		const targetFiles = new Set((Array.isArray(inspected?.files) ? inspected.files : []).map((f) => f.relPath).filter(Boolean))
		const newerSnapshotIds = []
		let newerOverlapCount = 0
		if (targetFiles.size > 0 && Number.isFinite(inspected?.createdAtMs)) {
			try {
				const recent = listConsolidateSnapshots(resolvedHome, { limit: 100 })
				const overlappingFiles = new Set()
				for (const s of recent) {
					if (!s || s.snapshotId === inspected.snapshotId) continue
					if ((s.kind || s.summary?.kind) === 'pre-undo') continue
					if ((Number(s.createdAtMs) || 0) <= inspected.createdAtMs) continue
					const sFiles = Array.isArray(s.relPaths) ? s.relPaths : []
					let matched = false
					for (const rp of sFiles) {
						if (targetFiles.has(rp)) {
							matched = true
							overlappingFiles.add(rp)
						}
					}
					if (matched && newerSnapshotIds.length < 3) newerSnapshotIds.push(s.snapshotId)
				}
				newerOverlapCount = overlappingFiles.size
			} catch {}
		}
		return {
			hasNewerSnapshots: newerOverlapCount > 0,
			newerOverlapCount,
			newerSnapshotIds,
			hasPostHashes: inspected?.hasPostHashes === true,
			postHashMismatchCount: Number(inspected?.postHashMismatchCount) || 0,
		}
	}

	const listDreamSnapshots = (resolvedHome, store = null, project = null) => {
		try {
			const all = listConsolidateSnapshots(resolvedHome, { limit: 25, kind: 'dream' })
			const filtered = store?.db
				? (() => {
						const undoneIds = collectUndoneDreamSnapshotIds(store)
						return all.filter((s) => !undoneIds.has(s.snapshotId))
					})()
				: all
			return attachSnapshotWorkspaceNames(filtered, resolvedHome, project)
		} catch {
			return []
		}
	}

	const mapSnapshotErrorMessage = (code, fallback) => {
		if (code === 'invalid_snapshot_id') return '无效的快照标识'
		if (code === 'snapshot_not_found') return '找不到对应的 Deep Dream 快照'
		if (code === 'snapshot_corrupt') return '快照文件损坏或无法读取'
		if (code === 'invalid_snapshot_path') return '快照包含越界路径，已拒绝恢复'
		if (code === 'backup_failed') return '撤回前自动备份失败'
		if (code === 'restore_failed') return '恢复文件时发生错误'
		if (code === 'not_dream_snapshot') return '该快照不是 Deep Dream 快照，拒绝撤回'
		if (code === 'already_reverted') return '该次 Deep Dream 已撤回'
		if (code === 'ledger_sync_failed') return '文件已恢复但事实账本同步失败'
		return fallback || '撤回 Deep Dream 快照失败'
	}

	const undoDreamSnapshotSafe = (resolvedHome, store, snapshotId) => {
		const inspected = inspectConsolidateSnapshot(resolvedHome, snapshotId, { includeDiff: false })
		if (!inspected.ok) {
			return {
				ok: false,
				code: inspected.code,
				error: mapSnapshotErrorMessage(inspected.code, inspected.error),
				status: inspected.code === 'snapshot_not_found' ? 404 : 400,
			}
		}
		if (inspected.kind !== 'dream') {
			return {
				ok: false,
				code: 'not_dream_snapshot',
				error: mapSnapshotErrorMessage('not_dream_snapshot'),
				status: 400,
			}
		}
		if (isDreamSnapshotUndone(store, snapshotId)) {
			return {
				ok: false,
				code: 'already_reverted',
				error: mapSnapshotErrorMessage('already_reverted'),
				status: 409,
			}
		}
		const result = undoConsolidation({ home: resolvedHome, snapshotId, backupCurrent: true })
		if (!result.ok) {
			return {
				ok: false,
				code: result.code,
				error: mapSnapshotErrorMessage(result.code, result.error),
				status: result.code === 'snapshot_not_found' ? 404 : 500,
			}
		}
		const snapMeta = inspected.meta && typeof inspected.meta === 'object' ? inspected.meta : {}
		const scopeKind = snapMeta.scopeKind === SCOPE_PROJECT ? SCOPE_PROJECT : SCOPE_PERSON
		const scopeKey = scopeKind === SCOPE_PROJECT ? String(snapMeta.scopeKey ?? '') : PERSON_SCOPE_KEY
		const synced = syncMuseScopeFacts({
			home: resolvedHome,
			store,
			scopeKind,
			scopeKey,
			coalesceWindowMs: 0,
		})
		if (synced === null) {
			return {
				ok: false,
				code: 'ledger_sync_failed',
				error: mapSnapshotErrorMessage('ledger_sync_failed'),
				status: 500,
			}
		}
		markDreamActivitiesReverted(store, snapshotId)
		try {
			store?.db
				?.prepare(
					'INSERT INTO meta (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
				)
				.run(dreamUndoneKey(snapshotId), String(Date.now()), Date.now())
		} catch {}
		return { ok: true, result, status: 200 }
	}

	const readMuse = (h, p, s, extraOpts = {}) => readMuseView(h, p, s, { ...extraOpts, budgetConfig })
	const budgetOptsFor = (scopeKind, scopeKey) => ({
		budgetLimit: resolveMemoryBudget(budgetConfig, { scopeKind, scopeKey }),
	})

	const buildWorkspaceNameResolver = (resolvedHome, project) => {
		const map = new Map()
		if (project?.key && project?.name) map.set(project.key, project.name)
		try {
			for (const ws of listWorkspaceMemories(resolvedHome)) {
				if (ws?.scopeKey && ws?.workspaceName) map.set(ws.scopeKey, ws.workspaceName)
			}
		} catch {
			// Best-effort workspace name lookup.
		}
		return (scopeKind, scopeKey) => {
			if (scopeKind !== SCOPE_PROJECT || typeof scopeKey !== 'string' || scopeKey === '') return ''
			const hit = map.get(scopeKey)
			if (hit) return hit
			const loc = resolveWorkspaceMemoryLocation(resolvedHome, { scopeKey })
			const name = loc?.workspaceName || scopeKey
			map.set(scopeKey, name)
			return name
		}
	}

	const notifyRetired = (payload) => {
		if (typeof onMemoryRetired !== 'function') return
		try {
			onMemoryRetired(payload)
		} catch {
			// Best-effort obsolete notice hook.
		}
	}

	let healthCache = null
	const readHealthView = (store) => {
		const key = String(home ?? '')
		const now = Date.now()
		if (healthCache !== null && healthCache.key === key && now - healthCache.at < HEALTH_CACHE_TTL_MS) {
			return healthCache.value
		}
		const value = computeHealthReminders({ home, store, budgetConfig })
		healthCache = { key, at: now, value }
		return value
	}
	const invalidateHealthCache = () => {
		healthCache = null
	}
	const readRetiredRawRows = (store, { allWorkspaces, scopeKey }) => {
		if (!store?.db) return []
		try {
			if (allWorkspaces === true) {
				return store.db
					.prepare('SELECT id FROM raw WHERE deleted_at IS NULL AND retired_at IS NOT NULL ORDER BY rowid ASC')
					.all()
			}
			if (typeof scopeKey === 'string' && scopeKey !== '') {
				return store.db
					.prepare("SELECT id FROM raw WHERE deleted_at IS NULL AND retired_at IS NOT NULL AND (scope_kind = 'person' OR (scope_kind = 'project' AND scope_key = ?)) ORDER BY rowid ASC")
					.all(scopeKey)
			}
			return store.db
				.prepare("SELECT id FROM raw WHERE deleted_at IS NULL AND retired_at IS NOT NULL AND scope_kind = 'person' ORDER BY rowid ASC")
				.all()
		} catch {
			return []
		}
	}

	const snapshotScopeFacts = (store, scopeKind, scopeKey) => {
		if (!store?.db) return []
		try {
			return store.db
				.prepare('SELECT id, summary FROM mem_fact WHERE scope_kind = ? AND scope_key = ? AND valid_to IS NULL')
				.all(scopeKind, scopeKey)
		} catch {
			return []
		}
	}

	const syncScopeFactsAndNotify = (store, syncOpts, reason) => {
		const isProj = syncOpts.scopeKind === SCOPE_PROJECT
		const scopeKind = isProj ? SCOPE_PROJECT : SCOPE_PERSON
		const scopeKey = isProj ? String(syncOpts.scopeKey ?? '') : PERSON_SCOPE_KEY
		if (isProj && scopeKey === '') return null
		const before = snapshotScopeFacts(store, scopeKind, scopeKey)
		const res = syncMuseScopeFacts({ ...syncOpts, store, scopeKind, scopeKey })
		if (before.length > 0 && store?.db) {
			try {
				const retiredRows = store.db
					.prepare('SELECT id, summary FROM mem_fact WHERE valid_to IS NOT NULL AND id IN (SELECT value FROM json_each(?))')
					.all(JSON.stringify(before.map((f) => f.id)))
				if (retiredRows.length > 0) {
					notifyRetired({
						factIds: retiredRows.map((r) => r.id),
						labels: retiredRows.map((r) => r.summary),
						items: retiredRows.map((r) => ({ ref: 'fact:' + r.id, id: r.id, summary: r.summary, reason })),
					})
				}
			} catch {
				// Best-effort retired-fact notification.
			}
		}
		return res
	}

	const resolveCwd = (inputCwd) => {
		if (typeof inputCwd === 'string' && inputCwd.trim() !== '') return inputCwd
		if (typeof resolveSessionCwd === 'function') {
			try {
				return resolveSessionCwd() ?? ''
			} catch {
				return ''
			}
		}
		return ''
	}

	const buildFullState = (cwd, params) => {
		const store = getStore()
		const project = projectFromCwd(cwd)
		const settings = readPanelSettings(home)
		const sessionId = params?.get ? (params.get('sessionId') ?? '') : ''
		const sessionMode = typeof getSessionMode === 'function' ? getSessionMode(sessionId) : 'normal'
		const muse = readMuse(home, project, store)
		const resolveWsName = buildWorkspaceNameResolver(home, project)
		const vector = vectorStateOf(embeddingStatus)
		const vectorHealthy =
			vector.state === EMBED_READY || vector.state === EMBED_LOADING || vector.state === EMBED_IDLE
		const raw = rawPageOf(store, params ?? new URLSearchParams())
		if (raw.invalidTimeRange) {
			return { ok: false, code: 'invalid_time_range', error: raw.message, message: raw.message }
		}
		const decorateRaw = (row) => {
			if (row.scopeKind === SCOPE_PROJECT) row.workspaceName = resolveWsName(row.scopeKind, row.scopeKey)
			return row
		}
		for (const row of raw.rows) decorateRaw(row)
		const engine = engineStatsOf(store, muse)
		const healthView = readHealthView(store)
		return {
			ok: true,
			enabled: settings.enabled,
			settings,
			sessionId,
			sessionMode,
			muse,
			vector,
			raw,
			engine,
			reminders: healthView.reminders,
			diagnostics: healthView.diagnostics,
			health: healthView.health,
			status: { vector: vectorHealthy ? 'on' : 'off', db: 'ok', tools: toolStateOf(toolStatus) },
			stats: {
				total: raw.counts.all,
				raws: raw.counts.all,
				trash: raw.counts.trash,
			},
			identity: {
				persona: muse.soul.content,
				card: muse.identity.card,
			},
		}
	}

	async function handleGet(request) {
		try {
			const url = new URL(request.url)
			const params = url.searchParams
			const cwd = resolveCwd(params.get('cwd'))
			const view = params.get('view') ?? ''
			if (view === 'dream-models') {
				const forceRefresh = params.get('refresh') === '1' || params.get('forceRefresh') === '1'
				const res = await modelCache.list({ forceRefresh })
				return json({ ok: true, ...res })
			}
			if (view === 'dream-model-efforts') {
				const model = (params.get('model') ?? '').trim()
				const llm = typeof getLlm === 'function' ? getLlm() : null
				const info = await resolveDreamModelEfforts(llm, model, { timeoutMs: 3_000 })
				return json({ ok: true, model, ...info })
			}
			if (view === 'dream-snapshots') {
				const resolvedHome = home ?? resolveSoulHome()
				let opened = null
				try { opened = typeof getStore === 'function' ? getStore() : null } catch {}
				return json({ ok: true, dreamSnapshots: listDreamSnapshots(resolvedHome, opened) })
			}
			if (view === 'raw-detail') {
				const store = getStore()
				const project = projectFromCwd(cwd)
				const id = (params.get('id') ?? '').trim()
				if (id === '') return json({ ok: false, error: '缺少原话 id' }, 400)
				const row = typeof store.getRaw === 'function' ? store.getRaw(id, { includeDeleted: true }) : null
				if (row === null) return json({ ok: false, error: '找不到原话' }, 404)
				if (row.deletedAt == null && row.retiredAt == null) {
					try {
						if (typeof store.touchRawUsage === 'function') store.touchRawUsage([row.id])
					} catch {}
				}
				const q = params.get('q') ?? ''
				const terms = q.trim() === '' ? [] : extractSearchTerms(q, { dropStopWords: true })
				const detail = rawRowOf(row, terms, { compact: false })
				if (detail.scopeKind === SCOPE_PROJECT) detail.workspaceName = buildWorkspaceNameResolver(home, project)(detail.scopeKind, detail.scopeKey)
				if (typeof store.citationsForRawIds === 'function') {
					const factCite = store.citationsForRawIds([row.id], { activeOnly: true, factOnly: true }).get(row.id)
					detail.factRefCount = factCite ? (Array.isArray(factCite.citingFacts) && factCite.citingFacts.length > 0 ? factCite.citingFacts.length : factCite.count) : 0
					detail.citedFacts = factCite && Array.isArray(factCite.citingFacts) ? factCite.citingFacts.slice(0, 3) : []
				}
				return json({ ok: true, row: detail })
			}
			if (view === 'health') {
				const store = getStore()
				const healthView = readHealthView(store)
				return json({
					ok: true,
					reminders: healthView.reminders,
					diagnostics: healthView.diagnostics,
					health: healthView.health,
				})
			}
			if (view === 'raw-context') {
				const store = getStore()
				const project = projectFromCwd(cwd)
				const id = (params.get('id') ?? '').trim()
				if (id === '') return json({ ok: false, error: '缺少原话 id' }, 400)
				const depthRaw = Number.parseInt(params.get('depth') ?? '', 10)
				const depth = Number.isInteger(depthRaw) ? Math.max(1, Math.min(8, depthRaw)) : 2
				const scopeParam = params.get('scope') ?? ''
				const scopeKeyParam = params.get('scopeKey') ?? ''
				let tierScope
				if (scopeParam === 'global') tierScope = { kind: SCOPE_PERSON, key: PERSON_SCOPE_KEY }
				else if (scopeParam === 'workspace' && scopeKeyParam !== '' && isValidWorkspaceScopeKey(scopeKeyParam)) {
					tierScope = { kind: SCOPE_PROJECT, key: scopeKeyParam }
				}
				const ctx = store.resolveRawAnchorContext({ anchorId: id, depth, scope: tierScope, includePerson: true })
				if (!ctx.ok) {
					return json(
						{ ok: false, code: ctx.code, status: ctx.status, anchorId: ctx.anchorId },
						ctx.status === 'not_found' ? 404 : 400,
					)
				}
				const resolveWsName = buildWorkspaceNameResolver(home, project)
				const mapRow = (row) => {
					const out = rawRowOf(row, [], { compact: false })
					if (out.scopeKind === SCOPE_PROJECT) out.workspaceName = resolveWsName(out.scopeKind, out.scopeKey)
					return out
				}
				return json({
					ok: true,
					depth,
					anchor: mapRow(ctx.anchor),
					before: (ctx.before || []).map(mapRow),
					after: (ctx.after || []).map(mapRow),
				})
			}
			if (view === 'raw' || view === 'raws' || params.get('raws') === '1') {
				const store = getStore()
				const project = projectFromCwd(cwd)
				const resolveWsName = buildWorkspaceNameResolver(home, project)
				const decorateRaw = (row) => {
					if (row && row.scopeKind === SCOPE_PROJECT) row.workspaceName = resolveWsName(row.scopeKind, row.scopeKey)
					return row
				}
				if (params.get('paged') === '1') {
					const page = await pagedRawPage(store, params, embedQuery, getMinSimilarity)
					if (page === null) return json({ ok: false, error: '原话分页不可用' }, 500)
					if (page.invalidTimeRange) {
						return json({ ok: false, code: 'invalid_time_range', error: page.message, message: page.message }, 400)
					}
					if (page.invalidCursor) {
						return json({ ok: false, code: 'invalid_cursor', error: '无效的原话分页位置' }, 400)
					}
					if (page.invalidRevision) {
						return json({ ok: false, code: 'invalid_revision', error: '缺少原话快照版本' }, 400)
					}
					if (page.stale) {
						return json(
							{
								ok: false,
								code: 'raw_stale',
								error: '原话列表已发生变化，请重新读取',
								revision: page.revision,
							},
							409,
						)
					}
					for (const row of page.rows || []) decorateRaw(row)
					if (page.detail) decorateRaw(page.detail)
					return json({ ok: true, ...page })
				}
				const rq = rawQueryOf(params)
				if (rq.invalidTimeRange) {
					return json({ ok: false, code: 'invalid_time_range', error: rq.message, message: rq.message }, 400)
				}
				const page =
					rq.hasExplicitMode && rq.mode === 'exact' && rq.query.trim() !== '' && !rq.deleted && !rq.retired && rq.id === ''
						? await pagedRawPage(store, params, embedQuery, getMinSimilarity)
						: ((await hybridRawPage(store, params, embedQuery, getMinSimilarity)) ?? rawPageOf(store, params))
				if (page && page.invalidTimeRange) {
					return json({ ok: false, code: 'invalid_time_range', error: page.message, message: page.message }, 400)
				}
				for (const row of page.rows || []) decorateRaw(row)
				return json({ ok: true, ...page, raw: page })
			}
			if (view === 'inspector') {
				const store = getStore()
				const project = projectFromCwd(cwd)
				const settings = readPanelSettings(home)
				const muse = readMuse(home, project, store, { inspectorOnly: true })
				const vector = vectorStateOf(embeddingStatus)
				const vectorHealthy =
					vector.state === EMBED_READY || vector.state === EMBED_LOADING || vector.state === EMBED_IDLE
				const sessionId = params.get('sessionId') ?? ''
				const sessionMode = typeof getSessionMode === 'function' ? getSessionMode(sessionId) : 'normal'
				const recalled = typeof getSessionRecall === 'function' ? getSessionRecall(sessionId) : []
				const healthView = readHealthView(store)
				return json({
					ok: true,
					enabled: settings.enabled,
					settings,
					muse,
					vector,
					engine: engineStatsOf(store, muse),
					sessionId,
					sessionMode,
					recalled: Array.isArray(recalled) ? recalled : [],
					reminders: healthView.reminders,
					diagnostics: healthView.diagnostics,
					health: healthView.health,
					status: { vector: vectorHealthy ? 'on' : 'off', db: 'ok', tools: toolStateOf(toolStatus) },
				})
			}
			if (view === 'topic') {
				const resolvedHome = home ?? resolveSoulHome()
				const scope = params.get('scope') === 'workspace' ? 'workspace' : 'global'
				const project = projectFromCwd(cwd)
				const scopeKey = scope === 'workspace' ? (params.get('scopeKey') || project?.key || '') : ''
				const topic = params.get('topic') ?? ''
				const loc = resolveTopicLocation(
					resolvedHome,
					scope === 'workspace' ? { scopeKey, projectRoot: project?.root ?? '', topic } : { topic },
				)
				if (loc === null) return json({ ok: false, code: 'invalid_topic', error: '无效的专题名称或工作区标识' }, 400)
				const file = readMuseFile(loc.path)
				return json({
					ok: true,
					scope,
					scopeKey: loc.scopeKey ?? scopeKey,
					topic: loc.topic,
					path: loc.path,
					exists: file.exists,
					content: file.exists ? file.content : '',
					updatedAt: file.updatedAt,
					chars: charCountOf(file.content),
				})
			}
			if (view === 'timeline') {
				const store = getStore()
				const resolvedHome = home ?? resolveSoulHome()
				const project = projectFromCwd(cwd)
				const q = params.get('q') ?? ''
				const status = params.get('status') ?? 'active'
				const scopeParam = params.get('scope') ?? 'all'
				const explicitScopeKey = (params.get('scopeKey') ?? '').trim()
				const scopeKeyParam = explicitScopeKey || project?.key || ''
				if (explicitScopeKey !== '' && !isValidWorkspaceScopeKey(explicitScopeKey)) {
					return json({ ok: false, code: 'invalid_scope', error: '无效的工作区标识' }, 400)
				}
				const monthRaw = (params.get('month') ?? '').trim()
				if (monthRaw !== '' && !/^\d{4}-(?:0[1-9]|1[0-2])$/.test(monthRaw)) {
					return json({ ok: false, code: 'invalid_month', error: '无效的时间线月份' }, 400)
				}
				const daysRaw = Number.parseInt(params.get('days') ?? '', 10)
				const days = Number.isInteger(daysRaw) && daysRaw > 0 ? Math.min(daysRaw, 3650) : 0
				const sinceParam = (params.get('since') ?? '').trim()
				const untilParam = (params.get('until') ?? '').trim()
				if (days > 0 && sinceParam !== '') {
					return json({ ok: false, code: 'invalid_time_range', error: 'days and since are mutually exclusive' }, 400)
				}
				let since = days > 0 ? Date.now() - days * DAY_MS : undefined
				if (sinceParam !== '') {
					const parsedSince = parseTimeBound(sinceParam, 'start')
					if (!parsedSince.ok) return json({ ok: false, code: 'invalid_time_range', error: parsedSince.message }, 400)
					since = parsedSince.ts
				}
				let until
				if (untilParam !== '') {
					const parsedUntil = parseTimeBound(untilParam, 'end')
					if (!parsedUntil.ok) return json({ ok: false, code: 'invalid_time_range', error: parsedUntil.message }, 400)
					until = parsedUntil.ts
				}
				if (since !== undefined && until !== undefined && since > until) {
					return json({ ok: false, code: 'invalid_time_range', error: 'since must be <= until' }, 400)
				}
				let tierScope
				if (scopeParam === 'global') tierScope = { kind: SCOPE_PERSON, key: PERSON_SCOPE_KEY }
				else if ((scopeParam === 'workspace' || explicitScopeKey !== '') && scopeKeyParam !== '') {
					if (!isValidWorkspaceScopeKey(scopeKeyParam)) {
						return json({ ok: false, code: 'invalid_scope', error: '无效的工作区标识' }, 400)
					}
					tierScope = { kind: SCOPE_PROJECT, key: scopeKeyParam }
				}
				const limitRaw = Number.parseInt(params.get('limit') ?? '', 10)
				const offsetRaw = Number.parseInt(params.get('offset') ?? '', 10)
				const limit = Number.isInteger(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 200) : RAW_PAGE_SIZE
				const offset = Number.isInteger(offsetRaw) && offsetRaw >= 0 ? offsetRaw : 0
				const cursorRaw = (params.get('cursor') ?? '').trim()
				const cursor = cursorRaw === '' ? null : decodeTimelineCursor(cursorRaw)
				if (cursorRaw !== '' && cursor === null) {
					return json({ ok: false, code: 'invalid_cursor', error: '无效的时间线分页位置' }, 400)
				}
				const expectedRevision = (params.get('revision') ?? '').trim()
				if (cursor !== null && expectedRevision === '') {
					return json({ ok: false, code: 'invalid_revision', error: '缺少时间线快照版本' }, 400)
				}
				const onlyChanged = params.get('onlyChanged') === '1' || params.get('onlyChanged') === 'true'
				const includeDetail = params.get('includeDetail') === '1' || params.get('includeDetail') === 'true'
				const detailId = (params.get('detailId') ?? '').trim()
				const focusId = (params.get('focusId') ?? '').trim()
				const work = () => {
					const revision = databaseRevision(store)
					if (cursor !== null && expectedRevision !== '' && expectedRevision !== revision) {
						return { stale: true, revision }
					}
					const page =
						typeof store.listFactsTimeline === 'function'
							? store.listFactsTimeline({
									query: q,
									status,
									grouped: status === 'all',
									scope: tierScope,
									month: monthRaw === '' ? undefined : monthRaw,
									since,
									until,
									onlyChanged,
									cursor,
									limit,
									offset,
								})
							: store.listFacts({
									query: q,
									status,
									grouped: status === 'all',
									scope: tierScope,
									limit,
									offset,
								})
					const resolveWsName = buildWorkspaceNameResolver(resolvedHome, project)
					const rows = page.rows.map((row) => ({
						...row,
						workspaceName: resolveWsName(row.scopeKind, row.scopeKey),
					}))
					let focused = null
					if (focusId !== '') {
						focused = rows.find((row) => row.id === focusId) || null
						if (!focused && typeof store.getFact === 'function') {
							const loaded = store.getFact(focusId)
							if (loaded) {
								focused = {
									...loaded,
									workspaceName: resolveWsName(loaded.scopeKind, loaded.scopeKey),
								}
								if (offset === 0 && cursor === null) {
									rows.unshift(focused)
								}
							}
						}
					}
					let detail = null
					if (includeDetail && (rows.length > 0 || focused)) {
						const target = focused || (detailId !== '' && rows.find((row) => row.id === detailId)) || rows[0]
						detail = factDetailOf(store, target)
					}
					return {
						stale: false,
						revision,
						page,
						rows,
						detail,
					}
				}
				const snapshot = typeof store.readSnapshot === 'function' ? store.readSnapshot(work) : work()
				if (snapshot.stale) {
					return json(
						{
							ok: false,
							code: 'timeline_stale',
							error: '时间线已发生变化，请重新读取',
							revision: snapshot.revision,
						},
						409,
					)
				}
				return json({
					ok: true,
					rows: snapshot.rows,
					total: snapshot.page.total,
					counts: snapshot.page.counts,
					months: Array.isArray(snapshot.page.months) ? snapshot.page.months : [],
					limit,
					offset,
					hasMore:
						snapshot.page.hasMore === true ||
						(offset + snapshot.rows.length < snapshot.page.total && snapshot.page.nextCursor === undefined),
					nextCursor:
						typeof encodeTimelineCursor === 'function' && snapshot.page.nextCursor
							? encodeTimelineCursor(snapshot.page.nextCursor)
							: null,
					revision: snapshot.revision,
					detail: snapshot.detail,
				})
			}
			if (view === 'fact-history') {
				const store = getStore()
				const subject = params.get('subject') ?? ''
				const predicate = params.get('predicate') ?? ''
				const scopeKind = params.get('scopeKind') ?? ''
				const scopeKey = params.get('scopeKey') ?? ''
				const detail = factDetailOf(store, {
					id: '',
					scopeKind,
					scopeKey,
					subject,
					predicate,
				})
				return json({
					ok: true,
					history: detail.history,
					rawHistory: detail.rawHistory,
					rawHistoryCount: detail.rawHistoryCount,
					sourceRaws: detail.sourceRaws,
				})
			}
			if (view === 'digest-detail') {
				const store = getStore()
				const id = (params.get('id') ?? '').trim()
				if (id === '') return json({ ok: false, error: '缺少工程摘要 id' }, 400)
				const digest = typeof store.getToolDigest === 'function' ? store.getToolDigest(id) : null
				if (digest === null) return json({ ok: false, error: '找不到工程摘要' }, 404)
				const turnRawsList =
					typeof store.getDigestTurnRaws === 'function' ? store.getDigestTurnRaws(digest) : []
				const safeTurnRaws = Array.isArray(turnRawsList) ? turnRawsList : []
				const userRaw = safeTurnRaws.find((r) => r && r.role === 'user' && typeof r.text === 'string' && r.text.trim() !== '')
				return json({
					ok: true,
					id,
					row: annotateDigestDrift([digestListRowOf(digest, [], userRaw ? userRaw.text : null)], projectFromCwd(cwd))[0],
					turnRaws: safeTurnRaws.map(rawRowOf),
				})
			}
			if (view === 'digests') {
				const store = getStore()
				const resolvedHome = home ?? resolveSoulHome()
				const project = projectFromCwd(cwd)
				if (params.get('paged') === '1') {
					const page = await pagedDigestPage(store, params, project)
					if (page.invalidScope) {
						return json({ ok: false, code: 'invalid_scope', error: '无效的工作区标识' }, 400)
					}
					if (page.invalidTimeRange) {
						return json({ ok: false, code: 'invalid_time_range', error: page.message || '无效的时间范围' }, 400)
					}
					if (page.invalidCursor) {
						return json({ ok: false, code: 'invalid_cursor', error: '无效的工程摘要分页位置' }, 400)
					}
					if (page.invalidRevision) {
						return json({ ok: false, code: 'invalid_revision', error: '缺少工程摘要快照版本' }, 400)
					}
					if (page.stale) {
						return json(
							{ ok: false, code: 'digest_stale', error: '工程摘要列表已发生变化，请重新读取', revision: page.revision },
							409,
						)
					}
					const resolveWsName = buildWorkspaceNameResolver(resolvedHome, project)
					const rows = page.rows.map((row) => ({
						...row,
						workspaceName: resolveWsName(row.scopeKind, row.scopeKey),
					}))
					return json({ ok: true, ...page, rows })
				}
				const q = params.get('q') ?? ''
				const scopeParam = params.get('scope') ?? 'all'
				const explicitScopeKey = (params.get('scopeKey') ?? '').trim()
				const scopeKeyParam = explicitScopeKey || project?.key || ''
				if (explicitScopeKey !== '' && !isValidWorkspaceScopeKey(explicitScopeKey)) {
					return json({ ok: false, code: 'invalid_scope', error: '无效的工作区标识' }, 400)
				}
				let tierScope
				if (scopeParam === 'global') tierScope = { kind: SCOPE_PERSON, key: PERSON_SCOPE_KEY }
				else if ((scopeParam === 'workspace' || explicitScopeKey !== '') && scopeKeyParam !== '') {
					if (!isValidWorkspaceScopeKey(scopeKeyParam)) {
						return json({ ok: false, code: 'invalid_scope', error: '无效的工作区标识' }, 400)
					}
					tierScope = { kind: SCOPE_PROJECT, key: scopeKeyParam }
				}
				const statusParam = params.get('status') ?? 'active'
				const daysRaw = Number.parseInt(params.get('days') ?? '', 10)
				const days = Number.isInteger(daysRaw) && daysRaw > 0 ? Math.min(daysRaw, 3650) : 0
				const sinceParam = (params.get('since') ?? '').trim()
				const untilParam = (params.get('until') ?? '').trim()
				if (days > 0 && sinceParam !== '') {
					return json({ ok: false, code: 'invalid_time_range', error: 'days and since are mutually exclusive' }, 400)
				}
				let since = days > 0 ? Date.now() - days * DAY_MS : undefined
				if (sinceParam !== '') {
					const parsed = parseTimeBound(sinceParam, 'start')
					if (!parsed.ok) return json({ ok: false, code: 'invalid_time_range', error: `invalid since: ${sinceParam}` }, 400)
					since = parsed.ts
				}
				let until
				if (untilParam !== '') {
					const parsed = parseTimeBound(untilParam, 'end')
					if (!parsed.ok) return json({ ok: false, code: 'invalid_time_range', error: `invalid until: ${untilParam}` }, 400)
					until = parsed.ts
				}
				if (since !== undefined && until !== undefined && since > until) {
					return json({ ok: false, code: 'invalid_time_range', error: 'since must be <= until' }, 400)
				}
				const groupBy = params.get('groupBy') ?? ''
				const limitRaw = Number.parseInt(params.get('limit') ?? '', 10)
				const offsetRaw = Number.parseInt(params.get('offset') ?? '', 10)
				const limit = Number.isInteger(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 200) : RAW_PAGE_SIZE
				const offset = Number.isInteger(offsetRaw) && offsetRaw >= 0 ? offsetRaw : 0
				const resolveWsName = buildWorkspaceNameResolver(resolvedHome, project)
				if (groupBy === 'episode' && typeof store.listToolEpisodes === 'function') {
					const epPage = store.listToolEpisodes({
						scope: tierScope,
						limit,
						offset,
					})
					const rows = epPage.rows.map((ep) => ({
						...ep,
						workspaceName: resolveWsName(ep.scopeKind, ep.scopeKey),
					}))
					return json({
						ok: true,
						groupBy: 'episode',
						rows,
						total: epPage.total,
						limit,
						offset,
						hasMore: offset + rows.length < epPage.total,
					})
				}
				const page = store.listToolDigests({
					query: q,
					scope: tierScope,
					status: statusParam,
					since,
					until,
					limit,
					offset,
				})
				const annotated = annotateDigestDrift(page.rows, project)
				const rows = annotated.map((row, index) => {
					const out = {
						...row,
						workspaceName: resolveWsName(row.scopeKind, row.scopeKey),
					}
					if (index === 0 && typeof store.getDigestTurnRaws === 'function') {
						const turnRawsList = store.getDigestTurnRaws(row)
						out.turnRaws = Array.isArray(turnRawsList) ? turnRawsList.map(rawRowOf) : []
					}
					return out
				})
				return json({
					ok: true,
					rows,
					total: page.total,
					counts: rawCountsOf(store),
					limit,
					offset,
					hasMore: offset + rows.length < page.total,
				})
			}
			const fullState = buildFullState(cwd, params)
			if (fullState && fullState.ok === false && fullState.code === 'invalid_time_range') {
				return json(fullState, 400)
			}
			return json(fullState)
		} catch (error) {
			if (error instanceof PanelSettingsCorruptError) {
				return json({ ok: false, code: error.code, error: panelFailureMessage(error) }, 500)
			}
			return json({ ok: false, error: panelFailureMessage(error) }, 500)
		}
	}

	const fail = (error, status = 400, code) => json(code ? { ok: false, code, error } : { ok: false, error }, status)
	const trimmed = (v) => (typeof v === 'string' ? v.trim() : '')
	const boolSettingOp = (key, extra) => ({ body }) => {
		const settings = writePanelSettings({ [key]: Boolean(body[key]) }, home)
		return json({ ok: true, ...(extra ? extra(settings) : {}), settings })
	}
	const digestStateOp = (method, notFoundMsg, extra, retiredReason) => ({ body, store }) => {
		const id = trimmed(body.id)
		if (!id) return fail('缺少工程摘要 id')
		if (!store[method](id)) return fail(notFoundMsg, 404)
		if (retiredReason) notifyRetired({ digestIds: [id], labels: [id], items: [{ ref: 'digest:' + id, id, summary: id, reason: retiredReason }] })
		const updated = typeof store.getToolDigest === 'function' ? store.getToolDigest(id) : null
		return json({
			ok: true,
			id,
			...extra,
			...(updated ? { row: updated } : {}),
			revision: typeof store.getDigestRevision === 'function' ? store.getDigestRevision() : null,
		})
	}

	/** One handler per `op`; an unknown `op` never reaches a handler. */
	const POST_HANDLERS = {
		'muse-save': ({ body, project, store }) => {
			const file = typeof body.file === 'string' ? body.file.trim().toLowerCase() : ''
			const content = typeof body.content === 'string' ? body.content : ''
			const resolvedHome = home ?? resolveSoulHome()
			const paths = resolveMusePaths(resolvedHome)
			let targetPath = ''
			let scopeKey = ''
			let label = ''
			if (file === 'soul' || file === 'soul.md') {
				targetPath = paths.soul
				label = 'SOUL.md'
			} else if (file === 'identity' || file === 'identity.md') {
				targetPath = paths.identity
				label = 'IDENTITY.md'
			} else if (isGlobalMemoryFile(file)) {
				targetPath = paths.globalMemory
				label = 'MEMORY.md'
			} else if (file === 'workspace') {
				scopeKey = typeof body.scopeKey === 'string' ? body.scopeKey : (project?.key ?? '')
				const loc = resolveWorkspaceMemoryLocation(resolvedHome, {
					projectRoot: project?.root ?? '',
					scopeKey,
					workspaceName: typeof body.workspaceName === 'string' ? body.workspaceName : '',
				})
				if (!loc) return json({ ok: false, error: '未指定工作区，无法保存项目记忆' }, 400)
				targetPath = loc.path
				scopeKey = loc.scopeKey
				label = 'MEMORY.md'
			} else {
				return json({ ok: false, error: '未知文档类型：' + file }, 400)
			}
			const target = documentTarget(file, scopeKey)
			const before = readMuseFile(targetPath)
			const saved = writeMuseFile(targetPath, content)
			if (!saved.ok) {
				if (saved.code === 'secret_refused') recordSecretBlocked(store, target, saved.secret)
				return json({ ok: false, error: saved.message || '保存失败', code: saved.code }, 400)
			}
			recordDocWrite(store, {
				actor: 'user',
				kind: 'doc_write',
				target,
				title: '保存了 ' + label,
				subtitle: writeModeSubtitle('text'),
				mode: 'text',
				file: label,
				scopeKey,
				charCount: charCountOf(saved.content),
				prevCharCount: charCountOf(before.content),
				...buildTextWriteDiff(before.content, saved.content, before.exists),
			})
			if (file === 'soul' || file === 'soul.md' || file === 'identity' || file === 'identity.md') {
				resetIdentityCache()
				if (typeof onIdentitySaved === 'function') onIdentitySaved()
			} else if (isGlobalMemoryFile(file)) {
				syncScopeFactsAndNotify(
					store,
					{ home: resolvedHome, scopeKind: SCOPE_PERSON, scopeKey: PERSON_SCOPE_KEY },
					'全体 MEMORY.md 已更新',
				)
			} else if (file === 'workspace') {
				syncScopeFactsAndNotify(
					store,
					{
						home: resolvedHome,
						scopeKind: SCOPE_PROJECT,
						scopeKey,
						workspaceName: typeof body.workspaceName === 'string' ? body.workspaceName : '',
					},
					'项目 MEMORY.md 已更新',
				)
			}
			invalidateHealthCache()
			if (typeof onResumeIndex === 'function') {
				try {
					onResumeIndex()
				} catch {}
			}
			return json({ ok: true, muse: readMuseView(home, project, store) })
		},
		'muse-delete': ({ body, project, store }) => {
			const resolvedHome = home ?? resolveSoulHome()
			const scopeKey = typeof body.scopeKey === 'string' ? body.scopeKey.trim() : ''
			const result = deleteWorkspaceMemory(resolvedHome, scopeKey)
			if (!result.ok) return json({ ok: false, error: result.message || '删除失败', code: result.code }, 400)
			if (result.deleted) {
				syncScopeFactsAndNotify(
					store,
					{ home: resolvedHome, scopeKind: SCOPE_PROJECT, scopeKey },
					'已删除项目记忆',
				)
				recordPanelActivity(store, {
					actor: 'user',
					kind: 'doc_delete',
					title: '删除了项目记忆',
					subtitle: scopeKey,
					target: 'ws:' + scopeKey,
					detail: { scopeKey },
				})
			}
			return json({ ok: true, deleted: result.deleted, muse: readMuseView(home, project, store) })
		},
		'topic-save': ({ body, project, store }) => {
			const resolvedHome = home ?? resolveSoulHome()
			const scope = body.scope === 'workspace' ? 'workspace' : 'global'
			const scopeKey = scope === 'workspace' ? (typeof body.scopeKey === 'string' && body.scopeKey !== '' ? body.scopeKey : (project?.key ?? '')) : ''
			const rawTopic = typeof body.topic === 'string' ? body.topic.trim() : ''
			const slug = topicSlug(rawTopic)
			if (slug === '') return json({ ok: false, code: 'invalid_topic', error: '专题名称不能为空或仅含特殊符号' }, 400)
			const loc = resolveTopicLocation(
				resolvedHome,
				scope === 'workspace' ? { scopeKey, projectRoot: project?.root ?? '', topic: slug } : { topic: slug },
			)
			if (loc === null) return json({ ok: false, code: 'invalid_topic', error: '无效的专题路径或工作区标识' }, 400)
			const content = typeof body.content === 'string' ? body.content : ''
			const target = scope === 'workspace' ? 'topic:ws:' + (loc.scopeKey ?? scopeKey) + ':' + loc.topic : 'topic:global:' + loc.topic
			const before = readMuseFile(loc.path)
			const saved = writeMuseFile(loc.path, content)
			if (!saved.ok) {
				if (saved.code === 'secret_refused') recordSecretBlocked(store, target, saved.secret)
				return json({ ok: false, error: saved.message || '保存专题失败', code: saved.code }, 400)
			}
			recordDocWrite(store, {
				actor: 'user',
				kind: 'topic_write',
				target,
				title: (before.exists ? '保存了专题 ' : '新建了专题 ') + loc.topic + '.md',
				subtitle: scope === 'workspace' ? '项目专题' : '全局专题',
				mode: 'text',
				file: 'topics/' + loc.topic + '.md',
				scopeKey: loc.scopeKey ?? scopeKey,
				charCount: charCountOf(saved.content),
				prevCharCount: charCountOf(before.content),
				...buildTextWriteDiff(before.content, saved.content, before.exists),
			})
			syncScopeFactsAndNotify(
				store,
				{
					home: resolvedHome,
					scopeKind: scope === 'workspace' ? SCOPE_PROJECT : SCOPE_PERSON,
					scopeKey: scope === 'workspace' ? (loc.scopeKey ?? scopeKey) : PERSON_SCOPE_KEY,
				},
				'专题 ' + loc.topic + '.md 已更新',
			)
			invalidateHealthCache()
			if (typeof onResumeIndex === 'function') {
				try {
					onResumeIndex()
				} catch {}
			}
			return json({
				ok: true,
				topic: {
					scope,
					scopeKey: loc.scopeKey ?? scopeKey,
					topic: loc.topic,
					path: loc.path,
					content: saved.content,
					updatedAt: saved.updatedAt,
					chars: charCountOf(saved.content),
				},
				muse: readMuseView(home, project, store),
			})
		},
		'topic-delete': ({ body, project, store }) => {
			const resolvedHome = home ?? resolveSoulHome()
			const scope = body.scope === 'workspace' ? 'workspace' : 'global'
			const scopeKey = scope === 'workspace' ? (typeof body.scopeKey === 'string' && body.scopeKey !== '' ? body.scopeKey : (project?.key ?? '')) : ''
			const topic = typeof body.topic === 'string' ? body.topic.trim() : ''
			const result = deleteTopicMemory(
				resolvedHome,
				scope === 'workspace' ? { scopeKey, projectRoot: project?.root ?? '', topic } : { topic },
			)
			if (!result.ok) return json({ ok: false, error: result.message || '删除失败', code: result.code }, 400)
			if (result.deleted) {
				if (typeof store.deleteAuxEmbedding === 'function') {
					const auxRefId = scope === 'workspace' ? 'ws:' + scopeKey + ':' + result.topic : 'global:' + result.topic
					try { store.deleteAuxEmbedding('topic', auxRefId) } catch {}
				}
				syncScopeFactsAndNotify(
					store,
					{
						home: resolvedHome,
						scopeKind: scope === 'workspace' ? SCOPE_PROJECT : SCOPE_PERSON,
						scopeKey: scope === 'workspace' ? scopeKey : PERSON_SCOPE_KEY,
					},
					'专题 ' + result.topic + '.md 已删除',
				)
				recordPanelActivity(store, {
					actor: 'user',
					kind: 'doc_delete',
					title: '删除了专题 ' + result.topic + '.md',
					subtitle: scope === 'workspace' ? scopeKey : '全局专题',
					target: scope === 'workspace' ? 'topic:ws:' + scopeKey + ':' + result.topic : 'topic:global:' + result.topic,
					detail: { scope, scopeKey, topic: result.topic },
				})
			}
			return json({ ok: true, deleted: result.deleted, muse: readMuseView(home, project, store) })
		},
		'set-enabled': boolSettingOp('enabled', (s) => ({ enabled: s.enabled })),
		'set-auto-record': boolSettingOp('autoRecord', (s) => ({ autoRecord: s.autoRecord })),
		'set-proactive-recall': boolSettingOp('proactiveRecall'),
		'set-proactive-rerank': boolSettingOp('proactiveRerankEnabled'),
		'set-recall-preset': ({ body }) => {
			if (!RECALL_PRESET_VALUES.includes(body.recallPreset)) {
				return json({ ok: false, error: '无效的召回风格' }, 400)
			}
			const settings = writePanelSettings({ recallPreset: body.recallPreset }, home)
			return json({ ok: true, settings })
		},
		'mute-recall-ref': ({ body }) => {
			const ref = typeof body.ref === 'string' ? body.ref.trim() : ''
			if (ref === '') return json({ ok: false, error: '缺少要屏蔽的记忆标识' }, 400)
			const current = readPanelSettings(home)
			const muted = new Set(Array.isArray(current.recallMutedRefs) ? current.recallMutedRefs : [])
			muted.add(ref)
			const settings = writePanelSettings({ recallMutedRefs: [...muted] }, home)
			recordRecallMuteEvent({ action: 'mute', ref, count: settings.recallMutedRefs.length }, { home })
			return json({ ok: true, ref, settings })
		},
		'unmute-recall-ref': ({ body }) => {
			const ref = typeof body.ref === 'string' ? body.ref.trim() : ''
			const current = readPanelSettings(home)
			const next = (Array.isArray(current.recallMutedRefs) ? current.recallMutedRefs : []).filter((x) => x !== ref)
			const settings = writePanelSettings({ recallMutedRefs: next }, home)
			recordRecallMuteEvent({ action: 'unmute', ref, count: settings.recallMutedRefs.length }, { home })
			return json({ ok: true, ref, settings })
		},
		'clear-recall-mutes': () => {
			const settings = writePanelSettings({ recallMutedRefs: [] }, home)
			recordRecallMuteEvent({ action: 'clear', count: 0 }, { home })
			return json({ ok: true, settings })
		},
		'set-auto-consolidate': boolSettingOp('autoConsolidate'),
		'fact-upsert': ({ body, project, store }) => {
			const subject = typeof body.subject === 'string' ? body.subject.trim() : ''
			const predicate = typeof body.predicate === 'string' ? body.predicate.trim() : ''
			const object = typeof body.object === 'string' ? body.object.trim() : ''
			if (!subject || !predicate || !object) {
				return json({ ok: false, error: '主题、属性与结论均不能为空' }, 400)
			}
			const scopeKind = body.scopeKind === SCOPE_PROJECT ? SCOPE_PROJECT : SCOPE_PERSON
			const scopeKey =
				scopeKind === SCOPE_PROJECT
					? (typeof body.scopeKey === 'string' && body.scopeKey !== '' ? body.scopeKey : (project?.key ?? ''))
					: PERSON_SCOPE_KEY
			if (scopeKind === SCOPE_PROJECT && scopeKey === '') {
				return json({ ok: false, error: '当前不在项目工作区，无法写入项目事实' }, 400)
			}
			try {
				const result = store.upsertFact({
					scopeKind,
					scopeKey,
					subject,
					predicate,
					object,
					origin: 'manual',
					pinned: body.pinned === true,
				})
				if (result.supersededId) {
					notifyRetired({
						factIds: [result.supersededId],
						labels: [subject + ' · ' + predicate],
						items: [{ ref: 'fact:' + result.supersededId, id: result.supersededId, summary: subject + ' · ' + predicate, reason: '已被新结论「' + object + '」取代' }],
					})
				}
				recordPanelActivity(store, {
					actor: 'user',
					kind: 'fact_write',
					title: (result.supersededId ? '修订了事实：' : '记录了事实：') + subject + ' · ' + predicate,
					subtitle: object.slice(0, 48),
					target: scopeKind === SCOPE_PROJECT ? 'ws:' + scopeKey : 'global-memory',
					detail: { id: result.id, supersededId: result.supersededId, subject, predicate, object },
				})
				const history = store.getFactHistory({
					subject,
					predicate,
					scope: { kind: scopeKind, key: scopeKey },
				})
				let docWrite = null
				if (body.writeDoc === true) {
					const resolvedHome = home ?? resolveSoulHome()
					try {
						const bullet = '- **' + predicate + '**：' + object.replace(/\r?\n/g, ' ')
						const docPath = scopeKind === SCOPE_PROJECT
							? resolveWorkspaceMemoryLocation(resolvedHome, { scopeKey, projectRoot: project?.root ?? '' })?.path
							: resolveMusePaths(resolvedHome).globalMemory
						let replaced = false
						if (typeof docPath === 'string' && docPath !== '') {
							const current = readMuseFile(docPath)
							if (current.exists && current.content !== '') {
								const next = upsertFactBlockInMarkdown(current.content, { predicate, object, subject })
								if (next !== null) {
									const saved = writeMuseFile(docPath, next)
									if (saved.ok) {
										replaced = true
										docWrite = { ok: true, updated: true, file: docPath }
									} else {
										docWrite = { ok: false, error: saved.message || '写入记忆文档失败' }
									}
								}
							}
						}
						if (!replaced && docWrite === null) {
							const sectionArg = typeof body.section === 'string' && body.section.trim() !== '' ? body.section.trim() : (body.document === true ? '' : subject)
							const toolArgs = { append: bullet }
							if (sectionArg !== '' && sectionArg !== '会话摘录' && sectionArg !== '项目结论') toolArgs.section = sectionArg
							const toolResult = scopeKind === SCOPE_PROJECT
								? museWorkspaceMemoryTool(resolvedHome, { projectRoot: project?.root ?? '', scopeKey }, toolArgs, { store, ...budgetOptsFor(SCOPE_PROJECT, scopeKey) })
								: museGlobalMemoryTool(resolvedHome, toolArgs, { store, ...budgetOptsFor(SCOPE_PERSON) })
							docWrite = toolResult.ok ? { ok: true, updated: false, file: toolResult.file } : { ok: false, error: toolResult.message || '写入记忆文档失败' }
						}
					} catch (error) {
						docWrite = { ok: false, error: error?.message || String(error) }
					}
				}
				return json({ ok: true, result, history, docWrite })
			} catch (error) {
				if (error instanceof SecretRefusedError) {
					recordSecretBlocked(store, 'fact:' + subject, error.rule)
					return json({ ok: false, code: 'secret_refused', error: secretRefusal(error.rule) }, 400)
				}
				throw error
			}
		},
		'fact-pin': ({ body, store }) => {
			const id = trimmed(body.id)
			if (!id) return fail('缺少事实 id')
			const fact = store.pinFact(id, Boolean(body.pinned))
			return fact ? json({ ok: true, fact }) : fail('找不到该条事实', 404)
		},
		'fact-retract': ({ body, store }) => {
			const id = typeof body.id === 'string' ? body.id.trim() : ''
			if (!id) return json({ ok: false, error: '缺少事实 id' }, 400)
			const resolvedHome = home ?? resolveSoulHome()
			if (body.dryRun === true) {
				const fact = findActiveFactById(store, id)
				if (!fact) return json({ ok: false, error: '找不到该条活跃事实' }, 404)
				let affected = []
				try { affected = collectFactDocRemovals(resolvedHome, fact) } catch { affected = [] }
				return json({ ok: true, preview: true, fact, affectedDocs: publicDocRemovals(affected) })
			}
			const fact = store.retractFact(id)
			if (!fact) return json({ ok: false, error: '找不到该条活跃事实' }, 404)
			// Keep the source memory document in sync when the matching bullet exists:
			// an obsolete conclusion must not silently reappear from a later doc sync.
			let docSynced = false
			let docRemovals = []
			if (body.syncDocs !== false) {
				try {
					for (const plan of collectFactDocRemovals(resolvedHome, fact)) {
						const saved = writeMuseFile(plan.path, plan.nextContent)
						if (saved.ok) {
							docSynced = true
							docRemovals.push({ path: plan.path, label: plan.label, removedBlocks: plan.removedBlocks, removedWithSections: plan.removedWithSections })
						}
					}
				} catch {}
			}
			recordPanelActivity(store, {
				actor: 'user',
				kind: 'fact_retract',
				title: '撤回了事实：' + fact.subject + ' · ' + fact.predicate,
				subtitle: fact.object.slice(0, 48),
				target: fact.scopeKind === SCOPE_PROJECT ? 'ws:' + fact.scopeKey : 'global-memory',
				detail: { id: fact.id, subject: fact.subject, predicate: fact.predicate, docRemovals },
			})
			notifyRetired({
				factIds: [fact.id],
				labels: [fact.summary],
				items: [{ ref: 'fact:' + fact.id, id: fact.id, summary: fact.summary, reason: '事实已在工作台标为过时' }],
			})
			return json({ ok: true, fact, docSynced, affectedDocs: docRemovals })
		},
		'fact-restore': ({ body, store }) => {
			const id = trimmed(body.id)
			if (!id) return fail('缺少事实 id')
			const fact = store.restoreFact(id)
			if (!fact) return fail('无法恢复该条事实（可能已有同主题活跃结论）', 409)
			let docRestored = false
			const restoredDocs = []
			if (body.restoreDocs !== false && typeof store.listActivity === 'function') {
				try {
					const entries = store.listActivity({ limit: 100000 })
					const latest = entries.find((entry) =>
						entry && entry.kind === 'fact_retract' && entry.detail && entry.detail.id === fact.id && Array.isArray(entry.detail.docRemovals),
					)
					if (latest) {
						const resolvedHome = home ?? resolveSoulHome()
						const root = resolveMusePaths(resolvedHome).root
						for (const doc of latest.detail.docRemovals) {
							if (!doc || typeof doc.path !== 'string') continue
							const rel = relative(root, doc.path)
							if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) continue
							const file = readMuseFile(doc.path)
							if (!file.exists) continue
							let updated = file.content
							const restoredBlocks = []
							const withSections = Array.isArray(doc.removedWithSections) && doc.removedWithSections.length > 0
								? doc.removedWithSections
								: (Array.isArray(doc.removedBlocks) ? doc.removedBlocks : []).map((text) => ({ heading: '', text }))
							for (const item of withSections) {
								const trimmedBlock = typeof item?.text === 'string' ? item.text.trim() : ''
								if (trimmedBlock === '' || updated.includes(trimmedBlock)) continue
								const targetHeading = typeof item?.heading === 'string' ? item.heading.trim() : ''
								let inserted = false
								if (targetHeading !== '') {
									const lines = updated.replace(/\r\n/g, '\n').split('\n')
									const hIdx = lines.findIndex((l) => {
										const t = l.trim()
										return t === targetHeading || (!/^#{1,3}\s+/.test(targetHeading) && t === '## ' + targetHeading)
									})
									if (hIdx >= 0) {
										let endIdx = lines.length
										for (let k = hIdx + 1; k < lines.length; k += 1) {
											if (/^#{1,3}\s+/.test(lines[k].trim())) {
												endIdx = k
												break
											}
										}
										while (endIdx > hIdx + 1 && lines[endIdx - 1].trim() === '') endIdx -= 1
										lines.splice(endIdx, 0, trimmedBlock)
										updated = lines.join('\n')
										if (!updated.endsWith('\n')) updated += '\n'
										inserted = true
									}
								}
								if (!inserted) {
									const separator = updated === '' || updated.endsWith('\n') ? '' : '\n'
									updated = updated + separator + trimmedBlock + '\n'
								}
								restoredBlocks.push(trimmedBlock)
							}
							if (restoredBlocks.length === 0) continue
							const saved = writeMuseFile(doc.path, updated, { checkSecret: false })
							if (!saved.ok) continue
							docRestored = true
							restoredDocs.push({ path: doc.path, label: doc.label || '', restoredBlocks })
						}
					}
				} catch {}
			}
			return json({ ok: true, fact, docRestored, restoredDocs })
		},
		'set-raw-slim': boolSettingOp('rawSlim'),
		'set-raw-keep-days': ({ body, store }) => {
			const days = normalizeRawKeepDays(Number(body.rawKeepDays))
			const settings = writePanelSettings({ rawKeepDays: days }, home)
			const cleaned = cleanExpiredRaws(store, { days: settings.rawKeepDays })
			return json({ ok: true, settings, cleaned })
		},
		'set-trash-days': ({ body, store }) => {
			const n = Number.parseInt(String(body.trashDays), 10)
			if (!Number.isInteger(n) || n < 0) return json({ ok: false, error: '回收站保留天数必须是非负整数' }, 400)
			const settings = writePanelSettings({ trashDays: n }, home)
			let purged = 0
			if (n > 0) purged = store.purgeDeletedRaws({ olderThanMs: n * DAY_MS })
			return json({ ok: true, settings, purged })
		},
		'forget-raw': ({ body, store }) => {
			const id = typeof body.id === 'string' ? body.id : ''
			if (!id) return json({ ok: false, error: '缺少原话 id' }, 400)
			const existing = store.getRaw(id)
			const receipt = store.forgetRaw(id)
			if (!receipt) return json({ ok: false, error: '找不到该条原话或已被删除' }, 404)
			if (existing && existing.role === 'user' && isLearnableNoise(existing.text)) {
				try {
					store.recordNoiseDeletion(existing.text)
				} catch {
					// Best-effort noise learning.
				}
			}
			return json({
				ok: true,
				handle: receipt.handle,
				undo: { handle: receipt.handle },
				raw: rawPageOf(store, new URLSearchParams()),
			})
		},
		'restore-raw': ({ body, store }) => {
			const restoreAll = body?.all === true
			const ids = Array.isArray(body?.ids)
				? body.ids.filter((x) => typeof x === 'string' && x.trim() !== '')
				: []
			if (restoreAll || ids.length > 0) {
				if (typeof store.restoreRawsBatch === 'function') {
					const res = store.restoreRawsBatch({ all: restoreAll, ids: restoreAll ? undefined : ids })
					return json({ ok: true, restored: res.restored, raw: rawPageOf(store, new URLSearchParams()) })
				}
				let restored = 0
				for (const itemId of ids) {
					if (store.restoreRaw(itemId)) restored += 1
				}
				return json({ ok: true, restored, raw: rawPageOf(store, new URLSearchParams()) })
			}
			const id = typeof body.id === 'string' ? body.id : ''
			if (!id) return json({ ok: false, error: '缺少原话 id' }, 400)
			const ok = store.restoreRaw(id)
			if (!ok) return json({ ok: false, error: '无法恢复该条原话' }, 404)
			return json({ ok: true, restored: 1, raw: rawPageOf(store, new URLSearchParams()) })
		},
		'undo-forget': ({ body, store }) => {
			const handle = typeof body.handle === 'string' ? body.handle : ''
			const result = store.undoForget(handle)
			if (!result) return json({ ok: false, error: '撤销凭证无效或已过期' }, 400)
			return json({ ok: true, undo: result })
		},
		'retire-raw': ({ body, store }) => {
			const id = typeof body.id === 'string' ? body.id.trim() : ''
			if (!id) return json({ ok: false, error: '缺少原话 id' }, 400)
			const existing = store.getRaw(id)
			const ok = store.retireRaw(id)
			if (!ok) return json({ ok: false, error: '找不到该条原话或已标为过时' }, 404)
			recordPanelActivity(store, {
				actor: 'user',
				kind: 'raw_retire',
				title: '将原话标为过时',
				subtitle: String(existing?.text ?? id).slice(0, 48),
				target: 'raw:' + id,
				detail: { id },
			})
			notifyRetired({
				rawIds: [id],
				labels: existing?.text ? [existing.text] : [],
				items: [{ ref: 'raw:' + id, id, summary: existing?.text ?? id, reason: '已在工作台标为过时' }],
			})
			return json({ ok: true, id, retired: true, raw: rawPageOf(store, new URLSearchParams()) })
		},
		'unretire-raw': ({ body, store }) => {
			const id = typeof body.id === 'string' ? body.id.trim() : ''
			if (!id) return json({ ok: false, error: '缺少原话 id' }, 400)
			const ok = store.unretireRaw(id)
			if (!ok) return json({ ok: false, error: '无法恢复该条原话' }, 404)
			return json({ ok: true, id, retired: false, raw: rawPageOf(store, new URLSearchParams()) })
		},
		'digest-delete': digestStateOp('deleteToolDigest', '找不到该条工程摘要', { deleted: true }, '工程摘要已删除'),
		'digest-retire': digestStateOp('retireToolDigest', '找不到该条工程摘要或已标为过时', { retired: true }, '工程摘要已标为过时'),
		'digest-unretire': digestStateOp('unretireToolDigest', '无法恢复该条工程摘要', { retired: false }),
		'cleanup-raws': ({ body, store }) => {
			const dryRun = body.dryRun === true
			const learned = store.learnedNoiseTokens()
			const noiseRemoved = store.tidyNoiseRaws({ extraTokens: learned, includeDigests: true, dryRun })
			const rawsCleaned = Number(noiseRemoved.rawsCleaned ?? noiseRemoved.length ?? 0)
			const digestsCleaned = Number(noiseRemoved.digestsCleaned ?? 0)
			const settings = readPanelSettings(home)
			const aiSlimDays = Number.isInteger(settings.aiSlimDays) && settings.aiSlimDays >= 1 ? settings.aiSlimDays : 30
			const slimmer = slimExpiredAiRaws(store, { days: aiSlimDays, dryRun })
			const expiredRemoved = dryRun
				? Number(slimmer?.counts?.expiredAssistantLong ?? 0)
				: Number(slimmer?.counts?.unloaded ?? 0)
			const cleaned = rawsCleaned + digestsCleaned + expiredRemoved
			if (dryRun) {
				const clipSample = (value) => {
					const single = String(value ?? '').replace(/\s+/g, ' ').trim()
					if (!single) return ''
					const chars = Array.from(single)
					return chars.length > 72 ? chars.slice(0, 72).join('') + '…' : single
				}
				const samples = []
				const pushRawSamples = (ids, kind) => {
					if (!Array.isArray(ids) || typeof store.getRaw !== 'function') return
					for (const id of ids) {
						if (samples.length >= 5) break
						const row = store.getRaw(id)
						const text = clipSample(row?.text)
						if (text) samples.push({ kind, role: row?.role ?? null, text })
					}
				}
				pushRawSamples(noiseRemoved.rawIds, 'noise')
				pushRawSamples(slimmer?.candidateIds, 'expired')
				if (samples.length < 5 && Array.isArray(noiseRemoved.digestIds) && typeof store.getToolDigest === 'function') {
					for (const id of noiseRemoved.digestIds) {
						if (samples.length >= 5) break
						const digest = store.getToolDigest(id)
						const text = clipSample(digest?.summary)
						if (text) samples.push({ kind: 'digest', role: null, text })
					}
				}
				return json({
					ok: true,
					dryRun: true,
					days: aiSlimDays,
					rawsCleaned,
					digestsCleaned,
					expiredRemoved,
					total: cleaned,
					samples,
				})
			}
			return json({
				ok: true,
				cleaned,
				rawsCleaned,
				digestsCleaned,
				removed: cleaned,
				noiseRemoved: rawsCleaned,
				expiredRemoved,
				raw: rawPageOf(store, new URLSearchParams()),
			})
		},
		'purge-trash': ({ body, store }) => {
			const dryRun = body?.dryRun === true
			const includeCited = body?.includeCited === true
			const detachDigestRefs = body?.detachDigestRefs !== false
			const rawIds = Array.isArray(body?.ids)
				? body.ids.filter((x) => typeof x === 'string' && x.trim() !== '')
				: null
			const hasIds = Array.isArray(body?.ids) && rawIds.length > 0
			let trashDays = 30
			let settingsBroken = false
			try {
				const s = readPanelSettings(home)
				trashDays = Number.isInteger(s?.trashDays) && s.trashDays >= 0 ? s.trashDays : 30
			} catch {
				trashDays = null
				settingsBroken = true
			}
			const res = store.purgeDeletedRawsDetailed({
				all: !hasIds,
				ids: hasIds ? rawIds : undefined,
				includeCited,
				detachDigestRefs,
				dryRun,
			})
			if (dryRun) {
				const citedCount = Number(res.citedCount ?? res.skippedCited ?? 0)
				let citingFactCount = citedCount
				if (hasIds && rawIds.length === 1 && citedCount > 0 && typeof store.citationsForRawIds === 'function') {
					const info = store.citationsForRawIds(rawIds, { activeOnly: true, factOnly: true }).get(rawIds[0])
					if (info) {
						citingFactCount = Array.isArray(info.citingFacts) && info.citingFacts.length > 0 ? info.citingFacts.length : info.count
					}
				}
				return json({
					ok: true,
					dryRun: true,
					total: Number(res.total ?? 0),
					purgeable: Number(res.purgeable ?? 0),
					citedCount,
					citingFactCount,
					trashDays,
					settingsBroken,
				})
			}
			return json({
				ok: true,
				purged: res.removed,
				skippedCited: res.skippedCited,
				detachedDigests: res.detachedDigests,
				raw: rawPageOf(store, new URLSearchParams()),
			})
		},
		'consolidate': async ({ body, project, store }) => {
			const resolvedHome = home ?? resolveSoulHome()
			const requestedScopeKey = typeof body.scopeKey === 'string' ? body.scopeKey.trim() : ''
			if (requestedScopeKey !== '' && !isValidWorkspaceScopeKey(requestedScopeKey)) {
				return json({ ok: false, code: 'invalid_scope', error: '无效的工作区标识' }, 400)
			}
			const scopeKey = requestedScopeKey !== '' ? requestedScopeKey : (project?.key ?? '')
			const projectRoot = requestedScopeKey !== '' && requestedScopeKey !== project?.key ? undefined : project?.root
			const dryRun = body.dryRun === true
			const selectedIds = Array.isArray(body.selectedIds) ? body.selectedIds.filter((x) => typeof x === 'string') : undefined
			const allWorkspaces = body.allWorkspaces === true
			const embed = typeof embedPassages === 'function' && body.semantic !== false ? embedPassages : undefined
			const report = embed
				? await consolidateMemoryWithSemantic({
						home: resolvedHome,
						store,
						projectRoot,
						scopeKey,
						allWorkspaces,
						dryRun,
						selectedIds,
						embedPassages: embed,
						budgetConfig,
					})
				: consolidateMemory({
						home: resolvedHome,
						store,
						projectRoot,
						scopeKey,
						allWorkspaces,
						dryRun,
						selectedIds,
						budgetConfig,
					})
			const retiredRawRows = readRetiredRawRows(store, { allWorkspaces, scopeKey: allWorkspaces ? '' : scopeKey })
			report.retiredRawCount = retiredRawRows.length
			let trashedRetiredRaws = 0
			if (!dryRun && body.trashRetiredRaws === true && retiredRawRows.length > 0) {
				for (const row of retiredRawRows) {
					try {
						if (typeof store.forgetRaw === 'function' && store.forgetRaw(row.id)) trashedRetiredRaws += 1
					} catch {
						// Best-effort move to the recycle bin.
					}
				}
			}
			report.trashedRetiredRaws = trashedRetiredRaws
			const snapshots = attachSnapshotWorkspaceNames(listConsolidateSnapshots(resolvedHome, { limit: 10 }), resolvedHome, project)
			if (!dryRun) invalidateHealthCache()
			return json({ ok: true, report, snapshots, muse: readMuseView(home, project, store) })
		},
		'consolidate-undo': ({ body, project, store }) => {
			const snapshotId = typeof body.snapshotId === 'string' ? body.snapshotId.trim() : ''
			if (snapshotId === '') return json({ ok: false, error: '缺少要撤回的整理快照' }, 400)
			const resolvedHome = home ?? resolveSoulHome()
			const inspected = inspectConsolidateSnapshot(resolvedHome, snapshotId, { includeDiff: false })
			if (!inspected.ok) {
				return json({ ok: false, code: inspected.code, error: inspected.error || '无法撤回该次整理' }, inspected.code === 'snapshot_not_found' ? 404 : 400)
			}
			if (inspected.kind === 'dream') {
				const undone = undoDreamSnapshotSafe(resolvedHome, store, snapshotId)
				if (!undone.ok) {
					return json({ ok: false, code: undone.code, error: undone.error }, undone.status)
				}
				try {
					store.recordActivity?.({
						actor: 'user',
						kind: 'dream_undo',
						title: '撤回了一次 Deep Dream',
						subtitle: snapshotId,
						target: 'global-memory',
						detail: { snapshotId, restored: undone.result.restored ?? [], removed: undone.result.removed ?? [] },
					})
				} catch {}
				invalidateHealthCache()
				return json({
					ok: true,
					...undone.result,
					snapshots: attachSnapshotWorkspaceNames(listConsolidateSnapshots(resolvedHome, { limit: 20 }), resolvedHome, project),
					dreamSnapshots: listDreamSnapshots(resolvedHome, store, project),
					activity: readRecentActivity(store),
					muse: readMuseView(home, project, store),
				})
			}
			const result = undoConsolidation({ home: resolvedHome, snapshotId, backupCurrent: true })
			if (!result.ok) {
				return json({ ok: false, code: result.code, error: result.error || '无法撤回该次整理' }, result.code === 'snapshot_not_found' ? 404 : 500)
			}
			if (inspected.kind === 'pre-undo' && inspected.meta?.targetKind === 'dream' && typeof inspected.meta?.targetSnapshotId === 'string') {
				unmarkDreamSnapshotUndone(store, inspected.meta.targetSnapshotId)
			}
			try {
				syncDocumentLedger({ home: resolvedHome, store })
			} catch {
				// Best-effort ledger refresh after restoring documents.
			}
			try {
				const restoredPaths = Array.isArray(result.restored) ? result.restored : []
				if (restoredPaths.some((p) => /(^|[\\/])(IDENTITY\.md|SOUL\.md)$/i.test(String(p)))) {
					resetIdentityCache()
					if (typeof onIdentitySaved === 'function') onIdentitySaved()
				}
			} catch {
				// Best-effort persona cache refresh.
			}
			try {
				store.recordActivity({
					actor: 'user',
					kind: 'consolidate_undo',
					title: '撤回了一次整理瘦身',
					subtitle: snapshotId,
					target: 'global-memory',
					detail: { snapshotId, restored: result.restored ?? [], removed: result.removed ?? [] },
				})
			} catch {}
			invalidateHealthCache()
			return json({
				ok: true,
				...result,
				snapshots: attachSnapshotWorkspaceNames(listConsolidateSnapshots(resolvedHome, { limit: 20 }), resolvedHome, project),
				dreamSnapshots: listDreamSnapshots(resolvedHome, store, project),
				muse: readMuseView(home, project, store),
			})
		},
		'consolidate-snapshots': ({ body, project, store }) => {
			const resolvedHome = home ?? resolveSoulHome()
			if (body?.kind === 'dream') {
				return json({ ok: true, snapshots: listDreamSnapshots(resolvedHome, store, project) })
			}
			return json({ ok: true, snapshots: attachSnapshotWorkspaceNames(listConsolidateSnapshots(resolvedHome, { limit: 20 }), resolvedHome, project) })
		},
		'consolidate-snapshot-inspect': ({ body, project, store }) => {
			const snapshotId = typeof body.snapshotId === 'string' ? body.snapshotId.trim() : ''
			if (snapshotId === '') return json({ ok: false, error: '缺少要检查的快照标识' }, 400)
			const resolvedHome = home ?? resolveSoulHome()
			const result = inspectConsolidateSnapshot(resolvedHome, snapshotId)
			if (!result.ok) {
				return json(result, result.code === 'snapshot_not_found' ? 404 : 400)
			}
			const resolveWsName = buildWorkspaceNameResolver(resolvedHome, project)
			const workspaceName =
				result.scopeKind === SCOPE_PROJECT && result.scopeKey
					? (resolveWsName(result.scopeKind, result.scopeKey) || result.scopeKey)
					: null
			const undone = result.kind === 'dream' ? isDreamSnapshotUndone(store, snapshotId) : null
			const risk = computeSnapshotRisk(resolvedHome, result)
			return json({ ...result, workspaceName, undone, risk })
		},
		'maintenance-run': ({ body, project, store }) => {
			const resolvedHome = home ?? resolveSoulHome()
			let settings = null
			try {
				settings = readPanelSettings(resolvedHome)
			} catch {
				// Corrupt or unreadable settings fail safe: keep documents untouched.
				settings = null
			}
			const report = runIdleMaintenance({
				home: resolvedHome,
				store,
				aiSlimDays: settings && Number.isFinite(settings.aiSlimDays) ? settings.aiSlimDays : 30,
				trashDays: settings && Number.isInteger(settings.trashDays) ? settings.trashDays : 30,
				autoConsolidate: settings ? settings.autoConsolidate !== false : false,
				onResumeIndex: typeof onResumeIndex === 'function' ? onResumeIndex : undefined,
				budgetConfig,
			})
			invalidateHealthCache()
			return json({ ok: true, report, ...computeHealthReminders({ home: resolvedHome, store, budgetConfig }), muse: readMuse(home, project, store) })
		},
		'cleanup-legacy-tables': ({ body, store }) => {
			if (typeof store.cleanupLegacyTables !== 'function') return json({ ok: false, error: '当前存储版本不支持清理历史废弃表' }, 400)
			const result = store.cleanupLegacyTables({ dryRun: body.dryRun === true })
			return json({ ok: true, ...result })
		},
		'set-idle-maintenance': ({ body }) => {
			const enabled = typeof body.idleMaintenance === 'boolean' ? body.idleMaintenance : body.autoConsolidate !== false
			const settings = writePanelSettings({ autoConsolidate: enabled }, home)
			return json({ ok: true, settings })
		},
		'set-ai-slim-days': ({ body, store }) => {
			const daysNum = Math.floor(Number(body.aiSlimDays))
			if (!Number.isFinite(daysNum) || daysNum < 1 || daysNum > 3650) return json({ ok: false, error: 'AI 长回复瘦身天数必须是 1~3650 的整数' }, 400)
			const settings = writePanelSettings({ aiSlimDays: daysNum }, home)
			const preview = previewExpiredAiRaws(store, { days: daysNum })
			return json({ ok: true, settings, preview })
		},
		'promote-raw': ({ body, project, store }) => {
			const rawId = typeof body.rawId === 'string' ? body.rawId.trim() : ''
			if (!rawId) return json({ ok: false, error: '缺少原话 id' }, 400)
			const raw = store.getRaw(rawId)
			if (!raw) return json({ ok: false, error: '找不到该条原话或它已被删除' }, 404)
			const text = typeof body.text === 'string' && body.text.trim() !== '' ? body.text.trim() : String(raw.text ?? '').trim()
			if (text === '') return json({ ok: false, error: '这条原话没有可收进记忆的内容' }, 400)
			const target = typeof body.target === 'string' ? body.target : 'global'
			const resolvedHome = home ?? resolveSoulHome()
			const explicitScopeKey = typeof body.scopeKey === 'string' ? body.scopeKey.trim() : ''
			if (explicitScopeKey !== '' && !isValidWorkspaceScopeKey(explicitScopeKey)) {
				return json({ ok: false, code: 'invalid_scope', error: '无效的工作区标识' }, 400)
			}
			if (target === 'timeline' || target === 'fact') {
				const scopeKind = body.scopeKind === SCOPE_PROJECT || raw.scopeKind === SCOPE_PROJECT ? SCOPE_PROJECT : SCOPE_PERSON
				const scopeKey = scopeKind === SCOPE_PROJECT ? (explicitScopeKey !== '' ? explicitScopeKey : (raw.scopeKey || project?.key || '')) : PERSON_SCOPE_KEY
				if (scopeKind === SCOPE_PROJECT && scopeKey === '') return json({ ok: false, error: '当前不在项目工作区，无法写入项目时间线' }, 400)
				const subject = typeof body.subject === 'string' && body.subject.trim() !== '' ? body.subject.trim() : (scopeKind === SCOPE_PROJECT ? (project?.name || '项目结论') : '会话摘录')
				const predicate = normalizeFactPredicate(typeof body.predicate === 'string' && body.predicate.trim() !== '' ? body.predicate.trim() : '长期结论')
				if (!predicate) return json({ ok: false, error: '结论主题不能为空' }, 400)
				const result = store.upsertFact({
					scopeKind,
					scopeKey,
					subject,
					predicate,
					object: text,
					origin: 'manual',
					pinned: body.pinned === true,
					sourceRawIds: [rawId],
					forceVersion: body.forceVersion === true,
				})
				if (result.supersededId) {
					notifyRetired({ factIds: [result.supersededId], labels: [subject + ' · ' + predicate], items: [{ ref: 'fact:' + result.supersededId, id: result.supersededId, summary: subject + ' · ' + predicate, reason: '已被新结论取代' }] })
				}
				recordPanelActivity(store, { actor: 'user', kind: 'fact_write', title: '从原话收进时间线：' + subject + ' · ' + predicate, subtitle: text.slice(0, 48), target: scopeKind === SCOPE_PROJECT ? 'ws:' + scopeKey : 'global-memory', detail: { id: result.id, subject, predicate, object: text, sourceRawIds: [rawId] } })
				return json({ ok: true, target, fact: result, muse: readMuseView(home, project, store) })
			}
			const wantWorkspace = target === 'workspace' || (target === 'topic' && raw.scopeKind === SCOPE_PROJECT && body.scope === 'workspace')
			const topicName = typeof body.topic === 'string' ? topicSlug(body.topic) : ''
			const appendText = /^\s*[-*]\s+/.test(text) ? text : '- ' + text
			const toolArgs = topicName !== '' ? { append: appendText, topic: topicName } : { append: appendText }
			const rawProjectKey = raw.scopeKind === SCOPE_PROJECT && typeof raw.scopeKey === 'string' ? raw.scopeKey : ''
			const docScopeKey = explicitScopeKey !== '' ? explicitScopeKey : (rawProjectKey !== '' ? rawProjectKey : (project?.key ?? ''))
			if (wantWorkspace && docScopeKey === '') {
				return json({ ok: false, error: '当前不在项目工作区，无法写入项目记忆' }, 400)
			}
			const docProjectRoot = docScopeKey !== '' && docScopeKey === project?.key ? (project?.root ?? '') : ''
			const result = wantWorkspace
				? museWorkspaceMemoryTool(resolvedHome, { projectRoot: docProjectRoot, scopeKey: docScopeKey }, toolArgs, { store, ...budgetOptsFor(SCOPE_PROJECT, docScopeKey) })
				: museGlobalMemoryTool(resolvedHome, toolArgs, { store, ...budgetOptsFor(SCOPE_PERSON) })
			if (!result.ok) return json({ ok: false, error: result.message || '收进记忆失败', code: result.code }, 400)
			try { recordDocWrite(store, { actor: 'user', kind: topicName !== '' ? 'topic_write' : 'quick_note', target: topicName !== '' ? (wantWorkspace ? 'topic:ws:' + docScopeKey + ':' + topicName : 'topic:global:' + topicName) : (wantWorkspace ? 'ws:' + docScopeKey : 'global-memory'), title: '从原话收进记忆', subtitle: '原话 ' + rawId, mode: 'append', file: result.file, scopeKey: result.scopeKey ?? '', appendText, charCount: result.charCount, prevCharCount: result.prevCharCount, truncatedInPrompt: result.truncatedInPrompt }) } catch {}
			return json({ ok: true, target: wantWorkspace ? 'workspace' : 'global', topic: topicName || null, file: result.file, muse: readMuse(home, project, store) })
		},
		'set-session-mode': ({ body }) => {
			const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : ''
			const mode =
				body.mode === 'read-only' || body.mode === 'no-recall' || body.mode === 'paused'
					? body.mode
					: 'normal'
			if (sessionId === '') return json({ ok: false, error: '缺少会话标识' }, 400)
			if (typeof setSessionMode !== 'function') return json({ ok: false, error: '当前宿主不支持按会话切换记忆模式' }, 400)
			const saved = setSessionMode(sessionId, mode)
			return json({ ok: true, sessionId, mode: saved || mode })
		},
		'export-markdown': ({ body }) => {
			const markdown = renderReadableBackupMarkdown(home)
			return json({ ok: true, filename: 'dsh-memora-export.md', markdown, content: markdown })
		},
		'export-json': ({ body, store }) => {
			const data = buildJsonExport(home, store)
			return json({
				ok: true,
				filename: 'dsh-memora-export.json',
				export: data,
				data,
				content: JSON.stringify(data, null, 2),
			})
		},
		'import-json': ({ body, project, store }) => {
			const result = handleImportJson({
				data: body.data,
				resolvedHome: home ?? resolveSoulHome(),
				store,
				onIdentitySaved,
				recordPanelActivity: (entry) => recordPanelActivity(store, entry),
			})
			if (result.status !== 200) return json(result.body, result.status)
			return json({ ok: true, imported: result.body.imported, snapshotId: result.body.snapshotId, muse: readMuseView(home, project, store) })
		},
		'quick-note': ({ body, project, store }) => {
			const target = body.target === 'workspace' ? 'workspace' : 'global'
			let rawText = typeof body.text === 'string' ? body.text.trim() : ''
			if (rawText === '') return json({ ok: false, error: '速记内容不能为空' }, 400)
			const requestedScopeKey = typeof body.scopeKey === 'string' ? body.scopeKey.trim() : ''
			let scopeKey = ''
			let projectRoot = ''
			if (target === 'workspace') {
				if (requestedScopeKey !== '' && !isValidWorkspaceScopeKey(requestedScopeKey)) {
					return json({ ok: false, code: 'invalid_scope', error: '无效的工作区标识' }, 400)
				}
				scopeKey = requestedScopeKey !== '' ? requestedScopeKey : (project?.key ?? '')
				if (scopeKey === '') {
					return json({ ok: false, error: '当前不在项目工作区，无法写入本项目记忆' }, 400)
				}
				projectRoot = scopeKey === project?.key ? (project?.root ?? '') : ''
			}
			let topicName = typeof body.topic === 'string' ? topicSlug(body.topic) : ''
			if (topicName === '') {
				const topicMatch = /^#([^\s#]{1,32})\s+([\s\S]+)$/.exec(rawText)
				if (topicMatch !== null) {
					const slug = topicSlug(topicMatch[1])
					if (slug !== '') {
						topicName = slug
						rawText = topicMatch[2].trim()
					}
				}
			}
			if (rawText === '') return json({ ok: false, error: '速记内容不能为空' }, 400)
			const appendText = /^\s*[-*]\s+/.test(rawText) ? rawText : '- ' + rawText
			const resolvedHome = home ?? resolveSoulHome()
			const toolArgs = topicName !== '' ? { append: appendText, topic: topicName } : { append: appendText }
			const beforeFacts = snapshotScopeFacts(
				store,
				target === 'workspace' ? SCOPE_PROJECT : SCOPE_PERSON,
				target === 'workspace' ? scopeKey : PERSON_SCOPE_KEY,
			)
			const result =
				target === 'workspace'
					? museWorkspaceMemoryTool(
							resolvedHome,
							{ projectRoot, scopeKey },
							toolArgs,
							{ store, ...budgetOptsFor(SCOPE_PROJECT, scopeKey) },
						)
					: museGlobalMemoryTool(resolvedHome, toolArgs, { store, ...budgetOptsFor(SCOPE_PERSON) })
			const actTarget =
				topicName !== ''
					? (target === 'workspace' ? 'topic:ws:' + scopeKey + ':' + topicName : 'topic:global:' + topicName)
					: (target === 'workspace' ? 'ws:' + scopeKey : 'global-memory')
			if (!result.ok) {
				if (result.code === 'secret_refused') {
					recordSecretBlocked(store, actTarget, result.secret)
				}
				return json({ ok: false, error: result.message || '速记写入失败', code: result.code }, 400)
			}
			if (beforeFacts.length > 0 && store?.db) {
				try {
					const retiredRows = store.db
						.prepare('SELECT id, summary FROM mem_fact WHERE valid_to IS NOT NULL AND id IN (SELECT value FROM json_each(?))')
						.all(JSON.stringify(beforeFacts.map((f) => f.id)))
					if (retiredRows.length > 0) {
						notifyRetired({
							factIds: retiredRows.map((r) => r.id),
							labels: retiredRows.map((r) => r.summary),
							items: retiredRows.map((r) => ({ ref: 'fact:' + r.id, id: r.id, summary: r.summary, reason: '速记更新后旧事实已替代' })),
						})
					}
				} catch {}
			}
			const activityId = recordDocWrite(store, {
				actor: 'user',
				kind: topicName !== '' ? 'topic_write' : 'quick_note',
				target: actTarget,
				title: (topicName !== '' ? '速记 #' + topicName + '：' : '速记：') + rawText.slice(0, 24),
				subtitle: target === 'workspace' ? '本项目记忆' : '全体记忆',
				mode: 'append',
				file: result.file,
				scopeKey: result.scopeKey ?? '',
				appendText,
				charCount: result.charCount,
				prevCharCount: result.prevCharCount,
				truncatedInPrompt: result.truncatedInPrompt,
			})
			return json({
				ok: true,
				topic: topicName || null,
				target,
				targetKey: actTarget,
				activityId: activityId ?? null,
				muse: readMuseView(home, project, store),
			})
		},
		'revert-activity': ({ body, project, store }) => {
			const id = Number(body.id)
			if (!Number.isInteger(id)) return json({ ok: false, error: '缺少可撤回的动态 id' }, 400)
			const entry = store.getActivity(id)
			if (entry === null) return json({ ok: false, error: '找不到这条动态，可能已被新的记录顶掉' }, 400)
			if (entry.reverted) return json({ ok: false, error: '这条动态已经撤回过了' }, 400)
			const detail = entry.detail ?? {}
			if (entry.kind === 'dream' && typeof detail.snapshotId === 'string' && detail.snapshotId !== '') {
				const resolvedHome = home ?? resolveSoulHome()
				const undone = undoDreamSnapshotSafe(resolvedHome, store, detail.snapshotId)
				if (!undone.ok) {
					return json({ ok: false, code: undone.code, error: undone.error }, undone.status)
				}
				store.markActivityReverted(id)
				invalidateHealthCache()
				return json({
					ok: true,
					restored: undone.result.restored ?? [],
					removed: undone.result.removed ?? [],
					dreamSnapshots: listDreamSnapshots(resolvedHome, store),
					activity: readRecentActivity(store),
					muse: readMuseView(home, project, store),
				})
			}
			const mode = entry.kind === 'quick_note' ? 'append' : detail.mode
			const canRevertText =
				mode === 'text' &&
				typeof detail.prevText === 'string' &&
				detail.prevText.trim() !== '' &&
				typeof detail.postHash === 'string' &&
				detail.postHash !== ''
			if (mode !== 'replace' && mode !== 'append' && mode !== 'upsert' && !canRevertText) {
				return json({ ok: false, error: '这条动态不支持撤回' }, 400)
			}
			const resolvedHome = home ?? resolveSoulHome()
			const targetPath = pathForTarget(resolvedHome, entry.target)
			if (targetPath === '') return json({ ok: false, error: '这条动态没有可还原的目标文档' }, 400)
			const current = readMuseFile(targetPath)
			if (!current.exists) return json({ ok: false, error: '目标文档已不存在，没有撤回' }, 400)

			let next = ''
			if (canRevertText) {
				if (hashDocumentText(current.content) !== detail.postHash) {
					return json({ ok: false, code: 'conflict', error: '文档之后被改过，内容已变化，无法安全撤回' }, 409)
				}
				next = detail.prevText
			} else {
				const isReplace = mode === 'replace' || (mode === 'upsert' && typeof detail.oldText === 'string' && detail.oldText !== '')
				const needle = isReplace ? detail.newText : detail.appendText
				if (typeof needle !== 'string' || (isReplace ? needle === '' || typeof detail.oldText !== 'string' : needle.trim() === '')) {
					return fail(isReplace ? '这条动态缺少可定位的改动内容，无法安全撤回' : '这条动态缺少可定位的追加内容，无法安全撤回')
				}
				const first = current.content.indexOf(needle)
				if (first < 0) return fail(isReplace ? '文档之后被改过，找不到当时写入的内容，没有撤回' : '文档之后被改过，找不到当时追加的内容，没有撤回')
				if (current.content.indexOf(needle, first + needle.length) >= 0) {
					return fail('同样的内容在文档里出现了多处，无法确定撤回哪一处')
				}
				next = isReplace
					? current.content.slice(0, first) + detail.oldText + current.content.slice(first + needle.length)
					: (current.content.slice(0, first) + current.content.slice(first + needle.length)).replace(/\n{3,}/g, '\n\n').replace(/\s+$/, '') + '\n'
			}
			if (next.trim() === '') return json({ ok: false, error: '撤回后整篇文档会变成空的，已拒绝' }, 400)

			const saved = writeMuseFile(targetPath, next)
			if (!saved.ok) return json({ ok: false, error: saved.message || '撤回失败', code: saved.code }, 400)
			store.markActivityReverted(id)
			if (entry.target === 'identity' || entry.target === 'soul') {
				resetIdentityCache()
				if (typeof onIdentitySaved === 'function') onIdentitySaved()
			} else if (entry.target === 'global-memory' || entry.target.startsWith('topic:global:')) {
				syncScopeFactsAndNotify(
					store,
					{ home: resolvedHome, scopeKind: SCOPE_PERSON, scopeKey: PERSON_SCOPE_KEY },
					'已撤回全体记忆修改',
				)
			} else if (entry.target.startsWith('ws:') || entry.target.startsWith('topic:ws:')) {
				const wsKey = entry.target.startsWith('ws:')
					? entry.target.slice(3)
					: entry.target.slice(9).split(':')[0]
				if (wsKey) {
					syncScopeFactsAndNotify(
						store,
						{ home: resolvedHome, scopeKind: SCOPE_PROJECT, scopeKey: wsKey },
						'已撤回项目记忆修改',
					)
				}
			}
			invalidateHealthCache()
			if (typeof onResumeIndex === 'function') {
				try { onResumeIndex() } catch {}
			}
			return json({ ok: true, muse: readMuseView(home, project, store) })
		},
		'open-data-dir': async ({ body }) => {
			try {
				const dir = resolveMusePaths(home ?? resolveSoulHome()).root
				mkdirSync(dir, { recursive: true })
				const opener = typeof openExternalDir === 'function' ? openExternalDir : openDirectoryDefault
				await opener(dir)
				return json({ ok: true, path: dir })
			} catch (error) {
				return json({ ok: false, error: error?.message || String(error) }, 500)
			}
		},
		'dream-models': async ({ body }) => {
			const res = await modelCache.list({ forceRefresh: body?.forceRefresh === true })
			return json({ ok: true, ...res })
		},
		'dream-model-efforts': async ({ body }) => {
			const model = trimmed(body?.model)
			const llm = typeof getLlm === 'function' ? getLlm() : null
			const info = await resolveDreamModelEfforts(llm, model, { timeoutMs: 3_000 })
			return json({ ok: true, model, ...info })
		},
		'set-dream-settings': ({ body }) => {
			const patch = {}
			if (body?.dreamModel !== undefined) {
				if (body.dreamModel === null || body.dreamModel === '') {
					patch.dreamModel = null
				} else if (typeof body.dreamModel === 'string') {
					const trimmedModel = body.dreamModel.trim()
					const slash = trimmedModel.indexOf('/')
					if (trimmedModel.length > 200 || slash <= 0 || slash === trimmedModel.length - 1) {
						return json({ ok: false, code: 'invalid_model', error: '模型标识必须为 provider/model 格式' }, 400)
					}
					patch.dreamModel = trimmedModel
				} else {
					return json({ ok: false, code: 'invalid_model', error: '模型标识必须为 provider/model 格式' }, 400)
				}
			}
			if (body?.dreamEffort !== undefined) {
				patch.dreamEffort = typeof body.dreamEffort === 'string' ? body.dreamEffort.trim() : ''
			}
			if (typeof body?.autoDream === 'boolean') {
				patch.autoDream = body.autoDream
			}
			const settings = writePanelSettings(patch, home)
			return json({ ok: true, settings })
		},
		'dream-selftest': async ({ body, request }) => {
			if (dreamSelftestRunning) {
				return json({ ok: false, code: 'selftest_busy', error: '正在进行模型体检，请稍候' }, 409)
			}
			const llm = typeof getLlm === 'function' ? getLlm() : null
			const settings = readPanelSettings(home)
			const modelValue = trimmed(body?.model) || settings.dreamModel || ''
			const effort = body?.effort !== undefined ? trimmed(body.effort) : settings.dreamEffort
			dreamSelftestRunning = true
			try {
				const result = await runDreamSelftest({
					llm,
					modelValue,
					effort,
					signal: request?.signal,
				})
				if (!result.ok) {
					return json(result, result.code === 'invalid_model' ? 400 : (result.code === 'dream_aborted' ? 499 : 503))
				}
				return json(result)
			} finally {
				dreamSelftestRunning = false
			}
		},
		'dream-run': async ({ body, project, store, request }) => {
			const resolvedHome = home ?? resolveSoulHome()
			const settings = readPanelSettings(resolvedHome)
			const modelValue = trimmed(body?.model) || settings.dreamModel || ''
			if (!modelValue || !modelValue.includes('/')) {
				return json({ ok: false, code: 'invalid_model', error: '请先选择 Deep Dream 模型' }, 400)
			}
			const effort = body?.effort !== undefined ? trimmed(body.effort) : settings.dreamEffort
			const reqScope = trimmed(body?.scope)
			const reqScopeKey = trimmed(body?.scopeKey)
			let scopeKind = SCOPE_PERSON
			let scopeKey = PERSON_SCOPE_KEY
			if (reqScope === 'workspace' || reqScope === 'project' || (reqScopeKey !== '' && reqScope !== 'global' && reqScope !== 'person')) {
				const targetKey = reqScopeKey || project?.key || ''
				if (!targetKey || !isValidWorkspaceScopeKey(targetKey)) {
					return json({ ok: false, code: 'invalid_scope', error: '无效的工作区标识' }, 400)
				}
				scopeKind = SCOPE_PROJECT
				scopeKey = targetKey
			}
			const lockKey = scopeKind + ':' + scopeKey
			if (dreamLocks.has(lockKey)) {
				return json({ ok: false, code: 'dream_busy', error: '该范围正在执行 Deep Dream，请稍候' }, 409)
			}
			const llm = typeof getLlm === 'function' ? getLlm() : null
			const controller = new AbortController()
			const onAbort = () => { if (!controller.signal.aborted) controller.abort('request_aborted') }
			if (request?.signal) {
				try { request.signal.addEventListener('abort', onAbort, { once: true }) } catch {}
			}
			dreamLocks.set(lockKey, controller)
			try {
				const result = await runDeepDream({
					home: resolvedHome,
					store,
					llm,
					modelValue,
					effort,
					scopeKind,
					scopeKey,
					signal: controller.signal,
				})
				invalidateHealthCache()
				return json({
					...result,
					muse: readMuseView(home, project, store),
					snapshots: attachSnapshotWorkspaceNames(listConsolidateSnapshots(resolvedHome, { limit: 10 }), resolvedHome, project),
					dreamSnapshots: listDreamSnapshots(resolvedHome, store, project),
					activity: readRecentActivity(store),
				}, result.ok ? 200 : (result.code === 'conflict' ? 409 : 400))
			} finally {
				if (request?.signal) {
					try { request.signal.removeEventListener('abort', onAbort) } catch {}
				}
				if (dreamLocks.get(lockKey) === controller) dreamLocks.delete(lockKey)
			}
		},
		'dream-undo': ({ body, project, store }) => {
			const snapshotId = trimmed(body?.snapshotId)
			if (!snapshotId) return json({ ok: false, error: '缺少要撤回的 Deep Dream 快照' }, 400)
			const resolvedHome = home ?? resolveSoulHome()
			const undone = undoDreamSnapshotSafe(resolvedHome, store, snapshotId)
			if (!undone.ok) {
				return json({ ok: false, code: undone.code, error: undone.error }, undone.status)
			}
			try {
				store.recordActivity?.({
					actor: 'user',
					kind: 'dream_undo',
					title: '撤回了一次 Deep Dream',
					subtitle: snapshotId,
					target: 'global-memory',
					detail: { snapshotId, restored: undone.result.restored ?? [], removed: undone.result.removed ?? [] },
				})
			} catch {}
			invalidateHealthCache()
			return json({
				ok: true,
				...undone.result,
				snapshots: attachSnapshotWorkspaceNames(listConsolidateSnapshots(resolvedHome, { limit: 10 }), resolvedHome, project),
				dreamSnapshots: listDreamSnapshots(resolvedHome, store, project),
				activity: readRecentActivity(store),
				muse: readMuseView(home, project, store),
			})
		},
		'export-backup': ({ body, store }) => {
			const filename = backupFileName()
			const bytes = backupDatabase(store)
			return new Response(bytes, {
				status: 200,
				headers: {
					'content-type': 'application/octet-stream',
					'content-disposition': 'attachment; filename="' + filename + '"',
					'x-dsh-mind-filename': filename,
				},
			})
		},
		'export-archive': ({ store }) => {
			let bytes
			try {
				bytes = buildFullArchiveBuffer(home, store)
			} catch (error) {
				if (error?.code === 'archive_too_large') {
					return json({ ok: false, error: error.message, code: 'archive_too_large' }, 413)
				}
				throw error
			}
			const filename = 'dsh-memora-' + new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19) + '.memora.gz'
			return new Response(bytes, {
				status: 200,
				headers: {
					'content-type': 'application/gzip',
					'content-disposition': 'attachment; filename="' + filename + '"',
					'x-dsh-memora-filename': filename,
				},
			})
		},
		'import-archive': ({ body, project, store }) => {
			if (dreamLocks.size > 0) {
				for (const controller of dreamLocks.values()) {
					try { controller.abort('import_archive') } catch {}
				}
				return json({ ok: false, code: 'dream_busy', error: '正在执行 Deep Dream，已发送中止请求，请稍后重试导入归档' }, 409)
			}
			const raw = typeof body?.archiveBase64 === 'string' ? body.archiveBase64.trim() : ''
			if (raw === '') return json({ ok: false, error: '缺少归档内容', code: 'missing_archive' }, 400)
			const compact = raw.replace(/\s+/g, '')
			if (compact === '' || compact.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) {
				return json({ ok: false, error: '归档内容不是有效的 Base64', code: 'invalid_archive' }, 400)
			}
			const bytes = Buffer.from(compact, 'base64')
			if (bytes.length > MAX_ARCHIVE_COMPRESSED_BYTES) {
				return json({ ok: false, error: '归档超过 64 MB 上限', code: 'archive_too_large' }, 413)
			}
			const resolvedHome = home ?? resolveSoulHome()
			const result = restoreFullArchiveBuffer(resolvedHome, bytes, {
				closeStore,
				reopenStore,
				now: Date.now(),
			})
			if (!result.ok) {
				return json({ ok: false, error: result.error, code: result.code }, result.code === 'archive_too_large' ? 413 : 400)
			}
			if (typeof onIdentitySaved === 'function') {
				try {
					onIdentitySaved()
				} catch {
					// Best-effort identity refresh.
				}
			}
			let currentStore = store
			if (typeof getStore === 'function') {
				try {
					currentStore = getStore()
				} catch {
					currentStore = store
				}
			}
			return json({
				ok: true,
				restoredDocs: result.restoredDocs,
				backupDir: result.backupDir,
				exportedAt: result.exportedAt,
				muse: readMuseView(home, project, currentStore),
			})
		},
	}

	async function handlePost(request) {
		let body
		try {
			body = await request.json()
		} catch {
			return json({ ok: false, error: '请求体不是合法 JSON' }, 400)
		}
		const op = body?.op
		const cwd = resolveCwd(body?.cwd)
		const project = projectFromCwd(cwd)

		try {
			const storeOptional =
				op === 'dream-models' || op === 'dream-model-efforts' || op === 'set-dream-settings' || op === 'dream-selftest'
			if (typeof op !== 'string' || !Object.hasOwn(POST_HANDLERS, op)) {
				return json({ ok: false, error: '不支持的操作：' + String(op) }, 400)
			}
			const store = storeOptional ? null : getStore()
			try {
				return await POST_HANDLERS[op]({ body, cwd, project, store, request })
			} finally {
				if (!storeOptional) invalidateHealthCache()
			}
		} catch (error) {
			if (error instanceof PanelSettingsCorruptError) {
				return json({ ok: false, code: error.code, error: panelFailureMessage(error) }, 500)
			}
			return json({ ok: false, error: panelFailureMessage(error) }, 500)
		}
	}

	return async function fetchPanel(request) {
		if (request.method === 'GET') return handleGet(request)
		if (request.method === 'POST') return handlePost(request)
		return json({ ok: false, error: 'Method not allowed' }, 405)
	}
}

/**
 * Register the panel route on a Connection service scope.
 */
export function registerPanel(scope, options = {}) {
	return scope.connection.fetch.register({
		path: PANEL_ROUTE,
		methods: ['GET', 'POST'],
		requestBody: 'buffered',
		fetch: createPanelHandler(options),
	})
}
