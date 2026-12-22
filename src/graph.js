/** Bi-temporal structured fact ledger (`mem_fact`) + lightweight SQLite 2-Hop entity knowledge graph (`mem_node` / `mem_edge`). */

import { randomBytes } from 'node:crypto'

import { ALL_SCOPE, PERSON_SCOPE_KEY, SCOPE_ALL, SCOPE_PERSON, SCOPE_PROJECT } from './scope.js'
import { buildSegmentedQuery, tokenizeForIndex } from './tokenize.js'

const MAX_ENTITIES_PER_TEXT = 14
const NODE_ID_CACHE_MAX = 4096
const RELATION_RANK = { mentions: 0, co_occur: 1, causes: 2, fixes: 3 }

const FILE_PATH_RE =
	/(?:^|[\s(`"'：:（,，])((?:[a-zA-Z0-9_.-]+\/)+[a-zA-Z0-9_.-]+\.[a-zA-Z0-9]{1,8}|[a-zA-Z0-9_.-]+\.(?:js|mjs|cjs|ts|tsx|jsx|py|rs|go|md|json|yml|yaml|sql|db|css|html|sh|ps1))\b/g
const ERROR_CODE_RE =
	/\b(?:SQLITE_[A-Z_]+|ERR_[A-Z0-9_]+|E(?:NOENT|ACCES|PERM|EXIST|CONNREFUSED|TIMEDOUT|BUSY|AGAIN|PIPE|NOTDIR|ISDIR)|[A-Z][a-zA-Z]+Error|HTTP\s+[45]\d\d)\b/g
const BACKTICK_RE = /`([^`\n]{2,48})`/g
const PACKAGE_HYPHEN_RE = /\b([a-z][a-z0-9]*(?:-[a-z0-9]+)+)\b/gi
const TOPIC_TAG_RE = /\[专题[:：]([^\]\s]{1,32})\]/g
const WINDOWS_PATH_RE = /[A-Za-z]:[\\/][^\s<>|，。；：、）】?]+/g
const AT_PATH_RE = /@((?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,8})/g
const SNAKE_CASE_RE = /\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/g
const CLI_FLAG_RE = /(^|\s)(--[a-z][a-z0-9-]{1,32})\b/g
const CAMEL_CASE_RE = /\b(?=[A-Za-z0-9]*[a-z][A-Z])[A-Za-z][A-Za-z0-9]{2,31}\b/g
const ACRONYM_RE = /\b[A-Z]{2,12}\b/g
const BOOK_TITLE_RE = /《([^》\n]{2,40})》/g
const KNOWN_TECH_RE =
	/\b(?:SQLite|PostgreSQL|Postgres|MySQL|MongoDB|Redis|Qdrant|Milvus|Neo4j|Docker|Kubernetes|K8s|Windows|NTFS|Linux|macOS|Node\.?js|DeepSeek|Gemini|Claude|OpenAI|Anthropic|React|Vue|Electron|Tauri|Cordis|Vitest|Jest|ONNX|WAL|FTS5|RRF|BM25|JWT|OAuth|CORS|HTTPS|HTTP2|gRPC|GraphQL|WebSocket|KV-Cache|PRAGMA|pnpm|npm|yarn|bun|git|bge-small-zh-v1\.5|sqlite-vec)\b/gi

const FIX_CUE_RE = /修复|解决|搞定|彻底稳|改用|改为|换成|加上|开启|避免|兜底|fix(?:ed)?|resolv(?:ed)?|solv(?:ed)?/i
const CAUSE_CUE_RE = /报错|失败|导致|触发|卡死|锁库|崩溃|溢出|冲突|error|fail(?:ed)?|crash|lock(?:ed)?|timeout/i

const GENERIC_SYMBOLS = new Set(['true', 'false', 'null', 'undefined', 'const', 'let', 'var', 'return', 'async', 'await', 'function'])

const NOISY_ENTITY_NAMES = new Set([
	'toolargserror',
	'fserror',
	'coderunfailederror',
	'toolcallerror',
	'nativecommanderror',
	'jsonschemaerror',
	'harnesserror',
	'error',
	'exit',
	'exists',
	'equiv',
	'head',
	'readme',
	'todo',
	'fixme',
	'note',
	'warning',
	'info',
	'ok',
	'memory',
])
const SHORT_ACRONYM_ALLOW = new Set(['ai', 'ui', 'ux', 'db', 'pr', 'ci', 'io', 'os', 'ip', 'js', 'ts', 'go', 'md', 'qa'])
const NOISY_ACRONYMS = new Set([
	'head',
	'readme',
	'todo',
	'fixme',
	'note',
	'warning',
	'info',
	'ok',
	'memory',
	'no',
	'or',
	'if',
	'on',
	'in',
	'is',
	'as',
	'to',
	'by',
	'vs',
	'up',
	'do',
	'at',
	'be',
	'so',
	'we',
	'he',
	'it',
	'my',
	'me',
	'us',
	'uk',
	'tv',
	'cd',
	'wip',
	'bug',
	'and',
	'the',
	'for',
	'with',
	'select',
	'from',
	'where',
	'delete',
	'update',
	'insert',
	'limit',
	'order',
	'group',
	'count',
	'table',
	'index',
	'begin',
	'commit',
	'rollback',
	'join',
	'left',
	'right',
	'inner',
	'outer',
	'union',
	'case',
	'when',
	'then',
	'else',
	'end',
	'like',
	'having',
	'offset',
	'distinct',
	'values',
	'null',
	'true',
	'false',
	'set',
])
const NOISY_GIT_REF_RE = /^(?:origin|upstream|refs|heads|tags|head)\//
const NOISY_EVENT_RE = /^(?:agent|session|turn|step|tool|compaction|user|assistant|system|command|context|compact)\//
const HEX_HASH_RE = /^[0-9a-f]{7,12}$/
const FILE_EXT_RE = /\.(?:js|mjs|cjs|ts|tsx|jsx|py|rs|go|md|json|yml|yaml|sql|db|css|html|sh|ps1|txt|toml|env)$/i
const FILE_SUFFIX_RE = /^\.(?:js|mjs|cjs|ts|tsx|jsx|py|rs|go|md|json|yml|yaml|sql|db|css|html|sh|ps1|txt|toml|env)\b/i
const REPO_PATH_PREFIX_RE = /^(?:(?:src|test|scripts|docs|locale)\/|\.\.?\/)/

function isNoisyEntityName(normName, kind) {
	const norm = normEntityName(normName)
	if (norm === '') return false
	if (NOISY_ENTITY_NAMES.has(norm)) return true
	if (HEX_HASH_RE.test(norm)) return true
	if (NOISY_GIT_REF_RE.test(norm)) return true
	if (NOISY_EVENT_RE.test(norm)) return true
	return false
}

function classifyBacktickToken(sym) {
	if (!sym.includes('/')) return 'symbol'
	return FILE_EXT_RE.test(sym) || REPO_PATH_PREFIX_RE.test(sym) ? 'file' : 'symbol'
}

function isPathEmbedded(text, start, length) {
	const before = start > 0 ? text[start - 1] : ''
	if (before === '\\' || before === '/' || before === ':') return true
	return FILE_SUFFIX_RE.test(text.slice(start + length))
}

function isInsideSpans(spans, start, length) {
	const end = start + length
	return spans.some(([spanStart, spanEnd]) => start >= spanStart && end <= spanEnd)
}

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

/** Deterministically extract high-signal engineering entities from text. */
export function extractEntities(text, extraEntities = []) {
	const found = new Map()
	const add = (display, kind) => {
		if (found.size >= MAX_ENTITIES_PER_TEXT) return
		const cleaned = String(display ?? '').trim()
		if (cleaned.length < 2 || cleaned.length > 64) return
		const norm = normEntityName(cleaned)
		if (norm.length < 2 || GENERIC_SYMBOLS.has(norm)) return
		if (isNoisyEntityName(norm, kind)) return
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

	const backtickSpans = []
	BACKTICK_RE.lastIndex = 0
	while ((m = BACKTICK_RE.exec(bounded)) !== null) {
		backtickSpans.push([m.index, m.index + m[0].length])
		const sym = m[1].trim()
		if (sym.length >= 2 && sym.length <= 48 && !/\s{2,}/.test(sym)) {
			add(sym, classifyBacktickToken(sym))
		}
	}

	PACKAGE_HYPHEN_RE.lastIndex = 0
	while ((m = PACKAGE_HYPHEN_RE.exec(bounded)) !== null) {
		const pkg = m[1]
		if (pkg.length >= 4 && !/^\d+-\d+$/.test(pkg)) add(pkg, 'tech')
	}

	WINDOWS_PATH_RE.lastIndex = 0
	while ((m = WINDOWS_PATH_RE.exec(bounded)) !== null) {
		const path = m[0].replace(/[)\]）】>，。；：,;]+$/, '')
		const basename = path.split(/[\\/]/).pop()
		if (!basename || !FILE_EXT_RE.test(basename)) continue
		add(basename, 'file')
	}

	AT_PATH_RE.lastIndex = 0
	while ((m = AT_PATH_RE.exec(bounded)) !== null) {
		if (FILE_EXT_RE.test(m[1])) add(m[1], 'file')
	}

	SNAKE_CASE_RE.lastIndex = 0
	while ((m = SNAKE_CASE_RE.exec(bounded)) !== null) {
		if (!isInsideSpans(backtickSpans, m.index, m[0].length) && !isPathEmbedded(bounded, m.index, m[0].length)) {
			add(m[0], 'symbol')
		}
	}

	CLI_FLAG_RE.lastIndex = 0
	while ((m = CLI_FLAG_RE.exec(bounded)) !== null) {
		const start = m.index + m[1].length
		if (!isInsideSpans(backtickSpans, start, m[2].length)) add(m[2], 'tech')
	}

	CAMEL_CASE_RE.lastIndex = 0
	while ((m = CAMEL_CASE_RE.exec(bounded)) !== null) {
		if (!isInsideSpans(backtickSpans, m.index, m[0].length)) add(m[0], 'tech')
	}

	ACRONYM_RE.lastIndex = 0
	while ((m = ACRONYM_RE.exec(bounded)) !== null) {
		const acronym = m[0]
		const norm = acronym.toLowerCase()
		if (isInsideSpans(backtickSpans, m.index, acronym.length)) continue
		if (acronym.length === 2 && !SHORT_ACRONYM_ALLOW.has(norm)) continue
		if (NOISY_ACRONYMS.has(norm)) continue
		add(acronym, 'tech')
	}

	BOOK_TITLE_RE.lastIndex = 0
	while ((m = BOOK_TITLE_RE.exec(bounded)) !== null) {
		add(m[1].replaceAll('**', '').trim(), 'work')
	}

	return [...found.values()]
}

/** The relation one document expresses about one entity. */
function relationForMention(entity, hasAnyError, entityCount, text) {
	if (FIX_CUE_RE.test(text) && (hasAnyError || entity.kind === 'error' || entity.kind === 'file')) {
		return { relation: 'fixes', weight: 1.35 }
	}
	if ((entity.kind === 'error' || hasAnyError) && CAUSE_CUE_RE.test(text)) {
		return { relation: 'causes', weight: 1.25 }
	}
	if (entityCount > 1) return { relation: 'co_occur', weight: 1.0 }
	return { relation: 'mentions', weight: 1.0 }
}

/** Inclusive fact scope helper: project scope can optionally include global `person` facts. */
function inclusiveFactScope(scope, includePerson = false) {
	if (scope === undefined || scope === null) {
		return { sql: ' AND scope_kind = ? AND scope_key = ?', args: [SCOPE_PERSON, PERSON_SCOPE_KEY] }
	}
	if (scope.kind === SCOPE_ALL) return { sql: '', args: [] }
	if (scope.kind === SCOPE_PROJECT) {
		if (includePerson) {
			return {
				sql: ' AND ((scope_kind = ? AND scope_key = ?) OR scope_kind = ?)',
				args: [SCOPE_PROJECT, scope.key, SCOPE_PERSON],
			}
		}
		return { sql: ' AND scope_kind = ? AND scope_key = ?', args: [SCOPE_PROJECT, scope.key] }
	}
	if (scope.kind === SCOPE_PERSON) {
		return { sql: ' AND scope_kind = ? AND scope_key = ?', args: [SCOPE_PERSON, PERSON_SCOPE_KEY] }
	}
	return { sql: ' AND scope_kind = ? AND scope_key = ?', args: [SCOPE_PERSON, PERSON_SCOPE_KEY] }
}

function resolveGraphScopeFilter(scope, prefix = '') {
	const column = prefix + 'scope_key'
	if (scope && scope.kind === SCOPE_ALL) {
		return { sql: '', args: [] }
	}
	if (scope && scope.kind === SCOPE_PROJECT && typeof scope.key === 'string' && scope.key !== '') {
		return { sql: ` AND (${column} = ? OR ${column} = ?)`, args: [scope.key, PERSON_SCOPE_KEY] }
	}
	return { sql: ` AND ${column} = ?`, args: [PERSON_SCOPE_KEY] }
}

function relationBoost(relation) {
	if (relation === 'fixes') return 1.35
	if (relation === 'causes') return 1.25
	return 1.0
}

/** The stronger of two relations, so a merge never downgrades a `fixes`. */
function strongerRelation(left, right) {
	return (RELATION_RANK[right] ?? 0) > (RELATION_RANK[left] ?? 0) ? right : left
}

/** Compute read-only graph integrity, dangling-mention, and coverage metrics. */
export function computeGraphHealth(prepare) {
	const nodeStats = prepare(
		'SELECT COUNT(*) AS nodes, COALESCE(SUM(degree), 0) AS storedDegreeSum FROM mem_node',
	).get()
	const mentionStats = prepare('SELECT COUNT(*) AS mentions FROM mem_mention').get()
	const nodes = Number(nodeStats?.nodes ?? 0)
	const storedDegreeSum = Number(nodeStats?.storedDegreeSum ?? 0)
	const mentions = Number(mentionStats?.mentions ?? 0)

	const mismatchRow = prepare(
		'SELECT COUNT(*) AS c FROM mem_node WHERE degree != (SELECT COUNT(*) FROM mem_mention WHERE mem_mention.node_id = mem_node.id)',
	).get()
	const degreeMismatches = Number(mismatchRow?.c ?? 0)

	const danglingRaw = Number(
		prepare(
			"SELECT COUNT(*) AS c FROM mem_mention WHERE ref_type = 'raw' AND NOT EXISTS (SELECT 1 FROM raw WHERE raw.id = mem_mention.ref_id)",
		).get()?.c ?? 0,
	)
	const danglingFact = Number(
		prepare(
			"SELECT COUNT(*) AS c FROM mem_mention WHERE ref_type = 'fact' AND NOT EXISTS (SELECT 1 FROM mem_fact WHERE mem_fact.id = mem_mention.ref_id)",
		).get()?.c ?? 0,
	)
	const danglingDigest = Number(
		prepare(
			"SELECT COUNT(*) AS c FROM mem_mention WHERE ref_type = 'digest' AND NOT EXISTS (SELECT 1 FROM tool_digest WHERE tool_digest.id = mem_mention.ref_id AND tool_digest.deleted_at IS NULL AND tool_digest.retired_at IS NULL)",
		).get()?.c ?? 0,
	)

	const rawTotal = Number(
		prepare('SELECT COUNT(*) AS c FROM raw WHERE deleted_at IS NULL AND retired_at IS NULL').get()?.c ?? 0,
	)
	const rawCovered = Number(
		prepare(
			"SELECT COUNT(DISTINCT r.id) AS c FROM raw r JOIN mem_mention m ON m.ref_type = 'raw' AND m.ref_id = r.id WHERE r.deleted_at IS NULL AND r.retired_at IS NULL",
		).get()?.c ?? 0,
	)
	const factTotal = Number(prepare('SELECT COUNT(*) AS c FROM mem_fact').get()?.c ?? 0)
	const factCovered = Number(
		prepare(
			"SELECT COUNT(DISTINCT f.id) AS c FROM mem_fact f JOIN mem_mention m ON m.ref_type = 'fact' AND m.ref_id = f.id",
		).get()?.c ?? 0,
	)
	const digestTotal = Number(
		prepare('SELECT COUNT(*) AS c FROM tool_digest WHERE deleted_at IS NULL AND retired_at IS NULL').get()?.c ?? 0,
	)
	const digestCovered = Number(
		prepare(
			"SELECT COUNT(DISTINCT d.id) AS c FROM tool_digest d JOIN mem_mention m ON m.ref_type = 'digest' AND m.ref_id = d.id WHERE d.deleted_at IS NULL AND d.retired_at IS NULL",
		).get()?.c ?? 0,
	)

	const uncoveredRaws = prepare(
		"SELECT r.text FROM raw r WHERE r.deleted_at IS NULL AND r.retired_at IS NULL AND NOT EXISTS (SELECT 1 FROM mem_mention m WHERE m.ref_type = 'raw' AND m.ref_id = r.id)",
	).all()
	let rawNoEntity = 0
	let rawEntityButNoMention = 0
	for (const row of uncoveredRaws) {
		if (extractEntities(row.text).length === 0) rawNoEntity += 1
		else rawEntityButNoMention += 1
	}

	const uncoveredFacts = prepare(
		"SELECT f.summary FROM mem_fact f WHERE NOT EXISTS (SELECT 1 FROM mem_mention m WHERE m.ref_type = 'fact' AND m.ref_id = f.id)",
	).all()
	let factNoEntity = 0
	let factEntityButNoMention = 0
	for (const row of uncoveredFacts) {
		if (extractEntities(row.summary).length === 0) factNoEntity += 1
		else factEntityButNoMention += 1
	}

	const ratio = (covered, total) => (total > 0 ? Number((covered / total).toFixed(4)) : 0)

	return {
		nodes,
		mentions,
		storedDegreeSum,
		degreeMismatches,
		degreeDelta: storedDegreeSum - mentions,
		danglingMentions: {
			raw: danglingRaw,
			fact: danglingFact,
			digest: danglingDigest,
			total: danglingRaw + danglingFact + danglingDigest,
		},
		coverage: {
			raw: { covered: rawCovered, total: rawTotal, ratio: ratio(rawCovered, rawTotal) },
			fact: { covered: factCovered, total: factTotal, ratio: ratio(factCovered, factTotal) },
			liveDigest: { covered: digestCovered, total: digestTotal, ratio: ratio(digestCovered, digestTotal) },
		},
		uncovered: {
			raw: { noEntity: rawNoEntity, entityButNoMention: rawEntityButNoMention },
			fact: { noEntity: factNoEntity, entityButNoMention: factEntityButNoMention },
		},
	}
}

/**
 * Create graph and bi-temporal fact methods attached to one opened store.
 */
export function createGraphMethods({ db, prepare, now, inTransaction, assertNoSecret, tierFilter, onDeleteFactIds = null }) {
	// Detect schema v6 `mem_fact.origin` column once so both pre-merge v5 and v6 work seamlessly.
	const factTableCols = new Set(
		prepare('PRAGMA table_info(mem_fact)')
			.all()
			.map((col) => col.name),
	)
	const hasOriginCol = factTableCols.has('origin')

	// Node ids are stable for the life of a database, so the second mention of
	const nodeIdCache = new Map()

	const upsertNodeStmt = () =>
		prepare(
			`INSERT INTO mem_node (scope_key, norm_name, display_name, kind, degree)
			VALUES (?, ?, ?, ?, 0)
			ON CONFLICT(scope_key, norm_name) DO UPDATE SET
				display_name = CASE WHEN length(excluded.display_name) > length(mem_node.display_name) THEN excluded.display_name ELSE mem_node.display_name END
			RETURNING id`,
		)

	const updateNodeStmt = () =>
		prepare(
			`UPDATE mem_node SET
				display_name = CASE WHEN length(?) > length(display_name) THEN ? ELSE display_name END
			WHERE id = ?`,
		)

	const incrementNodeDegreeStmt = () =>
		prepare('UPDATE mem_node SET degree = degree + 1 WHERE id = ?')

	const insertMentionIgnoreStmt = () =>
		prepare(
			`INSERT INTO mem_mention (node_id, ref_type, ref_id, relation, weight, ts)
			VALUES (?, ?, ?, ?, ?, ?)
			ON CONFLICT(node_id, ref_type, ref_id) DO NOTHING`,
		)

	const updateMentionStmt = () =>
		prepare(
			`UPDATE mem_mention SET
				weight = MAX(weight, ?),
				ts = MAX(ts, ?),
				relation = CASE
					WHEN relation = 'fixes' OR ? = 'fixes' THEN 'fixes'
					WHEN relation = 'causes' OR ? = 'causes' THEN 'causes'
					WHEN relation = 'co_occur' OR ? = 'co_occur' THEN 'co_occur'
					ELSE 'mentions'
				END
			WHERE node_id = ? AND ref_type = ? AND ref_id = ?`,
		)

	/** The `mem_node` row for one entity, without modifying `degree`. */
	function resolveNodeId(effectiveScope, entity) {
		const key = effectiveScope + '\0' + entity.normName
		const cachedId = nodeIdCache.get(key)
		if (cachedId !== undefined) {
			const info = updateNodeStmt().run(entity.displayName, entity.displayName, cachedId)
			if (Number(info.changes ?? 0) > 0) return cachedId
			nodeIdCache.delete(key)
		}
		const row = upsertNodeStmt().get(effectiveScope, entity.normName, entity.displayName, entity.kind)
		if (!row || !Number.isFinite(Number(row.id))) return null
		const id = Number(row.id)
		if (nodeIdCache.size >= NODE_ID_CACHE_MAX) nodeIdCache.clear()
		nodeIdCache.set(key, id)
		return id
	}

	/**
	 * Extract entities from `text` and write one mention per (entity, document).
	 */
	function indexEntitiesForRef({ refType, refId, text, scopeKey = '', ts, extraEntities = [] }) {
		if (!refType || !refId) return 0
		const entities = extractEntities(text, extraEntities)
		if (entities.length === 0) return 0
		const effectiveScope = typeof scopeKey === 'string' ? scopeKey : ''
		const stamp = Number.isFinite(ts) ? ts : now()
		const hasAnyError = entities.some((entity) => entity.kind === 'error')

		const insertStmt = insertMentionIgnoreStmt()
		const updateStmt = updateMentionStmt()
		const incDegreeStmt = incrementNodeDegreeStmt()
		let written = 0
		for (const entity of entities) {
			const nodeId = resolveNodeId(effectiveScope, entity)
			if (nodeId === null) continue
			const { relation, weight } = relationForMention(entity, hasAnyError, entities.length, text)
			const info = insertStmt.run(nodeId, refType, refId, relation, weight, stamp)
			if (Number(info.changes ?? 0) === 1) {
				incDegreeStmt.run(nodeId)
			} else {
				updateStmt.run(weight, stamp, relation, relation, relation, nodeId, refType, refId)
			}
			written += 1
		}
		return written
	}

	/** 1-hop & 2-hop associative graph expansion starting from entities in `query`. */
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
		const scopeFilter = resolveGraphScopeFilter(options.scope)
		const joinedScopeFilter = resolveGraphScopeFilter(options.scope, 'n.')

		const seedNodes = prepare(
			'SELECT id, norm_name AS normName, display_name AS displayName, kind, degree FROM mem_node WHERE norm_name IN (SELECT value FROM json_each(?))' +
				scopeFilter.sql,
		).all(JSON.stringify(names), ...scopeFilter.args)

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

		// Hop 1: the documents each seed entity is mentioned in. The covering
		// index answers this without touching the table and without sorting.
		const mentionByNodeStmt = prepare(
			'SELECT ref_type AS refType, ref_id AS refId, relation, weight, ts FROM mem_mention WHERE node_id = ?' +
				sinceSql +
				' ORDER BY weight DESC, ts DESC LIMIT 64',
		)
		const bridgeRefs = new Map()
		for (const node of seedNodes) {
			const nodeId = Number(node.id)
			const damping = 1 / Math.log2(2 + Math.max(1, Number(node.degree ?? 1)))
			const mentions = mentionByNodeStmt.all(nodeId, ...sinceArgs)
			for (const mention of mentions) {
				const score = Number(mention.weight ?? 1) * damping
				addRefScore(mention.refType, mention.refId, score)
				const key = mention.refType + '\0' + mention.refId
				const known = bridgeRefs.get(key)
				if (known === undefined) {
					bridgeRefs.set(key, { refType: mention.refType, refId: mention.refId, score })
				} else {
					known.score += score
				}
			}
		}

		// Bridge: the other entities that appear in those same documents. A seed
		const topRefs = [...bridgeRefs.values()].sort((a, b) => b.score - a.score).slice(0, 32)
		const refsByType = new Map()
		for (const ref of topRefs) {
			const list = refsByType.get(ref.refType)
			if (list === undefined) refsByType.set(ref.refType, [])
			refsByType.get(ref.refType).push(ref)
		}
		for (const [refType, refs] of refsByType) {
			const scoreByRefId = new Map(refs.map((ref) => [ref.refId, ref.score]))
			const rows = prepare(
				'SELECT m.ref_id AS refId, m.node_id AS nodeId, m.relation' +
					' FROM mem_mention m JOIN mem_node n ON n.id = m.node_id' +
					' WHERE m.ref_type = ? AND m.ref_id IN (SELECT value FROM json_each(?))' +
					joinedScopeFilter.sql,
			).all(refType, JSON.stringify(refs.map((ref) => ref.refId)), ...joinedScopeFilter.args)
			for (const row of rows) {
				const otherId = Number(row.nodeId)
				if (seedIds.has(otherId)) continue
				const base = scoreByRefId.get(row.refId)
				if (base === undefined) continue
				neighborWeights.set(otherId, (neighborWeights.get(otherId) ?? 0) + base * relationBoost(row.relation))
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
				const mentions = mentionByNodeStmt.all(nId, ...sinceArgs)
				for (const mention of mentions) {
					// Discount 2-hop score relative to direct 1-hop hits.
					const hop2Score = 0.45 * hop1Score * Number(mention.weight ?? 1) * degDamp
					addRefScore(mention.refType, mention.refId, hop2Score)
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

	const DEFAULT_COALESCE_WINDOW_MS = 10 * 60 * 1000
	const FACT_REVISION_KEY = 'mem_fact_revision'

	function bumpFactRevision() {
		const row = prepare('SELECT value FROM meta WHERE key = ?').get(FACT_REVISION_KEY)
		let next = 1n
		try {
			next = BigInt(String(row?.value ?? '0')) + 1n
		} catch {
			next = 1n
		}
		if (row === undefined) {
			prepare('INSERT INTO meta (key, value, updated_at) VALUES (?, ?, ?)').run(
				FACT_REVISION_KEY,
				String(next),
				now(),
			)
		} else {
			prepare('UPDATE meta SET value = ?, updated_at = ? WHERE key = ?').run(
				String(next),
				now(),
				FACT_REVISION_KEY,
			)
		}
	}

	function getFactRevision() {
		prepare('SELECT 1 FROM mem_fact LIMIT 1').get()
		return String(
			prepare('SELECT value FROM meta WHERE key = ?').get(FACT_REVISION_KEY)?.value ?? '0',
		)
	}

	/** Insert or evolve a bi-temporal structured fact (`mem_fact`). */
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
		const origin = typeof input.origin === 'string' && input.origin.trim() !== '' ? input.origin.trim() : 'doc'
		const coalesceWindowMs =
			input.forceVersion === true
				? 0
				: Number.isFinite(input.coalesceWindowMs)
					? Math.max(0, input.coalesceWindowMs)
					: input.coalesce === true
						? DEFAULT_COALESCE_WINDOW_MS
						: 0

		return inTransaction(() => {
			const existing = prepare(
				'SELECT rowid, id, object, summary, event_ts AS eventTs, valid_from AS validFrom, source_raw_ids AS sourceRawIds, confidence, pinned' +
					(hasOriginCol ? ', origin' : '') +
					' FROM mem_fact' +
					' WHERE scope_kind = ? AND scope_key = ? AND lower(subject) = lower(?) AND lower(predicate) = lower(?) AND valid_to IS NULL' +
					' ORDER BY valid_from DESC LIMIT 1',
			).get(scopeKind, scopeKey, subject, predicate)

			const mergeSources = (prevJson) => {
				let merged = sourceRawIds
				try {
					const prev = JSON.parse(prevJson ?? '[]')
					if (Array.isArray(prev)) merged = [...new Set([...prev, ...sourceRawIds])]
				} catch {
					// Keep new sources.
				}
				return merged
			}

			if (existing && existing.object.trim().toLowerCase() === object.toLowerCase()) {
				const mergedSources = mergeSources(existing.sourceRawIds)
				const nextConfidence = Math.max(Number(existing.confidence ?? 0), confidence)
				const nextPinned = Math.max(Number(existing.pinned ?? 0), pinned)
				const sourcesChanged = JSON.stringify(mergedSources) !== String(existing.sourceRawIds ?? '[]')
				const changed =
					sourcesChanged ||
					nextConfidence !== Number(existing.confidence ?? 0) ||
					nextPinned !== Number(existing.pinned ?? 0)
				if (changed) {
					prepare('UPDATE mem_fact SET source_raw_ids = ?, confidence = ?, pinned = ? WHERE id = ?').run(
						JSON.stringify(mergedSources),
						nextConfidence,
						nextPinned,
						existing.id,
					)
					bumpFactRevision()
				}
				return { id: existing.id, supersededId: null, unchanged: true, coalesced: false }
			}

			if (
				existing &&
				coalesceWindowMs > 0 &&
				Math.abs(eventTs - Number(existing.eventTs ?? existing.validFrom ?? 0)) <= coalesceWindowMs
			) {
				const mergedSources = mergeSources(existing.sourceRawIds)
				const nextOriginSql = hasOriginCol
					? ", origin = CASE WHEN origin = 'manual' THEN 'manual' ELSE ? END"
					: ''
				const nextOriginArgs = hasOriginCol ? [origin] : []
				prepare(
					'UPDATE mem_fact SET object = ?, summary = ?, event_ts = MAX(event_ts, ?), source_raw_ids = ?, confidence = MAX(confidence, ?), pinned = MAX(pinned, ?)' +
						nextOriginSql +
						' WHERE id = ?',
				).run(object, summary, eventTs, JSON.stringify(mergedSources), confidence, pinned, ...nextOriginArgs, existing.id)

				const rowid = Number(existing.rowid)
				prepare('DELETE FROM mem_fact_fts WHERE rowid = ?').run(rowid)
				const tokens = tokenizeForIndex(`${subject} ${predicate} ${object} ${summary}`)
				if (tokens !== '') {
					prepare('INSERT INTO mem_fact_fts (rowid, tokens) VALUES (?, ?)').run(rowid, tokens)
				}
				indexEntitiesForRef({
					refType: 'fact',
					refId: existing.id,
					text: summary,
					scopeKey,
					ts: eventTs,
				})
				bumpFactRevision()
				return { id: existing.id, supersededId: null, unchanged: false, coalesced: true }
			}

			let supersededId = null
			if (existing) {
				supersededId = existing.id
				prepare('UPDATE mem_fact SET valid_to = ? WHERE id = ? AND valid_to IS NULL').run(eventTs, existing.id)
			}

			const id = input.id ?? mintFactId()
			const info = hasOriginCol
				? prepare(
						`INSERT INTO mem_fact (
							id, scope_kind, scope_key, subject, predicate, object, summary,
							event_ts, valid_from, valid_to, supersedes_id, source_raw_ids,
							confidence, pinned, origin, hit_count, last_hit_at
						) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, 0, NULL)`,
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
						origin,
					)
				: prepare(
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

			bumpFactRevision()
			return { id, supersededId, unchanged: false, coalesced: false }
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
			origin: typeof row.origin === 'string' && row.origin !== '' ? row.origin : 'doc',
			bm25Score: Number.isFinite(row.score) ? Math.max(0, Number(row.score)) : null,
		}
	}

	const FACT_COLS =
		'mf.id, mf.scope_kind AS scopeKind, mf.scope_key AS scopeKey, mf.subject, mf.predicate, mf.object, mf.summary, mf.event_ts AS eventTs, mf.valid_from AS validFrom, mf.valid_to AS validTo, mf.supersedes_id AS supersedesId, mf.source_raw_ids AS sourceRawIds, mf.confidence, mf.pinned' +
		(hasOriginCol ? ', mf.origin' : '')

	/**
	 * Retract (mark superseded) an active fact by setting `valid_to = ts ?? now()`.
	 */
	function retractFact(id, ts) {
		if (typeof id !== 'string' || id === '') return null
		const stamp = Number.isFinite(ts) ? ts : now()
		const info = prepare('UPDATE mem_fact SET valid_to = ? WHERE id = ? AND valid_to IS NULL').run(stamp, id)
		if (Number(info.changes ?? 0) === 0) return null
		bumpFactRevision()
		const row = prepare('SELECT ' + FACT_COLS + ' FROM mem_fact mf WHERE mf.id = ?').get(id)
		return row ? decodeFact(row) : null
	}

	/** Restore a superseded fact (`valid_to = NULL`) if no other active row conflicts on `(scope_kind, scope_key, lower(subject), lower(predicate))`. */
	function restoreFact(id) {
		if (typeof id !== 'string' || id === '') return null
		return inTransaction(() => {
			const row = prepare('SELECT ' + FACT_COLS + ' FROM mem_fact mf WHERE mf.id = ?').get(id)
			if (!row) return null
			if (row.validTo === null || row.validTo === undefined) return decodeFact(row)
			const conflict = prepare(
				'SELECT id FROM mem_fact WHERE scope_kind = ? AND scope_key = ? AND lower(subject) = lower(?) AND lower(predicate) = lower(?) AND valid_to IS NULL AND id != ? LIMIT 1',
			).get(row.scopeKind, row.scopeKey, row.subject, row.predicate, id)
			if (conflict) return null
			prepare('UPDATE mem_fact SET valid_to = NULL WHERE id = ? AND valid_to IS NOT NULL').run(id)
			bumpFactRevision()
			const restored = prepare('SELECT ' + FACT_COLS + ' FROM mem_fact mf WHERE mf.id = ?').get(id)
			return restored ? decodeFact(restored) : null
		})
	}

	/** Atomically synchronize a document's current extracted facts into `mem_fact`. */
	function syncDocumentFacts(options = {}) {
		const scopeKind = options.scopeKind === SCOPE_PROJECT ? SCOPE_PROJECT : SCOPE_PERSON
		const scopeKey = scopeKind === SCOPE_PROJECT ? String(options.scopeKey ?? '') : PERSON_SCOPE_KEY
		const eventTs = Number.isFinite(options.eventTs) ? options.eventTs : now()
		const coalesceWindowMs = Number.isFinite(options.coalesceWindowMs)
			? Math.max(0, options.coalesceWindowMs)
			: DEFAULT_COALESCE_WINDOW_MS
		const sourceRawIds = Array.isArray(options.sourceRawIds)
			? options.sourceRawIds.filter((s) => typeof s === 'string' && s !== '')
			: []

		const deduped = new Map()
		if (Array.isArray(options.facts)) {
			for (const item of options.facts) {
				const subject = typeof item?.subject === 'string' ? item.subject.trim() : ''
				const predicate = typeof item?.predicate === 'string' ? item.predicate.trim() : ''
				const object = typeof item?.object === 'string' ? item.object.trim() : ''
				if (subject === '' || predicate === '' || object === '') continue
				const key = `${asciiLower(subject)}\0${asciiLower(predicate)}`
				deduped.set(key, {
					subject,
					predicate,
					object,
					summary: typeof item?.summary === 'string' ? item.summary.trim() : undefined,
					pinned: item?.pinned === true || item?.pinned === 1,
				})
			}
		}

		const subjectFilter =
			Array.isArray(options.subjects) && options.subjects.length > 0
				? new Set(options.subjects.map((s) => asciiLower(String(s ?? '').trim())).filter(Boolean))
				: null

		return inTransaction(() => {
			let upserted = 0
			let unchanged = 0
			let coalesced = 0
			let retired = 0
			const ids = []
			const idByKey = Object.create(null)

			for (const [key, fact] of deduped.entries()) {
				const res = upsertFact({
					scopeKind,
					scopeKey,
					subject: fact.subject,
					predicate: fact.predicate,
					object: fact.object,
					summary: fact.summary,
					pinned: fact.pinned,
					origin: 'doc',
					sourceRawIds,
					eventTs,
					coalesceWindowMs,
				})
				ids.push(res.id)
				idByKey[key] = res.id
				if (res.unchanged) unchanged += 1
				else if (res.coalesced) coalesced += 1
				else upserted += 1
			}

			const activeRows = prepare(
				'SELECT id, subject, predicate, pinned' +
					(hasOriginCol ? ', origin' : '') +
					' FROM mem_fact WHERE scope_kind = ? AND scope_key = ? AND valid_to IS NULL',
			).all(scopeKind, scopeKey)

			const retireStmt = prepare('UPDATE mem_fact SET valid_to = ? WHERE id = ? AND valid_to IS NULL')
			for (const row of activeRows) {
				if (row.pinned === 1) continue
				if (hasOriginCol && row.origin === 'manual') continue
				if (subjectFilter !== null && !subjectFilter.has(asciiLower(row.subject))) continue
				const key = `${asciiLower(row.subject)}\0${asciiLower(row.predicate)}`
				if (!deduped.has(key)) {
					const info = retireStmt.run(eventTs, row.id)
					retired += Number(info.changes ?? 0)
				}
			}

			if (retired > 0) bumpFactRevision()
			return { upserted, unchanged, coalesced, retired, ids, idByKey }
		})
	}

	/** Search bi-temporal facts. */
	function searchFacts(options = {}) {
		const parsed = buildSegmentedQuery(options.query)
		if (parsed === null) return []
		const includePerson = options.includePerson === true
		const tier = inclusiveFactScope(options.scope, includePerson)
		const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : 6

		let timeSql = ''
		const timeArgs = []
		if (Number.isFinite(options.atTs)) {
			timeSql = ' AND mf.valid_from <= ? AND (mf.valid_to IS NULL OR mf.valid_to > ?)'
			timeArgs.push(options.atTs, options.atTs)
		} else if (options.includeHistory !== true) {
			timeSql = ' AND mf.valid_to IS NULL'
		}

		const projectRankSql =
			includePerson && options.scope?.kind === SCOPE_PROJECT
				? " (CASE WHEN mf.scope_kind = 'project' THEN 0 ELSE 1 END) ASC,"
				: ''

		const sql =
			'SELECT ' +
			FACT_COLS +
			', -bm25(mem_fact_fts) AS score' +
			' FROM mem_fact_fts JOIN mem_fact mf ON mf.rowid = mem_fact_fts.rowid' +
			' WHERE mem_fact_fts MATCH ?' +
			tier.sql.replaceAll('scope_', 'mf.scope_') +
			timeSql +
			' ORDER BY mf.pinned DESC,' +
			projectRankSql +
			' score DESC, mf.valid_from DESC LIMIT ?'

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

	/** Paginate or search bi-temporal facts for the workbench Timeline view. */
	function listFacts(options = {}) {
		const query = typeof options.query === 'string' ? options.query.trim() : ''
		const status = options.status === 'superseded' || options.status === 'all' ? options.status : 'active'
		const grouped = options.grouped === true && status === 'all'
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
			const versionMap = new Map()
			for (const row of counted) {
				versionMap.set(`${row.scopeKind}\0${row.scopeKey}\0${row.subj}\0${row.pred}`, Number(row.c ?? 1))
			}
			return rows.map((row) => ({
				...row,
				versionCount:
					versionMap.get(`${row.scopeKind}\0${row.scopeKey}\0${asciiLower(row.subject)}\0${asciiLower(row.predicate)}`) ?? 1,
			}))
		}

		const groupFactRows = (rows) => {
			const bestByTopic = new Map()
			for (const row of rows) {
				const key = `${row.scopeKind}\0${row.scopeKey}\0${asciiLower(row.subject)}\0${asciiLower(row.predicate)}`
				const prev = bestByTopic.get(key)
				if (prev === undefined) {
					bestByTopic.set(key, row)
					continue
				}
				if (!prev.active && row.active) {
					bestByTopic.set(key, row)
				} else if (prev.active === row.active && Number(row.validFrom ?? 0) > Number(prev.validFrom ?? 0)) {
					bestByTopic.set(key, row)
				}
			}
			return [...bestByTopic.values()]
		}

		if (query !== '') {
			const pool = Math.min(Math.max(offset + limit, 80), 400)
			const matched = searchFacts({
				query,
				scope: options.scope ?? ALL_SCOPE,
				includeHistory: status !== 'active',
				limit: pool,
			})
			let filtered =
				status === 'superseded'
					? matched.filter((r) => !r.active)
					: status === 'active'
						? matched.filter((r) => r.active)
						: matched
			if (grouped) filtered = groupFactRows(filtered)
			return {
				rows: attachVersionCounts(filtered.slice(offset, offset + limit)),
				total: filtered.length,
				counts,
			}
		}

		if (grouped) {
			const groupedTotalRow = prepare(
				'SELECT COUNT(*) AS c FROM (SELECT 1 FROM mem_fact mf WHERE 1=1' +
					tierSql +
					' GROUP BY mf.scope_kind, mf.scope_key, lower(mf.subject), lower(mf.predicate))',
			).get(...tier.args)
			const total = Number(groupedTotalRow?.c ?? 0)
			const groupedSql =
				'SELECT id, scopeKind, scopeKey, subject, predicate, object, summary, eventTs, validFrom, validTo, supersedesId, sourceRawIds, confidence, pinned' +
				(hasOriginCol ? ', origin' : '') +
				' FROM (SELECT ' +
				FACT_COLS +
				', mf.rowid AS _rowid, ROW_NUMBER() OVER (' +
				'PARTITION BY mf.scope_kind, mf.scope_key, lower(mf.subject), lower(mf.predicate) ' +
				'ORDER BY (CASE WHEN mf.valid_to IS NULL THEN 0 ELSE 1 END) ASC, mf.valid_from DESC, mf.rowid DESC' +
				') AS _rn FROM mem_fact mf WHERE 1=1' +
				tierSql +
				') WHERE _rn = 1 ORDER BY pinned DESC, validFrom DESC, _rowid DESC LIMIT ? OFFSET ?'
			const rows = prepare(groupedSql)
				.all(...tier.args, limit, offset)
				.map(decodeFact)
			return { rows: attachVersionCounts(rows), total, counts }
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

	/** Exact, snapshot-friendly Timeline page. */
	function listFactsTimeline(options = {}) {
		const query = typeof options.query === 'string' ? options.query.trim() : ''
		const status = options.status === 'superseded' || options.status === 'all' ? options.status : 'active'
		const grouped = options.grouped === true && status === 'all'
		const tier = tierFilter(options.scope)
		const limit = Number.isInteger(options.limit) && options.limit > 0 ? Math.min(options.limit, 200) : 50
		const offset = Number.isInteger(options.offset) && options.offset >= 0 ? options.offset : 0
		const month =
			typeof options.month === 'string' && /^\d{4}-(?:0[1-9]|1[0-2])$/.test(options.month)
				? options.month
				: null
		const onlyChanged = options.onlyChanged === true
		const cursor = options.cursor && typeof options.cursor === 'object' ? options.cursor : null
		const parsed = query !== '' ? buildSegmentedQuery(query) : null
		if (query !== '' && parsed === null) {
			return {
				rows: [],
				total: 0,
				counts: { active: 0, superseded: 0, all: 0 },
				months: [],
				hasMore: false,
				nextCursor: null,
			}
		}

		const ctes = [
			`fact_versions AS (
				SELECT mf.id, mf.scope_kind, mf.scope_key, mf.subject, mf.predicate,
					mf.object, mf.valid_from, mf.rowid AS _versionRowid,
					CASE WHEN mf.object = LAG(mf.object) OVER (
						PARTITION BY mf.scope_kind, mf.scope_key, lower(mf.subject), lower(mf.predicate)
						ORDER BY mf.valid_from ASC, mf.rowid ASC
					) THEN 0 ELSE 1 END AS _change
				FROM mem_fact mf
			)`,
			`effective_versions AS (
				SELECT fv.id, fv.scope_kind, fv.scope_key, fv.subject, fv.predicate,
					fv.object, fv.valid_from, fv._versionRowid,
					SUM(fv._change) OVER (
						PARTITION BY fv.scope_kind, fv.scope_key, lower(fv.subject), lower(fv.predicate)
						ORDER BY fv.valid_from ASC, fv._versionRowid ASC
					) AS effectiveVersion
				FROM fact_versions fv
			)`,
		]
		const queryArgs = []
		if (query !== '') {
			ctes.push(
				`and_hits AS (
					SELECT mf.id AS id, -bm25(mem_fact_fts) AS score
					FROM mem_fact_fts JOIN mem_fact mf ON mf.rowid = mem_fact_fts.rowid
					WHERE mem_fact_fts MATCH ?
				)`,
			)
			queryArgs.push(parsed.andMatch)
			if (parsed.quorumMatch !== null) {
				ctes.push(
					`quorum_hits AS (
						SELECT mf.id AS id, -bm25(mem_fact_fts) AS score
						FROM mem_fact_fts JOIN mem_fact mf ON mf.rowid = mem_fact_fts.rowid
						WHERE mem_fact_fts MATCH ?
							AND NOT EXISTS (SELECT 1 FROM and_hits a WHERE a.id = mf.id)
					)`,
				)
				queryArgs.push(parsed.quorumMatch)
			}
			if (parsed.orMatch !== null) {
				const noQuorum = parsed.quorumMatch !== null
					? ' AND NOT EXISTS (SELECT 1 FROM quorum_hits q WHERE q.id = mf.id)'
					: ''
				ctes.push(
					`or_hits AS (
						SELECT mf.id AS id, -bm25(mem_fact_fts) AS score
						FROM mem_fact_fts JOIN mem_fact mf ON mf.rowid = mem_fact_fts.rowid
						WHERE mem_fact_fts MATCH ?
							AND NOT EXISTS (SELECT 1 FROM and_hits a WHERE a.id = mf.id)
							${noQuorum}
					)`,
				)
				queryArgs.push(parsed.orMatch)
			}
			const branches = [`SELECT id, score, 0 AS tier FROM and_hits`]
			if (parsed.quorumMatch !== null) branches.push(`SELECT id, score, 1 AS tier FROM quorum_hits`)
			if (parsed.orMatch !== null) branches.push(`SELECT id, score, 2 AS tier FROM or_hits`)
			ctes.push(`matched AS (${branches.join(' UNION ALL ')})`)
		} else {
			ctes.push('matched AS (SELECT id, 0.0 AS score, 0 AS tier FROM mem_fact)')
		}

		const scopeSql = tier.sql.replaceAll('scope_', 'mf.scope_')
		const changedSql = onlyChanged ? ' AND ev.effectiveVersion > 1' : ''
		ctes.push(
			`candidates AS (
				SELECT ${FACT_COLS}, mf.rowid AS _rowid,
					ev.effectiveVersion AS versionCount,
					matched.score AS _score, matched.tier AS _tier,
					CASE WHEN mf.valid_to IS NULL THEN 1 ELSE 0 END AS _activeFlag
				FROM matched
				JOIN mem_fact mf ON mf.id = matched.id
				JOIN effective_versions ev ON ev.id = mf.id
				WHERE 1 = 1${scopeSql}${changedSql}
			)`,
		)
		const statusSql =
			status === 'active'
				? ' AND _activeFlag = 1'
				: status === 'superseded'
					? ' AND _activeFlag = 0'
					: ''
		ctes.push(
			`status_filtered AS (SELECT * FROM candidates WHERE 1 = 1${statusSql})`,
			`ranked AS (
				SELECT *,
					ROW_NUMBER() OVER (
						PARTITION BY scopeKind, scopeKey, lower(subject), lower(predicate)
						ORDER BY _activeFlag DESC, validFrom DESC, _rowid DESC
					) AS _rn
				FROM status_filtered
			)`,
			`filtered_no_month AS (SELECT * FROM ranked WHERE 1 = 1${grouped ? ' AND _rn = 1' : ''})`,
		)

		const baseSql = 'WITH ' + ctes.join(',\n')
		const baseArgs = [...queryArgs, ...tier.args]
		const monthSql = (alias) =>
			`strftime('%Y-%m', ${alias}.validFrom / 1000.0, 'unixepoch', 'localtime')`
		const monthClause = month === null ? '' : ` AND ${monthSql('c')} = ?`
		const monthArgs = month === null ? [] : [month]

		let cursorSql = ''
		const cursorArgs = []
		if (cursor !== null) {
			const p = cursor.pinned === true || cursor.pinned === 1 ? 1 : 0
			const validFrom = Number(cursor.validFrom)
			const id = typeof cursor.id === 'string' ? cursor.id : ''
			if (!Number.isFinite(validFrom) || id === '') return listFactsTimeline({ ...options, cursor: null, offset: 0 })
			if (query === '') {
				cursorSql =
					' AND (c.pinned < ? OR (c.pinned = ? AND (c.validFrom < ? OR (c.validFrom = ? AND c.id < ?))))'
				cursorArgs.push(p, p, validFrom, validFrom, id)
			} else {
				const score = Number(cursor.score)
				const tierValue = Number.isInteger(cursor.tier) ? cursor.tier : 0
				if (!Number.isFinite(score)) return listFactsTimeline({ ...options, cursor: null, offset: 0 })
				cursorSql =
					' AND (c.pinned < ? OR (c.pinned = ? AND (c._tier > ? OR (c._tier = ? AND (c._score < ? OR (c._score = ? AND (c.validFrom < ? OR (c.validFrom = ? AND c.id < ?))))))))'
				cursorArgs.push(p, p, tierValue, tierValue, score, score, validFrom, validFrom, id)
			}
		}

		const orderSql =
			'c.pinned DESC,' +
			(query !== '' ? ' c._tier ASC, c._score DESC,' : '') +
			' c.validFrom DESC, c.id DESC'
		const pageArgs = [...baseArgs, ...monthArgs, ...cursorArgs, limit + 1]
		const offsetSql = cursor === null && offset > 0 ? ' OFFSET ?' : ''
		if (offsetSql !== '') pageArgs.push(offset)
		const raw = prepare(
			baseSql +
				' SELECT c.* FROM filtered_no_month c' +
				' WHERE 1 = 1' +
				monthClause +
				cursorSql +
				' ORDER BY ' +
				orderSql +
				' LIMIT ?' +
				offsetSql,
		).all(...pageArgs)
		const hasMore = raw.length > limit
		const pageRaw = raw.slice(0, limit)
		const total = Number(
			prepare(
				baseSql +
					' SELECT COUNT(*) AS total FROM filtered_no_month c WHERE 1 = 1' +
					monthClause,
			).get(...baseArgs, ...monthArgs)?.total ?? 0,
		)
		const rows = pageRaw.map((row) => ({
			...decodeFact(row),
			versionCount: Math.max(1, Number(row.versionCount) || 1),
		}))

		const countRow = prepare(
			baseSql +
				` SELECT COALESCE(SUM(c._activeFlag), 0) AS activeCount,
					COALESCE(SUM(CASE WHEN c._activeFlag = 0 THEN 1 ELSE 0 END), 0) AS supersededCount,
					COUNT(*) AS allCount FROM candidates c WHERE 1 = 1` +
				monthClause,
		).get(...baseArgs, ...monthArgs)
		const months = prepare(
			baseSql +
				` SELECT DISTINCT ${monthSql('c')} AS month
					FROM filtered_no_month c
					WHERE c.validFrom IS NOT NULL AND ${monthSql('c')} IS NOT NULL
					ORDER BY month DESC`,
		)
			.all(...baseArgs)
			.map((row) => row.month)
			.filter((value) => typeof value === 'string' && value !== '')

		const cursorRow = hasMore ? pageRaw[pageRaw.length - 1] : null
		return {
			rows,
			total,
			counts: {
				active: Number(countRow?.activeCount ?? 0),
				superseded: Number(countRow?.supersededCount ?? 0),
				all: Number(countRow?.allCount ?? 0),
			},
			months,
			hasMore,
			nextCursor: cursorRow
				? {
						pinned: Number(cursorRow.pinned) === 1,
						tier: Number(cursorRow._tier) || 0,
						score: Number(cursorRow._score) || 0,
						validFrom: Number(cursorRow.validFrom),
						id: cursorRow.id,
					}
				: null,
		}
	}

	/**
	 * Toggle `pinned` on a bi-temporal fact row.
	 */
	function pinFact(id, pinned) {
		if (typeof id !== 'string' || id === '') return null
		const flag = pinned === true || pinned === 1 ? 1 : 0
		const info = prepare('UPDATE mem_fact SET pinned = ? WHERE id = ?').run(flag, id)
		if (Number(info.changes ?? 0) === 0) return null
		bumpFactRevision()
		const row = prepare('SELECT ' + FACT_COLS + ' FROM mem_fact mf WHERE mf.id = ?').get(id)
		return row ? decodeFact(row) : null
	}

	/**
	 * Resolve direct entities and 1-hop knowledge-graph neighbors linked to a set of fact ids.
	 */
	function getFactRelations(factIds = []) {
		const clean = Array.isArray(factIds) ? [...new Set(factIds.filter((s) => typeof s === 'string' && s !== ''))] : []
		if (clean.length === 0) return { entities: [], neighbors: [] }
		const directRows = prepare(
			"SELECT DISTINCT node_id AS nodeId FROM mem_mention WHERE ref_type = 'fact' AND ref_id IN (SELECT value FROM json_each(?))",
		).all(JSON.stringify(clean))
		const directIds = new Set(directRows.map((row) => Number(row.nodeId)).filter((id) => Number.isFinite(id)))
		if (directIds.size === 0) return { entities: [], neighbors: [] }

		const idList = [...directIds].slice(0, 16)
		const directNodes = prepare(
			'SELECT id, norm_name AS normName, display_name AS displayName, kind, degree FROM mem_node WHERE id IN (SELECT value FROM json_each(?)) ORDER BY degree DESC',
		).all(JSON.stringify(idList))

		// The documents those entities appear in, heaviest first.
		const mentionByNodeStmt = prepare(
			'SELECT ref_type AS refType, ref_id AS refId, relation, weight FROM mem_mention WHERE node_id = ? ORDER BY weight DESC, ts DESC LIMIT 80',
		)
		const refs = new Map()
		for (const nodeId of idList) {
			for (const mention of mentionByNodeStmt.all(nodeId)) {
				const key = mention.refType + '\0' + mention.refId
				const weight = Number(mention.weight ?? 1)
				const known = refs.get(key)
				if (known === undefined || weight > known.weight) {
					refs.set(key, { refType: mention.refType, refId: mention.refId, weight })
				}
			}
		}
		const topRefs = [...refs.values()].sort((a, b) => b.weight - a.weight).slice(0, 80)

		// The other entities those documents mention, which is what makes them neighbours.
		const neighborScores = new Map()
		const refsByType = new Map()
		for (const ref of topRefs) {
			const list = refsByType.get(ref.refType)
			if (list === undefined) refsByType.set(ref.refType, [])
			refsByType.get(ref.refType).push(ref.refId)
		}
		for (const [refType, refIds] of refsByType) {
			const rows = prepare(
				'SELECT node_id AS nodeId, relation, weight FROM mem_mention' +
					' WHERE ref_type = ? AND ref_id IN (SELECT value FROM json_each(?))',
			).all(refType, JSON.stringify(refIds))
			for (const row of rows) {
				const other = Number(row.nodeId)
				if (!Number.isFinite(other) || directIds.has(other)) continue
				const prev = neighborScores.get(other) ?? { weight: 0, relation: 'mentions' }
				prev.weight += Number(row.weight ?? 1)
				prev.relation = strongerRelation(prev.relation, row.relation)
				neighborScores.set(other, prev)
			}
		}

		const topNeighborIds = [...neighborScores.entries()]
			.sort((a, b) => b[1].weight - a[1].weight)
			.slice(0, 16)
			.map(([id]) => id)
		let neighbors = []
		if (topNeighborIds.length > 0) {
			const rows = prepare(
				'SELECT id, norm_name AS normName, display_name AS displayName, kind, degree FROM mem_node WHERE id IN (SELECT value FROM json_each(?))',
			).all(JSON.stringify(topNeighborIds))
			const byId = new Map(rows.map((r) => [Number(r.id), r]))
			const directHasErrorOrFile = directNodes.some((n) => n.kind === 'error' || n.kind === 'file')
			neighbors = topNeighborIds
				.map((id) => {
					const r = byId.get(id)
					if (!r) return null
					let rel = neighborScores.get(id)?.relation ?? 'co_occur'
					// Suppress low-value single-occurrence backtick symbol noise.
					if (r.kind === 'symbol' && Number(r.degree ?? 1) <= 1 && (rel === 'mentions' || rel === 'co_occur')) {
						return null
					}
					if ((rel === 'fixes' || rel === 'causes') && r.kind === 'symbol' && !directHasErrorOrFile) {
						rel = 'co_occur'
					}
					return {
						name: r.displayName,
						normName: r.normName,
						kind: r.kind,
						relation: rel,
					}
				})
				.filter(Boolean)
				.slice(0, 10)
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
		const e = prepare('SELECT COUNT(*) AS edges FROM mem_mention').get()
		return {
			activeFacts: Number(f?.activeFacts ?? 0),
			supersededFacts: Number(f?.supersededFacts ?? 0),
			totalFacts: Number(f?.totalFacts ?? 0),
			nodes: Number(n?.nodes ?? 0),
			edges: Number(e?.edges ?? 0),
		}
	}

	/** Compact superseded fact history while keeping active and pinned rows intact. */
	function pruneHistoricalFacts({ maxPerKey = 5, maxAgeMs = 90 * 86_400_000, now: nowMs = now() } = {}) {
		const keepPerKey = Number.isFinite(maxPerKey) ? Math.max(0, Math.floor(maxPerKey)) : 5
		const maxAge = Number.isFinite(maxAgeMs) ? Math.max(0, maxAgeMs) : 90 * 86_400_000
		const stamp = Number.isFinite(nowMs) ? nowMs : now()
		const cutoff = stamp - maxAge
		const { removed, deletedIds } = inTransaction(() => {
			const rows = prepare(
				'SELECT rowid, id, scope_kind AS scopeKind, scope_key AS scopeKey, subject, predicate, object, valid_to AS validTo FROM mem_fact WHERE valid_to IS NOT NULL AND pinned = 0 ORDER BY valid_from DESC, rowid DESC',
			).all()
			const groups = new Map()
			const doomed = []
			for (const row of rows) {
				const key = [row.scopeKind, row.scopeKey, asciiLower(row.subject), asciiLower(row.predicate)].join('\0')
				let group = groups.get(key)
				if (group === undefined) {
					group = { objects: new Set(), kept: 0 }
					groups.set(key, group)
				}
				if (group.objects.has(row.object)) {
					doomed.push(row)
					continue
				}
				if (group.kept >= keepPerKey || Number(row.validTo) < cutoff) {
					doomed.push(row)
					continue
				}
				group.objects.add(row.object)
				group.kept += 1
			}
			if (doomed.length === 0) return { removed: 0, deletedIds: [] }
			const deleteFts = prepare('DELETE FROM mem_fact_fts WHERE rowid = ?')
			const deleteMentions = prepare("DELETE FROM mem_mention WHERE ref_type = 'fact' AND ref_id = ?")
			const deleteFact = prepare('DELETE FROM mem_fact WHERE rowid = ?')
			let count = 0
			const ids = []
			for (const row of doomed) {
				deleteFts.run(row.rowid)
				deleteMentions.run(row.id)
				const info = deleteFact.run(row.rowid)
				if (Number(info.changes ?? 0) > 0) {
					count += Number(info.changes ?? 0)
					ids.push(row.id)
				}
			}
			if (count > 0) {
				refreshGraphDegrees()
				bumpFactRevision()
			}
			return { removed: count, deletedIds: ids }
		})
		if (deletedIds.length > 0 && typeof onDeleteFactIds === 'function') {
			try { onDeleteFactIds(deletedIds) } catch {}
		}
		return { removed }
	}

	/** Delete pre-existing wrapper/error/ref/hash/event noise nodes and their mentions. */
	function pruneNoisyGraphNodes() {
		const result = inTransaction(() => {
			const rows = prepare('SELECT id, norm_name AS normName, kind FROM mem_node').all()
			const deleteMentions = prepare('DELETE FROM mem_mention WHERE node_id = ?')
			const deleteNode = prepare('DELETE FROM mem_node WHERE id = ?')
			let nodesRemoved = 0
			let mentionsRemoved = 0
			for (const row of rows) {
				if (!isNoisyEntityName(row.normName, row.kind)) continue
				const mentionInfo = deleteMentions.run(row.id)
				mentionsRemoved += Number(mentionInfo.changes ?? 0)
				const nodeInfo = deleteNode.run(row.id)
				nodesRemoved += Number(nodeInfo.changes ?? 0)
			}
			return { nodesRemoved, mentionsRemoved }
		})
		nodeIdCache.clear()
		return result
	}

	/** Recompute stored `mem_node.degree` from actual unique `mem_mention` rows. */
	function refreshGraphDegrees({ scopeKey } = {}) {
		const hasScope = typeof scopeKey === 'string'
		const scopeSql = hasScope ? ' AND scope_key = ?' : ''
		const scopeArgs = hasScope ? [scopeKey] : []
		const mismatchRow = prepare(
			'SELECT COUNT(*) AS c FROM mem_node WHERE degree != (SELECT COUNT(*) FROM mem_mention WHERE mem_mention.node_id = mem_node.id)' + scopeSql,
		).get(...scopeArgs)
		const mismatchesBefore = Number(mismatchRow?.c ?? 0)
		if (mismatchesBefore === 0) {
			return { nodesUpdated: 0, mismatchesBefore: 0 }
		}
		const info = prepare(
			'UPDATE mem_node SET degree = (SELECT COUNT(*) FROM mem_mention WHERE mem_mention.node_id = mem_node.id)' +
				' WHERE degree != (SELECT COUNT(*) FROM mem_mention WHERE mem_mention.node_id = mem_node.id)' + scopeSql,
		).run(...scopeArgs)
		return { nodesUpdated: Number(info.changes ?? 0), mismatchesBefore }
	}

	/** Return graph integrity, dangling-mention, and coverage health metrics without mutating state. */
	function getGraphHealth() {
		return computeGraphHealth(prepare)
	}

	/** Remove mentions pointing to missing/deleted raws, facts, or digests and prune isolated nodes. */
	function pruneOrphanGraphEdges(options = {}) {
		const minMentions = Number.isInteger(options?.minMentions) && options.minMentions > 0 ? options.minMentions : 2
		const result = inTransaction(() => {
			const rawEdgeDel = prepare(
				"DELETE FROM mem_mention WHERE ref_type = 'raw' AND NOT EXISTS (SELECT 1 FROM raw WHERE raw.id = mem_mention.ref_id)",
			).run()
			const factEdgeDel = prepare(
				"DELETE FROM mem_mention WHERE ref_type = 'fact' AND NOT EXISTS (SELECT 1 FROM mem_fact WHERE mem_fact.id = mem_mention.ref_id)",
			).run()
			const digestEdgeDel = prepare(
				"DELETE FROM mem_mention WHERE ref_type = 'digest' AND NOT EXISTS (SELECT 1 FROM tool_digest WHERE tool_digest.id = mem_mention.ref_id AND tool_digest.deleted_at IS NULL AND tool_digest.retired_at IS NULL)",
			).run()
			let weakEdgesRemoved = 0
			if (minMentions > 1) {
				const weakEdgeDel = prepare(
					'DELETE FROM mem_mention WHERE node_id IN (SELECT node_id FROM mem_mention GROUP BY node_id HAVING COUNT(*) < ?)',
				).run(minMentions)
				weakEdgesRemoved = Number(weakEdgeDel.changes ?? 0)
			}
			const nodeDel = prepare(
				'DELETE FROM mem_node WHERE NOT EXISTS (SELECT 1 FROM mem_mention WHERE mem_mention.node_id = mem_node.id)',
			).run()
			const refreshed = refreshGraphDegrees()
			const rawEdgesRemoved = Number(rawEdgeDel.changes ?? 0)
			const factEdgesRemoved = Number(factEdgeDel.changes ?? 0)
			const digestEdgesRemoved = Number(digestEdgeDel.changes ?? 0)
			return {
				edgesRemoved: rawEdgesRemoved + factEdgesRemoved + digestEdgesRemoved,
				rawEdgesRemoved,
				factEdgesRemoved,
				digestEdgesRemoved,
				weakEdgesRemoved,
				nodesRemoved: Number(nodeDel.changes ?? 0),
				nodesUpdated: refreshed.nodesUpdated,
				minMentions,
			}
		})
		// Every cached id may now be gone; the UPDATE-then-check fallback would
		// catch it anyway, and clearing costs one lookup.
		nodeIdCache.clear()
		return result
	}

	/** Inspect or repair dangling mentions and mismatched degrees. Default is dry-run (`apply: false`). */
	function repairGraph({ apply = false } = {}) {
		const before = getGraphHealth()
		if (apply !== true) {
			return {
				applied: false,
				before,
				after: before,
				changesApplied: {
					edgesRemoved: 0,
					rawEdgesRemoved: 0,
					factEdgesRemoved: 0,
					digestEdgesRemoved: 0,
					weakEdgesRemoved: 0,
					nodesRemoved: 0,
					nodesUpdated: 0,
				},
			}
		}
		const pruned = pruneOrphanGraphEdges()
		const refreshed = refreshGraphDegrees()
		const after = getGraphHealth()
		return {
			applied: true,
			before,
			after,
			changesApplied: {
				edgesRemoved: pruned.edgesRemoved,
				rawEdgesRemoved: pruned.rawEdgesRemoved,
				factEdgesRemoved: pruned.factEdgesRemoved,
				digestEdgesRemoved: pruned.digestEdgesRemoved,
				weakEdgesRemoved: pruned.weakEdgesRemoved,
				nodesRemoved: pruned.nodesRemoved,
				nodesUpdated: pruned.nodesUpdated + refreshed.nodesUpdated,
			},
		}
	}

	/** Re-extract every live raw, fact, and digest with the current extractor. Default is dry-run. */
	function rebuildGraphIndex({ apply = false } = {}) {
		const before = getGraphHealth()
		if (apply !== true) {
			return {
				applied: false,
				before,
				after: before,
				changesApplied: {
					rawsIndexed: 0,
					factsIndexed: 0,
					digestsIndexed: 0,
					edgesRemoved: 0,
					nodesRemoved: 0,
					nodesUpdated: 0,
				},
				topNodes: [],
			}
		}

		const changes = inTransaction(() => {
			prepare('DELETE FROM mem_mention').run()
			prepare('DELETE FROM mem_node').run()
			nodeIdCache.clear()

			let rawsIndexed = 0
			const raws = prepare(
				`SELECT id, text, scope_kind AS scopeKind, scope_key AS scopeKey, ts
				 FROM raw
				 WHERE deleted_at IS NULL AND retired_at IS NULL`,
			).all()
			for (const row of raws) {
				const written = indexEntitiesForRef({
					refType: 'raw',
					refId: row.id,
					text: row.text,
					scopeKey: row.scopeKind === SCOPE_PROJECT ? row.scopeKey : PERSON_SCOPE_KEY,
					ts: row.ts,
				})
				if (written > 0) rawsIndexed += 1
			}

			let factsIndexed = 0
			const facts = prepare(
				`SELECT id, summary, scope_kind AS scopeKind, scope_key AS scopeKey, event_ts AS eventTs
				 FROM mem_fact`,
			).all()
			for (const row of facts) {
				const written = indexEntitiesForRef({
					refType: 'fact',
					refId: row.id,
					text: row.summary,
					scopeKey: row.scopeKind === SCOPE_PROJECT ? row.scopeKey : PERSON_SCOPE_KEY,
					ts: row.eventTs,
				})
				if (written > 0) factsIndexed += 1
			}

			let digestsIndexed = 0
			const digests = prepare(
				`SELECT id, summary, entities, scope_kind AS scopeKind, scope_key AS scopeKey, ts
				 FROM tool_digest
				 WHERE deleted_at IS NULL AND retired_at IS NULL`,
			).all()
			for (const row of digests) {
				let entities = []
				try {
					const parsed = JSON.parse(row.entities ?? '[]')
					if (Array.isArray(parsed)) entities = parsed.filter((value) => typeof value === 'string' && value !== '')
				} catch {
					entities = []
				}
				const written = indexEntitiesForRef({
					refType: 'digest',
					refId: row.id,
					text: row.summary,
					scopeKey: row.scopeKind === SCOPE_PROJECT ? row.scopeKey : PERSON_SCOPE_KEY,
					ts: row.ts,
					extraEntities: entities,
				})
				if (written > 0) digestsIndexed += 1
			}

			const pruned = pruneOrphanGraphEdges()
			return { rawsIndexed, factsIndexed, digestsIndexed, pruned }
		})
		nodeIdCache.clear()
		const after = getGraphHealth()
		const topNodes = prepare(
			'SELECT display_name AS displayName, kind, degree FROM mem_node ORDER BY degree DESC, norm_name LIMIT 25',
		).all()
		return {
			applied: true,
			before,
			after,
			changesApplied: {
				rawsIndexed: changes.rawsIndexed,
				factsIndexed: changes.factsIndexed,
				digestsIndexed: changes.digestsIndexed,
				edgesRemoved: changes.pruned.edgesRemoved,
				nodesRemoved: changes.pruned.nodesRemoved,
				nodesUpdated: changes.pruned.nodesUpdated,
			},
			topNodes,
		}
	}

	return {
		indexEntitiesForRef,
		expandGraph,
		upsertFact,
		retractFact,
		restoreFact,
		syncDocumentFacts,
		searchFacts,
		getFactHistory,
		listFacts,
		listFactsTimeline,
		pinFact,
		getFactRevision,
		getFactRelations,
		getGraphSummary,
		pruneHistoricalFacts,
		pruneNoisyGraphNodes,
		pruneOrphanGraphEdges,
		refreshGraphDegrees,
		getGraphHealth,
		repairGraph,
		rebuildGraphIndex,
	}
}

export default createGraphMethods
