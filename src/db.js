/**
 * The memory database file: schema creation for `~/.dsh/soul/soul.db`.
 *
 * Four facts shape this file.
 *
 * 1. Opening is idempotent and self-creating. Every statement is
 *    `IF NOT EXISTS`, so the first run builds the schema and every later run
 *    is a no-op — including the run after a version that did not have
 *    `scope_change`, which simply gains it.
 *
 *    Two shapes *did* change. `raw` gained `deleted_at` in M3, because §7.1
 *    says both tables are soft-deleted and must filter deleted rows out of
 *    retrieval, while its own `CREATE TABLE raw` lists no such column. It
 *    gained `role` — plus the two usage counters that ride with it — in M4,
 *    because the first real run retrieved whole assistant essays as if the
 *    person had written them, and nothing on the row said who was speaking.
 *    `memory` gained `embedding` in M5, because the near-duplicate gate has to
 *    compare a new summary against the existing ones by meaning, and the text
 *    column cannot answer that — two summaries that say one thing share few
 *    characters.
 *    A database written by an earlier version therefore needs the columns
 *    added, and {@link upgradeSchema} adds them: additive columns, guarded by
 *    a read of the table as it stands, so a row is never lost or
 *    reinterpreted. Nothing else is patched up — changing an existing column's
 *    meaning is still a schema change, not a silent repair.
 *
 * 2. The keyword leg is the segmented index `raw_fts_seg`, tokenized by
 *    `unicode61 remove_diacritics 2` over tokens this plugin builds itself
 *    (2-char Chinese words, Intl.Segmenter words, CJK bi-grams, split
 *    camelCase/snake_case code tokens). An older file also carries `raw_fts`,
 *    a `trigram` index kept in step with `raw` by three triggers; it is
 *    retired on the open path once the segmented index has caught up — see
 *    {@link tryRetireLegacyRawFts} — and a fresh file never creates it.
 *
 * 3. `raw_fts_seg` is contentless (`content=''`, `contentless_delete=1`), so
 *    the text is stored exactly once, in `raw`, and a row is removed from the
 *    index by rowid alone.
 *
 * 4. The file lives outside the session store. `ctx.storage.domain` is a
 *    JSON key-value backend with no FTS5, so a keyword leg is impossible over
 *    it; the built-in `node:sqlite` gives a real index and a real file the
 *    user can open with any SQLite client.
 *
 * @module @local/dsh-soul/db
 */

