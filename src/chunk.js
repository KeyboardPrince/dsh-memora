/**
 * Structure-aware sliding-window semantic chunking for long raw fragments.
 *
 * Chunks carry exact Unicode code-point offsets into the source text so
 * `raw_chunk` never needs to keep a second copy of the text:
 * `Array.from(rawText).slice(start, end).join('') === chunk.text`.
 *
 * Short texts (<= 420 chars) stay untouched as a single unit (zero extra cost).
 * Pure code fences and Markdown tables are flagged `skipEmbed` so the local
 * embedding model is not spent on symbols it cannot read well.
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

function buildCodePointIndex(text) {
	const toCp = new Int32Array(text.length + 1)
	const rev = []
	let cp = 0
	let i = 0
	while (i < text.length) {
		toCp[i] = cp
		rev[cp] = i
		const code = text.codePointAt(i)
		const step = code > 0xffff ? 2 : 1
		if (step === 2) toCp[i + 1] = cp
		i += step
		cp += 1
	}
	toCp[text.length] = cp
	rev[cp] = text.length
	return { toCp, cpToU16: Int32Array.from(rev), length: cp }
}

function trimU16(text, start, end) {
	let s = start
	let e = end
	while (s < e && /\s/.test(text[s])) s += 1
	while (e > s && /\s/.test(text[e - 1])) e -= 1
	return [s, e]
}

/**
 * Whether a chunk is dominated by a code fence or Markdown table, with almost
 * no natural-language explanation around it. Such chunks are still keyword
 * searchable through `raw.text`, so the embedding budget is better spent on
 * prose.
 *
 * @param text - chunk text.
 * @returns true when the chunk should skip semantic embedding.
 */
export function isCodeOrTableHeavy(text) {
	if (typeof text !== 'string') return false
	const trimmed = text.trim()
	if (trimmed === '') return false
	const totalChars = charLen(trimmed)
	if (totalChars < 12) return false
	let nonWhitespaceTotal = 0
	for (const ch of trimmed) {
		if (!/\s/.test(ch)) nonWhitespaceTotal += 1
	}

	// 1. Fenced code blocks (backticks or tildes), including their fence lines.
	let structuralNonspace = 0
	const fenceRe = /```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)/g
	let proseText = trimmed.replace(fenceRe, (match) => {
		for (const ch of match) {
			if (!/\s/.test(ch)) structuralNonspace += 1
		}
		return '\n'
	})

	// 2. Markdown tables outside code fences: a block of pipe rows containing a
	//    header-separator row such as `| --- | --- |`.
	const lines = proseText.split('\n')
	const separatorRe = /^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)+\|?\s*$/
	const tableLine = new Set()
	for (let i = 0; i < lines.length; i += 1) {
		const line = lines[i]
		if (!separatorRe.test(line)) continue
		let start = i
		while (start > 0 && lines[start - 1].includes('|') && lines[start - 1].trim() !== '') start -= 1
		let end = i
		while (end + 1 < lines.length && lines[end + 1].includes('|') && lines[end + 1].trim() !== '') end += 1
		for (let k = start; k <= end; k += 1) tableLine.add(k)
	}
	if (tableLine.size > 0) {
		const proseLines = []
		for (let i = 0; i < lines.length; i += 1) {
			if (tableLine.has(i)) {
				for (const ch of lines[i]) {
					if (!/\s/.test(ch)) structuralNonspace += 1
				}
			} else {
				proseLines.push(lines[i])
			}
		}
		proseText = proseLines.join('\n')
	}

	if (nonWhitespaceTotal === 0) return false
	const structuralRatio = structuralNonspace / nonWhitespaceTotal
	if (structuralRatio < 0.82) {
		// A long fenced code block is often split across chunks; middle chunks
		// carry no fence marker but are still code. Detect symbol-dense, low-CJK
		// chunks as a conservative fallback.
		let codePunct = 0
		let cjk = 0
		for (const ch of trimmed) {
			if (/[{}()\[\];=<>+\-*/\\|&!?:.,_"'`$#@~^%]/.test(ch)) codePunct += 1
			else if (/[\u3400-\u9fff]/u.test(ch)) cjk += 1
		}
		const punctDensity = codePunct / nonWhitespaceTotal
		const cjkShare = cjk / totalChars
		return nonWhitespaceTotal >= 20 && punctDensity >= 0.16 && cjkShare <= 0.08
	}
	let proseChars = 0
	for (const ch of proseText) {
		if (/[\p{L}\p{N}]/u.test(ch)) proseChars += 1
	}
	const allowedProse = Math.max(12, totalChars * 0.05)
	return proseChars <= allowedProse
}

