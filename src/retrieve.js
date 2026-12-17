/**
 * Hybrid retrieval over verbatim raw fragments (segmented CJK FTS5 + trigram
 * companion + optional contiguous vector index + 2-hop graph expansion, fused
 * with balanced RRF, floored recency decay, project-scope boost, and
 * fact-conflict downranking).
 *
 * @module @local/dsh-mind/retrieve
 */

const RRF_K = 60
const DEFAULT_LIMIT = 8
export const MIN_VECTOR_SIMILARITY = 0.46
const DAY_MS = 86_400_000
const RECENCY_HALF_LIFE_DAYS = 30
const RECENCY_FLOOR = 0.5

/**
 * Floored exponential recency decay with a 30-day half-life and a 0.5 floor
 * so timeless older facts/decisions are never crushed to zero.
 *
 * @param ageDays - age of the fragment in days.
 * @returns multiplier in `[0.5, 1.0]`.
 */
export function recencyMultiplier(ageDays) {
	return Math.max(RECENCY_FLOOR, Math.pow(0.5, Math.max(0, Number(ageDays) || 0) / RECENCY_HALF_LIFE_DAYS))
}

/**
 * Downrank a verbatim raw row if an active bi-temporal fact (`mem_fact`)
 * supersedes its older value, while protecting raws cited by active facts.
 *
 * @param row - candidate raw row `{ id, text, ts }`.
 * @param activeFacts - active facts `{ id, subject, predicate, object, validFrom, supersedesId, sourceRawIds }`.
 * @param supersededFactRawIds - optional Set of raw IDs cited only by superseded facts.
 * @returns multiplier in `(0, 1.0]`.
 */
export function conflictDownrankMultiplier(row, activeFacts = [], supersededFactRawIds = null) {
	if (!row || !row.id) return 1.0
	const facts = Array.isArray(activeFacts) ? activeFacts : []
	for (const fact of facts) {
		if (Array.isArray(fact?.sourceRawIds) && fact.sourceRawIds.includes(row.id)) {
			return 1.0
		}
	}
	if (supersededFactRawIds instanceof Set && supersededFactRawIds.has(row.id)) {
		return 0.35
	}
	const text = typeof row.text === 'string' ? row.text.toLowerCase() : ''
	if (text === '' || !Number.isFinite(row.ts)) return 1.0

	for (const fact of facts) {
		if (!fact || !Number.isFinite(fact.validFrom)) continue
		if (row.ts >= fact.validFrom) continue
		const subj = typeof fact.subject === 'string' ? fact.subject.trim().toLowerCase() : ''
		const pred = typeof fact.predicate === 'string' ? fact.predicate.trim().toLowerCase() : ''
		const obj = typeof fact.object === 'string' ? fact.object.trim().toLowerCase() : ''
		if (subj.length < 2 || obj === '') continue
		const hasSubj = text.includes(subj)
		const hasPred = pred.length >= 2 && text.includes(pred)
		if ((hasSubj && (hasPred || fact.supersedesId !== null)) && !text.includes(obj)) {
			return 0.45
		}
	}
	return 1.0
}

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

function rowMultiplier(row, nowMs, scope, activeFacts, supersededRawIds) {
	let mult = 1.0
	if (Number.isFinite(row?.ts) && nowMs > row.ts) {
		const ageDays = (nowMs - row.ts) / DAY_MS
		mult *= recencyMultiplier(ageDays)
	}
	if (row?.role === 'user') mult *= 1.04
	else if (row?.role === 'assistant') mult *= 0.96
	if (scope?.kind === 'project' && row?.scopeKind === 'project' && row?.scopeKey === scope.key) {
		mult *= 1.2
	}
	if (activeFacts.length > 0 || (supersededRawIds && supersededRawIds.size > 0)) {
		mult *= conflictDownrankMultiplier(row, activeFacts, supersededRawIds)
	}
	return mult
}

/**
 * Search verbatim raw fragments by segmented CJK/code FTS5 and optional
 * vector similarity, fused with balanced Reciprocal Rank Fusion (RRF).
 *
 * Supports SQL/index-level pre-filtering via `scope`, `since` (epoch ms), `role`,
 * and `includePerson` (default true for project retrieval).
 *
 * @param store - opened mind store.
 * @param options - `{ query, scope?, includePerson?, since?, role?, queryVector?, limit?, now?, activeFacts?, semanticOnly? }`.
 * @returns `{ rows: Array<{ id, text, role, ts, sessionId, seq, scopeKind, scopeKey, matchedExcerpt?, matchedChunkIdx? }> }`.
 */