import { cpSync, existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { LEGACY_SOUL_DIR_NAME, MIND_DIR_NAME, resolveMindDir, resolveSoulHome } from './identity.js'
import { atomicProduce } from './atomic-write.js'
import { isCodeOrTableHeavy } from './chunk.js'
import { decodeVector, encodeVectorCompact, isCompactVector } from './vector-codec.js'

/** Directory holding everything this plugin owns, under the harness home. */
export const SOUL_DIR_NAME = MIND_DIR_NAME

/** The database file's name. */
export const DB_FILE_NAME = 'mind.db'

// INVARIANT: bump SCHEMA_VERSION whenever any DDL/index/trigger changes
export const SCHEMA_VERSION = 7

/** Meta key storing the active embedding model fingerprint (`modelId:dim`). */
export const EMBED_MODEL_FINGERPRINT_KEY = 'embed_model_fingerprint'

/** Meta key saying the trigram index is still waiting to be retired. */
const RAW_FTS_RETIRE_KEY = 'raw_fts_pending_retire'

/** Meta key holding how far the segmented index has caught up; store-raw.js writes it. */
const FTS_SEG_WATERMARK_KEY = 'fts_seg_v1_rowid'

/** The segmented index, kept in one place because the v3 upgrade rebuilds it. */
const RAW_FTS_SEG_SQL = `CREATE VIRTUAL TABLE IF NOT EXISTS raw_fts_seg USING fts5(
	tokens,
	content='',
	contentless_delete=1,
	tokenize='unicode61 remove_diacritics 2'
)`

/**
 * One-time lossless migration from legacy `<home>/soul/` to `<home>/mind/`.
 *
 * Runs only when `<home>/mind` does not exist yet and `<home>/soul` is a
 * directory. Copies everything recursively so `<home>/soul` stays untouched as
 * a backup, and renames `soul.db` (+ `-wal` / `-shm`) inside `<home>/mind` to
 * `mind.db`. Never throws.
 *
 * @param home - optional harness home override.
 * @returns `{ migrated: boolean, from: string, to: string }`.
 */
export function migrateLegacySoulDir(home) {
	const base = resolve(home ?? resolveSoulHome())
	const from = join(base, LEGACY_SOUL_DIR_NAME)
	const to = join(base, MIND_DIR_NAME)
	try {
		if (existsSync(to)) return { migrated: false, from, to }
		if (!existsSync(from) || !statSync(from).isDirectory()) return { migrated: false, from, to }
		cpSync(from, to, { recursive: true, errorOnExist: false })
		for (const suffix of ['', '-wal', '-shm']) {
			const oldDb = join(to, 'soul.db' + suffix)
			const newDb = join(to, 'mind.db' + suffix)
			if (existsSync(oldDb) && !existsSync(newDb)) {
				renameSync(oldDb, newDb)
			}
		}
		return { migrated: true, from, to }
	} catch {
		return { migrated: false, from, to }
	}
}

/**
 * The schema, one statement per entry.
 *
 * Only the tables the plugin still reads or writes are created. An older file
 * that already carries the retired tables keeps them: opening is additive, and
 * {@link upgradeSchema} still brings their columns up to date, so nothing an
 * earlier version wrote is dropped or reinterpreted.
 */
export const SCHEMA_STATEMENTS = [
	`CREATE TABLE IF NOT EXISTS raw (
		id TEXT PRIMARY KEY,
		text TEXT,
		session_id TEXT,
		seq INTEGER,
		ts INTEGER,
		scope_kind TEXT,
		scope_key TEXT,
		topic_key TEXT,
		embedding BLOB,
		deleted_at INTEGER,
		role TEXT,
		use_count INTEGER,
		last_used_at INTEGER,
		retired_at INTEGER DEFAULT NULL
	)`,
	// Retrieval filters `raw` on the tier it is allowed to look in, so the
	// scope columns are the index the keyword leg reads through.
	'CREATE INDEX IF NOT EXISTS raw_scope ON raw (scope_kind, scope_key)',
	// One turn's ingest asks "which of this session's events are already in
	// here?" and answers with MAX(seq); this index is that query.
	'CREATE INDEX IF NOT EXISTS raw_session_seq ON raw (session_id, seq)',
	// Ticket 106: exact short turns the person has deleted, and how many times.
	// A token joins the auto-tidy set only after more than one deletion of that
	// *same* folded token, so learning is a repeated, exact signal, never one
	// click and never a guess from a sentence's shape.
	`CREATE TABLE IF NOT EXISTS noise_token (
		token TEXT PRIMARY KEY,
		deletes INTEGER NOT NULL DEFAULT 0
	)`,
	// The memory action stream the right-sidebar inspector renders: one row per
	// real write / search / guard event, pruned to the newest 50 on every insert
	// so the table never grows. `detail_json` carries only what an in-place
	// expand and a one-click revert need; a guard refusal stores the rule label
	// and the target, never the matched text.
	`CREATE TABLE IF NOT EXISTS activity (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		ts INTEGER NOT NULL,
		actor TEXT NOT NULL DEFAULT '',
		kind TEXT NOT NULL DEFAULT '',
		title TEXT NOT NULL DEFAULT '',
		subtitle TEXT NOT NULL DEFAULT '',
		target TEXT NOT NULL DEFAULT '',
		detail_json TEXT,
		reverted INTEGER NOT NULL DEFAULT 0
	)`,
	'CREATE INDEX IF NOT EXISTS activity_ts ON activity (ts DESC, id DESC)',
	// Key-value metadata table for incremental maintenance watermarks (echo scan,
	// segmented FTS5 backfill, schema bookkeeping).
	`CREATE TABLE IF NOT EXISTS meta (
		key TEXT PRIMARY KEY,
		value TEXT NOT NULL,
		updated_at INTEGER NOT NULL
	)`,
	// Segmented CJK + code-token FTS5 index over `raw` (contentless mirror keyed
	// by raw.rowid). Indexes 2-char Chinese words, Intl.Segmenter words, CJK
	// bi-grams, and split camelCase/snake_case code tokens so queries never fall
	// back to full-table LIKE scans. `contentless_delete` is what lets a row be
	// removed by rowid alone, which a plain contentless table refuses.
	RAW_FTS_SEG_SQL,
	// Sliding-window semantic chunks for long raw fragments (> 420 chars) so
	// decisions buried past bge-small-zh-v1.5's 512-token window stay recallable.
	`CREATE TABLE IF NOT EXISTS raw_chunk (
		id TEXT PRIMARY KEY,
		raw_id TEXT NOT NULL,
		chunk_index INTEGER NOT NULL,
		text TEXT,
		char_start INTEGER,
		char_end INTEGER,
		skip_embed INTEGER NOT NULL DEFAULT 0,
		embedding BLOB
	)`,
	'CREATE INDEX IF NOT EXISTS idx_raw_chunk_raw_id ON raw_chunk (raw_id, chunk_index)',
	// Zero-LLM structured engineering action digests extracted from tool calls
	// and outcomes (files touched, commands/errors, git actions).
	`CREATE TABLE IF NOT EXISTS tool_digest (
		id TEXT PRIMARY KEY,
		session_id TEXT,
		seq INTEGER,
		ts INTEGER NOT NULL,
		scope_kind TEXT NOT NULL,
		scope_key TEXT NOT NULL,
		summary TEXT NOT NULL,
		entities TEXT,
		deleted_at INTEGER DEFAULT NULL,
		retired_at INTEGER DEFAULT NULL,
		task_hint TEXT DEFAULT NULL,
		source_raw_ids TEXT DEFAULT NULL,
		status TEXT DEFAULT NULL,
		meta_json TEXT DEFAULT NULL
	)`,
	'CREATE INDEX IF NOT EXISTS idx_tool_digest_scope_ts ON tool_digest (scope_kind, scope_key, ts DESC)',
	'CREATE INDEX IF NOT EXISTS idx_tool_digest_session ON tool_digest (session_id, seq)',
	`CREATE VIRTUAL TABLE IF NOT EXISTS tool_digest_fts USING fts5(
		tokens,
		tokenize='unicode61 remove_diacritics 2'
	)`,
	// Bi-temporal structured fact ledger: tracks valid_from / valid_to / supersedes_id
	// so evolving decisions keep full audit history without contradicting current truth.
	`CREATE TABLE IF NOT EXISTS mem_fact (
		id TEXT PRIMARY KEY,
		scope_kind TEXT NOT NULL,
		scope_key TEXT NOT NULL,
		subject TEXT NOT NULL,
		predicate TEXT NOT NULL,
		object TEXT NOT NULL,
		summary TEXT NOT NULL,
		event_ts INTEGER NOT NULL,
		valid_from INTEGER NOT NULL,
		valid_to INTEGER,
		supersedes_id TEXT,
		source_raw_ids TEXT,
		confidence REAL NOT NULL DEFAULT 0.9,
		pinned INTEGER NOT NULL DEFAULT 0,
		hit_count INTEGER NOT NULL DEFAULT 0,
		last_hit_at INTEGER,
		origin TEXT NOT NULL DEFAULT 'doc'
	)`,
	'CREATE INDEX IF NOT EXISTS idx_mem_fact_active ON mem_fact (scope_kind, scope_key, valid_to, subject)',
	'CREATE INDEX IF NOT EXISTS idx_mem_fact_valid ON mem_fact (valid_from, valid_to)',
	`CREATE VIRTUAL TABLE IF NOT EXISTS mem_fact_fts USING fts5(
		tokens,
		tokenize='unicode61 remove_diacritics 2'
	)`,
	// Lightweight local entity graph for 1-hop & 2-hop associative recall inside SQLite.
	`CREATE TABLE IF NOT EXISTS mem_node (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		scope_key TEXT NOT NULL,
		norm_name TEXT NOT NULL,
		display_name TEXT NOT NULL,
		kind TEXT NOT NULL,
		degree INTEGER NOT NULL DEFAULT 0,
		UNIQUE(scope_key, norm_name)
	)`,
	'CREATE INDEX IF NOT EXISTS idx_mem_node_name ON mem_node (norm_name)',
	// Bipartite mention index: one row per (entity, document) instead of one per
	// entity pair, so a document with k entities costs k rows rather than k².
	`CREATE TABLE IF NOT EXISTS mem_mention (
		node_id INTEGER NOT NULL,
		ref_type TEXT NOT NULL,
		ref_id TEXT NOT NULL,
		relation TEXT NOT NULL DEFAULT 'co_occur',
		weight REAL NOT NULL DEFAULT 1.0,
		ts INTEGER NOT NULL,
		PRIMARY KEY (node_id, ref_type, ref_id)
	) WITHOUT ROWID`,
	// Every column Hop 1 reads, in the order it reads them: the walk is a
	// covering-index scan that sorts nothing.
	'CREATE INDEX IF NOT EXISTS idx_mem_mention_node_rank ON mem_mention (node_id, weight DESC, ts DESC, ref_type, ref_id, relation)',
	'CREATE INDEX IF NOT EXISTS idx_mem_mention_ref ON mem_mention (ref_type, ref_id, node_id, relation, weight)',
	// Lightweight multi-source semantic embedding store for facts, digests, and topics.
	`CREATE TABLE IF NOT EXISTS aux_vec (
		ref_type TEXT NOT NULL,
		ref_id TEXT NOT NULL,
		scope_kind TEXT NOT NULL,
		scope_key TEXT NOT NULL,
		text_hash TEXT,
		embedding BLOB NOT NULL,
		ts INTEGER NOT NULL,
		PRIMARY KEY (ref_type, ref_id)
	)`,
	'CREATE INDEX IF NOT EXISTS idx_aux_vec_scope ON aux_vec (scope_kind, scope_key, ref_type)',
]

/**
 * Every table {@link SCHEMA_STATEMENTS} creates, derived from the statements
 * themselves so the list cannot drift from the schema it describes.
 */
export const ACTIVE_TABLES = SCHEMA_STATEMENTS.map((statement) =>
	/CREATE\s+(?:VIRTUAL\s+)?TABLE\s+IF\s+NOT\s+EXISTS\s+([A-Za-z0-9_]+)/i.exec(statement)?.[1],
).filter((name) => typeof name === 'string')

/**
 * Columns added to a table after that table shipped, keyed by table name.
 *
 * The lists are a migration rather than a schema, and they are deliberately
 * tiny: each entry only ever *adds* a column, so upgrading a file written by an
 * earlier version cannot lose a row or reinterpret one. `raw` grew its four in
 * M3 and M4; `memory` grew `embedding` in M5, where the near-duplicate gate
 * needs a summary's vector and the older file has none.
 */
const COLUMN_ADDITIONS = {
	raw: [
		{ name: 'deleted_at', sql: 'ALTER TABLE raw ADD COLUMN deleted_at INTEGER' },
		{ name: 'role', sql: 'ALTER TABLE raw ADD COLUMN role TEXT' },
		{ name: 'use_count', sql: 'ALTER TABLE raw ADD COLUMN use_count INTEGER' },
		{ name: 'last_used_at', sql: 'ALTER TABLE raw ADD COLUMN last_used_at INTEGER' },
		{ name: 'retired_at', sql: 'ALTER TABLE raw ADD COLUMN retired_at INTEGER DEFAULT NULL' },
	],
	mem_fact: [
		{ name: 'origin', sql: "ALTER TABLE mem_fact ADD COLUMN origin TEXT NOT NULL DEFAULT 'doc'" },
	],
	tool_digest: [
		{ name: 'deleted_at', sql: 'ALTER TABLE tool_digest ADD COLUMN deleted_at INTEGER DEFAULT NULL' },
		{ name: 'retired_at', sql: 'ALTER TABLE tool_digest ADD COLUMN retired_at INTEGER DEFAULT NULL' },
		{ name: 'task_hint', sql: 'ALTER TABLE tool_digest ADD COLUMN task_hint TEXT DEFAULT NULL' },
		{ name: 'source_raw_ids', sql: 'ALTER TABLE tool_digest ADD COLUMN source_raw_ids TEXT DEFAULT NULL' },
		{ name: 'status', sql: 'ALTER TABLE tool_digest ADD COLUMN status TEXT DEFAULT NULL' },
		{ name: 'meta_json', sql: 'ALTER TABLE tool_digest ADD COLUMN meta_json TEXT DEFAULT NULL' },
	],
	memory: [
		{ name: 'embedding', sql: 'ALTER TABLE memory ADD COLUMN embedding BLOB' },
		// Ticket 85 follow-up: how many times a summary actually went into a prompt,
		// and when last. Display-only — retrieval never reads these (the ranking's
		// useCount stays the raw fragments'), so counting a summary here cannot move
		// the benchmark baseline.
		{ name: 'inject_count', sql: 'ALTER TABLE memory ADD COLUMN inject_count INTEGER' },
		{ name: 'inject_last_at', sql: 'ALTER TABLE memory ADD COLUMN inject_last_at INTEGER' },
		// Ticket 105: how often a summary was actually *retrieved for a real
		// question* (chosen into the evidence block), and when last. This is the
		// "真使用" signal — distinct from inject_count (any appearance, standing
		// block included, so it grows every turn and is not a usefulness measure).
		// Default ranking never reads it; only an opt-in learned ranking does, so
		// counting a summary here cannot move the benchmark baseline.
		{ name: 'hit_count', sql: 'ALTER TABLE memory ADD COLUMN hit_count INTEGER' },
		{ name: 'hit_last_at', sql: 'ALTER TABLE memory ADD COLUMN hit_last_at INTEGER' },
	],
	project_note: [
		// Ticket 113: whether the person wrote this note by hand. The automatic
		// refresh may fill a note nobody has touched; it never replaces words the
		// person saved. Rows from before this column existed count as automatic —
		// every one of them was written by the pass.
		{ name: 'edited', sql: 'ALTER TABLE project_note ADD COLUMN edited INTEGER' },
		// Ticket 142: the note-freshness cursor. Two counters record what the note
		// has caught up to — how many memory rows and how many raw rows existed at
		// its last write — and the third stamps the last automatic refresh *call*,
		// which is the throttle, not a schedule (nothing runs because time passed).
		// Rows from before these columns existed carry NULL, which the readers treat
		// as a zero cursor: a legacy note counts as behind exactly once, gets one
		// refresh, and is current from then on.
		{ name: 'cursor_memories', sql: 'ALTER TABLE project_note ADD COLUMN cursor_memories INTEGER' },
		{ name: 'cursor_raws', sql: 'ALTER TABLE project_note ADD COLUMN cursor_raws INTEGER' },
		{ name: 'refresh_call_at', sql: 'ALTER TABLE project_note ADD COLUMN refresh_call_at INTEGER' },
	],
	// Ticket 107 follow-up: the exact portrait the assembly injected, and which
	// version it was — the preview must show what reached the model, never a
	// recomputation of whichever portrait is live now. `portrait` is NULL when the
	// row never recorded one (every row written before this column existed) and
	// the empty string when the assembly genuinely carried no portrait; the panel
	// keeps those two states apart, so nothing is ever back-filled or guessed.
	injection: [
		{ name: 'portrait', sql: 'ALTER TABLE injection ADD COLUMN portrait TEXT' },
		{ name: 'portrait_id', sql: 'ALTER TABLE injection ADD COLUMN portrait_id TEXT' },
		// Ticket 101/102's trajectory work: which turn the injected block belonged
		// to. Additive and nullable, so a row written before this column existed
		// keeps its shape and the panel can tell "no turn recorded" from a turn.
		{ name: 'turn_id', sql: 'ALTER TABLE injection ADD COLUMN turn_id TEXT' },
	],
	// Borrowing 5 (ticket 146): the completion stamp for one extraction window.
	// A cached answer is not a finished window — the answer still has to land as
	// memory rows, and a crash between the two used to leave the watermark
	// believing the window was done. NULL means "answer cached, landing not yet
	// confirmed"; the watermark only counts completed windows, and a restart
	// replays the cache to finish the landing without re-asking the model.
	extract_cache: [
		{ name: 'completed_at', sql: 'ALTER TABLE extract_cache ADD COLUMN completed_at INTEGER' },
	],
	raw_chunk: [
		{ name: 'char_start', sql: 'ALTER TABLE raw_chunk ADD COLUMN char_start INTEGER' },
		{ name: 'char_end', sql: 'ALTER TABLE raw_chunk ADD COLUMN char_end INTEGER' },
		{ name: 'skip_embed', sql: 'ALTER TABLE raw_chunk ADD COLUMN skip_embed INTEGER NOT NULL DEFAULT 0' },
	],
}

/**
 * Indexes an older file may be missing, each paired with the table it belongs
 * to. A retired table is only present in a file that predates its removal, so
 * the guard is what keeps a fresh database from being asked for an index on a
 * table that does not exist.
 */
const POST_UPGRADE_INDEX_STATEMENTS = [
	{ table: 'raw', sql: 'CREATE INDEX IF NOT EXISTS raw_scope_live_ts ON raw (scope_kind, scope_key, deleted_at, ts DESC)' },
	{ table: 'raw', sql: 'CREATE INDEX IF NOT EXISTS raw_live_ts ON raw (deleted_at, ts DESC)' },
	{ table: 'raw', sql: 'CREATE INDEX IF NOT EXISTS raw_deleted_at ON raw (deleted_at)' },
	{ table: 'raw', sql: 'CREATE INDEX IF NOT EXISTS raw_retired_at ON raw (retired_at)' },
	{ table: 'raw', sql: 'CREATE INDEX IF NOT EXISTS raw_live_active_ts ON raw (deleted_at, retired_at, ts DESC)' },
	// Counts live embedded fragments out of the index itself, so the health
	// overview never walks the embedding BLOBs. It has to wait for the column
	// upgrade: a raw table from before M3 has no deleted_at to index on.
	{ table: 'raw', sql: 'CREATE INDEX IF NOT EXISTS idx_raw_embedded ON raw (id) WHERE embedding IS NOT NULL AND deleted_at IS NULL' },
	{ table: 'raw', sql: 'CREATE INDEX IF NOT EXISTS idx_raw_embedded_live ON raw (id) WHERE embedding IS NOT NULL AND deleted_at IS NULL AND retired_at IS NULL' },
	{ table: 'tool_digest', sql: 'CREATE INDEX IF NOT EXISTS idx_tool_digest_live ON tool_digest (deleted_at, retired_at, ts DESC)' },
	{ table: 'memory', sql: 'CREATE INDEX IF NOT EXISTS memory_scope_live_status ON memory (scope_kind, scope_key, deleted_at, status, created_at DESC)' },
]

/**
 * Bring an existing database up to the current shape.
 *
 * `CREATE TABLE IF NOT EXISTS` leaves an older table exactly as it was, so a
 * file written before M3 has a `raw` with no `deleted_at` and a file written
 * before M5 has a `memory` with no `embedding`. Reading each table first is
 * what makes this safe to run on every open, new file or old.
 *
 * @param db - the open database.
 * @param existingTables - the table names the file held before this open.
 */
function upgradeSchema(db, existingTables) {
	for (const [table, additions] of Object.entries(COLUMN_ADDITIONS)) {
		if (!existingTables.has(table)) continue
		const present = new Set(db.prepare('PRAGMA table_info(' + table + ')').all().map((column) => column.name))
		for (const addition of additions) {
			if (present.has(addition.name)) continue
			db.exec(addition.sql)
		}
	}
	// Upgrade legacy whole-row UPDATE triggers so non-text updates (deleted_at,
	// embedding, use_count) never needlessly rebuild FTS5 trigram postings.
	for (const [triggerName, tableName, ftsName] of [
		['raw_fts_update', 'raw', 'raw_fts'],
		['memory_fts_update', 'memory', 'memory_fts'],
	]) {
		const row = db
			.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?")
			.get(triggerName)
		if (row && typeof row.sql === 'string' && !/UPDATE\s+OF\s+text\b/i.test(row.sql)) {
			db.exec('DROP TRIGGER IF EXISTS ' + triggerName)
			db.exec(
				`CREATE TRIGGER ${triggerName} AFTER UPDATE OF text ON ${tableName} BEGIN
					INSERT INTO ${ftsName} (${ftsName}, rowid, text) VALUES ('delete', old.rowid, old.text);
					INSERT INTO ${ftsName} (rowid, text) VALUES (new.rowid, new.text);
				END`,
			)
		}
	}
}

/**
 * Bring the segmented index onto the contentless shape, and mark a trigram
 * index that is still in the file for retirement.
 *
 * A contentful `raw_fts_seg` cannot be switched in place: the shadow tables
 * hold a second copy of every token, and the whole point is to give that copy
 * back. Dropping it empties the index, so the catch-up watermark has to go back
 * to zero — otherwise the next search would believe the index was complete.
 *
 * @param db - the open database, inside the upgrade transaction.
 */
function upgradeSegmentedFts(db) {
	const seg = db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'raw_fts_seg'`).get()
	if (seg && typeof seg.sql === 'string' && !/contentless_delete/.test(seg.sql)) {
		db.exec('DROP TABLE raw_fts_seg')
		db.exec(RAW_FTS_SEG_SQL)
		db.prepare(
			`INSERT INTO meta (key, value, updated_at) VALUES (?, '0', ?)
			 ON CONFLICT(key) DO UPDATE SET value = '0', updated_at = excluded.updated_at`,
		).run(FTS_SEG_WATERMARK_KEY, Date.now())
	}
	const legacy = db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'raw_fts'`).get()
	if (legacy) {
		db.prepare(
			`INSERT INTO meta (key, value, updated_at) VALUES (?, '1', ?)
			 ON CONFLICT(key) DO UPDATE SET value = '1', updated_at = excluded.updated_at`,
		).run(RAW_FTS_RETIRE_KEY, Date.now())
	}
}

