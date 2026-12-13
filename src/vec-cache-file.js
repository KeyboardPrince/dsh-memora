/**
 * The on-disk snapshot of the quantized vector index: `mind.vec.bin`.
 *
 * Why a file at all: past 2,048 vectors the index keeps only its `Int8Array`
 * mirror, and the exact Float32 vectors it re-ranks with come from SQLite. A
 * restart would otherwise rebuild the whole mirror from the embedding BLOBs,
 * which is exactly the 2KB-per-row read the mirror exists to avoid. The
 * snapshot is a cache, never a source of truth — every field is verified
 * against the database before it is trusted, and any doubt answers `null` so
 * the caller rebuilds.
 *
 * Layout (little endian):
 *
 * ```
 * header   32B  magic u32 | version u32 | dim u32 | count u32
 *               metaLen u32 | crc32 u32 | reserved 8B
 * meta     UTF-8 JSON: { fingerprint, scopeEntries, parentIds, slotKeys }
 * pad      (8 - metaLen % 8) % 8 zero bytes — the Float64Array below starts on
 *          an 8-byte boundary, which a typed-array view requires
 * ts       Float64Array[count]
 * scopeIds Int32Array[count]
 * roleIds  Uint8Array[count]
 * alive    Uint8Array[count]
 * kinds    Uint8Array[count]   0 = raw, 1 = raw_chunk
 * qArena   Int8Array[count * dim]
 * ```
 *
 * @module @local/dsh-memora/vec-cache-file
 */

import { readFileSync } from 'node:fs'

import { atomicProduce, atomicWriteFileStrict } from './atomic-write.js'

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

/**
 * CRC-32 of `bytes[start, end)`.
 *
 * @param bytes - the buffer to checksum.
 * @param start - first byte to include.
 * @param end - one past the last byte to include.
 * @returns the checksum.
 */
function crc32(bytes, start, end) {
	let crc = 0xffffffff
	for (let i = start; i < end; i += 1) {
		crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8)
	}
	return (crc ^ 0xffffffff) >>> 0
}

/**
 * The byte length one snapshot occupies.
 *
 * @param dim - the vector width.
 * @param count - how many slots.
 * @param metaLen - the JSON metadata length in bytes.
 * @returns the total file size, padding included.
 */
function layoutLength(dim, count, metaLen) {
	const padLen = (8 - (metaLen % 8)) % 8
	return HEADER_BYTES + metaLen + padLen + count * 8 + count * 4 + count * 3 + count * dim
}

/**
 * Copy the first `length` elements of a typed array into `target` at `offset`.
 *
 * @param target - the destination buffer.
 * @param offset - where the section starts.
 * @param typed - the source typed array.
 * @param length - how many elements to copy.
 * @returns the offset just past the section.
 */
function copySection(target, offset, typed, length) {
	const bytes = new Uint8Array(typed.buffer, typed.byteOffset, length * typed.BYTES_PER_ELEMENT)
	target.set(bytes, offset)
	return offset + bytes.byteLength
}

/**
 * Write one index snapshot, replacing the previous file atomically.
 *
 * @param cachePath - where the file goes.
 * @param snapshot - `{ dim, count, qArena, ts, scopeIds, roleIds, alive, slotKinds, parentIds, slotKeys, scopeEntries, fingerprint }`.
 * @returns whether the file was replaced.
 */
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

/**
 * Read one index snapshot, or answer `null` when it cannot be trusted.
 *
 * Every failure mode — a missing file, a half-written one, a foreign magic, a
 * stale fingerprint, a payload whose length disagrees with its header — ends in
 * `null`, because the caller has a correct answer available from the database
 * and a wrong answer from a stale file would silently poison recall.
 *
 * @param cachePath - where the file is.
 * @param expectedFingerprint - the fingerprint the database says the corpus has.
 * @returns the snapshot, or `null`.
 */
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
		// own offset says nothing about alignment. Copying into a fresh
		// ArrayBuffer is what guarantees the Float64Array below starts on an
		// 8-byte boundary instead of throwing a RangeError on some files.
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
