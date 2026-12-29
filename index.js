/** dsh-memora — host entry. */

import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

import { Config, resolveMemoryBudget, validateConfig } from './src/config.js'
import {
	countIncrementalRaws,
	listDreamScopes,
	readDreamMeta,
	runDeepDream,
	shouldRunDreamForScope,
} from './src/deep-dream.js'
import { migrateLegacySoulDir, resolveSoulDbPath, resolveSoulDir } from './src/db.js'
import { resolveDefineTool } from './src/define-tool.js'
import { createDreamModelCache, resolveLlm } from './src/dream-models.js'
import { stripInjectedBlocks } from './src/echo.js'
import { createEmbedder } from './src/embed.js'
import { createReranker } from './src/rerank.js'
import { RERANK_UNAVAILABLE, rerankProfileForPreset } from './src/rerank-protocol.js'
import {
	EMBED_MODEL_ENV,
	EMBED_READY,
	EMBED_TEXT_NORMALIZATION_VERSION,
	buildModelFingerprint,
	normalizeEmbedModelPreset,
	resolveEmbedProfile,
} from './src/embed-protocol.js'
import {
	createModelToolRegistrations,
	createToolStatusTracker,
	mountModelToolsInScope,
} from './src/host-tools.js'
import {
	IDENTITY_SECTION,
	IDENTITY_SECTION_ORDER,
	IDENTITY_TAIL_SECTION,
	IDENTITY_TAIL_SECTION_ORDER,
	MAINTAIN_NOTICE_SECTION,
	MAINTAIN_NOTICE_SECTION_ORDER,
	MUSE_PRECEDENCE_TEXT,
	PRECEDENCE_SECTION,
	PRECEDENCE_SECTION_ORDER,
	findProjectRoot,
	findProjectRootOrNull,
	readMuseIdentitySections,
	resetIdentityCache,
	resolveSoulHome,
} from './src/identity.js'
import { createSessionBuffer, isInheritedForkEvent, isSubagentSession } from './src/ingest.js'
import {
	buildTopicAuxChunks,
	ensureMuseFiles,
	getStandingSourceStamp,
	listTopicEntries,
	listTopicMemories,
	listWorkspaceTopicScopes,
	readMuseFile,
	renderMuseMemoryStanding,
	resolveMusePaths,
	resolveWorkspaceMemoryLocation,
} from './src/muse-files.js'
import { MUSE_MAINTAIN_NOTICE, recordSecretBlocked } from './src/muse-tools.js'
import { isJunkRaw, normalizeAck } from './src/noise.js'
import { readPanelSettings, readPanelSettingsCached, registerPanel } from './src/panel.js'
import {
	RECALL_SECTION,
	RECALL_SECTION_ORDER,
	DEFAULT_RECALL_BUDGET_MS,
	adjudicateProactiveWithRerank,
	buildProactiveRecall,
	buildRecallQueryWindows,
	buildStandingFactKeys,
	cleanPromptText,
	collectWideRerankCandidates,
	deduplicateSemanticItems,
	embedRecallQueryWindows,
	extractRecallQuery,
	formatCandidateForRerank,
	formatObsoleteNotice,
	formatRecallInjection,
	shouldProactiveRecall,
} from './src/proactive.js'
import { recallProfile } from './src/recall-presets.js'
import { recordProactiveDelivery } from './src/recall-observability.js'
import { normalizeRawKeepDays } from './src/raw-keep.js'
import { DEFAULT_IDLE_MINUTES, runIdleMaintenance, shouldRunIdleMaintenance } from './src/maintenance.js'
import { slimExpiredAiRaws } from './src/skeleton-slim.js'
import { PERSON_SCOPE_KEY, SCOPE_PERSON, SCOPE_PROJECT, scopeForRoot } from './src/scope.js'
import { MIN_REDACTED_KEEP_CHARS, redactSecrets } from './src/secrets.js'
import {
	MEMORY_DELTA_SECTION,
	MEMORY_DELTA_SECTION_ORDER,
	createStandingSnapshotCache,
} from './src/session-cache.js'
import { SecretRefusedError, openStore } from './src/store.js'
import { buildCompactionBridge, captureGitFileBlobs, createToolDigestBuffer } from './src/tool-digest.js'
import { determineEpisodeAssignment, CHUNK_READ_TEXT_SQL } from './src/store-raw.js'

const defineTool = await resolveDefineTool()

/** Plugin name, matching the package name. */
export const name = 'dsh-memora'

/** Services this plugin reads. */
export const inject = ['systemPrompt', 'workingDirectory', 'tools']

/** Prompt section carrying standing MEMORY.md content (after host tools 1000~9000, before dynamic tail 10000+). */
export const STANDING_SECTION = 'soul:standing'
export const STANDING_SECTION_ORDER = 9600

/** DSH compaction lifecycle events that invalidate frozen standing snapshots. */
export const COMPACTION_EVENT_TYPES = new Set([
	'compaction/start',
	'compaction/end',
	'compaction/summary',
	'session/compacted',
	'compact/done',
	'context/compacted',
])

/** Max unembedded raw fragments backfilled per pass. */
export const EMBED_BACKFILL_LIMIT = 200
export const EMBED_BACKFILL_SLICE = 32

/** Backfill `aux_vec` embeddings for all `mem_fact` rows (active and historical). */
export async function backfillFactAuxEmbeddings({
	db,
	store,
	embedPassage,
	pageSize = 200,
	sliceSize = EMBED_BACKFILL_SLICE,
	shouldContinue = null,
} = {}) {
	if (!db || !store || typeof embedPassage !== 'function' || typeof store.upsertAuxEmbedding !== 'function') {
		return 0
	}
	const hashText = (text) => createHash('sha1').update(String(text ?? '')).digest('hex').slice(0, 16)
	const limit = Math.max(1, Number.isInteger(pageSize) ? pageSize : 200)
	const batch = Math.max(1, Number.isInteger(sliceSize) ? sliceSize : EMBED_BACKFILL_SLICE)
	let indexed = 0
	let cursor = 0
	for (;;) {
		if (typeof shouldContinue === 'function' && !shouldContinue()) break
		let rows = []
		try {
			rows = db
				.prepare(
					`SELECT f.rowid AS _rowid, f.id, f.scope_kind AS scopeKind, f.scope_key AS scopeKey, f.summary, f.event_ts AS ts
					FROM mem_fact f
					WHERE f.rowid > ?
					ORDER BY f.rowid ASC LIMIT ?`,
				)
				.all(cursor, limit)
		} catch {
			break
		}
		if (rows.length === 0) break
		cursor = Number(rows[rows.length - 1]._rowid)
		const pending = []
		for (const f of rows) {
			if (!f?.id || !f?.summary) continue
			const textHash = hashText(f.summary)
			const meta = typeof store.getAuxEmbeddingMeta === 'function' ? store.getAuxEmbeddingMeta('fact', f.id) : null
			if (meta && meta.textHash === textHash) continue
			pending.push({
				refId: f.id,
				scopeKind: f.scopeKind ?? SCOPE_PERSON,
				scopeKey: f.scopeKey ?? PERSON_SCOPE_KEY,
				text: f.summary,
				textHash,
				ts: f.ts,
			})
		}
		for (let i = 0; i < pending.length; i += batch) {
			if (typeof shouldContinue === 'function' && !shouldContinue()) break
			const slice = pending.slice(i, i + batch)
			const vectors = await embedPassage(slice.map((item) => item.text)).catch(() => null)
			if (!Array.isArray(vectors)) break
			for (let j = 0; j < slice.length; j += 1) {
				if (!vectors[j]) continue
				try {
					store.upsertAuxEmbedding({
						refType: 'fact',
						refId: slice[j].refId,
						scopeKind: slice[j].scopeKind,
						scopeKey: slice[j].scopeKey,
						textHash: slice[j].textHash,
						embedding: vectors[j],
						ts: slice[j].ts,
					})
					indexed += 1
				} catch {
					// Ignore individual aux upsert failure.
				}
			}
		}
		if (rows.length < limit) break
	}
	return indexed
}

export { Config }

const DAY_MS = 86_400_000

function logSafely(logger, level, message) {
	const fn = logger?.[level]
	if (typeof fn !== 'function') return
	try {
		fn.call(logger, message)
	} catch {
		// Best-effort logging.
	}
}

function errorForWarning(error) {
	if (error === undefined || error === null) return 'unknown error'
	if (error instanceof Error) {
		const code = typeof error.code === 'string' && error.code !== '' ? '[' + error.code + ']' : ''
		const msg = typeof error.message === 'string' ? error.message : ''
		return error.name + code + ': （内容已省略 ' + msg.length + ' 字）'
	}
	const text = String(error)
	return '（内容已省略 ' + text.length + ' 字）'
}

/**
 * Mount the `dsh-memora` plugin onto a DeepSeek Harness context.
 */
