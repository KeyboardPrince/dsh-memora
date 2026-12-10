/**
 * Vectors: what one is, and how similar two of them are.
 *
 * Three facts shape this file.
 *
 * 1. It exists because two modules need the same two answers in opposite
 *    directions. `retrieve.js` ranks fragments for a prompt; `store.js` asks
 *    whether a new summary says what an old one already said. Neither may
 *    import the other, and a second copy of "is this a vector?" would be a
 *    second chance for the two to disagree about what a vector is — so the
 *    definition lives below both, in a module that imports nothing.
 *
 * 2. "Not comparable" and "not similar" are different answers, and the
 *    difference is what makes the callers' degradation correct. Two vectors of
 *    different widths, an empty one, a zero one, a NaN inside one: all of these
 *    return `NaN` rather than `0`, because a caller that reads `0` as "unrelated"
 *    would then rank a fragment it could not actually compare. `NaN` is skipped
 *    by every caller; `0` would be kept and ranked last.
 *
 * 3. Cosine is computed here rather than in SQL. §11.3 stores a vector as a BLOB
 *    on the row and brute-forces the arithmetic in JavaScript, which is why
 *    this plugin has no vector index and no extension to install.
 *
 * @module @local/dsh-soul/vector
 */

/**
 * Whether a value can be read as a vector.
 *
 * A `Float32Array` off a decoded column and an array literal in a test are both
 * vectors; anything else is not, and the difference matters because the
 * alternative is arithmetic on `undefined` that ranks as `NaN`.
 *
 * @param value - the candidate.
 * @returns whether it is a vector.
 */
export function isVector(value) {
	return Array.isArray(value) || ArrayBuffer.isView(value)
}

/**
 * The cosine of the angle between two vectors.
 *
 * NaN rather than a number when the two cannot be compared — a different
 * width, an empty vector, a zero vector, a NaN inside one — because "these are
 * not comparable" and "these are not similar" must not be the same value: the
 * first is skipped, the second is ranked last.
 *
 * @param left - the first vector.
 * @param right - the second vector.
 * @returns the similarity in [-1, 1], or NaN when it cannot be computed.
 */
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

/**
 * L2-normalize a vector into a fresh Float32Array, or return null if invalid/zero.
 * Pre-normalizing lets repeated similarity searches use pure dot product (3x faster).
 *
 * @param vector - numeric vector.
 * @returns unit-length `Float32Array`, or `null`.
 */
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

/**
 * Fast dot product between a query vector and a slice inside a flat Float32Array arena.
 * Both must already be L2-normalized.
 *
 * @param query - unit-length Float32Array of length `dim`.
 * @param arena - contiguous Float32Array storing many unit-length vectors.
 * @param offset - starting index in `arena` (`slot * dim`).
 * @returns cosine similarity in `[-1, 1]`.
 */
export function dotProductAt(query, arena, offset) {
	let dot = 0
	const dim = query.length
	for (let i = 0; i < dim; i += 1) {
		dot += query[i] * arena[offset + i]
	}
	return dot
}

export default cosineSimilarity
