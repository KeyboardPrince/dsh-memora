/**
 * Tests for the schema layer.
 *
 * Everything here runs against a temporary database file and no harness: the
 * seam is `openDatabase(path)`, and what it owes the rest of the plugin is a
 * file that exists, a shape that matches the spec, and an FTS5 index that is
 * actually wired to the table it indexes.
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { after, test } from 'node:test'

import {
	DB_FILE_NAME,
	EMBED_MODEL_FINGERPRINT_KEY,
	SCHEMA_STATEMENTS,
	SCHEMA_VERSION,
	openDatabase,
	resolveSoulDbPath,
	resolveSoulDir,
} from '../src/db.js'
import { tokenizeForIndex } from '../src/tokenize.js'
import { closeHandles, temporaryDbPath, useTemporaryHome } from './helpers.js'

/** Every handle this suite opened, closed before the temporary directories go. */
const opened = []

after(() => closeHandles(opened))

/**
 * Open one temporary database and remember it for teardown.
 *
 * @returns the open handle.
 */
function temporaryDatabase() {
	const db = openDatabase(temporaryDbPath())
	opened.push(db)
	return db
}

/**
 * Insert one raw fragment through plain SQL.
 *
 * Raw writes go through `store.insertRaw` in the plugin; the schema tests care
 * about what the *table* does, so they address the table directly.
 *
 * @param db - the open database.
 * @param id - the raw id.
 * @param text - the fragment.
 */
function insertRaw(db, id, text) {
	db.prepare(
		'INSERT INTO raw (id, text, session_id, seq, ts, scope_kind, scope_key, topic_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
	).run(id, text, 'session-1', 1, 1, 'person', '', null)
}

test('the database path sits under the harness home', () => {
	const home = useTemporaryHome('dsh-soul-db-home-', () => {})
	assert.equal(resolveSoulDir(home), join(home, 'mind'))
	assert.equal(resolveSoulDbPath(home), join(home, 'mind', DB_FILE_NAME))
})

test('a first open creates the file, the live tables and the segmented index', () => {
	const path = temporaryDbPath()
	assert.equal(existsSync(path), false)
	const db = openDatabase(path)
	opened.push(db)
	assert.equal(existsSync(path), true)

	const names = db
		.prepare(`SELECT name, type FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name`)
		.all()
	const byName = new Map(names.map((row) => [row.name, row.type]))
	assert.equal(byName.get('raw'), 'table')
	assert.equal(byName.get('raw_fts_seg'), 'table')
	// The trigram index is retired: a fresh file neither creates it nor the
	// triggers that fed it, and an old file keeps whatever it had until the
	// open path retires it safely.
	assert.equal(byName.get('raw_fts'), undefined, 'a retired index is not created')
	for (const trigger of ['raw_fts_insert', 'raw_fts_delete', 'raw_fts_update']) {
		assert.equal(byName.get(trigger), undefined, trigger + ' is not created')
	}
	// The summary table was retired with the rest of the old memory layer: a
	// fresh file must not carry it, and an old file keeps whatever it had.
	assert.equal(byName.get('memory'), undefined, 'a retired table is not created')
})

test('the schema carries the columns the spec names', () => {
	const db = temporaryDatabase()
	const columns = (table) =>
		db
			.prepare('PRAGMA table_info(' + table + ')')
			.all()
			.map((row) => row.name)
	assert.deepEqual(columns('raw'), [
		'id',
		'text',
		'session_id',
		'seq',
		'ts',
		'scope_kind',
		'scope_key',
		'topic_key',
		'embedding',
		// Added in M3 so a forgotten fragment can be filtered out of retrieval;
		// §7.1's own `CREATE TABLE raw` omits it while its prose requires it.
		'deleted_at',
		// Added in M4: who said it — retrieval weights the person's own words
		// above the model's prose — and how often the fragment has been recalled.
		'role',
		'use_count',
		'last_used_at',
		'retired_at',
	])
	assert.deepEqual(columns('mem_fact'), [
		'id',
		'scope_kind',
		'scope_key',
		'subject',
		'predicate',
		'object',
		'summary',
		'event_ts',
		'valid_from',
		'valid_to',
		'supersedes_id',
		'source_raw_ids',
		'confidence',
		'pinned',
		'hit_count',
		'last_hit_at',
		'origin',
	])
	assert.deepEqual(columns('tool_digest'), [
		'id',
		'session_id',
		'seq',
		'ts',
		'scope_kind',
		'scope_key',
		'summary',
		'entities',
		'deleted_at',
		'retired_at',
		'task_hint',
		'source_raw_ids',
		'status',
		'meta_json',
		'episode_id',
		'superseded_by',
		'supersession_reason',
		'git_branch',
		'git_head',
	])
	assert.deepEqual(columns('aux_vec'), [
		'ref_type',
		'ref_id',
		'scope_kind',
		'scope_key',
		'text_hash',
		'embedding',
		'ts',
	])
})

