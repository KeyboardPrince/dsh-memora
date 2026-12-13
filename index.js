/**
 * dsh-memora — host entry.
 *
 * Cross-session persona & memory plugin for DeepSeek Harness:
 * - Four transparent Markdown files under `~/.dsh/mind/`
 *   (`IDENTITY.md`, `SOUL.md`, `MEMORY.md`, `workspaces/<slug>-<key>/MEMORY.md`)
 * - Verbatim raw archive in `mind.db` with FTS5 + local vector hybrid search
 * - Secret-leak guardrail on every write
 * - Workbench panel & sidebar inspector over `/api/dsh-mind/memory`
 * - Five model tools (`mind_identity_write`, `mind_soul_write`,
 *   `mind_global_note_write`, `mind_project_note_write`, `mind_memory_search`)
 *
 * @module dsh-memora
 */

import { existsSync } from 'node:fs'
import { join } from 'node:path'

import { Config } from './src/config.js'
import { migrateLegacySoulDir, resolveSoulDbPath, resolveSoulDir } from './src/db.js'
import { resolveDefineTool } from './src/define-tool.js'
import { stripInjectedBlocks } from './src/echo.js'
import { createEmbedder } from './src/embed.js'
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
	MUSE_PRECEDENCE_TEXT,
	PRECEDENCE_SECTION,
	PRECEDENCE_SECTION_ORDER,
	findProjectRoot,
	findProjectRootOrNull,
	readMuseIdentitySections,
	resetIdentityCache,
	resolveSoulHome,
} from './src/identity.js'
import { createSessionBuffer, isSubagentSession } from './src/ingest.js'
import {
	ensureMuseFiles,
	getStandingSourceStamp,
	listTopicNames,
	readMuseFile,
	renderMuseMemoryStanding,
	resolveMusePaths,
	resolveWorkspaceMemoryLocation,
} from './src/muse-files.js'
import { MUSE_MAINTAIN_NOTICE, recordSecretBlocked } from './src/muse-tools.js'
import { isJunkRaw } from './src/noise.js'
import { readPanelSettings, readPanelSettingsCached, registerPanel } from './src/panel.js'
import {
	RECALL_SECTION,
	RECALL_SECTION_ORDER,
	extractRecallQuery,
	runProactiveRecall,
	shouldProactiveRecall,
} from './src/proactive.js'
import { cleanExpiredRaws, normalizeRawKeepDays } from './src/raw-keep.js'
import { PERSON_SCOPE_KEY, SCOPE_PERSON, SCOPE_PROJECT, scopeForRoot } from './src/scope.js'
import { MIN_REDACTED_KEEP_CHARS, redactSecrets } from './src/secrets.js'
import {
	MEMORY_DELTA_SECTION,
	MEMORY_DELTA_SECTION_ORDER,
	createStandingSnapshotCache,
} from './src/session-cache.js'
import { SecretRefusedError, openStore } from './src/store.js'
import { createToolDigestBuffer } from './src/tool-digest.js'

const defineTool = await resolveDefineTool()

/** Plugin name, matching the package name. */
export const name = 'dsh-memora'

/** Services this plugin reads. */
export const inject = ['systemPrompt', 'workingDirectory', 'tools']

/** Prompt section carrying standing MEMORY.md content. */
export const STANDING_SECTION = 'soul:standing'
export const STANDING_SECTION_ORDER = 128

