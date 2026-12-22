/** The memory database file: schema creation for `~/.dsh/soul/soul.db`. */

import { cpSync, existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { LEGACY_SOUL_DIR_NAME, MIND_DIR_NAME, resolveMindDir, resolveSoulHome } from './identity.js'
import { atomicProduce } from './atomic-write.js'
import { isCodeOrTableHeavy } from './chunk.js'
import { decodeVector, encodeVectorCompact, isCompactVector } from './vec-index.js'

/** Directory holding everything this plugin owns, under the harness home. */

/** The database file's name. */
export const DB_FILE_NAME = 'mind.db'

// INVARIANT: bump SCHEMA_VERSION whenever any DDL/index/trigger changes
export const SCHEMA_VERSION = 8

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

/** One-time lossless migration from legacy `<home>/soul/` to `<home>/mind/`. */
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

/** The schema, one statement per entry. */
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
	`CREATE TABLE IF NOT EXISTS noise_token (
		token TEXT PRIMARY KEY,
		deletes INTEGER NOT NULL DEFAULT 0
	)`,
	// The memory action stream the right-sidebar inspector renders: one row per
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
		meta_json TEXT DEFAULT NULL,
		episode_id TEXT DEFAULT NULL,
		superseded_by TEXT DEFAULT NULL,
		supersession_reason TEXT DEFAULT NULL,
		git_branch TEXT DEFAULT NULL,
		git_head TEXT DEFAULT NULL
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

/** Every table {@link SCHEMA_STATEMENTS} creates, derived from the statements themselves so the list cannot drift from the schema it describes. */
export const ACTIVE_TABLES = SCHEMA_STATEMENTS.map((statement) =>
	/CREATE\s+(?:VIRTUAL\s+)?TABLE\s+IF\s+NOT\s+EXISTS\s+([A-Za-z0-9_]+)/i.exec(statement)?.[1],
).filter((name) => typeof name === 'string')

/** Columns added to a table after that table shipped, keyed by table name. */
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
		{ name: 'episode_id', sql: 'ALTER TABLE tool_digest ADD COLUMN episode_id TEXT DEFAULT NULL' },
		{ name: 'superseded_by', sql: 'ALTER TABLE tool_digest ADD COLUMN superseded_by TEXT DEFAULT NULL' },
		{ name: 'supersession_reason', sql: 'ALTER TABLE tool_digest ADD COLUMN supersession_reason TEXT DEFAULT NULL' },
		{ name: 'git_branch', sql: 'ALTER TABLE tool_digest ADD COLUMN git_branch TEXT DEFAULT NULL' },
		{ name: 'git_head', sql: 'ALTER TABLE tool_digest ADD COLUMN git_head TEXT DEFAULT NULL' },
	],
	memory: [
		{ name: 'embedding', sql: 'ALTER TABLE memory ADD COLUMN embedding BLOB' },
		// Ticket 85 follow-up: how many times a summary actually went into a prompt,
		{ name: 'inject_count', sql: 'ALTER TABLE memory ADD COLUMN inject_count INTEGER' },
		{ name: 'inject_last_at', sql: 'ALTER TABLE memory ADD COLUMN inject_last_at INTEGER' },
		// Ticket 105: how often a summary was actually *retrieved for a real
		{ name: 'hit_count', sql: 'ALTER TABLE memory ADD COLUMN hit_count INTEGER' },
		{ name: 'hit_last_at', sql: 'ALTER TABLE memory ADD COLUMN hit_last_at INTEGER' },
	],
	project_note: [
		// Ticket 113: whether the person wrote this note by hand. The automatic
		{ name: 'edited', sql: 'ALTER TABLE project_note ADD COLUMN edited INTEGER' },
		// Ticket 142: the note-freshness cursor. Two counters record what the note
		{ name: 'cursor_memories', sql: 'ALTER TABLE project_note ADD COLUMN cursor_memories INTEGER' },
		{ name: 'cursor_raws', sql: 'ALTER TABLE project_note ADD COLUMN cursor_raws INTEGER' },
		{ name: 'refresh_call_at', sql: 'ALTER TABLE project_note ADD COLUMN refresh_call_at INTEGER' },
	],
	// Ticket 107 follow-up: the exact portrait the assembly injected, and which
	injection: [
		{ name: 'portrait', sql: 'ALTER TABLE injection ADD COLUMN portrait TEXT' },
		{ name: 'portrait_id', sql: 'ALTER TABLE injection ADD COLUMN portrait_id TEXT' },
		// Ticket 101/102's trajectory work: which turn the injected block belonged
		{ name: 'turn_id', sql: 'ALTER TABLE injection ADD COLUMN turn_id TEXT' },
	],
	// Borrowing 5 (ticket 146): the completion stamp for one extraction window.
	extract_cache: [
		{ name: 'completed_at', sql: 'ALTER TABLE extract_cache ADD COLUMN completed_at INTEGER' },
	],
	raw_chunk: [
		{ name: 'char_start', sql: 'ALTER TABLE raw_chunk ADD COLUMN char_start INTEGER' },
		{ name: 'char_end', sql: 'ALTER TABLE raw_chunk ADD COLUMN char_end INTEGER' },
		{ name: 'skip_embed', sql: 'ALTER TABLE raw_chunk ADD COLUMN skip_embed INTEGER NOT NULL DEFAULT 0' },
	],
}

