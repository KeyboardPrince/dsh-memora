/** Hybrid retrieval over verbatim raw fragments (segmented CJK FTS5 + trigram companion + optional contiguous vector index + 2-hop graph expansion, fused with balanced RRF, floored recency decay, project-scope boost, and fact-conflict downranking). */

const RRF_K = 60
const DEFAULT_LIMIT = 8
export const MIN_VECTOR_SIMILARITY = 0.46
const DAY_MS = 86_400_000
const RECENCY_HALF_LIFE_DAYS = 30
const RECENCY_FLOOR = 0.5

/** Effective activity timestamp combining creation/update ts and last usage timestamp. */
export function effectiveActivityTs(ts, lastUsedAt) {
	const base = Number.isFinite(ts) ? ts : 0
	return Number.isFinite(lastUsedAt) ? Math.max(base, lastUsedAt) : base
}

/** Floored exponential recency decay with a 30-day base half-life extended logarithmically by useCount (capped at 50) and a 0.5 floor. */
export function recencyMultiplier(ageDays, useCount = 0) {
	const cappedUses = Math.min(50, Math.max(0, Number(useCount) || 0))
	const effectiveHalfLife = RECENCY_HALF_LIFE_DAYS * (1 + 0.35 * Math.log1p(cappedUses))
	return Math.max(RECENCY_FLOOR, Math.pow(0.5, Math.max(0, Number(ageDays) || 0) / effectiveHalfLife))
}

/** Downrank a verbatim raw row if an active bi-temporal fact (`mem_fact`) */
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

/** Build a safe FTS5 MATCH expression from a free-text query. */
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

const CODE_OR_SYMBOL_TERM_RE =
	/[_/:=\\]|::|->|\.(?:js|mjs|cjs|ts|tsx|jsx|py|go|rs|java|json|yml|yaml|sql|md|sh|conf|toml|env|css|html)\b|^[A-Z][A-Z0-9]*_[A-Z0-9_]+$/

/** Parse a raw search query into quoted phrases, positive terms, and -excluded terms. */
export function parseRawSearchQuery(query) {
	if (typeof query !== 'string' || query.trim() === '') {
		return { ok: false, code: 'invalid_query', message: 'Query must be a non-empty string.' }
	}
	const raw = query.trim()
	const quotedPhrases = []
	const positiveTerms = []
	const excludedTerms = []

	// Match optional leading '-' followed by a quoted phrase ("..." or “...”) or non-whitespace token.
	const tokenRe = /(^|\s)(-)?(?:"([^"]*)"|“([^”]*)”|(\S+))/g
	let m
	while ((m = tokenRe.exec(raw)) !== null) {
		const isNeg = m[2] === '-'
		const quoted = m[3] !== undefined ? m[3] : m[4]
		if (quoted !== undefined) {
			const cleanPhrase = quoted.trim()
			if (cleanPhrase === '') continue
			if (isNeg) excludedTerms.push(cleanPhrase)
			else quotedPhrases.push(cleanPhrase)
			continue
		}
		const word = (m[5] || '').trim()
		if (word === '') continue
		if (isNeg) {
			if (word !== '') excludedTerms.push(word)
		} else {
			positiveTerms.push(word)
		}
	}

	if (quotedPhrases.length === 0 && positiveTerms.length === 0) {
		return {
			ok: false,
			code: 'invalid_query',
			message: 'Exclusion-only queries are not allowed; include at least one positive term or quoted phrase.',
		}
	}

	const hasCodeOrSymbol = positiveTerms.some((term) => CODE_OR_SYMBOL_TERM_RE.test(term))
	const hasExactSyntax = quotedPhrases.length > 0 || excludedTerms.length > 0 || hasCodeOrSymbol
	const positiveQuery = [...quotedPhrases, ...positiveTerms].join(' ')

	return {
		ok: true,
		raw,
		quotedPhrases,
		positiveTerms,
		excludedTerms,
		positiveQuery,
		hasExactSyntax,
	}
}

/** Strictly verify that text contains every quoted phrase & positive term and zero excluded terms (case-insensitive). */
export function matchesExactQuery(text, parsed) {
	if (!parsed || parsed.ok !== true || typeof text !== 'string') return false
	const lower = text.toLowerCase()
	for (const phrase of parsed.quotedPhrases) {
		if (!lower.includes(phrase.toLowerCase())) return false
	}
	for (const term of parsed.positiveTerms) {
		if (!lower.includes(term.toLowerCase())) return false
	}
	for (const excl of parsed.excludedTerms) {
		if (lower.includes(excl.toLowerCase())) return false
	}
	return true
}

