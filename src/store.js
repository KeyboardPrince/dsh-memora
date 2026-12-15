/**
 * Verbatim raw store backed by `mind.db` (`raw`, `raw_fts_seg`, `noise_token`).
 *
 * Opens the existing SQLite database non-destructively (preserving any legacy
 * tables in place so upgrades never lose files) while only exposing the active
 * verbatim raw operations needed by `dsh-mind`.
 *
 * @module @local/dsh-mind/store
 */

import { randomBytes } from 'node:crypto'
import { dirname, join } from 'node:path'

import { openDatabase } from './db.js'
import { PERSON_SCOPE_KEY, SCOPE_PERSON, SCOPE_PROJECT } from './scope.js'
import { detectSecret } from './secrets.js'
import { createRawMethods } from './store-raw.js'
import { tryLoadVectorExtension } from './vec-ext.js'

/** Speaker roles stored on verbatim raw rows. */
export const ROLE_USER = 'user'
export const ROLE_ASSISTANT = 'assistant'

/** How many verbatim rows a read returns when the caller passes no limit. */
export const DEFAULT_RAW_LIST_LIMIT = 20

/** Prefix + 12 hex characters for verbatim raw ids. */
export const RAW_ID_PATTERN = /^r_[0-9a-f]{12}$/

/** How many rows the activity stream keeps; older ones are pruned on insert. */
export const ACTIVITY_MAX_ROWS = 50

/** How many rows `listActivity` returns when the caller passes no limit. */
export const DEFAULT_ACTIVITY_LIST_LIMIT = 30

/** How many prepared statements stay cached; variable-length `IN (...)` SQL would grow forever. */
const STMT_CACHE_MAX = 256

const NOT_DELETED = 'deleted_at IS NULL'
const LIVE_FILTER = 'deleted_at IS NULL AND retired_at IS NULL'

const ACTIVITY_COLUMNS =
	'id, ts, actor, kind, title, subtitle, target, detail_json AS detailJson, reverted'

const RAW_COLUMNS =
	'id, text, session_id AS sessionId, seq, ts, scope_kind AS scopeKind, scope_key AS scopeKey, topic_key AS topicKey, role, deleted_at AS deletedAt, retired_at AS retiredAt'

const RAW_COLUMNS_QUALIFIED =
	'raw.id AS id, raw.text AS text, raw.session_id AS sessionId, raw.seq AS seq, raw.ts AS ts, raw.scope_kind AS scopeKind, raw.scope_key AS scopeKey, raw.topic_key AS topicKey, raw.role AS role, raw.deleted_at AS deletedAt, raw.retired_at AS retiredAt'

const MAX_VECTOR_SCAN = 2000

const FORGET_HANDLE_VERSION = 1

export class SecretRefusedError extends Error {
	constructor(match) {
		// `detectSecret` answers with the rule label itself; older callers pass `{ rule }`.
		const rule = typeof match === 'string' && match !== '' ? match : (match?.rule ?? '未知规则')
		super('refused to store text matching secret rule: ' + rule)
		this.name = 'SecretRefusedError'
		this.rule = rule
	}
}

function assertNoSecret(text) {
	const match = detectSecret(text)
	if (match !== null) throw new SecretRefusedError(match)
}

function mintRawId() {
	return 'r_' + randomBytes(6).toString('hex')
}

function parseActivityDetail(raw) {
	if (typeof raw !== 'string' || raw === '') return {}
	try {
		const parsed = JSON.parse(raw)
		return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed : {}
	} catch {
		return {}
	}
}

function activityRowOf(row) {
	return {
		id: Number(row.id),
		ts: row.ts,
		actor: row.actor,
		kind: row.kind,
		title: row.title,
		subtitle: row.subtitle,
		target: row.target,
		detail: parseActivityDetail(row.detailJson),
		reverted: row.reverted === 1,
	}
}

function likePattern(keyword) {
	return '%' + keyword.replace(/[\\%_]/g, '\\$&') + '%'
}

export function tierFilter(scope) {
	if (scope === undefined || scope === null) return { sql: '', args: [] }
	if (scope.kind === SCOPE_PROJECT) {
		return { sql: ' AND scope_kind = ? AND scope_key = ?', args: [SCOPE_PROJECT, scope.key] }
	}
	if (scope.kind === SCOPE_PERSON) {
		return { sql: ' AND scope_kind = ? AND scope_key = ?', args: [SCOPE_PERSON, PERSON_SCOPE_KEY] }
	}
	return { sql: '', args: [] }
}

/**
 * Inclusive tier filter: when `scope.kind === 'project'`, matches both
 * project-scoped rows (`scope_kind = 'project' AND scope_key = ?`) AND
 * person-scoped global rows (`scope_kind = 'person'`), while strictly
 * isolating every other project.
 *
 * @param scope - `{ kind, key }` or undefined/null.
 * @returns `{ sql: string, args: unknown[] }`.
 */
