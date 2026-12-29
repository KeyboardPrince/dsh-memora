import { readFileSync } from 'node:fs'
import { atomicProduce, atomicWriteFileStrict } from './atomic-write.js'

// --- vector math ---
/** Vectors: what one is, and how similar two of them are. */

/** Whether a value can be read as a vector. */
export function isVector(value) {
	return Array.isArray(value) || ArrayBuffer.isView(value)
}

/** The cosine of the angle between two vectors. */
export function cosineSimilarity(left, right) {
	if (!isVector(left) || !isVector(right)) return Number.NaN
	if (left.length === 0 || left.length !== right.length) return Number.NaN
	let dot = 0
	let leftSquared = 0
	let rightSquared = 0
	for (let index = 0; index < left.length; index += 1) {
		const a = left[index]
		const b = right[index]
		if (!Number.isFinite(a) || !Number.isFinite(b)) return Number.NaN
		dot += a * b
		leftSquared += a * a
		rightSquared += b * b
	}
	if (leftSquared === 0 || rightSquared === 0) return Number.NaN
	return dot / Math.sqrt(leftSquared * rightSquared)
}

/** L2-normalize a vector into a fresh Float32Array, or return null if invalid/zero. */
export function normalizeVector(vector) {
	if (!isVector(vector) || vector.length === 0) return null
	const n = vector.length
	let sumSq = 0
	for (let i = 0; i < n; i += 1) {
		const v = vector[i]
		if (!Number.isFinite(v)) return null
		sumSq += v * v
	}
	if (sumSq === 0) return null
	const invNorm = 1 / Math.sqrt(sumSq)
	const out = new Float32Array(n)
	for (let i = 0; i < n; i += 1) {
		out[i] = vector[i] * invNorm
	}
	return out
}

/** Fast dot product between a query vector and a slice inside a flat Float32Array arena. */


// --- vector codec ---
/** Compact vector codec for stored embeddings. */


/** Magic in the compact header: bytes 4D 56 43 31 ("MVC1") little endian. */
export const VECTOR_COMPACT_MAGIC = 0x3143564d

/** Bytes before the Int8 payload: magic + float32 scale + uint16 dim. */
export const VECTOR_COMPACT_HEADER_BYTES = 10

/** Whether a blob carries the compact header. */
export function isCompactVector(blob) {
	if (!ArrayBuffer.isView(blob) || blob.byteLength < VECTOR_COMPACT_HEADER_BYTES) return false
	return new DataView(blob.buffer, blob.byteOffset, blob.byteLength).getUint32(0, true) === VECTOR_COMPACT_MAGIC
}

/** Encode a vector as plain little-endian float32 bytes for `raw.embedding`. */
export function encodeVector(vector) {
	if (!ArrayBuffer.isView(vector) && !Array.isArray(vector)) return null
	if (vector.length === 0) return null
	const floats = vector instanceof Float32Array ? vector : Float32Array.from(vector)
	return new Uint8Array(floats.buffer, floats.byteOffset, floats.byteLength)
}

/** Encode a vector as the compact normalized Int8 format. */
export function encodeVectorCompact(vector) {
	const unit = normalizeVector(vector)
	if (unit === null) return null
	const dim = unit.length
	if (dim > 0xffff) return null
	let maxAbs = 0
	for (let i = 0; i < dim; i += 1) {
		const abs = Math.abs(unit[i])
		if (abs > maxAbs) maxAbs = abs
	}
	if (!(maxAbs > 0)) return null
	const scale = maxAbs / 127
	const bytes = new Uint8Array(VECTOR_COMPACT_HEADER_BYTES + dim)
	const view = new DataView(bytes.buffer)
	view.setUint32(0, VECTOR_COMPACT_MAGIC, true)
	view.setFloat32(4, scale, true)
	view.setUint16(8, dim, true)
	const payload = new Int8Array(bytes.buffer, VECTOR_COMPACT_HEADER_BYTES, dim)
	for (let i = 0; i < dim; i += 1) {
		const q = Math.round(unit[i] / scale)
		payload[i] = q > 127 ? 127 : q < -127 ? -127 : q
	}
	return bytes
}