/** Merge overlapping/contiguous (sessionId, seq) context windows and cap total expanded rows. */
export function mergeContextWindows(windows, { maxTotalRows = 24 } = {}) {
	const cap = Math.max(1, Number.isInteger(maxTotalRows) ? maxTotalRows : 24)
	const bySession = new Map()
	for (const win of Array.isArray(windows) ? windows : []) {
		const rows = Array.isArray(win?.rows) ? win.rows : []
		for (const row of rows) {
			if (!row || typeof row.sessionId !== 'string' || !Number.isFinite(row.seq)) continue
			let map = bySession.get(row.sessionId)
			if (!map) {
				map = new Map()
				bySession.set(row.sessionId, map)
			}
			const key = row.id || `${row.sessionId}#${row.seq}`
			if (!map.has(key)) map.set(key, row)
		}
	}

	const spans = []
	let totalRows = 0
	let truncated = false

	for (const [sessionId, rowMap] of bySession.entries()) {
		const sorted = [...rowMap.values()].sort((a, b) => a.seq - b.seq)
		let current = null
		for (const row of sorted) {
			if (totalRows >= cap) {
				truncated = true
				break
			}
			if (current === null || row.seq > current.endSeq + 1) {
				current = { sessionId, startSeq: row.seq, endSeq: row.seq, rows: [row] }
				spans.push(current)
			} else {
				current.endSeq = Math.max(current.endSeq, row.seq)
				current.rows.push(row)
			}
			totalRows += 1
		}
		if (truncated) break
	}

	return { spans, totalRows, truncated }
}

