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
 * 2. The FTS5 index uses the `trigram` tokenizer, not `unicode61`. Chinese
 *    runs have no spaces, and `unicode61` indexes a whole run as one token, so
 *    a Chinese substring query matches nothing at all. `trigram` indexes
 *    three-character windows and does match Chinese substrings. The harness's
 *    own `session_search` uses `unicode61`; this index deliberately does not
 *    copy it.
 *
 * 3. `raw_fts` is an external-content table (`content=raw`), so SQLite does
 *    not maintain it. The three triggers beside it are what keep the index in
 *    step with `raw`; without them the index would stay permanently empty and
 *    every keyword search would miss. `memory_fts` is the same shape over
 *    `memory` (ticket 44): the summary table became a retrieval leg of its own,
 *    and its keyword route is this index, not a second tokenizer choice. The
 *    rows a file already held when that index arrived are taught to it by one
 *    rebuild — see `MEMORY_FTS_REPAIR_NAME` in store.js, which runs that rebuild
 *    exactly once per database.
 *
 * 4. The file lives outside the session store. `ctx.storage.domain` is a
 *    JSON key-value backend with no FTS5, so a keyword leg is impossible over
 *    it; the built-in `node:sqlite` gives a real index and a real file the
 *    user can open with any SQLite client.
 *
 * @module @local/dsh-soul/db
 */