/**
 * Drop the retired trigram index once the segmented index has caught up.
 *
 * Only the open path calls this; retrieval never runs DDL. Until the watermark
 * reaches `MAX(raw.rowid)` the trigram index is still the only one that answers
 * a query, so the marker stays and a later open finishes the job.
 *
 * @param db - the open database.
 * @returns whether the index was retired.
 */
function tryRetireLegacyRawFts(db) {
	const pending = db.prepare('SELECT value FROM meta WHERE key = ?').get(RAW_FTS_RETIRE_KEY)
	if (!pending || pending.value !== '1') return false
	const seg = db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'raw_fts_seg'`).get()
	if (!seg || typeof seg.sql !== 'string' || !/contentless_delete/.test(seg.sql)) return false
	const watermark = Number(db.prepare('SELECT value FROM meta WHERE key = ?').get(FTS_SEG_WATERMARK_KEY)?.value ?? 0)
	const maxRowid = Number(db.prepare('SELECT COALESCE(MAX(rowid), 0) AS maxId FROM raw').get()?.maxId ?? 0)
	if (!(watermark >= maxRowid)) return false
	withTransaction(db, () => {
		for (const trigger of ['raw_fts_insert', 'raw_fts_delete', 'raw_fts_update']) {
			db.exec('DROP TRIGGER IF EXISTS ' + trigger)
		}
		db.exec('DROP TABLE IF EXISTS raw_fts')
		db.prepare('DELETE FROM meta WHERE key = ?').run(RAW_FTS_RETIRE_KEY)
	})
	return true
}

/**
 * Copy the whole database beside itself before `mem_edge` is projected away.
 *
 * `VACUUM INTO` writes a transactionally consistent copy that already includes
 * every frame still sitting in the WAL, so a reader holding an old snapshot
 * cannot make the backup miss the newest rows. It cannot run inside a
 * transaction, which is why this happens before the upgrade begins.
 *
 * @param db - the open database.
 * @param dbPath - where the file lives.
 * @throws when the backup could not be produced; the migration must not start.
 */
function backupBeforeMemEdgeMigration(db, dbPath) {
	if (dbPath === '' || dbPath === ':memory:') return
	if (!db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'mem_edge'`).get()) return
	const backedUp = atomicProduce(dbPath + '.pre-v4.bak', (temporary) => {
		db.prepare('VACUUM INTO ?').run(temporary)
	})
	if (!backedUp) {
		db.close()
		throw new Error('dsh-memora: failed to create pre-v4 backup before mem_edge migration')
	}
}

