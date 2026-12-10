/**
 * Zero-dependency CJK + code-aware tokenizer for segmented FTS5 (`raw_fts_seg`).
 *
 * Why this exists:
 * SQLite's `trigram` tokenizer cannot index 1–2 character Chinese words
 * (「备份」「路径」「端口」「鉴权」), which previously forced an unconditional
 * O(N) full-table `LIKE '%...%'` scan on every search.
 *
 * Using Node 22's built-in `Intl.Segmenter('zh-CN', { granularity: 'word' })`
 * plus overlapping CJK bi-grams and camelCase/snake_case code splitting lets
 * FTS5's `unicode61` inverted index answer 2-char Chinese words, arbitrary CJK
 * substrings, single standalone words (like 「D 盘」), and code identifiers in
 * sub-millisecond time with zero external dependencies.
 *
 * @module @local/dsh-mind/tokenize
 */

const MAX_INDEX_CHARS = 4000
const MAX_QUERY_BIGRAMS = 8

const CJK_RUN_RE = /[\u3400-\u9fff\uf900-\ufaff]+/g
const ASCII_RUN_RE = /[A-Za-z0-9_]+/g
const CAMEL_SPLIT_RE = /([a-z0-9])([A-Z])/g

let zhSegmenter = null
function getSegmenter() {
	if (zhSegmenter === null && typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
		try {
			zhSegmenter = new Intl.Segmenter('zh-CN', { granularity: 'word' })
		} catch {
			zhSegmenter = false
		}
	}
	return zhSegmenter || null
}

function splitAsciiIdentifier(token) {
	const out = []
	const lower = token.toLowerCase()
	out.push(lower)
	const parts = token
		.replace(CAMEL_SPLIT_RE, '$1 $2')
		.split(/[_\s]+/)
		.map((part) => part.toLowerCase())
		.filter((part) => part.length > 0 && part !== lower)
	for (const part of parts) out.push(part)
	// Also split alpha+digit boundaries like `240px` -> `240`, `px`.
	const alphaNum = lower.match(/[a-z]+|[0-9]+/g)
	if (alphaNum && alphaNum.length > 1) {
		for (const part of alphaNum) {
			if (part !== lower) out.push(part)
		}
	}
	return out
}

function emitCjkRun(run, out) {
	const chars = Array.from(run)
	if (chars.length === 1) {
		out.push(chars[0])
		return
	}
	// Overlapping bi-grams cover every >=2-char Chinese substring deterministically.
	for (let i = 0; i < chars.length - 1; i += 1) {
		out.push(chars[i] + chars[i + 1])
	}
	// Also add Intl.Segmenter word tokens (useful for 3+ char proper nouns and
	// 1-char standalone words inside a run).
	const seg = getSegmenter()
	if (seg) {
		for (const item of seg.segment(run)) {
			if (!item.isWordLike) continue
			const w = item.segment
			if (w.length !== 2) out.push(w)
		}
	}
}

/**
 * Convert document text into a space-delimited token string for `raw_fts_seg`.
 *
 * @param text - raw fragment or Markdown chunk text.
 * @returns space-separated normalized tokens.
 */
export function tokenizeForIndex(text) {
	if (typeof text !== 'string' || text === '') return ''
	const bounded = text.length > MAX_INDEX_CHARS ? text.slice(0, MAX_INDEX_CHARS) : text
	const tokens = []

	CJK_RUN_RE.lastIndex = 0
	let match
	while ((match = CJK_RUN_RE.exec(bounded)) !== null) {
		emitCjkRun(match[0], tokens)
	}

	ASCII_RUN_RE.lastIndex = 0
	while ((match = ASCII_RUN_RE.exec(bounded)) !== null) {
		for (const part of splitAsciiIdentifier(match[0])) {
			tokens.push(part)
		}
	}

	return tokens.join(' ')
}

function quoteFtsToken(token) {
	return '"' + token.replace(/"/g, '') + '"'
}

/**
 * Turn one whitespace-separated query clause into an FTS5 token conjunction.
 *
 * For a CJK word/phrase of length >= 2 (e.g. `下拉菜单`), emits its bi-grams
 * joined with AND (`"下拉" AND "拉菜" AND "菜单"`), matching any document that
 * contains that exact substring with zero false positives from unrelated terms.
 */
function clauseToFtsExpr(clause) {
	const parts = []
	const seen = new Set()
	const push = (t) => {
		if (!t || seen.has(t)) return
		seen.add(t)
		parts.push(quoteFtsToken(t))
	}

	CJK_RUN_RE.lastIndex = 0
	let match
	while ((match = CJK_RUN_RE.exec(clause)) !== null) {
		const chars = Array.from(match[0])
		if (chars.length === 1) {
			push(chars[0])
		} else {
			const total = chars.length - 1
			if (total <= MAX_QUERY_BIGRAMS) {
				for (let i = 0; i < total; i += 1) push(chars[i] + chars[i + 1])
			} else {
				const step = (total - 1) / (MAX_QUERY_BIGRAMS - 1)
				for (let k = 0; k < MAX_QUERY_BIGRAMS; k += 1) {
					const idx = Math.round(k * step)
					push(chars[idx] + chars[idx + 1])
				}
			}
		}
	}

	ASCII_RUN_RE.lastIndex = 0
	while ((match = ASCII_RUN_RE.exec(clause)) !== null) {
		push(match[0].toLowerCase())
	}

	if (parts.length === 0) return null
	return parts.length === 1 ? parts[0] : '(' + parts.join(' AND ') + ')'
}

/**
 * Build primary (AND) and optional fallback (OR) FTS5 MATCH expressions for
 * `raw_fts_seg` from a free-text user query.
 *
 * @param query - raw query string.
 * @returns `{ andMatch, orMatch, clauseCount, hasSingleCjk }` or `null`.
 */
export function buildSegmentedQuery(query) {
	if (typeof query !== 'string') return null
	const cleaned = query.replace(/["'`()*:^~+-]/g, ' ').trim()
	if (!cleaned) return null
	const rawClauses = [...new Set(cleaned.split(/\s+/).filter((c) => c.length > 0))]
	if (rawClauses.length === 0) return null

	const exprs = []
	let hasSingleCjk = false
	for (const clause of rawClauses) {
		if (/^[\u3400-\u9fff\uf900-\ufaff]$/.test(clause)) hasSingleCjk = true
		const expr = clauseToFtsExpr(clause)
		if (expr !== null) exprs.push(expr)
	}
	if (exprs.length === 0) return null

	return {
		andMatch: exprs.length === 1 ? exprs[0] : exprs.join(' AND '),
		orMatch: exprs.length > 1 ? exprs.join(' OR ') : null,
		clauseCount: exprs.length,
		hasSingleCjk,
	}
}
