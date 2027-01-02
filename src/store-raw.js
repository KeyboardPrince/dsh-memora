import { rmSync } from 'node:fs'
import { SCOPE_ALL, SCOPE_PERSON, SCOPE_PROJECT, PERSON_SCOPE_KEY } from './scope.js'
import { isEmbeddableRawText, isJunkRaw, normalizeAck, normalizeForDedup } from './noise.js'
import { containsInjectedBlock, stripInjectedBlocks } from './echo.js'
import { cosineSimilarity, normalizeVector } from './vec-index.js'
import { buildSegmentedQuery, extractSearchTerms, tokenizeForIndex } from './tokenize.js'
import { createFlatVectorIndex } from './vec-index.js'
import { CHUNK_TRIGGER_CHARS, chunkTextWithOffsets } from './chunk.js'
import { encodeVectorCompact } from './vec-index.js'
import { createGraphMethods } from './graph.js'
import { EMBED_MODEL_FINGERPRINT_KEY, EMBED_TARGET_FP_KEY } from './db.js'
import { charBigramSimilarity, isContinuationTaskHint, isLegacyShellOnlyDigest, normalizeCommandKey } from './tool-digest.js'
import { parseRawSearchQuery } from './retrieve.js'

export { isLegacyShellOnlyDigest as isLegacyEmptyShellDigest } from './tool-digest.js'

const DAY_MS = 86_400_000
const DEDUP_WINDOW_MS = 7 * DAY_MS
const DEDUP_CANDIDATE_LIMIT = 25
export const DEFAULT_COLD_VECTOR_DAYS = 14
export const DEFAULT_EPISODE_CONFIG = {
	idleGapMs: 20 * 60 * 1000,
	bigramThreshold: 0.2,
}

const POST_COMMIT_VERIFY_CATEGORIES = new Set(['测试', '代码检查', '构建'])

function parentDirOf(filePath) {
	const norm = String(filePath ?? '').replaceAll('\\', '/').trim()
	const idx = norm.lastIndexOf('/')
	return idx > 0 ? norm.slice(0, idx) : ''
}

function extractCmdTargets(commands) {
	const out = new Set()
	for (const c of Array.isArray(commands) ? commands : []) {
		if (!c || typeof c !== 'object') continue
		const norm = normalizeCommandKey(c.cmd ?? '')
		if (norm !== '') out.add(norm)
	}
	return out
}

function mintEpisodeId(incoming) {
	const seed = incoming?.id ?? String(incoming?.ts ?? Date.now())
	const suffix = Math.random().toString(36).slice(2, 8)
	return 'ep_' + String(seed).replace(/^d_/, '').slice(0, 12) + '_' + suffix
}

export function resolveActiveEpisodeHint(episodeTurns) {
	const turns = Array.isArray(episodeTurns) ? [...episodeTurns] : []
	turns.sort((a, b) => (Number(a?.ts ?? 0) - Number(b?.ts ?? 0)) || (Number(a?.seq ?? 0) - Number(b?.seq ?? 0)))
	let latestNonEmpty = ''
	for (const t of turns) {
		const hint = typeof t?.taskHint === 'string' ? t.taskHint.trim() : ''
		if (hint === '') continue
		latestNonEmpty = hint
		if (!isContinuationTaskHint(hint)) return hint
	}
	return latestNonEmpty
}

export function determineEpisodeAssignment(activeEpisodeTurns, incoming, config = {}) {
	const turns = Array.isArray(activeEpisodeTurns) ? activeEpisodeTurns : []
	const idleGapMs = Number.isFinite(config?.idleGapMs) && config.idleGapMs > 0 ? config.idleGapMs : DEFAULT_EPISODE_CONFIG.idleGapMs
	const bigramThreshold = Number.isFinite(config?.bigramThreshold) ? config.bigramThreshold : DEFAULT_EPISODE_CONFIG.bigramThreshold

	if (turns.length === 0) {
		return { episodeId: mintEpisodeId(incoming), isNewEpisode: true, splitReason: 'no_session_or_first' }
	}
	const latest = turns[turns.length - 1]
	const currentEpisodeId = latest.episodeId || mintEpisodeId(latest)

	if (latest.gitBranch && incoming?.gitBranch && latest.gitBranch !== incoming.gitBranch) {
		return { episodeId: mintEpisodeId(incoming), isNewEpisode: true, splitReason: 'branch_switch' }
	}

	const incomingMeta = incoming?.meta && typeof incoming.meta === 'object' ? incoming.meta : {}
	const incomingFiles = Array.isArray(incomingMeta.files) ? incomingMeta.files.filter((f) => typeof f === 'string' && f !== '') : []
	const incomingCmds = Array.isArray(incomingMeta.commands) ? incomingMeta.commands.filter((c) => c && typeof c === 'object') : []

	let commitTurn = null
	for (let i = turns.length - 1; i >= 0; i -= 1) {
		const cmds = Array.isArray(turns[i]?.meta?.commands) ? turns[i].meta.commands : []
		if (cmds.some((c) => c?.category === 'Git 提交')) {
			commitTurn = turns[i]
			break
		}
	}
	if (commitTurn !== null) {
		const committedHead = typeof commitTurn.gitHead === 'string' ? commitTurn.gitHead.trim() : ''
		const isAmendOrPush = incomingCmds.some((c) => c.category === 'Git 推送' || (c.category === 'Git 提交' && typeof c.cmd === 'string' && c.cmd.includes('--amend')))
		const isPostCommitVerify =
			incomingFiles.length === 0 &&
			incomingCmds.length > 0 &&
			incomingCmds.every((c) => POST_COMMIT_VERIFY_CATEGORIES.has(c.category)) &&
			committedHead !== '' &&
			incoming?.gitHead === committedHead
		if (!isAmendOrPush && !isPostCommitVerify) {
			return { episodeId: mintEpisodeId(incoming), isNewEpisode: true, splitReason: 'commit_sealed' }
		}
		if (isPostCommitVerify) {
			return { episodeId: currentEpisodeId, isNewEpisode: false, splitReason: null }
		}
	}

	if (Number.isFinite(incoming?.ts) && Number.isFinite(latest?.ts) && incoming.ts - latest.ts > idleGapMs) {
		return { episodeId: mintEpisodeId(incoming), isNewEpisode: true, splitReason: 'idle_gap' }
	}

	if (!isContinuationTaskHint(incoming?.taskHint)) {
		const epFiles = new Set()
		const epDirs = new Set()
		const epCmds = new Set()
		let hasOpenError = false
		for (const t of turns) {
			if (t?.status === 'error') hasOpenError = true
			const tf = Array.isArray(t?.meta?.files) ? t.meta.files : []
			for (const f of tf) {
				if (typeof f !== 'string' || f === '') continue
				epFiles.add(f)
				const d = parentDirOf(f)
				if (d !== '') epDirs.add(d)
			}
			for (const cmd of extractCmdTargets(t?.meta?.commands)) epCmds.add(cmd)
		}
		const fileOverlap = incomingFiles.filter((f) => epFiles.has(f)).length
		const incomingDirs = incomingFiles.map(parentDirOf).filter(Boolean)
		const dirOverlap = incomingDirs.filter((d) => epDirs.has(d)).length
		const inCmds = extractCmdTargets(incomingCmds)
		let cmdOverlap = 0
		for (const c of inCmds) if (epCmds.has(c)) cmdOverlap += 1

		const activeHint = resolveActiveEpisodeHint(turns)
		const sim = charBigramSimilarity(activeHint, incoming.taskHint)
		const resolvesOpenError = hasOpenError && incomingCmds.some((c) => c.ok === true && POST_COMMIT_VERIFY_CATEGORIES.has(c.category))

		if (fileOverlap === 0 && dirOverlap === 0 && cmdOverlap === 0 && sim < bigramThreshold && !resolvesOpenError) {
			return { episodeId: mintEpisodeId(incoming), isNewEpisode: true, splitReason: 'topic_and_artifact_reset' }
		}
	}

	return { episodeId: currentEpisodeId, isNewEpisode: false, splitReason: null }
}

export function computeCodeDrift(digest, currentWorkingBlobs) {
	const fileBlobs = digest?.meta?.fileBlobs
	if (!fileBlobs || typeof fileBlobs !== 'object' || Array.isArray(fileBlobs)) {
		return { drifted: null, changedFiles: [] }
	}
	if (!currentWorkingBlobs || typeof currentWorkingBlobs !== 'object' || Array.isArray(currentWorkingBlobs)) {
		return { drifted: null, changedFiles: [] }
	}
	if (Object.keys(currentWorkingBlobs).length === 0) {
		return { drifted: null, changedFiles: [] }
	}
	const changedFiles = []
	let compared = 0
	for (const [relPath, oldOid] of Object.entries(fileBlobs)) {
		if (typeof oldOid !== 'string' || oldOid === '') continue
		const curOid = currentWorkingBlobs[relPath]
		compared += 1
		if (typeof curOid !== 'string' || curOid === '' || curOid !== oldOid) changedFiles.push(relPath)
	}
	if (compared === 0) return { drifted: null, changedFiles: [] }
	return { drifted: changedFiles.length > 0, changedFiles }
}
export const EMBED_FULL_REBUILD_META_KEY = 'embed_full_rebuild'
const VEC_EPOCH_META_KEY = 'vec_epoch'
const ECHO_WATERMARK_KEY = 'echo_checked_rowid_v2'
const FTS_SEG_WATERMARK_KEY = 'fts_seg_v1_rowid'
const TOPIC_HEAT_META_KEY = 'topic_heat_v1'
const TOPIC_HEAT_RETENTION_MS = 30 * 86_400_000
const TOPIC_HEAT_WINDOW_MS = 7 * 86_400_000
const TOPIC_HEAT_MAX_KEYS = 200
const TOPIC_HEAT_MAX_PER_KEY = 200
const EXCERPT_MAX_CHARS = 380
const CHUNK_READ_TEXT_SQL =
	'COALESCE(rc.text, substr(r.text, rc.char_start + 1, rc.char_end - rc.char_start))'

function clipExcerpt(text, maxChars = EXCERPT_MAX_CHARS) {
	const clean = typeof text === 'string' ? text.trim() : ''
	if (clean === '') return ''
	const chars = Array.from(clean)
	return chars.length > maxChars ? chars.slice(0, maxChars).join('').trimEnd() + '…' : clean
}

function queryFocusedExcerpt(text, terms, maxChars = EXCERPT_MAX_CHARS) {
	if (typeof text !== 'string' || text === '' || !Array.isArray(terms) || terms.length === 0) return null
	const lower = text.toLowerCase()
	let best = -1
	for (const term of terms) {
		const index = lower.indexOf(String(term).toLowerCase())
		if (index < 0) continue
		const codePointIndex = Array.from(text.slice(0, index)).length
		if (best < 0 || codePointIndex < best) best = codePointIndex
	}
	if (best < 0) return null
	const chars = Array.from(text)
	if (chars.length <= maxChars) return chars.join('').trim()
	const start = Math.max(0, Math.min(chars.length - maxChars, best - Math.floor(maxChars * 0.3)))
	const prefix = start > 0 ? '…' : ''
	const suffix = start + maxChars < chars.length ? '…' : ''
	return prefix + chars.slice(start, start + maxChars).join('').trim() + suffix
}

function scoreChunkByQuery(chunkTextValue, terms) {
	if (typeof chunkTextValue !== 'string' || chunkTextValue === '' || terms.length === 0) return 0
	const lower = chunkTextValue.toLowerCase()
	let hits = 0
	for (const term of terms) {
		const lt = term.toLowerCase()
		if (lower.includes(lt)) {
			hits += 1
		} else if (/^[a-z0-9]+[\u3400-\u9fff]$/i.test(lt)) {
			// Match `D盘` against `D 盘` inside chunk text.
			const head = lt.slice(0, -1)
			const tail = lt.slice(-1)
			if (lower.includes(head) && lower.includes(tail)) hits += 0.85
		}
	}
	return hits / terms.length
}

function stableRowTie(left, right) {
	if (left.id === right.id) return 0
	return left.id < right.id ? -1 : 1
}

function extraRawFilters(options = {}, qualified = false) {
	const prefix = qualified ? 'raw.' : ''
	let sql = ''
	const args = []
	if (Number.isFinite(options.since)) {
		sql += ' AND ' + prefix + 'ts >= ?'
		args.push(options.since)
	}
	if (Number.isFinite(options.until)) {
		sql += ' AND ' + prefix + 'ts <= ?'
		args.push(options.until)
	}
	if (typeof options.role === 'string' && options.role !== '') {
		sql += ' AND ' + prefix + 'role = ?'
		args.push(options.role)
	}
	if (typeof options.sessionId === 'string' && options.sessionId !== '') {
		sql += ' AND ' + prefix + 'session_id = ?'
		args.push(options.sessionId)
	}
	return { sql, args }
}

function parseJsonArray(raw) {
	if (typeof raw !== 'string' || raw === '') return []
	try {
		const parsed = JSON.parse(raw)
		return Array.isArray(parsed) ? parsed : []
	} catch {
		return []
	}
}

function parseJsonObject(raw) {
	if (typeof raw !== 'string' || raw === '') return null
	try {
		const parsed = JSON.parse(raw)
		return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed : null
	} catch {
		return null
	}
}

function decodeDigestRow(row) {
	const entities = parseJsonArray(row.entities).filter((e) => typeof e === 'string' && e !== '')
	const sourceRawIds = parseJsonArray(row.sourceRawIds).filter((e) => typeof e === 'string' && e !== '')
	const meta = parseJsonObject(row.metaJson)
	return {
		id: row.id,
		sessionId: row.sessionId,
		seq: row.seq,
		ts: row.ts,
		scopeKind: row.scopeKind,
		scopeKey: row.scopeKey,
		summary: row.summary,
		entities,
		taskHint: row.taskHint ?? null,
		sourceRawIds,
		status: row.status ?? null,
		meta,
		episodeId: row.episodeId ?? null,
		supersededBy: row.supersededBy ?? null,
		supersessionReason: row.supersessionReason ?? null,
		gitBranch: row.gitBranch ?? null,
		gitHead: row.gitHead ?? null,
		deletedAt: row.deletedAt ?? null,
		retiredAt: row.retiredAt ?? null,
	}
}

function digestSearchText(row) {
	const meta = parseJsonObject(row.metaJson) ?? row.meta ?? {}
	const highValue = []
	const longCmds = []
	const addHigh = (value) => {
		if (typeof value === 'string' && value.trim() !== '') highValue.push(value.trim())
		else if (value && typeof value === 'object') {
			for (const key of ['path', 'file', 'name', 'filename', 'description', 'displayCmd', 'message', 'error', 'reason', 'summary', 'title']) {
				if (typeof value[key] === 'string' && value[key].trim() !== '') highValue.push(value[key].trim())
			}
		}
	}
	const addCmd = (value) => {
		if (!value || typeof value !== 'object') return
		for (const key of ['cmd', 'command']) {
			if (typeof value[key] === 'string' && value[key].trim() !== '') longCmds.push(value[key].trim())
		}
	}
	for (const field of ['files', 'symbols', 'errors', 'failingTests', 'deliverables']) {
		const value = meta[field]
		if (Array.isArray(value)) value.forEach(addHigh)
		else addHigh(value)
	}
	if (Array.isArray(meta.commands)) {
		meta.commands.forEach(addHigh)
		meta.commands.forEach(addCmd)
	} else if (meta.commands) {
		addHigh(meta.commands)
		addCmd(meta.commands)
	}
	if (meta.git && typeof meta.git === 'object') {
		addHigh(meta.git.branch)
		addHigh(meta.git.subject)
	}
	if (meta.error !== undefined) addHigh(meta.error)
	if (typeof row.gitBranch === 'string' && row.gitBranch.trim() !== '') highValue.push(row.gitBranch.trim())
	return {
		highValue: highValue.join(' '),
		longCmds: longCmds.join(' '),
	}
}

function digestTokenInput(row) {
	const entities = parseJsonArray(row.entities).filter((e) => typeof e === 'string' && e !== '')
	const { highValue, longCmds } = digestSearchText(row)
	const parts = []
	if (row.taskHint) parts.push(row.taskHint)
	if (highValue) parts.push(highValue)
	if (row.summary) parts.push(String(row.summary))
	if (entities.length > 0) parts.push(entities.join(' '))
	if (longCmds) parts.push(longCmds)
	return parts.join(' ')
}

const DIGEST_COLS =
	'id, session_id AS sessionId, seq, ts, scope_kind AS scopeKind, scope_key AS scopeKey, summary, entities, task_hint AS taskHint, source_raw_ids AS sourceRawIds, status, meta_json AS metaJson, episode_id AS episodeId, superseded_by AS supersededBy, supersession_reason AS supersessionReason, git_branch AS gitBranch, git_head AS gitHead, deleted_at AS deletedAt, retired_at AS retiredAt'
const DIGEST_COLS_TD =
	'td.id, td.session_id AS sessionId, td.seq, td.ts, td.scope_kind AS scopeKind, td.scope_key AS scopeKey, td.summary, td.entities, td.task_hint AS taskHint, td.source_raw_ids AS sourceRawIds, td.status, td.meta_json AS metaJson, td.episode_id AS episodeId, td.superseded_by AS supersededBy, td.supersession_reason AS supersessionReason, td.git_branch AS gitBranch, td.git_head AS gitHead, td.deleted_at AS deletedAt, td.retired_at AS retiredAt'