function splitLongPieceOffsets(text, index, startCp, endCp, maxChars, overlapChars) {
	const out = []
	const step = Math.max(40, maxChars - overlapChars)
	for (let start = startCp; start < endCp; start += step) {
		const end = Math.min(start + maxChars, endCp)
		let uS = index.cpToU16[start]
		let uE = index.cpToU16[end]
		while (uS < uE && /\s/.test(text[uS])) uS += 1
		while (uE > uS && /\s/.test(text[uE - 1])) uE -= 1
		const s = index.toCp[uS]
		const e = index.toCp[uE]
		if (s < e) out.push({ start: s, end: e })
		if (start + maxChars >= endCp) break
	}
	return out
}

function sentenceRanges(text, startU16, endU16) {
	const slice = text.slice(startU16, endU16)
	const ranges = []
	const re = /[。！？；!?]|\.(?=\s+|$)/g
	let cursor = 0
	let match
	while ((match = re.exec(slice)) !== null) {
		const cut = match.index + match[0].length
		ranges.push([startU16 + cursor, startU16 + cut])
		cursor = cut
	}
	if (cursor < slice.length) ranges.push([startU16 + cursor, endU16])
	return ranges
}

function splitIntoUnitsWithOffsets(text, maxChars, overlapChars) {
	const index = buildCodePointIndex(text)
	const [trimStart, trimEnd] = trimU16(text, 0, text.length)
	const units = []

	const pushRange = (uS, uE) => {
		const [sU16, eU16] = trimU16(text, uS, uE)
		if (sU16 >= eU16) return
		const startCp = index.toCp[sU16]
		const endCp = index.toCp[eU16]
		if (endCp - startCp <= maxChars) {
			units.push({ start: startCp, end: endCp })
		} else {
			// One oversized line/piece: split into overlapping windows.
			units.push(...splitLongPieceOffsets(text, index, startCp, endCp, maxChars, overlapChars))
		}
	}

	if (trimStart >= trimEnd) return { index, units }

	// 1. Split on paragraph breaks or Markdown headings while keeping heading attached.
	const blockRe = /\n{2,}|(?=\n#{1,4}\s+)/g
	blockRe.lastIndex = trimStart
	const blocks = []
	let cursor = trimStart
	let match
	while ((match = blockRe.exec(text)) !== null) {
		if (match.index < trimStart) continue
		if (match.index >= trimEnd) break
		blocks.push([cursor, match.index])
		cursor = match.index + match[0].length
		if (match[0].length === 0) blockRe.lastIndex = match.index + 1
	}
	blocks.push([cursor, trimEnd])

	for (const [bS, bE] of blocks) {
		const [sU16, eU16] = trimU16(text, bS, bE)
		if (sU16 >= eU16) continue
		const startCp = index.toCp[sU16]
		const endCp = index.toCp[eU16]
		if (endCp - startCp <= maxChars) {
			units.push({ start: startCp, end: endCp })
			continue
		}
		// 2. Split oversized blocks on single newlines, then sentence punctuation.
		let p = sU16
		while (p < eU16) {
			let nl = p
			while (nl < eU16 && text[nl] !== '\n' && text[nl] !== '\r') nl += 1
			const lineStart = p
			const lineEnd = nl
			p = nl
			while (p < eU16 && (text[p] === '\n' || text[p] === '\r')) p += 1
			const [ls, le] = trimU16(text, lineStart, lineEnd)
			if (ls >= le) continue
			const lineCpLen = index.toCp[le] - index.toCp[ls]
			if (lineCpLen <= maxChars) {
				pushRange(ls, le)
				continue
			}
			for (const [ss, se] of sentenceRanges(text, ls, le)) {
				const [tS, tE] = trimU16(text, ss, se)
				if (tS >= tE) continue
				pushRange(tS, tE)
			}
		}
	}
	return { index, units }
}

/**
 * Split `text` into chunks with exact Unicode code-point offsets and a
 * `skipEmbed` hint. Every returned chunk satisfies
 * `Array.from(text).slice(start, end).join('') === chunk.text`.
 *
 * @param text - source text.
 * @param options - `{ triggerChars?, maxChars?, overlapChars?, maxChunks? }`.
 * @returns array of `{ text, start, end, skipEmbed }`.
 */
export function chunkTextWithOffsets(text, options = {}) {
	if (typeof text !== 'string') return []
	const trimmed = text.trim()
	if (trimmed === '') return []

	const triggerChars = Number.isInteger(options.triggerChars) && options.triggerChars > 0 ? options.triggerChars : CHUNK_TRIGGER_CHARS
	const maxChars = Number.isInteger(options.maxChars) && options.maxChars > 40 ? options.maxChars : DEFAULT_CHUNK_CHARS
	const overlapChars = Number.isInteger(options.overlapChars) && options.overlapChars >= 0 ? Math.min(options.overlapChars, Math.floor(maxChars / 2)) : DEFAULT_CHUNK_OVERLAP
	const maxChunks = Number.isInteger(options.maxChunks) && options.maxChunks > 0 ? options.maxChunks : MAX_CHUNKS_PER_RAW

	const index = buildCodePointIndex(text)
	const [trimS, trimE] = trimU16(text, 0, text.length)
	const lead = index.toCp[trimS]
	const trail = index.toCp[trimE]

	if (charLen(trimmed) <= triggerChars) {
		const chunkTextValue = text.slice(index.cpToU16[lead], index.cpToU16[trail])
		return [{ text: chunkTextValue, start: lead, end: trail, skipEmbed: isCodeOrTableHeavy(chunkTextValue) }]
	}

	const split = splitIntoUnitsWithOffsets(text, maxChars, overlapChars)
	const units = split.units
	if (units.length === 0) return []
	const cpIndex = split.index
	const cpText = (startCp, endCp) => text.slice(cpIndex.cpToU16[startCp], cpIndex.cpToU16[endCp])
	const cpCharIsSpace = (cp) => /\s/.test(cpText(cp, cp + 1))

	if (units.length === 1) {
		const single = cpText(units[0].start, units[0].end)
		return [{ text: single, start: units[0].start, end: units[0].end, skipEmbed: isCodeOrTableHeavy(single) }]
	}

	const rawChunks = []
	let curStart = -1
	let curEnd = -1
	for (const unit of units) {
		if (curStart < 0) {
			curStart = unit.start
			curEnd = unit.end
			continue
		}
		if (unit.end - curStart > maxChars) {
			if (curEnd > curStart) rawChunks.push({ start: curStart, end: curEnd })
			let nextStart = unit.start
			if (overlapChars > 0) {
				let carryStart = Math.max(curStart, curEnd - overlapChars)
				while (carryStart < unit.start && cpCharIsSpace(carryStart)) carryStart += 1
				if (unit.end - carryStart <= maxChars) nextStart = carryStart
			}
			curStart = nextStart
			curEnd = unit.end
		} else {
			curEnd = unit.end
		}
	}
	if (curStart >= 0 && curEnd > curStart) rawChunks.push({ start: curStart, end: curEnd })

	let selected = rawChunks
	if (rawChunks.length > maxChunks) {
		selected = []
		const last = rawChunks.length - 1
		for (let k = 0; k < maxChunks; k += 1) {
			const idx = maxChunks === 1 ? last : Math.round((k * last) / (maxChunks - 1))
			selected.push(rawChunks[idx])
		}
	}

	return selected.map(({ start, end }) => {
		const value = cpText(start, end)
		return { text: value, start, end, skipEmbed: isCodeOrTableHeavy(value) }
	})
}

/**
 * Split `text` into semantic overlapping chunk strings.
 *
 * @param text - source text.
 * @param options - `{ triggerChars?, maxChars?, overlapChars?, maxChunks? }`.
 * @returns array of chunk strings (never empty for non-empty input).
 */
export function chunkText(text, options = {}) {
	return chunkTextWithOffsets(text, options).map((chunk) => chunk.text)
}

export default chunkText