export function apply(ctx, config = {}) {
	const validatedConfig = validateConfig(config)
	const budgetConfig = validatedConfig.value ?? {}
	try {
		migrateLegacySoulDir()
	} catch (error) {
		logSafely(ctx.logger, 'warn', 'dsh-memora: legacy ~/.dsh/soul migration failed: ' + errorForWarning(error))
	}

	let accepting = true
	let store = null
	let museInitialized = false
	let embedBackfillRunning = false
	let embedBackfillPending = false
	let modelFingerprintChecked = false
	let stagingFailureCount = 0
	const STAGING_MAX_FAILURES = 5
	const rebuildState = {
		rebuilding: false,
		targetModel: null,
		targetProfileKey: null,
		targetFp: null,
		doneCount: 0,
		totalCount: 0,
	}
	const dreamModelCache = createDreamModelCache(() => resolveLlm(ctx), { ttlMs: 60_000, timeoutMs: 3_000 })
	const dreamInFlightByScope = new Map()

	const sha1Hash = (text) => createHash('sha1').update(String(text ?? '')).digest('hex').slice(0, 16)
	const safePanelSettings = () => {
		try {
			return readPanelSettingsCached()
		} catch {
			return null
		}
	}
	const initialEmbedSelector = () => {
		if (process.env[EMBED_MODEL_ENV]) return process.env[EMBED_MODEL_ENV]
		return normalizeEmbedModelPreset(safePanelSettings()?.embedModelPreset)
	}
	const currentEmbedModelId = () => embedder.profile().modelId
	const currentMinSimilarity = () => embedder.profile().minSimilarity

	const memoryEnabled = () => {
		try {
			return readPanelSettingsCached().enabled !== false
		} catch {
			return false
		}
	}

	const panelFlag = (key) => {
		const panel = safePanelSettings()
		return panel ? panel[key] !== false : true
	}
	const autoRecordEnabled = () => memoryEnabled() && panelFlag('autoRecord')
	const memoryWriteEnabled = () => autoRecordEnabled()
	const panelInt = (key, min, fallback) => {
		const v = safePanelSettings()?.[key]
		return Number.isInteger(v) && v >= min ? v : fallback
	}
	const rawSlimEnabled = () => panelFlag('rawSlim')
	const proactiveRecallEnabled = () => panelFlag('proactiveRecall')
	const proactiveRerankEnabled = () => panelFlag('proactiveRerankEnabled')
	const autoMaintenanceEnabled = () => panelFlag('autoConsolidate')
	const effectiveRecallPreset = () => {
		const preset = safePanelSettings()?.recallPreset
		return preset === 'restrained' || preset === 'active' ? preset : 'balanced'
	}
	const effectiveRecallMutedRefs = () => {
		const refs = safePanelSettings()?.recallMutedRefs
		return Array.isArray(refs) ? refs.filter((ref) => typeof ref === 'string' && ref.trim() !== '') : []
	}
	const effectiveRawKeepDays = () => normalizeRawKeepDays(safePanelSettings()?.rawKeepDays)
	const effectiveAiSlimDays = () => panelInt('aiSlimDays', 1, 30)
	const effectiveTrashDays = () => panelInt('trashDays', 0, 30)
	const effectiveRecallBudgetMs = () => {
		const raw = process.env.SOUL_RECALL_BUDGET_MS
		if (raw === undefined || raw.trim() === '') return DEFAULT_RECALL_BUDGET_MS
		const value = Number(raw)
		return Number.isFinite(value) && value >= 0 ? Math.floor(value) : DEFAULT_RECALL_BUDGET_MS
	}

	const sessionDirectory = (session) => {
		try {
			const wd = ctx.get?.('workingDirectory')
			const dir = typeof wd?.get === 'function' ? wd.get(session) : undefined
			if (typeof dir === 'string' && dir !== '') return dir
		} catch {
			// Fall back to session header.
		}
		const headerCwd = session?.header?.cwd
		if (typeof headerCwd === 'string' && headerCwd !== '') return headerCwd
		try {
			const sid = typeof session?.id === 'string' ? session.id : ''
			if (sid !== '') {
				const reg = ctx.get?.('workspaceRegistry')
				const ws = typeof reg?.resolveBySession === 'function' ? reg.resolveBySession(sid) : null
				const envId = ws?.defaultEnvironmentId
				if (typeof envId === 'string' && envId !== '') {
					const mainDir =
						typeof reg?.environments?.mainDirectory === 'function'
							? reg.environments.mainDirectory(envId)
							: undefined
					if (typeof mainDir === 'string' && mainDir !== '') return mainDir
				}
			}
		} catch {
			// Unavailable or unsupported host workspaceRegistry.
		}
		return undefined
	}

	const resolveSessionCwd = (session) => sessionDirectory(session) ?? ''

	const projectRootForSession = (session) => {
		const cwd = sessionDirectory(session)
		if (cwd === undefined) return undefined
		try {
			return findProjectRootOrNull(cwd) ?? undefined
		} catch {
			return undefined
		}
	}

	const embedder = createEmbedder({
		workerPath: process.env.SOUL_EMBED_WORKER || undefined,
		modelId: process.env[EMBED_MODEL_ENV] || undefined,
		profileKey: process.env[EMBED_MODEL_ENV] ? undefined : initialEmbedSelector(),
		onReady: () => {
			if (!accepting) return
			if (!memoryEnabled()) {
				if (rebuildState.rebuilding) resetRebuildState()
				return
			}
			if (!existsSync(resolveSoulDbPath())) return
			try {
				getStore()
				scheduleEmbedBackfill()
			} catch {
				// Best-effort startup backfill resume.
			}
		},
		onUnavailable: (message) => {
			if (rebuildState.rebuilding) resetRebuildState()
			logSafely(ctx.logger, 'warn', 'dsh-memora: 向量路未启用：' + message)
		},
	})

	const reranker = createReranker({
		workerPath: process.env.SOUL_RERANK_WORKER || undefined,
		logger: ctx.logger,
	})

	// One timeout-guarded query embedder for both the model tools and the
	// proactive recall path. Returns null while `vec_staging` is rebuilding
	// so search smoothly degrades to pure FTS5.
	const embedQuery = async (text, opts = {}) => {
		if (rebuildState.rebuilding || opts?.signal?.aborted) return null
		try {
			const vectors = await embedder.embed([text], {
				waitMs: 500,
				mode: 'query',
				...(opts?.signal ? { signal: opts.signal } : {}),
			})
			return vectors?.[0] ?? null
		} catch {
			return null
		}
	}

	// Passage embeddings for the slimming radar (semantic duplicate/conflict detection).
	// Returns [] while `vec_staging` is rebuilding so same-dimension model upgrades
	// never mix vectors from two different embedding spaces; never throws.
	const embedPassages = async (texts) => {
		if (rebuildState.rebuilding) return []
		if (!Array.isArray(texts) || texts.length === 0) return []
		try {
			const vectors = await embedder.embed(texts, { waitMs: 1500, mode: 'passage' })
			return Array.isArray(vectors) ? vectors : []
		} catch {
			return []
		}
	}

	// Pre-warm the local embedding worker in the background on startup so the
	// model is already ready before the user opens the workbench or searches.
	if (!process.env.SOUL_EMBED_WORKER && memoryEnabled()) {
		try {
			embedder.warm()
		} catch {
			// Best-effort pre-warm.
		}
	}

	ctx.effect(() => {
		return () => {
			accepting = false
			for (const controller of dreamInFlightByScope.values()) {
				try { controller.abort('plugin_unloaded') } catch {}
			}
			dreamInFlightByScope.clear()
			embedder.close()
			reranker.close()
			if (store !== null) {
				try {
					store.close()
				} catch {
					// Ignore close error on teardown.
				}
				store = null
			}
		}
	}, 'dsh-memora: lifecycle')

	const ensureMuseReady = () => {
		if (museInitialized) return
		try {
			ensureMuseFiles({
				home: resolveSoulHome(),
				store: existsSync(resolveSoulDbPath()) ? getStore() : null,
				seedTemplates: process.env.SOUL_NO_SEED_TEMPLATES !== '1',
			})
			museInitialized = true
		} catch (error) {
			logSafely(ctx.logger, 'warn', 'dsh-memora: init markdown files failed: ' + errorForWarning(error))
		}
	}

	const runStoreHousekeeping = (opened) => {
		try {
			opened.stripEchoRaws()
		} catch (error) {
			logSafely(ctx.logger, 'warn', 'dsh-memora: strip echo raws failed: ' + errorForWarning(error))
		}
		const nowMs = Date.now()
		try {
			// 30-day skeleton slimming: only long unreferenced AI replies are unloaded;
			// the user's own words, digests and cited quotes are never touched.
			const aiSlimDays = effectiveAiSlimDays()
			const slimRes = slimExpiredAiRaws(opened, { days: aiSlimDays, now: nowMs })
			const unloadedCount = Array.isArray(slimRes?.unloadedIds) ? slimRes.unloadedIds.length : 0
			if (unloadedCount > 0 && typeof opened.recordActivity === 'function') {
				try {
					opened.recordActivity({
						actor: 'system',
						kind: 'cleanup',
						title: '自动卸载过期 AI 长回复',
						subtitle: `已将 ${unloadedCount} 条超过 ${aiSlimDays} 天未引用的 AI 长回复移入回收站`,
						target: 'trash',
						detail: { kind: 'ai_slim', days: aiSlimDays, unloaded: unloadedCount },
					})
				} catch {}
			}
		} catch (error) {
			logSafely(ctx.logger, 'warn', 'dsh-memora: skeleton slim failed: ' + errorForWarning(error))
		}
		try {
			// Legacy chunks that still copied their parent text are rebuilt as offset slices.
			if (typeof opened.rechunkLegacyRawChunks === 'function') opened.rechunkLegacyRawChunks()
		} catch (error) {
			logSafely(ctx.logger, 'warn', 'dsh-memora: rechunk legacy raws failed: ' + errorForWarning(error))
		}
		try {
			const trashDays = effectiveTrashDays()
			if (trashDays > 0) {
				opened.purgeDeletedRaws({ olderThanMs: trashDays * DAY_MS })
			}
		} catch (error) {
			logSafely(ctx.logger, 'warn', 'dsh-memora: purge trash failed: ' + errorForWarning(error))
		}
		try {
			opened.pruneStaleAuxEmbeddings?.()
		} catch (error) {
			logSafely(ctx.logger, 'warn', 'dsh-memora: prune stale aux vectors failed: ' + errorForWarning(error))
		}
		try {
			opened.ensureDigestSearchIndex?.()
		} catch (error) {
			logSafely(ctx.logger, 'warn', 'dsh-memora: rebuild digest search index failed: ' + errorForWarning(error))
		}
	}

	const getStore = () => {
		if (store !== null) return store
		const opened = openStore(resolveSoulDbPath())
		store = opened
		modelFingerprintChecked = false
		ctx.effect(() => {
			return () => {
				if (store === opened) {
					store = null
					modelFingerprintChecked = false
				}
				try {
					opened.close()
				} catch {
					// Best-effort close.
				}
			}
		}, 'dsh-soul: memory store')
		runStoreHousekeeping(opened)
		if (embedder.status().state === EMBED_READY) {
			scheduleEmbedBackfill()
		}
		return opened
	}

	const resetRebuildState = () => {
		rebuildState.rebuilding = false
		rebuildState.targetModel = null
		rebuildState.targetProfileKey = null
		rebuildState.targetFp = null
		rebuildState.doneCount = 0
		rebuildState.totalCount = 0
	}

	const countStagingTotalTargets = (opened) => {
		let total = 0
		try {
			total += Number(opened.db.prepare('SELECT COUNT(*) AS n FROM raw WHERE deleted_at IS NULL AND retired_at IS NULL AND text IS NOT NULL').get()?.n ?? 0)
		} catch {}
		try {
			total += Number(opened.db.prepare('SELECT COUNT(*) AS n FROM raw_chunk rc JOIN raw r ON r.id = rc.raw_id WHERE r.deleted_at IS NULL AND r.retired_at IS NULL AND rc.skip_embed = 0').get()?.n ?? 0)
		} catch {}
		try {
			total += Number(opened.db.prepare('SELECT COUNT(*) AS n FROM mem_fact').get()?.n ?? 0)
		} catch {}
		try {
			total += Number(opened.db.prepare('SELECT COUNT(*) AS n FROM tool_digest WHERE deleted_at IS NULL AND retired_at IS NULL').get()?.n ?? 0)
		} catch {}
		try {
			const home = resolveSoulHome()
			total += listTopicMemories(home).length
			for (const ws of listWorkspaceTopicScopes(home)) {
				total += listTopicMemories(home, { scopeKey: ws.scopeKey }).length
			}
		} catch {}
		return total
	}

	const runStagingMigration = async (opened, targetFp, profile) => {
		if (!accepting || opened === null) return
		const previousTarget = opened.getEmbedTargetFingerprint?.()
		if (previousTarget && previousTarget !== targetFp) {
			try { opened.clearVecStaging?.() } catch {}
		}
		opened.setEmbedTargetFingerprint?.(targetFp)

		const totalCount = countStagingTotalTargets(opened)
		rebuildState.rebuilding = true
		rebuildState.targetModel = profile.modelId
		rebuildState.targetProfileKey = profile.key
		rebuildState.targetFp = targetFp
		rebuildState.totalCount = totalCount
		rebuildState.doneCount = opened.countVecStaging?.() ?? 0

		const stagedRaws = opened.listStagedIds?.('raw') ?? new Set()
		const stagedChunks = opened.listStagedIds?.('chunk') ?? new Set()
		const stagedFacts = opened.listStagedIds?.('fact') ?? new Set()
		const stagedDigests = opened.listStagedIds?.('digest') ?? new Set()
		const stagedTopics = opened.listStagedIds?.('topic') ?? new Set()

		const flushStagingSlice = async (items, kind) => {
			for (let i = 0; i < items.length; i += EMBED_BACKFILL_SLICE) {
				if (!accepting || store !== opened || rebuildState.targetFp !== targetFp) return false
				const slice = items.slice(i, i + EMBED_BACKFILL_SLICE)
				const vectors = await embedder.embed(slice.map((it) => it.text), { mode: 'passage' }).catch(() => null)
				if (!Array.isArray(vectors) || !accepting || store !== opened || rebuildState.targetFp !== targetFp) return false
				const batch = []
				for (let j = 0; j < slice.length; j += 1) {
					const vec = vectors[j]
					if ((!ArrayBuffer.isView(vec) && !Array.isArray(vec)) || vec.length === 0) return false
					batch.push({
						kind,
						refId: slice[j].refId,
						scopeKind: slice[j].scopeKind ?? null,
						scopeKey: slice[j].scopeKey ?? null,
						textHash: slice[j].textHash ?? null,
						vector: vec,
						ts: slice[j].ts ?? null,
					})
				}
				if (batch.length > 0) {
					rebuildState.doneCount += opened.upsertVecStagingBatch(batch)
				}
			}
			return true
		}

		// 1. Live raws
		const rawRows = []
		try {
			for (const r of opened.db.prepare('SELECT id, text, ts, scope_kind AS scopeKind, scope_key AS scopeKey FROM raw WHERE deleted_at IS NULL AND retired_at IS NULL AND text IS NOT NULL ORDER BY rowid ASC').all()) {
				if (!r?.id || !r?.text || stagedRaws.has(r.id)) continue
				rawRows.push({ refId: r.id, text: r.text, ts: r.ts, scopeKind: r.scopeKind, scopeKey: r.scopeKey })
			}
		} catch {}
		if (!(await flushStagingSlice(rawRows, 'raw'))) return false

		// 2. Embeddable chunks
		const chunkRows = []
		try {
			for (const c of opened.db.prepare('SELECT rc.id, ' + CHUNK_READ_TEXT_SQL + ' AS text, r.ts AS ts, r.scope_kind AS scopeKind, r.scope_key AS scopeKey FROM raw_chunk rc JOIN raw r ON r.id = rc.raw_id WHERE r.deleted_at IS NULL AND r.retired_at IS NULL AND rc.skip_embed = 0 ORDER BY rc.rowid ASC').all()) {
				if (!c?.id || !c?.text || stagedChunks.has(c.id)) continue
				chunkRows.push({ refId: c.id, text: c.text, ts: c.ts, scopeKind: c.scopeKind, scopeKey: c.scopeKey })
			}
		} catch {}
		if (!(await flushStagingSlice(chunkRows, 'chunk'))) return false

		// 3. Facts
		const factRows = []
		try {
			for (const f of opened.db.prepare('SELECT id, scope_kind AS scopeKind, scope_key AS scopeKey, summary, event_ts AS ts FROM mem_fact ORDER BY rowid ASC').all()) {
				if (!f?.id || !f?.summary || stagedFacts.has(f.id)) continue
				factRows.push({ refId: f.id, scopeKind: f.scopeKind ?? SCOPE_PERSON, scopeKey: f.scopeKey ?? PERSON_SCOPE_KEY, text: f.summary, textHash: sha1Hash(f.summary), ts: f.ts })
			}
		} catch {}
		if (!(await flushStagingSlice(factRows, 'fact'))) return false

		// 4. Digests
		const digestRows = []
		try {
			for (const d of opened.db.prepare('SELECT id, scope_kind AS scopeKind, scope_key AS scopeKey, summary, task_hint AS taskHint, ts FROM tool_digest WHERE deleted_at IS NULL AND retired_at IS NULL ORDER BY rowid ASC').all()) {
				if (!d?.id || !d?.summary || stagedDigests.has(d.id)) continue
				const text = [d.taskHint, d.summary].filter(Boolean).join(' · ')
				digestRows.push({ refId: d.id, scopeKind: d.scopeKind ?? SCOPE_PERSON, scopeKey: d.scopeKey ?? PERSON_SCOPE_KEY, text, textHash: sha1Hash(text), ts: d.ts })
			}
		} catch {}
		if (!(await flushStagingSlice(digestRows, 'digest'))) return false

		// 5. Topics (whole-topic for short notes, `##` section chunks with heading prefixes for long notes)
		const topicRows = []
		try {
			const home = resolveSoulHome()
			const scan = (topics, scopeKind, scopeKey) => {
				for (const t of topics) {
					const chunks = buildTopicAuxChunks({
						topic: t.topic,
						content: t.content,
						scopeKind,
						scopeKey,
						updatedAt: t.updatedAt,
					})
					for (const chunk of chunks) {
						if (stagedTopics.has(chunk.refId)) continue
						topicRows.push({
							refId: chunk.refId,
							scopeKind,
							scopeKey,
							text: chunk.embedText,
							textHash: sha1Hash(chunk.hashSource),
							ts: chunk.ts,
						})
					}
				}
			}
			scan(listTopicMemories(home), SCOPE_PERSON, PERSON_SCOPE_KEY)
			for (const ws of listWorkspaceTopicScopes(home)) {
				scan(listTopicMemories(home, { scopeKey: ws.scopeKey }), SCOPE_PROJECT, ws.scopeKey)
			}
		} catch {}
		if (!(await flushStagingSlice(topicRows, 'topic'))) return false

		// Commit atomically in one transaction and invalidate all caches.
		if (!accepting || store !== opened || rebuildState.targetFp !== targetFp) return false
		opened.commitVecStaging(targetFp)
		resetRebuildState()
		stagingFailureCount = 0
		modelFingerprintChecked = true
		return true
	}

	const checkModelFingerprint = async (opened) => {
		if (modelFingerprintChecked || !accepting || opened === null) return
		if (typeof opened.getModelFingerprint !== 'function' || typeof opened.setModelFingerprint !== 'function') {
			modelFingerprintChecked = true
			return
		}
		const probe = await embedder.embed(['dsh-memora'], { mode: 'passage' }).catch(() => null)
		if (!Array.isArray(probe) || !probe[0] || !probe[0].length) return
		const profile = embedder.profile()
		const currentFp = buildModelFingerprint(profile, probe[0].length)
		const storedFp = opened.getModelFingerprint()
		if (!storedFp) {
			opened.setModelFingerprint(currentFp)
			resetRebuildState()
			stagingFailureCount = 0
			modelFingerprintChecked = true
			return
		}
		if (storedFp !== currentFp) {
			// Check if we can smoothly migrate via vec_staging
			if (typeof opened.commitVecStaging === 'function' && typeof opened.upsertVecStagingBatch === 'function') {
				logSafely(
					ctx.logger,
					'warn',
					'dsh-memora: 向量模型指纹变更（' + storedFp + ' -> ' + currentFp + '），正在后台写入 vec_staging 平滑重建',
				)
				try {
					const ok = await runStagingMigration(opened, currentFp, profile)
					if (!ok) {
						if (rebuildState.targetFp === currentFp) resetRebuildState()
						stagingFailureCount += 1
						if (stagingFailureCount >= STAGING_MAX_FAILURES) {
							try { opened.setEmbedTargetFingerprint?.('') } catch {}
							modelFingerprintChecked = true
						}
					}
				} catch (error) {
					if (rebuildState.targetFp === currentFp) resetRebuildState()
					stagingFailureCount += 1
					if (stagingFailureCount >= STAGING_MAX_FAILURES) {
						try { opened.setEmbedTargetFingerprint?.('') } catch {}
						modelFingerprintChecked = true
					}
					logSafely(ctx.logger, 'warn', 'dsh-memora: vec_staging 平滑迁移失败：' + errorForWarning(error))
				}
				return
			}
			// Fallback for lightweight mocks without vec_staging
			logSafely(
				ctx.logger,
				'warn',
				'dsh-memora: 向量模型指纹变更（' + storedFp + ' -> ' + currentFp + '），正在重建向量索引',
			)
			try {
				opened.withTransaction?.(() => {
					opened.db.exec('UPDATE raw SET embedding = NULL; UPDATE raw_chunk SET embedding = NULL; DELETE FROM aux_vec')
					opened.setFullEmbedRebuildPending?.(true)
				})
				opened.setModelFingerprint(currentFp)
				resetRebuildState()
				stagingFailureCount = 0
				modelFingerprintChecked = true
			} catch (error) {
				if (rebuildState.rebuilding) resetRebuildState()
				logSafely(ctx.logger, 'warn', 'dsh-memora: 重置旧向量失败：' + errorForWarning(error))
			}
			return
		}
		resetRebuildState()
		stagingFailureCount = 0
		modelFingerprintChecked = true
	}

	const pruneOrphanTopicAuxVectors = (opened, home = resolveSoulHome()) => {
		if (!accepting || opened === null || typeof opened.pruneTopicAuxEmbeddings !== 'function') {
			return 0
		}
		const validTopicRefIds = new Set()
		const scannedScopes = []
		const scanTopicScope = (scopeKind, scopeKey) => {
			try {
				const topics =
					scopeKind === SCOPE_PERSON
						? listTopicMemories(home)
						: listTopicMemories(home, { scopeKey })
				for (const t of topics) {
					const chunks = buildTopicAuxChunks({
						topic: t.topic,
						content: t.content,
						scopeKind,
						scopeKey,
						updatedAt: t.updatedAt,
					})
					for (const chunk of chunks) validTopicRefIds.add(chunk.refId)
				}
				scannedScopes.push({ scopeKind, scopeKey })
			} catch {
				// Skip unreadable scope so its existing topic vectors are never wiped.
			}
		}
		scanTopicScope(SCOPE_PERSON, PERSON_SCOPE_KEY)
		const projectScopeKeys = new Set()
		try {
			for (const ws of listWorkspaceTopicScopes(home)) {
				if (typeof ws?.scopeKey === 'string' && ws.scopeKey !== '') projectScopeKeys.add(ws.scopeKey)
			}
		} catch {
			// Continue with scope keys discovered from aux_vec.
		}
		try {
			const auxScopes = opened.db
				.prepare("SELECT DISTINCT scope_key AS scopeKey FROM aux_vec WHERE ref_type = 'topic' AND scope_kind = ?")
				.all(SCOPE_PROJECT)
			for (const row of auxScopes) {
				if (typeof row?.scopeKey === 'string' && row.scopeKey !== '') projectScopeKeys.add(row.scopeKey)
			}
		} catch {
			// Best-effort discovery of scopes whose last topic file was deleted externally.
		}
		for (const scopeKey of projectScopeKeys) {
			scanTopicScope(SCOPE_PROJECT, scopeKey)
		}
		if (scannedScopes.length === 0) return 0
		try {
			return opened.pruneTopicAuxEmbeddings(validTopicRefIds, { scopes: scannedScopes })
		} catch {
			return 0
		}
	}

	const syncAuxEmbeddings = async (opened) => {
		if (
			!accepting ||
			opened === null ||
			typeof opened.upsertAuxEmbedding !== 'function' ||
			typeof opened.getAuxEmbeddingMeta !== 'function'
		) {
			return 0
		}
		const enqueueAux = (pending, refType, refId, scopeKind, scopeKey, text, ts, hashSource = text) => {
			const textHash = sha1Hash(hashSource)
			const meta = opened.getAuxEmbeddingMeta(refType, refId)
			if (meta && meta.textHash === textHash) return
			pending.push({ refType, refId, scopeKind, scopeKey, text, textHash, ts })
		}
		const flushPending = async (pending) => {
			let indexed = 0
			for (let i = 0; i < pending.length; i += EMBED_BACKFILL_SLICE) {
				if (!accepting || store !== opened) break
				const slice = pending.slice(i, i + EMBED_BACKFILL_SLICE)
				const vectors = await embedder.embed(slice.map((item) => item.text), { mode: 'passage' }).catch(() => null)
				if (!Array.isArray(vectors) || store !== opened) break
				for (let j = 0; j < slice.length; j += 1) {
					if (!vectors[j] || store !== opened) continue
					try {
						opened.upsertAuxEmbedding({
							refType: slice[j].refType,
							refId: slice[j].refId,
							scopeKind: slice[j].scopeKind,
							scopeKey: slice[j].scopeKey,
							textHash: slice[j].textHash,
							embedding: vectors[j],
							ts: slice[j].ts,
						})
						indexed += 1
					} catch {
						// Ignore individual aux upsert failure.
					}
				}
			}
			return indexed
		}
		const pageSize = Math.max(200, EMBED_BACKFILL_LIMIT * 4)
		let indexed = await backfillFactAuxEmbeddings({
			db: opened.db,
			store: opened,
			embedPassage: (texts) => embedder.embed(texts, { mode: 'passage' }).catch(() => null),
			pageSize,
			sliceSize: EMBED_BACKFILL_SLICE,
			shouldContinue: () => accepting && store === opened,
		})
		let cursor = 0
		for (;;) {
			let rows = []
			try {
				rows = opened.db
					.prepare(
						`SELECT d.rowid AS _rowid, d.id, d.scope_kind AS scopeKind, d.scope_key AS scopeKey, d.summary,
							d.task_hint AS taskHint, d.ts
						FROM tool_digest d
						WHERE d.deleted_at IS NULL AND d.retired_at IS NULL AND d.rowid > ?
						ORDER BY d.rowid ASC LIMIT ?`,
					)
					.all(cursor, pageSize)
			} catch {
				break
			}
			if (rows.length === 0) break
			cursor = Number(rows[rows.length - 1]._rowid)
			const pending = []
			for (const d of rows) {
				if (d?.id && d?.summary) enqueueAux(pending, 'digest', d.id, d.scopeKind ?? SCOPE_PERSON, d.scopeKey ?? PERSON_SCOPE_KEY, [d.taskHint, d.summary].filter(Boolean).join(' · '), d.ts)
			}
			indexed += await flushPending(pending)
			if (rows.length < pageSize) break
		}
		const topicPending = []
		const validTopicRefIds = new Set()
		const scannedTopicScopes = []
		try {
			const home = resolveSoulHome()
			const scanTopics = (scopeKind, scopeKey) => {
				try {
					const topics =
						scopeKind === SCOPE_PERSON
							? listTopicMemories(home)
							: listTopicMemories(home, { scopeKey })
					for (const t of topics) {
						const chunks = buildTopicAuxChunks({
							topic: t.topic,
							content: t.content,
							scopeKind,
							scopeKey,
							updatedAt: t.updatedAt,
						})
						for (const chunk of chunks) {
							validTopicRefIds.add(chunk.refId)
							enqueueAux(
								topicPending,
								'topic',
								chunk.refId,
								scopeKind,
								scopeKey,
								chunk.embedText,
								chunk.ts,
								chunk.hashSource,
							)
						}
					}
					scannedTopicScopes.push({ scopeKind, scopeKey })
				} catch {
					// Skip unreadable scope so its existing topic vectors are never wiped.
				}
			}
			scanTopics(SCOPE_PERSON, PERSON_SCOPE_KEY)
			const projectScopeKeys = new Set()
			try {
				for (const ws of listWorkspaceTopicScopes(home)) {
					if (typeof ws?.scopeKey === 'string' && ws.scopeKey !== '') projectScopeKeys.add(ws.scopeKey)
				}
			} catch {
				// Best-effort workspace scope listing.
			}
			try {
				const auxScopes = opened.db
					.prepare("SELECT DISTINCT scope_key AS scopeKey FROM aux_vec WHERE ref_type = 'topic' AND scope_kind = ?")
					.all(SCOPE_PROJECT)
				for (const row of auxScopes) {
					if (typeof row?.scopeKey === 'string' && row.scopeKey !== '') projectScopeKeys.add(row.scopeKey)
				}
			} catch {
				// Best-effort discovery of scopes whose last topic file was deleted externally.
			}
			for (const scopeKey of projectScopeKeys) {
				scanTopics(SCOPE_PROJECT, scopeKey)
			}
		} catch {
			// Best-effort topic scan.
		}
		indexed += await flushPending(topicPending)
		if (scannedTopicScopes.length > 0 && accepting && store === opened && typeof opened.pruneTopicAuxEmbeddings === 'function') {
			try {
				opened.pruneTopicAuxEmbeddings(validTopicRefIds, { scopes: scannedTopicScopes })
			} catch {
				// Best-effort orphan topic section vector cleanup.
			}
		}
		return indexed
	}

	const scheduleEmbedBackfill = () => {
		if (!accepting) return
		if (embedBackfillRunning) {
			embedBackfillPending = true
			return
		}
		embedBackfillRunning = true
		void (
			(async () => {
				try {
					do {
						embedBackfillPending = false
						const opened = store
						if (!accepting || opened === null) break
						await checkModelFingerprint(opened)
						if (!accepting || store !== opened || rebuildState.rebuilding) break
						let embeddedThisPass = 0
						let hitLimit = false
						let hadBackfillFailure = false

						const backfillRows = async (rows, writeBatch, resetOnAbort) => {
							if (rows.length >= EMBED_BACKFILL_LIMIT) hitLimit = true
							for (let i = 0; i < rows.length; i += EMBED_BACKFILL_SLICE) {
								if (!accepting || store !== opened) {
									hadBackfillFailure = true
									break
								}
								const slice = rows.slice(i, i + EMBED_BACKFILL_SLICE)
								const vectors = await embedder.embed(slice.map((row) => row.text), { mode: 'passage' })
								if (!Array.isArray(vectors)) {
									hadBackfillFailure = true
									if (resetOnAbort) embeddedThisPass = 0
									break
								}
								const pairs = []
								for (let j = 0; j < slice.length; j += 1) {
									if (vectors[j]) pairs.push({ id: slice[j].id, vector: vectors[j] })
									else hadBackfillFailure = true
								}
								if (pairs.length > 0 && store === opened) {
									try {
										embeddedThisPass += writeBatch(pairs)
									} catch {
										hadBackfillFailure = true
									}
								}
							}
						}

						const fullRebuild = opened.isFullEmbedRebuildPending?.() === true
						const backfillOpts = {
							limit: EMBED_BACKFILL_LIMIT,
							coldDays: 0,
						}

						await backfillRows(
							opened.listRawWithoutEmbedding(backfillOpts),
							(pairs) => opened.setRawEmbeddingsBatch(pairs),
							true,
						)
						if (accepting && store === opened && typeof opened.listRawChunksWithoutEmbedding === 'function') {
							await backfillRows(
								opened.listRawChunksWithoutEmbedding(backfillOpts),
								(pairs) => opened.setRawChunkEmbeddingsBatch(pairs),
								false,
							)
						}

						if (accepting && store === opened) {
							await syncAuxEmbeddings(opened)
						}

						// Continue draining if there may be more rows/chunks past EMBED_BACKFILL_LIMIT.
						if (hitLimit && embeddedThisPass > 0 && accepting && store === opened) {
							embedBackfillPending = true
						} else if (fullRebuild && !hitLimit && !hadBackfillFailure && accepting && store === opened) {
							try {
								const remainingRaw = opened.listRawWithoutEmbedding({ limit: 1, coldDays: 0 }).length
								const remainingChunks =
									typeof opened.listRawChunksWithoutEmbedding === 'function'
										? opened.listRawChunksWithoutEmbedding({ limit: 1, coldDays: 0 }).length
										: 0
								if (remainingRaw === 0 && remainingChunks === 0) {
									opened.setFullEmbedRebuildPending?.(false)
								}
							} catch {
								// Best-effort clear of rebuild flag.
							}
						}
					} while (embedBackfillPending && accepting)
				} catch (error) {
					logSafely(ctx.logger, 'warn', 'dsh-memora: embedding backfill failed: ' + errorForWarning(error))
				} finally {
					embedBackfillRunning = false
				}
			})()
		)
	}

	// Idle silent maintenance: after a few quiet minutes, sync derived ledgers and
	// indexes once per idle window. Runs derived upkeep and, when autoConsolidate is enabled, snapshot-backed low-risk consolidation.
	ctx.effect(() => {
		const envIdleMs = Number(process.env.DSH_MEMORA_IDLE_MS)
		const idleMs = Number.isFinite(envIdleMs) && envIdleMs >= 60_000 ? envIdleMs : DEFAULT_IDLE_MINUTES * 60_000
		const timer = setInterval(() => {
			const now = Date.now()
			if (!accepting || !memoryEnabled() || !autoMaintenanceEnabled()) return
			if (!shouldRunIdleMaintenance({ enabled: true, now, lastActivityAt, lastRunAt: lastIdleRunAt, idleMs })) return
			lastIdleRunAt = now
			try {
				if (store === null && !existsSync(resolveSoulDbPath())) return
				const opened = getStore()
				runIdleMaintenance({
					home: resolveSoulHome(),
					store: opened,
					now,
					aiSlimDays: effectiveAiSlimDays(),
					trashDays: effectiveTrashDays(),
					autoConsolidate: autoMaintenanceEnabled(),
					budgetConfig,
					onResumeIndex: () => {
						if (embedder.status().state === EMBED_READY) scheduleEmbedBackfill()
					},
				})
				pruneOrphanTopicAuxVectors(opened, resolveSoulHome())
			} catch (error) {
				logSafely(ctx.logger, 'warn', 'dsh-memora: idle maintenance failed: ' + errorForWarning(error))
			}
		}, 60_000)
		try { timer.unref?.() } catch {}
		return () => clearInterval(timer)
	}, 'dsh-memora: idle maintenance')

	// Independent idle Deep Dream scheduler (strict opt-in; never mixed into sync runIdleMaintenance).
	ctx.effect(() => {
		const timer = setInterval(() => {
			if (!accepting || !memoryEnabled() || !autoRecordEnabled()) return
			const settings = safePanelSettings()
			const dreamModel = typeof settings?.dreamModel === 'string' ? settings.dreamModel.trim() : ''
			if (!settings || settings.enabled === false || settings.autoRecord === false || !dreamModel.includes('/') || settings.autoDream !== true) {
				return
			}
			const llm = resolveLlm(ctx)
			if (!llm || typeof llm.stream !== 'function') return
			if (store === null && !existsSync(resolveSoulDbPath())) return
			let opened
			try {
				opened = getStore()
			} catch {
				return
			}
			const now = Date.now()
			const idleMs = DEFAULT_IDLE_MINUTES * 60_000
			if (lastActivityAt <= 0 || now - lastActivityAt < idleMs) return
			const home = resolveSoulHome()
			const scopes = listDreamScopes(home, opened)
			for (const scope of scopes) {
				if (!accepting) break
				const lockKey = scope.scopeKind + ':' + scope.scopeKey
				if (dreamInFlightByScope.has(lockKey)) continue
				const meta = readDreamMeta(opened, scope.scopeKind, scope.scopeKey)
				const newRaws = countIncrementalRaws(opened, scope.scopeKind, scope.scopeKey, meta.lastRowId)
				if (!shouldRunDreamForScope({ lastAt: meta.lastAt, attemptAt: meta.attemptAt, newRaws, now })) continue
				const controller = new AbortController()
				dreamInFlightByScope.set(lockKey, controller)
				void (async () => {
					try {
						const liveStore = getStore()
						await runDeepDream({
							home,
							store: liveStore,
							llm,
							modelValue: dreamModel,
							effort: settings.dreamEffort || '',
							scopeKind: scope.scopeKind,
							scopeKey: scope.scopeKey,
							signal: controller.signal,
						})
					} catch (error) {
						logSafely(ctx.logger, 'warn', 'dsh-memora: Deep Dream auto run failed: ' + errorForWarning(error))
					} finally {
						if (dreamInFlightByScope.get(lockKey) === controller) {
							dreamInFlightByScope.delete(lockKey)
						}
					}
				})()
			}
		}, 5 * 60_000)
		try { timer.unref?.() } catch {}
		return () => clearInterval(timer)
	}, 'dsh-memora: idle deep dream')

	let sections = { head: '', tail: '' }
	// Per-agent assembled blocks. A single shared slot let one session overwrite
	// another while the first was suspended on `await embedder.embed(...)`.
	const assembledByAgent = new WeakMap()
	// The host may hand the section callbacks a fresh `agent` wrapper for the same
	// session, so the very same record is also reachable by session id.
	const assembledBySession = new Map()
	const agentBySession = new Map()
	const ASSEMBLED_SESSION_MAX = 256
	let fallbackStandingText = ''
	const assembledFor = (agent) => {
		if (agent === null || typeof agent !== 'object') return undefined
		const direct = assembledByAgent.get(agent)
		if (direct !== undefined) return direct
		const sessionId = typeof agent.session?.id === 'string' ? agent.session.id : ''
		return sessionId !== '' ? assembledBySession.get(sessionId) : undefined
	}
	let turnCounter = 0

	const standingSnapshots = createStandingSnapshotCache()
	// The last standing block per session, with the fingerprint of the six files
	const standingStampCache = new Map()
	const STANDING_STAMP_CACHE_MAX = 256
	const rememberStandingStamp = (sessionId, entry) => {
		standingStampCache.delete(sessionId)
		standingStampCache.set(sessionId, entry)
		while (standingStampCache.size > STANDING_STAMP_CACHE_MAX) {
			const oldest = standingStampCache.keys().next().value
			if (oldest === undefined) break
			standingStampCache.delete(oldest)
		}
	}

	const refreshIdentity = () => {
		try {
			ensureMuseReady()
			const fromFiles = readMuseIdentitySections({
				home: resolveSoulHome(),
				includeLegacyProjectSoul: false,
			})
			sections = { head: fromFiles.head, tail: fromFiles.tail }
		} catch (error) {
			logSafely(ctx.logger, 'warn', 'dsh-memora: identity read failed: ' + errorForWarning(error))
			sections = { head: '', tail: '' }
		}
	}
	refreshIdentity()

	const PLAN_ACTIVE_SESSION_MAX = 256
	const planActiveBySession = new Map()
	const rememberPlanActive = (sessionId, active) => {
		if (typeof sessionId !== 'string' || sessionId === '') return
		planActiveBySession.delete(sessionId)
		planActiveBySession.set(sessionId, active === true)
		while (planActiveBySession.size > PLAN_ACTIVE_SESSION_MAX) {
			const oldest = planActiveBySession.keys().next().value
			if (oldest === undefined) break
			planActiveBySession.delete(oldest)
		}
	}

	const standingSnapshotFor = (agent) => {
		if (!memoryEnabled()) {
			return { standing: '', delta: '', visibleDeltaFacts: [] }
		}
		try {
			ensureMuseReady()
			const session = agent?.session
			const sessionId = typeof session?.id === 'string' ? session.id : ''
			const home = resolveSoulHome()
			let projectRoot
			try {
				const cwd = sessionDirectory(session)
				projectRoot = cwd !== undefined ? findProjectRootOrNull(cwd) ?? undefined : undefined
			} catch {
				projectRoot = undefined
			}
			const stamp = getStandingSourceStamp(home, projectRoot)
			const cached = sessionId !== '' ? standingStampCache.get(sessionId) : undefined
			if (cached !== undefined && cached.stamp === stamp) {
				rememberStandingStamp(sessionId, cached)
				return {
					standing: cached.standing,
					delta: cached.delta,
					visibleDeltaFacts: Array.isArray(cached.visibleDeltaFacts) ? cached.visibleDeltaFacts : [],
					docState: cached.docState,
				}
			}
			const paths = resolveMusePaths(home)
			const globalFile = readMuseFile(paths.globalMemory)
			let workspaceMemory = ''
			let workspaceName = ''
			let workspaceTopics = []
			let workspaceScopeKey = ''
			if (typeof projectRoot === 'string' && projectRoot !== '') {
				const loc = resolveWorkspaceMemoryLocation(home, { projectRoot })
				if (loc !== null) {
					workspaceScopeKey = loc.scopeKey
					const wsFile = readMuseFile(loc.path)
					if (wsFile.exists) {
						workspaceMemory = wsFile.content
						workspaceName = loc.workspaceName
					}
					workspaceTopics = listTopicEntries(home, { scopeKey: loc.scopeKey })
				}
			}
			const globalTopics = listTopicEntries(home)
			const globalMemory = globalFile.exists ? globalFile.content : ''
			const rendered = renderMuseMemoryStanding({
				globalMemory,
				workspaceMemory,
				workspaceName,
				globalTopics,
				workspaceTopics,
				globalMaxChars: resolveMemoryBudget(budgetConfig, { scopeKind: SCOPE_PERSON }),
				workspaceMaxChars: resolveMemoryBudget(budgetConfig, { scopeKind: SCOPE_PROJECT, scopeKey: workspaceScopeKey }),
			})
			const resolved = standingSnapshots.resolve(session?.id, {
				standingText: rendered,
				globalMemory,
				workspaceMemory,
				workspaceName,
				globalTopics: globalTopics.map((e) => e.name),
				workspaceTopics: workspaceTopics.map((e) => e.name),
			})
			const answer = {
				standing: resolved.standing,
				delta: resolved.delta,
				visibleDeltaFacts: Array.isArray(resolved.visibleDeltaFacts) ? resolved.visibleDeltaFacts : [],
				docState: {
					standingText: rendered,
					globalMemory,
					workspaceMemory,
					workspaceName,
					globalTopics: globalTopics.map((e) => e.name),
					workspaceTopics: workspaceTopics.map((e) => e.name),
				},
			}
			if (sessionId !== '') rememberStandingStamp(sessionId, { stamp, ...answer })
			return answer
		} catch (error) {
			logSafely(ctx.logger, 'warn', 'dsh-memora: standing memory block failed: ' + errorForWarning(error))
			return { standing: '', delta: '', visibleDeltaFacts: [] }
		}
	}

	const standingTextFor = (agent) => standingSnapshotFor(agent).standing

	const buffer = createSessionBuffer()
	const toolDigests = createToolDigestBuffer()
	const recentTurnRawIdsBySession = new Map()
	const obsoleteQueueBySession = new Map()
	const turnRecallBySession = new Map()
	const turnDeltaBySession = new Map()
	const pendingCompactionBridgeBySession = new Map()
	const seenCompactionIdsBySession = new Map()
	const BRIDGE_TRIGGER_EVENTS = new Set(['compaction/summary', 'session/compacted', 'compact/done', 'context/compacted'])
	const recordCompactionSeen = (sessionId, compactionId) => {
		let set = seenCompactionIdsBySession.get(sessionId)
		if (!set) {
			set = new Set()
			setBoundedSessionMap(seenCompactionIdsBySession, sessionId, set)
		}
		if (set.has(compactionId)) return false
		set.add(compactionId)
		while (set.size > 32) {
			const oldest = set.values().next().value
			if (oldest === undefined) break
			set.delete(oldest)
		}
		return true
	}
	const preStepSessions = new Set()
	const markPreStepObserved = (sessionId) => {
		if (typeof sessionId !== 'string' || sessionId === '') return
		preStepSessions.add(sessionId)
		if (preStepSessions.size > 128) {
			const first = preStepSessions.values().next().value
			preStepSessions.delete(first)
		}
	}
	const lastTurnRecallBySession = new Map()
	const sessionModeBySession = new Map()
	const supportsInHistory = (agent) =>
		agent?.capabilities?.inHistory === true ||
		agent?.model?.supportsInHistory === true ||
		agent?.session?.header?.inHistory === true ||
		budgetConfig?.inHistory === true
	let lastActivityAt = Date.now()
	let lastIdleRunAt = 0

	const getSessionMode = (sessionId) => {
		if (typeof sessionId !== 'string' || sessionId === '') return 'normal'
		const mode = sessionModeBySession.get(sessionId)
		return mode === 'read-only' || mode === 'no-recall' || mode === 'paused' ? mode : 'normal'
	}

	const setSessionMode = (sessionId, mode) => {
		if (typeof sessionId !== 'string' || sessionId === '') return 'normal'
		const normalized = mode === 'read-only' || mode === 'no-recall' || mode === 'paused' ? mode : 'normal'
		if (normalized === 'normal') {
			sessionModeBySession.delete(sessionId)
		} else {
			setBoundedSessionMap(sessionModeBySession, sessionId, normalized)
		}
		if (normalized === 'paused') {
			buffer.clear(sessionId)
			toolDigests.clear(sessionId)
			turnRecallBySession.delete(sessionId)
		}
		if (normalized !== 'normal') {
			turnRecallBySession.delete(sessionId)
		}
		return normalized
	}

	const getSessionRecall = (sessionId) => {
		if (typeof sessionId !== 'string' || sessionId === '') return []
		const entry = lastTurnRecallBySession.get(sessionId) ?? turnRecallBySession.get(sessionId)
		if (!entry || !Array.isArray(entry.items)) return []
		const opened = store
		const mutedRefs = new Set(effectiveRecallMutedRefs())
		return entry.items.filter((it) => !mutedRefs.has(it?.ref)).map((it) => {
			const ref = typeof it.ref === 'string' ? it.ref : ''
			const sep = ref.indexOf(':')
			const kind = sep > 0 ? ref.slice(0, sep) : (it.kind || '')
			const id = sep > 0 ? ref.slice(sep + 1) : (it.id || '')
			let retired = false
			if (opened) {
				try {
					if (kind === 'raw') {
						const row = opened.db.prepare('SELECT deleted_at AS deletedAt, retired_at AS retiredAt FROM raw WHERE id = ?').get(id)
						retired = !row || row.deletedAt !== null || row.retiredAt !== null
					} else if (kind === 'fact') {
						const row = opened.db.prepare('SELECT valid_to AS validTo FROM mem_fact WHERE id = ?').get(id)
						retired = !row || row.validTo !== null
					} else if (kind === 'digest') {
						const row = opened.db.prepare('SELECT deleted_at AS deletedAt, retired_at AS retiredAt FROM tool_digest WHERE id = ?').get(id)
						retired = !row || row.deletedAt !== null || row.retiredAt !== null
					}
				} catch {}
			}
			return {
				ref,
				kind,
				id,
				line: typeof it.line === 'string' ? it.line : '',
				summary: typeof it.line === 'string' ? it.line : '',
				ts: Number.isFinite(it.ts) ? it.ts : null,
				scopeKind: it.scopeKind ?? 'person',
				reasonKind: typeof it.reasonKind === 'string' ? it.reasonKind : '',
				reasonTerms: Array.isArray(it.reasonTerms) ? it.reasonTerms.slice(0, 3) : [],
				rerankConfirmed: it.rerankConfirmed === true,
				sectionTitle: typeof it.sectionHeading === 'string' ? it.sectionHeading : '',
				retired,
			}
		})
	}

	const setBoundedSessionMap = (map, sessionId, value) => {
		if (typeof sessionId !== 'string' || sessionId === '') return
		map.delete(sessionId)
		map.set(sessionId, value)
		while (map.size > ASSEMBLED_SESSION_MAX) {
			const oldest = map.keys().next().value
			if (oldest === undefined) break
			map.delete(oldest)
		}
	}

	const onMemoryRetired = ({ rawIds = [], factIds = [], digestIds = [], labels = [], items = [] } = {}) => {
		const refKeys = []
		for (const id of rawIds) if (typeof id === 'string' && id !== '') refKeys.push('raw:' + id)
		for (const id of factIds) if (typeof id === 'string' && id !== '') refKeys.push('fact:' + id)
		for (const id of digestIds) if (typeof id === 'string' && id !== '') refKeys.push('digest:' + id)
		if (refKeys.length === 0) return

		const itemByRef = new Map()
		for (const it of Array.isArray(items) ? items : []) {
			if (it && typeof it.ref === 'string' && it.ref !== '') itemByRef.set(it.ref, it)
		}
		const fallbackItems = []
		for (const lbl of Array.isArray(labels) ? labels : []) {
			if (typeof lbl === 'string' && lbl.trim() !== '') fallbackItems.push({ summary: lbl.trim() })
			else if (lbl && typeof lbl === 'object') fallbackItems.push(lbl)
		}

		for (const { sessionId, matchedRefs } of buffer.sessionsWithInjectedRefs(refKeys)) {
			const queue = obsoleteQueueBySession.get(sessionId) ?? []
			const existingKeys = new Set(queue.map((q) => q.ref || q.summary || q.id || String(q)))
			let added = false
			for (const ref of matchedRefs) {
				const item = itemByRef.get(ref)
				if (item) {
					const k = item.ref || item.summary || item.id
					if (!existingKeys.has(k)) {
						existingKeys.add(k)
						queue.push(item)
						added = true
					}
				}
			}
			if (!added) {
				for (const fb of fallbackItems) {
					const k = fb.ref || fb.summary || fb.id || String(fb)
					if (!existingKeys.has(k)) {
						existingKeys.add(k)
						queue.push(fb)
						added = true
					}
				}
			}
			if (queue.length > 0) {
				setBoundedSessionMap(obsoleteQueueBySession, sessionId, queue)
				turnRecallBySession.delete(sessionId)
			}
		}
	}

	const ingestTurn = (session, fragments) => {
		if (!Array.isArray(fragments) || fragments.length === 0) return []
		const opened = getStore()
		const root = projectRootForSession(session)
		const scope = root ? scopeForRoot(root) : { kind: SCOPE_PERSON, key: PERSON_SCOPE_KEY }
		const slim = rawSlimEnabled()
		const learned = slim ? opened.learnedNoiseTokens() : null
		const lastSeq = opened.latestRawSeq(session?.id)

		const prepared = []
		for (const frag of fragments) {
			if (isInheritedForkEvent(session, frag)) continue
			if (lastSeq !== null && Number.isFinite(frag.seq) && frag.seq <= lastSeq) continue
			const cleaned = stripInjectedBlocks(frag.text)
			if (typeof cleaned !== 'string' || cleaned.trim() === '') continue
			prepared.push({ ...frag, text: cleaned })
		}

		let toWrite = prepared
		if (slim && prepared.length > 0) {
			// Drop tool-calling assistant fragments unconditionally and user acks/learned noise.
			const filtered = []
			for (const cur of prepared) {
				if (cur.role === 'assistant' && cur.hasToolCall === true) continue
				if (cur.role === 'user' && (isJunkRaw(cur.text) || (learned && learned.has(normalizeAck(cur.text))))) {
					continue
				}
				filtered.push(cur)
			}
			// Collapse consecutive remaining assistant fragments to the final reply.
			const collapsed = []
			for (let i = 0; i < filtered.length; i += 1) {
				const cur = filtered[i]
				if (cur.role === 'assistant' && i + 1 < filtered.length && filtered[i + 1].role === 'assistant') {
					continue
				}
				collapsed.push(cur)
			}
			toWrite = collapsed
		}

		const batchItems = []
		for (const frag of toWrite) {
			const screened = redactSecrets(frag.text)
			if (screened.redacted) {
				const ruleLabel = screened.rules[0] ?? '未知规则'
				recordSecretBlocked(opened, 'raw', ruleLabel)
				logSafely(
					ctx.logger,
					'warn',
					'dsh-memora: 原话密钥拦截（规则：' +
						ruleLabel +
						'，会话：' +
						(session?.id ?? 'unknown') +
						'，序号：' +
						(frag.seq ?? '?') +
						'）',
				)
				// Pure-credential message carries no surrounding context -> drop completely.
				// Substantive discussions keep their remaining context with credentials masked.
				if (screened.remainingMeaningfulChars < MIN_REDACTED_KEEP_CHARS) continue
			}
			batchItems.push({
				text: screened.text,
				sessionId: session?.id ?? null,
				seq: frag.seq ?? null,
				ts: frag.ts ?? Date.now(),
				scopeKind: scope.kind,
				scopeKey: scope.key,
				role: frag.role ?? null,
				dedup: slim,
			})
		}

		const batchResult = opened.insertRawBatch(batchItems)
		for (const { item, error } of batchResult.refused) {
			recordSecretBlocked(opened, 'raw', error.rule)
			logSafely(
				ctx.logger,
				'warn',
				'dsh-memora: 原话密钥拦截（规则：' +
					error.rule +
					'，会话：' +
					(item.sessionId ?? 'unknown') +
					'，序号：' +
					(item.seq ?? '?') +
					'）',
			)
		}
		for (const { error } of batchResult.failed) {
			logSafely(ctx.logger, 'warn', 'dsh-memora: 写原话失败：' + errorForWarning(error))
		}
		if (batchResult.inserted.length > 0) scheduleEmbedBackfill()
		return batchResult.inserted
	}

	const prepareRecallForTurn = async ({ session, promptOverride = '' } = {}) => {
		const sessionId = typeof session?.id === 'string' ? session.id : ''
		const sessionMode = getSessionMode(sessionId)
		if (!memoryEnabled() || sessionId === '' || sessionMode === 'no-recall' || sessionMode === 'paused') {
			return {
				prompt: '',
				items: [],
				recallMsgText: '',
				recallSysText: '',
				preStepInjected: false,
				sectionConsumed: false,
			}
		}
		const prompt = buffer.latestPrompt(sessionId) || promptOverride || ''
		const cached = turnRecallBySession.get(sessionId)
		const hasPendingObsolete = obsoleteQueueBySession.has(sessionId)
		if (cached && cached.prompt === prompt && !hasPendingObsolete) {
			return cached
		}

		const drainedObsolete = hasPendingObsolete ? obsoleteQueueBySession.get(sessionId) : []
		if (hasPendingObsolete) obsoleteQueueBySession.delete(sessionId)
		const obsoleteBlock = drainedObsolete.length > 0 ? formatObsoleteNotice(drainedObsolete) : ''

		let items = []
		if (proactiveRecallEnabled() && shouldProactiveRecall(prompt)) {
			const recallPreset = effectiveRecallPreset()
			const mutedRefs = effectiveRecallMutedRefs()
			turnCounter += 1
			const turnId = buffer.beginTurn(sessionId, 't_' + turnCounter)
			const home = resolveSoulHome()
			const root = projectRootForSession(session)
			const scope = root ? scopeForRoot(root) : { kind: SCOPE_PERSON, key: PERSON_SCOPE_KEY }
			const opened = existsSync(resolveSoulDbPath()) ? getStore() : null
			// Long prompts are searched window by window so an ask buried in the
			const windows = buildRecallQueryWindows(prompt)
			const sharedKeywordQuery = windows.length > 1 ? extractRecallQuery(prompt) : ''
			const keywordCache = windows.length > 1 ? new Map() : null
			const windowVectors = new Array(windows.length).fill(null)
			if (opened !== null && !rebuildState.rebuilding && embedder.status().state === EMBED_READY && windows.length > 0) {
				if (windows.length <= 1) {
					const vecs = await embedder.embed(windows, { waitMs: 120, mode: 'query' }).catch(() => null)
					if (Array.isArray(vecs)) windowVectors[0] = vecs[0] ?? null
				} else {
					// Spend a bounded share of the turn on embeddings. Head/tail, a
					const embedded = await embedRecallQueryWindows(
						windows,
						(texts, options) => embedder.embed(texts, options),
						{ budgetMs: effectiveRecallBudgetMs() },
					)
					for (let i = 0; i < windows.length; i += 1) windowVectors[i] = embedded.vectors[i] ?? null
				}
			}
			const snap = standingSnapshotFor({ session })
			const deliveredDeltaFacts =
				typeof standingSnapshots.getDeliveredDeltaFacts === 'function'
					? standingSnapshots.getDeliveredDeltaFacts(sessionId)
					: []
			const allVisibleDeltaFacts = [
				...(Array.isArray(snap.visibleDeltaFacts) ? snap.visibleDeltaFacts : []),
				...deliveredDeltaFacts,
			]
			const standingFactKeys = buildStandingFactKeys(snap.standing, allVisibleDeltaFacts, snap.docState)
			const wideByRef = new Map()
			const useRerank =
				proactiveRerankEnabled() &&
				opened !== null &&
				!rebuildState.rebuilding &&
				embedder.status().state === EMBED_READY &&
				reranker.status().state !== RERANK_UNAVAILABLE
			const mergeWide = (list) => {
				for (const c of list) {
					const prev = wideByRef.get(c.ref)
					if (!prev || (c.vectorSim ?? 0) > (prev.vectorSim ?? 0)) wideByRef.set(c.ref, c)
				}
			}

			let baseItems = []
			if (windows.length <= 1) {
				const w0 = windows[0] ?? prompt
				const recalled = buildProactiveRecall({
					store: opened,
					home,
					prompt,
					scope,
					queryVector: windowVectors[0] ?? null,
					preExtractedQuery: extractRecallQuery(w0),
					standingFactKeys,
					buffer,
					sessionId,
					turnId,
					markRefs: false,
					recallPreset,
					mutedRefs,
				})
				baseItems = recalled.items.map((it) => ({ ...it, bestWindow: cleanPromptText(w0) || w0 }))
				if (useRerank && windowVectors[0]) {
					mergeWide(
						collectWideRerankCandidates({
							store: opened,
							home,
							prompt,
							gateText: w0,
							scope,
							queryVector: windowVectors[0],
							standingFactKeys,
							buffer,
							sessionId,
							turnId,
							recallPreset,
							mutedRefs,
							limit: 5,
						}),
					)
				}
			} else {
				const byRef = new Map()
				for (let i = 0; i < windows.length; i += 1) {
					if (i > 0 && i % 8 === 0) await new Promise((resolve) => setImmediate(resolve))
					const hasWindowVector = windowVectors[i] !== null && windowVectors[i] !== undefined
					const windowQuery = extractRecallQuery(windows[i])
					const keywordQuery = windowQuery
					const recalled = buildProactiveRecall({
						store: opened,
						home,
						prompt,
						gateText: windows[i],
						scope,
						queryVector: windowVectors[i] ?? null,
						preExtractedQuery: windowQuery,
						keywordQuery,
						keywordCache,
						standingFactKeys,
						buffer,
						sessionId,
						turnId,
						markRefs: false,
						recallPreset,
						mutedRefs,
					})
					const cleanedW = cleanPromptText(windows[i]) || windows[i]
					for (const item of recalled.items) {
						const key = item.ref ?? item.kind + ':' + (item.id ?? item.line)
						const prev = byRef.get(key)
						if (prev === undefined || (item.finalScore ?? 0) > (prev.finalScore ?? 0)) {
							byRef.set(key, { ...item, bestWindow: cleanedW })
						}
					}
					if (useRerank && hasWindowVector) {
						mergeWide(
							collectWideRerankCandidates({
								store: opened,
								home,
								prompt,
								gateText: windows[i],
								scope,
								queryVector: windowVectors[i],
								standingFactKeys,
								buffer,
								sessionId,
								turnId,
								recallPreset,
								mutedRefs,
								limit: 4,
							}),
						)
					}
				}
				baseItems = deduplicateSemanticItems([...byRef.values()])
					.sort((a, b) => (b.finalScore ?? 0) - (a.finalScore ?? 0) || (b.ts ?? 0) - (a.ts ?? 0))
					.slice(0, recallProfile(recallPreset).maxClues)
			}

			items = baseItems
			if (useRerank && (baseItems.length > 0 || wideByRef.size > 0)) {
				const rProf = rerankProfileForPreset(recallPreset)
				const pairEntries = []
				const seenPairRef = new Set()
				for (const it of baseItems) {
					if (!it.ref || seenPairRef.has(it.ref)) continue
					seenPairRef.add(it.ref)
					pairEntries.push({
						ref: it.ref,
						query: it.bestWindow || cleanPromptText(windows[0] ?? prompt),
						doc: formatCandidateForRerank(it),
					})
				}
				const sortedWide = [...wideByRef.values()].sort((a, b) => (b.vectorSim ?? 0) - (a.vectorSim ?? 0))
				for (const c of sortedWide) {
					if (pairEntries.length >= rProf.maxPairs) break
					if (!c.ref || seenPairRef.has(c.ref)) continue
					seenPairRef.add(c.ref)
					pairEntries.push({
						ref: c.ref,
						query: c.bestWindow || cleanPromptText(windows[0] ?? prompt),
						doc: formatCandidateForRerank(c),
					})
				}
				if (pairEntries.length > 0) {
					const rStat = reranker.status()
					// When weights are not cached locally yet, kick off background download via warmup()
					// and skip waiting on this turn so first-time download never stalls the user's message.
					if (rStat.state !== 'ready' && !rStat.cached) {
						reranker.warmup()
					} else {
						const waitMs = Math.min(effectiveRecallBudgetMs(), rStat.state === 'ready' ? 120 : 1200)
						const probs = await reranker
							.scorePairs(
								pairEntries.map((p) => ({ query: p.query, doc: p.doc })),
								{ waitMs },
							)
							.catch(() => null)
						if (Array.isArray(probs) && probs.length === pairEntries.length) {
							const ceProbsByRef = new Map()
							for (let i = 0; i < pairEntries.length; i += 1) {
								ceProbsByRef.set(pairEntries[i].ref, probs[i])
							}
							items = adjudicateProactiveWithRerank({
								baseItems,
								wideCandidates: sortedWide,
								ceProbsByRef,
								recallPreset,
							})
						}
					}
				}
			}

			if (items.length > 0 && opened !== null && typeof opened.recordTopicHit === 'function') {
				const recordedTopics = new Set()
				for (const it of items) {
					if (it.kind !== 'topic' || !it.topic || it.reasonKind !== 'rerank') continue
					const sKey = it.topicScope === 'workspace' ? (it.topicScopeKey ?? '') : 'person'
					const tk = sKey + '\0' + it.topic
					if (recordedTopics.has(tk)) continue
					recordedTopics.add(tk)
					try {
						opened.recordTopicHit({ scopeKey: sKey, topic: it.topic })
					} catch {
						// Best-effort topic heat tracking for rerank-rescued topics.
					}
				}
			}

			if (items.length > 0 && typeof buffer.markInjectedRefs === 'function') {
				buffer.markInjectedRefs(sessionId, items.map((it) => it.ref).filter((r) => typeof r === 'string'), turnId)
			}
		}

		// Preserve prior turn items if an obsolete notice arrived mid-turn after initial recall.
		const mergedItems = items.length > 0 ? items : (cached?.prompt === prompt ? cached.items : [])
		const recallMsgBody = formatRecallInjection({ items: mergedItems, mode: 'message' })
		const recallSysBody = formatRecallInjection({ items: mergedItems, mode: 'systemPrompt' })
		const entry = {
			prompt,
			items: mergedItems,
			recallMsgText: [obsoleteBlock, recallMsgBody].filter(Boolean).join('\n\n'),
			recallSysText: [obsoleteBlock, recallSysBody].filter(Boolean).join('\n\n'),
			preStepInjected: hasPendingObsolete ? false : (cached?.preStepInjected ?? false),
			sectionConsumed: hasPendingObsolete ? false : (cached?.sectionConsumed ?? false),
		}
		setBoundedSessionMap(turnRecallBySession, sessionId, entry)
		return entry
	}

	const promptTextFromMessages = (messages) => {
		if (!Array.isArray(messages)) return ''
		for (let i = messages.length - 1; i >= 0; i -= 1) {
			const msg = messages[i]
			if (!msg || msg.role !== 'user') continue
			if (msg.source?.kind === 'plugin:dsh-memora') continue
			if (typeof msg.content === 'string') return stripInjectedBlocks(msg.content)
			if (Array.isArray(msg.content)) {
				const text = msg.content
					.filter((b) => b?.type === 'text' && typeof b.text === 'string')
					.map((b) => b.text)
					.join('\n')
				if (text.trim() !== '') return stripInjectedBlocks(text)
			}
		}
		return ''
	}

	const makePluginUserMessage = (text, form) => ({
		id: 'memora-' + randomUUID(),
		role: 'user',
		source: { kind: 'plugin:dsh-memora', form },
		content: [{ type: 'text', text }],
	})

	try {
		if (typeof ctx.on === 'function') {
			ctx.on('agent/pre-step', async (first, second, third) => {
				const next = typeof third === 'function' ? third : (typeof second === 'function' ? second : null)
				const agent = second?.agent ?? first?.agent ?? (first?.session ? first : null) ?? (second?.session ? second : null)
				const session = agent?.session ?? first?.session ?? second?.session ?? null
				const sessionId = typeof session?.id === 'string' ? session.id : ''
				const target =
					first && (typeof first.injectMessage === 'function' || typeof first.appendMessage === 'function' || typeof first.addMessage === 'function' || Array.isArray(first.messages))
						? first
						: second && (typeof second.injectMessage === 'function' || typeof second.appendMessage === 'function' || typeof second.addMessage === 'function' || Array.isArray(second.messages))
							? second
							: null
				const pendingDeltaMsgs = []
				const pendingRecallMsgs = []
				let pendingRecallItems = null
				let pendingDeltaAck = null
				let pendingDeltaTurn = null
				let pendingBridgeAck = null
				let pendingRecallEntry = null
				let injectFn = null
				let messagesArr = null
				try {
					if (target !== null && sessionId !== '' && memoryEnabled() && getSessionMode(sessionId) !== 'paused') {
						injectFn =
							typeof target.injectMessage === 'function'
								? target.injectMessage.bind(target)
								: typeof target.appendMessage === 'function'
									? target.appendMessage.bind(target)
									: typeof target.addMessage === 'function'
										? target.addMessage.bind(target)
										: null
						messagesArr = Array.isArray(target.messages) ? target.messages : null
						if (injectFn !== null || messagesArr !== null) {
							const promptOverride = messagesArr ? promptTextFromMessages(messagesArr) : ''
							markPreStepObserved(sessionId)

							// 1. Incremental <memory-delta> + post-compaction working-memory bridge injection (once per new user turn, at history tail).
							const currentPromptKey = buffer.latestPrompt(sessionId) || promptOverride || ''
							const turnNo = first?.turn ?? second?.turn
							const turnKey = Number.isFinite(turnNo) ? 'turn:' + turnNo : 'prompt:' + currentPromptKey
							let deltaTurn = turnDeltaBySession.get(sessionId)
							if (!deltaTurn || deltaTurn.turnKey !== turnKey) {
								deltaTurn = { turnKey, preStepInjected: false }
								setBoundedSessionMap(turnDeltaBySession, sessionId, deltaTurn)
							}
							const pendingBridge = pendingCompactionBridgeBySession.get(sessionId) ?? null
							if (!deltaTurn.preStepInjected || pendingBridge !== null) {
								const alreadyDeltaInMessages =
									messagesArr !== null &&
									messagesArr.some((m) => m?.source?.kind === 'plugin:dsh-memora' && m?.source?.form === 'memory-delta')
								if (!alreadyDeltaInMessages) {
									const snap = standingSnapshotFor(agent ?? { session })
									const peeked =
										!deltaTurn.preStepInjected && snap.docState
											? standingSnapshots.peekPendingDelta(sessionId, snap.docState)
											: { delta: '', nextAck: null }
									const combinedDelta = [pendingBridge?.text ?? '', peeked.delta].filter(Boolean).join('\n\n')
									if (combinedDelta !== '') {
										const deltaMsg = makePluginUserMessage(combinedDelta, 'memory-delta')
										if (injectFn !== null) {
											injectFn(deltaMsg)
											if (peeked.nextAck) standingSnapshots.ackPendingDelta(sessionId, peeked.nextAck)
											if (pendingBridge && pendingCompactionBridgeBySession.get(sessionId)?.compactionId === pendingBridge.compactionId) {
												pendingCompactionBridgeBySession.delete(sessionId)
											}
											deltaTurn.preStepInjected = true
										} else {
											pendingDeltaMsgs.push(deltaMsg)
											pendingDeltaAck = peeked.nextAck
											pendingDeltaTurn = deltaTurn
											pendingBridgeAck = pendingBridge
										}
									} else {
										if (peeked.nextAck) standingSnapshots.ackPendingDelta(sessionId, peeked.nextAck)
										deltaTurn.preStepInjected = true
									}
								} else {
									deltaTurn.preStepInjected = true
								}
								const assembledForDelta = assembledFor(agent) ?? assembledBySession.get(sessionId)
								if (assembledForDelta) assembledForDelta.delta = ''
							}

							// 2. Proactive recall injection (once per turn).
							const entry = await prepareRecallForTurn({ session, promptOverride })
							if (!entry.preStepInjected && !entry.sectionConsumed && entry.recallMsgText !== '') {
								const alreadyInMessages =
									messagesArr !== null &&
									messagesArr.some((m) => m?.source?.kind === 'plugin:dsh-memora' && m?.source?.form === 'recall')
								if (!alreadyInMessages) {
									const recallMsg = makePluginUserMessage(entry.recallMsgText, 'recall')
									if (injectFn !== null) {
										injectFn(recallMsg)
										entry.preStepInjected = true
										if (Array.isArray(entry.items) && entry.items.length > 0) {
											recordProactiveDelivery(
												{
													channel: 'pre_step',
													sessionId,
													preset: effectiveRecallPreset(),
													items: entry.items,
												},
												{ home: resolveSoulHome() },
											)
										}
									} else {
										pendingRecallMsgs.push(recallMsg)
										pendingRecallEntry = entry
										if (Array.isArray(entry.items) && entry.items.length > 0) {
											pendingRecallItems = entry.items
										}
									}
								} else {
									entry.preStepInjected = true
								}
								const assembled = assembledFor(agent) ?? assembledBySession.get(sessionId)
								if (assembled) assembled.recall = ''
							}
						}
					}
				} catch (error) {
					logSafely(ctx.logger, 'warn', 'dsh-memora: pre-step recall failed: ' + errorForWarning(error))
				}
				const downstream = typeof next === 'function' ? await next() : undefined
				const isRejectedDecision =
					downstream !== null &&
					typeof downstream === 'object' &&
					downstream.kind === 'reject'
				if (!isRejectedDecision && (pendingDeltaMsgs.length > 0 || pendingRecallMsgs.length > 0)) {
					const isEnterDecision =
						downstream !== null &&
						typeof downstream === 'object' &&
						downstream.kind === 'enter'
					const baseMsgs = isEnterDecision && Array.isArray(downstream.messages)
						? downstream.messages
						: (messagesArr ?? [])
					const toAppend = []
					if (
						pendingDeltaMsgs.length > 0 &&
						!baseMsgs.some((m) => m?.source?.kind === 'plugin:dsh-memora' && m?.source?.form === 'memory-delta')
					) {
						toAppend.push(...pendingDeltaMsgs)
						if (pendingDeltaAck) standingSnapshots.ackPendingDelta(sessionId, pendingDeltaAck)
						if (
							pendingBridgeAck &&
							pendingCompactionBridgeBySession.get(sessionId)?.compactionId === pendingBridgeAck.compactionId
						) {
							pendingCompactionBridgeBySession.delete(sessionId)
						}
						if (pendingDeltaTurn) pendingDeltaTurn.preStepInjected = true
					}
					let appendedRecall = false
					if (
						pendingRecallMsgs.length > 0 &&
						!baseMsgs.some((m) => m?.source?.kind === 'plugin:dsh-memora' && m?.source?.form === 'recall')
					) {
						toAppend.push(...pendingRecallMsgs)
						appendedRecall = true
						if (pendingRecallEntry) pendingRecallEntry.preStepInjected = true
					}
					if (appendedRecall && pendingRecallItems) {
						try {
							recordProactiveDelivery(
								{
									channel: 'pre_step',
									sessionId,
									preset: effectiveRecallPreset(),
									items: pendingRecallItems,
								},
								{ home: resolveSoulHome() },
							)
						} catch {}
					}
					if (isEnterDecision) {
						return toAppend.length > 0
							? { ...downstream, messages: [...baseMsgs, ...toAppend] }
							: downstream
					}
					if (messagesArr !== null && toAppend.length > 0) {
						messagesArr.push(...toAppend)
					}
				}
				return downstream
			})
		}
	} catch {
		// Host does not support agent/pre-step; systemPrompt.section fallback stays active.
	}

	ctx.on('system-prompt/assemble', async (_assembly, context, next) => {
		const agent = context?.agent ?? null
		const agentKey = agent !== null && typeof agent === 'object' ? agent : null
		try {
			refreshIdentity()
		} catch (error) {
			logSafely(ctx.logger, 'warn', 'dsh-memora: identity refresh failed: ' + errorForWarning(error))
		}
		let nextStanding = ''
		let nextDelta = ''
		try {
			const snap = standingSnapshotFor(agent ?? undefined)
			nextStanding = snap.standing
			nextDelta = snap.delta
			const sid = typeof agent?.session?.id === 'string' ? agent.session.id : ''
			if (sid !== '' && !preStepSessions.has(sid) && memoryEnabled()) {
				const pendingBridge = pendingCompactionBridgeBySession.get(sid)
				if (pendingBridge?.text) {
					nextDelta = [pendingBridge.text, nextDelta].filter(Boolean).join('\n\n')
				}
			}
		} catch (error) {
			logSafely(ctx.logger, 'warn', 'dsh-memora: standing refresh failed: ' + errorForWarning(error))
			nextStanding = ''
			nextDelta = ''
		}
		let nextRecall = ''
		try {
			const session = agent?.session
			const sessionId = session?.id
			if (memoryEnabled() && typeof sessionId === 'string' && sessionId !== '') {
				const entry = await prepareRecallForTurn({ session })
				if (!entry.preStepInjected && !entry.sectionConsumed) {
					nextRecall = entry.recallSysText
				}
			}
		} catch (error) {
			logSafely(ctx.logger, 'warn', 'dsh-memora: proactive recall failed: ' + errorForWarning(error))
			nextRecall = ''
		}
		// Publish only after every await has settled, and only into this agent's slot.
		if (agentKey !== null) {
			const record = { standing: nextStanding, delta: nextDelta, recall: nextRecall }
			assembledByAgent.set(agentKey, record)
			const sessionId = typeof agent?.session?.id === 'string' ? agent.session.id : ''
			if (sessionId !== '') {
				assembledBySession.delete(sessionId)
				assembledBySession.set(sessionId, record)
				agentBySession.delete(sessionId)
				agentBySession.set(sessionId, agentKey)
				while (assembledBySession.size > ASSEMBLED_SESSION_MAX) {
					const oldest = assembledBySession.keys().next().value
					if (oldest === undefined) break
					assembledBySession.delete(oldest)
					agentBySession.delete(oldest)
				}
			}
		} else {
			fallbackStandingText = nextStanding
		}
		return next()
	})

	ctx.on('session/event', (first, second) => {
		// The host calls back with `(session, event)`; older hosts and this repo's tests
		// pass one `{ session, event }` payload, so accept both shapes.
		const session = second !== undefined ? first : first?.session
		const event = second !== undefined ? second : first?.event
		try {
			if (event?.type === 'plan/mode' && typeof session?.id === 'string' && session.id !== '') {
				rememberPlanActive(session.id, event.data?.active === true)
			}
			if (isSubagentSession(session) || isInheritedForkEvent(session, event)) return
			lastActivityAt = Date.now()
			if (getSessionMode(session?.id) === 'paused') {
				buffer.clear(session?.id)
				toolDigests.clear(session?.id)
				return
			}
			if (COMPACTION_EVENT_TYPES.has(event?.type)) {
				const sid = typeof session?.id === 'string' ? session.id : ''
				const prevAgent = agentBySession.get(sid)
				if (prevAgent) assembledByAgent.delete(prevAgent)
				agentBySession.delete(sid)
				standingSnapshots.invalidate(sid)
				standingStampCache.delete(sid)
				assembledBySession.delete(sid)
				buffer.clearInjectedRefs(sid)
				obsoleteQueueBySession.delete(sid)
				turnRecallBySession.delete(sid)
				turnDeltaBySession.delete(sid)
				if (event?.type === 'compaction/start') {
					pendingCompactionBridgeBySession.delete(sid)
				} else if (sid !== '' && memoryEnabled() && BRIDGE_TRIGGER_EVENTS.has(event?.type)) {
					const rawCid = event?.data?.compactionId ?? event?.compactionId ?? (Number.isFinite(event?.seq) ? 'seq:' + event.seq : '')
					const cid = String(rawCid || ('auto:' + Math.floor(Date.now() / 5000)))
					if (recordCompactionSeen(sid, cid)) {
						try {
							const opened = store ?? (existsSync(resolveSoulDbPath()) ? getStore() : null)
							if (opened && typeof opened.listSessionToolDigests === 'function') {
								const digests = opened.listSessionToolDigests(sid, { limit: 12 })
								const bridgeText = buildCompactionBridge(digests, { maxChars: 400 })
								if (bridgeText !== '') {
									setBoundedSessionMap(pendingCompactionBridgeBySession, sid, { compactionId: cid, text: bridgeText })
								}
							}
						} catch (bridgeError) {
							logSafely(ctx.logger, 'warn', 'dsh-memora: build compaction bridge failed: ' + errorForWarning(bridgeError))
						}
					}
				}
				return
			}
			const enabled = memoryEnabled()
			if (!enabled) {
				buffer.clear(session?.id)
				toolDigests.clear(session?.id)
				return
			}
			const captureForWrite =
				autoRecordEnabled() && getSessionMode(session?.id) !== 'read-only'
			const prevPrompt = buffer.latestPrompt(session?.id)
			buffer.record(session, event)
			if (buffer.latestPrompt(session?.id) !== prevPrompt) {
				turnRecallBySession.delete(session?.id)
				turnDeltaBySession.delete(session?.id)
			}
			if (captureForWrite) toolDigests.record(session?.id, event)
			if (event?.type === 'turn/end') {
				const recallEntry = turnRecallBySession.get(session?.id)
				if (recallEntry && Array.isArray(recallEntry.items) && recallEntry.items.length > 0) {
					setBoundedSessionMap(lastTurnRecallBySession, session?.id, { items: recallEntry.items.slice(), prompt: recallEntry.prompt ?? '', at: Date.now() })
				} else if (recallEntry) {
					setBoundedSessionMap(lastTurnRecallBySession, session?.id, { items: [], prompt: recallEntry.prompt ?? '', at: Date.now() })
				}
				turnRecallBySession.delete(session?.id)
				turnDeltaBySession.delete(session?.id)
				lastActivityAt = Date.now()
				if (!captureForWrite) {
					buffer.clear(session?.id)
					toolDigests.clear(session?.id)
					return
				}
				const fragments = buffer.pending(session?.id)
				buffer.clear(session?.id)
				const insertedRawIds = fragments.length > 0 ? ingestTurn(session, fragments) : []
				if (insertedRawIds.length > 0 && typeof session?.id === 'string' && session.id !== '') {
					setBoundedSessionMap(recentTurnRawIdsBySession, session.id, insertedRawIds)
				}
				const digest = toolDigests.drain(session?.id)
				if (digest !== null) {
					try {
						const opened = getStore()
						const root = projectRootForSession(session)
						const scope = root ? scopeForRoot(root) : { kind: SCOPE_PERSON, key: PERSON_SCOPE_KEY }
						let gitBranch = digest.meta?.git?.branch ?? null
						let gitHead = digest.meta?.git?.head ?? null
						let fileBlobs = {}
						const safeRoot = root ? root.replaceAll('\\', '/') : ''
						const runGit = (args) => {
							if (!root) return null
							try {
								return execFileSync('git', ['-c', `safe.directory=${safeRoot}`, ...args], {
									cwd: root,
									encoding: 'utf8',
									timeout: 150,
									stdio: ['ignore', 'pipe', 'ignore'],
								}).trim()
							} catch {
								return null
							}
						}
						if (root) {
							if (!gitBranch) {
								const b = runGit(['rev-parse', '--abbrev-ref', 'HEAD'])
								if (b && b !== 'HEAD') gitBranch = b
							}
							if (!gitHead) {
								const h = runGit(['rev-parse', 'HEAD'])
								if (h && /^[0-9a-f]{7,64}$/i.test(h)) gitHead = h
							}
							const editedFiles = Array.isArray(digest.meta?.files) ? digest.meta.files : []
							if (editedFiles.length > 0) {
								fileBlobs = captureGitFileBlobs(root, editedFiles)
							}
						}
						const meta = {
							...(digest.meta ?? {}),
							...(Object.keys(fileBlobs).length > 0 ? { fileBlobs } : {}),
						}
						const isGitAncestor = (oldHead, newHead) => {
							if (!root || !oldHead || !newHead) return null
							try {
								execFileSync('git', ['-c', `safe.directory=${safeRoot}`, 'merge-base', '--is-ancestor', oldHead, newHead], {
									cwd: root,
									timeout: 150,
									stdio: 'ignore',
								})
								return true
							} catch (err) {
								return err?.status === 1 ? false : null
							}
						}
						const activeTurns = session?.id ? opened.listActiveEpisodeTurnsForSession(session.id, scope.kind, scope.key) : []
						const epAssign = determineEpisodeAssignment(activeTurns, {
							ts: digest.ts,
							taskHint: digest.taskHint,
							gitBranch,
							gitHead,
							meta,
						})
						if (epAssign.splitReason) meta.episodeSplitReason = epAssign.splitReason
						const digestId = opened.insertToolDigest({
							sessionId: session?.id ?? null,
							seq: digest.seq,
							ts: digest.ts,
							scopeKind: scope.kind,
							scopeKey: scope.key,
							summary: digest.summary,
							entities: digest.entities,
							taskHint: digest.taskHint,
							status: digest.status,
							meta,
							episodeId: epAssign.episodeId,
							gitBranch,
							gitHead,
							sourceRawIds: insertedRawIds,
						})
						if (digestId) {
							if (digest.status === 'error') {
								opened.annotateRegressedErrors(digestId)
							} else {
								opened.resolvePriorDigestErrors(digestId, { isGitAncestor })
								if (digest.status === 'ok') {
									opened.markSupersededDigests(digestId, { isGitAncestor })
								}
							}
						}
						if (embedder.status().state === EMBED_READY) scheduleEmbedBackfill()
					} catch (error) {
						logSafely(ctx.logger, 'warn', 'dsh-memora: 写工程摘要失败：' + errorForWarning(error))
					}
				}
			}
		} catch (error) {
			logSafely(ctx.logger, 'warn', 'dsh-memora: ingesting a turn failed: ' + errorForWarning(error))
		}
	})

	ctx.effect(
		() =>
			ctx.systemPrompt.section({
				name: IDENTITY_SECTION,
				order: IDENTITY_SECTION_ORDER,
				text: () => {
					refreshIdentity()
					return sections.head
				},
			}),
		'dsh-memora: ' + IDENTITY_SECTION,
	)

	ctx.effect(
		() =>
			ctx.systemPrompt.section({
				name: PRECEDENCE_SECTION,
				order: PRECEDENCE_SECTION_ORDER,
				text: () => MUSE_PRECEDENCE_TEXT,
			}),
		'dsh-memora: ' + PRECEDENCE_SECTION,
	)

	ctx.effect(
		() =>
			ctx.systemPrompt.section({
				name: MAINTAIN_NOTICE_SECTION,
				order: MAINTAIN_NOTICE_SECTION_ORDER,
				text: () => MUSE_MAINTAIN_NOTICE,
			}),
		'dsh-memora: ' + MAINTAIN_NOTICE_SECTION,
	)

	ctx.effect(
		() =>
			ctx.systemPrompt.section({
				name: IDENTITY_TAIL_SECTION,
				order: IDENTITY_TAIL_SECTION_ORDER,
				text: () => {
					refreshIdentity()
					return sections.tail
				},
			}),
		'dsh-memora: ' + IDENTITY_TAIL_SECTION,
	)

	let auxBackfillTimer = null
	const scheduleAuxBackfillDebounced = () => {
		if (!accepting) return
		if (auxBackfillTimer !== null) return
		auxBackfillTimer = setTimeout(() => {
			auxBackfillTimer = null
			if (accepting) scheduleEmbedBackfill()
		}, 2000)
		if (typeof auxBackfillTimer.unref === 'function') auxBackfillTimer.unref()
	}

	const modelToolRegistrations = createModelToolRegistrations({
		defineTool,
		memoryEnabled,
		memoryWriteEnabled,
		sessionWriteAllowed: (sessionId, session, args, agent) => {
			if (typeof sessionId === 'string' && sessionId !== '') {
				const mode = getSessionMode(sessionId)
				if (mode === 'read-only' || mode === 'paused') return false
			}
			if (session && isSubagentSession(session) && args?.user_requested !== true) return false
			let planCheckedViaService = false
			try {
				const planModeSvc = ctx.get?.('planMode')
				if (planModeSvc && typeof planModeSvc.get === 'function' && agent) {
					const state = planModeSvc.get(agent)
					if (state && typeof state === 'object') {
						planCheckedViaService = true
						if (state.active === true || state.pending === true) return false
					}
				}
			} catch {
				// Older hosts without planMode service fall back to session event tracking.
			}
			if (!planCheckedViaService && session) {
				let planActive = typeof sessionId === 'string' && sessionId !== '' ? planActiveBySession.get(sessionId) : undefined
				if (planActive === undefined && typeof session.snapshotEvents === 'function') {
					try {
						planActive = false
						for (const ev of session.snapshotEvents()) {
							if (ev?.type === 'plan/mode') planActive = ev.data?.active === true
						}
						rememberPlanActive(sessionId, planActive)
					} catch {
						// Keep fail-open on snapshot read error.
					}
				}
				if (planActive === true) return false
			}
			return true
		},
		projectRootForSession,
		getStore,
		embedQuery,
		getMinSimilarity: currentMinSimilarity,
		budgetConfig,
		observabilityHome: resolveSoulHome(),
		recentTurnRawIdsForSession: (sessionId) => recentTurnRawIdsBySession.get(sessionId) ?? [],
		onMemoryRetired,
		onAuxDirty: scheduleAuxBackfillDebounced,
		onSemanticWrite: (sid, refs) => {
			if (!sid || !Array.isArray(refs) || refs.length === 0) return
			const tid = buffer.turnId(sid) || ('write_' + Date.now())
			buffer.markInjectedRefs(sid, refs, tid)
		},
		onIdentitySaved: () => {
			resetIdentityCache()
			refreshIdentity()
		},
	})
	const toolTracker = createToolStatusTracker(modelToolRegistrations.length)

	if (ctx.tools && typeof ctx.tools.register === 'function') {
		mountModelToolsInScope(ctx, modelToolRegistrations, toolTracker, {
			scopeKind: 'global',
			scopeKey: 'root',
			label: 'dsh-memora: tools (global)',
			logger: ctx.logger,
			logSafely,
			errorForWarning,
			getStore,
		})
	} else {
		toolTracker.setGlobalError('ctx.tools.register 不可用')
		logSafely(ctx.logger, 'warn', 'dsh-memora: ctx.tools.register 不可用，记忆工具未注册')
	}

	ctx.effect(
		() =>
			ctx.systemPrompt.section({
				name: STANDING_SECTION,
				order: STANDING_SECTION_ORDER,
				text: (context) => {
					if (!memoryEnabled()) return ''
					const agent = context?.agent ?? null
					const agentKey = agent !== null && typeof agent === 'object' ? agent : null
					const assembled = assembledFor(agent)
					if (assembled !== undefined && assembled.standing !== null) {
						return assembled.standing
					}
					return agentKey !== null ? standingTextFor(agentKey) : fallbackStandingText
				},
			}),
		'dsh-memora: ' + STANDING_SECTION,
	)

	ctx.effect(
		() =>
			ctx.systemPrompt.section({
				name: MEMORY_DELTA_SECTION,
				order: MEMORY_DELTA_SECTION_ORDER,
				text: (context) => {
					if (!memoryEnabled()) return ''
					const agent = context?.agent ?? null
					if (agent === null || typeof agent !== 'object') return ''
					const sid = typeof agent.session?.id === 'string' ? agent.session.id : ''
					if (sid !== '' && preStepSessions.has(sid)) return ''
					if (!supportsInHistory(agent)) return ''
					const assembled = assembledFor(agent)
					if (assembled === undefined || assembled.delta === null) return ''
					if (sid !== '' && pendingCompactionBridgeBySession.has(sid) && assembled.delta !== '') {
						pendingCompactionBridgeBySession.delete(sid)
					}
					return assembled.delta
				},
			}),
		'dsh-memora: ' + MEMORY_DELTA_SECTION,
	)

	ctx.effect(
		() =>
			ctx.systemPrompt.section({
				name: RECALL_SECTION,
				order: RECALL_SECTION_ORDER,
				text: (context) => {
					if (!memoryEnabled()) return ''
					const agent = context?.agent ?? null
					if (agent === null || typeof agent !== 'object') return ''
					const sessionId = typeof agent.session?.id === 'string' ? agent.session.id : ''
					const turnRecall = sessionId !== '' ? turnRecallBySession.get(sessionId) : undefined
					if (turnRecall?.preStepInjected) return ''
					const assembled = assembledFor(agent)
					if (assembled === undefined || assembled.recall === null) return ''
					const body = assembled.recall
					assembled.recall = null
					if (turnRecall && body !== '' && !turnRecall.sectionConsumed) {
						turnRecall.sectionConsumed = true
						if (Array.isArray(turnRecall.items) && turnRecall.items.length > 0) {
							recordProactiveDelivery(
								{
									channel: 'system_prompt',
									sessionId,
									preset: effectiveRecallPreset(),
									items: turnRecall.items,
								},
								{ home: resolveSoulHome() },
							)
						}
					}
					return body
				},
			}),
		'dsh-memora: ' + RECALL_SECTION,
	)

	if (typeof ctx.inject === 'function') {
		ctx.inject(['connection'], (scope) => {
			if (scope.connection === undefined || typeof scope.connection.fetch?.register !== 'function') return
			try {
				scope.effect(
					() =>
						registerPanel(scope, {
							getStore,
							home: resolveSoulHome(),
							budgetConfig,
							closeStore: () => {
								const current = store
								store = null
								modelFingerprintChecked = false
								if (current !== null) {
									try {
										current.close()
									} catch {
										// Best-effort close before archive replacement.
									}
								}
							},
							reopenStore: () => {
								if (!accepting) return
								store = null
								modelFingerprintChecked = false
								try {
									getStore()
								} catch (error) {
									logSafely(ctx.logger, 'warn', 'dsh-memora: reopen store after archive restore failed: ' + errorForWarning(error))
								}
							},
							resolveSessionCwd,
							embedQuery,
							embedPassages,
							getMinSimilarity: currentMinSimilarity,
							onResumeIndex: () => {
								if (embedder.status().state === EMBED_READY) scheduleEmbedBackfill()
							},
							getSessionRecall,
							getSessionMode,
							setSessionMode,
							onMemoryRetired,
							embeddingStatus: () => {
								embedder.warm()
								return {
									...embedder.status(),
									rebuilding: rebuildState.rebuilding,
									targetModel: rebuildState.targetModel,
									doneCount: rebuildState.doneCount,
									totalCount: rebuildState.totalCount,
									rerank: reranker.status(),
								}
							},
							toolStatus: () => toolTracker.snapshot(),
							onIdentitySaved: () => {
								resetIdentityCache()
								refreshIdentity()
							},
							getLlm: () => resolveLlm(ctx),
							dreamModelCache,
							inFlightByScope: dreamInFlightByScope,
						}),
					'dsh-memora: panel',
				)
			} catch (error) {
				logSafely(ctx.logger, 'warn', 'dsh-memora: 面板路由没有注册上：' + errorForWarning(error))
			}
		})
	}
}

export default { name, inject, Config, apply }