/** Max unembedded raw fragments backfilled per pass. */
export const EMBED_BACKFILL_LIMIT = 200
export const EMBED_BACKFILL_SLICE = 32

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

	const safePanelSettings = () => {
		try {
			return readPanelSettingsCached()
		} catch {
			return null
		}
	}

	const memoryEnabled = () => {
		try {
			return readPanelSettingsCached().enabled !== false
		} catch {
			return false
		}
	}

	const rawSlimEnabled = () => {
		const panel = safePanelSettings()
		return panel ? panel.rawSlim !== false : true
	}

	const proactiveRecallEnabled = () => {
		const panel = safePanelSettings()
		return panel ? panel.proactiveRecall !== false : true
	}

	const effectiveRawKeepDays = () => {
		const panel = safePanelSettings()
		return normalizeRawKeepDays(panel?.rawKeepDays)
	}

	const effectiveTrashDays = () => {
		const panel = safePanelSettings()
		return Number.isInteger(panel?.trashDays) && panel.trashDays >= 0 ? panel.trashDays : 30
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
		return typeof headerCwd === 'string' && headerCwd !== '' ? headerCwd : undefined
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
		onUnavailable: (message) => logSafely(ctx.logger, 'warn', 'dsh-memora: 向量路未启用：' + message),
	})

	// One timeout-guarded query embedder for both the model tools and the
	// workbench search; uses asymmetric BGE query mode + LRU cache and answers
	// `null` whenever the vector leg is not ready.
	const embedQuery = async (text) => {
		try {
			const vectors = await embedder.embed([text], { waitMs: 500, mode: 'query' })
			return vectors?.[0] ?? null
		} catch {
			return null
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
			embedder.close()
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
		try {
			cleanExpiredRaws(opened, { days: effectiveRawKeepDays() })
		} catch (error) {
			logSafely(ctx.logger, 'warn', 'dsh-memora: clean expired raws failed: ' + errorForWarning(error))
		}
		try {
			const trashDays = effectiveTrashDays()
			if (trashDays > 0) {
				opened.purgeDeletedRaws({ olderThanMs: trashDays * DAY_MS })
			}
		} catch (error) {
			logSafely(ctx.logger, 'warn', 'dsh-memora: purge trash failed: ' + errorForWarning(error))
		}
	}

	const getStore = () => {
		if (store !== null) return store
		const opened = openStore(resolveSoulDbPath())
		store = opened
		ctx.effect(() => {
			return () => {
				if (store === opened) store = null
				try {
					opened.close()
				} catch {
					// Best-effort close.
				}
			}
		}, 'dsh-soul: memory store')
		runStoreHousekeeping(opened)
		return opened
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
						if (!accepting || store === null) break
						let embeddedThisPass = 0
						let hitLimit = false

						const rows = store.listRawWithoutEmbedding({ limit: EMBED_BACKFILL_LIMIT })
						if (rows.length >= EMBED_BACKFILL_LIMIT) hitLimit = true
						for (let i = 0; i < rows.length; i += EMBED_BACKFILL_SLICE) {
							if (!accepting || store === null) break
							const slice = rows.slice(i, i + EMBED_BACKFILL_SLICE)
							const vectors = await embedder.embed(slice.map((row) => row.text), { mode: 'passage' })
							if (!Array.isArray(vectors)) {
								embeddedThisPass = 0
								break
							}
							const pairs = []
							for (let j = 0; j < slice.length; j += 1) {
								if (vectors[j]) pairs.push({ id: slice[j].id, vector: vectors[j] })
							}
							if (pairs.length > 0 && store !== null) {
								try {
									embeddedThisPass += store.setRawEmbeddingsBatch(pairs)
								} catch {
									// Ignore batch write failure.
								}
							}
						}

						// Also backfill semantic chunks for long raw fragments (> 420 chars).
						if (accepting && store !== null && typeof store.listRawChunksWithoutEmbedding === 'function') {
							const chunks = store.listRawChunksWithoutEmbedding({ limit: EMBED_BACKFILL_LIMIT })
							if (chunks.length >= EMBED_BACKFILL_LIMIT) hitLimit = true
							for (let i = 0; i < chunks.length; i += EMBED_BACKFILL_SLICE) {
								if (!accepting || store === null) break
								const slice = chunks.slice(i, i + EMBED_BACKFILL_SLICE)
								const vectors = await embedder.embed(slice.map((row) => row.text), { mode: 'passage' })
								if (!Array.isArray(vectors)) break
								const pairs = []
								for (let j = 0; j < slice.length; j += 1) {
									if (vectors[j]) pairs.push({ id: slice[j].id, vector: vectors[j] })
								}
								if (pairs.length > 0 && store !== null) {
									try {
										embeddedThisPass += store.setRawChunkEmbeddingsBatch(pairs)
									} catch {
										// Ignore chunk batch write failure.
									}
								}
							}
						}

						// Continue draining if there may be more rows/chunks past EMBED_BACKFILL_LIMIT.
						if (hitLimit && embeddedThisPass > 0 && accepting) {
							embedBackfillPending = true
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

	let sections = { head: '', tail: '' }
	// Per-agent assembled blocks. A single shared slot let one session overwrite
	// another while the first was suspended on `await embedder.embed(...)`.
	const assembledByAgent = new WeakMap()
	// The host may hand the section callbacks a fresh `agent` wrapper for the same
	// session, so the very same record is also reachable by session id.
	const assembledBySession = new Map()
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
	// it was rendered from. An unchanged fingerprint means the whole block —
	// reading, listing, rendering, diffing — can be skipped.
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

	const standingSnapshotFor = (agent) => {
		if (!memoryEnabled()) {
			return { standing: '', delta: '' }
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
				return { standing: cached.standing, delta: cached.delta }
			}
			const paths = resolveMusePaths(home)
			const globalFile = readMuseFile(paths.globalMemory)
			let workspaceMemory = ''
			let workspaceName = ''
			let workspaceTopics = []
			if (typeof projectRoot === 'string' && projectRoot !== '') {
				const loc = resolveWorkspaceMemoryLocation(home, { projectRoot })
				if (loc !== null) {
					const wsFile = readMuseFile(loc.path)
					if (wsFile.exists) {
						workspaceMemory = wsFile.content
						workspaceName = loc.workspaceName
					}
					workspaceTopics = listTopicNames(home, { scopeKey: loc.scopeKey })
				}
			}
			const globalTopics = listTopicNames(home)
			const globalMemory = globalFile.exists ? globalFile.content : ''
			const rendered = renderMuseMemoryStanding({
				globalMemory,
				workspaceMemory,
				workspaceName,
				globalTopics,
				workspaceTopics,
			})
			const resolved = standingSnapshots.resolve(session?.id, {
				standingText: rendered,
				globalMemory,
				workspaceMemory,
				workspaceName,
				globalTopics,
				workspaceTopics,
			})
			const answer = { standing: resolved.standing, delta: resolved.delta }
			if (sessionId !== '') rememberStandingStamp(sessionId, { stamp, ...answer })
			return answer
		} catch (error) {
			logSafely(ctx.logger, 'warn', 'dsh-memora: standing memory block failed: ' + errorForWarning(error))
			return { standing: '', delta: '' }
		}
	}

	const standingTextFor = (agent) => standingSnapshotFor(agent).standing

	const buffer = createSessionBuffer()
	const toolDigests = createToolDigestBuffer()

	const ingestTurn = (session, fragments) => {
		if (!Array.isArray(fragments) || fragments.length === 0) return
		const opened = getStore()
		const root = projectRootForSession(session)
		const scope = root ? scopeForRoot(root) : { kind: SCOPE_PERSON, key: PERSON_SCOPE_KEY }
		const slim = rawSlimEnabled()
		const learned = slim ? opened.learnedNoiseTokens() : null
		const lastSeq = opened.latestRawSeq(session?.id)

		const prepared = []
		for (const frag of fragments) {
			if (lastSeq !== null && Number.isFinite(frag.seq) && frag.seq <= lastSeq) continue
			const cleaned = stripInjectedBlocks(frag.text)
			if (typeof cleaned !== 'string' || cleaned.trim() === '') continue
			prepared.push({ ...frag, text: cleaned })
		}

		let toWrite = prepared
		if (slim && prepared.length > 0) {
			// Collapse intermediate assistant progress chatter within a turn:
			// keep only the final assistant message in each contiguous assistant run.
			const collapsed = []
			for (let i = 0; i < prepared.length; i += 1) {
				const cur = prepared[i]
				if (cur.role === 'assistant' && i + 1 < prepared.length && prepared[i + 1].role === 'assistant') {
					continue
				}
				if (cur.role === 'user' && (isJunkRaw(cur.text) || (learned && learned.has(cur.text.trim().toLowerCase())))) {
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
		} catch (error) {
			logSafely(ctx.logger, 'warn', 'dsh-memora: standing refresh failed: ' + errorForWarning(error))
			nextStanding = ''
			nextDelta = ''
		}
		let nextRecall = ''
		try {
			const session = agent?.session
			const sessionId = session?.id
			if (memoryEnabled() && proactiveRecallEnabled() && typeof sessionId === 'string' && sessionId !== '') {
				const prompt = buffer.latestPrompt(sessionId)
				if (shouldProactiveRecall(prompt)) {
					turnCounter += 1
					const turnId = buffer.beginTurn(sessionId, 't_' + turnCounter)
					const home = resolveSoulHome()
					const root = projectRootForSession(session)
					const scope = root ? scopeForRoot(root) : undefined
					const opened = existsSync(resolveSoulDbPath()) ? getStore() : null
					let queryVector = null
					let preExtractedQuery
					if (opened !== null && embedder.status().state === 'ready') {
						const q = extractRecallQuery(prompt)
						if (q !== '') {
							preExtractedQuery = q
							const vecs = await embedder.embed([q], { waitMs: 120, mode: 'query' }).catch(() => null)
							queryVector = vecs?.[0] ?? null
						}
					}
					const recalled = runProactiveRecall({
						store: opened,
						home,
						prompt,
						scope,
						queryVector,
						preExtractedQuery,
						buffer,
						sessionId,
						turnId,
					})
					nextRecall = recalled.block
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
				while (assembledBySession.size > ASSEMBLED_SESSION_MAX) {
					const oldest = assembledBySession.keys().next().value
					if (oldest === undefined) break
					assembledBySession.delete(oldest)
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
			if (isSubagentSession(session)) return
			if (
				event?.type === 'session/compacted' ||
				event?.type === 'compact/done' ||
				event?.type === 'context/compacted'
			) {
				standingSnapshots.invalidate(session?.id)
				standingStampCache.delete(session?.id)
				buffer.clearInjectedRefs(session?.id)
				return
			}
			const enabled = memoryEnabled()
			if (!enabled) {
				buffer.clear(session?.id)
				toolDigests.clear(session?.id)
				return
			}
			buffer.record(session, event)
			toolDigests.record(session?.id, event)
			if (event?.type === 'turn/end') {
				const fragments = buffer.pending(session?.id)
				buffer.clear(session?.id)
				if (fragments.length > 0) ingestTurn(session, fragments)
				const digest = toolDigests.drain(session?.id)
				if (digest !== null) {
					try {
						const opened = getStore()
						const root = projectRootForSession(session)
						const scope = root ? scopeForRoot(root) : { kind: SCOPE_PERSON, key: PERSON_SCOPE_KEY }
						opened.insertToolDigest({
							sessionId: session?.id ?? null,
							seq: digest.seq,
							ts: digest.ts,
							scopeKind: scope.kind,
							scopeKey: scope.key,
							summary: digest.summary,
							entities: digest.entities,
						})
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
				text: () => sections.head,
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
				name: IDENTITY_TAIL_SECTION,
				order: IDENTITY_TAIL_SECTION_ORDER,
				text: () => sections.tail,
			}),
		'dsh-memora: ' + IDENTITY_TAIL_SECTION,
	)

	const modelToolRegistrations = createModelToolRegistrations({
		defineTool,
		memoryEnabled,
		projectRootForSession,
		getStore,
		embedQuery,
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
					let body
					if (assembled !== undefined && assembled.standing !== null) {
						body = assembled.standing
						assembled.standing = null
					} else {
						body = agentKey !== null ? standingTextFor(agentKey) : fallbackStandingText
					}
					const toolsLive = toolTracker.isLiveFor(agent)
					const notice = toolsLive ? MUSE_MAINTAIN_NOTICE : ''
					if (body && notice) return body + '\n\n' + notice
					return body || notice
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
					const assembled = assembledFor(agent)
					if (assembled === undefined || assembled.delta === null) return ''
					const body = assembled.delta
					assembled.delta = null
					return body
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
					if (!memoryEnabled() || !proactiveRecallEnabled()) return ''
					const agent = context?.agent ?? null
					if (agent === null || typeof agent !== 'object') return ''
					const assembled = assembledFor(agent)
					if (assembled === undefined || assembled.recall === null) return ''
					const body = assembled.recall
					assembled.recall = null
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
							resolveSessionCwd,
							embedQuery,
							embeddingStatus: () => {
								embedder.warm()
								return embedder.status()
							},
							toolStatus: () => toolTracker.snapshot(),
							onIdentitySaved: () => {
								resetIdentityCache()
								refreshIdentity()
							},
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
