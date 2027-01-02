/** Vector index backfill, incremental aux sync, and model-fingerprint staging migration. */

import { createHash } from 'node:crypto'

import { buildModelFingerprint } from './embed-protocol.js'
import { resolveSoulHome } from './identity.js'
import { buildTopicAuxChunks, listTopicMemories, listWorkspaceTopicScopes } from './muse-files.js'
import { PERSON_SCOPE_KEY, SCOPE_PERSON, SCOPE_PROJECT } from './scope.js'

const EMBED_BACKFILL_SLICE = 32
const EMBED_BACKFILL_LIMIT = 200
const AUX_PAGE_SIZE = Math.max(200, EMBED_BACKFILL_LIMIT * 4)
const STAGING_MAX_FAILURES = 5

const sha1Hash = (text) => createHash('sha1').update(String(text ?? '')).digest('hex').slice(0, 16)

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

function warnSafely(logger, message) {
	if (typeof logger?.warn !== 'function') return
	try {
		logger.warn(message)
	} catch {
		// Best-effort logging.
	}
}

function isValidVector(vec) {
	if (!Array.isArray(vec) && !ArrayBuffer.isView(vec)) return false
	if (!Number.isInteger(vec.length) || vec.length === 0) return false
	let sumSq = 0
	for (let i = 0; i < vec.length; i += 1) {
		const v = vec[i]
		if (!Number.isFinite(v)) return false
		sumSq += v * v
	}
	return sumSq > 0
}

/**
 * Deep module owning vector index lifecycle (staging migration, raw/chunk backfill,
 * incremental aux vectors, and orphan topic vector pruning).
 *
 * Internal seams: `deps.embedder` (production embedder or test fake adapter),
 * `deps.getStore()` / `deps.resolveHome()`, and optional `deps.topicSource`
 * (`{ listTopicMemories, listWorkspaceTopicScopes }`, defaulting to muse-files).
 * Staging enumeration is strict: any source read error or embed failure aborts
 * before `commitVecStaging` so partial staging never wipes main/aux vectors.
 */
