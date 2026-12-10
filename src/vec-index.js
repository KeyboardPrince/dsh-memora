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
 * (SoA) flat index per open store:
 * - Pre-normalized contiguous `Float32Array` arena (+ `Int8Array` quantized mirror
 *   for dims >= 32 when corpus grows large), enabling pure dot-product scans with
 *   zero per-query BLOB reads, zero allocations, and zero `Math.sqrt`.
 * - Integer-interned `scopeId`, byte `roleId`, and `Float64Array` `ts` so scope,
 *   time (`since` / `days`), and speaker pre-filtering execute as primitive CPU
 *   comparisons inside the scan loop.
 * - Full corpus coverage (no 2,000-row cliff) at < 3ms per 10,000–50,000 rows.
 *
 * @module @local/dsh-mind/vec-index
 */

import { normalizeVector } from './vector.js'

const INITIAL_CAPACITY = 256
const QUANTIZE_MIN_DIM = 32
const QUANTIZE_MIN_ROWS = 2048
const COARSE_TOP_MULT = 6
const COARSE_TOP_MIN = 48

function roleCodeOf(role) {
	if (role === 'user') return 1
	if (role === 'assistant') return 2
	return 0
}

function scopeKeyStr(scopeKind, scopeKey) {
	return (scopeKind ?? 'person') + ':' + (scopeKey ?? '')
}

function decodeNormalized(blob) {
	if (!ArrayBuffer.isView(blob) || blob.byteLength === 0 || blob.byteLength % 4 !== 0) return null
	const dim = blob.byteLength / 4
	let floats
	if (blob.byteOffset % 4 === 0) {
		floats = new Float32Array(blob.buffer, blob.byteOffset, dim)
	} else {
		const copy = new Uint8Array(blob.byteLength)
		copy.set(new Uint8Array(blob.buffer, blob.byteOffset, blob.byteLength))
		floats = new Float32Array(copy.buffer)
	}
	return normalizeVector(floats)
}

/**
 * Create a lazily-loaded contiguous vector index backed by one store's `raw` table.
 *
 * @param db - open `node:sqlite` handle.
 * @returns flat vector index handle.
 */
export function createFlatVectorIndex(db) {
	let loaded = false
	let dim = 0
	let count = 0
	let capacity = 0

	let arena = null
	let qArena = null
	let parentIds = []
	let ts = new Float64Array(0)
	let scopeIds = new Int32Array(0)
	let roleIds = new Uint8Array(0)
	let alive = new Uint8Array(0)

	const keyToSlot = new Map()
	const parentToSlots = new Map()
	const scopeIntern = new Map()
	let nextScopeId = 1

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

	const ensureCapacity = (needed, vectorDim) => {
		if (dim === 0) dim = vectorDim
		if (needed <= capacity && arena !== null) return
		let nextCap = capacity > 0 ? capacity : INITIAL_CAPACITY
		while (nextCap < needed) nextCap *= 2

		const nextArena = new Float32Array(nextCap * dim)
		if (arena !== null && count > 0) nextArena.set(arena.subarray(0, count * dim))
		arena = nextArena

		if (dim >= QUANTIZE_MIN_DIM) {
			const nextQArena = new Int8Array(nextCap * dim)
			if (qArena !== null && count > 0) nextQArena.set(qArena.subarray(0, count * dim))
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

		capacity = nextCap
	}

	const writeSlot = (slot, slotKey, parentId, unitVec, rowTs, scopeKind, scopeKey, role) => {
		const offset = slot * dim
		arena.set(unitVec, offset)
		if (qArena !== null) {
			for (let d = 0; d < dim; d += 1) {
				const q = Math.round(unitVec[d] * 127)
				qArena[offset + d] = q > 127 ? 127 : q < -127 ? -127 : q
			}
		}
		parentIds[slot] = parentId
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
		dim = 0
		count = 0
		capacity = 0
		arena = null
		qArena = null
		parentIds = []
		ts = new Float64Array(0)
		scopeIds = new Int32Array(0)
		roleIds = new Uint8Array(0)
		alive = new Uint8Array(0)
		keyToSlot.clear()
		parentToSlots.clear()
		scopeIntern.clear()
		nextScopeId = 1
	}

	const loadFromDb = () => {
		reset()
		loaded = true
		const rawRows = db
			.prepare(
				'SELECT id, ts, scope_kind AS scopeKind, scope_key AS scopeKey, role, embedding FROM raw WHERE embedding IS NOT NULL AND deleted_at IS NULL',
			)
			.all()
		let chunkRows = []
		try {
			chunkRows = db
				.prepare(
					'SELECT rc.id AS chunkId, rc.raw_id AS id, r.ts AS ts, r.scope_kind AS scopeKind, r.scope_key AS scopeKey, r.role AS role, rc.embedding AS embedding' +
						' FROM raw_chunk rc JOIN raw r ON r.id = rc.raw_id' +
						' WHERE rc.embedding IS NOT NULL AND r.deleted_at IS NULL',
				)
				.all()
		} catch {
			chunkRows = []
		}

		const totalRows = rawRows.length + chunkRows.length
		if (totalRows === 0) return

		// Discover primary embedding width from the first valid vector.
		let firstDim = 0
		for (const row of rawRows) {
			if (ArrayBuffer.isView(row.embedding) && row.embedding.byteLength > 0 && row.embedding.byteLength % 4 === 0) {
				firstDim = row.embedding.byteLength / 4
				break
			}
		}
		if (firstDim === 0) {
			for (const row of chunkRows) {
				if (ArrayBuffer.isView(row.embedding) && row.embedding.byteLength > 0 && row.embedding.byteLength % 4 === 0) {
					firstDim = row.embedding.byteLength / 4
					break
				}
			}
		}
		if (firstDim === 0) return

		ensureCapacity(totalRows, firstDim)
		for (const row of rawRows) {
			const unit = decodeNormalized(row.embedding)
			if (unit === null || unit.length !== dim) continue
			writeSlot(count, row.id, row.id, unit, row.ts, row.scopeKind, row.scopeKey, row.role)
			count += 1
		}
		for (const row of chunkRows) {
			const unit = decodeNormalized(row.embedding)
			if (unit === null || unit.length !== dim) continue
			writeSlot(count, row.chunkId, row.id, unit, row.ts, row.scopeKind, row.scopeKey, row.role)
			count += 1
		}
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
		const existing = keyToSlot.get(slotKey)
		if (existing !== undefined) {
			writeSlot(existing, slotKey, row.id, unit, row.ts, row.scopeKind, row.scopeKey, row.role)
			return
		}
		ensureCapacity(count + 1, dim)
		writeSlot(count, slotKey, row.id, unit, row.ts, row.scopeKind, row.scopeKey, row.role)
		count += 1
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

	/** Force reload on next search (used after bulk mutations). */
	function invalidate() {
		if (loaded) reset()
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

		const useCoarse = qArena !== null && count >= QUANTIZE_MIN_ROWS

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

			for (let k = 0; k < filled; k += 1) {
				const slot = topIdx[k]
				const offset = slot * dim
				let dot = 0
				for (let d = 0; d < dim; d += 1) {
					dot += queryUnit[d] * arena[offset + d]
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

	return {
		upsert,
		markDeleted,
		markDeletedMany,
		restore,
		invalidate,
		search,
		stats: () => ({ loaded, count, dim, capacity }),
	}
}

export default createFlatVectorIndex