/**
 * Create a mandatory transactionally consistent `VACUUM INTO` backup before
 * running a schema v5->v6 (or earlier->v6) upgrade on an existing database.
 * Aborts migration if the backup cannot be created.
 */
function backupBeforeV6Migration(db, dbPath) {
	if (dbPath === '' || dbPath === ':memory:') return
	const hasTables = db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' LIMIT 1`).get()
	if (!hasTables) return
	const backedUp = atomicProduce(dbPath + '.pre-v6.bak', (temporary) => {
		db.prepare('VACUUM INTO ?').run(temporary)
	})
	if (!backedUp) {
		db.close()
		throw new Error('dsh-memora: failed to create pre-v6 backup before schema migration')
	}
}

/**
 * Create a mandatory transactionally consistent backup before a schema v7
 * upgrade on an existing database. A brand-new empty file needs no backup.
 */
function backupBeforeV7Migration(db, dbPath) {
	if (dbPath === '' || dbPath === ':memory:') return
	const hasTables = db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' LIMIT 1`).get()
	if (!hasTables) return
	const backedUp = atomicProduce(dbPath + '.pre-v7.bak', (temporary) => {
		db.prepare('VACUUM INTO ?').run(temporary)
	})
	if (!backedUp) {
		db.close()
		throw new Error('dsh-memora: failed to create pre-v7 backup before schema migration')
	}
}

