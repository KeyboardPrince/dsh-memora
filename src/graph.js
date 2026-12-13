/**
 * Bi-temporal structured fact ledger (`mem_fact`) + lightweight SQLite 2-Hop
 * entity knowledge graph (`mem_node` / `mem_edge`).
 *
 * Zero external graph database, zero LLM dependency:
 * 1. Deterministically extracts high-signal engineering entities (file paths,
 *    error codes, backtick code symbols, tech/package names, topic tags) from
 *    every raw turn, engineering digest, and structured fact.
 * 2. Stores canonical entity co-occurrence and causal (`causes` / `fixes`)
 *    edges inside `mind.db`.
 * 3. Expands queries via 1-hop & 2-hop degree-damped graph walks in < 1ms,
 *    surfacing connected memories that share zero literal keywords with the
 *    query (e.g. `SQLITE_BUSY -> src/db.js -> PRAGMA busy_timeout`).
 * 4. Versions evolving facts with `valid_from` / `valid_to` / `supersedes_id`
 *    so current truth never collides with superseded historical decisions while
 *    preserving full point-in-time auditability.
 *
 * @module @local/dsh-mind/graph
 */

import { randomBytes } from 'node:crypto'

import { PERSON_SCOPE_KEY, SCOPE_PERSON, SCOPE_PROJECT } from './scope.js'
import { buildSegmentedQuery, tokenizeForIndex } from './tokenize.js'

const MAX_ENTITIES_PER_TEXT = 14
const MAX_PAIR_NODES = 10