function rowMultiplier(row, nowMs, scope, activeFacts, supersededRawIds) {
	let mult = 1.0
	const activeTs = effectiveActivityTs(row?.ts, row?.lastUsedAt)
	if (activeTs > 0 && nowMs > activeTs) {
		const ageDays = (nowMs - activeTs) / DAY_MS
		mult *= recencyMultiplier(ageDays, row?.useCount ?? 0)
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

/** Search verbatim raw fragments by segmented CJK/code FTS5 and optional vector similarity, fused with balanced Reciprocal Rank Fusion (RRF). */
export function searchRaws(store, options = {}) {
	const query = typeof options.query === 'string' ? options.query.trim() : ''
	if (!query) return { rows: [], effectiveMode: options.mode === 'exact' ? 'exact' : 'hybrid', autoRoutedExact: false }
	const parsed = parseRawSearchQuery(query)
	if (!parsed.ok) {
		return {
			rows: [],
			effectiveMode: options.mode === 'exact' ? 'exact' : 'hybrid',
			autoRoutedExact: false,
			invalidQuery: { code: parsed.code, message: parsed.message },
			parsedQuery: parsed,
		}
	}

	const scope = options.scope
	const includePerson = options.includePerson !== false
	const since = Number.isFinite(options.since) ? options.since : undefined
	const until = Number.isFinite(options.until) ? options.until : undefined
	const sessionId = typeof options.sessionId === 'string' && options.sessionId !== '' ? options.sessionId : undefined
	const role = typeof options.role === 'string' && options.role !== '' ? options.role : undefined
	const nowMs = Number.isFinite(options.now) ? options.now : Date.now()
	const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : DEFAULT_LIMIT
	const candidateLimit = Math.max(limit * 3, 20)
	const semanticOnly = options.semanticOnly === true

	const modeArg = options.mode
	const explicitExact = modeArg === 'exact'
	const explicitHybrid = modeArg === 'hybrid'
	const autoRoutedExact = !explicitExact && !explicitHybrid && !semanticOnly && parsed.hasExactSyntax === true
	const effectiveMode = explicitExact || autoRoutedExact ? 'exact' : 'hybrid'

	const positiveQuery = parsed.positiveQuery
	const includeMatchKind = options.includeMatchKind === true

	// --- STRICT EXACT MODE ---
	if (effectiveMode === 'exact') {
		const scores = new Map()
		const byId = new Map()
		const addExactScore = (row, delta) => {
			if (!row || !row.id || !matchesExactQuery(row.text, parsed)) return
			if (!byId.has(row.id)) byId.set(row.id, row)
			else if (row.matchedExcerpt !== undefined && byId.get(row.id).matchedExcerpt === undefined) {
				byId.set(row.id, { ...byId.get(row.id), matchedExcerpt: row.matchedExcerpt, matchedChunkIdx: row.matchedChunkIdx })
			}
			scores.set(row.id, (scores.get(row.id) ?? 0) + delta)
		}
		const addExactRank = (row, rank, weight) => addExactScore(row, weight / (RRF_K + rank + 1))

		// 1. Segmented FTS5 AND-only leg (zero quorum/or degradation)
		if (typeof store.searchRawSegmented === 'function') {
			try {
				const seg = store.searchRawSegmented({
					query: positiveQuery,
					scope,
					includePerson,
					since,
					until,
					sessionId,
					role,
					limit: candidateLimit,
				})
				const andHits = Array.isArray(seg.andHits) ? seg.andHits : []
				andHits.forEach((row, index) => addExactRank(row, index, 1.4))
			} catch {
				// Best-effort FTS leg.
			}
		}

		// 2. Companion trigram FTS5 leg
		if (byId.size < candidateLimit && typeof store.searchRawText === 'function') {
			const match = buildFtsMatch(positiveQuery)
			if (match) {
				try {
					const ftsHits = store.searchRawText({
						match,
						scope,
						includePerson,
						since,
						until,
						sessionId,
						role,
						limit: candidateLimit,
					})
					ftsHits.forEach((row, index) => addExactRank(row, index, 1.0))
				} catch {
					// Best-effort trigram leg.
				}
			}
		}

		// 3. LIKE fallback for quoted phrases, symbols, or short (<3-char) CJK
		if (byId.size < limit && typeof store.findRaw === 'function') {
			const anchorTerm = parsed.quotedPhrases[0] ?? parsed.positiveTerms[0] ?? positiveQuery
			try {
				const likeHits = store.findRaw({
					query: anchorTerm,
					scope,
					includePerson,
					since,
					until,
					sessionId,
					role,
					limit: Math.max(candidateLimit, 50),
				})
				likeHits.forEach((row, index) => addExactRank(row, index, 0.9))
			} catch {
				// Best-effort LIKE fallback.
			}
		}

		const finalScores = new Map()
		for (const [id, rawScore] of scores.entries()) {
			const row = byId.get(id)
			const scopeBoost =
				scope?.kind === 'project' && row?.scopeKind === 'project' && row?.scopeKey === scope.key ? 1.05 : 1.0
			finalScores.set(id, rawScore * scopeBoost)
		}

		const topRows = [...finalScores.entries()]
			.sort((a, b) => b[1] - a[1] || ((byId.get(b[0])?.ts ?? 0) - (byId.get(a[0])?.ts ?? 0)))
			.slice(0, limit)
			.map(([id]) => byId.get(id))

		const enrichedRows = typeof store.resolveRawExcerpts === 'function'
			? store.resolveRawExcerpts(topRows, { query: positiveQuery, vector: null })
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
			if (includeMatchKind) out.matchKind = 'exact'
			return out
		})

		return { rows, effectiveMode: 'exact', autoRoutedExact, parsedQuery: parsed }
	}

	// --- HYBRID MODE ---
	const scores = new Map()
	const byId = new Map()
	const legsById = includeMatchKind ? new Map() : null
	const andHitSet = new Set()
	const vecHitSet = new Set()
	const excludedLower = parsed.excludedTerms.map((t) => t.toLowerCase())
	const isExcludedRow = (row) => {
		if (excludedLower.length === 0) return false
		const lower = typeof row?.text === 'string' ? row.text.toLowerCase() : ''
		return excludedLower.some((term) => lower.includes(term))
	}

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
		if (isExcludedRow(row)) return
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
			const seg = store.searchRawSegmented({
				query: positiveQuery,
				scope,
				includePerson,
				since,
				until,
				sessionId,
				role,
				limit: candidateLimit,
			})
			hasSingleCjk = seg.hasSingleCjk === true
			const andHits = Array.isArray(seg.andHits) ? seg.andHits : []
			const quorumHits = Array.isArray(seg.quorumHits) ? seg.quorumHits : []
			const orOnlyHits = Array.isArray(seg.orOnlyHits) ? seg.orOnlyHits : (Array.isArray(seg.orHits) ? seg.orHits : [])
			andHits.forEach((row, index) => {
				if (row && row.id && !isExcludedRow(row)) andHitSet.add(row.id)
				addRank(row, index, 1.4, 'keyword')
			})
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
		const match = buildFtsMatch(positiveQuery)
		if (match) {
			try {
				const ftsHits = store.searchRawText({
					match,
					scope,
					includePerson,
					since,
					until,
					sessionId,
					role,
					limit: candidateLimit,
				})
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
			const likeHits = store.findRaw({
				query: parsed.quotedPhrases[0] ?? parsed.positiveTerms[0] ?? positiveQuery,
				scope,
				includePerson,
				since,
				until,
				sessionId,
				role,
				limit: candidateLimit,
			})
			likeHits.forEach((row, index) => {
				if (row && row.id && !isExcludedRow(row) && matchesExactQuery(row.text, parsed)) {
					andHitSet.add(row.id)
				}
				addRank(row, index, 0.9, 'keyword')
			})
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
				until,
				sessionId,
				role,
				topK: candidateLimit,
				minSimilarity: MIN_VECTOR_SIMILARITY,
			})
		} catch {
			vecHits = []
		}
		const filtered = vecHits.filter((row) => Number.isFinite(row.similarity) && row.similarity >= MIN_VECTOR_SIMILARITY)
		filtered.forEach((row, index) => {
			if (row && row.id && !isExcludedRow(row)) vecHitSet.add(row.id)
			addRank(row, index, 1.0, 'semantic')
			addScore(row, 0.002 * row.similarity, 'semantic')
		})
	}

	// 5. 2-Hop Local Entity Graph leg
	const graphMode = typeof options.graphMode === 'string' ? options.graphMode : 'legacy'
	const rawGraphWeight = options.graphWeight
	const graphWeight = Number.isFinite(rawGraphWeight) ? Math.max(0, Number(rawGraphWeight)) : 0.55
	if (
		graphMode !== 'off' &&
		graphWeight > 0 &&
		typeof store.expandGraph === 'function' &&
		typeof store.getRawsByIds === 'function'
	) {
		try {
			const expanded = store.expandGraph({ query: positiveQuery, scope, since, limit: candidateLimit })
			if (expanded && expanded.rawScores && expanded.rawScores.size > 0) {
				const rankedGraphIds = [...expanded.rawScores.entries()]
					.sort((a, b) => b[1] - a[1])
					.slice(0, candidateLimit)
					.map(([id]) => id)
				const missingIds = rankedGraphIds.filter((id) => !byId.has(id))
				if (missingIds.length > 0) {
					for (const row of store.getRawsByIds(missingIds, { scope, includePerson, since, until, sessionId, role })) {
						if (!byId.has(row.id) && !isExcludedRow(row)) byId.set(row.id, row)
					}
				}
				let gRank = 0
				for (const id of rankedGraphIds) {
					const row = byId.get(id)
					if (!row || isExcludedRow(row)) continue
					if (Number.isFinite(until) && Number.isFinite(row.ts) && row.ts > until) continue
					if (sessionId && row.sessionId !== sessionId) continue
					addRank(row, gRank, graphWeight, 'graph')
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
			activeFacts = store.searchFacts({ query: positiveQuery, scope, limit: 4 })
			if (scope?.kind === 'project' && includePerson) {
				const personFacts = store.searchFacts({ query: positiveQuery, scope: { kind: 'person', key: '' }, limit: 3 })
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

	// 7. Bounded cold-lexical floor (at most 1 coldEligibleNoVector andHit promoted above vector-only rows, never overriding dual-leg hot rows)
	if (!semanticOnly && andHitSet.size > 0 && typeof store.getRawVectorStatus === 'function') {
		const andIds = [...andHitSet].filter((id) => finalScores.has(id))
		if (andIds.length > 0) {
			try {
				const statusMap = store.getRawVectorStatus(andIds, { now: nowMs })
				const coldCandidates = andIds
					.filter((id) => statusMap.get(id)?.coldEligibleNoVector === true)
					.sort((a, b) => (finalScores.get(b) ?? 0) - (finalScores.get(a) ?? 0))
				if (coldCandidates.length > 0) {
					const bestColdId = coldCandidates[0]
					let maxVecOnlyScore = -Infinity
					let hasHigherDualHot = false
					for (const [id, sc] of finalScores.entries()) {
						const isDualHot = andHitSet.has(id) && vecHitSet.has(id)
						if (isDualHot && sc > (finalScores.get(bestColdId) ?? 0)) {
							hasHigherDualHot = true
						}
						if (!andHitSet.has(id) && vecHitSet.has(id) && sc > maxVecOnlyScore) {
							maxVecOnlyScore = sc
						}
					}
					if (!hasHigherDualHot && Number.isFinite(maxVecOnlyScore) && (finalScores.get(bestColdId) ?? 0) <= maxVecOnlyScore) {
						finalScores.set(bestColdId, maxVecOnlyScore + 1e-6)
					}
				}
			} catch {
				// Best-effort cold floor.
			}
		}
	}

	const topRows = [...finalScores.entries()]
		.sort((a, b) => b[1] - a[1] || ((byId.get(b[0])?.ts ?? 0) - (byId.get(a[0])?.ts ?? 0)))
		.slice(0, limit)
		.map(([id]) => byId.get(id))

	const enrichedRows = typeof store.resolveRawExcerpts === 'function'
		? store.resolveRawExcerpts(topRows, { query: positiveQuery, vector: hasQueryVec ? queryVector : null })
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

	return { rows, effectiveMode: 'hybrid', autoRoutedExact: false, parsedQuery: parsed }
}