/** Decode either a legacy float32 BLOB or a compact Int8 BLOB to Float32Array. */
export function decodeVector(blob) {
	if (!ArrayBuffer.isView(blob) || blob.byteLength === 0) return null
	const byteLength = blob.byteLength
	if (byteLength >= VECTOR_COMPACT_HEADER_BYTES && isCompactVector(blob)) {
		const bytes = new Uint8Array(byteLength)
		bytes.set(new Uint8Array(blob.buffer, blob.byteOffset, byteLength))
		const view = new DataView(bytes.buffer)
		const scale = view.getFloat32(4, true)
		const dim = view.getUint16(8, true)
		if (!Number.isFinite(scale) || !(scale > 0) || dim === 0) return null
		if (byteLength !== VECTOR_COMPACT_HEADER_BYTES + dim) return null
		const payload = new Int8Array(bytes.buffer, VECTOR_COMPACT_HEADER_BYTES, dim)
		const out = new Float32Array(dim)
		for (let i = 0; i < dim; i += 1) out[i] = payload[i] * scale
		return out
	}
	if (byteLength % 4 !== 0) return null
	const bytes = new Uint8Array(byteLength)
	bytes.set(new Uint8Array(blob.buffer, blob.byteOffset, byteLength))
	return new Float32Array(bytes.buffer)
}


// --- vec cache file ---
/** The on-disk snapshot of the quantized vector index: `mind.vec.bin`. */

/** `"MVEC"` — the first four bytes of every cache file. */
export const VEC_CACHE_MAGIC = 0x4d564543

/** Bumped whenever the layout changes; an older file is then simply rebuilt. */
export const VEC_CACHE_VERSION = 1

const HEADER_BYTES = 32

const CRC_TABLE = (() => {
	const table = new Uint32Array(256)
	for (let i = 0; i < 256; i += 1) {
		let value = i
		for (let bit = 0; bit < 8; bit += 1) {
			value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
		}
		table[i] = value >>> 0
	}
	return table
})()

/** CRC-32 of `bytes[start, end)`. */
function crc32(bytes, start, end) {
	let crc = 0xffffffff
	for (let i = start; i < end; i += 1) {
		crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8)
	}
	return (crc ^ 0xffffffff) >>> 0
}

/** The byte length one snapshot occupies. */
function layoutLength(dim, count, metaLen) {
	const padLen = (8 - (metaLen % 8)) % 8
	return HEADER_BYTES + metaLen + padLen + count * 8 + count * 4 + count * 3 + count * dim
}

/** Copy the first `length` elements of a typed array into `target` at `offset`. */
function copySection(target, offset, typed, length) {
	const bytes = new Uint8Array(typed.buffer, typed.byteOffset, length * typed.BYTES_PER_ELEMENT)
	target.set(bytes, offset)
	return offset + bytes.byteLength
}

/** Write one index snapshot, replacing the previous file atomically. */
export function writeVecCache(cachePath, snapshot) {
	if (typeof cachePath !== 'string' || cachePath === '') return false
	const dim = snapshot?.dim
	const count = snapshot?.count
	if (!Number.isInteger(dim) || dim <= 0 || !Number.isInteger(count) || count <= 0) return false
	const source = snapshot
	for (const [name, per] of [
		['qArena', dim],
		['ts', 1],
		['scopeIds', 1],
		['roleIds', 1],
		['alive', 1],
		['slotKinds', 1],
	]) {
		const typed = source[name]
		if (!ArrayBuffer.isView(typed) || typed.length < count * per) return false
	}
	if (!Array.isArray(source.parentIds) || source.parentIds.length < count) return false
	if (!Array.isArray(source.slotKeys) || source.slotKeys.length < count) return false

	const metaBytes = Buffer.from(
		JSON.stringify({
			fingerprint: source.fingerprint,
			scopeEntries: source.scopeEntries,
			parentIds: source.parentIds.slice(0, count),
			slotKeys: source.slotKeys.slice(0, count),
		}),
		'utf8',
	)
	const total = layoutLength(dim, count, metaBytes.byteLength)
	const buffer = Buffer.alloc(total)
	buffer.writeUInt32LE(VEC_CACHE_MAGIC, 0)
	buffer.writeUInt32LE(VEC_CACHE_VERSION, 4)
	buffer.writeUInt32LE(dim, 8)
	buffer.writeUInt32LE(count, 12)
	buffer.writeUInt32LE(metaBytes.byteLength, 16)
	metaBytes.copy(buffer, HEADER_BYTES)

	let offset = HEADER_BYTES + metaBytes.byteLength + ((8 - (metaBytes.byteLength % 8)) % 8)
	offset = copySection(buffer, offset, source.ts, count)
	offset = copySection(buffer, offset, source.scopeIds, count)
	offset = copySection(buffer, offset, source.roleIds, count)
	offset = copySection(buffer, offset, source.alive, count)
	offset = copySection(buffer, offset, source.slotKinds, count)
	copySection(buffer, offset, source.qArena, count * dim)

	buffer.writeUInt32LE(crc32(buffer, HEADER_BYTES, total), 20)
	// The bytes are produced into the sibling temporary `atomicProduce` owns, and
	// the rename onto the real name is the single moment the file becomes visible.
	return atomicProduce(cachePath, (temporary) => atomicWriteFileStrict(temporary, buffer))
}