/** Find the first occurrence of `needle` in `haystack` at or after `from`. */
function findCodePointSubsequence(haystack, needle, from) {
	if (needle.length === 0) return from
	const lastStart = haystack.length - needle.length
	if (lastStart < from) return -1
	const first = needle[0]
	const second = needle.length > 1 ? needle[1] : null
	for (let i = from; i <= lastStart; i += 1) {
		if (haystack[i] !== first) continue
		if (second !== null && haystack[i + 1] !== second) continue
		let matched = true
		for (let k = 2; k < needle.length; k += 1) {
			if (haystack[i + k] !== needle[k]) {
				matched = false
				break
			}
		}
		if (matched) return i
	}
	return -1
}

/**
 * Schema v6 -> v7 data migration:
 * - rebuild `raw_chunk` when its legacy `text` column is NOT NULL so new
 *   offset-only rows can store NULL there;
 * - backfill `char_start`/`char_end` (Unicode code-point offsets) from the
 *   parent `raw.text` and clear `text` for located chunks;
 * - flag code/table-heavy chunks with `skip_embed = 1` and drop their
 *   embeddings immediately;
 * - convert `raw_chunk.embedding` and `aux_vec.embedding` from float32 BLOBs to
 *   the compact Int8 codec.
 *
 * Legacy rows whose text cannot be found contiguously keep their `text`.
 */
