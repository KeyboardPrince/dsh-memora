/**
 * Compact vector codec for stored embeddings.
 *
 * `raw.embedding` stays plain float32 because SQLite-side cosine (if ever
 * enabled) expects a float array; `raw_chunk.embedding` and `aux_vec.embedding`
 * are written as a compact normalized Int8 vector:
 *
 *   header 10 bytes: magic u32 ("MVC1") | scale f32 | dim u16
 *   payload dim bytes: Int8Array, value = round(unit[d] / scale)
 *
 * `decodeVector` auto-detects both the legacy raw float32 BLOB and the compact
 * format, so every reader stays compatible with old rows and mixed files.
 *
 * @module @local/dsh-memora/vector-codec
 */

import { normalizeVector } from './vector.js'

/** Magic in the compact header: bytes 4D 56 43 31 ("MVC1") little endian. */
export const VECTOR_COMPACT_MAGIC = 0x3143564d

/** Bytes before the Int8 payload: magic + float32 scale + uint16 dim. */
export const VECTOR_COMPACT_HEADER_BYTES = 10

/** Whether a blob carries the compact header. */
export function isCompactVector(blob) {
	if (!ArrayBuffer.isView(blob) || blob.byteLength < VECTOR_COMPACT_HEADER_BYTES) return false
	return new DataView(blob.buffer, blob.byteOffset, blob.byteLength).getUint32(0, true) === VECTOR_COMPACT_MAGIC
}

/**
 * Encode a vector as plain little-endian float32 bytes for `raw.embedding`.
 *
 * @param vector - numeric vector.
 * @returns Uint8Array bytes, or null when not a vector/empty.
 */
export function encodeVector(vector) {
	if (!ArrayBuffer.isView(vector) && !Array.isArray(vector)) return null
	if (vector.length === 0) return null
	const floats = vector instanceof Float32Array ? vector : Float32Array.from(vector)
	return new Uint8Array(floats.buffer, floats.byteOffset, floats.byteLength)
}

/**
 * Encode a vector as the compact normalized Int8 format.
 *
 * The vector is L2-normalized before quantization, so cosine ranking is
 * preserved while the stored size drops to ~1 byte/dim + 12 bytes.
 *
 * @param vector - numeric vector.
 * @returns Uint8Array compact bytes, or null for invalid/zero vectors.
 */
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

/**
 * Decode either a legacy float32 BLOB or a compact Int8 BLOB to Float32Array.
 *
 * @param blob - stored BLOB / typed array view.
 * @returns Float32Array or null when unreadable.
 */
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

export default decodeVector