import { cpSync, existsSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { LEGACY_SOUL_DIR_NAME, MIND_DIR_NAME, resolveMindDir, resolveSoulHome } from './identity.js'

/** Directory holding everything this plugin owns, under the harness home. */
export const SOUL_DIR_NAME = MIND_DIR_NAME

/** The database file's name. */
export const DB_FILE_NAME = 'mind.db'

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
 * The two ordinary tables and the virtual table are copied from the spec's
 * §7.1 verbatim. The indexes are ours, and exist because the only read paths
 * M2 has are "newest active rows" and "rows in this scope". `scope_change` is
 * ours too, and is the one table the spec does not name: §7.1's shape has
 * nowhere to keep the tier a memory used to be in, and without that a tier
 * change cannot be taken back.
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
		last_used_at INTEGER
	)`,
	`CREATE TABLE IF NOT EXISTS memory (
		id TEXT PRIMARY KEY,
		text TEXT,
		kind TEXT,
		keys TEXT,
		scope_kind TEXT,
		scope_key TEXT,
		provenance TEXT,
		raw_ids TEXT,
		source TEXT,
		confidence REAL,
		status TEXT,
		pinned INTEGER,
		created_at INTEGER,
		updated_at INTEGER,
		last_used_at INTEGER,
		use_count INTEGER,
		deleted_at INTEGER,
		embedding BLOB
	)`,
	// External content: the index stores terms, `raw` stays the single copy of
	// the text. `content_rowid` is the implicit rowid `raw` has by virtue of
	// being an ordinary rowid table with a TEXT primary key.
	`CREATE VIRTUAL TABLE IF NOT EXISTS raw_fts USING fts5(
		text,
		content=raw,
		content_rowid=rowid,
		tokenize='trigram'
	)`,
	// The FTS5 delete command needs the old text, which is why every trigger
	// passes it rather than a bare rowid.
	`CREATE TRIGGER IF NOT EXISTS raw_fts_insert AFTER INSERT ON raw BEGIN
		INSERT INTO raw_fts (rowid, text) VALUES (new.rowid, new.text);
	END`,
	`CREATE TRIGGER IF NOT EXISTS raw_fts_delete AFTER DELETE ON raw BEGIN
		INSERT INTO raw_fts (raw_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
	END`,
	`CREATE TRIGGER IF NOT EXISTS raw_fts_update AFTER UPDATE OF text ON raw BEGIN
		INSERT INTO raw_fts (raw_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
		INSERT INTO raw_fts (rowid, text) VALUES (new.rowid, new.text);
	END`,
	// The summary table's own index, mirror of `raw_fts` above (ticket 44). The
	// memory table's text is written in far fewer shapes than raw's — a summary
	// is a sentence — but the tokenizer question is the same one and gets the
	// same answer: trigram, because a Chinese substring query must be able to
	// match. The triggers mirror the three above for the same reason: SQLite
	// does not maintain an external-content table, and every write path on
	// `memory` — insert, the fold that rewrites a text, the soft delete — has to
	// leave the index saying what the table says.
	`CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
		text,
		content=memory,
		content_rowid=rowid,
		tokenize='trigram'
	)`,
	`CREATE TRIGGER IF NOT EXISTS memory_fts_insert AFTER INSERT ON memory BEGIN
		INSERT INTO memory_fts (rowid, text) VALUES (new.rowid, new.text);
	END`,
	`CREATE TRIGGER IF NOT EXISTS memory_fts_delete AFTER DELETE ON memory BEGIN
		INSERT INTO memory_fts (memory_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
	END`,
	`CREATE TRIGGER IF NOT EXISTS memory_fts_update AFTER UPDATE OF text ON memory BEGIN
		INSERT INTO memory_fts (memory_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
		INSERT INTO memory_fts (rowid, text) VALUES (new.rowid, new.text);
	END`,
	// Ours, not the spec's: §7.1 fixes the two tables, and this one exists so a
	// tier change stays reversible (ticket 10). The old tier is written down
	// rather than overwritten, because a project key is a digest of a directory
	// that the next `/memory` call — run from somewhere else — cannot recompute.
	// Rows here are stamped `undone_at`, never deleted.
	`CREATE TABLE IF NOT EXISTS scope_change (
		id TEXT PRIMARY KEY,
		memory_id TEXT,
		from_kind TEXT,
		from_key TEXT,
		to_kind TEXT,
		to_key TEXT,
		changed_at INTEGER,
		undone_at INTEGER
	)`,
	'CREATE INDEX IF NOT EXISTS memory_status_created ON memory (status, created_at DESC)',
	'CREATE INDEX IF NOT EXISTS memory_scope ON memory (scope_kind, scope_key)',
	// Retrieval filters `raw` on the tier it is allowed to look in, so the
	// scope columns are the index the keyword leg reads through.
	'CREATE INDEX IF NOT EXISTS raw_scope ON raw (scope_kind, scope_key)',
	// One turn's ingest asks "which of this session's events are already in
	// here?" and answers with MAX(seq); this index is that query.
	'CREATE INDEX IF NOT EXISTS raw_session_seq ON raw (session_id, seq)',
	'CREATE INDEX IF NOT EXISTS scope_change_memory ON scope_change (memory_id, changed_at DESC)',
	// Ours, not the spec's, and the second table the spec does not name. A
	// one-time repair has to *know* it has been done even after the process that
	// did it is gone: the residue it removes is indistinguishable from a sentence
	// the plugin's own escape hatch teaches the user to write, so a pass that
	// re-scanned on every open would delete that sentence on the next launch. One
	// row per repair name, written when the repair finishes whatever it found.
	`CREATE TABLE IF NOT EXISTS repair (
		name TEXT PRIMARY KEY,
		applied_at INTEGER
	)`,
	// Ticket 50's merge ledger. The write-side and repair-side folds are
	// *ADD-only* (Mem0 v3's precedent): the losing row is retired or stamped
	// merged, never erased, and this table says which row ate which and why, so
	// one --undo can put it back. One row per merge decision: the keeper, the
	// loser, the exact bytes the loser carried before it was retired, and the
	// predicate that decided it. Nothing here is a free-text model judgement: the
	// shape is a closed enum (MERGE_REASONS in ./store.js) and the texts are
	// copied, not inferred.
	`CREATE TABLE IF NOT EXISTS memory_merge (
		id TEXT PRIMARY KEY,
		repair TEXT,
		kept_id TEXT,
		removed_id TEXT,
		kept_text TEXT,
		removed_text TEXT,
		reason TEXT,
		merged_at INTEGER,
		undone_at INTEGER
	)`,
	'CREATE INDEX IF NOT EXISTS memory_merge_repair ON memory_merge (repair, merged_at DESC)',
	// Ticket 51's extraction idempotency cache. One row per extraction *result*,
	// keyed by (session_id, turn_range, prompt_version, model_version): a re-run of
	// the same key is a cache hit that writes nothing, so M4's re-run goes from
	// "re-extract everything (a source of construction variance)" to a deterministic
	// increment. ADD-only: the cached entries are the exact rows the extraction
	// produced, kept so a dry re-run can be reported without re-asking a model. One
	// table, not a column, because the key is four values and a turn range is a
	// span — a per-row column would have no single home.
	`CREATE TABLE IF NOT EXISTS extract_cache (
		cache_key TEXT PRIMARY KEY,
		session_id TEXT,
		turn_range TEXT,
		prompt_version TEXT,
		model_version TEXT,
		entries TEXT,
		created_at INTEGER
	)`,
		'CREATE INDEX IF NOT EXISTS extract_cache_session ON extract_cache (session_id)',
		// Borrowing 5 (ticket 146): the durable failure budget per session. The
		// in-memory counter (extract.js extractFailures) bounds a poison window's
		// retries inside one process, but a restart used to zero it — a window
		// that had already exhausted its budget came back as brand new. One row
		// per session: the consecutive-failure count and the wall clock when the
		// next attempt is allowed (a simple capped exponential backoff, evaluated
		// on the next turn trigger, never a timer — ticket 117).
		`CREATE TABLE IF NOT EXISTS extraction_state (
			session_id TEXT PRIMARY KEY,
			fail_count INTEGER NOT NULL DEFAULT 0,
			next_attempt_at INTEGER,
			updated_at INTEGER
		)`,
	// Ticket 81: the self-narrative. One row per generated portrait (a version);
	// the live one is whichever non-deleted row is active/candidate, older ones are
	// retired (kept for history / rollback). `cites` is a JSON array of the memory
	// ids the portrait was built from (provenance).
	`CREATE TABLE IF NOT EXISTS narrative (
		id TEXT PRIMARY KEY,
		text TEXT,
		cites TEXT,
		status TEXT,
		edited INTEGER,
		created_at INTEGER,
		updated_at INTEGER,
		deleted_at INTEGER
	)`,
	'CREATE INDEX IF NOT EXISTS narrative_status_created ON narrative (status, created_at DESC)',
	// Ticket 106: exact short turns the person has deleted, and how many times.
	// A token joins the auto-tidy set only after more than one deletion of that
	// *same* folded token, so learning is a repeated, exact signal, never one
	// click and never a guess from a sentence's shape.
	`CREATE TABLE IF NOT EXISTS noise_token (
		token TEXT PRIMARY KEY,
		deletes INTEGER NOT NULL DEFAULT 0
	)`,
	// Ticket 107: the exact memory block the last assembly injected for a session,
	// so the panel can show what really reached the model. One row per session,
	// overwritten every turn and pruned to the most recent few, so it stays small;
	// it is a read-only mirror, never read by retrieval or ranking. The portrait
	// snapshot columns arrive through {@link COLUMN_ADDITIONS} (ticket 107
	// follow-up), so a file written before them keeps its rows untouched.
	`CREATE TABLE IF NOT EXISTS injection (
		session_id TEXT PRIMARY KEY,
		at INTEGER NOT NULL,
		cwd TEXT,
		query TEXT,
		memory TEXT
	)`,
	// 原话 → 记忆的处理轨迹. One current row per fragment (the state a panel
	// reads) plus an append-only event table (how it got there). Neither table
	// carries the fragment's text, a model answer, an upstream error body or a
	// secret: the fragment id and closed enum values are the whole record.
	// `terminal` is display-only — 1 means the retry bound gave up — and never
	// controls scheduling; the extractor's own counter and watermark still do.
	`CREATE TABLE IF NOT EXISTS raw_track (
		raw_id TEXT PRIMARY KEY,
		state TEXT NOT NULL,
		reason TEXT,
		extraction_key TEXT NOT NULL DEFAULT '',
		attempt_id TEXT NOT NULL DEFAULT '',
		terminal INTEGER NOT NULL DEFAULT 0,
		updated_at INTEGER NOT NULL
	)`,
	'CREATE INDEX IF NOT EXISTS raw_track_state ON raw_track (state, updated_at)',
	`CREATE TABLE IF NOT EXISTS raw_track_event (
		id TEXT PRIMARY KEY,
		raw_id TEXT NOT NULL,
		stage TEXT NOT NULL,
		reason TEXT,
		extraction_key TEXT NOT NULL DEFAULT '',
		attempt_id TEXT NOT NULL DEFAULT '',
		memory_id TEXT NOT NULL DEFAULT '',
		turn_id TEXT NOT NULL DEFAULT '',
		attempt_no INTEGER NOT NULL DEFAULT 0,
		will_retry INTEGER NOT NULL DEFAULT 0,
		at INTEGER NOT NULL
	)`,
	// Every write is INSERT OR IGNORE against this key, so a replay of the same
	// stage is one event. `reason` is always stored as a string ('' when there is
	// none) rather than NULL: SQLite treats NULLs as distinct in a unique index,
	// and a NULL reason would let the same event be appended twice.
	`CREATE UNIQUE INDEX IF NOT EXISTS raw_track_event_dedup ON raw_track_event (
		raw_id, stage, reason, extraction_key, attempt_id, memory_id, turn_id
	)`,
	// SQLite cannot name the implicit `rowid` inside a CREATE INDEX (it is not a
	// column visible to the index grammar), so the index is (raw_id, at DESC);
	// the table's implicit rowid is the trailing tie-breaker SQLite appends to
	// every index entry, and the reader's ORDER BY at DESC, rowid DESC is served
	// by that same order.
	'CREATE INDEX IF NOT EXISTS raw_track_event_raw_at ON raw_track_event (raw_id, at DESC)',
	'CREATE INDEX IF NOT EXISTS raw_track_event_turn ON raw_track_event (turn_id, raw_id)',
	// One auto-maintained summary per workspace (keyed by the project scope key).
	// It describes what this workspace is and has done — distinct from the person
	// memories (cross-project) and the self-portrait (about the person). Plain text.
	`CREATE TABLE IF NOT EXISTS project_note (
		scope_key TEXT PRIMARY KEY,
		text TEXT,
		updated_at INTEGER
	)`,
	// Per-turn retrieval diagnostics mirror for the panel ("为什么想起 / 为什么没想起").
	// Read-only observability: pruned to the newest 200 rows and never read by retrieval.
	`CREATE TABLE IF NOT EXISTS retrieval_trace (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		at INTEGER NOT NULL,
		session_id TEXT,
		cwd TEXT,
		query TEXT,
		expanded_query TEXT,
		decision TEXT NOT NULL,
		reason TEXT,
		scope_kind TEXT,
		scope_key TEXT,
		bm25_count INTEGER,
		vector_count INTEGER,
		memory_count INTEGER,
		selected_count INTEGER,
		injected_count INTEGER,
		portrait_dedup_count INTEGER,
		reranked INTEGER,
		embed_ms REAL,
		retrieve_ms REAL,
		rerank_ms REAL,
		total_ms REAL,
		injected_tokens INTEGER
	)`,
	'CREATE INDEX IF NOT EXISTS idx_retrieval_trace_at ON retrieval_trace (at DESC)',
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
	// Segmented CJK + code-token FTS5 index over `raw` (contentless external-rowid
	// mirror keyed by raw.rowid). Indexes 2-char Chinese words, Intl.Segmenter
	// words, CJK bi-grams, and split camelCase/snake_case code tokens so queries
	// never fall back to full-table LIKE scans.
	`CREATE VIRTUAL TABLE IF NOT EXISTS raw_fts_seg USING fts5(
		tokens,
		tokenize='unicode61 remove_diacritics 2'
	)`,
	// Sliding-window semantic chunks for long raw fragments (> 420 chars) so
	// decisions buried past bge-small-zh-v1.5's 512-token window stay recallable.
	`CREATE TABLE IF NOT EXISTS raw_chunk (
		id TEXT PRIMARY KEY,
		raw_id TEXT NOT NULL,
		chunk_index INTEGER NOT NULL,
		text TEXT NOT NULL,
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
		entities TEXT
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
		last_hit_at INTEGER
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
	`CREATE TABLE IF NOT EXISTS mem_edge (
		src_id INTEGER NOT NULL,
		dst_id INTEGER NOT NULL,
		relation TEXT NOT NULL,
		ref_type TEXT NOT NULL,
		ref_id TEXT NOT NULL,
		weight REAL NOT NULL DEFAULT 1.0,
		ts INTEGER NOT NULL,
		PRIMARY KEY (src_id, dst_id, ref_type, ref_id)
	)`,
	'CREATE INDEX IF NOT EXISTS idx_mem_edge_src ON mem_edge (src_id, weight DESC)',
	'CREATE INDEX IF NOT EXISTS idx_mem_edge_dst ON mem_edge (dst_id, weight DESC)',
	'CREATE INDEX IF NOT EXISTS idx_mem_edge_ref ON mem_edge (ref_type, ref_id)',
]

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
}

/**
 * Bring an existing database up to the current shape.
 *
 * `CREATE TABLE IF NOT EXISTS` leaves an older table exactly as it was, so a
 * file written before M3 has a `raw` with no `deleted_at` and a file written
 * before M5 has a `memory` with no `embedding`. Reading each table first is
 * what makes this safe to run on every open, new file or old.
 *
 * @param db - the open database.
 */
const POST_UPGRADE_INDEX_STATEMENTS = [
	'CREATE INDEX IF NOT EXISTS raw_scope_live_ts ON raw (scope_kind, scope_key, deleted_at, ts DESC)',
	'CREATE INDEX IF NOT EXISTS raw_live_ts ON raw (deleted_at, ts DESC)',
	'CREATE INDEX IF NOT EXISTS raw_deleted_at ON raw (deleted_at)',
	'CREATE INDEX IF NOT EXISTS memory_scope_live_status ON memory (scope_kind, scope_key, deleted_at, status, created_at DESC)',
]

function upgradeSchema(db) {
	for (const [table, additions] of Object.entries(COLUMN_ADDITIONS)) {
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
	// allowExtension only *permits* a later loadExtension call; nothing loads
	// until src/vec-ext.js asks (ticket 31), and a deployment without the
	// extension never asks successfully.
	const db = new DatabaseSync(dbPath, { allowExtension: true })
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
	for (const statement of SCHEMA_STATEMENTS) db.exec(statement)
	upgradeSchema(db)
	for (const statement of POST_UPGRADE_INDEX_STATEMENTS) db.exec(statement)
	return db
}

export default openDatabase