function migrateSchemaToV7(db) {
	const chunkColumns = db.prepare('PRAGMA table_info(raw_chunk)').all()
	const textColumn = chunkColumns.find((column) => column.name === 'text')
	if (textColumn && Number(textColumn.notnull) === 1) {
		db.exec('DROP TABLE IF EXISTS raw_chunk_v7_new')
		db.exec(`CREATE TABLE raw_chunk_v7_new (
			id TEXT PRIMARY KEY,
			raw_id TEXT NOT NULL,
			chunk_index INTEGER NOT NULL,
			text TEXT,
			char_start INTEGER,
			char_end INTEGER,
			skip_embed INTEGER NOT NULL DEFAULT 0,
			embedding BLOB
		)`)
		db.exec(`INSERT INTO raw_chunk_v7_new (id, raw_id, chunk_index, text, char_start, char_end, skip_embed, embedding)
			SELECT id, raw_id, chunk_index, text, char_start, char_end, COALESCE(skip_embed, 0), embedding FROM raw_chunk`)
		db.exec('DROP TABLE raw_chunk')
		db.exec('ALTER TABLE raw_chunk_v7_new RENAME TO raw_chunk')
		db.exec('CREATE INDEX IF NOT EXISTS idx_raw_chunk_raw_id ON raw_chunk (raw_id, chunk_index)')
	}

	const updateChunk = db.prepare(
		'UPDATE raw_chunk SET char_start = ?, char_end = ?, text = ?, skip_embed = ?, embedding = ? WHERE id = ?',
	)
	const rows = db
		.prepare(
			`SELECT rc.id AS id, rc.raw_id AS rawId, rc.chunk_index AS chunkIndex, rc.text AS chunkText,
				rc.char_start AS charStart, rc.char_end AS charEnd, rc.skip_embed AS skipEmbed,
				rc.embedding AS embedding, r.text AS rawText
			FROM raw_chunk rc LEFT JOIN raw r ON r.id = rc.raw_id
			ORDER BY rc.raw_id ASC, rc.chunk_index ASC`,
		)
		.all()
	let currentRawId = null
	let rawChars = null
	let lastStart = -1
	for (const row of rows) {
		if (row.rawId !== currentRawId) {
			currentRawId = row.rawId
			rawChars = typeof row.rawText === 'string' ? Array.from(row.rawText) : null
			lastStart = -1
		}
		let charStart = row.charStart
		let charEnd = row.charEnd
		let keptText = row.chunkText
		let textForDetect = typeof row.chunkText === 'string' ? row.chunkText : ''
		if ((charStart === null || charEnd === null) && typeof row.chunkText === 'string' && rawChars !== null) {
			const needle = Array.from(row.chunkText)
			const from = lastStart < 0 ? 0 : lastStart + 1
			const found = findCodePointSubsequence(rawChars, needle, from)
			if (found >= 0) {
				charStart = found
				charEnd = found + needle.length
				lastStart = found
				keptText = null
				textForDetect = row.chunkText
			}
		} else if (charStart !== null && charEnd !== null && rawChars !== null && textForDetect === '') {
			textForDetect = rawChars.slice(Number(charStart), Number(charEnd)).join('')
		}
		const heavy = textForDetect !== '' && isCodeOrTableHeavy(textForDetect)
		const skipEmbed = heavy ? 1 : Number(row.skipEmbed ?? 0)
		let embedding = row.embedding
		if (heavy) {
			embedding = null
		} else if (embedding !== null && embedding !== undefined && !isCompactVector(embedding)) {
			const decoded = decodeVector(embedding)
			if (decoded !== null) embedding = encodeVectorCompact(decoded)
		}
		if (
			charStart !== row.charStart ||
			charEnd !== row.charEnd ||
			keptText !== row.chunkText ||
			skipEmbed !== Number(row.skipEmbed ?? 0) ||
			embedding !== row.embedding
		) {
			updateChunk.run(charStart ?? null, charEnd ?? null, keptText ?? null, skipEmbed, embedding ?? null, row.id)
		}
	}

	const auxRows = db.prepare('SELECT ref_type AS refType, ref_id AS refId, embedding FROM aux_vec WHERE embedding IS NOT NULL').all()
	const updateAux = db.prepare('UPDATE aux_vec SET embedding = ? WHERE ref_type = ? AND ref_id = ?')
	for (const row of auxRows) {
		if (isCompactVector(row.embedding)) continue
		const decoded = decodeVector(row.embedding)
		if (decoded === null) continue
		const compact = encodeVectorCompact(decoded)
		if (compact !== null) updateAux.run(compact, row.refType, row.refId)
	}

	// Raw semantic fingerprints also move to the compact Int8 codec (the JS
	// cosine path decodes transparently; the retired sqlite-vec path is gone).
	const rawVecRows = db.prepare('SELECT id, embedding FROM raw WHERE embedding IS NOT NULL').all()
	const updateRawVec = db.prepare('UPDATE raw SET embedding = ? WHERE id = ?')
	for (const row of rawVecRows) {
		if (isCompactVector(row.embedding)) continue
		const decoded = decodeVector(row.embedding)
		if (decoded === null) continue
		const compact = encodeVectorCompact(decoded)
		if (compact !== null) updateRawVec.run(compact, row.id)
	}
}