export function searchRaws(store, options = {}) {
	const query = typeof options.query === 'string' ? options.query.trim() : ''
	if (!query) return { rows: [] }
	const scope = options.scope
	const includePerson = options.includePerson !== false
	const since = Number.isFinite(options.since) ? options.since : undefined
	const role = typeof options.role === 'string' && options.role !== '' ? options.role : undefined
	const nowMs = Number.isFinite(options.now) ? options.now : Date.now()
	const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : DEFAULT_LIMIT
	const candidateLimit = Math.max(limit * 3, 20)
	const semanticOnly = options.semanticOnly === true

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
		else if (row.matchedExcerpt !== undefined && byId.get(row.id).matchedExcerpt === undefined) {
			byId.set(row.id, { ...byId.get(row.id), matchedExcerpt: row.matchedExcerpt, matchedChunkIdx: row.matchedChunkIdx })
		}
		scores.set(row.id, (scores.get(row.id) ?? 0) + delta)
		if (leg) markLeg(row, leg)
	}
	const addRank = (row, rank, weight = 1, leg) => {
		addScore(row, weight / (RRF_K + rank + 1), leg)
	}

	// 1. Primary lexical leg: segmented CJK + code FTS5 with graded quorum matching
	let segHitsCount = 0
	let hasSingleCjk = false
	if (!semanticOnly && typeof store.searchRawSegmented === 'function') {
		try {
			const seg = store.searchRawSegmented({ query, scope, includePerson, since, role, limit: candidateLimit })
			hasSingleCjk = seg.hasSingleCjk === true
			const andHits = Array.isArray(seg.andHits) ? seg.andHits : []
			const quorumHits = Array.isArray(seg.quorumHits) ? seg.quorumHits : []
			const orOnlyHits = Array.isArray(seg.orOnlyHits) ? seg.orOnlyHits : (Array.isArray(seg.orHits) ? seg.orHits : [])
			andHits.forEach((row, index) => addRank(row, index, 1.4, 'keyword'))
			quorumHits.forEach((row, index) => addRank(row, index, 0.95, 'keyword'))
			orOnlyHits.forEach((row, index) => addRank(row, index, 0.55, 'keyword'))
			segHitsCount = andHits.length + quorumHits.length + orOnlyHits.length
		} catch {
			segHitsCount = 0
		}
	}

	// 2. Companion trigram FTS5 leg (covers arbitrary 3+ char substrings & symbols).
	let trigramCount = 0
	if (!semanticOnly && segHitsCount < candidateLimit) {
		const match = buildFtsMatch(query)
		if (match) {
			try {
				const ftsHits = store.searchRawText({ match, scope, includePerson, since, role, limit: candidateLimit })
				trigramCount = ftsHits.length
				const triWeight = segHitsCount > 0 ? 0.25 : 1.0
				ftsHits.forEach((row, index) => addRank(row, index, triWeight, 'keyword'))
			} catch {
				trigramCount = 0
			}
		}
	}

	// 3. Last-resort LIKE fallback
	if (!semanticOnly && ((segHitsCount === 0 && trigramCount === 0) || (hasSingleCjk && segHitsCount === 0))) {
		try {
			const likeHits = store.findRaw({ query, scope, includePerson, since, role, limit: candidateLimit })
			likeHits.forEach((row, index) => addRank(row, index, 0.9, 'keyword'))
		} catch {
			// Best-effort fallback.
		}
	}

	// 4. Vector leg (optional): full-corpus contiguous flat index with inclusive scope
	const queryVector = options.queryVector
	const hasQueryVec = ArrayBuffer.isView(queryVector) || (Array.isArray(queryVector) && queryVector.length > 0)
	if (hasQueryVec) {
		let vecHits = []
		try {
			vecHits = store.searchRawByVector({
				vector: queryVector,
				scope,
				includePerson,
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

	// 5. 2-Hop Local Entity Graph leg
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
					for (const row of store.getRawsByIds(missingIds, { scope, includePerson, since, role })) {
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

	// 6. Active fact conflict downranking
	let activeFacts = Array.isArray(options.activeFacts) ? options.activeFacts : []
	if (!semanticOnly && activeFacts.length === 0 && typeof store.searchFacts === 'function') {
		try {
			activeFacts = store.searchFacts({ query, scope, limit: 4 })
			if (scope?.kind === 'project' && includePerson) {
				const personFacts = store.searchFacts({ query, scope: { kind: 'person', key: '' }, limit: 3 })
				const seenFactIds = new Set(activeFacts.map((f) => f.id))
				for (const pf of personFacts) {
					if (!seenFactIds.has(pf.id)) activeFacts.push(pf)
				}
			}
		} catch {
			activeFacts = []
		}
	}
	const supersededRawIds = options.supersededRawIds instanceof Set ? options.supersededRawIds : null

	const finalScores = new Map()
	for (const [id, rawScore] of scores.entries()) {
		finalScores.set(id, rawScore * rowMultiplier(byId.get(id), nowMs, scope, activeFacts, supersededRawIds))
	}

	const topRows = [...finalScores.entries()]
		.sort((a, b) => b[1] - a[1] || ((byId.get(b[0])?.ts ?? 0) - (byId.get(a[0])?.ts ?? 0)))
		.slice(0, limit)
		.map(([id]) => byId.get(id))

	const enrichedRows = typeof store.resolveRawExcerpts === 'function'
		? store.resolveRawExcerpts(topRows, { query, vector: hasQueryVec ? queryVector : null })
		: topRows

	const rows = enrichedRows.map((row) => {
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
		if (row.matchedExcerpt !== undefined) out.matchedExcerpt = row.matchedExcerpt
		if (row.matchedChunkIdx !== undefined) out.matchedChunkIdx = row.matchedChunkIdx
		if (legsById !== null) {
			const legs = legsById.get(row.id)
			if (legs && legs.size > 1 && legs.has('keyword')) out.matchKind = 'hybrid'
			else if (legs && legs.has('semantic')) out.matchKind = 'semantic'
			else if (legs && legs.has('graph')) out.matchKind = 'graph'
			else out.matchKind = 'keyword'
		}
		return out
	})

	return { rows }
}
