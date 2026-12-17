/**
 * High-speed in-memory contiguous flat vector index for `mind.db`.
 *
 * Why this exists:
 * 1. The legacy JS fallback capped vector search at `MAX_VECTOR_SCAN = 2000`,
 *    making every raw older than 2,000 rows completely invisible to semantic
 *    search, while copying and recomputing norms/sqrt on every single query.
 * 2. Even with `sqlite-vec`, scanning `raw` without a `vec0` index pulled full
 *    text + 2KB BLOB rows out of SQLite pages on every query.
 *
 * This module maintains a lazily-loaded, incrementally-updated Structure-of-Arrays
 * (SoA) flat index per open store, in one of two exact modes:
 * - `float-flat` (under 2,048 slots, or vectors narrower than 32 dims): a
 *   pre-normalized contiguous `Float32Array` arena answers every query with a
 *   pure dot-product scan — no per-query BLOB reads, no allocations, no
 *   `Math.sqrt`.
 * - `int8-flat` (2,048 slots and 32 dims or more): the float arena is released
 *   (a 512-dim corpus drops from 4 bytes to 1 byte per component), a single
 *   `Int8Array` mirror ranks the corpus, and the Top-48 candidates are re-ranked
 *   with their exact Float32 vectors read back from SQLite. The ranking is the
 *   same float math as before — the int8 mirror only chooses which rows are
 *   worth reading.
 *
 * Integer-interned `scopeId`, byte `roleId`, and `Float64Array` `ts` let scope,
 * time (`since` / `days`), and speaker pre-filtering execute as primitive CPU
 * comparisons inside the scan loop. Full corpus coverage (no 2,000-row cliff)
 * at < 3ms per 10,000–50,000 rows.
 *
 * @module @local/dsh-mind/vec-index
 */

import { normalizeVector } from './vector.js'
import { decodeVector } from './vector-codec.js'
import { readVecCache, writeVecCache } from './vec-cache-file.js'

const INITIAL_CAPACITY = 256
const QUANTIZE_MIN_DIM = 32
const QUANTIZE_MIN_ROWS = 2048
const COARSE_TOP_MULT = 6
const COARSE_TOP_MIN = 48

/** A slot holding a whole `raw` fragment's vector. */
const SLOT_KIND_RAW = 0
/** A slot holding one `raw_chunk` slice's vector, ranked under its parent. */
const SLOT_KIND_CHUNK = 1

function roleCodeOf(role) {
	if (role === 'user') return 1
	if (role === 'assistant') return 2
	return 0
}

function scopeKeyStr(scopeKind, scopeKey) {
	return (scopeKind ?? 'person') + ':' + (scopeKey ?? '')
}

function decodeNormalized(blob) {
	const floats = decodeVector(blob)
	return floats === null ? null : normalizeVector(floats)
}

/**
 * Create a lazily-loaded contiguous vector index backed by one store's `raw` table.
 *
 * @param db - open `node:sqlite` handle.
 * @param options - `{ cachePath?: string }`; the `mind.vec.bin` snapshot path.
 * @returns flat vector index handle.
 */
