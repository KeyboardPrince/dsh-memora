/**
 * Hybrid retrieval over verbatim raw fragments (segmented CJK FTS5 + trigram
 * companion + optional contiguous vector index, fused with balanced RRF and
 * gentle recency/speaker modulation).
 *
 * @module @local/dsh-mind/retrieve
 */

const RRF_K = 60
const DEFAULT_LIMIT = 8
const MIN_VECTOR_SIMILARITY = 0.32
const DAY_MS = 86_400_000
const RECENCY_TAU_DAYS = 90

/**
 * Build a safe FTS5 MATCH expression from a free-text query.
 * Returns null when no searchable tokens exist.
 */
export function buildFtsMatch(query) {
	if (typeof query !== 'string') return null
	const cleaned = query.replace(/["'`()*:^~+-]/g, ' ').trim()
	if (!cleaned) return null
	const tokens = cleaned
		.split(/\s+/)
		.map((t) => t.trim())
		.filter((t) => t.length > 0)
	if (tokens.length === 0) return null
	return tokens.map((t) => '"' + t.replace(/"/g, '') + '"').join(' OR ')
}

function recencySpeakerBoost(row, nowMs) {
	let mult = 1.0
	if (Number.isFinite(row?.ts) && nowMs > row.ts) {
		const ageDays = (nowMs - row.ts) / DAY_MS
		mult *= 0.92 + 0.08 * Math.exp(-ageDays / RECENCY_TAU_DAYS)
	}
	if (row?.role === 'user') mult *= 1.03
	else if (row?.role === 'assistant') mult *= 0.97
	return mult
}

/**
 * Search verbatim raw fragments by segmented CJK/code FTS5 and optional
 * vector similarity, fused with balanced Reciprocal Rank Fusion (RRF).
 *
 * Supports SQL/index-level pre-filtering via `scope`, `since` (epoch ms), and `role`.
 *
 * @param store - opened mind store.
 * @param options - `{ query, scope?, since?, role?, queryVector?, limit?, now? }`.
 * @returns `{ rows: Array<{ id, text, role, ts, sessionId, seq, scopeKind, scopeKey }> }`.
 */
export function searchRaws(store, options = {}) {
	const query = typeof options.query === 'string' ? options.query.trim() : ''
	if (!query) return { rows: [] }
	const scope = options.scope
	const since = Number.isFinite(options.since) ? options.since : undefined
	const role = typeof options.role === 'string' && options.role !== '' ? options.role : undefined
	const nowMs = Number.isFinite(options.now) ? options.now : Date.now()
	const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : DEFAULT_LIMIT
	const candidateLimit = Math.max(limit * 3, 20)

	const scores = new Map()
	const byId = new Map()
	const includeMatchKind = options.includeMatchKind === true
	const legsById = includeMatchKind ? new Map() : null
	const markLeg = (row, leg) => {
		if (legsById === null || !row || !row.id) return
		let set = legsById.get(row.id)
		if (set === undefined) {
			set = new Set()
			legsById.set(row.id, set)
		}
		set.add(leg)
	}
	const addScore = (row, delta, leg) => {
		if (!row || !row.id) return
		if (!byId.has(row.id)) byId.set(row.id, row)
		scores.set(row.id, (scores.get(row.id) ?? 0) + delta)
		if (leg) markLeg(row, leg)
	}
	const addRank = (row, rank, weight = 1, leg) => {
		addScore(row, weight / (RRF_K + rank + 1), leg)
	}

	// 1. Primary lexical leg: segmented CJK bi-gram + code FTS5 (no LIKE scan)
	let segHitsCount = 0
	let hasSingleCjk = false
	if (typeof store.searchRawSegmented === 'function') {
		try {
			const seg = store.searchRawSegmented({ query, scope, since, role, limit: candidateLimit })
			hasSingleCjk = seg.hasSingleCjk === true
			seg.andHits.forEach((row, index) => addRank(row, index, 1.15, 'keyword'))
			seg.orHits.forEach((row, index) => addRank(row, index, 0.65, 'keyword'))
			segHitsCount = seg.andHits.length + seg.orHits.length
		} catch {
			segHitsCount = 0
		}
	}

	// 2. Companion trigram FTS5 leg (covers arbitrary 3+ char substrings & symbols).
	// Weighted gently when segmented FTS already answered so lexical weight stays
	// balanced (~1.0–1.25) against the vector leg (1.0).
	let trigramCount = 0
	if (segHitsCount < candidateLimit) {
		const match = buildFtsMatch(query)
		if (match) {
			try {
				const ftsHits = store.searchRawText({ match, scope, since, role, limit: candidateLimit })
				trigramCount = ftsHits.length
				const triWeight = segHitsCount > 0 ? 0.25 : 1.0
				ftsHits.forEach((row, index) => addRank(row, index, triWeight, 'keyword'))
			} catch {
				trigramCount = 0
			}
		}
	}

	// 3. Last-resort LIKE fallback: only runs when inverted indexes found nothing
	// (or for a 1-char CJK query that may live inside an unsplit compound word).
	if ((segHitsCount === 0 && trigramCount === 0) || (hasSingleCjk && segHitsCount === 0)) {
		try {
			const likeHits = store.findRaw({ query, scope, since, role, limit: candidateLimit })
			likeHits.forEach((row, index) => addRank(row, index, 0.9, 'keyword'))
		} catch {
			// Best-effort fallback.
		}
	}

	// 4. Vector leg (optional): full-corpus contiguous flat index with pre-filtering
	const queryVector = options.queryVector
	if (ArrayBuffer.isView(queryVector) || (Array.isArray(queryVector) && queryVector.length > 0)) {
		let vecHits = []
		try {
			vecHits = store.searchRawByVector({
				vector: queryVector,
				scope,
				since,
				role,
				topK: candidateLimit,
				minSimilarity: MIN_VECTOR_SIMILARITY,
			})
		} catch {
			vecHits = []
		}
		const filtered = vecHits.filter((row) => Number.isFinite(row.similarity) && row.similarity >= MIN_VECTOR_SIMILARITY)
		filtered.forEach((row, index) => {
			addRank(row, index, 1.0, 'semantic')
			addScore(row, 0.002 * row.similarity, 'semantic')
		})
	}

	// 5. 2-Hop Local Entity Graph leg: bridges disconnected turns linked via
	// shared files, error codes, symbols, or tech entities (multi-hop recall).
	if (typeof store.expandGraph === 'function' && typeof store.getRawsByIds === 'function') {
		try {
			const expanded = store.expandGraph({ query, scope, since, limit: candidateLimit })
			if (expanded && expanded.rawScores && expanded.rawScores.size > 0) {
				const rankedGraphIds = [...expanded.rawScores.entries()]
					.sort((a, b) => b[1] - a[1])
					.slice(0, candidateLimit)
					.map(([id]) => id)
				const missingIds = rankedGraphIds.filter((id) => !byId.has(id))
				if (missingIds.length > 0) {
					for (const row of store.getRawsByIds(missingIds, { scope, since, role })) {
						if (!byId.has(row.id)) byId.set(row.id, row)
					}
				}
				let gRank = 0
				for (const id of rankedGraphIds) {
					const row = byId.get(id)
					if (!row) continue
					addRank(row, gRank, 0.55, 'graph')
					gRank += 1
				}
			}
		} catch {
			// Best-effort associative graph expansion.
		}
	}

	const finalScores = new Map()
	for (const [id, rawScore] of scores.entries()) {
		finalScores.set(id, rawScore * recencySpeakerBoost(byId.get(id), nowMs))
	}

	const rows = [...finalScores.entries()]
		.sort((a, b) => b[1] - a[1] || ((byId.get(b[0])?.ts ?? 0) - (byId.get(a[0])?.ts ?? 0)))
		.slice(0, limit)
		.map(([id]) => {
			const row = byId.get(id)
			const out = {
				id: row.id,
				text: row.text,
				role: row.role,
				ts: row.ts,
				sessionId: row.sessionId,
				seq: row.seq,
				scopeKind: row.scopeKind,
				scopeKey: row.scopeKey,
			}
			if (legsById !== null) {
				const legs = legsById.get(id)
				if (legs && legs.size > 1) out.matchKind = 'hybrid'
				else if (legs && legs.has('semantic')) out.matchKind = 'semantic'
				else if (legs && legs.has('graph')) out.matchKind = 'graph'
				else out.matchKind = 'keyword'
			}
			return out
		})

	return { rows }
}