test('the segmented index is contentless and tokenizes with unicode61', () => {
	const db = temporaryDatabase()
	const sql = db.prepare(`SELECT sql FROM sqlite_master WHERE name = 'raw_fts_seg'`).get().sql
	// The text lives in `raw` and nowhere else, so the index has to be
	// contentless — and `contentless_delete` is what makes a plain DELETE by
	// rowid legal on such a table.
	assert.match(sql, /content\s*=\s*''/)
	assert.match(sql, /contentless_delete\s*=\s*1/)
	assert.match(sql, /unicode61/)
	assert.doesNotMatch(sql, /trigram/)
})

test('a raw insert reaches the index, and a Chinese substring finds it back', () => {
	const db = temporaryDatabase()
	insertRaw(db, 'r_1', '我讨厌看长篇大论，给我短一点的回答')
	db.prepare('INSERT INTO raw_fts_seg (rowid, tokens) VALUES (?, ?)').run(
		1,
		tokenizeForIndex('我讨厌看长篇大论，给我短一点的回答'),
	)
	const hits = db
		.prepare(
			'SELECT raw.id AS id, bm25(raw_fts_seg) AS score FROM raw_fts_seg JOIN raw ON raw.rowid = raw_fts_seg.rowid WHERE raw_fts_seg MATCH ? ORDER BY score',
		)
		.all('"长篇"')
	assert.equal(hits.length, 1)
	assert.equal(hits[0].id, 'r_1')
	// BM25 is negative and smaller-is-better; the fusion leg in M4 negates it.
	assert.ok(hits[0].score < 0)
})

test('the index follows a re-index and a delete by rowid', () => {
	const db = temporaryDatabase()
	insertRaw(db, 'r_1', '这个仓库用 pnpm')
	const rowid = db.prepare('SELECT rowid FROM raw WHERE id = ?').get('r_1').rowid
	const count = (term) =>
		db.prepare('SELECT COUNT(*) AS n FROM raw_fts_seg WHERE raw_fts_seg MATCH ?').get('"' + term + '"').n
	const reindex = (text) => {
		db.prepare('DELETE FROM raw_fts_seg WHERE rowid = ?').run(rowid)
		db.prepare('INSERT INTO raw_fts_seg (rowid, tokens) VALUES (?, ?)').run(rowid, tokenizeForIndex(text))
	}

	reindex('这个仓库用 pnpm')
	assert.equal(count('pnpm'), 1)

	reindex('这个仓库用 npm')
	assert.equal(count('pnpm'), 0)
	assert.equal(count('npm'), 1)

	db.prepare('DELETE FROM raw_fts_seg WHERE rowid = ?').run(rowid)
	assert.equal(count('npm'), 0)
})

test('the schema is idempotent and the data survives a reopen', () => {
	const path = temporaryDbPath()
	const first = openDatabase(path)
	insertRaw(first, 'r_keep', '关掉再开还在')
	const before = first.prepare('SELECT COUNT(*) AS n FROM sqlite_master').get().n
	first.close()

	const second = openDatabase(path)
	opened.push(second)
	assert.equal(second.prepare('SELECT COUNT(*) AS n FROM sqlite_master').get().n, before)
	assert.equal(second.prepare('SELECT text FROM raw WHERE id = ?').get('r_keep').text, '关掉再开还在')
})

test('a file written before a live table existed gains it on the next open', () => {
	const path = temporaryDbPath()
	const first = openDatabase(path)
	// The file as an older version left it: no action stream, and no version
	// stamp either — the fast path must not skip the upgrade for such a file.
	first.exec('DROP TABLE activity')
	first.exec('PRAGMA user_version = 0')
	assert.equal(first.prepare(`SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'activity'`).get().n, 0)
	first.close()

	const second = openDatabase(path)
	opened.push(second)
	assert.doesNotThrow(() => second.prepare('SELECT id, ts FROM activity').all())
})