export function createFlatVectorIndex(db, options = {}) {
	const cachePath = typeof options.cachePath === 'string' && options.cachePath !== '' ? options.cachePath : null
	let loaded = false
	let cacheLoaded = false
	let dim = 0
	let count = 0
	let capacity = 0

	let arena = null
	let qArena = null
	/** True once the float arena has been dropped for the int8 mirror. */
	let int8Only = false
	let parentIds = []
	let slotKeys = []
	let slotKinds = new Uint8Array(0)
	let ts = new Float64Array(0)
	let scopeIds = new Int32Array(0)
	let roleIds = new Uint8Array(0)
	let alive = new Uint8Array(0)

	const keyToSlot = new Map()
	const parentToSlots = new Map()
	const scopeIntern = new Map()
	let nextScopeId = 1

	let countsStmt = null
	let rawExactStmt = null
	let chunkExactStmt = null
	let hasRetiredCol = null

	const retiredFilterFor = (alias = '') => {
		if (hasRetiredCol === null) {
			try {
				const cols = db.prepare('PRAGMA table_info(raw)').all()
				hasRetiredCol = cols.some((c) => c.name === 'retired_at')
			} catch {
				hasRetiredCol = false
			}
		}
		if (!hasRetiredCol) return ''
		return alias ? ` AND ${alias}.retired_at IS NULL` : ' AND retired_at IS NULL'
	}

	const internScope = (kind, key) => {
		const composite = scopeKeyStr(kind, key)
		let code = scopeIntern.get(composite)
		if (code === undefined) {
			code = nextScopeId
			nextScopeId += 1
			scopeIntern.set(composite, code)
		}
		return code
	}

	const quantizeArenaInto = (target, source, slots) => {
		for (let slot = 0; slot < slots; slot += 1) {
			const offset = slot * dim
			for (let d = 0; d < dim; d += 1) {
				const q = Math.round(source[offset + d] * 127)
				target[offset + d] = q > 127 ? 127 : q < -127 ? -127 : q
			}
		}
	}

	const ensureCapacity = (needed, vectorDim) => {
		if (dim === 0) dim = vectorDim
		// Small databases (<2048 slots) and narrow vectors (<32 dims) keep only
		// the Float32 arena. The Int8 mirror is allocated lazily only when the
		// corpus actually reaches the quantized tier.
		const wantQArena = dim >= QUANTIZE_MIN_DIM && (int8Only || qArena !== null || needed >= QUANTIZE_MIN_ROWS)
		const ready = (int8Only || arena !== null) && (!wantQArena || qArena !== null)
		if (needed <= capacity && ready) return
		let nextCap = capacity > 0 ? capacity : INITIAL_CAPACITY
		while (nextCap < needed) nextCap *= 2

		if (!int8Only) {
			const nextArena = new Float32Array(nextCap * dim)
			if (arena !== null && count > 0) nextArena.set(arena.subarray(0, count * dim))
			arena = nextArena
		}

		if (wantQArena) {
			const nextQArena = new Int8Array(nextCap * dim)
			if (qArena !== null && count > 0) nextQArena.set(qArena.subarray(0, count * dim))
			else if (arena !== null && count > 0) quantizeArenaInto(nextQArena, arena, count)
			qArena = nextQArena
		}

		const nextTs = new Float64Array(nextCap)
		if (count > 0) nextTs.set(ts.subarray(0, count))
		ts = nextTs

		const nextScopeIds = new Int32Array(nextCap)
		if (count > 0) nextScopeIds.set(scopeIds.subarray(0, count))
		scopeIds = nextScopeIds

		const nextRoleIds = new Uint8Array(nextCap)
		if (count > 0) nextRoleIds.set(roleIds.subarray(0, count))
		roleIds = nextRoleIds

		const nextAlive = new Uint8Array(nextCap)
		if (count > 0) nextAlive.set(alive.subarray(0, count))
		alive = nextAlive

		const nextKinds = new Uint8Array(nextCap)
		if (count > 0) nextKinds.set(slotKinds.subarray(0, count))
		slotKinds = nextKinds

		capacity = nextCap
	}

	const writeSlot = (slot, slotKey, parentId, kind, unitVec, rowTs, scopeKind, scopeKey, role) => {
		const offset = slot * dim
		if (arena !== null) arena.set(unitVec, offset)
		if (qArena !== null) {
			for (let d = 0; d < dim; d += 1) {
				const q = Math.round(unitVec[d] * 127)
				qArena[offset + d] = q > 127 ? 127 : q < -127 ? -127 : q
			}
		}
		parentIds[slot] = parentId
		slotKeys[slot] = slotKey
		slotKinds[slot] = kind
		ts[slot] = Number.isFinite(rowTs) ? rowTs : -Infinity
		scopeIds[slot] = internScope(scopeKind, scopeKey)
		roleIds[slot] = roleCodeOf(role)
		alive[slot] = 1
		keyToSlot.set(slotKey, slot)
		let list = parentToSlots.get(parentId)
		if (list === undefined) {
			list = [slot]
			parentToSlots.set(parentId, list)
		} else if (!list.includes(slot)) {
			list.push(slot)
		}
	}

	const reset = () => {
		loaded = false
		cacheLoaded = false
		dim = 0
		count = 0
		capacity = 0
		arena = null
		qArena = null
		int8Only = false
		parentIds = []
		slotKeys = []
		slotKinds = new Uint8Array(0)
		ts = new Float64Array(0)
		scopeIds = new Int32Array(0)
		roleIds = new Uint8Array(0)
		alive = new Uint8Array(0)
		keyToSlot.clear()
		parentToSlots.clear()
		scopeIntern.clear()
		nextScopeId = 1
	}

	/** Drop the float arena once the int8 mirror can answer on its own. */
	const maybeReleaseArena = () => {
		if (int8Only) return
		if (dim < QUANTIZE_MIN_DIM || count < QUANTIZE_MIN_ROWS) return
		if (qArena === null) return
		arena = null
		int8Only = true
	}

	/** How many embedded rows the database holds, and how far its rowids reach. */
	const countEmbedded = () => {
		try {
			if (countsStmt === null) {
				const rawRetired = retiredFilterFor()
				const joinRetired = retiredFilterFor('r')
				countsStmt = db.prepare(
					'SELECT (SELECT COUNT(*) FROM raw WHERE embedding IS NOT NULL AND deleted_at IS NULL' + rawRetired + ') AS raws,' +
						' (SELECT COALESCE(MAX(rowid), 0) FROM raw) AS rawMax,' +
						' (SELECT COUNT(*) FROM raw_chunk rc JOIN raw r ON r.id = rc.raw_id WHERE rc.embedding IS NOT NULL AND r.deleted_at IS NULL' + joinRetired + ') AS chunks,' +
						' (SELECT COALESCE(MAX(rowid), 0) FROM raw_chunk) AS chunkMax',
				)
			}
			const row = countsStmt.get()
			return {
				raws: Number(row?.raws ?? 0),
				rawMax: Number(row?.rawMax ?? 0),
				chunks: Number(row?.chunks ?? 0),
				chunkMax: Number(row?.chunkMax ?? 0),
			}
		} catch {
			return null
		}
	}

	const fingerprintOf = (counts) => [counts.raws, counts.rawMax, counts.chunks, counts.chunkMax].join(':')

	/** Rebuild every in-memory structure from a snapshot read off disk. */
	const restoreFromCache = (cached) => {
		dim = cached.dim
		count = cached.count
		capacity = cached.count
		arena = null
		int8Only = true
		qArena = cached.qArena
		ts = cached.ts
		scopeIds = cached.scopeIds
		roleIds = cached.roleIds
		alive = cached.alive
		slotKinds = cached.slotKinds
		parentIds = cached.parentIds
		slotKeys = cached.slotKeys
		for (let slot = 0; slot < count; slot += 1) {
			keyToSlot.set(slotKeys[slot], slot)
			const parentId = parentIds[slot]
			const list = parentToSlots.get(parentId)
			if (list === undefined) parentToSlots.set(parentId, [slot])
			else list.push(slot)
		}
		for (const [composite, code] of cached.scopeEntries) {
			scopeIntern.set(composite, code)
			if (code >= nextScopeId) nextScopeId = code + 1
		}
		for (let slot = 0; slot < count; slot += 1) {
			if (scopeIds[slot] >= nextScopeId) nextScopeId = scopeIds[slot] + 1
		}
		loaded = true
		cacheLoaded = true
	}

	const loadFromDb = () => {
		reset()
		loaded = true
		const counts = countEmbedded()
		const estimate = counts === null ? 0 : counts.raws + counts.chunks
		if (cachePath !== null && counts !== null && estimate >= QUANTIZE_MIN_ROWS) {
			const cached = readVecCache(cachePath, fingerprintOf(counts))
			if (cached !== null) {
				restoreFromCache(cached)
				return
			}
		}

		// Streaming: a 50k-vector corpus would otherwise be pulled into one
		// ~100MB array of rows before a single vector was decoded.
		const ingest = (row, kind, slotKey, parentId) => {
			const unit = decodeNormalized(row.embedding)
			if (unit === null) return
			if (dim === 0) dim = unit.length
			if (unit.length !== dim) return
			ensureCapacity(count + 1, dim)
			writeSlot(count, slotKey, parentId, kind, unit, row.ts, row.scopeKind, row.scopeKey, row.role)
			count += 1
		}
		const rawRetired = retiredFilterFor()
		const joinRetired = retiredFilterFor('r')
		const rawStmt = db.prepare(
			'SELECT id, ts, scope_kind AS scopeKind, scope_key AS scopeKey, role, embedding FROM raw WHERE embedding IS NOT NULL AND deleted_at IS NULL' +
				rawRetired,
		)
		let sized = false
		for (const row of rawStmt.iterate()) {
			if (!sized && estimate > 0) {
				const probe = decodeNormalized(row.embedding)
				if (probe !== null) {
					ensureCapacity(Math.max(estimate, INITIAL_CAPACITY), probe.length)
					sized = true
				}
			}
			ingest(row, SLOT_KIND_RAW, row.id, row.id)
		}
		let chunkStmt = null
		try {
			chunkStmt = db.prepare(
				'SELECT rc.id AS chunkId, rc.raw_id AS id, r.ts AS ts, r.scope_kind AS scopeKind, r.scope_key AS scopeKey, r.role AS role, rc.embedding AS embedding' +
					' FROM raw_chunk rc JOIN raw r ON r.id = rc.raw_id' +
					' WHERE rc.embedding IS NOT NULL AND r.deleted_at IS NULL' +
					joinRetired,
			)
		} catch {
			chunkStmt = null
		}
		if (chunkStmt !== null) {
			for (const row of chunkStmt.iterate()) ingest(row, SLOT_KIND_CHUNK, row.chunkId, row.id)
		}
		if (dim === 0 || count === 0) return

		maybeReleaseArena()
		if (int8Only) flushCache()
	}

	/** Read the exact Float32 vectors of a few slots back out of SQLite. */
	const exactVectorsFor = (slots) => {
		const rawIds = []
		const chunkIds = []
		for (const slot of slots) {
			if (slotKinds[slot] === SLOT_KIND_CHUNK) chunkIds.push(slotKeys[slot])
			else rawIds.push(slotKeys[slot])
		}
		const byKey = new Map()
		if (rawIds.length > 0) {
			if (rawExactStmt === null) {
				rawExactStmt = db.prepare('SELECT id, embedding FROM raw WHERE id IN (SELECT value FROM json_each(?))')
			}
			for (const row of rawExactStmt.all(JSON.stringify(rawIds))) {
				const unit = decodeNormalized(row.embedding)
				if (unit !== null && unit.length === dim) byKey.set(row.id, unit)
			}
		}
		if (chunkIds.length > 0) {
			if (chunkExactStmt === null) {
				chunkExactStmt = db.prepare('SELECT id, embedding FROM raw_chunk WHERE id IN (SELECT value FROM json_each(?))')
			}
			for (const row of chunkExactStmt.all(JSON.stringify(chunkIds))) {
				const unit = decodeNormalized(row.embedding)
				if (unit !== null && unit.length === dim) byKey.set(row.id, unit)
			}
		}
		return byKey
	}

	/**
	 * Insert or update one live row's (or chunk's) embedding.
	 *
	 * @param row - `{ id, ts, scopeKind, scopeKey, role }`.
	 * @param vector - numeric vector.
	 * @param slotKey - optional chunk id; defaults to `row.id`.
	 */
	function upsert(row, vector, slotKey = row.id) {
		if (!loaded) return
		const unit = normalizeVector(vector)
		if (unit === null) return
		if (dim === 0) {
			ensureCapacity(1, unit.length)
		} else if (unit.length !== dim) {
			// Mixed-dimension vector in database: invalidate so search falls back safely.
			reset()
			return
		}
		const kind = slotKey === row.id ? SLOT_KIND_RAW : SLOT_KIND_CHUNK
		const existing = keyToSlot.get(slotKey)
		if (existing !== undefined) {
			writeSlot(existing, slotKey, row.id, kind, unit, row.ts, row.scopeKind, row.scopeKey, row.role)
			return
		}
		ensureCapacity(count + 1, dim)
		writeSlot(count, slotKey, row.id, kind, unit, row.ts, row.scopeKind, row.scopeKey, row.role)
		count += 1
		maybeReleaseArena()
	}

	/** Mark one parent raw (and all its chunk slots) deleted in O(chunks). */
	function markDeleted(id) {
		if (!loaded) return
		const slots = parentToSlots.get(id)
		if (slots !== undefined) {
			for (const slot of slots) alive[slot] = 0
		}
	}

	/** Mark multiple parent raws deleted in O(k). */
	function markDeletedMany(idList) {
		if (!loaded || !Array.isArray(idList)) return
		for (const id of idList) markDeleted(id)
	}

	/** Restore a soft-deleted parent raw (and all its chunk slots) in O(chunks), else mark dirty. */
	function restore(id) {
		if (!loaded) return
		const slots = parentToSlots.get(id)
		if (slots !== undefined) {
			for (const slot of slots) alive[slot] = 1
		} else {
			// Row might have been soft-deleted before loadFromDb ran; force lazy reload next search.
			loaded = false
		}
	}

	/**
	 * Drop every slot belonging to one parent raw (used when chunks are purged).
	 * The slot keys leave the maps, so a later restore forces a clean reload
	 * instead of resurrecting slots whose database rows are gone.
	 */
	function forgetParent(id) {
		if (!loaded) return
		const slots = parentToSlots.get(id)
		if (slots === undefined) return
		for (const slot of slots) {
			alive[slot] = 0
			keyToSlot.delete(slotKeys[slot])
		}
		parentToSlots.delete(id)
	}

	/** Force reload on next search (used after bulk mutations). */
	function invalidate() {
		if (loaded) reset()
	}

	/** Write the int8 mirror and its slot tables to `mind.vec.bin`. */
	function flushCache() {
		// loadFromDb only opens the file once the corpus reaches the quantized
		// tier, so a mirror that stays float-flat would write a file nothing ever
		// reads back — one dead snapshot beside every small database.
		if (!int8Only) return false
		if (cachePath === null || !loaded) return false
		if (dim === 0 || count === 0 || qArena === null) return false
		const counts = countEmbedded()
		if (counts === null) return false
		return writeVecCache(cachePath, {
			dim,
			count,
			qArena,
			ts,
			scopeIds,
			roleIds,
			alive,
			slotKinds,
			parentIds,
			slotKeys,
			scopeEntries: [...scopeIntern.entries()],
			fingerprint: fingerprintOf(counts),
		})
	}

	/**
	 * Search top-K matching parent raw ids using native pre-filtering + pure dot
	 * product, aggregating multi-chunk hits via MaxSim + 0.12 * SecondMaxSim.
	 *
	 * @param options - `{ vector, scope?, since?, role?, topK, minSimilarity? }`.
	 * @returns array of `{ id, similarity, ts }` sorted best-first, or `null` if dimension mismatch.
	 */
	function search(options = {}) {
		if (!loaded) loadFromDb()
		if (count === 0 || dim === 0) return []
		const queryUnit = normalizeVector(options.vector)
		if (queryUnit === null) return []
		if (queryUnit.length !== dim) return null

		const topK = Number.isInteger(options.topK) && options.topK > 0 ? options.topK : 20
		const minSim = Number.isFinite(options.minSimilarity) ? options.minSimilarity : -Infinity
		const hasSince = Number.isFinite(options.since)
		const sinceTs = hasSince ? options.since : -Infinity

		let targetScopeId = 0
		if (options.scope && (options.scope.kind === 'project' || options.scope.kind === 'person')) {
			const key = options.scope.kind === 'project' ? options.scope.key : ''
			const composite = scopeKeyStr(options.scope.kind, key)
			targetScopeId = scopeIntern.get(composite) ?? -1
			if (targetScopeId === -1) return []
		}

		const targetRoleId = typeof options.role === 'string' && options.role !== '' ? roleCodeOf(options.role) : 0

		// Aggregate scores per parent raw id (handles single-vector raws & multi-chunk raws).
		const byParent = new Map()
		const recordHit = (slot, sim) => {
			if (sim < minSim) return
			const pid = parentIds[slot]
			const prev = byParent.get(pid)
			if (prev === undefined) {
				byParent.set(pid, { id: pid, best: sim, second: -Infinity, ts: ts[slot] })
			} else if (sim > prev.best) {
				prev.second = prev.best
				prev.best = sim
			} else if (sim > prev.second) {
				prev.second = sim
			}
		}

		// Without the float arena the mirror is the only ranking, so the exact
		// pass below has to read its winners back out of SQLite.
		const useCoarse = qArena !== null && (int8Only || count >= QUANTIZE_MIN_ROWS)

		if (useCoarse) {
			const qQuery = new Int8Array(dim)
			for (let d = 0; d < dim; d += 1) {
				const q = Math.round(queryUnit[d] * 127)
				qQuery[d] = q > 127 ? 127 : q < -127 ? -127 : q
			}
			const coarseK = Math.max(topK * COARSE_TOP_MULT, COARSE_TOP_MIN)
			const minCoarse = Number.isFinite(options.minSimilarity) ? Math.floor((minSim - 0.06) * 16129) : -2147483647

			const topScores = new Int32Array(coarseK)
			const topIdx = new Int32Array(coarseK)
			let filled = 0
			let worstPos = 0
			let worstScore = 2147483647
			const limit4 = dim - 3

			for (let i = 0; i < count; i += 1) {
				if (alive[i] === 0) continue
				if (targetScopeId !== 0 && scopeIds[i] !== targetScopeId) continue
				if (hasSince && ts[i] < sinceTs) continue
				if (targetRoleId !== 0 && roleIds[i] !== targetRoleId) continue

				const offset = i * dim
				let s0 = 0
				let s1 = 0
				let s2 = 0
				let s3 = 0
				let d = 0
				for (; d < limit4; d += 4) {
					const idx = offset + d
					s0 += qQuery[d] * qArena[idx]
					s1 += qQuery[d + 1] * qArena[idx + 1]
					s2 += qQuery[d + 2] * qArena[idx + 2]
					s3 += qQuery[d + 3] * qArena[idx + 3]
				}
				let dot = s0 + s1 + s2 + s3
				for (; d < dim; d += 1) {
					dot += qQuery[d] * qArena[offset + d]
				}
				if (dot < minCoarse) continue

				if (filled < coarseK) {
					topScores[filled] = dot
					topIdx[filled] = i
					if (dot < worstScore) {
						worstScore = dot
						worstPos = filled
					}
					filled += 1
				} else if (dot > worstScore) {
					topScores[worstPos] = dot
					topIdx[worstPos] = i
					worstScore = topScores[0]
					worstPos = 0
					for (let k = 1; k < coarseK; k += 1) {
						if (topScores[k] < worstScore) {
							worstScore = topScores[k]
							worstPos = k
						}
					}
				}
			}

			const slots = []
			for (let k = 0; k < filled; k += 1) slots.push(topIdx[k])
			const exact = arena === null ? exactVectorsFor(slots) : null
			for (let k = 0; k < filled; k += 1) {
				const slot = topIdx[k]
				let dot = 0
				if (arena !== null) {
					const offset = slot * dim
					for (let d = 0; d < dim; d += 1) {
						dot += queryUnit[d] * arena[offset + d]
					}
				} else {
					const unit = exact.get(slotKeys[slot])
					if (unit === undefined) continue
					for (let d = 0; d < dim; d += 1) {
						dot += queryUnit[d] * unit[d]
					}
				}
				recordHit(slot, dot)
			}
		} else {
			for (let i = 0; i < count; i += 1) {
				if (alive[i] === 0) continue
				if (targetScopeId !== 0 && scopeIds[i] !== targetScopeId) continue
				if (hasSince && ts[i] < sinceTs) continue
				if (targetRoleId !== 0 && roleIds[i] !== targetRoleId) continue

				const offset = i * dim
				let dot = 0
				for (let d = 0; d < dim; d += 1) {
					dot += queryUnit[d] * arena[offset + d]
				}
				recordHit(i, dot)
			}
		}

		const aggregated = []
		for (const entry of byParent.values()) {
			const sim = entry.second > 0 ? Math.min(1.0, entry.best + 0.12 * entry.second) : entry.best
			aggregated.push({ id: entry.id, similarity: sim, ts: entry.ts })
		}

		aggregated.sort(
			(a, b) =>
				b.similarity - a.similarity ||
				(b.ts === a.ts ? 0 : b.ts > a.ts ? 1 : -1) ||
				(a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
		)
		return aggregated.slice(0, topK)
	}

	/**
	 * Search using several query vectors at once, returning parent raws ranked by
	 * their best similarity to ANY query. This is the "one pass" used by windowed
	 * recall: a long message becomes N window vectors, but the corpus is scanned
	 * once (max over queries per slot) instead of N times.
	 *
	 * In the float tier the scan is a genuine single pass. In the quantized int8
	 * tier it is also a genuine single pass: one coarse scan keeps each slot's
	 * best query, then exact-reranks only the surviving candidates.
	 *
	 * @param options - `{ vectors: [], scope?, since?, role?, topK, minSimilarity? }`.
	 * @returns array of `{ id, similarity, ts }` best-first.
	 */
	function searchMulti(options = {}) {
		if (!loaded) loadFromDb()
		if (count === 0 || dim === 0) return []
		const raw = Array.isArray(options.vectors) ? options.vectors : []
		const queries = []
		for (const v of raw) {
			const u = normalizeVector(v)
			if (u !== null && u.length === dim) queries.push(u)
		}
		if (queries.length === 0) return []
		if (queries.length === 1) {
			return search({ ...options, vector: queries[0] }).map((hit) => ({ ...hit, queryVector: queries[0] }))
		}

		const topK = Number.isInteger(options.topK) && options.topK > 0 ? options.topK : 20
		const minSim = Number.isFinite(options.minSimilarity) ? options.minSimilarity : -Infinity
		const hasSince = Number.isFinite(options.since)
		const sinceTs = hasSince ? options.since : -Infinity
		let targetScopeId = 0
		if (options.scope && (options.scope.kind === 'project' || options.scope.kind === 'person')) {
			const key = options.scope.kind === 'project' ? options.scope.key : ''
			targetScopeId = scopeIntern.get(scopeKeyStr(options.scope.kind, key)) ?? -1
			if (targetScopeId === -1) return []
		}
		const targetRoleId = typeof options.role === 'string' && options.role !== '' ? roleCodeOf(options.role) : 0

		// Per parent, keep the BEST similarity over (slot, query). No cross-query
		// "second chunk" bonus: combining chunk A under query1 with chunk B under
		// query2 would inflate a memory that only each query partially matches, and
		// break "max over queries" semantics.
		const byParent = new Map()
		const record = (slot, sim, queryVector) => {
			if (sim < minSim) return
			const pid = parentIds[slot]
			const prev = byParent.get(pid)
			if (prev === undefined || sim > prev.similarity) {
				byParent.set(pid, { id: pid, similarity: sim, ts: ts[slot], queryVector })
			}
		}
		const finalize = () => {
			const out = [...byParent.values()]
			out.sort(
				(a, b) =>
					b.similarity - a.similarity ||
					(b.ts === a.ts ? 0 : b.ts > a.ts ? 1 : -1) ||
					(a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
			)
			return out.slice(0, topK)
		}

		const useCoarse = qArena !== null && (int8Only || count >= QUANTIZE_MIN_ROWS)
		if (useCoarse) {
			// Quantized tier: scan the int8 mirror ONCE, tracking each slot's best
			// dot across ALL query vectors; then exact-rerank the winners with the
			// query that won for each slot. A true single pass.
			const qInts = queries.map((u) => {
				const a = new Int8Array(dim)
				for (let d = 0; d < dim; d += 1) {
					const q = Math.round(u[d] * 127)
					a[d] = q > 127 ? 127 : q < -127 ? -127 : q
				}
				return a
			})
			const coarseK = Math.max(topK * COARSE_TOP_MULT, COARSE_TOP_MIN)
			const minCoarse = Number.isFinite(options.minSimilarity) ? Math.floor((minSim - 0.06) * 16129) : -2147483647
			const topScores = new Int32Array(coarseK)
			const topIdx = new Int32Array(coarseK)
			const topQi = new Int16Array(coarseK)
			let filled = 0
			let worstPos = 0
			let worstScore = 2147483647
			const limit4 = dim - 3
			for (let i = 0; i < count; i += 1) {
				if (alive[i] === 0) continue
				if (targetScopeId !== 0 && scopeIds[i] !== targetScopeId) continue
				if (hasSince && ts[i] < sinceTs) continue
				if (targetRoleId !== 0 && roleIds[i] !== targetRoleId) continue
				const offset = i * dim
				let bestDot = -2147483648
				let bestQi = 0
				for (let qi = 0; qi < qInts.length; qi += 1) {
					const qQ = qInts[qi]
					let s0 = 0
					let s1 = 0
					let s2 = 0
					let s3 = 0
					let d = 0
					for (; d < limit4; d += 4) {
						const idx = offset + d
						s0 += qQ[d] * qArena[idx]
						s1 += qQ[d + 1] * qArena[idx + 1]
						s2 += qQ[d + 2] * qArena[idx + 2]
						s3 += qQ[d + 3] * qArena[idx + 3]
					}
					let dot = s0 + s1 + s2 + s3
					for (; d < dim; d += 1) dot += qQ[d] * qArena[offset + d]
					if (dot > bestDot) {
						bestDot = dot
						bestQi = qi
					}
				}
				if (bestDot < minCoarse) continue
				if (filled < coarseK) {
					topScores[filled] = bestDot
					topIdx[filled] = i
					topQi[filled] = bestQi
					if (bestDot < worstScore) {
						worstScore = bestDot
						worstPos = filled
					}
					filled += 1
				} else if (bestDot > worstScore) {
					topScores[worstPos] = bestDot
					topIdx[worstPos] = i
					topQi[worstPos] = bestQi
					worstScore = topScores[0]
					worstPos = 0
					for (let k = 1; k < coarseK; k += 1) {
						if (topScores[k] < worstScore) {
							worstScore = topScores[k]
							worstPos = k
						}
					}
				}
			}
			const slots = []
			for (let k = 0; k < filled; k += 1) slots.push(topIdx[k])
			const exact = arena === null ? exactVectorsFor(slots) : null
			for (let k = 0; k < filled; k += 1) {
				const slot = topIdx[k]
				const q = queries[topQi[k]]
				let dot = 0
				if (arena !== null) {
					const off = slot * dim
					for (let d = 0; d < dim; d += 1) dot += q[d] * arena[off + d]
				} else {
					const unit = exact.get(slotKeys[slot])
					if (unit === undefined) continue
					for (let d = 0; d < dim; d += 1) dot += q[d] * unit[d]
				}
				record(slot, dot, q)
			}
			return finalize()
		}

		// Float tier: genuine one pass over the contiguous float arena.
		for (let i = 0; i < count; i += 1) {
			if (alive[i] === 0) continue
			if (targetScopeId !== 0 && scopeIds[i] !== targetScopeId) continue
			if (hasSince && ts[i] < sinceTs) continue
			if (targetRoleId !== 0 && roleIds[i] !== targetRoleId) continue
			const offset = i * dim
			let best = -Infinity
			let bestQi = 0
			for (let qi = 0; qi < queries.length; qi += 1) {
				const q = queries[qi]
				let dot = 0
				for (let d = 0; d < dim; d += 1) dot += q[d] * arena[offset + d]
				if (dot > best) {
					best = dot
					bestQi = qi
				}
			}
			record(i, best, queries[bestQi])
		}
		return finalize()
	}

	return {
		upsert,
		markDeleted,
		markDeletedMany,
		forgetParent,
		restore,
		invalidate,
		search,
		searchMulti,
		flushCache,
		stats: () => {
			let liveCount = 0
			for (let i = 0; i < count; i += 1) {
				if (alive[i] === 1) liveCount += 1
			}
			return {
				loaded,
				count,
				liveCount,
				dim,
				capacity,
				hasFloatArena: arena !== null,
				mode: int8Only ? 'int8-flat' : 'float-flat',
				cacheLoaded,
			}
		},
	}
}

export default createFlatVectorIndex