export function createRawMethods({
	db,
	prepare = (sql) => db.prepare(sql),
	now,
	inTransaction,
	DEFAULT_RAW_LIST_LIMIT,
	assertNoSecret,
	RAW_COLUMNS,
	RAW_COLUMNS_QUALIFIED,
	NOT_DELETED,
	LIVE_FILTER = 'deleted_at IS NULL AND retired_at IS NULL',
	MAX_VECTOR_SCAN,
	tierFilter,
	tierFilterInclusive = tierFilter,
	encodeVector,
	decodeVector,
	mintRawId,
	likePattern,
	cachePath = null,
}) {
	function bumpVecEpoch() {
		setMetaInt(VEC_EPOCH_META_KEY, getMetaInt(VEC_EPOCH_META_KEY) + 1)
	}

	const vecIndex = createFlatVectorIndex(db, {
		cachePath,
		getFingerprint: () => `${getMetaValue(EMBED_MODEL_FINGERPRINT_KEY) ?? ''}:${getMetaInt(VEC_EPOCH_META_KEY)}`,
	})
	const graphMethods = createGraphMethods({
		db,
		prepare,
		now,
		inTransaction,
		assertNoSecret,
		tierFilter,
		onDeleteFactIds: (ids) => {
			for (const id of ids) deleteAuxEmbedding('fact', id)
		},
	})
	let ftsSegSyncedRowid = -1
	const hasTrigramFts = Boolean(
		db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'raw_fts'").get(),
	)
	const hasEmbeddedPartialIndex = Boolean(
		db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_raw_embedded'").get(),
	)

	// Lightweight in-memory mirror of `aux_vec` for sub-ms semantic recall across facts/digests/topics.
	let auxLoaded = false
	const auxMap = new Map()
	const auxKey = (refType, refId) => refType + '\0' + refId
	let cachedInactiveFactsRev = null
	let cachedInactiveFactsSet = null
	let cachedInactiveDigestsRev = null
	let cachedInactiveDigestsSet = null

	function loadAuxIfNeeded() {
		if (auxLoaded) return
		auxLoaded = true
		auxMap.clear()
		try {
			const rows = prepare(
				'SELECT ref_type AS refType, ref_id AS refId, scope_kind AS scopeKind, scope_key AS scopeKey, text_hash AS textHash, embedding, ts FROM aux_vec',
			).all()
			for (const row of rows) {
				const rawVec = decodeVector(row.embedding)
				if (rawVec === null) continue
				const unit = normalizeVector(rawVec)
				if (unit === null) continue
				auxMap.set(auxKey(row.refType, row.refId), {
					refType: row.refType,
					refId: row.refId,
					scopeKind: row.scopeKind,
					scopeKey: row.scopeKey,
					textHash: row.textHash ?? null,
					unitVec: unit,
					ts: Number(row.ts ?? 0),
				})
			}
		} catch {
			// Table might not exist in mocked DBs.
		}
	}

	function selectScopeFilter(scope, includePerson = false) {
		return includePerson ? tierFilterInclusive(scope) : tierFilter(scope)
	}

	function getMetaValue(key) {
		const row = prepare('SELECT value FROM meta WHERE key = ?').get(key)
		return row ? String(row.value) : null
	}

	function setMetaValue(key, value) {
		prepare(
			'INSERT INTO meta (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
		).run(key, String(value), now())
	}

	function getMetaInt(key) {
		const row = prepare('SELECT value FROM meta WHERE key = ?').get(key)
		if (!row) return 0
		const parsed = Number.parseInt(String(row.value), 10)
		return Number.isFinite(parsed) ? parsed : 0
	}

	function setMetaInt(key, value) {
		setMetaValue(key, String(value))
	}

	function readTopicHeatMap() {
		let parsed
		try {
			const raw = getMetaValue(TOPIC_HEAT_META_KEY)
			parsed = raw === null ? {} : JSON.parse(raw)
		} catch {
			return {}
		}
		if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
		return parsed
	}

	/** Record one topic-note recall hit in the bounded `meta` heat map. */
	function recordTopicHit(input = {}) {
		const topic = String(input?.topic ?? '').trim().replace(/\.md$/i, '')
		if (topic === '') return false
		const rawScope = input?.scopeKey
		const scopeKey = typeof rawScope === 'string' ? rawScope.trim() : ''
		const at = Number.isFinite(input?.now) ? input.now : now()
		const cutoff = at - TOPIC_HEAT_RETENTION_MS
		const map = readTopicHeatMap()
		const cleaned = {}
		for (const [key, value] of Object.entries(map)) {
			if (!Array.isArray(value)) continue
			const kept = value
				.map((ts) => Number(ts))
				.filter((ts) => Number.isFinite(ts) && ts >= cutoff)
				.slice(-TOPIC_HEAT_MAX_PER_KEY)
			if (kept.length > 0) cleaned[key] = kept
		}
		const key = scopeKey + ':' + topic
		const hits = Array.isArray(cleaned[key]) ? cleaned[key] : []
		hits.push(at)
		cleaned[key] = hits.slice(-TOPIC_HEAT_MAX_PER_KEY)
		const keys = Object.keys(cleaned)
		if (keys.length > TOPIC_HEAT_MAX_KEYS) {
			keys.sort((a, b) => Math.max(...cleaned[a]) - Math.max(...cleaned[b]))
			for (const stale of keys.slice(0, keys.length - TOPIC_HEAT_MAX_KEYS)) delete cleaned[stale]
		}
		setMetaValue(TOPIC_HEAT_META_KEY, JSON.stringify(cleaned))
		return true
	}

	/** Return `{ "<scopeKey>:<slug>": [ts, ...] }` hits inside the recent window. */
	function getTopicHeat(options = {}) {
		const nowMs = Number.isFinite(options?.now) ? options.now : now()
		const rawWindow = Number(options?.windowMs)
		const windowMs = Number.isFinite(rawWindow) && rawWindow >= 0 ? rawWindow : TOPIC_HEAT_WINDOW_MS
		const cutoff = nowMs - windowMs
		const map = readTopicHeatMap()
		const out = {}
		for (const [key, value] of Object.entries(map)) {
			if (!Array.isArray(value)) continue
			const kept = value.map((ts) => Number(ts)).filter((ts) => Number.isFinite(ts) && ts >= cutoff)
			if (kept.length > 0) out[key] = kept
		}
		return out
	}

	function getModelFingerprint() {
		return getMetaValue(EMBED_MODEL_FINGERPRINT_KEY)
	}

	function setModelFingerprint(fp) {
		if (typeof fp !== 'string' || fp.trim() === '') {
			throw new TypeError('setModelFingerprint requires a non-empty string')
		}
		const trimmed = fp.trim()
		setMetaValue(EMBED_MODEL_FINGERPRINT_KEY, trimmed)
		return trimmed
	}

	function indexSegmentedRow(rowid, text) {
		const tokens = tokenizeForIndex(text)
		prepare('DELETE FROM raw_fts_seg WHERE rowid = ?').run(rowid)
		if (tokens !== '') {
			prepare('INSERT INTO raw_fts_seg (rowid, tokens) VALUES (?, ?)').run(rowid, tokens)
		}
	}

	function ensureWatermarkLoaded() {
		if (ftsSegSyncedRowid < 0) {
			ftsSegSyncedRowid = getMetaInt(FTS_SEG_WATERMARK_KEY)
		}
	}

	function syncSegmentedFts() {
		ensureWatermarkLoaded()
		const maxRow = prepare('SELECT MAX(rowid) AS maxId FROM raw').get()
		const maxId = Number.isFinite(maxRow?.maxId) ? Number(maxRow.maxId) : 0
		if (maxId <= ftsSegSyncedRowid) return 0
		const rows = prepare(
			'SELECT r.rowid, r.text, r.retired_at AS retiredAt, EXISTS (SELECT 1 FROM raw_fts_seg s WHERE s.rowid = r.rowid) AS inSeg FROM raw r WHERE r.rowid > ?',
		).all(ftsSegSyncedRowid)
		if (rows.length > 0) {
			const delStmt = prepare('DELETE FROM raw_fts_seg WHERE rowid = ?')
			const insStmt = prepare('INSERT INTO raw_fts_seg (rowid, tokens) VALUES (?, ?)')
			inTransaction(() => {
				for (const row of rows) {
					const isRetired = row.retiredAt !== null && row.retiredAt !== undefined
					const inSeg = Boolean(row.inSeg)
					if (!isRetired && inSeg) continue
					if (inSeg) delStmt.run(row.rowid)
					if (!isRetired) {
						const tokens = tokenizeForIndex(row.text)
						if (tokens !== '') insStmt.run(row.rowid, tokens)
					}
				}
				setMetaInt(FTS_SEG_WATERMARK_KEY, maxId)
			})
		} else {
			setMetaInt(FTS_SEG_WATERMARK_KEY, maxId)
		}
		ftsSegSyncedRowid = maxId
		return rows.length
	}

	function syncChunksForRaw(rawId, text) {
		prepare('DELETE FROM raw_chunk WHERE raw_id = ?').run(rawId)
		if (typeof text !== 'string' || text.length <= CHUNK_TRIGGER_CHARS) return 0
		const chunks = chunkTextWithOffsets(text)
		if (chunks.length <= 1) return 0
		// The chunk text lives in `raw`; only code-point offsets are stored here
		// (legacy rows with no exact match may still carry `text`).
		const stmt = prepare(
			'INSERT INTO raw_chunk (id, raw_id, chunk_index, text, char_start, char_end, skip_embed, embedding) VALUES (?, ?, ?, NULL, ?, ?, ?, NULL)',
		)
		for (let idx = 0; idx < chunks.length; idx += 1) {
			const chunk = chunks[idx]
			stmt.run(rawId + '_c' + idx, rawId, idx, chunk.start, chunk.end, chunk.skipEmbed === true ? 1 : 0)
		}
		return chunks.length
	}

	/** Rebuild legacy chunk rows that still carry a copied `text` (or lack offsets) */
	function rechunkLegacyRawChunks() {
		const rows = prepare(
			'SELECT DISTINCT r.id AS id, r.text AS text FROM raw_chunk rc JOIN raw r ON r.id = rc.raw_id' +
				' WHERE rc.text IS NOT NULL OR rc.char_start IS NULL OR rc.char_end IS NULL',
		).all()
		if (rows.length === 0) return { raws: 0, chunks: 0 }
		const del = prepare('DELETE FROM raw_chunk WHERE raw_id = ?')
		const ins = prepare(
			'INSERT INTO raw_chunk (id, raw_id, chunk_index, text, char_start, char_end, skip_embed, embedding) VALUES (?, ?, ?, NULL, ?, ?, ?, NULL)',
		)
		let chunks = 0
		inTransaction(() => {
			for (const row of rows) {
				del.run(row.id)
				if (typeof row.text !== 'string' || row.text.length <= CHUNK_TRIGGER_CHARS) continue
				const pieces = chunkTextWithOffsets(row.text)
				if (pieces.length <= 1) continue
				for (let idx = 0; idx < pieces.length; idx += 1) {
					const piece = pieces[idx]
					ins.run(row.id + '_c' + idx, row.id, idx, piece.start, piece.end, piece.skipEmbed === true ? 1 : 0)
					chunks += 1
				}
			}
		})
		// Chunk slot keys changed meaning; force a clean reload on next search.
		try { vecIndex.invalidate() } catch {}
		return { raws: rows.length, chunks }
	}

	/** Query `mem_fact.source_raw_ids` (and optionally active `tool_digest.source_raw_ids`) for citations of the given raw IDs. */
	function citationsForRawIds(ids, options = {}) {
		const map = new Map()
		const clean = Array.isArray(ids) ? [...new Set(ids.filter((id) => typeof id === 'string' && id !== ''))] : []
		if (clean.length === 0) return map
		const activeOnly = options.activeOnly !== false
		const factOnly = options.factOnly === true
		const rows = prepare(
			'SELECT j.value AS rawId, mf.id AS factId, mf.summary AS summary, mf.subject AS subject, mf.predicate AS predicate, mf.scope_kind AS scopeKind, mf.scope_key AS scopeKey' +
				' FROM mem_fact mf,' +
				" json_each(CASE WHEN json_valid(mf.source_raw_ids) AND json_type(mf.source_raw_ids) = 'array' THEN mf.source_raw_ids ELSE '[]' END) j" +
				" WHERE mf.source_raw_ids IS NOT NULL AND mf.source_raw_ids != '' AND mf.source_raw_ids != '[]'" +
				(activeOnly ? ' AND mf.valid_to IS NULL' : '') +
				' AND j.value IN (SELECT value FROM json_each(?))',
		).all(JSON.stringify(clean))
		const seenFactIds = new Map()
		for (const row of rows) {
			let entry = map.get(row.rawId)
			if (entry === undefined) {
				entry = { count: 0, citingTexts: [], citingFacts: [] }
				map.set(row.rawId, entry)
			}
			entry.count += 1
			if (typeof row.summary === 'string' && row.summary !== '') {
				entry.citingTexts.push(row.summary)
			}
			if (typeof row.factId === 'string' && row.factId !== '') {
				let seen = seenFactIds.get(row.rawId)
				if (seen === undefined) {
					seen = new Set()
					seenFactIds.set(row.rawId, seen)
				}
				if (!seen.has(row.factId)) {
					seen.add(row.factId)
					entry.citingFacts.push({
						id: row.factId,
						summary: row.summary ?? '',
						subject: row.subject ?? '',
						predicate: row.predicate ?? '',
						scopeKind: row.scopeKind ?? '',
						scopeKey: row.scopeKey ?? '',
					})
				}
			}
		}
		if (!factOnly && activeOnly) {
			const digestRows = prepare(
				'SELECT j.value AS rawId, td.summary AS summary' +
					' FROM tool_digest td,' +
					" json_each(CASE WHEN json_valid(td.source_raw_ids) AND json_type(td.source_raw_ids) = 'array' THEN td.source_raw_ids ELSE '[]' END) j" +
					' WHERE td.deleted_at IS NULL AND td.retired_at IS NULL' +
					" AND td.source_raw_ids IS NOT NULL AND td.source_raw_ids != '' AND td.source_raw_ids != '[]'" +
					' AND j.value IN (SELECT value FROM json_each(?))',
			).all(JSON.stringify(clean))
			for (const row of digestRows) {
				let entry = map.get(row.rawId)
				if (entry === undefined) {
					entry = { count: 0, citingTexts: [], citingFacts: [] }
					map.set(row.rawId, entry)
				}
				entry.count += 1
				if (typeof row.summary === 'string' && row.summary !== '') {
					entry.citingTexts.push(row.summary)
				}
			}
		}
		return map
	}

	/**
	 * Count how many facts cite a raw fragment (or batch of fragments) via `mem_fact.source_raw_ids`.
	 */
	function countRawCitations(idOrIds, options = {}) {
		if (typeof idOrIds === 'string') {
			if (idOrIds === '') return 0
			return citationsForRawIds([idOrIds], options).get(idOrIds)?.count ?? 0
		}
		if (Array.isArray(idOrIds)) {
			return citationsForRawIds(idOrIds, options)
		}
		return 0
	}

	/** Resolve `matchedExcerpt` (~200-380 chars) and `matchedChunkIdx` for raw rows by scoring their `raw_chunk` slices against `vector` and/or `query`. */
	function resolveRawExcerpts(rows, options = {}) {
		if (!Array.isArray(rows) || rows.length === 0) return rows
		const fallbackVector = options.vector
		const vectorsById = options.vectorsById instanceof Map ? options.vectorsById : null
		const query = typeof options.query === 'string' ? options.query.trim() : ''
		const terms = query !== '' ? extractSearchTerms(query, { dropStopWords: true }) : []

		const ids = [...new Set(rows.map((r) => r?.id).filter((id) => typeof id === 'string' && id !== ''))]
		const chunksByRaw = new Map()
		if (ids.length > 0) {
			const chunkRows = prepare(
				'SELECT rc.raw_id AS rawId, rc.chunk_index AS chunkIndex, ' + CHUNK_READ_TEXT_SQL + ' AS text, rc.embedding' +
					' FROM raw_chunk rc LEFT JOIN raw r ON r.id = rc.raw_id' +
					' WHERE rc.raw_id IN (SELECT value FROM json_each(?)) ORDER BY rc.chunk_index ASC',
			).all(JSON.stringify(ids))
			for (const c of chunkRows) {
				let list = chunksByRaw.get(c.rawId)
				if (list === undefined) {
					list = []
					chunksByRaw.set(c.rawId, list)
				}
				list.push(c)
			}
		}

		return rows.map((row) => {
			if (!row || !row.id) return row
			const vector = vectorsById?.get(row.id) ?? fallbackVector
			const hasVec = ArrayBuffer.isView(vector) || (Array.isArray(vector) && vector.length > 0)
			const chunks = chunksByRaw.get(row.id)
			if (!chunks || chunks.length === 0) {
				return {
					...row,
					matchedChunkIdx: row.matchedChunkIdx ?? null,
					matchedExcerpt:
						row.matchedExcerpt ??
						(terms.length > 0 ? queryFocusedExcerpt(row.text, terms) : null) ??
						clipExcerpt(row.text),
				}
			}
			let bestChunk = chunks[0]
			let bestScore = -Infinity
			for (const chunk of chunks) {
				let score = 0
				if (hasVec && chunk.embedding) {
					const cVec = decodeVector(chunk.embedding)
					const sim = cVec !== null ? cosineSimilarity(vector, cVec) : Number.NaN
					if (Number.isFinite(sim)) score += sim * 2.0
				}
				if (terms.length > 0) {
					score += scoreChunkByQuery(chunk.text, terms)
				}
				if (score > bestScore) {
					bestScore = score
					bestChunk = chunk
				}
			}
			return {
				...row,
				matchedChunkIdx: bestScore > 0 ? Number(bestChunk.chunkIndex) : null,
				matchedExcerpt:
					(bestScore > 0 ? null : queryFocusedExcerpt(row.text, terms)) ??
					clipExcerpt(bestChunk.text),
			}
		})
	}

	function insertRaw(input) {
		const text = input?.text
		if (typeof text !== 'string' || text === '') {
			throw new TypeError('a raw fragment needs non-empty text')
		}
		assertNoSecret(text)
		ensureWatermarkLoaded()
		const sessionId = input.sessionId ?? null
		const seq = input.seq ?? null
		const ts = input.ts ?? now()
		const scopeKind = input.scopeKind ?? SCOPE_PERSON
		const scopeKey = input.scopeKey ?? PERSON_SCOPE_KEY
		const role = input.role ?? null

		if (input.dedup !== false && Number.isFinite(ts)) {
			const norm = normalizeForDedup(text)
			if (norm !== '') {
				const candidates = prepare(
					'SELECT id, text FROM raw WHERE ' +
						LIVE_FILTER +
						" AND scope_kind = ? AND scope_key = ? AND COALESCE(role, '') = ? AND COALESCE(session_id, '') = ? AND ts >= ? AND ts <= ? ORDER BY ts DESC, rowid DESC LIMIT ?",
				).all(scopeKind, scopeKey, role ?? '', sessionId ?? '', ts - DEDUP_WINDOW_MS, ts + DEDUP_WINDOW_MS, DEDUP_CANDIDATE_LIMIT)
				for (const cand of candidates) {
					if (normalizeForDedup(cand.text) === norm) {
						prepare(
							'UPDATE raw SET ts = MAX(ts, ?), seq = CASE WHEN ? IS NOT NULL THEN MAX(COALESCE(seq, -1), ?) ELSE seq END WHERE id = ? AND ' +
								LIVE_FILTER,
						).run(ts, seq, seq, cand.id)
						return cand.id
					}
				}
			}
		}

		const id = input.id ?? mintRawId()
		const info = prepare(
			`INSERT INTO raw (id, text, session_id, seq, ts, scope_kind, scope_key, topic_key, embedding, role)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
		).run(
			id,
			text,
			sessionId,
			seq,
			ts,
			scopeKind,
			scopeKey,
			input.topicKey ?? null,
			role,
		)
		const rowid = Number(info.lastInsertRowid)
		const tokens = tokenizeForIndex(text)
		if (tokens !== '') {
			prepare('INSERT INTO raw_fts_seg (rowid, tokens) VALUES (?, ?)').run(rowid, tokens)
		}
		if (text.length > CHUNK_TRIGGER_CHARS) {
			syncChunksForRaw(id, text)
		}
		return id
	}

	function insertRawBatch(items) {
		const list = Array.isArray(items) ? items : []
		const inserted = []
		const refused = []
		const failed = []
		if (list.length === 0) return { inserted, refused, failed }
		let committedMax = null
		inTransaction(() => {
			for (const item of list) {
				try {
					inserted.push(insertRaw(item))
				} catch (error) {
					if (error?.name === 'SecretRefusedError') refused.push({ item, error })
					else failed.push({ item, error })
				}
			}
			const maxRow = prepare('SELECT MAX(rowid) AS m FROM raw').get()
			committedMax = Number(maxRow?.m ?? 0)
			if (committedMax >= 0) {
				setMetaInt(FTS_SEG_WATERMARK_KEY, committedMax)
			}
		})
		if (committedMax !== null && committedMax > ftsSegSyncedRowid) {
			ftsSegSyncedRowid = committedMax
		}
		return { inserted, refused, failed }
	}

	function getRaw(id, options = {}) {
		let filter = ''
		if (options.includeDeleted !== true) {
			filter = options.liveOnly === true || options.includeRetired === false ? ' AND ' + LIVE_FILTER : ' AND ' + NOT_DELETED
		}
		const sql = 'SELECT ' + RAW_COLUMNS + ' FROM raw WHERE id = ?' + filter
		return prepare(sql).get(id) ?? null
	}

	function softDeleteRaw(id, at = now()) {
		const result = prepare('UPDATE raw SET deleted_at = ? WHERE id = ? AND ' + NOT_DELETED)
			.run(at, id)
		if (result.changes > 0) {
			vecIndex.markDeleted(id)
			return true
		}
		return false
	}

	/** Mark one raw fragment as retired/obsolete ("标为过时"): excludes it from all live keyword/vector searches while preserving it for audit/unretire. */
	function retireRaw(id, at = now()) {
		if (typeof id !== 'string' || id === '') return false
		const row = prepare('SELECT rowid, text FROM raw WHERE id = ? AND ' + LIVE_FILTER).get(id)
		if (!row) return false
		const changed = inTransaction(() => {
			const res = prepare('UPDATE raw SET retired_at = ? WHERE id = ? AND ' + LIVE_FILTER).run(at, id)
			if (res.changes <= 0) return false
			prepare('DELETE FROM raw_fts_seg WHERE rowid = ?').run(row.rowid)
			if (hasTrigramFts) {
				try {
					prepare("INSERT INTO raw_fts (raw_fts, rowid, text) VALUES ('delete', ?, ?)").run(row.rowid, row.text)
				} catch {
					// Best-effort legacy trigram cleanup.
				}
			}
			return true
		})
		if (changed) {
			vecIndex.markDeleted(id)
			return true
		}
		return false
	}

	/** Unretire an obsolete raw fragment: clears `retired_at`, re-indexes into FTS5 and restores/re-upserts into `vecIndex`. */
	function unretireRaw(id) {
		if (typeof id !== 'string' || id === '') return false
		const row = prepare(
			'SELECT rowid, id, text, ts, scope_kind AS scopeKind, scope_key AS scopeKey, role, embedding FROM raw WHERE id = ? AND deleted_at IS NULL AND retired_at IS NOT NULL',
		).get(id)
		if (!row) return false
		const changed = inTransaction(() => {
			const res = prepare('UPDATE raw SET retired_at = NULL WHERE id = ? AND deleted_at IS NULL AND retired_at IS NOT NULL').run(id)
			if (res.changes <= 0) return false
			indexSegmentedRow(row.rowid, row.text)
			if (hasTrigramFts) {
				try {
					prepare('INSERT INTO raw_fts (rowid, text) VALUES (?, ?)').run(row.rowid, row.text)
				} catch {
					// Best-effort legacy trigram restore.
				}
			}
			return true
		})
		if (changed) {
			const hasEmbedding = prepare(
				'SELECT 1 FROM raw WHERE id = ? AND (embedding IS NOT NULL OR EXISTS (SELECT 1 FROM raw_chunk rc WHERE rc.raw_id = raw.id AND rc.embedding IS NOT NULL))',
			).get(id)
			if (hasEmbedding) vecIndex.restore(id)
			if (vecIndex.stats().loaded) {
				if (row.embedding) {
					const vec = decodeVector(row.embedding)
					if (vec !== null) vecIndex.upsert(row, vec)
				}
				const chunks = prepare('SELECT id, embedding FROM raw_chunk WHERE raw_id = ? AND embedding IS NOT NULL').all(id)
				for (const chunk of chunks) {
					const cVec = decodeVector(chunk.embedding)
					if (cVec !== null) vecIndex.upsert(row, cVec, chunk.id)
				}
			}
			return true
		}
		return false
	}

	const ALL_FACT_CITED_RAW_SUBQUERY =
		'SELECT DISTINCT j.value FROM mem_fact mf,' +
		" json_each(CASE WHEN json_valid(mf.source_raw_ids) AND json_type(mf.source_raw_ids) = 'array' THEN mf.source_raw_ids ELSE '[]' END) j" +
		" WHERE mf.source_raw_ids IS NOT NULL AND mf.source_raw_ids != '' AND mf.source_raw_ids != '[]' AND j.value IS NOT NULL"
	const ACTIVE_FACT_CITED_RAW_SUBQUERY =
		'SELECT DISTINCT j.value FROM mem_fact mf,' +
		" json_each(CASE WHEN json_valid(mf.source_raw_ids) AND json_type(mf.source_raw_ids) = 'array' THEN mf.source_raw_ids ELSE '[]' END) j" +
		" WHERE mf.valid_to IS NULL AND mf.source_raw_ids IS NOT NULL AND mf.source_raw_ids != '' AND mf.source_raw_ids != '[]' AND j.value IS NOT NULL"
	const DIGEST_CITED_RAW_SUBQUERY =
		'SELECT DISTINCT j.value FROM tool_digest td,' +
		" json_each(CASE WHEN json_valid(td.source_raw_ids) AND json_type(td.source_raw_ids) = 'array' THEN td.source_raw_ids ELSE '[]' END) j" +
		" WHERE td.deleted_at IS NULL AND td.retired_at IS NULL AND td.source_raw_ids IS NOT NULL AND td.source_raw_ids != '' AND td.source_raw_ids != '[]' AND j.value IS NOT NULL"

	function softDeleteExpiredRaws(options = {}) {
		const at = Number.isFinite(options.now) ? options.now : now()
		const immediate = options.immediate === true
		const cutoff = Number.isFinite(options.cutoff) ? options.cutoff : null
		if (!immediate && cutoff === null) return []
		const rows = inTransaction(() => {
			if (immediate) {
				return prepare(
					'UPDATE raw SET deleted_at = ? WHERE ' +
						LIVE_FILTER +
						' AND id NOT IN (' +
						ALL_FACT_CITED_RAW_SUBQUERY +
						') AND id NOT IN (' +
						DIGEST_CITED_RAW_SUBQUERY +
						') RETURNING id',
				).all(at)
			}
			return prepare(
				'UPDATE raw SET deleted_at = ? WHERE ' +
					LIVE_FILTER +
					' AND ts IS NOT NULL AND ts <= ? AND (last_used_at IS NULL OR last_used_at <= ?) AND id NOT IN (' +
					ALL_FACT_CITED_RAW_SUBQUERY +
					') AND id NOT IN (' +
					DIGEST_CITED_RAW_SUBQUERY +
					') RETURNING id',
			).all(at, cutoff, cutoff)
		})
		const ids = rows.map((row) => row.id)
		if (ids.length > 0) vecIndex.markDeletedMany(ids)
		return ids
	}

	function restoreRaw(id, options = {}) {
		const at = options !== null && typeof options === 'object' && Number.isFinite(options.at) ? options.at : null
		const result = at === null
			? prepare('UPDATE raw SET deleted_at = NULL WHERE id = ? AND deleted_at IS NOT NULL').run(id)
			: prepare('UPDATE raw SET deleted_at = NULL WHERE id = ? AND deleted_at = ?').run(id, at)
		if (result.changes > 0) {
			const hasEmbedding = prepare(
				'SELECT 1 FROM raw WHERE id = ? AND (embedding IS NOT NULL OR EXISTS (SELECT 1 FROM raw_chunk rc WHERE rc.raw_id = raw.id AND rc.embedding IS NOT NULL))',
			).get(id)
			if (hasEmbedding) vecIndex.restore(id)
			// A skeleton-unloaded long reply had its chunk rows removed; rebuild
			// the offset rows from the preserved raw text so it is fully usable.
			const row = prepare('SELECT id, text, ts, scope_key AS scopeKey FROM raw WHERE id = ?').get(id)
			if (row && typeof row.text === 'string' && row.text.length > CHUNK_TRIGGER_CHARS) {
				const hasChunk = prepare('SELECT 1 FROM raw_chunk WHERE raw_id = ? LIMIT 1').get(id)
				if (hasChunk === undefined) syncChunksForRaw(id, row.text)
			}
			return true
		}
		return false
	}

	function restoreRawsBatch(options = {}) {
		const restoreAll = options?.all === true
		const cleanIds = Array.isArray(options?.ids)
			? [...new Set(options.ids.filter((id) => typeof id === 'string' && id !== ''))]
			: []
		if (!restoreAll && cleanIds.length === 0) return { restored: 0, ids: [] }
		let restoredRows = []
		inTransaction(() => {
			if (restoreAll) {
				restoredRows = prepare(
					'UPDATE raw SET deleted_at = NULL WHERE deleted_at IS NOT NULL RETURNING id, text',
				).all()
			} else {
				restoredRows = prepare(
					'UPDATE raw SET deleted_at = NULL WHERE deleted_at IS NOT NULL AND id IN (SELECT value FROM json_each(?)) RETURNING id, text',
				).all(JSON.stringify(cleanIds))
			}
		})
		if (restoredRows.length === 0) return { restored: 0, ids: [] }
		const restoredIds = restoredRows.map((row) => row.id)
		const jsonIds = JSON.stringify(restoredIds)
		const embeddedRows = prepare(
			'SELECT id FROM raw WHERE id IN (SELECT value FROM json_each(?)) AND (embedding IS NOT NULL OR EXISTS (SELECT 1 FROM raw_chunk rc WHERE rc.raw_id = raw.id AND rc.embedding IS NOT NULL))',
		).all(jsonIds)
		for (const row of embeddedRows) vecIndex.restore(row.id)
		const longRows = restoredRows.filter((row) => typeof row.text === 'string' && row.text.length > CHUNK_TRIGGER_CHARS)
		if (longRows.length > 0) {
			const hasChunkRows = prepare(
				'SELECT DISTINCT raw_id AS rawId FROM raw_chunk WHERE raw_id IN (SELECT value FROM json_each(?))',
			).all(JSON.stringify(longRows.map((row) => row.id)))
			const withChunk = new Set(hasChunkRows.map((row) => row.rawId))
			for (const row of longRows) {
				if (!withChunk.has(row.id)) syncChunksForRaw(row.id, row.text)
			}
		}
		return { restored: restoredRows.length, ids: restoredIds }
	}

	/** Soft-delete (or with \`hard: true\`, purge) a batch of long AI raw rows and remove their chunk rows and vector-index slots. */
	function unloadRawsForSlim(ids, options = {}) {
		const list = Array.isArray(ids) ? [...new Set(ids.filter((id) => typeof id === 'string' && id !== ''))] : []
		if (list.length === 0) return { unloadedIds: [], chunksRemoved: 0 }
		const at = Number.isFinite(options.at) ? options.at : now()
		const hard = options.hard === true
		const jsonIds = JSON.stringify(list)
		const unloadedIds = []
		let chunksRemoved = 0
		inTransaction(() => {
			if (hard) {
				const rows = prepare(
					'SELECT rowid, id FROM raw WHERE id IN (SELECT value FROM json_each(?)) AND ' + LIVE_FILTER,
				).all(jsonIds)
				const segDel = prepare('DELETE FROM raw_fts_seg WHERE rowid = ?')
				const chunkDel = prepare('DELETE FROM raw_chunk WHERE raw_id = ?')
				const rawDel = prepare('DELETE FROM raw WHERE id = ? AND ' + LIVE_FILTER)
				for (const row of rows) {
					if (rawDel.run(row.id).changes > 0) {
						unloadedIds.push(row.id)
						chunksRemoved += Number(chunkDel.run(row.id).changes ?? 0)
						try {
							segDel.run(row.rowid)
						} catch {
							// Legacy files may lack the segmented table in mocked handles.
						}
					}
				}
			} else {
				const rows = prepare(
					'UPDATE raw SET deleted_at = ? WHERE id IN (SELECT value FROM json_each(?)) AND ' +
						LIVE_FILTER + ' RETURNING id',
				).all(at, jsonIds)
				for (const row of rows) unloadedIds.push(row.id)
				if (unloadedIds.length > 0) {
					const jsonUnloaded = JSON.stringify(unloadedIds)
					chunksRemoved = Number(
						prepare('DELETE FROM raw_chunk WHERE raw_id IN (SELECT value FROM json_each(?))').run(jsonUnloaded).changes ?? 0,
					)
				}
			}
		})
		if (unloadedIds.length > 0) {
			for (const id of unloadedIds) {
				if (typeof vecIndex.forgetParent === 'function') vecIndex.forgetParent(id)
				else vecIndex.markDeleted(id)
			}
		}
		return { unloadedIds, chunksRemoved }
	}

	function purgeDeletedRawsDetailed(options = {}) {
		const at = Number.isFinite(options.now) ? options.now : now()
		const purgeAll = options.all === true
		const dryRun = options.dryRun === true
		const includeCited = options.includeCited === true
		const detachDigestRefs = options.detachDigestRefs === true
		const hasIds = Array.isArray(options.ids)
		const cleanIds = hasIds
			? [...new Set(options.ids.filter((id) => typeof id === 'string' && id !== ''))]
			: []
		const cutoff = Number.isFinite(options.olderThanMs) ? at - options.olderThanMs : null
		const maxKeep = Number.isFinite(options.maxKeep) && options.maxKeep >= 0 ? options.maxKeep : null
		if (hasIds && cleanIds.length === 0) {
			return dryRun
				? { total: 0, purgeable: 0, citedCount: 0, removed: 0, skippedCited: 0, detachedDigests: 0, dryRun: true, purgeableIds: [] }
				: { removed: 0, skippedCited: 0, detachedDigests: 0, total: 0, removedIds: [] }
		}
		const deleted = hasIds
			? prepare(
					'SELECT rowid, id, deleted_at FROM raw WHERE deleted_at IS NOT NULL AND id IN (SELECT value FROM json_each(?)) ORDER BY deleted_at DESC, rowid DESC',
				).all(JSON.stringify(cleanIds))
			: prepare('SELECT rowid, id, deleted_at FROM raw WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC, rowid DESC')
				.all()
		if (deleted.length === 0) {
			return dryRun
				? { total: 0, purgeable: 0, citedCount: 0, removed: 0, skippedCited: 0, detachedDigests: 0, dryRun: true, purgeableIds: [] }
				: { removed: 0, skippedCited: 0, detachedDigests: 0, total: 0, removedIds: [] }
		}

		const hasTimeOrCapFilter = cutoff !== null || maxKeep !== null
		const eligible = []
		deleted.forEach((row, index) => {
			const matchAllIds = hasIds && !hasTimeOrCapFilter
			const expired = purgeAll || matchAllIds || (cutoff !== null && Number.isFinite(row.deleted_at) && row.deleted_at <= cutoff)
			const overCap = maxKeep !== null && index >= maxKeep
			if (expired || overCap) eligible.push(row)
		})
		if (eligible.length === 0) {
			return dryRun
				? { total: 0, purgeable: 0, citedCount: 0, removed: 0, skippedCited: 0, detachedDigests: 0, dryRun: true, purgeableIds: [] }
				: { removed: 0, skippedCited: 0, detachedDigests: 0, total: 0, removedIds: [] }
		}

		const eligibleIds = eligible.map((row) => row.id)
		const citedSet = new Set()
		if (!includeCited) {
			const citations = detachDigestRefs
				? citationsForRawIds(eligibleIds, { activeOnly: true, factOnly: true })
				: citationsForRawIds(eligibleIds, { activeOnly: true })
			for (const [rawId, info] of citations) {
				if (info.count > 0) citedSet.add(rawId)
			}
		}

		const doomed = []
		let skippedCited = 0
		for (const row of eligible) {
			if (citedSet.has(row.id)) {
				skippedCited += 1
			} else {
				doomed.push(row)
			}
		}
		if (dryRun) {
			return {
				total: eligible.length,
				purgeable: doomed.length,
				citedCount: skippedCited,
				removed: 0,
				skippedCited,
				detachedDigests: 0,
				dryRun: true,
				purgeableIds: doomed.map((row) => row.id),
			}
		}

		const doomedIds = doomed.map((entry) => entry.id)
		const result = inTransaction(() => {
			let detachedDigests = 0
			if (detachDigestRefs && doomedIds.length > 0) {
				const detachSet = new Set(doomedIds)
				const activeDigests = prepare(
					"SELECT id, source_raw_ids AS sourceRawIds FROM tool_digest WHERE deleted_at IS NULL AND retired_at IS NULL AND source_raw_ids IS NOT NULL AND source_raw_ids != '' AND source_raw_ids != '[]'",
				).all()
				const updateDigest = prepare('UPDATE tool_digest SET source_raw_ids = ? WHERE id = ?')
				for (const row of activeDigests) {
					let ids
					try {
						ids = JSON.parse(row.sourceRawIds)
					} catch {
						continue
					}
					if (!Array.isArray(ids)) continue
					const next = ids.filter((id) => !detachSet.has(id))
					if (next.length === ids.length) continue
					updateDigest.run(JSON.stringify(next), row.id)
					detachedDigests += 1
				}
			}

			let removed = 0
			const removedIds = []
			if (doomed.length > 0) {
				const stmt = prepare('DELETE FROM raw WHERE id = ? AND deleted_at IS NOT NULL')
				const segDel = prepare('DELETE FROM raw_fts_seg WHERE rowid IN (SELECT value FROM json_each(?))')
				const chunkDel = prepare('DELETE FROM raw_chunk WHERE raw_id = ?')
				const removedRowids = []
				for (const entry of doomed) {
					const changes = stmt.run(entry.id).changes
					if (changes > 0) {
						removed += changes
						removedIds.push(entry.id)
						removedRowids.push(entry.rowid)
						chunkDel.run(entry.id)
					}
				}
				if (removedRowids.length > 0) segDel.run(JSON.stringify(removedRowids))
			}
			if (detachedDigests > 0) bumpDigestRevision()
			return { removed, skippedCited, detachedDigests, total: eligible.length, removedIds }
		})
		if (doomedIds.length > 0) vecIndex.markDeletedMany(doomedIds)
		return result
	}

	function purgeDeletedRaws(options = {}) {
		return purgeDeletedRawsDetailed(options).removed
	}

	function stripEchoRaws() {
		const watermark = getMetaInt(ECHO_WATERMARK_KEY)
		const maxRow = prepare('SELECT MAX(rowid) AS maxId FROM raw').get()
		const maxId = Number.isFinite(maxRow?.maxId) ? Number(maxRow.maxId) : 0
		if (maxId <= watermark) return { scanned: 0, cleaned: 0, removed: 0 }

		const rows = prepare('SELECT rowid, id, text FROM raw WHERE rowid > ? AND deleted_at IS NULL').all(watermark)
		let cleaned = 0
		let removed = 0
		const del = prepare('UPDATE raw SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL')
		const upd = prepare('UPDATE raw SET text = ?, embedding = NULL WHERE id = ?')
		const at = now()
		const cleanedIds = []
		const removedIds = []
		inTransaction(() => {
			for (const row of rows) {
				if (!containsInjectedBlock(row.text)) continue
				const stripped = stripInjectedBlocks(row.text)
				if (typeof stripped !== 'string') continue
				if (stripped.trim() === '') {
					if (del.run(at, row.id).changes > 0) {
						removed += 1
						removedIds.push(row.id)
					}
				} else if (stripped !== row.text) {
					if (upd.run(stripped, row.id).changes > 0) {
						cleaned += 1
						cleanedIds.push(row.id)
						indexSegmentedRow(row.rowid, stripped)
						syncChunksForRaw(row.id, stripped)
					}
				}
			}
			setMetaInt(ECHO_WATERMARK_KEY, maxId)
		})
		for (const id of cleanedIds) vecIndex.forgetParent(id)
		if (removedIds.length > 0) vecIndex.markDeletedMany(removedIds)
		return { scanned: rows.length, cleaned, removed }
	}

	function recordNoiseDeletion(text) {
		const token = normalizeAck(text)
		if (token === '') return 0
		prepare(
			'INSERT INTO noise_token (token, deletes) VALUES (?, 1) ON CONFLICT(token) DO UPDATE SET deletes = deletes + 1',
		).run(token)
		const row = prepare('SELECT deletes FROM noise_token WHERE token = ?').get(token)
		return row?.deletes ?? 0
	}

	function learnedNoiseTokens(minDeletes = 2) {
		const rows = prepare('SELECT token FROM noise_token WHERE deletes >= ?').all(minDeletes)
		return new Set(rows.map((row) => row.token))
	}

	/** Soft-delete legacy empty-shell `tool_digest` rows whose summary only contains `遇到错误:` with generic wrapper tokens. */
	function tidyLegacyDigests(options = {}) {
		const at = Number.isFinite(options.now) ? options.now : now()
		const dryRun = options.dryRun === true
		const rows = prepare(
			'SELECT rowid, id, summary, entities, task_hint AS taskHint, meta_json AS metaJson FROM tool_digest WHERE deleted_at IS NULL',
		).all()
		const cleanedIds = []
		const upd = prepare('UPDATE tool_digest SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL')
		const delFts = prepare('DELETE FROM tool_digest_fts WHERE rowid = ?')
		inTransaction(() => {
			for (const row of rows) {
				const entities = parseJsonArray(row.entities)
				if (!isLegacyShellOnlyDigest(row.summary, entities, row.taskHint, { metaJson: row.metaJson })) continue
				if (dryRun) {
					cleanedIds.push(row.id)
					continue
				}
				if (upd.run(at, row.id).changes > 0) {
					delFts.run(row.rowid)
					deleteAuxEmbedding('digest', row.id)
					cleanedIds.push(row.id)
				}
			}
		})
		return cleanedIds
	}

	/** Soft-delete user pure-acknowledgement fragments, assistant pure progress/courtesy noise, and optionally legacy empty-shell `tool_digest` rows. */
	function tidyNoiseRaws(options = {}) {
		const dryRun = options.dryRun === true
		const explicitRole = typeof options.role === 'string' && options.role !== '' ? options.role : null
		const extra = options.extraTokens instanceof Set
			? options.extraTokens
			: new Set(Array.isArray(options.extraTokens) ? options.extraTokens : [])

		const isUserNoise = (text) => isJunkRaw(text) || extra.has(normalizeAck(text))
		let rows
		if (Array.isArray(options.ids) && options.ids.length > 0) {
			rows = options.ids.map((id) => getRaw(id, { liveOnly: true })).filter((row) => row !== null)
		} else if (explicitRole !== null) {
			rows = prepare('SELECT id, text, role FROM raw WHERE role = ? AND ' + LIVE_FILTER).all(explicitRole)
		} else {
			rows = prepare("SELECT id, text, role FROM raw WHERE role IN ('user', 'assistant') AND " + LIVE_FILTER).all()
		}

		const candidateIds = []
		for (const row of rows) {
			if (row === null) continue
			if (explicitRole !== null && row.role !== explicitRole) continue
			if (row.role === 'user') {
				if (isUserNoise(row.text)) candidateIds.push(row.id)
			}
		}

		// Protect fact-cited raws from noise sweeping.
		const citations = citationsForRawIds(candidateIds, { activeOnly: true })
		const rawsCleanedIds = []
		for (const id of candidateIds) {
			if ((citations.get(id)?.count ?? 0) > 0) continue
			if (dryRun) rawsCleanedIds.push(id)
			else if (softDeleteRaw(id)) rawsCleanedIds.push(id)
		}

		const includeDigests = options.includeDigests === true || options.cleanDigests === true
		const digestsCleanedIds = includeDigests ? tidyLegacyDigests(options) : []

		const result = [...rawsCleanedIds]
		const totalCleaned = rawsCleanedIds.length + digestsCleanedIds.length
		Object.defineProperties(result, {
			cleaned: { value: totalCleaned, enumerable: false },
			rawsCleaned: { value: rawsCleanedIds.length, enumerable: false },
			digestsCleaned: { value: digestsCleanedIds.length, enumerable: false },
			rawIds: { value: rawsCleanedIds, enumerable: false },
			digestIds: { value: digestsCleanedIds, enumerable: false },
		})
		return result
	}

	function listRawPage(options = {}) {
		const query = options.query
		const narrowed = typeof query === 'string' && query !== ''
		const role = typeof options.role === 'string' && options.role !== '' ? options.role : null
		const deleted = options.includeDeleted === true || options.status === 'deleted'
		const retired = !deleted && options.status === 'retired'
		const allLive = !deleted && !retired && options.status === 'all'
		const id = typeof options.id === 'string' && options.id !== '' ? options.id : null

		let statusClause
		if (deleted) statusClause = 'raw.deleted_at IS NOT NULL'
		else if (retired) statusClause = 'raw.deleted_at IS NULL AND raw.retired_at IS NOT NULL'
		else if (allLive) statusClause = 'raw.deleted_at IS NULL'
		else statusClause = 'raw.' + LIVE_FILTER

		const where = id !== null ? ['raw.id = ?'] : [statusClause]
		const args = []
		if (id !== null) args.push(id)
		if (id === null && narrowed) {
			where.push(`raw.text LIKE ? ESCAPE '\\'`)
			args.push(likePattern(query))
		}
		if (id === null && role !== null) {
			where.push('raw.role = ?')
			args.push(role)
		}
		if (id === null && Number.isFinite(options.since)) {
			where.push('raw.ts >= ?')
			args.push(options.since)
		}
		if (id === null && Number.isFinite(options.until)) {
			where.push('raw.ts <= ?')
			args.push(options.until)
		}
		if (id === null && options.scope && typeof options.scope.kind === 'string' && typeof options.scope.key === 'string') {
			where.push('raw.scope_kind = ? AND raw.scope_key = ?')
			args.push(options.scope.kind, options.scope.key)
		}
		const clause = ' WHERE ' + where.join(' AND ')
		const limit = options.limit ?? DEFAULT_RAW_LIST_LIMIT
		const offset = options.offset ?? 0
		const rows = id !== null
			? prepare('SELECT ' + RAW_COLUMNS_QUALIFIED + ' FROM raw' + clause).all(...args)
			: prepare(
					'SELECT ' + RAW_COLUMNS_QUALIFIED + ' FROM raw' + clause +
						' ORDER BY raw.ts DESC, raw.rowid DESC LIMIT ? OFFSET ?',
				)
				.all(...args, limit, offset)
		const counted = id !== null ? { total: rows.length } : prepare('SELECT COUNT(*) AS total FROM raw' + clause).get(...args)
		const citations = citationsForRawIds(rows.map((r) => r.id), { activeOnly: true })
		return {
			rows: rows.map((row) => {
				const cite = citations.get(row.id)
				return {
					...row,
					refCount: cite?.count ?? 0,
					citingTexts: cite?.citingTexts ?? [],
					trace: null,
				}
			}),
			total: counted?.total ?? 0,
		}
	}

	function withRawCitations(rows) {
		const citations = citationsForRawIds(rows.map((row) => row.id), { activeOnly: true })
		return rows.map((row) => {
			const cite = citations.get(row.id)
			return {
				...row,
				refCount: cite?.count ?? 0,
				citingTexts: cite?.citingTexts ?? [],
			}
		})
	}

	function listRaw(options = {}) {
		const scoped = typeof options.scopeKind === 'string' && options.scopeKind !== ''
		const filter = options.includeRetired === true ? NOT_DELETED : LIVE_FILTER
		const where = filter + (scoped ? ' AND scope_kind = ? AND scope_key = ?' : '')
		const args = scoped ? [options.scopeKind, typeof options.scopeKey === 'string' ? options.scopeKey : ''] : []
		return prepare(
				'SELECT ' + RAW_COLUMNS + ' FROM raw WHERE ' + where +
					' ORDER BY ts DESC, rowid DESC LIMIT ?',
			)
			.all(...args, options.limit ?? DEFAULT_RAW_LIST_LIMIT)
	}

	function findRaw(options = {}) {
		const query = options.query
		if (typeof query !== 'string' || query === '') {
			throw new TypeError('findRaw needs a non-empty query')
		}
		const limit = options.limit ?? DEFAULT_RAW_LIST_LIMIT
		const tier = selectScopeFilter(options.scope, options.includePerson === true)
		const extra = extraRawFilters(options, false)
		const words = [...new Set(query.split(/\s+/).filter((word) => word !== ''))]
		if (words.length === 0) return []
		const patterns = words.map(likePattern)
		const scan = (clause) =>
			prepare(
				'SELECT ' + RAW_COLUMNS + ' FROM raw WHERE ' + LIVE_FILTER + ' AND ' + clause + tier.sql + extra.sql +
					' ORDER BY ts DESC, rowid DESC LIMIT ?',
			)
				.all(...patterns, ...tier.args, ...extra.args, limit)
		const rows = scan(words.map(() => `text LIKE ? ESCAPE '\\'`).join(' AND '))
		if (words.length < 2 || rows.length >= limit) return rows
		const seen = new Set(rows.map((row) => row.id))
		const rest = scan('(' + words.map(() => `text LIKE ? ESCAPE '\\'`).join(' OR ') + ')')
		for (const row of rest) {
			if (rows.length >= limit) break
			if (seen.has(row.id)) continue
			seen.add(row.id)
			rows.push(row)
		}
		return rows
	}

	function countRaw(options = {}) {
		const query = options.query
		const narrowed = typeof query === 'string' && query !== ''
		const role = typeof options.role === 'string' && options.role !== '' ? options.role : null
		const args = []
		let baseFilter
		if (options.includeDeleted === true || options.status === 'deleted') baseFilter = 'deleted_at IS NOT NULL'
		else if (options.status === 'retired') baseFilter = 'deleted_at IS NULL AND retired_at IS NOT NULL'
		else if (options.includeRetired === true || options.status === 'all') baseFilter = NOT_DELETED
		else baseFilter = LIVE_FILTER
		let statement = 'SELECT COUNT(*) AS total FROM raw WHERE ' + baseFilter
		if (narrowed) {
			statement += ` AND text LIKE ? ESCAPE '\\'`
			args.push(likePattern(query))
		}
		if (role !== null) {
			statement += ' AND role = ?'
			args.push(role)
		}
		const row = prepare(statement).get(...args)
		return row?.total ?? 0
	}

	function searchRawText(options = {}) {
		const match = options.match
		if (typeof match !== 'string' || match === '') {
			throw new TypeError('searchRawText needs a non-empty match expression')
		}
		if (!hasTrigramFts) return []
		const tier = selectScopeFilter(options.scope, options.includePerson === true)
		const extra = extraRawFilters(options, true)
		const sql =
			'SELECT ' + RAW_COLUMNS_QUALIFIED + ', -bm25(raw_fts) AS score' +
			' FROM raw_fts JOIN raw ON raw.rowid = raw_fts.rowid' +
			' WHERE raw_fts MATCH ? AND raw.' + LIVE_FILTER + tier.sql + extra.sql +
			' ORDER BY score DESC, raw.ts DESC LIMIT ?'
		const limit = options.limit ?? DEFAULT_RAW_LIST_LIMIT
		return prepare(sql).all(match, ...tier.args, ...extra.args, limit)
	}

	function searchRawSegmented(options = {}) {
		const parsed = buildSegmentedQuery(options.query)
		if (parsed === null) return { andHits: [], quorumHits: [], orHits: [], orOnlyHits: [], hasSingleCjk: false }
		syncSegmentedFts()
		const tier = selectScopeFilter(options.scope, options.includePerson === true)
		const extra = extraRawFilters(options, true)
		const limit = options.limit ?? DEFAULT_RAW_LIST_LIMIT
		const sql =
			'SELECT ' + RAW_COLUMNS_QUALIFIED + ', -bm25(raw_fts_seg) AS score' +
			' FROM raw_fts_seg JOIN raw ON raw.rowid = raw_fts_seg.rowid' +
			' WHERE raw_fts_seg MATCH ? AND raw.' + LIVE_FILTER + tier.sql + extra.sql +
			' ORDER BY score DESC, raw.ts DESC LIMIT ?'

		const andHits = prepare(sql).all(parsed.andMatch, ...tier.args, ...extra.args, limit)
		const seen = new Set(andHits.map((row) => row.id))
		const quorumHits = []
		if (parsed.quorumMatch !== null && andHits.length < limit) {
			const qRaw = prepare(sql).all(parsed.quorumMatch, ...tier.args, ...extra.args, limit)
			for (const row of qRaw) {
				if (seen.has(row.id)) continue
				seen.add(row.id)
				quorumHits.push(row)
				if (andHits.length + quorumHits.length >= limit) break
			}
		}

		const orOnlyHits = []
		if (parsed.orMatch !== null && andHits.length + quorumHits.length < limit) {
			const orRaw = prepare(sql).all(parsed.orMatch, ...tier.args, ...extra.args, limit)
			for (const row of orRaw) {
				if (seen.has(row.id)) continue
				seen.add(row.id)
				orOnlyHits.push(row)
				if (andHits.length + quorumHits.length + orOnlyHits.length >= limit) break
			}
		}

		const orHits = [...quorumHits, ...orOnlyHits]
		return { andHits, quorumHits, orHits, orOnlyHits, hasSingleCjk: parsed.hasSingleCjk }
	}

	function rawCursorInvalidFilter(cursor) {
		if (!cursor || typeof cursor !== 'object') return true
		return (
			!Number.isFinite(Number(cursor.score)) ||
			!Number.isFinite(Number(cursor.ts)) ||
			!Number.isFinite(Number(cursor.rowid)) ||
			!Number.isInteger(Number(cursor.tier ?? 0))
		)
	}

	/** Exact cursor page for literal quote search. */
	function searchRawLiteralPage(options = {}) {
		const query = typeof options.query === 'string' ? options.query.trim() : ''
		if (query === '') return listRawBrowsePage(options)
		const isExact = options.exact === true
		const exactParsed = isExact ? (options.parsedQuery ?? parseRawSearchQuery(query)) : null
		if (isExact && (!exactParsed || !exactParsed.ok)) {
			return {
				rows: [],
				total: 0,
				hasMore: false,
				nextCursor: null,
				invalidQuery: { code: exactParsed?.code ?? 'invalid_query', message: exactParsed?.message ?? 'Invalid query.' },
			}
		}
		const searchInput = isExact ? exactParsed.positiveQuery : query
		const parsed = options.forceLike === true ? null : buildSegmentedQuery(searchInput)
		const limit = Number.isInteger(options.limit) && options.limit > 0 ? Math.min(options.limit, 200) : 50
		const offset = Number.isInteger(options.offset) && options.offset >= 0 ? options.offset : 0
		const tier = selectScopeFilter(options.scope, options.includePerson === true)
		const extra = extraRawFilters(options, true)
		const cursor = options.cursor && typeof options.cursor === 'object' ? options.cursor : null

		let exactSql = ''
		const exactArgs = []
		if (isExact) {
			for (const term of [...exactParsed.quotedPhrases, ...exactParsed.positiveTerms]) {
				exactSql += ' AND instr(lower(raw.text), lower(?)) > 0'
				exactArgs.push(term)
			}
			for (const excl of exactParsed.excludedTerms) {
				exactSql += ' AND instr(lower(raw.text), lower(?)) = 0'
				exactArgs.push(excl)
			}
		}

		let ctes = []
		let queryArgs = []
		if (parsed !== null) {
			syncSegmentedFts()
			ctes.push(
				`and_hits AS (
					SELECT rowid AS raw_rowid, -bm25(raw_fts_seg) AS score
					FROM raw_fts_seg WHERE raw_fts_seg MATCH ?
				)`,
			)
			queryArgs.push(parsed.andMatch)
			if (!isExact && parsed.quorumMatch !== null) {
				ctes.push(
					`quorum_hits AS (
						SELECT rowid AS raw_rowid, -bm25(raw_fts_seg) AS score
						FROM raw_fts_seg WHERE raw_fts_seg MATCH ?
							AND rowid NOT IN (SELECT raw_rowid FROM and_hits)
					)`,
				)
				queryArgs.push(parsed.quorumMatch)
			}
			if (!isExact && parsed.orMatch !== null) {
				const noQuorum = parsed.quorumMatch !== null
					? ' AND rowid NOT IN (SELECT raw_rowid FROM quorum_hits)'
					: ''
				ctes.push(
					`or_hits AS (
						SELECT rowid AS raw_rowid, -bm25(raw_fts_seg) AS score
						FROM raw_fts_seg WHERE raw_fts_seg MATCH ?
							AND rowid NOT IN (SELECT raw_rowid FROM and_hits)${noQuorum}
					)`,
				)
				queryArgs.push(parsed.orMatch)
			}
			const branches = ['SELECT raw_rowid, score, 0 AS tier FROM and_hits']
			if (!isExact && parsed.quorumMatch !== null) branches.push('SELECT raw_rowid, score, 1 AS tier FROM quorum_hits')
			if (!isExact && parsed.orMatch !== null) branches.push('SELECT raw_rowid, score, 2 AS tier FROM or_hits')
			ctes.push(`matched AS (${branches.join(' UNION ALL ')})`)
			ctes.push(
				`candidates AS (
					SELECT raw.rowid AS _rowid, ${RAW_COLUMNS_QUALIFIED},
						matched.score AS _score, matched.tier AS _tier
					FROM matched
					JOIN raw ON raw.rowid = matched.raw_rowid
					WHERE raw.${LIVE_FILTER}${tier.sql}${extra.sql}${exactSql}
				)`,
			)
		} else if (isExact) {
			ctes.push(
				`candidates AS (
					SELECT raw.rowid AS _rowid, ${RAW_COLUMNS_QUALIFIED},
						0.0 AS _score, 0 AS _tier
					FROM raw
					WHERE raw.${LIVE_FILTER}${tier.sql}${extra.sql}${exactSql}
				)`,
			)
		} else {
			const words = [...new Set(query.split(/\s+/).filter((word) => word !== ''))]
			if (words.length === 0) return listRawBrowsePage(options)
			const patterns = words.map(likePattern)
			const allSql = words.map(() => `raw.text LIKE ? ESCAPE '\\'`).join(' AND ')
			const anySql = words.map(() => `raw.text LIKE ? ESCAPE '\\'`).join(' OR ')
			ctes.push(
				`candidates AS (
					SELECT raw.rowid AS _rowid, ${RAW_COLUMNS_QUALIFIED},
						0.0 AS _score,
						CASE WHEN ${allSql} THEN 0 ELSE 1 END AS _tier
					FROM raw
					WHERE raw.${LIVE_FILTER} AND (${anySql})${tier.sql}${extra.sql}
				)`,
			)
			queryArgs.push(...patterns, ...patterns)
		}
		const baseSql = 'WITH ' + ctes.join(',\n')
		const baseArgs = [...queryArgs, ...tier.args, ...extra.args, ...exactArgs]
		const total = Number(prepare(baseSql + ' SELECT COUNT(*) AS n FROM candidates').get(...baseArgs)?.n ?? 0)
		if (total === 0 && parsed !== null) {
			return searchRawLiteralPage({ ...options, forceLike: true, parsedQuery: exactParsed })
		}
		let cursorSql = ''
		const cursorArgs = []
		if (cursor !== null) {
			if (rawCursorInvalidFilter(cursor)) {
				return searchRawLiteralPage({ ...options, cursor: null, offset: 0 })
			}
			const tierValue = Number(cursor.tier ?? 0)
			const score = Number(cursor.score ?? 0)
			const ts = Number(cursor.ts)
			const rowid = Number(cursor.rowid)
			cursorSql =
				' AND (_tier > ? OR (_tier = ? AND (_score < ? OR (_score = ? AND (ts < ? OR (ts = ? AND _rowid < ?))))))'
			cursorArgs.push(tierValue, tierValue, score, score, ts, ts, rowid)
		}
		const orderSql = '_tier ASC, _score DESC, ts DESC, _rowid DESC'
		const pageArgs = [...baseArgs, ...cursorArgs, limit + 1]
		const offsetSql = cursor === null && offset > 0 ? ' OFFSET ?' : ''
		if (offsetSql !== '') pageArgs.push(offset)
		const raw = prepare(
			baseSql +
				' SELECT * FROM candidates WHERE 1 = 1' +
				cursorSql +
				' ORDER BY ' +
				orderSql +
				' LIMIT ?' +
				offsetSql,
		).all(...pageArgs)
		const hasMore = raw.length > limit
		const pageRaw = raw.slice(0, limit)
		const last = pageRaw[pageRaw.length - 1]
		const rows = withRawCitations(pageRaw.map((row) => {
			const { _rowid: _r, _score: _s, _tier: _t, ...out } = row
			return out
		}))
		return {
			rows,
			total,
			hasMore,
			nextCursor: hasMore && last
				? {
						tier: Number(last._tier) || 0,
						score: Number(last._score) || 0,
						ts: Number(last.ts),
						rowid: Number(last._rowid),
					}
				: null,
		}
	}

	/**
	 * Cursor page for browsing quotes without a search term.
	 */
	function listRawBrowsePage(options = {}) {
		const role = typeof options.role === 'string' && options.role !== '' ? options.role : null
		const deleted = options.includeDeleted === true || options.status === 'deleted'
		const retired = !deleted && options.status === 'retired'
		const allLive = !deleted && !retired && options.status === 'all'
		const statusClause = deleted
			? 'raw.deleted_at IS NOT NULL'
			: retired
				? 'raw.deleted_at IS NULL AND raw.retired_at IS NOT NULL'
				: allLive
					? 'raw.deleted_at IS NULL'
					: 'raw.' + LIVE_FILTER
		const where = [statusClause]
		const args = []
		if (role !== null) {
			where.push('raw.role = ?')
			args.push(role)
		}
		if (Number.isFinite(options.since)) {
			where.push('raw.ts >= ?')
			args.push(options.since)
		}
		if (Number.isFinite(options.until)) {
			where.push('raw.ts <= ?')
			args.push(options.until)
		}
		if (typeof options.sessionId === 'string' && options.sessionId !== '') {
			where.push('raw.session_id = ?')
			args.push(options.sessionId)
		}
		if (options.scope && typeof options.scope.kind === 'string' && typeof options.scope.key === 'string') {
			where.push('raw.scope_kind = ? AND raw.scope_key = ?')
			args.push(options.scope.kind, options.scope.key)
		}
		const limit = Number.isInteger(options.limit) && options.limit > 0 ? Math.min(options.limit, 200) : 50
		const offset = Number.isInteger(options.offset) && options.offset >= 0 ? options.offset : 0
		const cursor = options.cursor && typeof options.cursor === 'object' ? options.cursor : null
		const baseSql = 'WITH candidates AS (SELECT raw.rowid AS _rowid, ' + RAW_COLUMNS_QUALIFIED + ' FROM raw WHERE ' + where.join(' AND ') + ')'
		const total = Number(prepare(baseSql + ' SELECT COUNT(*) AS n FROM candidates').get(...args)?.n ?? 0)
		const cursorSql =
			cursor !== null && Number.isFinite(Number(cursor.ts)) && Number.isFinite(Number(cursor.rowid))
				? ' AND (ts < ? OR (ts = ? AND _rowid < ?))'
				: ''
		const cursorArgs = cursorSql === '' ? [] : [Number(cursor.ts), Number(cursor.ts), Number(cursor.rowid)]
		const pageArgs = [...args, ...cursorArgs, limit + 1]
		const offsetSql = cursor === null && offset > 0 ? ' OFFSET ?' : ''
		if (offsetSql !== '') pageArgs.push(offset)
		const raw = prepare(
			baseSql + ' SELECT * FROM candidates WHERE 1 = 1' + cursorSql + ' ORDER BY ts DESC, _rowid DESC LIMIT ?' + offsetSql,
		).all(...pageArgs)
		const hasMore = raw.length > limit
		const pageRaw = raw.slice(0, limit)
		const rows = withRawCitations(pageRaw.map((row) => {
			const { _rowid: _r, ...out } = row
			return out
		}))
		const last = pageRaw[pageRaw.length - 1]
		return {
			rows,
			total,
			hasMore,
			nextCursor: hasMore && last
				? { tier: 0, score: 0, ts: Number(last.ts), rowid: Number(last._rowid) }
				: null,
		}
	}

	function getRawListRevision() {
		const row = prepare(
			`SELECT COUNT(*) AS n, COALESCE(MAX(rowid), 0) AS maxRow,
				COALESCE(SUM(CASE WHEN deleted_at IS NOT NULL THEN 1 ELSE 0 END), 0) AS deletedCount,
				COALESCE(SUM(CASE WHEN retired_at IS NOT NULL AND deleted_at IS NULL THEN 1 ELSE 0 END), 0) AS retiredCount,
				COALESCE(SUM(COALESCE(deleted_at, 0)), 0) AS deletedStamp,
				COALESCE(SUM(CASE WHEN retired_at IS NOT NULL AND deleted_at IS NULL THEN retired_at ELSE 0 END), 0) AS retiredStamp,
				COALESCE(SUM(length(text)), 0) AS textChars
			FROM raw`,
		).get()
		return [row?.n, row?.maxRow, row?.deletedCount, row?.retiredCount, row?.deletedStamp, row?.retiredStamp, row?.textChars]
			.map((value) => String(value ?? 0))
			.join(':')
	}

	function setRawEmbedding(id, vector) {
		const bytes = encodeVectorCompact(vector)
		if (bytes === null) throw new TypeError('setRawEmbedding needs a non-empty vector')
		const changed =
			prepare('UPDATE raw SET embedding = ? WHERE id = ? AND ' + LIVE_FILTER).run(bytes, id).changes > 0
		if (changed) {
			bumpVecEpoch()
			if (vecIndex.stats().loaded) {
				const meta = prepare('SELECT id, ts, scope_kind AS scopeKind, scope_key AS scopeKey, role FROM raw WHERE id = ?').get(id)
				if (meta) vecIndex.upsert(meta, vector)
			}
		}
		return changed
	}

	function setRawEmbeddingsBatch(entries) {
		const list = Array.isArray(entries) ? entries : []
		if (list.length === 0) return 0
		const upd = prepare('UPDATE raw SET embedding = ? WHERE id = ? AND ' + LIVE_FILTER)
		const metaStmt = prepare('SELECT id, ts, scope_kind AS scopeKind, scope_key AS scopeKey, role FROM raw WHERE id = ?')
		const indexLoaded = vecIndex.stats().loaded
		let written = 0
		inTransaction(() => {
			for (const entry of list) {
				const bytes = encodeVectorCompact(entry?.vector)
				if (bytes === null) continue
				if (upd.run(bytes, entry.id).changes > 0) {
					written += 1
					if (indexLoaded) {
						const meta = metaStmt.get(entry.id)
						if (meta) vecIndex.upsert(meta, entry.vector)
					}
				}
			}
			if (written > 0) bumpVecEpoch()
		})
		return written
	}

	function listEmbeddedRaw(options = {}) {
		const tier = selectScopeFilter(options.scope, options.includePerson === true)
		const rows = prepare(
			'SELECT ' + RAW_COLUMNS_QUALIFIED + ', raw.embedding AS blob FROM raw' +
				' WHERE raw.embedding IS NOT NULL AND raw.' + LIVE_FILTER + tier.sql +
				' ORDER BY raw.ts DESC, raw.rowid DESC LIMIT ?',
		).all(...tier.args, options.limit ?? MAX_VECTOR_SCAN)
		const embedded = []
		for (const { blob, ...row } of rows) {
			const vector = decodeVector(blob)
			if (vector === null) continue
			embedded.push({ ...row, vector })
		}
		return embedded
	}

	function searchRawByVector(options = {}) {
		if (typeof options.sessionId === 'string' && options.sessionId !== '') return []
		const vector = options.vector
		if (!ArrayBuffer.isView(vector) && !Array.isArray(vector)) return []
		const topK = options.topK ?? DEFAULT_RAW_LIST_LIMIT
		const includeVector = options.includeVector === true
		const includePerson = options.includePerson !== false
		const isProjectScoped = options.scope?.kind === SCOPE_PROJECT

		// Primary fast path: contiguous in-memory flat vector index.
		let ranked = null
		if (isProjectScoped && includePerson) {
			const projHits = vecIndex.search({
				vector,
				scope: options.scope,
				since: options.since,
				until: options.until,
				role: options.role,
				topK,
				minSimilarity: options.minSimilarity,
			})
			const personHits = vecIndex.search({
				vector,
				scope: { kind: SCOPE_PERSON, key: PERSON_SCOPE_KEY },
				since: options.since,
				until: options.until,
				role: options.role,
				topK,
				minSimilarity: options.minSimilarity,
			})
			if (projHits !== null && personHits !== null) {
				const merged = new Map()
				for (const h of projHits) {
					merged.set(h.id, { ...h, _boosted: h.similarity * 1.08 })
				}
				for (const h of personHits) {
					const prev = merged.get(h.id)
					if (!prev || h.similarity > prev.similarity) {
						merged.set(h.id, { ...h, _boosted: h.similarity })
					}
				}
				ranked = [...merged.values()]
					.sort((a, b) => b._boosted - a._boosted || b.ts - a.ts || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
					.slice(0, topK)
			}
		} else {
			ranked = vecIndex.search({
				vector,
				scope: options.scope,
				since: options.since,
				until: options.until,
				role: options.role,
				topK,
				minSimilarity: options.minSimilarity,
			})
		}

		if (ranked !== null) {
			if (ranked.length === 0) return []
			const ids = ranked.map((hit) => hit.id)
			const cols = includeVector ? RAW_COLUMNS + ', embedding AS blob' : RAW_COLUMNS
			const fetched = prepare(
				'SELECT ' + cols + ' FROM raw WHERE id IN (SELECT value FROM json_each(?)) AND ' + LIVE_FILTER,
			).all(JSON.stringify(ids))
			const byId = new Map(fetched.map((row) => [row.id, row]))
			const out = []
			for (const hit of ranked) {
				const row = byId.get(hit.id)
				if (!row) continue
				if (includeVector) {
					const { blob, ...rest } = row
					out.push({ ...rest, vector: decodeVector(blob), similarity: hit.similarity })
				} else {
					out.push({ ...row, similarity: hit.similarity })
				}
			}
			return resolveRawExcerpts(out, { vector })
		}

		// Fallback for mixed-dimension edge cases.
		const scored = []
		const minSim = Number.isFinite(options.minSimilarity) ? options.minSimilarity : -Infinity
		for (const row of listEmbeddedRaw({ scope: options.scope, includePerson })) {
			if (Number.isFinite(options.since) && !(Number.isFinite(row.ts) && row.ts >= options.since)) continue
			if (Number.isFinite(options.until) && !(Number.isFinite(row.ts) && row.ts <= options.until)) continue
			if (typeof options.role === 'string' && options.role !== '' && row.role !== options.role) continue
			const similarity = cosineSimilarity(vector, row.vector)
			if (!Number.isFinite(similarity) || similarity < minSim) continue
			const _boosted = isProjectScoped && includePerson && row.scopeKind === SCOPE_PROJECT ? similarity * 1.08 : similarity
			scored.push({ ...row, similarity, _boosted })
		}
		scored.sort(
			(left, right) =>
				right._boosted - left._boosted ||
				(right.ts ?? 0) - (left.ts ?? 0) ||
				((options.stableTieBreak ?? true)
					? stableRowTie(left, right, options)
					: (left.id < right.id ? 1 : left.id > right.id ? -1 : 0)),
		)
		const trimmed = scored.slice(0, topK).map(({ _boosted: _b, ...row }) => row)
		return resolveRawExcerpts(trimmed, { vector })
	}

	/** Vector search with several query vectors in one call (shared one-pass). */
	function searchRawByVectorMulti(options = {}) {
		if (typeof options.sessionId === 'string' && options.sessionId !== '') return []
		const vectors = Array.isArray(options.vectors) ? options.vectors : []
		if (vectors.length === 0) return []
		const topK = options.topK ?? DEFAULT_RAW_LIST_LIMIT
		const includePerson = options.includePerson !== false
		const isProjectScoped = options.scope?.kind === SCOPE_PROJECT
		let ranked = null
		if (isProjectScoped && includePerson) {
			const projHits = vecIndex.searchMulti({ vectors, scope: options.scope, since: options.since, until: options.until, role: options.role, topK, minSimilarity: options.minSimilarity })
			const personHits = vecIndex.searchMulti({ vectors, scope: { kind: SCOPE_PERSON, key: PERSON_SCOPE_KEY }, since: options.since, until: options.until, role: options.role, topK, minSimilarity: options.minSimilarity })
			if (projHits !== null && personHits !== null) {
				const merged = new Map()
				for (const h of projHits) merged.set(h.id, { ...h, _boosted: h.similarity * 1.08 })
				for (const h of personHits) {
					const prev = merged.get(h.id)
					if (!prev || h.similarity > prev.similarity) merged.set(h.id, { ...h, _boosted: h.similarity })
				}
				ranked = [...merged.values()]
					.sort((a, b) => b._boosted - a._boosted || b.ts - a.ts || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
					.slice(0, topK)
			}
		} else {
			ranked = vecIndex.searchMulti({ vectors, scope: options.scope, since: options.since, until: options.until, role: options.role, topK, minSimilarity: options.minSimilarity })
		}
		if (ranked === null || ranked.length === 0) return []
		const ids = ranked.map((hit) => hit.id)
		const fetched = prepare(
			'SELECT ' + RAW_COLUMNS + ' FROM raw WHERE id IN (SELECT value FROM json_each(?)) AND ' + LIVE_FILTER,
		).all(JSON.stringify(ids))
		const byId = new Map(fetched.map((row) => [row.id, row]))
		const out = []
		for (const hit of ranked) {
			const row = byId.get(hit.id)
			if (row) out.push({ ...row, similarity: hit.similarity })
		}
		const vectorsById = new Map()
		for (const hit of ranked) {
			if (hit.queryVector) vectorsById.set(hit.id, hit.queryVector)
		}
		return resolveRawExcerpts(out, {
			query: typeof options.query === 'string' ? options.query : '',
			vector: vectors.length === 1 ? vectors[0] : null,
			vectorsById,
		})
	}

	function listRawWithoutEmbedding(options = {}) {
		const limit = Math.max(1, Number.isFinite(options.limit) ? Math.floor(options.limit) : DEFAULT_RAW_LIST_LIMIT)
		const coldDays = Number.isFinite(options.coldDays) ? options.coldDays : DEFAULT_COLD_VECTOR_DAYS
		const useWindow = Number.isFinite(coldDays) && coldDays > 0
		const nowMs = Number.isFinite(options.now) ? options.now : now()
		const cutoff = useWindow ? nowMs - Math.floor(coldDays) * DAY_MS : null
		const windowSql = useWindow ? ' AND (ts > ? OR (last_used_at IS NOT NULL AND last_used_at > ?))' : ''
		const windowArgs = useWindow ? [cutoff, cutoff] : []
		const pageSize = Math.max(limit * 2, 50)
		const out = []
		let cursorTs = null
		let cursorRowid = null
		let scanningNullTs = false
		for (;;) {
			let rows
			if (scanningNullTs) {
				if (useWindow) break
				rows = cursorRowid === null
					? prepare(
						'SELECT rowid AS _rowid, ' + RAW_COLUMNS + ' FROM raw' +
							' WHERE embedding IS NULL AND ' + LIVE_FILTER +
							' AND ts IS NULL' +
							' AND NOT EXISTS (SELECT 1 FROM raw_chunk rc WHERE rc.raw_id = raw.id)' +
							' ORDER BY rowid DESC LIMIT ?',
					).all(pageSize)
					: prepare(
						'SELECT rowid AS _rowid, ' + RAW_COLUMNS + ' FROM raw' +
							' WHERE embedding IS NULL AND ' + LIVE_FILTER +
							' AND ts IS NULL AND rowid < ?' +
							' AND NOT EXISTS (SELECT 1 FROM raw_chunk rc WHERE rc.raw_id = raw.id)' +
							' ORDER BY rowid DESC LIMIT ?',
					).all(cursorRowid, pageSize)
			} else if (cursorTs === null) {
				rows = prepare(
					'SELECT rowid AS _rowid, ' + RAW_COLUMNS + ' FROM raw' +
						' WHERE embedding IS NULL AND ' + LIVE_FILTER +
						' AND ts IS NOT NULL' + windowSql +
						' AND NOT EXISTS (SELECT 1 FROM raw_chunk rc WHERE rc.raw_id = raw.id)' +
						' ORDER BY ts DESC, rowid DESC LIMIT ?',
				).all(...windowArgs, pageSize)
			} else {
				rows = prepare(
					'SELECT rowid AS _rowid, ' + RAW_COLUMNS + ' FROM raw' +
						' WHERE embedding IS NULL AND ' + LIVE_FILTER +
						' AND ts IS NOT NULL' + windowSql +
						' AND (ts < ? OR (ts = ? AND rowid < ?))' +
						' AND NOT EXISTS (SELECT 1 FROM raw_chunk rc WHERE rc.raw_id = raw.id)' +
						' ORDER BY ts DESC, rowid DESC LIMIT ?',
				).all(...windowArgs, cursorTs, cursorTs, cursorRowid, pageSize)
			}
			for (const row of rows) {
				const { _rowid, ...clean } = row
				if (isEmbeddableRawText(clean.text)) {
					out.push(clean)
					if (out.length >= limit) return out
				}
			}
			if (rows.length < pageSize) {
				if (scanningNullTs || useWindow) break
				scanningNullTs = true
				cursorRowid = null
				continue
			}
			const last = rows[rows.length - 1]
			if (scanningNullTs) {
				cursorRowid = Number(last._rowid)
			} else {
				cursorTs = Number(last.ts)
				cursorRowid = Number(last._rowid)
			}
		}
		return out
	}

	function listRawChunksWithoutEmbedding(options = {}) {
		const limit = options.limit ?? DEFAULT_RAW_LIST_LIMIT
		const coldDays = Number.isFinite(options.coldDays) ? options.coldDays : DEFAULT_COLD_VECTOR_DAYS
		const useWindow = Number.isFinite(coldDays) && coldDays > 0
		const nowMs = Number.isFinite(options.now) ? options.now : now()
		const cutoff = useWindow ? nowMs - Math.floor(coldDays) * DAY_MS : null
		const windowSql = useWindow ? ' AND (r.ts > ? OR (r.last_used_at IS NOT NULL AND r.last_used_at > ?))' : ''
		const args = useWindow ? [cutoff, cutoff, limit] : [limit]
		return prepare(
				'SELECT rc.id AS id, rc.raw_id AS rawId, rc.chunk_index AS chunkIndex, ' + CHUNK_READ_TEXT_SQL + ' AS text' +
					' FROM raw_chunk rc JOIN raw r ON r.id = rc.raw_id' +
					' WHERE rc.embedding IS NULL AND rc.skip_embed = 0 AND r.' + LIVE_FILTER +
					windowSql +
					' ORDER BY r.ts DESC, rc.chunk_index ASC LIMIT ?',
			)
			.all(...args)
	}

	function setRawChunkEmbeddingsBatch(entries) {
		const list = Array.isArray(entries) ? entries : []
		if (list.length === 0) return 0
		const upd = prepare('UPDATE raw_chunk SET embedding = ? WHERE id = ? AND skip_embed = 0')
		const metaStmt = prepare(
			'SELECT rc.id AS chunkId, r.id AS id, r.ts AS ts, r.scope_kind AS scopeKind, r.scope_key AS scopeKey, r.role AS role' +
				' FROM raw_chunk rc JOIN raw r ON r.id = rc.raw_id WHERE rc.id = ? AND r.' + LIVE_FILTER,
		)
		const indexLoaded = vecIndex.stats().loaded
		let written = 0
		inTransaction(() => {
			for (const entry of list) {
				const bytes = encodeVectorCompact(entry?.vector)
				if (bytes === null) continue
				if (upd.run(bytes, entry.id).changes > 0) {
					written += 1
					if (indexLoaded) {
						const meta = metaStmt.get(entry.id)
						if (meta) vecIndex.upsert(meta, entry.vector, meta.chunkId)
					}
				}
			}
			if (written > 0) bumpVecEpoch()
		})
		return written
	}

	function listStagingRawTargets() {
		return prepare(
			'SELECT id, text, ts, scope_kind AS scopeKind, scope_key AS scopeKey FROM raw WHERE ' +
				LIVE_FILTER + ' AND text IS NOT NULL ORDER BY rowid ASC',
		).all()
	}

	function listStagingChunkTargets() {
		return prepare(
			'SELECT rc.id AS id, ' + CHUNK_READ_TEXT_SQL + ' AS text, r.ts AS ts, r.scope_kind AS scopeKind, r.scope_key AS scopeKey' +
				' FROM raw_chunk rc JOIN raw r ON r.id = rc.raw_id WHERE r.' + LIVE_FILTER +
				' AND rc.skip_embed = 0 ORDER BY rc.rowid ASC',
		).all()
	}

	function listFactAuxRows(options = {}) {
		const afterRowid = Number.isFinite(options.afterRowid) ? options.afterRowid : 0
		const sql =
			'SELECT rowid AS rowid, id, scope_kind AS scopeKind, scope_key AS scopeKey, summary, event_ts AS ts' +
			' FROM mem_fact WHERE rowid > ? ORDER BY rowid ASC'
		if (Number.isFinite(options.limit) && options.limit > 0) {
			return prepare(sql + ' LIMIT ?').all(afterRowid, Math.floor(options.limit))
		}
		return prepare(sql).all(afterRowid)
	}

	function listAuxDigestRows(options = {}) {
		const afterRowid = Number.isFinite(options.afterRowid) ? options.afterRowid : 0
		const sql =
			'SELECT rowid AS rowid, id, scope_kind AS scopeKind, scope_key AS scopeKey, summary, task_hint AS taskHint, ts' +
			' FROM tool_digest WHERE deleted_at IS NULL AND retired_at IS NULL AND rowid > ? ORDER BY rowid ASC'
		if (Number.isFinite(options.limit) && options.limit > 0) {
			return prepare(sql + ' LIMIT ?').all(afterRowid, Math.floor(options.limit))
		}
		return prepare(sql).all(afterRowid)
	}

	function listAuxTopicScopeKeys() {
		return prepare("SELECT DISTINCT scope_key AS scopeKey FROM aux_vec WHERE ref_type = 'topic' AND scope_kind = ?")
			.all(SCOPE_PROJECT)
			.map((row) => row.scopeKey)
	}

	function listRawChunks(rawId) {
		if (typeof rawId !== 'string' || rawId === '') return []
		return prepare(
			'SELECT rc.id AS id, rc.raw_id AS rawId, rc.chunk_index AS chunkIndex, ' + CHUNK_READ_TEXT_SQL + ' AS text, ' +
				'(rc.embedding IS NOT NULL) AS hasEmbedding' +
				' FROM raw_chunk rc LEFT JOIN raw r ON r.id = rc.raw_id WHERE rc.raw_id = ? ORDER BY rc.chunk_index ASC',
		).all(rawId)
	}

	/**
	 * Upsert one embedding into `aux_vec` (and update the in-memory index if loaded).
	 */
	function upsertAuxEmbedding(input = {}) {
		const refType = typeof input.refType === 'string' ? input.refType.trim() : ''
		const refId = typeof input.refId === 'string' ? input.refId.trim() : ''
		if (!refType || !refId) throw new TypeError('upsertAuxEmbedding requires refType and refId')
		if ((!ArrayBuffer.isView(input.embedding) && !Array.isArray(input.embedding)) || input.embedding.length === 0) {
			throw new TypeError('upsertAuxEmbedding requires a non-empty embedding')
		}
		const unit = normalizeVector(input.embedding)
		if (unit === null) throw new TypeError('upsertAuxEmbedding requires a non-zero finite embedding')
		const bytes = encodeVectorCompact(unit)
		if (bytes === null) throw new TypeError('upsertAuxEmbedding requires a non-zero finite embedding')
		const scopeKind = input.scopeKind === SCOPE_PROJECT ? SCOPE_PROJECT : SCOPE_PERSON
		const scopeKey = scopeKind === SCOPE_PROJECT ? String(input.scopeKey ?? '') : PERSON_SCOPE_KEY
		const textHash = typeof input.textHash === 'string' ? input.textHash : null
		const ts = Number.isFinite(input.ts) ? input.ts : now()

		prepare(
			`INSERT INTO aux_vec (ref_type, ref_id, scope_kind, scope_key, text_hash, embedding, ts)
			VALUES (?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(ref_type, ref_id) DO UPDATE SET
				scope_kind = excluded.scope_kind,
				scope_key = excluded.scope_key,
				text_hash = excluded.text_hash,
				embedding = excluded.embedding,
				ts = excluded.ts`,
		).run(refType, refId, scopeKind, scopeKey, textHash, bytes, ts)

		if (auxLoaded) {
			auxMap.set(auxKey(refType, refId), {
				refType,
				refId,
				scopeKind,
				scopeKey,
				textHash,
				unitVec: unit,
				ts,
			})
		}
		return true
	}

	function deleteAuxEmbedding(refType, refId) {
		if (typeof refType !== 'string' || refType === '' || typeof refId !== 'string' || refId === '') return false
		let changes = prepare('DELETE FROM aux_vec WHERE ref_type = ? AND ref_id = ?').run(refType, refId).changes
		if (auxLoaded) auxMap.delete(auxKey(refType, refId))
		if (refType === 'topic' && !refId.includes('#')) {
			const prefix = refId + '#'
			const childChanges = prepare('DELETE FROM aux_vec WHERE ref_type = ? AND substr(ref_id, 1, length(?)) = ?').run(
				refType,
				prefix,
				prefix,
			).changes
			changes += childChanges
			if (auxLoaded && childChanges > 0) {
				const mapPrefix = auxKey(refType, prefix)
				for (const key of [...auxMap.keys()]) {
					if (key.startsWith(mapPrefix)) auxMap.delete(key)
				}
			}
		}
		return changes > 0
	}

	/**
	 * Remove orphan `topic` rows from `aux_vec` whose `ref_id` is no longer in `validRefIds`.
	 * When `options.scopes` is provided (array of `{ scopeKind, scopeKey }`), only rows
	 * belonging to those scanned scopes are eligible for pruning so unreadable/unscanned
	 * workspaces are never wiped.
	 */
	function pruneTopicAuxEmbeddings(validRefIds, options = {}) {
		if (!(validRefIds instanceof Set)) return 0
		let allowedScopeKeys = null
		if (Array.isArray(options?.scopes)) {
			allowedScopeKeys = new Set()
			for (const s of options.scopes) {
				if (!s || typeof s.scopeKind !== 'string' || typeof s.scopeKey !== 'string') continue
				allowedScopeKeys.add(s.scopeKind + '\0' + s.scopeKey)
			}
			if (allowedScopeKeys.size === 0) return 0
		}
		const existing = prepare("SELECT ref_id AS refId, scope_kind AS scopeKind, scope_key AS scopeKey FROM aux_vec WHERE ref_type = 'topic'").all()
		const toDelete = []
		for (const row of existing) {
			if (typeof row?.refId !== 'string') continue
			if (allowedScopeKeys !== null && !allowedScopeKeys.has((row.scopeKind ?? '') + '\0' + (row.scopeKey ?? ''))) {
				continue
			}
			if (!validRefIds.has(row.refId)) {
				toDelete.push(row.refId)
			}
		}
		if (toDelete.length === 0) return 0
		const del = prepare("DELETE FROM aux_vec WHERE ref_type = 'topic' AND ref_id = ?")
		let removed = 0
		inTransaction(() => {
			for (const refId of toDelete) {
				removed += Number(del.run(refId).changes ?? 0)
				if (auxLoaded) auxMap.delete(auxKey('topic', refId))
			}
		})
		return removed
	}

	function getAuxEmbeddingMeta(refType, refId) {
		if (!refType || !refId) return null
		loadAuxIfNeeded()
		const entry = auxMap.get(auxKey(refType, refId))
		if (!entry) return null
		return {
			refType: entry.refType,
			refId: entry.refId,
			scopeKind: entry.scopeKind,
			scopeKey: entry.scopeKey,
			textHash: entry.textHash,
			ts: entry.ts,
		}
	}

	/** Drop orphan derived vectors whose source row was physically removed (or digest deleted/retired). */
	function pruneStaleAuxEmbeddings() {
		const changes = prepare(
			`DELETE FROM aux_vec
			WHERE (ref_type = 'fact' AND NOT EXISTS (
					SELECT 1 FROM mem_fact f WHERE f.id = aux_vec.ref_id
				))
				OR (ref_type = 'digest' AND EXISTS (
					SELECT 1 FROM tool_digest d
					WHERE d.id = aux_vec.ref_id AND (d.deleted_at IS NOT NULL OR d.retired_at IS NOT NULL)
				))`,
		).run().changes
		if (changes > 0) {
			auxLoaded = false
			auxMap.clear()
		}
		return Number(changes ?? 0)
	}

	/**
	 * Sub-millisecond cosine search over `aux_vec` (facts, digests, topics).
	 */
	function searchAuxByVector(options = {}) {
		const qUnit = normalizeVector(options.vector)
		if (qUnit === null) return []
		loadAuxIfNeeded()
		if (auxMap.size === 0) return []

		const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : 8
		const minScore = Number.isFinite(options.minScore) ? options.minScore : -Infinity
		const includePerson = options.includePerson !== false
		const scope =
			options.scope?.kind === SCOPE_PROJECT ||
			options.scope?.kind === SCOPE_PERSON ||
			options.scope?.kind === SCOPE_ALL
				? options.scope
				: { kind: SCOPE_PERSON, key: PERSON_SCOPE_KEY }
		const refTypeSet = Array.isArray(options.refTypes) && options.refTypes.length > 0
			? new Set(options.refTypes)
			: options.refTypes instanceof Set && options.refTypes.size > 0
				? options.refTypes
				: null

		const hits = []
		const dim = qUnit.length
		const hasAtTs = Number.isFinite(options.atTs)
		const includeHistory = options.includeHistory === true
		let inactiveFacts = null
		if (refTypeSet === null || refTypeSet.has('fact')) {
			if (hasAtTs) {
				inactiveFacts = new Set(
					prepare('SELECT id FROM mem_fact WHERE valid_from > ? OR (valid_to IS NOT NULL AND valid_to <= ?)')
						.all(options.atTs, options.atTs)
						.map((row) => row.id),
				)
			} else if (!includeHistory) {
				const rev = graphMethods.getFactRevision()
				if (cachedInactiveFactsRev !== rev || cachedInactiveFactsSet === null) {
					cachedInactiveFactsSet = new Set(prepare('SELECT id FROM mem_fact WHERE valid_to IS NOT NULL').all().map((row) => row.id))
					cachedInactiveFactsRev = rev
				}
				inactiveFacts = cachedInactiveFactsSet
			}
		}
		let inactiveDigests = null
		if (refTypeSet === null || refTypeSet.has('digest')) {
			const rev = getDigestRevision()
			if (cachedInactiveDigestsRev !== rev || cachedInactiveDigestsSet === null) {
				cachedInactiveDigestsSet = new Set(
					prepare('SELECT id FROM tool_digest WHERE deleted_at IS NOT NULL OR retired_at IS NOT NULL')
						.all()
						.map((row) => row.id),
				)
				cachedInactiveDigestsRev = rev
			}
			inactiveDigests = cachedInactiveDigestsSet
		}
		let count = 0
		let sum = 0
		let sumSq = 0
		for (const entry of auxMap.values()) {
			if (refTypeSet !== null && !refTypeSet.has(entry.refType)) continue
			if (entry.refType === 'fact' && inactiveFacts !== null && inactiveFacts.has(entry.refId)) continue
			if (entry.refType === 'digest' && inactiveDigests !== null && inactiveDigests.has(entry.refId)) continue
			if (entry.unitVec.length !== dim) continue
			if (scope.kind === SCOPE_ALL) {
				// Explicit all-scope search: no project filter.
			} else if (scope.kind === SCOPE_PROJECT) {
				const matchProj = entry.scopeKind === SCOPE_PROJECT && entry.scopeKey === scope.key
				const matchPerson = includePerson && entry.scopeKind === SCOPE_PERSON
				if (!matchProj && !matchPerson) continue
			} else if (scope.kind === SCOPE_PERSON) {
				if (entry.scopeKind !== SCOPE_PERSON) continue
			}

			let dot = 0
			const v = entry.unitVec
			for (let d = 0; d < dim; d += 1) dot += qUnit[d] * v[d]
			if (!Number.isFinite(dot)) continue
			count += 1
			sum += dot
			sumSq += dot * dot
			if (dot < minScore) continue
			const sortScore = scope?.kind === SCOPE_PROJECT && entry.scopeKind === SCOPE_PROJECT ? dot * 1.06 : dot
			hits.push({
				refType: entry.refType,
				refId: entry.refId,
				scopeKind: entry.scopeKind,
				scopeKey: entry.scopeKey,
				textHash: entry.textHash,
				similarity: dot,
				ts: entry.ts,
				_sort: sortScore,
			})
		}

		const bgMean = count > 0 ? sum / count : 0
		const bgStd = count > 1 ? Math.sqrt(Math.max(0, sumSq / count - bgMean * bgMean)) : 0
		const denom = Math.max(bgStd, 0.03)
		hits.sort((a, b) => b._sort - a._sort || b.ts - a.ts)
		return hits.slice(0, limit).map(({ _sort: _s, ...item }) => ({
			...item,
			corpusSize: count,
			bgMean,
			bgStd,
			zScore: (item.similarity - bgMean) / denom,
		}))
	}

	const DIGEST_REVISION_KEY = 'tool_digest_revision'
	const DIGEST_FTS_SCHEMA_KEY = 'tool_digest_fts_schema'
	const DIGEST_FTS_SCHEMA_VERSION = 4
	function bumpDigestRevision() {
		const prev = getMetaValue(DIGEST_REVISION_KEY)
		let next = 1n
		try {
			next = BigInt(String(prev ?? '0')) + 1n
		} catch {
			next = 1n
		}
		setMetaValue(DIGEST_REVISION_KEY, String(next))
	}

	function getDigestRevision() {
		prepare('SELECT 1 FROM tool_digest LIMIT 1').get()
		return String(getMetaValue(DIGEST_REVISION_KEY) ?? '0')
	}

	function ensureDigestSearchIndex() {
		if (getMetaInt(DIGEST_FTS_SCHEMA_KEY) >= DIGEST_FTS_SCHEMA_VERSION) return 0
		if (typeof db.isTransaction === 'boolean' && db.isTransaction) return 0
		const rows = prepare(
			'SELECT rowid, id, summary, entities, task_hint AS taskHint, meta_json AS metaJson, git_branch AS gitBranch FROM tool_digest WHERE deleted_at IS NULL AND retired_at IS NULL',
		).all()
		inTransaction(() => {
			prepare('DELETE FROM tool_digest_fts').run()
			const insert = prepare('INSERT INTO tool_digest_fts (rowid, tokens) VALUES (?, ?)')
			for (const row of rows) {
				const tokens = tokenizeForIndex(digestTokenInput(row))
				if (tokens !== '') insert.run(row.rowid, tokens)
			}
			setMetaInt(DIGEST_FTS_SCHEMA_KEY, DIGEST_FTS_SCHEMA_VERSION)
			bumpDigestRevision()
		})
		return rows.length
	}

	function insertToolDigest(input) {
		const summary = typeof input?.summary === 'string' ? input.summary.trim() : ''
		if (summary === '') return null
		assertNoSecret(summary)
		const taskHint = typeof input?.taskHint === 'string' && input.taskHint.trim() !== '' ? input.taskHint.trim() : null
		if (taskHint !== null) assertNoSecret(taskHint)
		const id = input.id ?? 'd_' + mintRawId().slice(2)
		const entities = Array.isArray(input.entities) ? input.entities.filter((e) => typeof e === 'string' && e !== '') : []
		const sourceRawIds = Array.isArray(input.sourceRawIds)
			? input.sourceRawIds.filter((s) => typeof s === 'string' && s !== '')
			: null
		const status = typeof input.status === 'string' && input.status.trim() !== '' ? input.status.trim() : null
		const metaJson = input.meta !== undefined && input.meta !== null && typeof input.meta === 'object'
			? JSON.stringify(input.meta)
			: typeof input.metaJson === 'string' && input.metaJson !== ''
				? input.metaJson
				: null
		const ts = Number.isFinite(input.ts) ? input.ts : now()
		const episodeId = typeof input.episodeId === 'string' && input.episodeId.trim() !== '' ? input.episodeId.trim() : null
		const supersededBy = typeof input.supersededBy === 'string' && input.supersededBy.trim() !== '' ? input.supersededBy.trim() : null
		const supersessionReason = typeof input.supersessionReason === 'string' && input.supersessionReason.trim() !== '' ? input.supersessionReason.trim() : null
		const gitBranch = typeof input.gitBranch === 'string' && input.gitBranch.trim() !== '' ? input.gitBranch.trim() : null
		const gitHead = typeof input.gitHead === 'string' && input.gitHead.trim() !== '' ? input.gitHead.trim() : null

		const info = prepare(
			`INSERT INTO tool_digest (id, session_id, seq, ts, scope_kind, scope_key, summary, entities, deleted_at, retired_at, task_hint, source_raw_ids, status, meta_json, episode_id, superseded_by, supersession_reason, git_branch, git_head)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		).run(
			id,
			input.sessionId ?? null,
			Number.isFinite(input.seq) ? input.seq : null,
			ts,
			input.scopeKind ?? SCOPE_PERSON,
			input.scopeKey ?? PERSON_SCOPE_KEY,
			summary,
			JSON.stringify(entities),
			taskHint,
			sourceRawIds !== null ? JSON.stringify(sourceRawIds) : null,
			status,
			metaJson,
			episodeId,
			supersededBy,
			supersessionReason,
			gitBranch,
			gitHead,
		)
		const tokenInput = digestTokenInput({ summary, entities, taskHint, metaJson, gitBranch })
		const tokens = tokenizeForIndex(tokenInput)
		if (tokens !== '') {
			prepare('INSERT INTO tool_digest_fts (rowid, tokens) VALUES (?, ?)').run(Number(info.lastInsertRowid), tokens)
		}
		bumpDigestRevision()
		return id
	}

	function retireToolDigest(id, at = now()) {
		if (typeof id !== 'string' || id === '') return false
		const row = prepare('SELECT rowid FROM tool_digest WHERE id = ? AND deleted_at IS NULL AND retired_at IS NULL').get(id)
		if (!row) return false
		const changed = inTransaction(() => {
			const res = prepare('UPDATE tool_digest SET retired_at = ? WHERE id = ? AND deleted_at IS NULL AND retired_at IS NULL').run(at, id)
			if (res.changes <= 0) return false
			prepare('DELETE FROM tool_digest_fts WHERE rowid = ?').run(row.rowid)
			return true
		})
		if (changed) {
			deleteAuxEmbedding('digest', id)
			bumpDigestRevision()
			return true
		}
		return false
	}

	function unretireToolDigest(id) {
		if (typeof id !== 'string' || id === '') return false
		const row = prepare(
			'SELECT rowid, summary, entities, task_hint AS taskHint, meta_json AS metaJson, git_branch AS gitBranch FROM tool_digest WHERE id = ? AND deleted_at IS NULL AND retired_at IS NOT NULL',
		).get(id)
		if (!row) return false
		return inTransaction(() => {
			const res = prepare('UPDATE tool_digest SET retired_at = NULL WHERE id = ? AND deleted_at IS NULL AND retired_at IS NOT NULL').run(id)
			if (res.changes <= 0) return false
			const tokens = tokenizeForIndex(digestTokenInput(row))
			prepare('DELETE FROM tool_digest_fts WHERE rowid = ?').run(row.rowid)
			if (tokens !== '') {
				prepare('INSERT INTO tool_digest_fts (rowid, tokens) VALUES (?, ?)').run(row.rowid, tokens)
			}
			bumpDigestRevision()
			return true
		})
	}

	function deleteToolDigest(id, at = now()) {
		if (typeof id !== 'string' || id === '') return false
		const row = prepare('SELECT rowid FROM tool_digest WHERE id = ? AND deleted_at IS NULL').get(id)
		if (!row) return false
		const changed = inTransaction(() => {
			const res = prepare('UPDATE tool_digest SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL').run(at, id)
			if (res.changes <= 0) return false
			prepare('DELETE FROM tool_digest_fts WHERE rowid = ?').run(row.rowid)
			return true
		})
		if (changed) {
			deleteAuxEmbedding('digest', id)
			bumpDigestRevision()
			return true
		}
		return false
	}

	function getRawsByIds(ids, options = {}) {
		const clean = Array.isArray(ids) ? [...new Set(ids.filter((id) => typeof id === 'string' && id !== ''))] : []
		if (clean.length === 0) return []
		const tier = selectScopeFilter(options.scope, options.includePerson === true)
		const extra = extraRawFilters(options, false)
		const filter = options.includeDeleted === true ? '1=1' : options.includeRetired === true ? NOT_DELETED : LIVE_FILTER
		return prepare(
			'SELECT ' + RAW_COLUMNS + ' FROM raw WHERE id IN (SELECT value FROM json_each(?)) AND ' + filter + tier.sql + extra.sql,
		).all(JSON.stringify(clean), ...tier.args, ...extra.args)
	}

	/** Resolve linked user+assistant raw rows for a `tool_digest` (either via `sourceRawIds` or nearest `(session_id, seq)` turn pair). */
	function getDigestTurnRaws(digestOrId) {
		let digest = digestOrId
		if (typeof digestOrId === 'string') {
			if (digestOrId === '') return []
			const row = prepare('SELECT ' + DIGEST_COLS + ' FROM tool_digest WHERE id = ?').get(digestOrId)
			if (!row) return []
			digest = decodeDigestRow(row)
		}
		if (!digest || typeof digest !== 'object') return []

		const sourceIds = Array.isArray(digest.sourceRawIds)
			? digest.sourceRawIds.filter((id) => typeof id === 'string' && id !== '')
			: []
		let raws = []
		if (sourceIds.length > 0) {
			raws = getRawsByIds(sourceIds, { includeRetired: true }).sort(
				(a, b) => (a.seq ?? 0) - (b.seq ?? 0) || (a.ts ?? 0) - (b.ts ?? 0),
			)
		} else if (typeof digest.sessionId === 'string' && digest.sessionId !== '' && Number.isFinite(digest.seq)) {
			const userRow = prepare(
				"SELECT " + RAW_COLUMNS + " FROM raw WHERE session_id = ? AND deleted_at IS NULL AND role = 'user' AND seq <= ? ORDER BY seq DESC LIMIT 1",
			).get(digest.sessionId, digest.seq) ?? null
			let assistantRow = prepare(
				"SELECT " + RAW_COLUMNS + " FROM raw WHERE session_id = ? AND deleted_at IS NULL AND role = 'assistant' AND seq <= ? ORDER BY seq DESC LIMIT 1",
			).get(digest.sessionId, digest.seq) ?? null
			if (userRow !== null && (assistantRow === null || (assistantRow.seq ?? -1) < (userRow.seq ?? 0))) {
				const nextAssistant = prepare(
					"SELECT " + RAW_COLUMNS + " FROM raw WHERE session_id = ? AND deleted_at IS NULL AND role = 'assistant' AND seq > ? ORDER BY seq ASC LIMIT 1",
				).get(digest.sessionId, userRow.seq) ?? null
				if (nextAssistant !== null) assistantRow = nextAssistant
			}
			const seen = new Set()
			for (const candidate of [userRow, assistantRow]) {
				if (candidate && !seen.has(candidate.id)) {
					seen.add(candidate.id)
					raws.push(candidate)
				}
			}
			raws.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0) || (a.ts ?? 0) - (b.ts ?? 0))
		}

		const user = raws.find((r) => r.role === 'user') ?? null
		const assistant = raws.find((r) => r.role === 'assistant') ?? null
		const result = [...raws]
		Object.defineProperties(result, {
			user: { value: user, enumerable: false },
			assistant: { value: assistant, enumerable: false },
		})
		return result
	}

	function digestStatusClause(options = {}, prefix = '') {
		const p = prefix
		if (options.includeDeleted === true || options.status === 'deleted') return p + 'deleted_at IS NOT NULL'
		if (options.status === 'retired') return p + 'deleted_at IS NULL AND ' + p + 'retired_at IS NOT NULL'
		if (options.includeRetired === true || options.status === 'all') return p + 'deleted_at IS NULL'
		return p + 'deleted_at IS NULL AND ' + p + 'retired_at IS NULL'
	}

	function searchToolDigests(options = {}) {
		ensureDigestSearchIndex()
		const parsed = buildSegmentedQuery(options.query)
		if (parsed === null) return []
		const includePerson = options.includePerson !== false
		const tier = selectScopeFilter(options.scope, includePerson)
		const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : 4
		let extraSql = ''
		const extraArgs = []
		if (Number.isFinite(options.since)) {
			extraSql += ' AND td.ts >= ?'
			extraArgs.push(options.since)
		}
		if (Number.isFinite(options.until)) {
			extraSql += ' AND td.ts <= ?'
			extraArgs.push(options.until)
		}
		if (typeof options.sessionId === 'string' && options.sessionId !== '') {
			extraSql += ' AND td.session_id = ?'
			extraArgs.push(options.sessionId)
		}
		const liveSql = ' AND ' + digestStatusClause(options, 'td.')
		const excludeSuperseded = options.excludeSuperseded === true
		if (excludeSuperseded) {
			extraSql += ' AND td.superseded_by IS NULL'
		}
		const rankMode = options.rankMode === 'rrf' ? 'rrf' : 'bm25_grouped'
		const isProjectScoped = options.scope?.kind === SCOPE_PROJECT && includePerson
		const baseOrderExpr = isProjectScoped
			? " (CASE WHEN td.scope_kind = 'project' THEN 1.15 ELSE 1.0 END) * (-bm25(tool_digest_fts)) DESC, td.ts DESC"
			: ' score DESC, td.ts DESC'
		const orderExpr = ' (td.superseded_by IS NOT NULL) ASC,' + baseOrderExpr
		const sql =
			'SELECT ' + DIGEST_COLS_TD + ', -bm25(tool_digest_fts) AS score' +
			' FROM tool_digest_fts JOIN tool_digest td ON td.rowid = tool_digest_fts.rowid' +
			' WHERE tool_digest_fts MATCH ?' + liveSql + tier.sql.replaceAll('scope_', 'td.scope_') + extraSql +
			' ORDER BY' + orderExpr + ' LIMIT ?'

		const andHits = prepare(sql).all(parsed.andMatch, ...tier.args, ...extraArgs, limit).map(decodeDigestRow)
		const seen = new Set(andHits.map((r) => r.id))
		if (parsed.quorumMatch !== null && andHits.length < limit) {
			const qHits = prepare(sql).all(parsed.quorumMatch, ...tier.args, ...extraArgs, limit).map(decodeDigestRow)
			for (const row of qHits) {
				if (seen.has(row.id)) continue
				seen.add(row.id)
				andHits.push(row)
				if (andHits.length >= limit) break
			}
		}
		if (parsed.orMatch !== null && andHits.length < limit) {
			const orHits = prepare(sql).all(parsed.orMatch, ...tier.args, ...extraArgs, limit).map(decodeDigestRow)
			for (const row of orHits) {
				if (seen.has(row.id)) continue
				seen.add(row.id)
				andHits.push(row)
				if (andHits.length >= limit) break
			}
		}
		const hasActive = andHits.some((r) => r.supersededBy == null)
		const hasSuperseded = andHits.some((r) => r.supersededBy != null)
		if (hasActive && hasSuperseded) {
			if (rankMode === 'rrf') {
				const k = 60
				const recencyOrder = [...andHits].sort((a, b) => (b.ts ?? 0) - (a.ts ?? 0))
				const recencyRank = new Map(recencyOrder.map((r, i) => [r.id, i]))
				const scored = andHits.map((r, i) => ({
					row: r,
					active: r.supersededBy == null ? 0 : 1,
					score: 1 / (k + i + 1) + 1 / (k + (recencyRank.get(r.id) ?? i) + 1),
				}))
				scored.sort((a, b) => a.active - b.active || b.score - a.score || (b.row.ts ?? 0) - (a.row.ts ?? 0))
				return scored.map((s) => s.row)
			}
			const activeRows = []
			const supRows = []
			for (const r of andHits) {
				if (r.supersededBy == null) activeRows.push(r)
				else supRows.push(r)
			}
			return [...activeRows, ...supRows]
		}
		return andHits
	}

	function listSessionToolDigests(sessionId, options = {}) {
		if (typeof sessionId !== 'string' || sessionId === '') return []
		const limit = Number.isInteger(options.limit) && options.limit > 0 ? Math.min(options.limit, 50) : 12
		return prepare(
			'SELECT ' +
				DIGEST_COLS +
				' FROM tool_digest WHERE session_id = ? AND deleted_at IS NULL AND retired_at IS NULL ORDER BY ts DESC, seq DESC, rowid DESC LIMIT ?',
		)
			.all(sessionId, limit)
			.map(decodeDigestRow)
	}

	function listToolDigests(options = {}) {
		const query = typeof options.query === 'string' ? options.query.trim() : ''
		const limit = Number.isInteger(options.limit) && options.limit > 0 ? Math.min(options.limit, 200) : 50
		const offset = Number.isInteger(options.offset) && options.offset >= 0 ? options.offset : 0
		if (query !== '') {
			const pool = Math.min(Math.max(offset + limit, 80), 400)
			const hits = searchToolDigests({
				query,
				scope: options.scope,
				includePerson: options.includePerson,
				includeRetired: options.includeRetired,
				includeDeleted: options.includeDeleted,
				status: options.status,
				since: options.since,
				until: options.until,
				limit: pool,
			})
			return {
				rows: hits.slice(offset, offset + limit),
				total: hits.length,
			}
		}
		const includePerson = options.includePerson === true
		const tier = selectScopeFilter(options.scope, includePerson)
		const where = [digestStatusClause(options, '')]
		const args = []
		if (tier.sql !== '') {
			where.push(tier.sql.replace(/^\s*AND\s+/i, ''))
			args.push(...tier.args)
		}
		if (Number.isFinite(options.since)) {
			where.push('ts >= ?')
			args.push(options.since)
		}
		if (Number.isFinite(options.until)) {
			where.push('ts <= ?')
			args.push(options.until)
		}
		const clause = ' WHERE ' + where.join(' AND ')
		const rows = prepare(
			'SELECT ' + DIGEST_COLS + ' FROM tool_digest' +
				clause +
				' ORDER BY ts DESC, rowid DESC LIMIT ? OFFSET ?',
		)
			.all(...args, limit, offset)
			.map(decodeDigestRow)
		const counted = prepare('SELECT COUNT(*) AS total FROM tool_digest' + clause).get(...args)
		return { rows, total: Number(counted?.total ?? 0) }
	}

	function listToolDigestPage(options = {}) {
		ensureDigestSearchIndex()
		const query = typeof options.query === 'string' ? options.query.trim() : ''
		const limit = Number.isInteger(options.limit) && options.limit > 0 ? Math.min(options.limit, 200) : 50
		const offset = Number.isInteger(options.offset) && options.offset >= 0 ? options.offset : 0
		const cursor = options.cursor && typeof options.cursor === 'object' ? options.cursor : null
		const tier = selectScopeFilter(options.scope, options.includePerson === true)
		const tierSql = tier.sql.replaceAll('scope_', 'td.scope_')
		const liveSql = ' AND ' + digestStatusClause(options, 'td.')
		const sinceSql = Number.isFinite(options.since) ? ' AND td.ts >= ?' : ''
		const sinceArgs = Number.isFinite(options.since) ? [options.since] : []
		const untilSql = Number.isFinite(options.until) ? ' AND td.ts <= ?' : ''
		const untilArgs = Number.isFinite(options.until) ? [options.until] : []
		const timeSql = sinceSql + untilSql
		const timeArgs = [...sinceArgs, ...untilArgs]
		const parsed = query === '' ? null : buildSegmentedQuery(query)
		const ctes = []
		const queryArgs = []
		let cursorMode = 'time'
		if (query === '' || parsed === null) {
			let extraSql = ''
			if (query !== '') {
				const pattern = likePattern(query)
				extraSql = ' AND (td.summary LIKE ? ESCAPE \'\\\' OR COALESCE(td.task_hint, \'\') LIKE ? ESCAPE \'\\\' OR COALESCE(td.entities, \'\') LIKE ? ESCAPE \'\\\')'
				queryArgs.push(pattern, pattern, pattern)
			}
			ctes.push(
				`candidates AS (
					SELECT td.rowid AS _rowid, ${DIGEST_COLS_TD},
						0.0 AS _score, 0 AS _tier
					FROM tool_digest td
					WHERE 1 = 1${liveSql}${tierSql}${timeSql}${extraSql}
				)`,
			)
		} else {
			ctes.push(
				`and_hits AS (
					SELECT rowid AS digest_rowid, -bm25(tool_digest_fts) AS score
					FROM tool_digest_fts WHERE tool_digest_fts MATCH ?
				)`,
			)
			queryArgs.push(parsed.andMatch)
			if (parsed.quorumMatch !== null) {
				ctes.push(
					`quorum_hits AS (
						SELECT rowid AS digest_rowid, -bm25(tool_digest_fts) AS score
						FROM tool_digest_fts WHERE tool_digest_fts MATCH ?
							AND rowid NOT IN (SELECT digest_rowid FROM and_hits)
					)`,
				)
				queryArgs.push(parsed.quorumMatch)
			}
			if (parsed.orMatch !== null) {
				const noQuorum = parsed.quorumMatch !== null
					? ' AND rowid NOT IN (SELECT digest_rowid FROM quorum_hits)'
					: ''
				ctes.push(
					`or_hits AS (
						SELECT rowid AS digest_rowid, -bm25(tool_digest_fts) AS score
						FROM tool_digest_fts WHERE tool_digest_fts MATCH ?
							AND rowid NOT IN (SELECT digest_rowid FROM and_hits)${noQuorum}
					)`,
				)
				queryArgs.push(parsed.orMatch)
			}
			const branches = ['SELECT digest_rowid, score, 0 AS tier FROM and_hits']
			if (parsed.quorumMatch !== null) branches.push('SELECT digest_rowid, score, 1 AS tier FROM quorum_hits')
			if (parsed.orMatch !== null) branches.push('SELECT digest_rowid, score, 2 AS tier FROM or_hits')
			ctes.push(
				`matched AS (${branches.join(' UNION ALL ')})`,
				`candidates AS (
					SELECT td.rowid AS _rowid, ${DIGEST_COLS_TD},
						matched.score AS _score, matched.tier AS _tier
					FROM matched JOIN tool_digest td ON td.rowid = matched.digest_rowid
					WHERE 1 = 1${liveSql}${tierSql}${timeSql}
				)`,
			)
			cursorMode = 'rank'
		}
		const baseSql = 'WITH ' + ctes.join(',\n')
		const baseArgs =
			cursorMode === 'rank'
				? [...queryArgs, ...tier.args, ...timeArgs]
				: [...tier.args, ...timeArgs, ...queryArgs]
		const total = Number(prepare(baseSql + ' SELECT COUNT(*) AS n FROM candidates').get(...baseArgs)?.n ?? 0)
		let cursorSql = ''
		const cursorArgs = []
		if (cursor !== null && Number.isFinite(Number(cursor.ts)) && Number.isFinite(Number(cursor.rowid))) {
			const ts = Number(cursor.ts)
			const rowid = Number(cursor.rowid)
			if (cursorMode === 'rank' && Number.isFinite(Number(cursor.score)) && Number.isInteger(Number(cursor.tier))) {
				const tierValue = Number(cursor.tier)
				const score = Number(cursor.score)
				cursorSql =
					' AND (_tier > ? OR (_tier = ? AND (_score < ? OR (_score = ? AND (ts < ? OR (ts = ? AND _rowid < ?))))))'
				cursorArgs.push(tierValue, tierValue, score, score, ts, ts, rowid)
			} else {
				cursorSql = ' AND (ts < ? OR (ts = ? AND _rowid < ?))'
				cursorArgs.push(ts, ts, rowid)
			}
		}
		const orderSql =
			cursorMode === 'rank'
				? '_tier ASC, _score DESC, ts DESC, _rowid DESC'
				: 'ts DESC, _rowid DESC'
		const pageArgs = [...baseArgs, ...cursorArgs, limit + 1]
		const offsetSql = cursor === null && offset > 0 ? ' OFFSET ?' : ''
		if (offsetSql !== '') pageArgs.push(offset)
		const raw = prepare(
			baseSql + ' SELECT * FROM candidates WHERE 1 = 1' + cursorSql + ' ORDER BY ' + orderSql + ' LIMIT ?' + offsetSql,
		).all(...pageArgs)
		const hasMore = raw.length > limit
		const pageRaw = raw.slice(0, limit)
		const rows = pageRaw.map(({ _rowid: _r, _score: _s, _tier: _t, ...row }) => decodeDigestRow(row))
		const last = pageRaw[pageRaw.length - 1]
		return {
			rows,
			total,
			hasMore,
			nextCursor: hasMore && last
				? {
						tier: cursorMode === 'rank' ? Number(last._tier) || 0 : 0,
						score: cursorMode === 'rank' ? Number(last._score) || 0 : 0,
						ts: Number(last.ts),
						rowid: Number(last._rowid),
					}
				: null,
		}
	}

	function getToolDigest(id) {
		if (typeof id !== 'string' || id === '') return null
		const row = prepare(
			'SELECT ' + DIGEST_COLS + ' FROM tool_digest WHERE id = ? AND deleted_at IS NULL',
		).get(id)
		return row ? decodeDigestRow(row) : null
	}

	function cmdVerifyKind(category) {
		if (category === '测试') return 'test'
		if (category === '构建') return 'build'
		if (category === '代码检查') return 'lint'
		if (category === '脚本运行') return 'script'
		return 'other'
	}

	function isFullSuiteCmdNorm(cmdNorm, verifyKind) {
		if (verifyKind !== 'test' || !cmdNorm) return false
		return !/(?:\.test\.[cm]?[jt]sx?|\.spec\.[cm]?[jt]sx?|_test\.(?:py|go)|test_[^\s]+\.py|\s--(?:grep|testNamePattern|filter|-test)\b|-k\s+|-run\s+)/i.test(cmdNorm)
	}

	function sigsMatch(oldSig, newSig) {
		if (!oldSig || !newSig) return false
		if (oldSig.verifyKind !== newSig.verifyKind) return false
		if (oldSig.cmdNorm && newSig.cmdNorm && oldSig.cmdNorm === newSig.cmdNorm) return true
		const oldFails = Array.isArray(oldSig.failingTests) ? oldSig.failingTests : []
		const newFails = Array.isArray(newSig.failingTests) ? newSig.failingTests : []
		if (oldFails.length > 0 && newFails.some((t) => oldFails.includes(t))) return true
		const oldCodes = Array.isArray(oldSig.codes) ? oldSig.codes : []
		const newCodes = Array.isArray(newSig.codes) ? newSig.codes : []
		if (oldSig.targetPath && oldSig.targetPath === newSig.targetPath && oldCodes.some((c) => newCodes.includes(c))) return true
		return false
	}

	function writeDigestMeta(id, meta, newStatus = null) {
		const metaJson = JSON.stringify(meta)
		if (newStatus !== null) {
			prepare('UPDATE tool_digest SET status = ?, meta_json = ? WHERE id = ?').run(newStatus, metaJson, id)
		} else {
			prepare('UPDATE tool_digest SET meta_json = ? WHERE id = ?').run(metaJson, id)
		}
	}

	function resolvePriorDigestErrors(newDigestId, opts = {}) {
		const newRow = getToolDigest(newDigestId)
		if (!newRow || !newRow.sessionId) return { resolvedIds: [], updated: [] }
		const newMeta = newRow.meta && typeof newRow.meta === 'object' ? { ...newRow.meta } : {}
		const passingCmds = (Array.isArray(newMeta.commands) ? newMeta.commands : [])
			.filter((c) => c && c.ok === true)
			.map((c) => {
				const verifyKind = cmdVerifyKind(c.category)
				const cmdNorm = normalizeCommandKey(c.cmd ?? '')
				return { raw: c, verifyKind, cmdNorm, isFullSuite: isFullSuiteCmdNorm(cmdNorm, verifyKind) }
			})
		if (passingCmds.length === 0) return { resolvedIds: [], updated: [] }

		const isGitAncestor = typeof opts?.isGitAncestor === 'function' ? opts.isGitAncestor : () => null
		const openErrors = prepare(
			'SELECT ' + DIGEST_COLS + ' FROM tool_digest WHERE scope_kind = ? AND scope_key = ? AND session_id = ? AND status = ? AND deleted_at IS NULL AND retired_at IS NULL AND ts < ? ORDER BY ts DESC, seq DESC LIMIT 50',
		).all(newRow.scopeKind, newRow.scopeKey, newRow.sessionId, 'error', newRow.ts).map(decodeDigestRow)
		if (openErrors.length === 0) return { resolvedIds: [], updated: [] }
		const newFiles = Array.isArray(newMeta.files) ? newMeta.files : []
		const resolvedIds = []
		const updated = []

		inTransaction(() => {
			for (const old of openErrors) {
				const oldMeta = old.meta && typeof old.meta === 'object' ? { ...old.meta } : {}
				if (old.gitBranch && newRow.gitBranch && old.gitBranch !== newRow.gitBranch) continue
				let ancestorVerified = false
				if (old.gitHead && newRow.gitHead && old.gitHead !== newRow.gitHead) {
					const anc = isGitAncestor(old.gitHead, newRow.gitHead)
					if (anc === false) {
						oldMeta.resolution = {
							state: 'invalidated_by_git_change',
							byDigestId: newRow.id,
							at: newRow.ts,
							tier: 'git',
							byCmd: null,
							reason: 'non_ancestor_head',
						}
						writeDigestMeta(old.id, oldMeta, null)
						updated.push({ oldId: old.id, state: 'invalidated_by_git_change', tier: 'git' })
						continue
					}
					if (anc === true) ancestorVerified = true
				}

				const oldSigs = Array.isArray(oldMeta.errorSigs) ? oldMeta.errorSigs : []
				const oldCmds = Array.isArray(oldMeta.commands) ? oldMeta.commands : []
				const oldFiles = Array.isArray(oldMeta.files) ? oldMeta.files : []
				const oldFails = Array.isArray(oldMeta.failingTests) ? oldMeta.failingTests : []
				const interveningEdit = () => {
					if (newFiles.length > 0 || ancestorVerified) return true
					const between = prepare(
						'SELECT meta_json AS metaJson FROM tool_digest WHERE scope_kind = ? AND scope_key = ? AND session_id = ? AND deleted_at IS NULL AND retired_at IS NULL AND ts > ? AND ts < ? LIMIT 50',
					).all(newRow.scopeKind, newRow.scopeKey, newRow.sessionId, old.ts, newRow.ts)
					return between.some((r) => {
						const m = parseJsonObject(r.metaJson)
						return Array.isArray(m?.files) && m.files.length > 0
					})
				}

				let outcome = null
				const sigCandidates = oldSigs.length > 0 ? oldSigs : [null]
				for (const sig of sigCandidates) {
					const oldVerifyKind = sig?.verifyKind ?? cmdVerifyKind(oldCmds.find((c) => c && c.ok === false)?.category)
					const oldCmdNorm = sig?.cmdNorm ?? normalizeCommandKey(oldCmds.find((c) => c && c.ok === false)?.cmd ?? '')
					const oldIsFullSuite = sig?.isFullSuite ?? isFullSuiteCmdNorm(oldCmdNorm, oldVerifyKind)
					const oldTests = oldCmds.find((c) => c && c.ok === false && cmdVerifyKind(c.category) === oldVerifyKind)?.tests ?? null
					const oldCodes = Array.isArray(sig?.codes) ? sig.codes : []

					const compatible = passingCmds.filter((c) => c.verifyKind === oldVerifyKind && oldVerifyKind !== 'other')
					if (compatible.length === 0) continue
					const valid = compatible.filter((cand) => {
						const t = cand.raw.tests
						if (cand.verifyKind !== 'test' || !t || typeof t !== 'object') return true
						return !(t.executed === 0 || t.passed === 0 || Number(t.failed ?? 0) > 0)
					})
					if (valid.length === 0) continue
					const exact = valid.find((cand) => oldCmdNorm && cand.cmdNorm === oldCmdNorm)
					const fullSuite = valid.find((cand) => cand.isFullSuite)
					const chosen = oldIsFullSuite ? fullSuite ?? exact ?? valid[0] : exact ?? fullSuite ?? valid[0]

					let state = null
					let tier = 'cmd'
					let reason = 'matched'
					if (!interveningEdit()) {
						state = 'passed_without_edit'
						reason = 'no_edit_in_between'
					} else {
						const tNew = chosen.raw.tests
						const skipDelta =
							chosen.verifyKind === 'test' &&
							oldTests &&
							tNew &&
							((Number(tNew.skipped ?? 0) > Number(oldTests.skipped ?? 0)) ||
								(oldIsFullSuite && chosen.isFullSuite && Number.isFinite(tNew.executed) && Number.isFinite(oldTests.executed) && tNew.executed < oldTests.executed))
						if (skipDelta) {
							state = 'partially_fixed'
							reason = 'scope_or_skip_changed'
						} else if ((oldCmdNorm && chosen.cmdNorm === oldCmdNorm) || chosen.isFullSuite) {
							state = 'fixed'
							tier = 'cmd'
							reason = chosen.isFullSuite ? 'full_suite_passed' : 'same_cmd_passed'
						} else if (oldIsFullSuite && !chosen.isFullSuite) {
							const coveredAll = oldFails.length > 0 && oldFails.every((f) => chosen.cmdNorm.toLowerCase().includes(f.toLowerCase()))
							if (coveredAll) {
								state = 'fixed'
								tier = 'test'
								reason = 'failing_tests_covered'
							} else {
								state = 'partially_fixed'
								tier = 'test'
								reason = 'narrow_pass_for_full_suite'
							}
						} else if (oldCodes.length > 0 && oldFiles.some((f) => newFiles.includes(f))) {
							state = 'likely_fixed'
							tier = 'code_file'
							reason = 'shared_file_same_verify_kind'
						}
					}
					if (!state) continue
					outcome = { state, tier, reason, chosen }
					break
				}
				if (!outcome) continue
				const { state, tier, reason, chosen } = outcome
				oldMeta.resolution = {
					state,
					byDigestId: newRow.id,
					at: newRow.ts,
					tier,
					byCmd: chosen.raw.cmd ?? null,
					reason,
				}
				if (state === 'fixed') {
					const errCauseRaw =
						(Array.isArray(oldMeta.errors) && typeof oldMeta.errors[0] === 'string' ? oldMeta.errors[0] : '') ||
						(old.summary ?? '')
					const errClip = Array.from(String(errCauseRaw).replace(/\s+/g, ' ').trim()).slice(0, 80).join('')
					const fixCmdRaw = typeof chosen.raw.cmd === 'string' ? chosen.raw.cmd.replace(/\s+/g, ' ').trim() : ''
					const fixCmd = fixCmdRaw !== '' ? Array.from(fixCmdRaw).slice(0, 100).join('') : null
					const fixFiles = newFiles.filter((f) => typeof f === 'string' && f !== '').slice(0, 3)
					if (errClip !== '' && (fixCmd || fixFiles.length > 0)) {
						const pair = { error: errClip, fixCmd, files: fixFiles }
						const appendPair = (targetMeta) => {
							const list = Array.isArray(targetMeta.fixPairs) ? targetMeta.fixPairs.slice() : []
							const key = errClip.toLowerCase() + '\0' + (fixCmd ?? '').toLowerCase()
							const exists = list.some(
								(p) =>
									String(p?.error ?? '').toLowerCase() + '\0' + String(p?.fixCmd ?? '').toLowerCase() === key,
							)
							if (!exists && list.length < 4) list.push(pair)
							if (list.length > 0) targetMeta.fixPairs = list
						}
						appendPair(oldMeta)
						appendPair(newMeta)
					}
				}
				// Strict invariant: ONLY state === 'fixed' transitions status column to 'fixed'.
				writeDigestMeta(old.id, oldMeta, state === 'fixed' ? 'fixed' : null)
				updated.push({ oldId: old.id, state, tier })
				if (state === 'fixed') resolvedIds.push(old.id)
			}
			if (resolvedIds.length > 0) {
				newMeta.resolvedErrorIds = resolvedIds
				writeDigestMeta(newRow.id, newMeta, null)
			}
			if (updated.length > 0) bumpDigestRevision()
		})
		return { resolvedIds, updated }
	}

	function annotateRegressedErrors(newErrorDigestId) {
		const newErr = getToolDigest(newErrorDigestId)
		if (!newErr || newErr.status !== 'error' || !newErr.sessionId) return []
		const newMeta = newErr.meta && typeof newErr.meta === 'object' ? { ...newErr.meta } : {}
		const newSigs = Array.isArray(newMeta.errorSigs) ? newMeta.errorSigs : []
		if (newSigs.length === 0) return []

		const priorFixed = prepare(
			'SELECT ' + DIGEST_COLS + ' FROM tool_digest WHERE scope_kind = ? AND scope_key = ? AND session_id = ? AND status = ? AND deleted_at IS NULL AND retired_at IS NULL AND ts < ? ORDER BY ts DESC, seq DESC LIMIT 50',
		).all(newErr.scopeKind, newErr.scopeKey, newErr.sessionId, 'fixed', newErr.ts).map(decodeDigestRow)
		if (priorFixed.length === 0) return []

		const reopenedIds = []
		inTransaction(() => {
			for (const old of priorFixed) {
				if ((old.gitBranch ?? null) !== (newErr.gitBranch ?? null)) continue
				const oldMeta = old.meta && typeof old.meta === 'object' ? { ...old.meta } : {}
				const oldSigs = Array.isArray(oldMeta.errorSigs) ? oldMeta.errorSigs : []
				const matched = oldSigs.some((os) => newSigs.some((ns) => sigsMatch(os, ns)))
				if (!matched) continue
				oldMeta.reopenedBy = newErr.id
				oldMeta.reopenedAt = newErr.ts
				// Append-only invariant: NEVER flip old.status back to 'error'.
				writeDigestMeta(old.id, oldMeta, null)
				reopenedIds.push(old.id)
			}
			if (reopenedIds.length > 0) {
				newMeta.regressionOf = reopenedIds[0]
				writeDigestMeta(newErr.id, newMeta, null)
				bumpDigestRevision()
			}
		})
		return reopenedIds
	}

	function listActiveEpisodeTurnsForSession(sessionId, scopeKind, scopeKey) {
		if (typeof sessionId !== 'string' || sessionId === '') return []
		const latest = prepare(
			'SELECT episode_id AS episodeId FROM tool_digest WHERE scope_kind = ? AND scope_key = ? AND session_id = ? AND deleted_at IS NULL AND retired_at IS NULL ORDER BY ts DESC, seq DESC LIMIT 1',
		).get(scopeKind, scopeKey, sessionId)
		if (!latest?.episodeId) return []
		return prepare(
			'SELECT ' + DIGEST_COLS + ' FROM tool_digest WHERE scope_kind = ? AND scope_key = ? AND session_id = ? AND episode_id = ? AND deleted_at IS NULL AND retired_at IS NULL ORDER BY ts ASC, seq ASC',
		).all(scopeKind, scopeKey, sessionId, latest.episodeId).map(decodeDigestRow)
	}

	function listToolEpisodes(options = {}) {
		const includePerson = options.includePerson !== false
		const limit = Number.isInteger(options.limit) && options.limit > 0 ? Math.min(options.limit, 200) : 50
		const offset = Number.isInteger(options.offset) && options.offset >= 0 ? options.offset : 0
		const tier = selectScopeFilter(options.scope ?? (options.scopeKind ? { kind: options.scopeKind, key: options.scopeKey } : null), includePerson)
		const where = ['deleted_at IS NULL', 'retired_at IS NULL']
		const args = []
		if (tier.sql !== '') {
			where.push(tier.sql.replace(/^\s*AND\s+/i, ''))
			args.push(...tier.args)
		}
		if (typeof options.sessionId === 'string' && options.sessionId !== '') {
			where.push('session_id = ?')
			args.push(options.sessionId)
		}
		const rows = prepare(
			'SELECT ' + DIGEST_COLS + ' FROM tool_digest WHERE ' + where.join(' AND ') + ' ORDER BY ts ASC, seq ASC',
		).all(...args).map(decodeDigestRow)

		const groups = new Map()
		for (const row of rows) {
			const key = row.episodeId ?? row.id
			let list = groups.get(key)
			if (!list) {
				list = []
				groups.set(key, list)
			}
			list.push(row)
		}
		const episodes = []
		for (const [episodeId, turns] of groups) {
			const first = turns[0]
			const last = turns[turns.length - 1]
			const filesSet = new Set()
			for (const t of turns) {
				for (const f of Array.isArray(t.meta?.files) ? t.meta.files : []) {
					if (typeof f === 'string' && f !== '') filesSet.add(f)
				}
			}
			const hasError = turns.some((t) => t.status === 'error')
			const hasFixed = turns.some((t) => t.status === 'fixed')
			const title = resolveActiveEpisodeHint(turns) || first.summary
			episodes.push({
				episodeId,
				sessionId: first.sessionId,
				scopeKind: first.scopeKind,
				scopeKey: first.scopeKey,
				title,
				turnCount: turns.length,
				startTs: first.ts,
				endTs: last.ts,
				gitBranch: last.gitBranch ?? first.gitBranch ?? null,
				status: hasError ? 'error' : hasFixed ? 'fixed' : last.status ?? 'ok',
				files: [...filesSet],
				turns,
			})
		}
		episodes.sort((a, b) => b.endTs - a.endTs)
		return {
			rows: episodes.slice(offset, offset + limit),
			total: episodes.length,
		}
	}

	function recomputeEpisodesForSession(sessionId, config = {}) {
		if (typeof sessionId !== 'string' || sessionId === '') return 0
		const rows = prepare(
			'SELECT ' + DIGEST_COLS + ' FROM tool_digest WHERE session_id = ? AND deleted_at IS NULL AND retired_at IS NULL ORDER BY ts ASC, seq ASC',
		).all(sessionId).map(decodeDigestRow)
		if (rows.length === 0) return 0
		let activeTurns = []
		let updated = 0
		const updateStmt = prepare('UPDATE tool_digest SET episode_id = ?, meta_json = ? WHERE id = ?')
		inTransaction(() => {
			for (const row of rows) {
				const assign = determineEpisodeAssignment(activeTurns, row, config)
				const meta = row.meta && typeof row.meta === 'object' ? { ...row.meta } : {}
				const prevReason = meta.episodeSplitReason ?? null
				const nextReason = assign.splitReason ?? null
				if (row.episodeId !== assign.episodeId || prevReason !== nextReason) {
					meta.episodeSplitReason = nextReason
					updateStmt.run(assign.episodeId, JSON.stringify(meta), row.id)
					updated += 1
				}
				const nextRow = { ...row, episodeId: assign.episodeId }
				if (assign.isNewEpisode) activeTurns = [nextRow]
				else activeTurns.push(nextRow)
			}
			if (updated > 0) bumpDigestRevision()
		})
		return updated
	}

	function markSupersededDigests(newDigestId, opts = {}) {
		const newRow = getToolDigest(newDigestId)
		if (!newRow || newRow.status !== 'ok' || newRow.deletedAt != null || newRow.retiredAt != null) return []
		const newBranch = typeof newRow.gitBranch === 'string' ? newRow.gitBranch.trim() : ''
		if (newBranch === '') return []
		const newHead = typeof newRow.gitHead === 'string' ? newRow.gitHead.trim() : ''
		if (newHead === '') return []
		const newBlobs = newRow.meta?.fileBlobs && typeof newRow.meta.fileBlobs === 'object' ? newRow.meta.fileBlobs : null
		if (!newBlobs || Object.keys(newBlobs).length === 0) return []
		const isGitAncestor = typeof opts.isGitAncestor === 'function' ? opts.isGitAncestor : () => false
		const candidates = prepare(
			'SELECT ' + DIGEST_COLS +
			' FROM tool_digest' +
			' WHERE scope_kind = ? AND scope_key = ? AND git_branch = ?' +
			' AND ts < ? AND deleted_at IS NULL AND retired_at IS NULL AND superseded_by IS NULL' +
			' ORDER BY ts DESC LIMIT 100',
		).all(newRow.scopeKind, newRow.scopeKey, newBranch, newRow.ts).map(decodeDigestRow)

		const updateStmt = prepare(
			'UPDATE tool_digest SET superseded_by = ?, supersession_reason = ?, meta_json = ? WHERE id = ?',
		)
		const supersededIds = []
		const now = Date.now()
		inTransaction(() => {
			for (const oldRow of candidates) {
				if (oldRow.id === newRow.id) continue
				if (oldRow.sessionId === newRow.sessionId) continue
				if (oldRow.status === 'error' || oldRow.status === 'fixed') continue
				if (Array.isArray(oldRow.meta?.fixed) && oldRow.meta.fixed.length > 0) continue
				if (oldRow.meta?.resolution?.state === 'fixed') continue
				if (oldRow.supersededBy != null) continue
				const oldBranch = typeof oldRow.gitBranch === 'string' ? oldRow.gitBranch.trim() : ''
				if (oldBranch === '' || oldBranch !== newBranch) continue
				const oldHead = typeof oldRow.gitHead === 'string' ? oldRow.gitHead.trim() : ''
				if (oldHead === '') continue
				const oldBlobs = oldRow.meta?.fileBlobs && typeof oldRow.meta.fileBlobs === 'object' ? oldRow.meta.fileBlobs : null
				if (!oldBlobs) continue
				const oldFiles = Object.keys(oldBlobs)
				if (oldFiles.length === 0) continue
				const overlapFiles = oldFiles.filter((f) => typeof newBlobs[f] === 'string' && newBlobs[f] !== '')
				if (overlapFiles.length !== oldFiles.length) continue
				if (overlapFiles.some((f) => oldBlobs[f] === newBlobs[f])) continue
				let ancestor = false
				try {
					ancestor = isGitAncestor(oldHead, newHead) === true
				} catch {
					ancestor = false
				}
				if (!ancestor) continue
				const meta = oldRow.meta && typeof oldRow.meta === 'object' ? { ...oldRow.meta } : {}
				meta.supersession = {
					byDigestId: newRow.id,
					at: now,
					reason: 'ancestry_blob_replaced',
					ancestorVerified: true,
					changedBlobs: overlapFiles,
				}
				updateStmt.run(newRow.id, 'ancestry_blob_replaced', JSON.stringify(meta), oldRow.id)
				supersededIds.push(oldRow.id)
			}
			if (supersededIds.length > 0) bumpDigestRevision()
		})
		return supersededIds
	}

	function getEngineStats() {
		const outer = !db.isTransaction
		if (outer) db.exec('BEGIN DEFERRED')
		try {
			const raws = prepare('SELECT COUNT(*) AS c FROM raw WHERE ' + LIVE_FILTER).get()
			const embedded = prepare(
				hasEmbeddedPartialIndex
					? 'SELECT COUNT(*) AS c FROM raw INDEXED BY idx_raw_embedded WHERE embedding IS NOT NULL AND ' + LIVE_FILTER
					: 'SELECT COUNT(*) AS c FROM raw WHERE embedding IS NOT NULL AND ' + LIVE_FILTER,
			).get()
			const c = prepare('SELECT COUNT(*) AS chunks FROM raw_chunk rc JOIN raw r ON r.id = rc.raw_id WHERE r.' + LIVE_FILTER).get()
			const d = prepare('SELECT COUNT(*) AS digests FROM tool_digest WHERE deleted_at IS NULL AND retired_at IS NULL').get()
			const g = graphMethods.getGraphSummary()
			if (outer) db.exec('COMMIT')
			return {
				raws: Number(raws?.c ?? 0),
				embeddedRaws: Number(embedded?.c ?? 0),
				chunks: Number(c?.chunks ?? 0),
				digests: Number(d?.digests ?? 0),
				activeFacts: g.activeFacts,
				supersededFacts: g.supersededFacts,
				totalFacts: g.totalFacts,
			}
		} catch (error) {
			if (outer) {
				try {
					db.exec('ROLLBACK')
				} catch {
					// Best-effort rollback.
				}
			}
			throw error
		}
	}

	function latestRawSeq(sessionId) {
		if (typeof sessionId !== 'string' || sessionId === '') return null
		const row = prepare('SELECT MAX(seq) AS seq FROM raw WHERE session_id = ?')
			.get(sessionId)
		return row?.seq ?? null
	}

	function isSubstantiveUserReply(row) {
		if (!row || row.role !== 'user') return false
		const compact = String(row.text ?? '').replace(/\s+/g, '')
		if (Array.from(compact).length < 8) return false
		return !isJunkRaw(row.text)
	}

	function getRawNeighbors(sessionId, seq, options = {}) {
		if (typeof sessionId !== 'string' || sessionId === '' || !Number.isFinite(seq)) {
			return { prev: null, next: null }
		}
		const hasMaxTs = Number.isFinite(options?.maxTs)
		const tsClause = hasMaxTs ? ' AND ts <= ?' : ''
		const baseArgs = hasMaxTs ? [sessionId, seq, options.maxTs] : [sessionId, seq]
		const prev =
			prepare(
				'SELECT ' + RAW_COLUMNS + ' FROM raw WHERE session_id = ? AND ' + LIVE_FILTER +
					' AND seq < ?' + tsClause + ' ORDER BY seq DESC LIMIT 1',
			).get(...baseArgs) ?? null

		let anchorRole = typeof options?.anchorRole === 'string' ? options.anchorRole : ''
		if (anchorRole === '') {
			const anchorRow = prepare(
				'SELECT role FROM raw WHERE session_id = ? AND seq = ? LIMIT 1',
			).get(sessionId, seq)
			anchorRole = typeof anchorRow?.role === 'string' ? anchorRow.role : ''
		}

		let next = null
		if (anchorRole === 'assistant') {
			const candidates = prepare(
				'SELECT ' + RAW_COLUMNS + ' FROM raw WHERE session_id = ? AND ' + LIVE_FILTER +
					' AND seq > ?' + tsClause + ' ORDER BY seq ASC LIMIT 3',
			).all(...baseArgs)
			if (candidates.length > 0) {
				next = candidates.find(isSubstantiveUserReply) ?? candidates[0]
			}
		} else {
			next =
				prepare(
					'SELECT ' + RAW_COLUMNS + ' FROM raw WHERE session_id = ? AND ' + LIVE_FILTER +
						' AND seq > ?' + tsClause + ' ORDER BY seq ASC LIMIT 1',
				).get(...baseArgs) ?? null
		}
		return { prev, next }
	}

	function getRawContextWindow(options = {}) {
		const sessionId = options.sessionId
		const seq = options.seq
		if (typeof sessionId !== 'string' || sessionId === '' || !Number.isFinite(seq)) {
			return { before: [], after: [] }
		}
		const depthBefore = Math.max(0, Math.min(8, Number.isInteger(options.depthBefore) ? options.depthBefore : 3))
		const depthAfter = Math.max(0, Math.min(8, Number.isInteger(options.depthAfter) ? options.depthAfter : 3))
		const includePerson = options.includePerson !== false
		const tier = selectScopeFilter(options.scope, includePerson)
		const hasMaxTs = Number.isFinite(options.maxTs)
		const tsClause = hasMaxTs ? ' AND ts <= ?' : ''
		const runSide = (clause, order, limit) => {
			if (limit <= 0) return []
			const args = [sessionId, seq, ...tier.args]
			if (hasMaxTs) args.push(options.maxTs)
			args.push(limit)
			return prepare(
				'SELECT ' + RAW_COLUMNS + ' FROM raw WHERE session_id = ? AND ' + LIVE_FILTER +
					' AND seq ' + clause + ' ?' + tier.sql + tsClause + ' ORDER BY seq ' + order + ' LIMIT ?',
			).all(...args)
		}
		const before = runSide('<', 'DESC', depthBefore).reverse()
		const after = runSide('>', 'ASC', depthAfter)
		return { before, after }
	}

	function resolveRawAnchorContext(options = {}) {
		const anchorId = typeof options.anchorId === 'string' ? options.anchorId.trim() : ''
		if (anchorId === '') {
			return { ok: false, code: 'anchor_unavailable', status: 'not_found', anchorId }
		}
		const row = getRaw(anchorId, { includeDeleted: true })
		if (!row) {
			return { ok: false, code: 'anchor_unavailable', status: 'not_found', anchorId }
		}
		if (row.deletedAt !== null && row.deletedAt !== undefined) {
			return { ok: false, code: 'anchor_unavailable', status: 'deleted', anchorId }
		}
		if (row.retiredAt !== null && row.retiredAt !== undefined) {
			return { ok: false, code: 'anchor_unavailable', status: 'retired', anchorId }
		}
		const scope = options.scope
		const includePerson = options.includePerson !== false
		if (scope && scope.kind !== SCOPE_ALL) {
			let inScope = false
			if (scope.kind === SCOPE_PROJECT) {
				inScope =
					(row.scopeKind === SCOPE_PROJECT && row.scopeKey === scope.key) ||
					(includePerson && row.scopeKind === SCOPE_PERSON)
			} else if (scope.kind === SCOPE_PERSON) {
				inScope = row.scopeKind === SCOPE_PERSON
			}
			if (!inScope) {
				return { ok: false, code: 'anchor_unavailable', status: 'out_of_scope', anchorId }
			}
		}
		const depth = Number.isInteger(options.depth) ? Math.max(1, Math.min(8, options.depth)) : 3
		const { before, after } = getRawContextWindow({
			sessionId: row.sessionId,
			seq: row.seq,
			depthBefore: depth,
			depthAfter: depth,
			scope,
			includePerson,
			maxTs: options.maxTs,
		})
		return { ok: true, anchor: row, before, after }
	}

	function getRawVectorStatus(ids, options = {}) {
		const list = Array.isArray(ids) ? [...new Set(ids.filter((id) => typeof id === 'string' && id !== ''))] : []
		const result = new Map()
		if (list.length === 0) return result
		const nowMs = Number.isFinite(options.now) ? options.now : now()
		const coldDays = Number.isFinite(options.coldDays) && options.coldDays >= 1 ? Math.floor(options.coldDays) : DEFAULT_COLD_VECTOR_DAYS
		const cutoff = nowMs - coldDays * DAY_MS
		const rows = prepare(
			'SELECT r.id, r.text, r.ts, r.last_used_at, ' +
				'(r.embedding IS NOT NULL OR EXISTS (SELECT 1 FROM raw_chunk rc WHERE rc.raw_id = r.id AND rc.embedding IS NOT NULL)) AS hasVec ' +
				'FROM raw r WHERE r.id IN (SELECT value FROM json_each(?)) AND r.' + LIVE_FILTER,
		).all(JSON.stringify(list))
		for (const row of rows) {
			const hasAnyVector = Boolean(row.hasVec)
			const embeddable = isEmbeddableRawText(row.text)
			const baseTs = Number.isFinite(row.ts) ? row.ts : 0
			const activityTs = Number.isFinite(row.last_used_at) ? Math.max(baseTs, row.last_used_at) : baseTs
			const coldEligibleNoVector = !hasAnyVector && embeddable && Number.isFinite(row.ts) && activityTs <= cutoff
			result.set(row.id, { hasAnyVector, embeddable, coldEligibleNoVector })
		}
		return result
	}

	function touchRawUsage(ids, options = {}) {
		const list = Array.isArray(ids)
			? [...new Set(ids.filter((id) => typeof id === 'string' && id !== ''))]
			: []
		if (list.length === 0) return 0
		const at = Number.isFinite(options.now) ? options.now : now()
		const throttleMs = Number.isFinite(options.throttleMs) && options.throttleMs >= 0 ? options.throttleMs : DAY_MS
		const stmt = prepare(
			'UPDATE raw SET use_count = COALESCE(use_count, 0) + 1, last_used_at = ?' +
				' WHERE id = ? AND ' + LIVE_FILTER +
				' AND (last_used_at IS NULL OR (? - last_used_at) >= ?)',
		)
		let touched = 0
		inTransaction(() => {
			for (const id of list) {
				touched += Number(stmt.run(at, id, at, throttleMs).changes ?? 0)
			}
		})
		return touched
	}

	function invalidateVectorCaches() {
		auxLoaded = false
		auxMap.clear()
		vecIndex.invalidate()
		if (typeof cachePath === 'string' && cachePath !== '') {
			try {
				rmSync(cachePath, { force: true })
			} catch {
				// Best-effort cache file removal.
			}
		}
	}

	function getEmbedTargetFingerprint() {
		return getMetaValue(EMBED_TARGET_FP_KEY)
	}

	function setEmbedTargetFingerprint(fp) {
		if (fp === null || fp === undefined || String(fp).trim() === '') {
			prepare('DELETE FROM meta WHERE key = ?').run(EMBED_TARGET_FP_KEY)
			return null
		}
		const trimmed = String(fp).trim()
		setMetaValue(EMBED_TARGET_FP_KEY, trimmed)
		return trimmed
	}

	function upsertVecStagingBatch(entries) {
		const list = Array.isArray(entries) ? entries : []
		if (list.length === 0) return 0
		const stmt = prepare(
			`INSERT INTO vec_staging (kind, ref_id, scope_kind, scope_key, text_hash, embedding, ts)
			VALUES (?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(kind, ref_id) DO UPDATE SET
				scope_kind = excluded.scope_kind,
				scope_key = excluded.scope_key,
				text_hash = excluded.text_hash,
				embedding = excluded.embedding,
				ts = excluded.ts`,
		)
		let written = 0
		inTransaction(() => {
			for (const entry of list) {
				const kind = typeof entry?.kind === 'string' ? entry.kind.trim() : ''
				const refId = typeof entry?.refId === 'string' ? entry.refId.trim() : ''
				if (!kind || !refId) continue
				const bytes = encodeVectorCompact(entry.vector)
				if (bytes === null) continue
				stmt.run(
					kind,
					refId,
					entry.scopeKind ?? null,
					entry.scopeKey ?? null,
					entry.textHash ?? null,
					bytes,
					Number.isFinite(entry.ts) ? entry.ts : null,
				)
				written += 1
			}
		})
		return written
	}

	function listStagedIds(kind) {
		if (typeof kind !== 'string' || kind === '') return new Set()
		const rows = prepare('SELECT ref_id AS refId FROM vec_staging WHERE kind = ?').all(kind)
		return new Set(rows.map((r) => r.refId))
	}

	function countVecStaging() {
		const row = prepare('SELECT COUNT(*) AS n FROM vec_staging').get()
		return Number(row?.n ?? 0)
	}

	function clearVecStaging() {
		return Number(prepare('DELETE FROM vec_staging').run().changes ?? 0)
	}

	/**
	 * Atomically swap all staged vectors into the main tables, update `model_fingerprint`,
	 * clear `vec_staging` and `embed_target_fp`, and invalidate all in-memory/disk vector caches.
	 */
	function commitVecStaging(newModelFingerprint) {
		if (typeof newModelFingerprint !== 'string' || newModelFingerprint.trim() === '') {
			throw new TypeError('commitVecStaging requires a non-empty model fingerprint')
		}
		const trimmedFp = newModelFingerprint.trim()
		const result = inTransaction(() => {
			const clearUnstagedRaws = Number(
				prepare(
					"UPDATE raw SET embedding = NULL WHERE embedding IS NOT NULL AND id NOT IN (SELECT ref_id FROM vec_staging WHERE kind = 'raw')",
				).run().changes ?? 0,
			)
			const rawsUpdated = Number(
				prepare(
					"UPDATE raw SET embedding = (SELECT s.embedding FROM vec_staging s WHERE s.kind = 'raw' AND s.ref_id = raw.id)" +
						" WHERE deleted_at IS NULL AND retired_at IS NULL" +
						" AND EXISTS (SELECT 1 FROM vec_staging s WHERE s.kind = 'raw' AND s.ref_id = raw.id)",
				).run().changes ?? 0,
			)
			const clearUnstagedChunks = Number(
				prepare(
					"UPDATE raw_chunk SET embedding = NULL WHERE embedding IS NOT NULL AND id NOT IN (SELECT ref_id FROM vec_staging WHERE kind = 'chunk')",
				).run().changes ?? 0,
			)
			const chunksUpdated = Number(
				prepare(
					"UPDATE raw_chunk SET embedding = (SELECT s.embedding FROM vec_staging s WHERE s.kind = 'chunk' AND s.ref_id = raw_chunk.id)" +
						" WHERE skip_embed = 0" +
						" AND EXISTS (SELECT 1 FROM raw r WHERE r.id = raw_chunk.raw_id AND r.deleted_at IS NULL AND r.retired_at IS NULL)" +
						" AND EXISTS (SELECT 1 FROM vec_staging s WHERE s.kind = 'chunk' AND s.ref_id = raw_chunk.id)",
				).run().changes ?? 0,
			)
			prepare('DELETE FROM aux_vec').run()
			const auxUpdated = Number(
				prepare(
					`INSERT INTO aux_vec (ref_type, ref_id, scope_kind, scope_key, text_hash, embedding, ts)
					SELECT s.kind, s.ref_id, COALESCE(s.scope_kind, ?), COALESCE(s.scope_key, ?), s.text_hash, s.embedding, COALESCE(s.ts, ?)
					FROM vec_staging s
					WHERE (s.kind = 'topic')
					   OR (s.kind = 'fact' AND EXISTS (SELECT 1 FROM mem_fact f WHERE f.id = s.ref_id))
					   OR (s.kind = 'digest' AND EXISTS (SELECT 1 FROM tool_digest d WHERE d.id = s.ref_id AND d.deleted_at IS NULL AND d.retired_at IS NULL))`,
				).run(SCOPE_PERSON, PERSON_SCOPE_KEY, now()).changes ?? 0,
			)
			setMetaValue(EMBED_MODEL_FINGERPRINT_KEY, trimmedFp)
			prepare('DELETE FROM meta WHERE key = ?').run(EMBED_TARGET_FP_KEY)
			setMetaInt(EMBED_FULL_REBUILD_META_KEY, clearUnstagedRaws > 0 || clearUnstagedChunks > 0 ? 1 : 0)
			prepare('DELETE FROM vec_staging').run()
			return {
				rawsUpdated,
				chunksUpdated,
				auxUpdated,
				clearUnstagedRaws,
				clearUnstagedChunks,
			}
		})
		invalidateVectorCaches()
		return result
	}

	function isFullEmbedRebuildPending() {
		return getMetaInt(EMBED_FULL_REBUILD_META_KEY) === 1
	}

	function setFullEmbedRebuildPending(flag) {
		setMetaInt(EMBED_FULL_REBUILD_META_KEY, flag ? 1 : 0)
	}

	function unloadColdRawVectors(options = {}) {
		const coldDays = Number.isFinite(options.coldDays) && options.coldDays >= 1 ? Math.floor(options.coldDays) : DEFAULT_COLD_VECTOR_DAYS
		const nowMs = Number.isFinite(options.now) ? options.now : now()
		const cutoff = nowMs - coldDays * DAY_MS
		let chunksCleared = 0
		const ids = inTransaction(() => {
			const rows = prepare(
				'SELECT id FROM raw WHERE ' +
					LIVE_FILTER +
					' AND ts IS NOT NULL AND ts <= ? AND (last_used_at IS NULL OR last_used_at <= ?)' +
					' AND (embedding IS NOT NULL OR EXISTS (SELECT 1 FROM raw_chunk rc WHERE rc.raw_id = raw.id AND rc.embedding IS NOT NULL))' +
					' AND id NOT IN (' +
					ACTIVE_FACT_CITED_RAW_SUBQUERY +
					') AND id NOT IN (' +
					DIGEST_CITED_RAW_SUBQUERY +
					')',
			).all(cutoff, cutoff)
			const clearRaw = prepare('UPDATE raw SET embedding = NULL WHERE id = ? AND embedding IS NOT NULL')
			const clearChunks = prepare('UPDATE raw_chunk SET embedding = NULL WHERE raw_id = ? AND embedding IS NOT NULL')
			const matched = []
			for (const row of rows) {
				clearRaw.run(row.id)
				chunksCleared += Number(clearChunks.run(row.id).changes ?? 0)
				matched.push(row.id)
			}
			if (matched.length > 0) bumpVecEpoch()
			return matched
		})
		if (ids.length > 0) vecIndex.markDeletedMany(ids)
		return { unloaded: ids.length, chunksCleared, ids }
	}

	const FACT_RETRACT_UNDO_PREFIX = 'fact_retract_undo:'

	function getFactRetractUndo(factId) {
		if (typeof factId !== 'string' || factId === '') return null
		const raw = getMetaValue(FACT_RETRACT_UNDO_PREFIX + factId)
		if (!raw) return null
		try {
			const parsed = JSON.parse(raw)
			if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.docRemovals)) return null
			return parsed
		} catch {
			return null
		}
	}

	function setFactRetractUndo(factId, receipt) {
		if (typeof factId !== 'string' || factId === '') return false
		if (!receipt || typeof receipt !== 'object') return false
		setMetaValue(FACT_RETRACT_UNDO_PREFIX + factId, JSON.stringify(receipt))
		return true
	}

	function findLegacyFactRetractDocRemovals(factId) {
		if (typeof factId !== 'string' || factId === '') return null
		let rows = []
		try {
			rows = prepare("SELECT detail_json FROM activity WHERE kind = 'fact_retract' ORDER BY id DESC LIMIT 500").all()
		} catch {
			return null
		}
		for (const row of rows) {
			try {
				const detail = JSON.parse(String(row?.detail_json ?? ''))
				if (detail && detail.id === factId && Array.isArray(detail.docRemovals)) return detail.docRemovals
			} catch {}
		}
		return null
	}

	function listTrashedRawPreviews() {
		return prepare('SELECT id, text FROM raw WHERE deleted_at IS NOT NULL').all()
	}

	function listManageTargets(options = {}) {
		const kind = options.targetKind
		const table = kind === 'raw' ? 'raw' : (kind === 'digest' || kind === 'tool_digest' ? 'tool_digest' : 'mem_fact')
		const isRaw = table === 'raw'
		const isDigest = table === 'tool_digest'
		const mode = options.mode || 'trash'
		const where = []
		const params = []
		const likeWord = (word) => '%' + String(word).replace(/[\\%_]/g, '\\$&') + '%'
		const words = Array.isArray(options.words) ? options.words : []
		if (isRaw) {
			where.push(mode === 'trash' || mode === 'trash_raw' ? 'deleted_at IS NULL' : mode === 'retire' || mode === 'retire_raw' ? 'deleted_at IS NULL AND retired_at IS NULL' : '(deleted_at IS NOT NULL OR retired_at IS NOT NULL)')
			for (const word of words) {
				where.push("text LIKE ? ESCAPE '\\'")
				params.push(likeWord(word))
			}
		} else if (isDigest) {
			where.push(mode === 'trash' || mode === 'trash_digest' ? 'deleted_at IS NULL' : 'deleted_at IS NULL AND retired_at IS NULL')
			for (const word of words) {
				where.push("(COALESCE(summary, '') || ' ' || COALESCE(task_hint, '') || ' ' || COALESCE(entities, '')) LIKE ? ESCAPE '\\'")
				params.push(likeWord(word))
			}
		} else {
			where.push('valid_to IS NULL')
			for (const word of words) {
				where.push("(COALESCE(summary, '') || ' ' || COALESCE(subject, '') || ' ' || COALESCE(predicate, '') || ' ' || COALESCE(object, '')) LIKE ? ESCAPE '\\'")
				params.push(likeWord(word))
			}
		}
		if (options.scope === 'global') {
			where.push('scope_kind = ?')
			params.push(SCOPE_PERSON)
		} else if (options.scope === 'project') {
			where.push('scope_kind = ? AND scope_key = ?')
			params.push(SCOPE_PROJECT, options.scopeKey)
		}
		if (Number.isFinite(options.since)) {
			where.push(isRaw || isDigest ? 'ts >= ?' : 'valid_from >= ?')
			params.push(options.since)
		}
		if (isRaw && (options.role === 'user' || options.role === 'assistant')) {
			where.push('role = ?')
			params.push(options.role)
		}
		const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : 50
		const previewExpr = isRaw ? 'text' : 'summary'
		const tsExpr = table === 'mem_fact' ? 'valid_from' : 'ts'
		return prepare('SELECT id, ' + previewExpr + ' AS preview, ' + tsExpr + ' AS ts FROM ' + table + ' WHERE ' + where.join(' AND ') + ' ORDER BY ' + tsExpr + ' DESC, rowid DESC LIMIT ?')
			.all(...params, limit)
			.map((row) => ({ id: row.id, preview: String(row.preview ?? '').slice(0, 120), ts: row.ts }))
	}

	function listScopeRowsByIds(targetKind, ids) {
		const table = targetKind === 'raw' ? 'raw' : (targetKind === 'digest' || targetKind === 'tool_digest' ? 'tool_digest' : 'mem_fact')
		const cleanIds = Array.isArray(ids) ? [...new Set(ids.filter((id) => typeof id === 'string' && id !== ''))] : []
		if (cleanIds.length === 0) return []
		return prepare('SELECT id, scope_kind AS scopeKind, scope_key AS scopeKey FROM ' + table + ' WHERE id IN (SELECT value FROM json_each(?))')
			.all(JSON.stringify(cleanIds))
	}

	return {
		getFactRetractUndo,
		setFactRetractUndo,
		findLegacyFactRetractDocRemovals,
		listTrashedRawPreviews,
		listManageTargets,
		listScopeRowsByIds,
		insertRaw,
		insertRawBatch,
		touchRawUsage,
		isFullEmbedRebuildPending,
		setFullEmbedRebuildPending,
		unloadColdRawVectors,
		getRaw,
		getRawsByIds,
		softDeleteRaw,
		softDeleteExpiredRaws,
		unloadRawsForSlim,
		restoreRaw,
		restoreRawsBatch,
		retireRaw,
		unretireRaw,
		citationsForRawIds,
		countRawCitations,
		resolveRawExcerpts,
		purgeDeletedRawsDetailed,
		purgeDeletedRaws,
		stripEchoRaws,
		recordNoiseDeletion,
		learnedNoiseTokens,
		tidyNoiseRaws,
		tidyLegacyDigests,
		listRawPage,
		listRawBrowsePage,
		listRaw,
		findRaw,
		countRaw,
		searchRawText,
		hasTrigramFts: () => hasTrigramFts,
		searchRawSegmented,
		searchRawLiteralPage,
		getRawListRevision,
		syncSegmentedFts,
		rechunkLegacyRawChunks,
		setRawEmbedding,
		setRawEmbeddingsBatch,
		listEmbeddedRaw,
		searchRawByVector,
		searchRawByVectorMulti,
		listRawWithoutEmbedding,
		listRawChunksWithoutEmbedding,
		setRawChunkEmbeddingsBatch,
		listRawChunks,
		listStagingRawTargets,
		listStagingChunkTargets,
		listFactAuxRows,
		listAuxDigestRows,
		listAuxTopicScopeKeys,
		upsertAuxEmbedding,
		deleteAuxEmbedding,
		pruneTopicAuxEmbeddings,
		getAuxEmbeddingMeta,
		pruneStaleAuxEmbeddings,
		searchAuxByVector,
		getModelFingerprint,
		setModelFingerprint,
		recordTopicHit,
		getTopicHeat,
		insertToolDigest,
		retireToolDigest,
		unretireToolDigest,
		deleteToolDigest,
		getDigestTurnRaws,
		getToolDigest,
		resolvePriorDigestErrors,
		annotateRegressedErrors,
		listActiveEpisodeTurnsForSession,
		listToolEpisodes,
		recomputeEpisodesForSession,
		markSupersededDigests,
		searchToolDigests,
		listSessionToolDigests,
		listToolDigests,
		listToolDigestPage,
		getDigestRevision,
		ensureDigestSearchIndex,
		getEngineStats,
		flushVecCache: () => vecIndex.flushCache(),
		invalidateVectorCaches,
		getEmbedTargetFingerprint,
		setEmbedTargetFingerprint,
		upsertVecStagingBatch,
		listStagedIds,
		countVecStaging,
		clearVecStaging,
		commitVecStaging,
		vecIndexStats: () => vecIndex.stats(),
		...graphMethods,
		latestRawSeq,
		getRawNeighbors,
		getRawContextWindow,
		resolveRawAnchorContext,
		getRawVectorStatus,
	}
}