export function tierFilterInclusive(scope) {
	if (scope === undefined || scope === null) return { sql: '', args: [] }
	if (scope.kind === SCOPE_PROJECT) {
		return {
			sql: ' AND ((scope_kind = ? AND scope_key = ?) OR scope_kind = ?)',
			args: [SCOPE_PROJECT, scope.key, SCOPE_PERSON],
		}
	}
	if (scope.kind === SCOPE_PERSON) {
		return { sql: ' AND scope_kind = ? AND scope_key = ?', args: [SCOPE_PERSON, PERSON_SCOPE_KEY] }
	}
	return { sql: '', args: [] }
}

function encodeVector(vector) {
	if (!ArrayBuffer.isView(vector) && !Array.isArray(vector)) return null
	if (vector.length === 0) return null
	const floats = vector instanceof Float32Array ? vector : Float32Array.from(vector)
	return new Uint8Array(floats.buffer, floats.byteOffset, floats.byteLength)
}

function decodeVector(blob) {
	if (!ArrayBuffer.isView(blob) || blob.byteLength === 0 || blob.byteLength % 4 !== 0) return null
	const copy = new Uint8Array(blob.byteLength)
	copy.set(new Uint8Array(blob.buffer, blob.byteOffset, blob.byteLength))
	return new Float32Array(copy.buffer)
}

function encodeForgetHandle(receipt) {
	const payload = {
		v: FORGET_HANDLE_VERSION,
		at: receipt.at,
		raws: (receipt.raws ?? []).map((row) => row.id),
	}
	return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
}

function decodeForgetHandle(handle) {
	if (typeof handle !== 'string' || handle.length === 0) return null
	let parsed
	try {
		parsed = JSON.parse(Buffer.from(handle, 'base64url').toString('utf8'))
	} catch {
		return null
	}
	if (
		typeof parsed !== 'object' ||
		parsed === null ||
		parsed.v !== FORGET_HANDLE_VERSION ||
		!Number.isFinite(parsed.at) ||
		!Array.isArray(parsed.raws)
	) {
		return null
	}
	return {
		at: parsed.at,
		rawIds: parsed.raws.filter((id) => typeof id === 'string' && id.length > 0),
	}
}

/**
 * Open the verbatim raw store at `dbPath`.
 *
 * @param dbPath - path to `mind.db`.
 * @param options - `{ now?: () => number }`.
 */