export function createVectorLifecycle(deps) {
	const getStore = deps.getStore
	const embedder = deps.embedder
	const resolveHome = typeof deps.resolveHome === 'function' ? deps.resolveHome : resolveSoulHome
	const logger = deps.logger ?? null
	const clock = typeof deps.now === 'function' ? deps.now : Date.now
	const topicSource = deps.topicSource ?? { listTopicMemories, listWorkspaceTopicScopes }

	let disposed = false
	let modelFingerprintChecked = false
	let stagingFailureCount = 0
	let running = false
	let pending = false
	let passQueue = Promise.resolve()

	const progress = {
		rebuilding: false,
		targetModel: null,
		targetProfileKey: null,
		targetFp: null,
		doneCount: 0,
		totalCount: 0,
	}

	const warn = (message) => warnSafely(logger, message)

	const resetProgress = () => {
		progress.rebuilding = false
		progress.targetModel = null
		progress.targetProfileKey = null
		progress.targetFp = null
		progress.doneCount = 0
		progress.totalCount = 0
	}

	// Shared canonical text / hashSource builders for staging and incremental sync.
	const factAuxItem = (f) => ({
		refId: f.id,
		scopeKind: f.scopeKind ?? SCOPE_PERSON,
		scopeKey: f.scopeKey ?? PERSON_SCOPE_KEY,
		text: f.summary,
		textHash: sha1Hash(f.summary),
		ts: f.ts,
	})

	const digestAuxItem = (d) => {
		const text = [d.taskHint, d.summary].filter(Boolean).join(' · ')
		return {
			refId: d.id,
			scopeKind: d.scopeKind ?? SCOPE_PERSON,
			scopeKey: d.scopeKey ?? PERSON_SCOPE_KEY,
			text,
			textHash: sha1Hash(text),
			ts: d.ts,
		}
	}

	const topicChunkItem = (chunk, scopeKind, scopeKey) => ({
		refId: chunk.refId,
		scopeKind,
		scopeKey,
		text: chunk.embedText,
		textHash: sha1Hash(chunk.hashSource),
		ts: chunk.ts,
	})

	const buildTopicChunksForScope = (home, scopeKind, scopeKey) => {
		const topics =
				scopeKind === SCOPE_PERSON
					? topicSource.listTopicMemories(home)
					: topicSource.listTopicMemories(home, { scopeKey })
		const items = []
		for (const t of topics) {
			const chunks = buildTopicAuxChunks({
				topic: t.topic,
				content: t.content,
				scopeKind,
				scopeKey,
				updatedAt: t.updatedAt,
			})
			for (const chunk of chunks) items.push(topicChunkItem(chunk, scopeKind, scopeKey))
		}
		return items
	}

	const runStagingMigration = async (opened, targetFp, profile) => {
		const canContinue = () =>
				!disposed && getStore() === opened && progress.rebuilding && progress.targetFp === targetFp
		try {
			const previousTarget = opened.getEmbedTargetFingerprint()
			if (previousTarget && previousTarget !== targetFp) opened.clearVecStaging()
			opened.setEmbedTargetFingerprint(targetFp)

			progress.rebuilding = true
			progress.targetModel = profile.modelId
			progress.targetProfileKey = profile.key
			progress.targetFp = targetFp
			progress.doneCount = opened.countVecStaging()

			const stagedRaws = opened.listStagedIds('raw')
			const stagedChunks = opened.listStagedIds('chunk')
			const stagedFacts = opened.listStagedIds('fact')
			const stagedDigests = opened.listStagedIds('digest')
			const stagedTopics = opened.listStagedIds('topic')

			// Strictly enumerate all 5 source groups first. NO catch-and-skip here:
			// omitting a failed source would let commitVecStaging wipe its vectors.
			const home = resolveHome()
			const rawRows = []
			for (const r of opened.listStagingRawTargets()) {
				if (!r?.id || !r?.text || stagedRaws.has(r.id)) continue
				rawRows.push({ refId: r.id, text: r.text, ts: r.ts, scopeKind: r.scopeKind, scopeKey: r.scopeKey })
			}
			const chunkRows = []
			for (const c of opened.listStagingChunkTargets()) {
				if (!c?.id || !c?.text || stagedChunks.has(c.id)) continue
				chunkRows.push({ refId: c.id, text: c.text, ts: c.ts, scopeKind: c.scopeKind, scopeKey: c.scopeKey })
			}
			const factRows = []
			for (const f of opened.listFactAuxRows()) {
				if (!f?.id || !f?.summary || stagedFacts.has(f.id)) continue
				factRows.push(factAuxItem(f))
			}
			const digestRows = []
			for (const d of opened.listAuxDigestRows()) {
				if (!d?.id || !d?.summary || stagedDigests.has(d.id)) continue
				digestRows.push(digestAuxItem(d))
			}
			const topicRows = []
			for (const item of buildTopicChunksForScope(home, SCOPE_PERSON, PERSON_SCOPE_KEY)) {
				if (!stagedTopics.has(item.refId)) topicRows.push(item)
			}
			for (const ws of topicSource.listWorkspaceTopicScopes(home)) {
				for (const item of buildTopicChunksForScope(home, SCOPE_PROJECT, ws.scopeKey)) {
					if (!stagedTopics.has(item.refId)) topicRows.push(item)
				}
			}

			if (!canContinue()) throw new Error('staging migration cancelled before embedding')
			progress.totalCount = rawRows.length + chunkRows.length + factRows.length + digestRows.length + topicRows.length

			const flushStagingSlice = async (items, kind) => {
				for (let i = 0; i < items.length; i += EMBED_BACKFILL_SLICE) {
					if (!canContinue()) throw new Error('staging migration cancelled')
					const slice = items.slice(i, i + EMBED_BACKFILL_SLICE)
					const vectors = await embedder.embed(slice.map((it) => it.text), { mode: 'passage' })
					if (!canContinue()) throw new Error('staging migration cancelled')
					if (!Array.isArray(vectors) || vectors.length !== slice.length) {
						throw new Error('staging embed batch failed for ' + kind)
					}
					const batch = []
					for (let j = 0; j < slice.length; j += 1) {
						const vec = vectors[j]
						if (!isValidVector(vec)) throw new Error('staging embed batch returned invalid vector for ' + kind)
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
					if (batch.length > 0) progress.doneCount += opened.upsertVecStagingBatch(batch)
				}
			}

			await flushStagingSlice(rawRows, 'raw')
			await flushStagingSlice(chunkRows, 'chunk')
			await flushStagingSlice(factRows, 'fact')
			await flushStagingSlice(digestRows, 'digest')
			await flushStagingSlice(topicRows, 'topic')

			// Commit atomically only after every group is enumerated and staged.
			if (!canContinue()) throw new Error('staging migration cancelled before commit')
			opened.commitVecStaging(targetFp)
			resetProgress()
			stagingFailureCount = 0
			modelFingerprintChecked = true
			return { ok: true }
		} catch (error) {
			resetProgress()
			stagingFailureCount += 1
			if (stagingFailureCount >= STAGING_MAX_FAILURES) {
				try { opened.setEmbedTargetFingerprint('') } catch {}
				modelFingerprintChecked = true
			}
			warn('dsh-memora: vec_staging 平滑迁移失败：' + errorForWarning(error))
			return { ok: false }
		}
	}

	const checkModelFingerprint = async (opened) => {
		if (modelFingerprintChecked || disposed || opened === null) return { ok: true, migrated: false, migrationAttempted: false }
		const probe = await embedder.embed(['dsh-memora'], { mode: 'passage' }).catch(() => null)
		if (disposed || getStore() !== opened) return { ok: false, migrated: false, migrationAttempted: false }
		if (!Array.isArray(probe) || !probe[0] || !probe[0].length) {
			return { ok: false, migrated: false, migrationAttempted: false, probeFailed: true }
		}
		const profile = embedder.profile()
		const currentFp = buildModelFingerprint(profile, probe[0].length)
		const storedFp = opened.getModelFingerprint()
		if (!storedFp) {
			opened.setModelFingerprint(currentFp)
			resetProgress()
			stagingFailureCount = 0
			modelFingerprintChecked = true
			return { ok: true, migrated: false, migrationAttempted: false }
		}
		if (storedFp !== currentFp) {
			warn(
				'dsh-memora: 向量模型指纹变更（' + storedFp + ' -> ' + currentFp + '），正在后台写入 vec_staging 平滑重建',
			)
			const res = await runStagingMigration(opened, currentFp, profile)
			return { ok: res.ok, migrated: res.ok, migrationAttempted: true }
		}
		resetProgress()
		stagingFailureCount = 0
		modelFingerprintChecked = true
		return { ok: true, migrated: false, migrationAttempted: false }
	}

	const syncAuxEmbeddings = async (opened) => {
		const canContinue = () => !disposed && getStore() === opened
		if (!canContinue()) return 0
		let indexed = 0

		const enqueueAux = (pendingList, refType, item) => {
			let meta = null
			try {
				meta = opened.getAuxEmbeddingMeta(refType, item.refId)
			} catch {
				return
			}
			if (meta && meta.textHash === item.textHash) return
			pendingList.push({ ...item, refType })
		}

		const flushPending = async (pendingList) => {
			let written = 0
			for (let i = 0; i < pendingList.length; i += EMBED_BACKFILL_SLICE) {
				if (!canContinue()) break
				const slice = pendingList.slice(i, i + EMBED_BACKFILL_SLICE)
				const vectors = await embedder.embed(slice.map((item) => item.text), { mode: 'passage' }).catch(() => null)
				if (!Array.isArray(vectors) || !canContinue()) break
				for (let j = 0; j < slice.length; j += 1) {
					if (!isValidVector(vectors[j]) || !canContinue()) continue
					try {
						opened.upsertAuxEmbedding({
							refType: slice[j].refType,
							refId: slice[j].refId,
							scopeKind: slice[j].scopeKind,
							scopeKey: slice[j].scopeKey,
							textHash: slice[j].textHash,
							embedding: vectors[j],
							ts: Number.isFinite(slice[j].ts) ? slice[j].ts : clock(),
						})
						written += 1
					} catch {
						// Ignore individual aux upsert failure.
					}
				}
			}
			return written
		}

		const pageSize = AUX_PAGE_SIZE
		let factCursor = 0
		for (;;) {
			if (!canContinue()) break
			let rows = []
			try {
				rows = opened.listFactAuxRows({ afterRowid: factCursor, limit: pageSize })
			} catch {
				break
			}
			if (rows.length === 0) break
			factCursor = Number(rows[rows.length - 1].rowid)
			const pendingFacts = []
			for (const f of rows) {
				if (!f?.id || !f?.summary) continue
				enqueueAux(pendingFacts, 'fact', factAuxItem(f))
			}
			indexed += await flushPending(pendingFacts)
			if (rows.length < pageSize) break
		}

		let digestCursor = 0
		for (;;) {
			if (!canContinue()) break
			let rows = []
			try {
				rows = opened.listAuxDigestRows({ afterRowid: digestCursor, limit: pageSize })
			} catch {
				break
			}
			if (rows.length === 0) break
			digestCursor = Number(rows[rows.length - 1].rowid)
			const pendingDigests = []
			for (const d of rows) {
				if (!d?.id || !d?.summary) continue
				enqueueAux(pendingDigests, 'digest', digestAuxItem(d))
			}
			indexed += await flushPending(pendingDigests)
			if (rows.length < pageSize) break
		}

		const topicPending = []
		const validTopicRefIds = new Set()
		const scannedTopicScopes = []
		const home = resolveHome()
		const scanTopics = (scopeKind, scopeKey) => {
			try {
				for (const item of buildTopicChunksForScope(home, scopeKind, scopeKey)) {
					validTopicRefIds.add(item.refId)
					enqueueAux(topicPending, 'topic', item)
				}
				scannedTopicScopes.push({ scopeKind, scopeKey })
			} catch {
				// Skip unreadable scope so its existing topic vectors are never wiped.
			}
		}
		scanTopics(SCOPE_PERSON, PERSON_SCOPE_KEY)
		const projectScopeKeys = new Set()
		try {
			for (const ws of topicSource.listWorkspaceTopicScopes(home)) {
				if (typeof ws?.scopeKey === 'string' && ws.scopeKey !== '') projectScopeKeys.add(ws.scopeKey)
			}
		} catch {
			// Best-effort workspace scope listing.
		}
		try {
			for (const scopeKey of opened.listAuxTopicScopeKeys()) {
				if (typeof scopeKey === 'string' && scopeKey !== '') projectScopeKeys.add(scopeKey)
			}
		} catch {
			// Best-effort discovery of scopes whose last topic file was deleted externally.
		}
		for (const scopeKey of projectScopeKeys) scanTopics(SCOPE_PROJECT, scopeKey)

		indexed += await flushPending(topicPending)
		if (scannedTopicScopes.length > 0 && canContinue()) {
			try {
				opened.pruneTopicAuxEmbeddings(validTopicRefIds, { scopes: scannedTopicScopes })
			} catch {
				// Best-effort orphan topic section vector cleanup.
			}
		}
		return indexed
	}

	const runBackfillPass = async (opened) => {
		const canContinue = () => !disposed && getStore() === opened && !progress.rebuilding
		let indexed = 0
		let hitLimit = false
		let hadBackfillFailure = false

		const backfillRows = async (rows, writeBatch, resetOnAbort) => {
			let embeddedThisPass = 0
			if (rows.length >= EMBED_BACKFILL_LIMIT) hitLimit = true
			for (let i = 0; i < rows.length; i += EMBED_BACKFILL_SLICE) {
				if (!canContinue()) {
					hadBackfillFailure = true
					break
				}
				const slice = rows.slice(i, i + EMBED_BACKFILL_SLICE)
				const vectors = await embedder.embed(slice.map((row) => row.text), { mode: 'passage' }).catch(() => null)
				if (!Array.isArray(vectors)) {
					hadBackfillFailure = true
					if (resetOnAbort) {
						embeddedThisPass = 0
						indexed = 0
					}
					break
				}
				const pairs = []
				for (let j = 0; j < slice.length; j += 1) {
					if (isValidVector(vectors[j])) pairs.push({ id: slice[j].id, vector: vectors[j] })
					else hadBackfillFailure = true
				}
				if (pairs.length > 0 && canContinue()) {
					try {
						const written = writeBatch(pairs)
						embeddedThisPass += written
						indexed += written
					} catch {
						hadBackfillFailure = true
					}
				}
			}
		}

		const fullRebuild = opened.isFullEmbedRebuildPending() === true
		const backfillOpts = { limit: EMBED_BACKFILL_LIMIT, coldDays: 0 }

		await backfillRows(opened.listRawWithoutEmbedding(backfillOpts), (pairs) => opened.setRawEmbeddingsBatch(pairs), true)
		if (canContinue()) {
			await backfillRows(
				opened.listRawChunksWithoutEmbedding(backfillOpts),
				(pairs) => opened.setRawChunkEmbeddingsBatch(pairs),
				false,
			)
		}
		if (canContinue()) indexed += await syncAuxEmbeddings(opened)

		let shouldDrain = false
		if (hitLimit && indexed > 0 && canContinue()) {
			shouldDrain = true
		} else if (fullRebuild && !hitLimit && !hadBackfillFailure && canContinue()) {
			try {
				const remainingRaw = opened.listRawWithoutEmbedding({ limit: 1, coldDays: 0 }).length
				const remainingChunks = opened.listRawChunksWithoutEmbedding({ limit: 1, coldDays: 0 }).length
				if (remainingRaw === 0 && remainingChunks === 0) opened.setFullEmbedRebuildPending(false)
			} catch {
				// Best-effort clear of rebuild flag.
			}
		}
		return { indexed, shouldDrain }
	}

	const runOnePass = async () => {
		const opened = getStore()
		if (disposed || opened === null) return { ok: false, rebuilding: false, indexed: 0, migrated: false }
		try {
			const fp = await checkModelFingerprint(opened)
			if (disposed || getStore() !== opened || progress.rebuilding) {
				return { ok: false, rebuilding: progress.rebuilding, indexed: 0, migrated: fp.migrated }
			}
			if (fp.migrationAttempted && !fp.ok) {
				return { ok: false, rebuilding: progress.rebuilding, indexed: 0, migrated: false }
			}
			const backfill = await runBackfillPass(opened)
			return {
				ok: !disposed && getStore() === opened,
				rebuilding: progress.rebuilding,
				indexed: backfill.indexed,
				migrated: fp.migrated,
				shouldDrain: backfill.shouldDrain,
			}
		} catch (error) {
			warn('dsh-memora: embedding backfill failed: ' + errorForWarning(error))
			return { ok: false, rebuilding: progress.rebuilding, indexed: 0, migrated: false }
		}
	}

	const enqueuePass = (fn) => {
		const next = passQueue.then(fn, fn)
		passQueue = next.then(() => undefined, () => undefined)
		return next
	}

	const schedule = () => {
		if (disposed) return
		if (running) {
			pending = true
			return
		}
		running = true
		void (async () => {
			try {
				do {
					pending = false
					const res = await enqueuePass(runOnePass)
					if (res?.shouldDrain && !disposed) pending = true
				} while (pending && !disposed)
			} catch (error) {
				warn('dsh-memora: embedding backfill failed: ' + errorForWarning(error))
			} finally {
				running = false
			}
		})()
	}

	const runOnce = async () => {
		if (disposed) return { ok: false, rebuilding: false, indexed: 0, migrated: false }
		return enqueuePass(runOnePass)
	}

	const status = () => ({
		rebuilding: progress.rebuilding,
		targetModel: progress.targetModel,
		targetProfileKey: progress.targetProfileKey,
		targetFp: progress.targetFp,
		doneCount: progress.doneCount,
		totalCount: progress.totalCount,
	})

	const isRebuilding = () => progress.rebuilding === true

	const resetModelCheck = () => {
		modelFingerprintChecked = false
		stagingFailureCount = 0
		resetProgress()
	}

	const pruneOrphanTopics = () => {
		const opened = getStore()
		if (disposed || opened === null) return 0
		const home = resolveHome()
		const validTopicRefIds = new Set()
		const scannedScopes = []
		const scanTopicScope = (scopeKind, scopeKey) => {
			try {
				for (const item of buildTopicChunksForScope(home, scopeKind, scopeKey)) {
					validTopicRefIds.add(item.refId)
				}
				scannedScopes.push({ scopeKind, scopeKey })
			} catch {
				// Skip unreadable scope so its existing topic vectors are never wiped.
			}
		}
		scanTopicScope(SCOPE_PERSON, PERSON_SCOPE_KEY)
		const projectScopeKeys = new Set()
		try {
			for (const ws of topicSource.listWorkspaceTopicScopes(home)) {
				if (typeof ws?.scopeKey === 'string' && ws.scopeKey !== '') projectScopeKeys.add(ws.scopeKey)
			}
		} catch {
			// Continue with scope keys discovered from aux_vec.
		}
		try {
			for (const scopeKey of opened.listAuxTopicScopeKeys()) {
				if (typeof scopeKey === 'string' && scopeKey !== '') projectScopeKeys.add(scopeKey)
			}
		} catch {
			// Best-effort discovery of scopes whose last topic file was deleted externally.
		}
		for (const scopeKey of projectScopeKeys) scanTopicScope(SCOPE_PROJECT, scopeKey)
		if (scannedScopes.length === 0) return 0
		try {
			return opened.pruneTopicAuxEmbeddings(validTopicRefIds, { scopes: scannedScopes })
		} catch {
			return 0
		}
	}

	const dispose = () => {
		disposed = true
		pending = false
		resetProgress()
	}

	return {
		schedule,
		runOnce,
		status,
		isRebuilding,
		resetModelCheck,
		resetProgress,
		pruneOrphanTopics,
		dispose,
	}
}