/** Read one index snapshot, or answer `null` when it cannot be trusted. */
export function readVecCache(cachePath, expectedFingerprint) {
	try {
		if (typeof cachePath !== 'string' || cachePath === '') return null
		const file = readFileSync(cachePath)
		if (file.byteLength < HEADER_BYTES) return null
		if (file.readUInt32LE(0) !== VEC_CACHE_MAGIC) return null
		if (file.readUInt32LE(4) !== VEC_CACHE_VERSION) return null
		const dim = file.readUInt32LE(8)
		const count = file.readUInt32LE(12)
		const metaLen = file.readUInt32LE(16)
		const checksum = file.readUInt32LE(20)
		if (dim === 0 || count === 0) return null
		const total = layoutLength(dim, count, metaLen)
		if (file.byteLength !== total) return null
		if (crc32(file, HEADER_BYTES, total) !== checksum) return null

		const meta = JSON.parse(file.subarray(HEADER_BYTES, HEADER_BYTES + metaLen).toString('utf8'))
		if (meta?.fingerprint !== expectedFingerprint) return null
		if (!Array.isArray(meta.parentIds) || meta.parentIds.length !== count) return null
		if (!Array.isArray(meta.slotKeys) || meta.slotKeys.length !== count) return null
		if (!Array.isArray(meta.scopeEntries)) return null

		// A Buffer handed out by readFileSync is a view into a shared pool, so its
		const aligned = new ArrayBuffer(total)
		new Uint8Array(aligned).set(file)
		let offset = HEADER_BYTES + metaLen + ((8 - (metaLen % 8)) % 8)
		if (offset % 8 !== 0) return null
		const ts = new Float64Array(aligned, offset, count)
		offset += count * 8
		const scopeIds = new Int32Array(aligned, offset, count)
		offset += count * 4
		const roleIds = new Uint8Array(aligned, offset, count)
		offset += count
		const alive = new Uint8Array(aligned, offset, count)
		offset += count
		const slotKinds = new Uint8Array(aligned, offset, count)
		offset += count
		const qArena = new Int8Array(aligned, offset, count * dim)
		return {
			dim,
			count,
			qArena,
			ts,
			scopeIds,
			roleIds,
			alive,
			slotKinds,
			parentIds: meta.parentIds,
			slotKeys: meta.slotKeys,
			scopeEntries: meta.scopeEntries,
		}
	} catch {
		return null
	}
}

// --- flat vector index ---
/** High-speed in-memory contiguous flat vector index for `mind.db`. */


const INITIAL_CAPACITY = 256
const QUANTIZE_MIN_DIM = 32
const QUANTIZE_MIN_ROWS = 2048
const COARSE_TOP_MULT = 12
const COARSE_TOP_MIN = 256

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

/** Create a lazily-loaded contiguous vector index backed by one store's `raw` table. */
export function createFlatVectorIndex(db, options = {}) {
	const cachePath = typeof options.cachePath === 'string' && options.cachePath !== '' ? options.cachePath : null
	const getFingerprint = typeof options.getFingerprint === 'function' ? options.getFingerprint : null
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

	const fingerprintOf = (counts) => {
		const modelFp = getFingerprint ? String(getFingerprint() ?? '') : ''
		return [counts.raws, counts.rawMax, counts.chunks, counts.chunkMax, modelFp].join(':')
	}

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

	/** Insert or update one live row's (or chunk's) embedding. */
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

	/** Drop every slot belonging to one parent raw (used when chunks are purged). */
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

	/** Search top-K matching parent raw ids using native pre-filtering + pure dot product, aggregating multi-chunk hits via MaxSim + 0.12 * SecondMaxSim. */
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
		const hasUntil = Number.isFinite(options.until)
		const untilTs = hasUntil ? options.until : Infinity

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
				if (hasUntil && ts[i] > untilTs) continue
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
				if (hasUntil && ts[i] > untilTs) continue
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

	/** Search using several query vectors at once, returning parent raws ranked by their best similarity to ANY query. */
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
		const hasUntil = Number.isFinite(options.until)
		const untilTs = hasUntil ? options.until : Infinity
		let targetScopeId = 0
		if (options.scope && (options.scope.kind === 'project' || options.scope.kind === 'person')) {
			const key = options.scope.kind === 'project' ? options.scope.key : ''
			targetScopeId = scopeIntern.get(scopeKeyStr(options.scope.kind, key)) ?? -1
			if (targetScopeId === -1) return []
		}
		const targetRoleId = typeof options.role === 'string' && options.role !== '' ? roleCodeOf(options.role) : 0

		// Per parent, keep the BEST similarity over (slot, query). No cross-query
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
				if (hasUntil && ts[i] > untilTs) continue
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
			if (hasUntil && ts[i] > untilTs) continue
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
