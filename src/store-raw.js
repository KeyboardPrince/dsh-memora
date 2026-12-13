import { SCOPE_PERSON, PERSON_SCOPE_KEY } from './scope.js'
import { isJunkRaw, normalizeAck } from './noise.js'
import { containsInjectedBlock, stripInjectedBlocks } from './echo.js'
import { cosineSimilarity } from './vector.js'
import { COSINE_DISTANCE_SQL } from './vec-ext.js'
import { buildSegmentedQuery, tokenizeForIndex } from './tokenize.js'
import { createFlatVectorIndex } from './vec-index.js'
import { CHUNK_TRIGGER_CHARS, chunkText } from './chunk.js'
import { createGraphMethods } from './graph.js'

const NO_CLOCK = -1
const ECHO_WATERMARK_KEY = 'echo_checked_rowid_v2'
const FTS_SEG_WATERMARK_KEY = 'fts_seg_v1_rowid'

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
	if (typeof options.role === 'string' && options.role !== '') {
		sql += ' AND ' + prefix + 'role = ?'
		args.push(options.role)
	}
	return { sql, args }
}

export function createRawMethods({ db, prepare = (sql) => db.prepare(sql), now, inTransaction, vecReady, DEFAULT_RAW_LIST_LIMIT, assertNoSecret, RAW_COLUMNS, RAW_COLUMNS_QUALIFIED, NOT_DELETED, MAX_VECTOR_SCAN, tierFilter, encodeVector, decodeVector, mintRawId, likePattern, cachePath = null }) {
	const vecIndex = createFlatVectorIndex(db, { cachePath })
	const graphMethods = createGraphMethods({ db, prepare, now, inTransaction, assertNoSecret, tierFilter })
	let ftsSegSyncedRowid = -1
	// The trigram index is retired on the open path and a retired index is never
	// created here, so this is read once: retrieval must not run DDL, and a leg
	// whose table is gone answers with nothing instead.
	const hasTrigramFts = Boolean(
		db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'raw_fts'").get(),
	)
	// The partial index over the embedded live rows is created by the schema, so
	// this is read once too: forcing `INDEXED BY` on a file that does not have it
	// would be an error rather than a slower plan.
	const hasEmbeddedPartialIndex = Boolean(
		db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_raw_embedded'").get(),
	)

	function getMetaInt(key) {
		const row = prepare('SELECT value FROM meta WHERE key = ?').get(key)
		if (!row) return 0
		const parsed = Number.parseInt(String(row.value), 10)
		return Number.isFinite(parsed) ? parsed : 0
	}

	function setMetaInt(key, value) {
		prepare(
			'INSERT INTO meta (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
		).run(key, String(value), now())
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
		const rows = prepare('SELECT rowid, text FROM raw WHERE rowid > ?').all(ftsSegSyncedRowid)
		if (rows.length > 0) {
			const delStmt = prepare('DELETE FROM raw_fts_seg WHERE rowid = ?')
			const insStmt = prepare('INSERT INTO raw_fts_seg (rowid, tokens) VALUES (?, ?)')
			inTransaction(() => {
				for (const row of rows) {
					const tokens = tokenizeForIndex(row.text)
					delStmt.run(row.rowid)
					if (tokens !== '') insStmt.run(row.rowid, tokens)
				}
				setMetaInt(FTS_SEG_WATERMARK_KEY, maxId)
			})
		} else {
			setMetaInt(FTS_SEG_WATERMARK_KEY, maxId)
		}
		ftsSegSyncedRowid = maxId
		return rows.length
	}

	/**
	 * Write one verbatim fragment.
	 *
	 * The FTS5 trigram index is maintained by triggers on `raw`, while
	 * `raw_fts_seg` (CJK bi-gram + Intl.Segmenter + code tokens) is kept in
	 * sync here so every search hits an inverted index without LIKE scans.
	 *
	 * @param input - `text` is required; `id` is minted when absent.
	 * @returns the stored row's id.
	 * @throws {SecretRefusedError} when the text looks like a credential.
	 */
	function syncChunksForRaw(rawId, text) {
		prepare('DELETE FROM raw_chunk WHERE raw_id = ?').run(rawId)
		if (typeof text !== 'string' || text.length <= CHUNK_TRIGGER_CHARS) return 0
		const chunks = chunkText(text)
		if (chunks.length <= 1) return 0
		const stmt = prepare(
			'INSERT INTO raw_chunk (id, raw_id, chunk_index, text, embedding) VALUES (?, ?, ?, ?, NULL)',
		)
		for (let idx = 0; idx < chunks.length; idx += 1) {
			stmt.run(rawId + '_c' + idx, rawId, idx, chunks[idx])
		}
		return chunks.length
	}

	function insertRaw(input) {
		const text = input?.text
		if (typeof text !== 'string' || text === '') {
			throw new TypeError('a raw fragment needs non-empty text')
		}
		assertNoSecret(text)
		ensureWatermarkLoaded()
		const id = input.id ?? mintRawId()
		const info = prepare(
			`INSERT INTO raw (id, text, session_id, seq, ts, scope_kind, scope_key, topic_key, embedding, role)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
		).run(
			id,
			text,
			input.sessionId ?? null,
			input.seq ?? null,
			input.ts ?? now(),
			input.scopeKind ?? SCOPE_PERSON,
			input.scopeKey ?? PERSON_SCOPE_KEY,
			input.topicKey ?? null,
			input.role ?? null,
		)
		const rowid = Number(info.lastInsertRowid)
		const tokens = tokenizeForIndex(text)
		if (tokens !== '') {
			prepare('INSERT INTO raw_fts_seg (rowid, tokens) VALUES (?, ?)').run(rowid, tokens)
		}
		if (text.length > CHUNK_TRIGGER_CHARS) {
			syncChunksForRaw(id, text)
		}
		graphMethods.indexEntitiesForRef({
			refType: 'raw',
			refId: id,
			text,
			scopeKey: input.scopeKey ?? PERSON_SCOPE_KEY,
			ts: input.ts ?? now(),
		})
		if (rowid === ftsSegSyncedRowid + 1) {
			ftsSegSyncedRowid = rowid
		}
		return id
	}

	/**
	 * Insert a batch of raw fragments inside one SQLite transaction.
	 *
	 * @param items - array of raw fragment inputs.
	 * @returns `{ inserted: string[], refused: Array<{ item, error }>, failed: Array<{ item, error }> }`.
	 */
	function insertRawBatch(items) {
		const list = Array.isArray(items) ? items : []
		const inserted = []
		const refused = []
		const failed = []
		if (list.length === 0) return { inserted, refused, failed }
		inTransaction(() => {
			for (const item of list) {
				try {
					inserted.push(insertRaw(item))
				} catch (error) {
					if (error?.name === 'SecretRefusedError') refused.push({ item, error })
					else failed.push({ item, error })
				}
			}
			if (ftsSegSyncedRowid >= 0) {
				setMetaInt(FTS_SEG_WATERMARK_KEY, ftsSegSyncedRowid)
			}
		})
		return { inserted, refused, failed }
	}

	/**
	 * Read one verbatim fragment by id.
	 *
	 * @param id - the fragment id.
	 * @param options - `includeDeleted` also returns a forgotten fragment.
	 * @returns the row, or null.
	 */
	function getRaw(id, options = {}) {
		const sql =
			'SELECT ' + RAW_COLUMNS + ' FROM raw WHERE id = ?' +
			(options.includeDeleted === true ? '' : ' AND ' + NOT_DELETED)
		return prepare(sql).get(id) ?? null
	}

	/**
	 * Soft-delete one verbatim fragment.
	 *
	 * Soft for the same reason a memory is: forgetting has a rollback window,
	 * and the row is what a retrieval that already happened can be explained
	 * against. What makes a forgotten fragment stop being recalled is the
	 * `deleted_at IS NULL` filter every raw read carries.
	 *
	 * @param id - the fragment id.
	 * @param at - the deletion timestamp; defaults to now.
	 * @returns whether a live row was stamped.
	 */
	function softDeleteRaw(id, at = now()) {
		const result = prepare('UPDATE raw SET deleted_at = ? WHERE id = ? AND ' + NOT_DELETED)
			.run(at, id)
		if (result.changes > 0) {
			vecIndex.markDeleted(id)
			return true
		}
		return false
	}

	/**
	 * Soft-delete all expired (or all live, when `immediate: true`) raw rows in
	 * one single indexed SQL statement inside a transaction.
	 *
	 * @param options - `{ cutoff?: number | null, immediate?: boolean, now?: number }`.
	 * @returns array of soft-deleted raw ids.
	 */
	function softDeleteExpiredRaws(options = {}) {
		const at = Number.isFinite(options.now) ? options.now : now()
		const immediate = options.immediate === true
		const cutoff = Number.isFinite(options.cutoff) ? options.cutoff : null
		if (!immediate && cutoff === null) return []
		const rows = inTransaction(() => {
			if (immediate) {
				return prepare(
					'UPDATE raw SET deleted_at = ? WHERE ' + NOT_DELETED + ' RETURNING id',
				).all(at)
			}
			return prepare(
				'UPDATE raw SET deleted_at = ? WHERE ' + NOT_DELETED + ' AND ts IS NOT NULL AND ts <= ? RETURNING id',
			).all(at, cutoff)
		})
		const ids = rows.map((row) => row.id)
		if (ids.length > 0) vecIndex.markDeletedMany(ids)
		return ids
	}

	/**
	 * Bring one soft-deleted fragment back.
	 *
	 * Ticket 94: deletion was already soft, so this is the whole recovery — the
	 * words never left the row, only the stamp that hides them did. That is why
	 * a fragment can be recovered days later, after a restart, with no backup.
	 *
	 * @param id - the fragment id.
	 * @param options - `at` (additive) restores only a row stamped at that exact
	 *   instant. An undo passes the timestamp its own forget wrote, so a fragment
	 *   another forget deleted later is left where it is. Omitted, the door keeps
	 *   its old whole meaning: any forgotten fragment comes back.
	 * @returns whether a forgotten row was brought back.
	 */
	function restoreRaw(id, options = {}) {
		const at = options !== null && typeof options === 'object' && Number.isFinite(options.at) ? options.at : null
		const result = at === null
			? prepare('UPDATE raw SET deleted_at = NULL WHERE id = ? AND deleted_at IS NOT NULL').run(id)
			: prepare('UPDATE raw SET deleted_at = NULL WHERE id = ? AND deleted_at = ?').run(id, at)
		if (result.changes > 0) {
			vecIndex.restore(id)
			return true
		}
		return false
	}

	/**
	 * Permanently delete recycled fragments that no live memory or portrait still
	 * cites (ticket 108). The recycle bin only holds soft-deleted rows, so this is
	 * the one place words truly leave the database. Two guards keep it safe: a live
	 * fragment (deleted_at NULL) is never touched, and a deleted fragment a live
	 * memory/portrait still points at is skipped. A plain DELETE keeps the
	 * segmented index in step here, rowid by rowid.
	 *
	 * @param options - `{ olderThanMs, maxKeep, all, includeCited, now }`.
	 * @returns how many rows were removed.
	 */
	function purgeDeletedRaws(options = {}) {
		const at = Number.isFinite(options.now) ? options.now : now()
		const purgeAll = options.all === true
		const cutoff = Number.isFinite(options.olderThanMs) ? at - options.olderThanMs : null
		const maxKeep = Number.isFinite(options.maxKeep) && options.maxKeep >= 0 ? options.maxKeep : null
		const deleted = prepare('SELECT rowid, id, deleted_at FROM raw WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC, rowid DESC')
			.all()
		if (deleted.length === 0) return 0
		const doomed = []
		deleted.forEach((row, index) => {
			const expired = purgeAll || (cutoff !== null && Number.isFinite(row.deleted_at) && row.deleted_at <= cutoff)
			const overCap = maxKeep !== null && index >= maxKeep
			if (expired || overCap) doomed.push(row)
		})
		if (doomed.length === 0) return 0
		let removed = 0
		const stmt = prepare('DELETE FROM raw WHERE id = ? AND deleted_at IS NOT NULL')
		const segDel = prepare('DELETE FROM raw_fts_seg WHERE rowid = ?')
		const chunkDel = prepare('DELETE FROM raw_chunk WHERE raw_id = ?')
		const mentionDel = prepare("DELETE FROM mem_mention WHERE ref_type = 'raw' AND ref_id = ?")
		inTransaction(() => {
			for (const entry of doomed) {
				const changes = stmt.run(entry.id).changes
				if (changes > 0) {
					removed += changes
					segDel.run(entry.rowid)
					chunkDel.run(entry.id)
					mentionDel.run(entry.id)
				}
			}
		})
		vecIndex.markDeletedMany(doomed.map((entry) => entry.id))
		return removed
	}

	/**
	 * Clean the echo out of the live raw table incrementally using a persisted
	 * `rowid` watermark in `meta`, so reopening a large database is O(1) instead
	 * of scanning every historical fragment into memory.
	 *
	 * @returns `{ scanned, cleaned, removed }`.
	 */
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
		const invalidatedIds = []
		inTransaction(() => {
			for (const row of rows) {
				if (!containsInjectedBlock(row.text)) continue
				const stripped = stripInjectedBlocks(row.text)
				if (typeof stripped !== 'string') continue
				if (stripped.trim() === '') {
					if (del.run(at, row.id).changes > 0) {
						removed += 1
						invalidatedIds.push(row.id)
					}
				} else if (stripped !== row.text) {
					if (upd.run(stripped, row.id).changes > 0) {
						cleaned += 1
						invalidatedIds.push(row.id)
						indexSegmentedRow(row.rowid, stripped)
						syncChunksForRaw(row.id, stripped)
					}
				}
			}
			setMetaInt(ECHO_WATERMARK_KEY, maxId)
		})
		if (invalidatedIds.length > 0) vecIndex.markDeletedMany(invalidatedIds)
		return { scanned: rows.length, cleaned, removed }
	}

	/**
	 * Record that the person deleted one short, exact turn — ticket 106's
	 * learning signal for the auto-tidy vocabulary.
	 *
	 * Only an exact folded token is counted, and only when the caller has already
	 * decided the turn was short and the person's own (see panel.js's forget-raw).
	 * A token that reaches {@link learnedNoiseTokens}'s threshold is auto-collected
	 * from then on; one deletion is not enough, so a single 「做2」 the person
	 * happened to prune never becomes a rule.
	 *
	 * @param text - the deleted fragment's text.
	 * @returns the token's new delete count (0 for a non-learnable text).
	 */
	function recordNoiseDeletion(text) {
		const token = normalizeAck(text)
		if (token === '') return 0
		prepare(
			'INSERT INTO noise_token (token, deletes) VALUES (?, 1) ON CONFLICT(token) DO UPDATE SET deletes = deletes + 1',
		).run(token)
		const row = prepare('SELECT deletes FROM noise_token WHERE token = ?').get(token)
		return row?.deletes ?? 0
	}

	/**
	 * The tokens learned so far: those deleted at least `minDeletes` times.
	 *
	 * @param minDeletes - the threshold (default 2: more than once).
	 * @returns a Set of folded tokens to add to the auto-tidy vocabulary.
	 */
	function learnedNoiseTokens(minDeletes = 2) {
		const rows = prepare('SELECT token FROM noise_token WHERE deletes >= ?').all(minDeletes)
		return new Set(rows.map((row) => row.token))
	}

	/**
	 * Soft-delete the person's own pure-acknowledgement fragments — ticket 106.
	 *
	 * The target set is the closed {@link ./noise.js} vocabulary plus any learned
	 * token. Only `role='user'` rows are touched, only ones no live memory cites
	 * (a cited fragment is evidence and must stay), and deletion is the same soft
	 * delete the 原话 recycle bin uses, so every one is restorable. The caller
	 * decides *when* to run; this never fires from a read path.
	 *
	 * @param options - `ids` limits the sweep to those fragments; `extraTokens`
	 *   adds learned tokens; `role` defaults to `'user'`.
	 * @returns the ids that were collected.
	 */
	function tidyNoiseRaws(options = {}) {
		const role = typeof options.role === 'string' ? options.role : 'user'
		const extra = options.extraTokens instanceof Set ? options.extraTokens : new Set(Array.isArray(options.extraTokens) ? options.extraTokens : [])
		const isNoise = (text) => isJunkRaw(text) || extra.has(normalizeAck(text))
		let rows
		if (Array.isArray(options.ids) && options.ids.length > 0) {
			rows = options.ids.map((id) => getRaw(id)).filter((row) => row !== null)
		} else {
			rows = prepare('SELECT id, text, role FROM raw WHERE role = ? AND ' + NOT_DELETED).all(role)
		}
		const removed = []
		for (const row of rows) {
			if (row === null) continue
			if (row.role !== role) continue
			if (!isNoise(row.text)) continue
			if (softDeleteRaw(row.id)) removed.push(row.id)
		}
		return removed
	}
	/**
	 * One page of fragments, each with how many live memories cite it.
	 *
	 * Ticket 94's listing. Three things the older reads could not do:
	 *
	 * 1. It can see the deleted rows (`includeDeleted`), because the panel's
	 *    recycle bin is a page of this same list — a second query would be a
	 *    second definition of "which rows exist".
	 * 2. It can narrow to one speaker (`role`), because the panel opens on the
	 *    person's own words and the model's are the ones that never become a
	 *    summary.
	 * 3. It carries the citation count, so the delete notice and the list agree
	 *    without the browser making one request per row.
	 *
	 * The count comes from the page's own citation query (ticket 147-5): one pass
	 * over `memory` for the rows this page holds, instead of a join that expanded
	 * every live summary's `raw_ids` for every page.
	 *
	 * @param options - `query`, `role`, `includeDeleted`, `limit`, `offset`, or
	 *   `id` for one exact fragment regardless of deletion.
	 * @returns `{ rows, total }`; each row carries `refCount` and `trace`
	 *   (`null` for a fragment written before the trajectory tables existed).
	 */
	function listRawPage(options = {}) {
		const query = options.query
		const narrowed = typeof query === 'string' && query !== ''
		const role = typeof options.role === 'string' && options.role !== '' ? options.role : null
		const deleted = options.includeDeleted === true
		const id = typeof options.id === 'string' && options.id !== '' ? options.id : null
		// One id is an exact lookup, not a page: the caller is jumping to a
		// specific quote, so deletion and every list filter are irrelevant. The
		// row still carries the same citation count and trajectory as a page row.
		const where = id !== null ? ['raw.id = ?'] : [
			deleted ? 'raw.deleted_at IS NOT NULL' : 'raw.' + NOT_DELETED,
		]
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
		const clause = ' WHERE ' + where.join(' AND ')
		const limit = options.limit ?? DEFAULT_RAW_LIST_LIMIT
		const offset = options.offset ?? 0
		// Ticket 147-5: the reference count is computed from this page's own
		// citation query below, not from a LEFT JOIN that re-expanded every live
		// summary's raw_ids for every page. The two read the same predicate
		// (`memory.deleted_at IS NULL` over `raw_ids`), so the number is the same.
		const rows = id !== null
			? prepare('SELECT ' + RAW_COLUMNS_QUALIFIED + ' FROM raw' + clause).all(...args)
			: prepare(
					'SELECT ' + RAW_COLUMNS_QUALIFIED + ' FROM raw' + clause +
						' ORDER BY raw.ts DESC, raw.rowid DESC LIMIT ? OFFSET ?',
				)
				.all(...args, limit, offset)
		const counted = id !== null ? { total: rows.length } : prepare('SELECT COUNT(*) AS total FROM raw' + clause).get(...args)
		return {
			rows: rows.map((row) => ({ ...row, refCount: 0, citingTexts: [], trace: null })),
			total: counted?.total ?? 0,
		}
	}

	/**
	 * List verbatim fragments, newest first.
	 *
	 * @param options - `limit`; an explicit `scopeKind` / `scopeKey` narrows to one tier.
	 * @returns the rows, newest first.
	 */
	function listRaw(options = {}) {
		const scoped = typeof options.scopeKind === 'string' && options.scopeKind !== ''
		const where = NOT_DELETED + (scoped ? ' AND scope_kind = ? AND scope_key = ?' : '')
		const args = scoped ? [options.scopeKind, typeof options.scopeKey === 'string' ? options.scopeKey : ''] : []
		return prepare(
				'SELECT ' + RAW_COLUMNS + ' FROM raw WHERE ' + where +
					' ORDER BY ts DESC, rowid DESC LIMIT ?',
			)
			.all(...args, options.limit ?? DEFAULT_RAW_LIST_LIMIT)
	}

	/**
	 * Find fragments whose text contains a keyword.
	 *
	 * A substring scan, not the retrieval leg: `/memory <关键词>` is a management
	 * question and its answer has to be predictable, while the leg that feeds
	 * the prompt is ranked and deliberately is not.
	 *
	 * The query is split on whitespace into distinct words. One word is the
	 * historical substring scan; several words are an `AND` scan, so 「备份 路径」
	 * finds a row where the two words sit apart — which neither FTS5 `trigram`
	 * (no index for a 2-character Chinese word) nor a whole-string `LIKE` can do.
	 * When the `AND` scan leaves room and there are several words, the rows
	 * matching any one word are appended after the `AND` hits, never before.
	 *
	 * `scope` is the tier filter every other retrieval read carries: a project
	 * fragment from another repository must not answer this repository's query.
	 *
	 * @param options - `query` (required), `scope` (`{ kind, key }`) and `limit`.
	 * @returns the rows, newest first.
	 */
	function findRaw(options = {}) {
		const query = options.query
		if (typeof query !== 'string' || query === '') {
			throw new TypeError('findRaw needs a non-empty query')
		}
		const limit = options.limit ?? DEFAULT_RAW_LIST_LIMIT
		const tier = tierFilter(options.scope)
		const extra = extraRawFilters(options, false)
		const words = [...new Set(query.split(/\s+/).filter((word) => word !== ''))]
		if (words.length === 0) return []
		const patterns = words.map(likePattern)
		const scan = (clause) =>
			prepare(
				'SELECT ' + RAW_COLUMNS + ' FROM raw WHERE ' + NOT_DELETED + ' AND ' + clause + tier.sql + extra.sql +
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

	/**
	 * Count fragments, optionally narrowing to a keyword or to one speaker.
	 *
	 * Separate from {@link findRaw} for the same reason the memory pair is
	 * separate: the display limit must not be able to become the answer.
	 *
	 * `role` and `includeDeleted` were added for ticket 94's panel, whose
	 * headline counts the person's own live fragments. They default to the old
	 * behaviour, so every existing caller answers what it always did.
	 *
	 * @param options - `query` to narrow, `role` to one speaker, `includeDeleted`.
	 * @returns the count.
	 */
	function countRaw(options = {}) {
		const query = options.query
		const narrowed = typeof query === 'string' && query !== ''
		const role = typeof options.role === 'string' && options.role !== '' ? options.role : null
		const args = []
		let statement =
			'SELECT COUNT(*) AS total FROM raw WHERE ' +
			(options.includeDeleted === true ? 'deleted_at IS NOT NULL' : NOT_DELETED)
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

	/**
	 * The keyword leg of retrieval: FTS5 over `raw`, ranked by BM25.
	 *
	 * Three things about this query are load-bearing.
	 *
	 * 1. The match expression is built by the caller, never spliced from user
	 *    text here. FTS5 has its own query syntax — `"`, `*`, `:`, `NEAR`, `-` —
	 *    and a chat message contains all of them; an expression that reached
	 *    MATCH unquoted would be a syntax error at best and a different query at
	 *    worst.
	 *
	 * 2. `bm25()` is negated. SQLite returns it as a negative number where
	 *    smaller is more relevant (§7.3); every other score in this plugin is
	 *    "bigger is better", and one leg with the opposite convention is how a
	 *    fusion ends up ranking the worst hit first.
	 *
	 * 3. The tier filter is here rather than after the fact, because a project
	 *    fragment from another repository must not be able to fill one of the
	 *    thirty slots in this project's ranking.
	 *
	 * A forgotten fragment keeps its place in the FTS index — soft deletion is an
	 * UPDATE, and the index is an index of text — so `deleted_at IS NULL` is what
	 * actually stops it from being recalled.
	 *
	 * @param options - `match` (required FTS5 expression), `scope`, `limit`.
	 * @returns the matching rows with a `score` where bigger is better.
	 */
	function searchRawText(options = {}) {
		const match = options.match
		if (typeof match !== 'string' || match === '') {
			throw new TypeError('searchRawText needs a non-empty match expression')
		}
		if (!hasTrigramFts) return []
		const tier = tierFilter(options.scope)
		const extra = extraRawFilters(options, true)
		const sql =
			'SELECT ' + RAW_COLUMNS_QUALIFIED + ', -bm25(raw_fts) AS score' +
			' FROM raw_fts JOIN raw ON raw.rowid = raw_fts.rowid' +
			' WHERE raw_fts MATCH ? AND raw.' + NOT_DELETED + tier.sql + extra.sql +
			' ORDER BY score DESC, raw.ts DESC LIMIT ?'
		const limit = options.limit ?? DEFAULT_RAW_LIST_LIMIT
		return prepare(sql).all(match, ...tier.args, ...extra.args, limit)
	}

	/**
	 * Segmented CJK bi-gram + code-token FTS5 search with SQL-level `scope`,
	 * `since` (time window), and `role` predicate pushdown.
	 *
	 * Replaces unconditional O(N) LIKE scans for 2-character Chinese words and
	 * spaced multi-word queries while keeping AND hits strictly ahead of OR hits.
	 *
	 * @param options - `{ query, scope?, since?, role?, limit? }`.
	 * @returns `{ andHits, orHits, hasSingleCjk }`.
	 */
	function searchRawSegmented(options = {}) {
		const parsed = buildSegmentedQuery(options.query)
		if (parsed === null) return { andHits: [], orHits: [], hasSingleCjk: false }
		syncSegmentedFts()
		const tier = tierFilter(options.scope)
		const extra = extraRawFilters(options, true)
		const limit = options.limit ?? DEFAULT_RAW_LIST_LIMIT
		const sql =
			'SELECT ' + RAW_COLUMNS_QUALIFIED + ', -bm25(raw_fts_seg) AS score' +
			' FROM raw_fts_seg JOIN raw ON raw.rowid = raw_fts_seg.rowid' +
			' WHERE raw_fts_seg MATCH ? AND raw.' + NOT_DELETED + tier.sql + extra.sql +
			' ORDER BY score DESC, raw.ts DESC LIMIT ?'

		const andHits = prepare(sql).all(parsed.andMatch, ...tier.args, ...extra.args, limit)
		if (parsed.orMatch === null || andHits.length >= limit) {
			return { andHits, orHits: [], hasSingleCjk: parsed.hasSingleCjk }
		}
		const seen = new Set(andHits.map((row) => row.id))
		const orRaw = prepare(sql).all(parsed.orMatch, ...tier.args, ...extra.args, limit)
		const orHits = []
		for (const row of orRaw) {
			if (seen.has(row.id)) continue
			seen.add(row.id)
			orHits.push(row)
			if (andHits.length + orHits.length >= limit) break
		}
		return { andHits, orHits, hasSingleCjk: parsed.hasSingleCjk }
	}

	/**
	 * Write one fragment's embedding and incrementally sync the flat vector index.
	 *
	 * @param id - the fragment id.
	 * @param vector - the embedding, as numbers.
	 * @returns whether a live row was written.
	 */
	function setRawEmbedding(id, vector) {
		const bytes = encodeVector(vector)
		if (bytes === null) throw new TypeError('setRawEmbedding needs a non-empty vector')
		const changed =
			prepare('UPDATE raw SET embedding = ? WHERE id = ? AND ' + NOT_DELETED).run(bytes, id).changes > 0
		if (changed && vecIndex.stats().loaded) {
			const meta = prepare('SELECT id, ts, scope_kind AS scopeKind, scope_key AS scopeKey, role FROM raw WHERE id = ?').get(id)
			if (meta) vecIndex.upsert(meta, vector)
		}
		return changed
	}

	/**
	 * Persist a batch of embeddings in a single SQLite transaction.
	 *
	 * @param entries - array of `{ id, vector }`.
	 * @returns number of rows updated.
	 */
	function setRawEmbeddingsBatch(entries) {
		const list = Array.isArray(entries) ? entries : []
		if (list.length === 0) return 0
		const upd = prepare('UPDATE raw SET embedding = ? WHERE id = ? AND ' + NOT_DELETED)
		const metaStmt = prepare('SELECT id, ts, scope_kind AS scopeKind, scope_key AS scopeKey, role FROM raw WHERE id = ?')
		const indexLoaded = vecIndex.stats().loaded
		let written = 0
		inTransaction(() => {
			for (const entry of list) {
				const bytes = encodeVector(entry?.vector)
				if (bytes === null) continue
				if (upd.run(bytes, entry.id).changes > 0) {
					written += 1
					if (indexLoaded) {
						const meta = metaStmt.get(entry.id)
						if (meta) vecIndex.upsert(meta, entry.vector)
					}
				}
			}
		})
		return written
	}

	/**
	 * The embedded fragments this tier may retrieve, newest first, with the BLOB
	 * decoded into a vector.
	 *
	 * The whole leg is here rather than in SQL because SQLite has no cosine:
	 * §11.3 stores the vector as a BLOB and ranks it in JavaScript, which is why
	 * there is no `sqlite-vec` extension to install. Rows whose bytes are not a
	 * vector are skipped rather than ranked — a NaN would sort somewhere and be
	 * injected.
	 *
	 * @param options - `scope`, `limit`.
	 * @returns the rows, each with a `vector`.
	 */
	function listEmbeddedRaw(options = {}) {
		const tier = tierFilter(options.scope)
		const queryVector = options.similarityVector
		const queryBytes = encodeVector(queryVector)
		const useSql = vecReady && queryBytes !== null
		const rows = useSql
			? prepare(
						'SELECT ' + RAW_COLUMNS_QUALIFIED + ', raw.embedding AS blob, (1 - ' + COSINE_DISTANCE_SQL + ') AS sim FROM raw' +
							' WHERE raw.embedding IS NOT NULL AND length(raw.embedding) % 4 = 0 AND raw.' + NOT_DELETED + tier.sql +
							' ORDER BY raw.ts DESC, raw.rowid DESC LIMIT ?',
					)
					.all(queryBytes, ...tier.args, options.limit ?? MAX_VECTOR_SCAN)
			: prepare(
						'SELECT ' + RAW_COLUMNS_QUALIFIED + ', raw.embedding AS blob FROM raw' +
							' WHERE raw.embedding IS NOT NULL AND raw.' + NOT_DELETED + tier.sql +
							' ORDER BY raw.ts DESC, raw.rowid DESC LIMIT ?',
					)
					.all(...tier.args, options.limit ?? MAX_VECTOR_SCAN)
		const embedded = []
		for (const { blob, sim, ...row } of rows) {
			const vector = decodeVector(blob)
			if (vector === null) continue
			// With the extension the cosine came back from SQL (float32-rounded);
			// without it there is no similarity on the row and the caller computes
			// one the way it always has (ticket 31's degradation).
			const entry = { ...row, vector }
			if (useSql) entry.similarity = Number.isFinite(sim) ? sim : Number.NaN
			embedded.push(entry)
		}
		return embedded
	}

	/**
	 * The fragments closest to a vector, best first — ticket 31's KNN door.
	 *
	 * With sqlite-vec the ranking is `vec_distance_cosine` in C, against the
	 * stored float32 BLOB, and the corpus stays in SQLite. Without it this is
	 * the same brute force {@link listEmbeddedRaw} feeds the fusion, in the same
	 * order, so the answer does not depend on whether the extension is present.
	 * Rows without a vector are skipped rather than ranked, exactly as before.
	 *
	 * @param options - `vector` (required), `scope`, `topK`.
	 * @returns the rows, each with `vector` and `similarity`, best first.
	 */
	function searchRawByVector(options = {}) {
		const vector = options.vector
		if (!ArrayBuffer.isView(vector) && !Array.isArray(vector)) return []
		const topK = options.topK ?? DEFAULT_RAW_LIST_LIMIT
		const includeVector = options.includeVector === true

		// Primary fast path: contiguous in-memory flat vector index covering 100%
		// of live embedded rows (no 2000-row cliff), with native scope/since/role
		// pre-filtering and zero per-query SQLite BLOB scans.
		const ranked = vecIndex.search({
			vector,
			scope: options.scope,
			since: options.since,
			role: options.role,
			topK,
			minSimilarity: options.minSimilarity,
		})
		if (ranked !== null) {
			if (ranked.length === 0) return []
			const ids = ranked.map((hit) => hit.id)
			const cols = includeVector ? RAW_COLUMNS + ', embedding AS blob' : RAW_COLUMNS
			const fetched = prepare(
				'SELECT ' + cols + ' FROM raw WHERE id IN (SELECT value FROM json_each(?)) AND ' + NOT_DELETED,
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
			return out
		}

		// Fallback for mixed-dimension edge cases.
		const tier = tierFilter(options.scope)
		const extra = extraRawFilters(options, true)
		const bytes = encodeVector(vector)
		if (vecReady && bytes !== null) {
			const rows = prepare(
					'SELECT ' + RAW_COLUMNS_QUALIFIED + ', (1 - ' + COSINE_DISTANCE_SQL + ') AS sim FROM raw' +
						' WHERE raw.embedding IS NOT NULL AND length(raw.embedding) = ? AND raw.' + NOT_DELETED + tier.sql + extra.sql +
						' ORDER BY sim DESC, raw.ts DESC, raw.rowid DESC LIMIT ?',
				)
				.all(bytes, bytes.byteLength, ...tier.args, ...extra.args, topK)
			return rows
				.filter(({ sim }) => Number.isFinite(sim))
				.map(({ sim, ...row }) => ({ ...row, similarity: sim }))
		}
		const scored = []
		for (const row of listEmbeddedRaw({ scope: options.scope })) {
			if (Number.isFinite(options.since) && !(Number.isFinite(row.ts) && row.ts >= options.since)) continue
			if (typeof options.role === 'string' && options.role !== '' && row.role !== options.role) continue
			const similarity = cosineSimilarity(vector, row.vector)
			if (!Number.isFinite(similarity)) continue
			scored.push({ ...row, similarity })
		}
		scored.sort(
			(left, right) =>
				right.similarity - left.similarity ||
				(right.ts ?? 0) - (left.ts ?? 0) ||
				((options.stableTieBreak ?? true)
					? stableRowTie(left, right, options)
					: (left.id < right.id ? 1 : left.id > right.id ? -1 : 0)),
		)
		return scored.slice(0, topK)
	}

	/**
	 * The fragments that have no embedding yet, newest first.
	 *
	 * The vector leg can only rank what has been embedded, and embedding happens
	 * in a subprocess that may not have been ready when a turn was written down
	 * (a first run downloads the model; a missing one never loads at all). This
	 * is the query that closes that gap: whatever the backfill reads here, it
	 * embeds and writes back, so a fragment is not permanently invisible to
	 * semantic recall because of when it happened to be written.
	 *
	 * Deliberately not filtered by tier: an embedding is a property of the text,
	 * and the tier filter belongs to the read that ranks them.
	 *
	 * A fragment that was sliced into `raw_chunk` rows is embedded chunk by chunk
	 * and never as a whole: the chunks carry the vectors, the parent stays
	 * recallable through them, and embedding the 1,200-char original as well
	 * would spend a second pass of the model on text the chunks already cover.
	 * Fragments written before chunks existed keep the whole-text vector they
	 * have.
	 *
	 * @param options - `limit`.
	 * @returns the rows, newest first.
	 */
	function listRawWithoutEmbedding(options = {}) {
		return prepare(
				'SELECT ' + RAW_COLUMNS + ' FROM raw' +
					' WHERE embedding IS NULL AND ' + NOT_DELETED +
					' AND NOT EXISTS (SELECT 1 FROM raw_chunk rc WHERE rc.raw_id = raw.id)' +
					' ORDER BY ts DESC, rowid DESC LIMIT ?',
			)
			.all(options.limit ?? DEFAULT_RAW_LIST_LIMIT)
	}

	/** List unembedded semantic chunks belonging to live long raw fragments. */
	function listRawChunksWithoutEmbedding(options = {}) {
		return prepare(
				'SELECT rc.id AS id, rc.raw_id AS rawId, rc.chunk_index AS chunkIndex, rc.text AS text' +
					' FROM raw_chunk rc JOIN raw r ON r.id = rc.raw_id' +
					' WHERE rc.embedding IS NULL AND r.' + NOT_DELETED +
					' ORDER BY r.ts DESC, rc.chunk_index ASC LIMIT ?',
			)
			.all(options.limit ?? DEFAULT_RAW_LIST_LIMIT)
	}

	/** Persist a batch of semantic chunk embeddings in one transaction. */
	function setRawChunkEmbeddingsBatch(entries) {
		const list = Array.isArray(entries) ? entries : []
		if (list.length === 0) return 0
		const upd = prepare('UPDATE raw_chunk SET embedding = ? WHERE id = ?')
		const metaStmt = prepare(
			'SELECT rc.id AS chunkId, r.id AS id, r.ts AS ts, r.scope_kind AS scopeKind, r.scope_key AS scopeKey, r.role AS role' +
				' FROM raw_chunk rc JOIN raw r ON r.id = rc.raw_id WHERE rc.id = ? AND r.' + NOT_DELETED,
		)
		const indexLoaded = vecIndex.stats().loaded
		let written = 0
		inTransaction(() => {
			for (const entry of list) {
				const bytes = encodeVector(entry?.vector)
				if (bytes === null) continue
				if (upd.run(bytes, entry.id).changes > 0) {
					written += 1
					if (indexLoaded) {
						const meta = metaStmt.get(entry.id)
						if (meta) vecIndex.upsert(meta, entry.vector, meta.chunkId)
					}
				}
			}
		})
		return written
	}

	/** List semantic chunks stored for one parent raw fragment. */
	function listRawChunks(rawId) {
		if (typeof rawId !== 'string' || rawId === '') return []
		return prepare(
			'SELECT id, raw_id AS rawId, chunk_index AS chunkIndex, text, (embedding IS NOT NULL) AS hasEmbedding FROM raw_chunk WHERE raw_id = ? ORDER BY chunk_index ASC',
		).all(rawId)
	}

	/**
	 * Persist one zero-LLM structured engineering action digest (`tool_digest`)
	 * and index it in `tool_digest_fts`.
	 */
	function insertToolDigest(input) {
		const summary = typeof input?.summary === 'string' ? input.summary.trim() : ''
		if (summary === '') return null
		assertNoSecret(summary)
		const id = input.id ?? 'd_' + mintRawId().slice(2)
		const entities = Array.isArray(input.entities) ? input.entities.filter((e) => typeof e === 'string' && e !== '') : []
		const info = prepare(
			`INSERT INTO tool_digest (id, session_id, seq, ts, scope_kind, scope_key, summary, entities)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		).run(
			id,
			input.sessionId ?? null,
			Number.isFinite(input.seq) ? input.seq : null,
			Number.isFinite(input.ts) ? input.ts : now(),
			input.scopeKind ?? SCOPE_PERSON,
			input.scopeKey ?? PERSON_SCOPE_KEY,
			summary,
			JSON.stringify(entities),
		)
		const tokens = tokenizeForIndex(summary + ' ' + entities.join(' '))
		if (tokens !== '') {
			prepare('INSERT INTO tool_digest_fts (rowid, tokens) VALUES (?, ?)').run(Number(info.lastInsertRowid), tokens)
		}
		graphMethods.indexEntitiesForRef({
			refType: 'digest',
			refId: id,
			text: summary,
			scopeKey: input.scopeKey ?? PERSON_SCOPE_KEY,
			ts: Number.isFinite(input.ts) ? input.ts : now(),
			extraEntities: entities,
		})
		return id
	}

	/**
	 * Fetch live raw rows for an explicit list of ids, applying optional scope/since/role filters.
	 */
	function getRawsByIds(ids, options = {}) {
		const clean = Array.isArray(ids) ? [...new Set(ids.filter((id) => typeof id === 'string' && id !== ''))] : []
		if (clean.length === 0) return []
		const tier = tierFilter(options.scope)
		const extra = extraRawFilters(options, false)
		return prepare(
			'SELECT ' + RAW_COLUMNS + ' FROM raw WHERE id IN (SELECT value FROM json_each(?)) AND ' + NOT_DELETED + tier.sql + extra.sql,
		).all(JSON.stringify(clean), ...tier.args, ...extra.args)
	}

	/**
	 * Search zero-LLM engineering action digests by segmented FTS5 with SQL
	 * `scope` and `since` pre-filtering.
	 */
	function searchToolDigests(options = {}) {
		const parsed = buildSegmentedQuery(options.query)
		if (parsed === null) return []
		const tier = tierFilter(options.scope)
		const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : 4
		let extraSql = ''
		const extraArgs = []
		if (Number.isFinite(options.since)) {
			extraSql += ' AND td.ts >= ?'
			extraArgs.push(options.since)
		}
		const sql =
			'SELECT td.id, td.session_id AS sessionId, td.seq, td.ts, td.scope_kind AS scopeKind, td.scope_key AS scopeKey, td.summary, td.entities, -bm25(tool_digest_fts) AS score' +
			' FROM tool_digest_fts JOIN tool_digest td ON td.rowid = tool_digest_fts.rowid' +
			' WHERE tool_digest_fts MATCH ?' + tier.sql.replaceAll('scope_', 'td.scope_') + extraSql +
			' ORDER BY score DESC, td.ts DESC LIMIT ?'
		const decode = (row) => {
			let entities = []
			try {
				const p = JSON.parse(row.entities ?? '[]')
				if (Array.isArray(p)) entities = p
			} catch {
				entities = []
			}
			return {
				id: row.id,
				sessionId: row.sessionId,
				seq: row.seq,
				ts: row.ts,
				scopeKind: row.scopeKind,
				scopeKey: row.scopeKey,
				summary: row.summary,
				entities,
			}
		}
		const andHits = prepare(sql).all(parsed.andMatch, ...tier.args, ...extraArgs, limit).map(decode)
		if (parsed.orMatch === null || andHits.length >= limit) return andHits
		const seen = new Set(andHits.map((r) => r.id))
		const orHits = prepare(sql).all(parsed.orMatch, ...tier.args, ...extraArgs, limit).map(decode)
		for (const row of orHits) {
			if (seen.has(row.id)) continue
			seen.add(row.id)
			andHits.push(row)
			if (andHits.length >= limit) break
		}
		return andHits
	}

	/**
	 * List or search engineering action digests for the workbench Quotes/Digests explorer.
	 */
	function listToolDigests(options = {}) {
		const query = typeof options.query === 'string' ? options.query.trim() : ''
		const limit = Number.isInteger(options.limit) && options.limit > 0 ? Math.min(options.limit, 200) : 50
		const offset = Number.isInteger(options.offset) && options.offset >= 0 ? options.offset : 0
		if (query !== '') {
			const pool = Math.min(Math.max(offset + limit, 80), 400)
			const hits = searchToolDigests({
				query,
				scope: options.scope,
				since: options.since,
				limit: pool,
			})
			return {
				rows: hits.slice(offset, offset + limit),
				total: hits.length,
			}
		}
		const tier = tierFilter(options.scope)
		const where = ['1=1']
		const args = []
		if (tier.sql !== '') {
			where.push(tier.sql.replace(/^\s*AND\s+/i, ''))
			args.push(...tier.args)
		}
		if (Number.isFinite(options.since)) {
			where.push('ts >= ?')
			args.push(options.since)
		}
		const clause = ' WHERE ' + where.join(' AND ')
		const rows = prepare(
			'SELECT id, session_id AS sessionId, seq, ts, scope_kind AS scopeKind, scope_key AS scopeKey, summary, entities FROM tool_digest' +
				clause +
				' ORDER BY ts DESC, rowid DESC LIMIT ? OFFSET ?',
		)
			.all(...args, limit, offset)
			.map((row) => {
				let entities = []
				try {
					const parsed = JSON.parse(row.entities ?? '[]')
					if (Array.isArray(parsed)) entities = parsed
				} catch {
					entities = []
				}
				return {
					id: row.id,
					sessionId: row.sessionId,
					seq: row.seq,
					ts: row.ts,
					scopeKind: row.scopeKind,
					scopeKey: row.scopeKey,
					summary: row.summary,
					entities,
				}
			})
		const counted = prepare('SELECT COUNT(*) AS total FROM tool_digest' + clause).get(...args)
		return { rows, total: Number(counted?.total ?? 0) }
	}

	/**
	 * Lightweight index health counters for the workbench Settings overview.
	 *
	 * The two `raw` counters have to describe one instant: read separately, a
	 * backfill writing a vector or a delete landing in between makes the overview
	 * show more embedded fragments than fragments. A deferred transaction pins the
	 * WAL snapshot and takes no write lock, so they agree without blocking a
	 * writer. The embedded count is forced through `idx_raw_embedded`, which
	 * answers it from the index entries alone — counting never pulls the 2KB
	 * embedding BLOBs it is counting.
	 */
	function getEngineStats() {
		const outer = !db.isTransaction
		if (outer) db.exec('BEGIN DEFERRED')
		try {
			const raws = prepare('SELECT COUNT(*) AS c FROM raw WHERE ' + NOT_DELETED).get()
			const embedded = prepare(
				hasEmbeddedPartialIndex
					? 'SELECT COUNT(*) AS c FROM raw INDEXED BY idx_raw_embedded WHERE embedding IS NOT NULL AND ' + NOT_DELETED
					: 'SELECT COUNT(*) AS c FROM raw WHERE embedding IS NOT NULL AND ' + NOT_DELETED,
			).get()
			const c = prepare('SELECT COUNT(*) AS chunks FROM raw_chunk').get()
			const d = prepare('SELECT COUNT(*) AS digests FROM tool_digest').get()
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
				nodes: g.nodes,
				edges: g.edges,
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

	/**
	 * The highest sequence number already stored for a session.
	 *
	 * This is the ingest watermark. A turn end asks "what have I not written
	 * yet?" and the file answers, so re-ingesting a turn — a replayed event, a
	 * second `turn/end` for the same turn — writes nothing twice. An in-memory
	 * watermark would answer a different question after a restart: it would
	 * either re-ingest the whole session or, seeded from the live log, silently
	 * drop every turn that happened while the plugin was not loaded.
	 *
	 * Forgotten fragments count. The watermark is about what was written, not
	 * about what is still readable.
	 *
	 * @param sessionId - the session whose fragments to look at.
	 * @returns the highest stored `seq`, or null when nothing is stored yet.
	 */
	function latestRawSeq(sessionId) {
		if (typeof sessionId !== 'string' || sessionId === '') return null
		const row = prepare('SELECT MAX(seq) AS seq FROM raw WHERE session_id = ?')
			.get(sessionId)
		return row?.seq ?? null
	}

	/**
	 * The one fragment immediately before and after a row on the same session's
	 * sequence — the sentence that completes a quote pulled out of a search.
	 *
	 * A hit read alone is a fragment of a conversation: 「备份路径改成 D 盘」 answers
	 * nothing without the question it was answering. Adjacency is by `seq` inside
	 * one `session_id`, which is what a turn is, and a forgotten row is not a
	 * neighbour — it is not part of the conversation any more.
	 *
	 * @param sessionId - the hit's session.
	 * @param seq - the hit's sequence number.
	 * @returns `{ prev, next }`, either null when there is no such row.
	 */
	function getRawNeighbors(sessionId, seq) {
		if (typeof sessionId !== 'string' || sessionId === '' || !Number.isFinite(seq)) {
			return { prev: null, next: null }
		}
		const side = (clause, order) =>
			prepare(
				'SELECT ' + RAW_COLUMNS + ' FROM raw WHERE session_id = ? AND ' + NOT_DELETED +
					' AND seq ' + clause + ' ? ORDER BY seq ' + order + ' LIMIT 1',
			).get(sessionId, seq) ?? null
		return { prev: side('<', 'DESC'), next: side('>', 'ASC') }
	}

	return { insertRaw, insertRawBatch, getRaw, getRawsByIds, softDeleteRaw, softDeleteExpiredRaws, restoreRaw, purgeDeletedRaws, stripEchoRaws, recordNoiseDeletion, learnedNoiseTokens, tidyNoiseRaws, listRawPage, listRaw, findRaw, countRaw, searchRawText, hasTrigramFts: () => hasTrigramFts, searchRawSegmented, syncSegmentedFts, setRawEmbedding, setRawEmbeddingsBatch, listEmbeddedRaw, searchRawByVector, listRawWithoutEmbedding, listRawChunksWithoutEmbedding, setRawChunkEmbeddingsBatch, listRawChunks, insertToolDigest, searchToolDigests, listToolDigests, getEngineStats, flushVecCache: () => vecIndex.flushCache(), vecIndexStats: () => vecIndex.stats(), ...graphMethods, latestRawSeq, getRawNeighbors }
}
