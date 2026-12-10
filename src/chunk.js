/**
 * Structure-aware sliding-window semantic chunking for long raw fragments.
 *
 * Why this exists:
 * `bge-small-zh-v1.5` truncates inputs at 512 tokens (~450–500 Chinese chars).
 * Previously any reply or long design discussion longer than ~500 chars lost
 * its entire middle and conclusion from semantic retrieval.
 *
 * Short texts (<= 420 chars) stay untouched as a single unit (zero extra cost).
 * Longer texts are split cleanly along Markdown headings, paragraphs, and
 * sentence boundaries with a 60-char overlap so decisions buried at the end of
 * long turns remain 100% recallable.
 *
 * @module @local/dsh-mind/chunk
 */

/** Minimum text length (in Unicode code points) before chunking triggers. */
export const CHUNK_TRIGGER_CHARS = 420

/** Target chunk size (comfortably within bge-small-zh-v1.5's 512-token window). */
export const DEFAULT_CHUNK_CHARS = 360

/** Trailing context overlap carried between adjacent chunks. */
export const DEFAULT_CHUNK_OVERLAP = 60

/** Upper bound on chunks per single raw fragment (protects against huge log pastes). */
export const MAX_CHUNKS_PER_RAW = 12

function charLen(s) {
	return Array.from(s).length
}

function sliceTailChars(s, n) {
	if (n <= 0) return ''
	const chars = Array.from(s)
	return chars.length <= n ? s : chars.slice(chars.length - n).join('')
}

function splitLongPiece(piece, maxChars, overlapChars) {
	const chars = Array.from(piece)
	if (chars.length <= maxChars) return [piece]
	const out = []
	const step = Math.max(40, maxChars - overlapChars)
	for (let start = 0; start < chars.length; start += step) {
		const slice = chars.slice(start, start + maxChars).join('').trim()
		if (slice !== '') out.push(slice)
		if (start + maxChars >= chars.length) break
	}
	return out
}

function splitIntoUnits(text, maxChars) {
	// 1. Split on paragraph breaks or Markdown headings while keeping heading attached.
	const blocks = text
		.split(/\n{2,}|(?=\n#{1,4}\s+)/)
		.map((b) => b.trim())
		.filter((b) => b !== '')

	const units = []
	for (const block of blocks) {
		if (charLen(block) <= maxChars) {
			units.push(block)
			continue
		}
		// 2. Split oversized blocks on single newlines, then sentence punctuation.
		const lines = block
			.split(/\n+/)
			.map((l) => l.trim())
			.filter((l) => l !== '')
		for (const line of lines) {
			if (charLen(line) <= maxChars) {
				units.push(line)
				continue
			}
			const sentences = line
				.split(/(?<=[。！？；!?])|(?<=\.)\s+/)
				.map((s) => s.trim())
				.filter((s) => s !== '')
			for (const sent of sentences) {
				if (charLen(sent) <= maxChars) {
					units.push(sent)
				} else {
					units.push(...splitLongPiece(sent, maxChars, Math.floor(maxChars / 6)))
				}
			}
		}
	}
	return units
}

/**
 * Split `text` into semantic overlapping chunks suitable for dense embedding.
 *
 * Returns a single-element array for short texts (`<= CHUNK_TRIGGER_CHARS`) so
 * callers can skip `raw_chunk` creation cleanly.
 *
 * @param text - source text.
 * @param options - `{ triggerChars?, maxChars?, overlapChars?, maxChunks? }`.
 * @returns array of chunk strings (never empty for non-empty input).
 */
export function chunkText(text, options = {}) {
	const trimmed = typeof text === 'string' ? text.trim() : ''
	if (trimmed === '') return []

	const triggerChars = Number.isInteger(options.triggerChars) && options.triggerChars > 0 ? options.triggerChars : CHUNK_TRIGGER_CHARS
	const maxChars = Number.isInteger(options.maxChars) && options.maxChars > 40 ? options.maxChars : DEFAULT_CHUNK_CHARS
	const overlapChars = Number.isInteger(options.overlapChars) && options.overlapChars >= 0 ? Math.min(options.overlapChars, Math.floor(maxChars / 2)) : DEFAULT_CHUNK_OVERLAP
	const maxChunks = Number.isInteger(options.maxChunks) && options.maxChunks > 0 ? options.maxChunks : MAX_CHUNKS_PER_RAW

	if (charLen(trimmed) <= triggerChars) return [trimmed]

	const units = splitIntoUnits(trimmed, maxChars)
	if (units.length <= 1) return splitLongPiece(trimmed, maxChars, overlapChars).slice(0, maxChunks)

	const chunks = []
	let buf = ''
	for (const unit of units) {
		const sep = buf === '' ? '' : '\n'
		if (buf !== '' && charLen(buf) + sep.length + charLen(unit) > maxChars) {
			chunks.push(buf)
			const carry = overlapChars > 0 ? sliceTailChars(buf, overlapChars).trim() : ''
			buf = carry !== '' && charLen(carry) + 1 + charLen(unit) <= maxChars ? carry + '\n' + unit : unit
		} else {
			buf = buf === '' ? unit : buf + sep + unit
		}
	}
	if (buf.trim() !== '') chunks.push(buf.trim())

	if (chunks.length <= maxChunks) return chunks

	// Preserve head + evenly sampled middle + tail so conclusions are never lost.
	const sampled = []
	const last = chunks.length - 1
	for (let k = 0; k < maxChunks; k += 1) {
		const idx = Math.round((k * last) / (maxChunks - 1))
		sampled.push(chunks[idx])
	}
	return sampled
}

export default chunkText