const FILE_PATH_RE =
	/(?:^|[\s(`"'：:（,，])((?:[a-zA-Z0-9_.-]+\/)+[a-zA-Z0-9_.-]+\.[a-zA-Z0-9]{1,8}|[a-zA-Z0-9_.-]+\.(?:js|mjs|cjs|ts|tsx|jsx|py|rs|go|md|json|yml|yaml|sql|db|css|html|sh|ps1))\b/g
const ERROR_CODE_RE =
	/\b(?:SQLITE_[A-Z_]+|ERR_[A-Z0-9_]+|E(?:NOENT|ACCES|PERM|EXIST|CONNREFUSED|TIMEDOUT|BUSY|AGAIN|PIPE|NOTDIR|ISDIR)|[A-Z][a-zA-Z]+Error|HTTP\s+[45]\d\d)\b/g
const BACKTICK_RE = /`([^`\n]{2,48})`/g
const PACKAGE_HYPHEN_RE = /\b([a-z][a-z0-9]*(?:-[a-z0-9]+)+)\b/gi
const TOPIC_TAG_RE = /\[专题[:：]([^\]\s]{1,32})\]/g
const KNOWN_TECH_RE =
	/\b(?:SQLite|PostgreSQL|Postgres|MySQL|MongoDB|Redis|Qdrant|Milvus|Neo4j|Docker|Kubernetes|K8s|Windows|NTFS|Linux|macOS|Node\.?js|DeepSeek|OpenAI|Anthropic|React|Vue|Electron|Tauri|Cordis|Vitest|Jest|ONNX|WAL|FTS5|RRF|BM25|JWT|OAuth|CORS|HTTPS|HTTP2|gRPC|GraphQL|WebSocket|KV-Cache|PRAGMA|pnpm|npm|yarn|bun|git|bge-small-zh-v1\.5|sqlite-vec)\b/gi

const FIX_CUE_RE = /修复|解决|搞定|彻底稳|改用|改为|换成|加上|开启|避免|兜底|fix(?:ed)?|resolv(?:ed)?|solv(?:ed)?/i
const CAUSE_CUE_RE = /报错|失败|导致|触发|卡死|锁库|崩溃|溢出|冲突|error|fail(?:ed)?|crash|lock(?:ed)?|timeout/i

const GENERIC_SYMBOLS = new Set(['true', 'false', 'null', 'undefined', 'const', 'let', 'var', 'return', 'async', 'await', 'function'])

function mintFactId() {
	return 'f_' + randomBytes(6).toString('hex')
}

/** SQLite's `lower()` folds ASCII only, so an in-memory key must fold exactly as much. */
function asciiLower(value) {
	return String(value ?? '').replace(/[A-Z]/g, (char) => char.toLowerCase())
}

function normEntityName(raw) {
	return String(raw ?? '')
		.trim()
		.replaceAll('\\', '/')
		.replace(/^\.\/+/, '')
		.toLowerCase()
}

/**
 * Deterministically extract high-signal engineering entities from text.
 *
 * @param text - source text or query.
 * @param extraEntities - optional pre-extracted entity strings (e.g. from `tool_digest`).
 * @returns deduplicated array of `{ normName, displayName, kind }`.
 */
export function extractEntities(text, extraEntities = []) {
	const found = new Map()
	const add = (display, kind) => {
		if (found.size >= MAX_ENTITIES_PER_TEXT) return
		const cleaned = String(display ?? '').trim()
		if (cleaned.length < 2 || cleaned.length > 64) return
		const norm = normEntityName(cleaned)
		if (norm.length < 2 || GENERIC_SYMBOLS.has(norm)) return
		if (!found.has(norm)) {
			found.set(norm, { normName: norm, displayName: cleaned, kind })
		}
	}

	if (Array.isArray(extraEntities)) {
		for (const raw of extraEntities) {
			if (typeof raw !== 'string') continue
			const kind = /^[A-Z_]{4,}$/.test(raw) || raw.endsWith('Error') ? 'error' : raw.includes('/') || /\.\w{1,6}$/.test(raw) ? 'file' : 'tech'
			add(raw, kind)
		}
	}

	if (typeof text !== 'string' || text.trim() === '') return [...found.values()]
	const bounded = text.length > 4000 ? text.slice(0, 4000) : text

	FILE_PATH_RE.lastIndex = 0
	let m
	while ((m = FILE_PATH_RE.exec(bounded)) !== null) {
		add(m[1], 'file')
	}

	ERROR_CODE_RE.lastIndex = 0
	while ((m = ERROR_CODE_RE.exec(bounded)) !== null) {
		add(m[0].replace(/\s+/g, ' '), 'error')
	}

	TOPIC_TAG_RE.lastIndex = 0
	while ((m = TOPIC_TAG_RE.exec(bounded)) !== null) {
		add(m[1], 'topic')
	}

	KNOWN_TECH_RE.lastIndex = 0
	while ((m = KNOWN_TECH_RE.exec(bounded)) !== null) {
		add(m[0], 'tech')
	}

	BACKTICK_RE.lastIndex = 0
	while ((m = BACKTICK_RE.exec(bounded)) !== null) {
		const sym = m[1].trim()
		if (sym.length >= 2 && sym.length <= 48 && !/\s{2,}/.test(sym)) {
			add(sym, sym.includes('/') ? 'file' : 'symbol')
		}
	}

	PACKAGE_HYPHEN_RE.lastIndex = 0
	while ((m = PACKAGE_HYPHEN_RE.exec(bounded)) !== null) {
		const pkg = m[1]
		if (pkg.length >= 4 && !/^\d+-\d+$/.test(pkg)) add(pkg, 'tech')
	}

	return [...found.values()]
}

function relationForPair(left, right, text) {
	const hasError = left.kind === 'error' || right.kind === 'error'
	if (hasError && FIX_CUE_RE.test(text)) return 'fixes'
	if (hasError && CAUSE_CUE_RE.test(text)) return 'causes'
	if (FIX_CUE_RE.test(text)) return 'fixes'
	return 'co_occur'
}

function relationBoost(relation) {
	if (relation === 'fixes') return 1.35
	if (relation === 'causes') return 1.25
	return 1.0
}

/**
 * Create graph and bi-temporal fact methods attached to one opened store.
 */
export function createGraphMethods({ db, prepare, now, inTransaction, assertNoSecret, tierFilter }) {
	const upsertNodeStmt = () =>
		prepare(
			`INSERT INTO mem_node (scope_key, norm_name, display_name, kind, degree)
			VALUES (?, ?, ?, ?, 1)
			ON CONFLICT(scope_key, norm_name) DO UPDATE SET
				degree = degree + 1,
				display_name = CASE WHEN length(excluded.display_name) > length(mem_node.display_name) THEN excluded.display_name ELSE mem_node.display_name END
			RETURNING id`,
		)

	const insertEdgeStmt = () =>
		prepare(
			`INSERT INTO mem_edge (src_id, dst_id, relation, ref_type, ref_id, weight, ts)
			VALUES (?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(src_id, dst_id, ref_type, ref_id) DO UPDATE SET
				weight = MAX(mem_edge.weight, excluded.weight),
				ts = MAX(mem_edge.ts, excluded.ts)`,
		)

	/**
	 * Extract entities from `text` and upsert nodes + canonical pairwise edges for `(refType, refId)`.
	 */
	function indexEntitiesForRef({ refType, refId, text, scopeKey = '', ts, extraEntities = [] }) {
		if (!refType || !refId) return 0
		const entities = extractEntities(text, extraEntities)
		if (entities.length === 0) return 0
		const effectiveScope = typeof scopeKey === 'string' ? scopeKey : ''
		const stamp = Number.isFinite(ts) ? ts : now()

		const nodeStmt = upsertNodeStmt()
		const edgeStmt = insertEdgeStmt()
		const nodes = []
		for (const ent of entities) {
			const row = nodeStmt.get(effectiveScope, ent.normName, ent.displayName, ent.kind)
			if (row && Number.isFinite(row.id)) {
				nodes.push({ id: Number(row.id), ...ent })
			}
		}
		if (nodes.length === 0) return 0

		// Self-mentions keep single-entity items directly reachable in the graph.
		for (const node of nodes) {
			edgeStmt.run(node.id, node.id, 'mentions', refType, refId, 1.0, stamp)
		}

		// Canonical undirected pairwise edges (min(a,b) -> max(a,b)).
		const pairCap = Math.min(nodes.length, MAX_PAIR_NODES)
		for (let i = 0; i < pairCap; i += 1) {
			for (let j = i + 1; j < pairCap; j += 1) {
				const a = nodes[i]
				const b = nodes[j]
				const src = a.id < b.id ? a.id : b.id
				const dst = a.id < b.id ? b.id : a.id
				const rel = relationForPair(a, b, text)
				const weight = relationBoost(rel)
				edgeStmt.run(src, dst, rel, refType, refId, weight, stamp)
			}
		}
		return nodes.length
	}

	/**
	 * 1-hop & 2-hop associative graph expansion starting from entities in `query`.
	 *
	 * Discovers linked `raw`, `fact`, and `digest` refs even when they share zero
	 * literal words with the query (multi-hop causal/file/error chains).
	 *
	 * @param options - `{ query, scope?, since?, limit? }`.
	 * @returns `{ seedEntities, neighborEntities, rawScores, factScores, digestScores }`.
	 */
	function expandGraph(options = {}) {
		const query = typeof options.query === 'string' ? options.query.trim() : ''
		const rawScores = new Map()
		const factScores = new Map()
		const digestScores = new Map()
		if (query === '') {
			return { seedEntities: [], neighborEntities: [], rawScores, factScores, digestScores }
		}

		const extracted = extractEntities(query)
		const candidateNames = new Set(extracted.map((e) => e.normName))
		// Also match clean lowercase words in the query directly against existing graph nodes.
		for (const token of query.toLowerCase().replace(/["'`()*:^~+]/g, ' ').split(/\s+/)) {
			const cleaned = normEntityName(token)
			if (cleaned.length >= 2) candidateNames.add(cleaned)
		}
		if (candidateNames.size === 0) {
			return { seedEntities: [], neighborEntities: [], rawScores, factScores, digestScores }
		}

		const names = [...candidateNames].slice(0, 12)
		const scopeScoped = options.scope && options.scope.kind === SCOPE_PROJECT && typeof options.scope.key === 'string' && options.scope.key !== ''
		const scopeSql = scopeScoped ? ' AND (scope_key = ? OR scope_key = ?)' : ''
		const scopeArgs = scopeScoped ? [options.scope.key, PERSON_SCOPE_KEY] : []

		const seedNodes = prepare(
			'SELECT id, norm_name AS normName, display_name AS displayName, kind, degree FROM mem_node WHERE norm_name IN (SELECT value FROM json_each(?))' +
				scopeSql,
		).all(JSON.stringify(names), ...scopeArgs)

		if (seedNodes.length === 0) {
			return { seedEntities: [], neighborEntities: [], rawScores, factScores, digestScores }
		}

		const hasSince = Number.isFinite(options.since)
		const sinceSql = hasSince ? ' AND ts >= ?' : ''
		const sinceArgs = hasSince ? [options.since] : []

		const addRefScore = (refType, refId, score) => {
			if (!refId || !(score > 0)) return
			const target = refType === 'raw' ? rawScores : refType === 'fact' ? factScores : refType === 'digest' ? digestScores : null
			if (target === null) return
			target.set(refId, (target.get(refId) ?? 0) + score)
		}

		const seedIds = new Set(seedNodes.map((n) => Number(n.id)))
		const neighborWeights = new Map()

		// Hop 1: collect direct ref mentions AND 1-hop neighbor entities.
		const edgeByNodeStmt = prepare(
			'SELECT src_id AS srcId, dst_id AS dstId, relation, ref_type AS refType, ref_id AS refId, weight, ts FROM mem_edge WHERE (src_id = ? OR dst_id = ?)' +
				sinceSql +
				' ORDER BY weight DESC, ts DESC LIMIT 64',
		)
		for (const node of seedNodes) {
			const nodeId = Number(node.id)
			const damping = 1 / Math.log2(2 + Math.max(1, Number(node.degree ?? 1)))
			const edges = edgeByNodeStmt.all(nodeId, nodeId, ...sinceArgs)
			for (const edge of edges) {
				const score = Number(edge.weight ?? 1) * damping
				addRefScore(edge.refType, edge.refId, score)
				const otherId = Number(edge.srcId) === nodeId ? Number(edge.dstId) : Number(edge.srcId)
				if (otherId !== nodeId && !seedIds.has(otherId)) {
					neighborWeights.set(otherId, (neighborWeights.get(otherId) ?? 0) + score * relationBoost(edge.relation))
				}
			}
		}

		// Hop 2: expand top-10 neighbor entities to discover connected 2-hop refs.
		const topNeighbors = [...neighborWeights.entries()]
			.sort((a, b) => b[1] - a[1])
			.slice(0, 10)

		const neighborEntities = []
		if (topNeighbors.length > 0) {
			const nIds = topNeighbors.map(([id]) => id)
			const nMetaRows = prepare(
				'SELECT id, norm_name AS normName, display_name AS displayName, degree FROM mem_node WHERE id IN (SELECT value FROM json_each(?))',
			).all(JSON.stringify(nIds))
			const nMeta = new Map(nMetaRows.map((r) => [Number(r.id), r]))

			for (const [nId, hop1Score] of topNeighbors) {
				const meta = nMeta.get(nId)
				if (meta) neighborEntities.push(meta.displayName)
				const degDamp = 1 / Math.log2(2 + Math.max(1, Number(meta?.degree ?? 1)))
				const edges = edgeByNodeStmt.all(nId, nId, ...sinceArgs)
				for (const edge of edges) {
					// Discount 2-hop score relative to direct 1-hop hits.
					const hop2Score = 0.45 * hop1Score * Number(edge.weight ?? 1) * degDamp
					addRefScore(edge.refType, edge.refId, hop2Score)
				}
			}
		}

		return {
			seedEntities: seedNodes.map((n) => n.displayName),
			neighborEntities,
			rawScores,
			factScores,
			digestScores,
		}
	}

	/**
	 * Insert or evolve a bi-temporal structured fact (`mem_fact`).
	 *
	 * If an active fact (`valid_to IS NULL`) exists for the same `(scope, subject, predicate)`:
	 * - Same value -> idempotent refresh (merges `source_raw_ids`, zero duplication).
	 * - New value  -> stamps `valid_to = eventTs` on the old fact and links `supersedes_id`.
	 *
	 * @param input - `{ scopeKind?, scopeKey?, subject, predicate, object, summary?, eventTs?, sourceRawIds?, confidence?, pinned? }`.
	 * @returns `{ id, supersededId, unchanged }`.
	 */
	function upsertFact(input) {
		const subject = typeof input?.subject === 'string' ? input.subject.trim() : ''
		const predicate = typeof input?.predicate === 'string' ? input.predicate.trim() : ''
		const object = typeof input?.object === 'string' ? input.object.trim() : ''
		if (subject === '' || predicate === '' || object === '') {
			throw new TypeError('upsertFact requires non-empty subject, predicate, and object')
		}
		const summary =
			typeof input.summary === 'string' && input.summary.trim() !== ''
				? input.summary.trim()
				: `${subject} · ${predicate}：${object}`
		assertNoSecret(summary)

		const scopeKind = input.scopeKind === SCOPE_PROJECT ? SCOPE_PROJECT : SCOPE_PERSON
		const scopeKey = scopeKind === SCOPE_PROJECT ? String(input.scopeKey ?? '') : PERSON_SCOPE_KEY
		const eventTs = Number.isFinite(input.eventTs) ? input.eventTs : now()
		const sourceRawIds = Array.isArray(input.sourceRawIds) ? input.sourceRawIds.filter((s) => typeof s === 'string' && s !== '') : []
		const confidence = Number.isFinite(input.confidence) ? input.confidence : 0.9
		const pinned = input.pinned === true || input.pinned === 1 ? 1 : 0

		return inTransaction(() => {
			const existing = prepare(
				'SELECT id, object, summary, source_raw_ids AS sourceRawIds FROM mem_fact' +
					' WHERE scope_kind = ? AND scope_key = ? AND lower(subject) = lower(?) AND lower(predicate) = lower(?) AND valid_to IS NULL' +
					' ORDER BY valid_from DESC LIMIT 1',
			).get(scopeKind, scopeKey, subject, predicate)

			if (existing && existing.object.trim().toLowerCase() === object.toLowerCase()) {
				let mergedSources = sourceRawIds
				try {
					const prev = JSON.parse(existing.sourceRawIds ?? '[]')
					if (Array.isArray(prev)) mergedSources = [...new Set([...prev, ...sourceRawIds])]
				} catch {
					// Keep new sources.
				}
				prepare('UPDATE mem_fact SET event_ts = MAX(event_ts, ?), source_raw_ids = ?, confidence = MAX(confidence, ?), pinned = MAX(pinned, ?) WHERE id = ?').run(
					eventTs,
					JSON.stringify(mergedSources),
					confidence,
					pinned,
					existing.id,
				)
				return { id: existing.id, supersededId: null, unchanged: true }
			}

			let supersededId = null
			if (existing) {
				supersededId = existing.id
				prepare('UPDATE mem_fact SET valid_to = ? WHERE id = ? AND valid_to IS NULL').run(eventTs, existing.id)
			}

			const id = input.id ?? mintFactId()
			const info = prepare(
				`INSERT INTO mem_fact (
					id, scope_kind, scope_key, subject, predicate, object, summary,
					event_ts, valid_from, valid_to, supersedes_id, source_raw_ids,
					confidence, pinned, hit_count, last_hit_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, 0, NULL)`,
			).run(
				id,
				scopeKind,
				scopeKey,
				subject,
				predicate,
				object,
				summary,
				eventTs,
				eventTs,
				supersededId,
				JSON.stringify(sourceRawIds),
				confidence,
				pinned,
			)

			const tokens = tokenizeForIndex(`${subject} ${predicate} ${object} ${summary}`)
			if (tokens !== '') {
				prepare('INSERT INTO mem_fact_fts (rowid, tokens) VALUES (?, ?)').run(Number(info.lastInsertRowid), tokens)
			}

			indexEntitiesForRef({
				refType: 'fact',
				refId: id,
				text: summary,
				scopeKey,
				ts: eventTs,
			})

			return { id, supersededId, unchanged: false }
		})
	}

	function decodeFact(row) {
		let sourceRawIds = []
		try {
			const p = JSON.parse(row.sourceRawIds ?? '[]')
			if (Array.isArray(p)) sourceRawIds = p
		} catch {
			sourceRawIds = []
		}
		return {
			id: row.id,
			scopeKind: row.scopeKind,
			scopeKey: row.scopeKey,
			subject: row.subject,
			predicate: row.predicate,
			object: row.object,
			summary: row.summary,
			eventTs: row.eventTs,
			validFrom: row.validFrom,
			validTo: row.validTo ?? null,
			active: row.validTo === null || row.validTo === undefined,
			supersedesId: row.supersedesId ?? null,
			sourceRawIds,
			confidence: row.confidence,
			pinned: row.pinned === 1,
		}
	}

	const FACT_COLS =
		'mf.id, mf.scope_kind AS scopeKind, mf.scope_key AS scopeKey, mf.subject, mf.predicate, mf.object, mf.summary, mf.event_ts AS eventTs, mf.valid_from AS validFrom, mf.valid_to AS validTo, mf.supersedes_id AS supersedesId, mf.source_raw_ids AS sourceRawIds, mf.confidence, mf.pinned'

	/**
	 * Search bi-temporal facts. Defaults to active (`valid_to IS NULL`) facts;
	 * pass `atTs` for point-in-time queries or `includeHistory: true` for audit chains.
	 */
	function searchFacts(options = {}) {
		const parsed = buildSegmentedQuery(options.query)
		if (parsed === null) return []
		const tier = tierFilter(options.scope)
		const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : 6

		let timeSql = ''
		const timeArgs = []
		if (Number.isFinite(options.atTs)) {
			timeSql = ' AND mf.valid_from <= ? AND (mf.valid_to IS NULL OR mf.valid_to > ?)'
			timeArgs.push(options.atTs, options.atTs)
		} else if (options.includeHistory !== true) {
			timeSql = ' AND mf.valid_to IS NULL'
		}

		const sql =
			'SELECT ' +
			FACT_COLS +
			', -bm25(mem_fact_fts) AS score' +
			' FROM mem_fact_fts JOIN mem_fact mf ON mf.rowid = mem_fact_fts.rowid' +
			' WHERE mem_fact_fts MATCH ?' +
			tier.sql.replaceAll('scope_', 'mf.scope_') +
			timeSql +
			' ORDER BY mf.pinned DESC, score DESC, mf.valid_from DESC LIMIT ?'

		const andHits = prepare(sql).all(parsed.andMatch, ...tier.args, ...timeArgs, limit).map(decodeFact)
		if (parsed.orMatch === null || andHits.length >= limit) return andHits
		const seen = new Set(andHits.map((r) => r.id))
		const orHits = prepare(sql).all(parsed.orMatch, ...tier.args, ...timeArgs, limit).map(decodeFact)
		for (const row of orHits) {
			if (seen.has(row.id)) continue
			seen.add(row.id)
			andHits.push(row)
			if (andHits.length >= limit) break
		}
		return andHits
	}

	/**
	 * Retrieve the complete chronological evolution chain for one `(subject, predicate)`.
	 */
	function getFactHistory(options = {}) {
		const subject = typeof options.subject === 'string' ? options.subject.trim() : ''
		if (subject === '') return []
		const predicate = typeof options.predicate === 'string' ? options.predicate.trim() : ''
		const tier = tierFilter(options.scope)
		const args = [subject]
		let predSql = ''
		if (predicate !== '') {
			predSql = ' AND lower(mf.predicate) = lower(?)'
			args.push(predicate)
		}
		const sql =
			'SELECT ' +
			FACT_COLS +
			' FROM mem_fact mf WHERE lower(mf.subject) = lower(?)' +
			predSql +
			tier.sql.replaceAll('scope_', 'mf.scope_') +
			' ORDER BY mf.valid_from ASC, mf.rowid ASC'
		return prepare(sql).all(...args, ...tier.args).map(decodeFact)
	}

	/**
	 * Paginate or search bi-temporal facts for the workbench Timeline view.
	 *
	 * @param options - `{ query?, status?: 'active'|'superseded'|'all', scope?, limit?, offset? }`.
	 * @returns `{ rows, total, counts: { active, superseded, all } }`.
	 */
	function listFacts(options = {}) {
		const query = typeof options.query === 'string' ? options.query.trim() : ''
		const status = options.status === 'superseded' || options.status === 'all' ? options.status : 'active'
		const tier = tierFilter(options.scope)
		const tierSql = tier.sql.replaceAll('scope_', 'mf.scope_')
		const limit = Number.isInteger(options.limit) && options.limit > 0 ? Math.min(options.limit, 200) : 50
		const offset = Number.isInteger(options.offset) && options.offset >= 0 ? options.offset : 0

		const countRow = prepare(
			'SELECT ' +
				'SUM(CASE WHEN mf.valid_to IS NULL THEN 1 ELSE 0 END) AS activeCount, ' +
				'SUM(CASE WHEN mf.valid_to IS NOT NULL THEN 1 ELSE 0 END) AS supersededCount, ' +
				'COUNT(*) AS allCount ' +
				'FROM mem_fact mf WHERE 1=1' +
				tierSql,
		).get(...tier.args)
		const counts = {
			active: Number(countRow?.activeCount ?? 0),
			superseded: Number(countRow?.supersededCount ?? 0),
			all: Number(countRow?.allCount ?? 0),
		}

		const attachVersionCounts = (rows) => {
			if (rows.length === 0) return rows
			const rawSubjects = [...new Set(rows.map((row) => String(row.subject ?? '')))]
			const counted = prepare(
				'SELECT scope_kind AS scopeKind, scope_key AS scopeKey, lower(subject) AS subj, lower(predicate) AS pred, COUNT(*) AS c' +
					' FROM mem_fact WHERE lower(subject) IN (SELECT lower(value) FROM json_each(?))' +
					' GROUP BY scope_kind, scope_key, lower(subject), lower(predicate)',
			).all(JSON.stringify(rawSubjects))
			const counts = new Map()
			for (const row of counted) {
				counts.set(`${row.scopeKind}\0${row.scopeKey}\0${row.subj}\0${row.pred}`, Number(row.c ?? 1))
			}
			return rows.map((row) => ({
				...row,
				versionCount:
					counts.get(`${row.scopeKind}\0${row.scopeKey}\0${asciiLower(row.subject)}\0${asciiLower(row.predicate)}`) ?? 1,
			}))
		}

		if (query !== '') {
			const pool = Math.min(Math.max(offset + limit, 80), 400)
			const matched = searchFacts({
				query,
				scope: options.scope,
				includeHistory: status !== 'active',
				limit: pool,
			})
			const filtered =
				status === 'superseded'
					? matched.filter((r) => !r.active)
					: status === 'active'
						? matched.filter((r) => r.active)
						: matched
			return {
				rows: attachVersionCounts(filtered.slice(offset, offset + limit)),
				total: filtered.length,
				counts,
			}
		}

		const statusSql =
			status === 'active'
				? ' AND mf.valid_to IS NULL'
				: status === 'superseded'
					? ' AND mf.valid_to IS NOT NULL'
					: ''
		const rows = prepare(
			'SELECT ' +
				FACT_COLS +
				' FROM mem_fact mf WHERE 1=1' +
				tierSql +
				statusSql +
				' ORDER BY mf.pinned DESC, mf.valid_from DESC, mf.rowid DESC LIMIT ? OFFSET ?',
		)
			.all(...tier.args, limit, offset)
			.map(decodeFact)
		const total = status === 'active' ? counts.active : status === 'superseded' ? counts.superseded : counts.all
		return { rows: attachVersionCounts(rows), total, counts }
	}

	/**
	 * Toggle `pinned` on a bi-temporal fact row.
	 */
	function pinFact(id, pinned) {
		if (typeof id !== 'string' || id === '') return null
		const flag = pinned === true || pinned === 1 ? 1 : 0
		const info = prepare('UPDATE mem_fact SET pinned = ? WHERE id = ?').run(flag, id)
		if (Number(info.changes ?? 0) === 0) return null
		const row = prepare('SELECT ' + FACT_COLS + ' FROM mem_fact mf WHERE mf.id = ?').get(id)
		return row ? decodeFact(row) : null
	}

	/**
	 * Resolve direct entities and 1-hop knowledge-graph neighbors linked to a set of fact ids.
	 */
	function getFactRelations(factIds = []) {
		const clean = Array.isArray(factIds) ? [...new Set(factIds.filter((s) => typeof s === 'string' && s !== ''))] : []
		if (clean.length === 0) return { entities: [], neighbors: [] }
		const edges = prepare(
			'SELECT DISTINCT src_id AS srcId, dst_id AS dstId FROM mem_edge WHERE ref_type = \'fact\' AND ref_id IN (SELECT value FROM json_each(?))',
		).all(JSON.stringify(clean))
		const directIds = new Set()
		for (const e of edges) {
			if (Number.isFinite(e.srcId)) directIds.add(Number(e.srcId))
			if (Number.isFinite(e.dstId)) directIds.add(Number(e.dstId))
		}
		if (directIds.size === 0) return { entities: [], neighbors: [] }

		const idList = [...directIds].slice(0, 16)
		const directNodes = prepare(
			'SELECT id, norm_name AS normName, display_name AS displayName, kind, degree FROM mem_node WHERE id IN (SELECT value FROM json_each(?)) ORDER BY degree DESC',
		).all(JSON.stringify(idList))

		const neighborScores = new Map()
		const nEdges = prepare(
			'SELECT src_id AS srcId, dst_id AS dstId, relation, weight FROM mem_edge' +
				' WHERE src_id IN (SELECT value FROM json_each(?)) OR dst_id IN (SELECT value FROM json_each(?))' +
				' ORDER BY weight DESC, ts DESC LIMIT 80',
		).all(JSON.stringify(idList), JSON.stringify(idList))
		for (const e of nEdges) {
			const s = Number(e.srcId)
			const d = Number(e.dstId)
			const other = directIds.has(s) ? (directIds.has(d) ? null : d) : s
			if (other === null) continue
			const prev = neighborScores.get(other) ?? { weight: 0, relation: e.relation }
			prev.weight += Number(e.weight ?? 1)
			if (e.relation === 'fixes' || e.relation === 'causes') prev.relation = e.relation
			neighborScores.set(other, prev)
		}

		const topNeighborIds = [...neighborScores.entries()]
			.sort((a, b) => b[1].weight - a[1].weight)
			.slice(0, 10)
			.map(([id]) => id)
		let neighbors = []
		if (topNeighborIds.length > 0) {
			const rows = prepare(
				'SELECT id, norm_name AS normName, display_name AS displayName, kind, degree FROM mem_node WHERE id IN (SELECT value FROM json_each(?))',
			).all(JSON.stringify(topNeighborIds))
			const byId = new Map(rows.map((r) => [Number(r.id), r]))
			neighbors = topNeighborIds
				.map((id) => {
					const r = byId.get(id)
					if (!r) return null
					return {
						name: r.displayName,
						normName: r.normName,
						kind: r.kind,
						relation: neighborScores.get(id)?.relation ?? 'co_occur',
					}
				})
				.filter(Boolean)
		}

		return {
			entities: directNodes.map((n) => ({
				name: n.displayName,
				normName: n.normName,
				kind: n.kind,
				degree: Number(n.degree ?? 1),
			})),
			neighbors,
		}
	}

	/**
	 * Fast summary counts for the fact ledger and entity graph.
	 */
	function getGraphSummary() {
		const f = prepare(
			'SELECT SUM(CASE WHEN valid_to IS NULL THEN 1 ELSE 0 END) AS activeFacts, SUM(CASE WHEN valid_to IS NOT NULL THEN 1 ELSE 0 END) AS supersededFacts, COUNT(*) AS totalFacts FROM mem_fact',
		).get()
		const n = prepare('SELECT COUNT(*) AS nodes FROM mem_node').get()
		const e = prepare('SELECT COUNT(*) AS edges FROM mem_edge').get()
		return {
			activeFacts: Number(f?.activeFacts ?? 0),
			supersededFacts: Number(f?.supersededFacts ?? 0),
			totalFacts: Number(f?.totalFacts ?? 0),
			nodes: Number(n?.nodes ?? 0),
			edges: Number(e?.edges ?? 0),
		}
	}

	/**
	 * Remove graph edges pointing to permanently deleted raws and prune isolated nodes.
	 */
	function pruneOrphanGraphEdges() {
		return inTransaction(() => {
			const edgeDel = prepare(
				"DELETE FROM mem_edge WHERE ref_type = 'raw' AND NOT EXISTS (SELECT 1 FROM raw WHERE raw.id = mem_edge.ref_id)",
			).run()
			const nodeDel = prepare(
				'DELETE FROM mem_node WHERE NOT EXISTS (SELECT 1 FROM mem_edge WHERE mem_edge.src_id = mem_node.id OR mem_edge.dst_id = mem_node.id)',
			).run()
			return {
				edgesRemoved: Number(edgeDel.changes ?? 0),
				nodesRemoved: Number(nodeDel.changes ?? 0),
			}
		})
	}

	return {
		indexEntitiesForRef,
		expandGraph,
		upsertFact,
		searchFacts,
		getFactHistory,
		listFacts,
		pinFact,
		getFactRelations,
		getGraphSummary,
		pruneOrphanGraphEdges,
	}
}

export default createGraphMethods