test('a raw table written before M3 gains deleted_at on the next open', () => {
	const path = temporaryDbPath()
	const first = openDatabase(path)
	// The file as ticket 02 left it: a `raw` with no soft-delete column at
	// all. Dropping and recreating is how the old shape is reproduced without
	// a second copy of the old schema living in the tests.
	first.exec('DROP TABLE raw_fts_seg')
	first.exec('DROP TABLE raw')
	first.exec(
		'CREATE TABLE raw (id TEXT PRIMARY KEY, text TEXT, session_id TEXT, seq INTEGER, ts INTEGER, scope_kind TEXT, scope_key TEXT, topic_key TEXT, embedding BLOB)',
	)
	first.prepare('INSERT INTO raw (id, text, session_id, seq, ts, scope_kind, scope_key) VALUES (?, ?, ?, ?, ?, ?, ?)')
		.run('r_old', '一句老原话', 'session-1', 1, 1, 'person', '')
	// An older file carries no version stamp, so the next open has to upgrade it.
	first.exec('PRAGMA user_version = 0')
	first.close()

	const second = openDatabase(path)
	opened.push(second)
	const row = second.prepare('SELECT text, deleted_at AS deletedAt FROM raw WHERE id = ?').get('r_old')
	assert.equal(row.text, '一句老原话', 'the migration adds a column, it does not rebuild the table')
	assert.equal(row.deletedAt, null)
	// Idempotent: opening again must not try the ALTER a second time.
	assert.doesNotThrow(() => second.prepare('SELECT id, deleted_at FROM raw').all())
})

test('a raw table written before M4 gains role and the usage counters', () => {
	const path = temporaryDbPath()
	const first = openDatabase(path)
	// The file as M3 left it: a `raw` with the soft-delete column and nothing
	// about who was speaking.
	first.exec('DROP TABLE raw_fts_seg')
	first.exec('DROP TABLE raw')
	first.exec(
		'CREATE TABLE raw (id TEXT PRIMARY KEY, text TEXT, session_id TEXT, seq INTEGER, ts INTEGER, scope_kind TEXT, scope_key TEXT, topic_key TEXT, embedding BLOB, deleted_at INTEGER)',
	)
	first.prepare(
		'INSERT INTO raw (id, text, session_id, seq, ts, scope_kind, scope_key) VALUES (?, ?, ?, ?, ?, ?, ?)',
	).run('r_old', '一句老原话', 'session-1', 1, 1, 'person', '')
	first.exec('PRAGMA user_version = 0')
	first.close()

	const second = openDatabase(path)
	opened.push(second)
	const row = second
		.prepare('SELECT text, role, use_count AS useCount, last_used_at AS lastUsedAt FROM raw WHERE id = ?')
		.get('r_old')
	assert.equal(row.text, '一句老原话', 'the migration adds columns, it does not rebuild the table')
	// A row written before anyone recorded the speaker has no speaker. Null is
	// the honest answer, and retrieval reads it as "no opinion".
	assert.equal(row.role, null)
	assert.equal(row.useCount, null)
	assert.equal(row.lastUsedAt, null)
})

test('the database runs in WAL mode', () => {
	const db = temporaryDatabase()
	assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal')
})

test('every schema statement is idempotent on a built database', () => {
	const path = temporaryDbPath()
	const db = openDatabase(path)
	opened.push(db)
	for (const statement of SCHEMA_STATEMENTS) {
		assert.doesNotThrow(() => db.exec(statement), statement.slice(0, 40))
	}
	// Reopening runs the whole list again; the object count must not move.
	const objects = db.prepare('SELECT COUNT(*) AS n FROM sqlite_master').get().n
	const again = openDatabase(path)
	opened.push(again)
	assert.equal(again.prepare('SELECT COUNT(*) AS n FROM sqlite_master').get().n, objects)
})

test('a database written before M5 gains its vector column and keeps its rows', () => {
	// The shape an M4-era file actually had: `memory` without `embedding`. The
	// upgrade has to be additive — the alternative is every existing user losing
	// the memories they had been collecting, to a column they did not ask for.
	const path = temporaryDbPath('dsh-soul-upgrade-')
	// `temporaryDbPath` deliberately leaves the parent absent, because creating it
	// is the schema layer's job; this test writes the *old* file by hand first, so
	// it has to make the directory itself.
	mkdirSync(dirname(path), { recursive: true })
	const old = new DatabaseSync(path)
	old.exec(`CREATE TABLE memory (id TEXT PRIMARY KEY, text TEXT, kind TEXT, keys TEXT,
		scope_kind TEXT, scope_key TEXT, provenance TEXT, raw_ids TEXT, source TEXT,
		confidence REAL, status TEXT, pinned INTEGER, created_at INTEGER, updated_at INTEGER,
		last_used_at INTEGER, use_count INTEGER, deleted_at INTEGER)`)
	old.exec(
		"INSERT INTO memory (id, text, status, scope_kind, scope_key, confidence, created_at)" +
			" VALUES ('m_old', '老的一条', 'active', 'person', '', 1, 123)",
	)
	old.close()

	const upgraded = openDatabase(path)
	opened.push(upgraded)
	const columns = upgraded.prepare('PRAGMA table_info(memory)').all().map((column) => column.name)
	assert.ok(columns.includes('embedding'), 'the new column is added')
	assert.deepEqual(
		upgraded.prepare('SELECT id, text, status, created_at FROM memory').all().map((row) => ({ ...row })),
		[{ id: 'm_old', text: '老的一条', status: 'active', created_at: 123 }],
		'nothing about the existing row changed'
	)
	// And the new column reads as "no vector" rather than as an error: the
	// near-duplicate gate falls back to its literal half for these.
	assert.deepEqual(upgraded.prepare('SELECT embedding FROM memory').all().map((row) => row.embedding), [null])
})