/**
 * Project the pairwise `mem_edge` rows onto the bipartite `mem_mention` shape.
 *
 * Every endpoint of every edge becomes one mention, so nothing an edge
 * connected is lost; only the duplicate `k²` rows a single document used to
 * cost are dropped. The heaviest weight, the newest stamp and the strongest
 * relation of each merged group survive.
 *
 * @param db - the open database, inside the upgrade transaction.
 */
function migrateMemEdgeToMention(db) {
	if (!db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'mem_edge'`).get()) return
	db.exec(`INSERT INTO mem_mention (node_id, ref_type, ref_id, relation, weight, ts)
		SELECT node_id, ref_type, ref_id,
			CASE
				WHEN MAX(CASE WHEN relation = 'fixes' THEN 1 ELSE 0 END) = 1 THEN 'fixes'
				WHEN MAX(CASE WHEN relation = 'causes' THEN 1 ELSE 0 END) = 1 THEN 'causes'
				WHEN MAX(CASE WHEN relation = 'co_occur' THEN 1 ELSE 0 END) = 1 THEN 'co_occur'
				ELSE 'mentions'
			END,
			MAX(weight), MAX(ts)
		FROM (
			SELECT src_id AS node_id, ref_type, ref_id, relation, weight, ts FROM mem_edge
			UNION ALL
			SELECT dst_id AS node_id, ref_type, ref_id, relation, weight, ts FROM mem_edge
		)
		GROUP BY node_id, ref_type, ref_id`)
	db.exec('DROP TABLE IF EXISTS mem_edge')
}

/**
 * Resolve the plugin's own directory.
 *
 * @param home - overrides the harness home; defaults to {@link resolveSoulHome}.
 * @returns the absolute `<home>/soul` path.
 */
export function resolveSoulDir(home) {
	return resolveMindDir(home)
}

/**
 * Resolve the database path.
 *
 * @param home - overrides the harness home; defaults to {@link resolveSoulHome}.
 * @returns the absolute `<home>/soul/soul.db` path.
 */
export function resolveSoulDbPath(home) {
	return join(resolveSoulDir(home), DB_FILE_NAME)
}

/**
 * Run synchronous writes in one immediate transaction.
 *
 * @param db - the open database.
 * @param work - the synchronous writes to run.
 * @returns whatever `work` returned.
 */
export function withTransaction(db, work) {
	db.exec('BEGIN IMMEDIATE')
	try {
		const result = work()
		db.exec('COMMIT')
		return result
	} catch (error) {
		db.exec('ROLLBACK')
		throw error
	}
}

/**
 * Open the database, creating the file and its schema when they are missing.
 *
 * The parent directory is created first: SQLite creates the file but never the
 * directory, so a first run on a fresh machine would otherwise fail.
 *
 * @param dbPath - the absolute database path.
 * @returns the open handle, with the full schema in place.
 */
export function openDatabase(dbPath) {
	const parentDir = dirname(dbPath)
	if (basename(dbPath) === DB_FILE_NAME && basename(parentDir) === MIND_DIR_NAME) {
		migrateLegacySoulDir(dirname(parentDir))
	}
	mkdirSync(parentDir, { recursive: true })
	// The optional sqlite-vec extension is retired from the open path: the JS
	// flat index is complete, and opening without extension permission removes
	// a cross-platform load failure mode at startup.
	const db = new DatabaseSync(dbPath)
	// The busy wait comes first: switching to WAL takes the database lock, and a
	// second process opening the same file must already be waiting rather than
	// failing with "database is locked".
	db.exec('PRAGMA busy_timeout = 5000')
	// WAL keeps a reader (the user's own SQLite client) from blocking a writer
	// (a command) and survives the abrupt exits an editor-spawned process has.
	db.exec('PRAGMA journal_mode = WAL')
	// WAL + synchronous=NORMAL is crash-safe and avoids an extra fsync per commit
	// on Windows NTFS (10x-30x faster write throughput).
	db.exec('PRAGMA synchronous = NORMAL')
	db.exec('PRAGMA temp_store = MEMORY')
	db.exec('PRAGMA cache_size = -32000')
	try {
		db.exec('PRAGMA mmap_size = 134217728')
	} catch {
		// Best-effort: some SQLite builds or filesystems disallow mmap.
	}
	const version = Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0)
	if (version !== SCHEMA_VERSION) {
		if (version < 4) backupBeforeMemEdgeMigration(db, dbPath)
		if (version < 6) backupBeforeV6Migration(db, dbPath)
		if (version < 7) backupBeforeV7Migration(db, dbPath)
		withTransaction(db, () => {
			for (const statement of SCHEMA_STATEMENTS) db.exec(statement)
			const existingTables = new Set(
				db
					.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`)
					.all()
					.map((row) => row.name),
			)
			upgradeSchema(db, existingTables)
			for (const entry of POST_UPGRADE_INDEX_STATEMENTS) {
				if (!existingTables.has(entry.table)) continue
				db.exec(entry.sql)
			}
			upgradeSegmentedFts(db)
			migrateMemEdgeToMention(db)
			if (version < 7) migrateSchemaToV7(db)
			db.exec('PRAGMA user_version = ' + SCHEMA_VERSION)
		})
		if (version < 7 && dbPath !== '' && dbPath !== ':memory:') {
			// The compact codec changes the chunk BLOB bytes, so an old Int8
			// snapshot beside the database is no longer trustworthy.
			rmSync(join(dirname(dbPath), 'mind.vec.bin'), { force: true })
			// A v6 -> v7 migration rebuilds tables and rewrites many pages;
			// compact the file right away and drop the WAL so the on-disk size
			// does not grow after upgrade. Both are best-effort.
			try {
				db.exec('VACUUM')
			} catch {
				// Compaction is optional; the migration itself already committed.
			}
			try {
				db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
			} catch {
				// Best-effort WAL truncation.
			}
		}
	}
	tryRetireLegacyRawFts(db)
	return db
}

export default openDatabase