/** Indexes an older file may be missing, each paired with the table it belongs to. */
const POST_UPGRADE_INDEX_STATEMENTS = [
	{ table: 'raw', sql: 'CREATE INDEX IF NOT EXISTS raw_scope_live_ts ON raw (scope_kind, scope_key, deleted_at, ts DESC)' },
	{ table: 'raw', sql: 'CREATE INDEX IF NOT EXISTS raw_live_ts ON raw (deleted_at, ts DESC)' },
	{ table: 'raw', sql: 'CREATE INDEX IF NOT EXISTS raw_deleted_at ON raw (deleted_at)' },
	{ table: 'raw', sql: 'CREATE INDEX IF NOT EXISTS raw_retired_at ON raw (retired_at)' },
	{ table: 'raw', sql: 'CREATE INDEX IF NOT EXISTS raw_live_active_ts ON raw (deleted_at, retired_at, ts DESC)' },
	// Counts live embedded fragments out of the index itself, so the health
	{ table: 'raw', sql: 'CREATE INDEX IF NOT EXISTS idx_raw_embedded ON raw (id) WHERE embedding IS NOT NULL AND deleted_at IS NULL' },
	{ table: 'raw', sql: 'CREATE INDEX IF NOT EXISTS idx_raw_embedded_live ON raw (id) WHERE embedding IS NOT NULL AND deleted_at IS NULL AND retired_at IS NULL' },
	{ table: 'tool_digest', sql: 'CREATE INDEX IF NOT EXISTS idx_tool_digest_live ON tool_digest (deleted_at, retired_at, ts DESC)' },
	{ table: 'tool_digest', sql: 'CREATE INDEX IF NOT EXISTS idx_tool_digest_episode ON tool_digest (session_id, episode_id, ts DESC)' },
	{ table: 'tool_digest', sql: 'CREATE INDEX IF NOT EXISTS idx_tool_digest_superseded ON tool_digest (superseded_by) WHERE superseded_by IS NOT NULL' },
	{ table: 'tool_digest', sql: 'CREATE INDEX IF NOT EXISTS idx_tool_digest_active_scope ON tool_digest (scope_kind, scope_key, git_branch, ts DESC) WHERE deleted_at IS NULL AND retired_at IS NULL AND superseded_by IS NULL' },
	{ table: 'memory', sql: 'CREATE INDEX IF NOT EXISTS memory_scope_live_status ON memory (scope_kind, scope_key, deleted_at, status, created_at DESC)' },
]

/** Bring an existing database up to the current shape. */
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

/** Bring the segmented index onto the contentless shape, and mark a trigram index that is still in the file for retirement. */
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

/** Drop the retired trigram index once the segmented index has caught up. */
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

/** Copy the whole database beside itself before `mem_edge` is projected away. */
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

/** Create a mandatory transactionally consistent `VACUUM INTO` backup before running a schema v5->v6 (or earlier->v6) upgrade on an existing database. */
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

/** Create a mandatory transactionally consistent backup before a schema v7 */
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

/** Schema v6 -> v7 data migration: */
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

/** Project the pairwise `mem_edge` rows onto the bipartite `mem_mention` shape. */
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

/** Resolve the plugin's own directory. */
export function resolveSoulDir(home) {
	return resolveMindDir(home)
}

/** Resolve the database path. */
export function resolveSoulDbPath(home) {
	return join(resolveSoulDir(home), DB_FILE_NAME)
}

/** Run synchronous writes in one immediate transaction. */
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

/** Open the database, creating the file and its schema when they are missing. */
export function openDatabase(dbPath) {
	const parentDir = dirname(dbPath)
	if (basename(dbPath) === DB_FILE_NAME && basename(parentDir) === MIND_DIR_NAME) {
		migrateLegacySoulDir(dirname(parentDir))
	}
	mkdirSync(parentDir, { recursive: true })
	// The optional sqlite-vec extension is retired from the open path: the JS
	const db = new DatabaseSync(dbPath)
	// The busy wait comes first: switching to WAL takes the database lock, and a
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