export function openStore(dbPath, options = {}) {
	const now = typeof options.now === 'function' ? options.now : () => Date.now()
	const db = openDatabase(dbPath)
	const vecReady = tryLoadVectorExtension(db)

	const stmtCache = new Map()
	const prepare = (sql) => {
		let stmt = stmtCache.get(sql)
		if (stmt !== undefined) {
			// Map keeps insertion order, so re-inserting refreshes recency.
			stmtCache.delete(sql)
			stmtCache.set(sql, stmt)
			return stmt
		}
		stmt = db.prepare(sql)
		stmtCache.set(sql, stmt)
		while (stmtCache.size > STMT_CACHE_MAX) {
			const oldest = stmtCache.keys().next().value
			if (oldest === undefined) break
			stmtCache.delete(oldest)
		}
		return stmt
	}

	let txDepth = 0
	const inTransaction = (body) => {
		const outer = txDepth === 0
		const sp = 'sp_' + txDepth
		txDepth += 1
		db.exec(outer ? 'BEGIN IMMEDIATE' : 'SAVEPOINT ' + sp)
		try {
			const value = body()
			db.exec(outer ? 'COMMIT' : 'RELEASE SAVEPOINT ' + sp)
			return value
		} catch (error) {
			try {
				db.exec(outer ? 'ROLLBACK' : 'ROLLBACK TO SAVEPOINT ' + sp + '; RELEASE SAVEPOINT ' + sp)
			} catch {
				// Best-effort rollback.
			}
			throw error
		} finally {
			txDepth -= 1
		}
	}

	let lastForgetAt = 0
	const nextForgetStamp = () => {
		const stamp = Math.max(now(), lastForgetAt + 1)
		lastForgetAt = stamp
		return stamp
	}

	const rawMethods = createRawMethods({
		db,
		prepare,
		now,
		inTransaction,
		vecReady,
		DEFAULT_RAW_LIST_LIMIT,
		assertNoSecret,
		RAW_COLUMNS,
		RAW_COLUMNS_QUALIFIED,
		NOT_DELETED,
		LIVE_FILTER,
		MAX_VECTOR_SCAN,
		tierFilter,
		tierFilterInclusive,
		encodeVector,
		decodeVector,
		mintRawId,
		likePattern,
		// The quantized index snapshot sits beside the database; an in-memory
		// database has no directory to sit in and nothing to survive a restart.
		cachePath: dbPath === ':memory:' || dbPath === '' ? null : join(dirname(dbPath), 'mind.vec.bin'),
	})

	function forgetRaw(id) {
		const at = nextForgetStamp()
		const receipt = { at, memory: null, raws: [] }
		let handle = null
		const removed = inTransaction(() => {
			if (!rawMethods.softDeleteRaw(id, at)) return false
			receipt.raws = [{ id, deletedAt: at, wasDeleted: false }]
			handle = encodeForgetHandle(receipt)
			return true
		})
		if (!removed) return null
		return { at, memory: null, raws: receipt.raws, handle }
	}

	function undoForget(handle) {
		const parsed = decodeForgetHandle(handle)
		if (parsed === null) return null
		const restored = { memory: false, raws: [] }
		const already = { memory: false, raws: [] }
		const failed = []
		inTransaction(() => {
			for (const rawId of parsed.rawIds) {
				const row = prepare('SELECT deleted_at FROM raw WHERE id = ?').get(rawId)
				if (row === undefined) failed.push({ kind: 'raw', id: rawId, reason: 'missing' })
				else if (row.deleted_at === null) already.raws.push(rawId)
				else if (row.deleted_at !== parsed.at) failed.push({ kind: 'raw', id: rawId, reason: 'other_deletion' })
				else if (rawMethods.restoreRaw(rawId, { at: parsed.at })) restored.raws.push(rawId)
				else failed.push({ kind: 'raw', id: rawId, reason: 'not_restored' })
			}
		})
		return { at: parsed.at, memoryId: null, restored, already, failed, complete: failed.length === 0 }
	}

	/**
	 * Append one memory action and prune the stream back to its fixed size.
	 *
	 * @param entry - `{ ts?, actor, kind, title, subtitle, target, detail }`.
	 * @returns the new row's id.
	 */
	function recordActivity(entry) {
		const ts = Number.isFinite(entry?.ts) ? entry.ts : now()
		const detail = entry?.detail
		const detailJson = detail === undefined || detail === null ? null : JSON.stringify(detail)
		const info = prepare(
			`INSERT INTO activity (ts, actor, kind, title, subtitle, target, detail_json, reverted)
			VALUES (?, ?, ?, ?, ?, ?, ?, 0)`,
		).run(
			ts,
			entry?.actor ?? '',
			entry?.kind ?? '',
			entry?.title ?? '',
			entry?.subtitle ?? '',
			entry?.target ?? '',
			detailJson,
		)
		prepare(
			'DELETE FROM activity WHERE id NOT IN (SELECT id FROM activity ORDER BY ts DESC, id DESC LIMIT ?)',
		).run(ACTIVITY_MAX_ROWS)
		return Number(info.lastInsertRowid)
	}

	/**
	 * Read the newest memory actions, newest first.
	 *
	 * @param options - `{ limit?: number }`.
	 * @returns rows with `detail` already parsed.
	 */
	function listActivity(options = {}) {
		const raw = Number(options?.limit)
		const limit =
			Number.isInteger(raw) && raw > 0
				? Math.min(raw, ACTIVITY_MAX_ROWS)
				: DEFAULT_ACTIVITY_LIST_LIMIT
		return prepare(
			'SELECT ' + ACTIVITY_COLUMNS + ' FROM activity ORDER BY ts DESC, id DESC LIMIT ?',
		)
			.all(limit)
			.map(activityRowOf)
	}

	/** One activity row by id, or null. */
	function getActivity(id) {
		if (!Number.isInteger(id)) return null
		const row = prepare('SELECT ' + ACTIVITY_COLUMNS + ' FROM activity WHERE id = ?').get(id)
		return row === undefined ? null : activityRowOf(row)
	}

	/** Stamp one activity row as reverted; false when no such row exists. */
	function markActivityReverted(id) {
		if (!Number.isInteger(id)) return false
		const info = prepare('UPDATE activity SET reverted = 1 WHERE id = ?').run(id)
		return Number(info.changes) > 0
	}

	return {
		path: dbPath,
		db,
		...rawMethods,
		forgetRaw,
		undoForget,
		recordActivity,
		listActivity,
		getActivity,
		markActivityReverted,
		withTransaction: inTransaction,
		stmtCacheSize: () => stmtCache.size,
		close: () => {
			// The index snapshot is a cache: failing to write it costs the next cold
			// start a rebuild, and must never stop the database from closing.
			try {
				rawMethods.flushVecCache()
			} catch {
				// Best-effort flush.
			}
			stmtCache.clear()
			db.close()
		},
	}
}

export default openStore