test('schema v5->v6 migration creates mandatory VACUUM INTO backup, adds new columns & aux_vec, and aborts if backup fails', () => {
	assert.equal(SCHEMA_VERSION, 9)
	const path = temporaryDbPath('dsh-soul-v6-upgrade-')
	mkdirSync(dirname(path), { recursive: true })
	const old = new DatabaseSync(path)
	old.exec(`CREATE TABLE raw (id TEXT PRIMARY KEY, text TEXT, session_id TEXT, seq INTEGER, ts INTEGER,
		scope_kind TEXT, scope_key TEXT, topic_key TEXT, embedding BLOB, deleted_at INTEGER,
		role TEXT, use_count INTEGER, last_used_at INTEGER)`)
	old.exec(`CREATE TABLE mem_fact (id TEXT PRIMARY KEY, scope_kind TEXT NOT NULL, scope_key TEXT NOT NULL,
		subject TEXT NOT NULL, predicate TEXT NOT NULL, object TEXT NOT NULL, summary TEXT NOT NULL,
		event_ts INTEGER NOT NULL, valid_from INTEGER NOT NULL, valid_to INTEGER, supersedes_id TEXT,
		source_raw_ids TEXT, confidence REAL NOT NULL DEFAULT 0.9, pinned INTEGER NOT NULL DEFAULT 0,
		hit_count INTEGER NOT NULL DEFAULT 0, last_hit_at INTEGER)`)
	old.exec(`CREATE TABLE tool_digest (id TEXT PRIMARY KEY, session_id TEXT, seq INTEGER, ts INTEGER NOT NULL,
		scope_kind TEXT NOT NULL, scope_key TEXT NOT NULL, summary TEXT NOT NULL, entities TEXT)`)
	old.exec(`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL)`)
	old.exec("INSERT INTO raw (id, text, ts, scope_kind, scope_key) VALUES ('r_v5', '老原话', 100, 'person', '')")
	old.exec("INSERT INTO mem_fact (id, scope_kind, scope_key, subject, predicate, object, summary, event_ts, valid_from) VALUES ('f_v5', 'person', '', 'S', 'P', 'O', 'S · P：O', 100, 100)")
	old.exec('PRAGMA user_version = 5')
	old.close()

	const upgraded = openDatabase(path)
	opened.push(upgraded)
	assert.equal(existsSync(path + '.pre-v6.bak'), true, 'pre-v6 VACUUM INTO backup was created')
	assert.equal(existsSync(path + '.pre-v7.bak'), true, 'pre-v7 VACUUM INTO backup was created')
	assert.equal(upgraded.prepare('PRAGMA user_version').get().user_version, 9)
	assert.equal(upgraded.prepare("SELECT origin FROM mem_fact WHERE id = 'f_v5'").get().origin, 'doc')
	assert.equal(upgraded.prepare("SELECT retired_at FROM raw WHERE id = 'r_v5'").get().retired_at, null)
	assert.doesNotThrow(() => upgraded.prepare('SELECT ref_type, ref_id FROM aux_vec').all())
	upgraded.prepare('INSERT INTO meta (key, value, updated_at) VALUES (?, ?, ?)').run(EMBED_MODEL_FINGERPRINT_KEY, 'bge-small-zh-v1.5:512', 123)
	assert.equal(
		upgraded.prepare('SELECT value FROM meta WHERE key = ?').get(EMBED_MODEL_FINGERPRINT_KEY).value,
		'bge-small-zh-v1.5:512',
	)

	// Mandatory backup failure aborts v5->v6 migration before any DDL runs.
	const failPath = temporaryDbPath('dsh-soul-v6-fail-')
	mkdirSync(dirname(failPath), { recursive: true })
	const old2 = new DatabaseSync(failPath)
	old2.exec('CREATE TABLE raw (id TEXT PRIMARY KEY, text TEXT)')
	old2.exec('PRAGMA user_version = 5')
	old2.close()
	// Make `<failPath>.pre-v6.bak` a non-empty directory so atomicProduce's renameSync fails.
	mkdirSync(failPath + '.pre-v6.bak', { recursive: true })
	writeFileSync(join(failPath + '.pre-v6.bak', 'blocker.txt'), 'lock', 'utf8')
	assert.throws(() => openDatabase(failPath), /pre-v6 backup/)
	const check = new DatabaseSync(failPath)
	opened.push(check)
	assert.equal(check.prepare('PRAGMA user_version').get().user_version, 5, 'user_version unchanged after aborted migration')
})
