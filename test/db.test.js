/**
 * Tests for the schema layer.
 *
 * Everything here runs against a temporary database file and no harness: the
 * seam is `openDatabase(path)`, and what it owes the rest of the plugin is a
 * file that exists, a shape that matches the spec, and an FTS5 index that is
 * actually wired to the table it indexes.
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { after, test } from 'node:test'

import {
	DB_FILE_NAME,
	SCHEMA_STATEMENTS,
	openDatabase,
	resolveSoulDbPath,
	resolveSoulDir,
} from '../src/db.js'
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

test('a first open creates the file, both tables, the index and its triggers', () => {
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
	assert.equal(byName.get('memory'), 'table')
	assert.equal(byName.get('raw_fts'), 'table')
	for (const trigger of ['raw_fts_insert', 'raw_fts_delete', 'raw_fts_update']) {
		assert.equal(byName.get(trigger), 'trigger', trigger + ' exists')
	}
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
	])
	assert.deepEqual(columns('memory'), [
		'id',
		'text',
		'kind',
		'keys',
		'scope_kind',
		'scope_key',
		'provenance',
		'raw_ids',
		'source',
		'confidence',
		'status',
		'pinned',
		'created_at',
		'updated_at',
		'last_used_at',
		'use_count',
		'deleted_at',
		// Added in M5: the near-duplicate gate compares a new summary against
		// the existing ones by meaning, and no text column can answer that.
		'embedding',
		// Ticket 85 follow-up: a summary's own injection counter (panel display),
		// kept apart from `use_count` so retrieval's ranking cannot move.
		'inject_count',
		'inject_last_at',
		// Ticket 105: how often a summary was actually retrieved for a question
		// (the 「真使用」 signal), read only by the opt-in learned ranking.
		'hit_count',
		'hit_last_at',
	])
})

test('the full-text index uses the trigram tokenizer', () => {
	const db = temporaryDatabase()
	const sql = db.prepare(`SELECT sql FROM sqlite_master WHERE name = 'raw_fts'`).get().sql
	// unicode61 indexes a whole CJK run as one token and matches nothing in
	// Chinese; the whole point of choosing trigram is that this line says so.
	assert.match(sql, /tokenize\s*=\s*'trigram'/)
	assert.doesNotMatch(sql, /unicode61/)
})

test('a raw insert reaches the index, and a Chinese substring finds it back', () => {
	const db = temporaryDatabase()
	insertRaw(db, 'r_1', '我讨厌看长篇大论，给我短一点的回答')
	const hits = db
		.prepare(
			'SELECT raw.id AS id, bm25(raw_fts) AS score FROM raw_fts JOIN raw ON raw.rowid = raw_fts.rowid WHERE raw_fts MATCH ? ORDER BY score',
		)
		.all('长篇大论')
	assert.equal(hits.length, 1)
	assert.equal(hits[0].id, 'r_1')
	// BM25 is negative and smaller-is-better; the fusion leg in M4 negates it.
	assert.ok(hits[0].score < 0)
})

test('the index follows updates and deletes', () => {
	const db = temporaryDatabase()
	insertRaw(db, 'r_1', '这个仓库用 pnpm')
	assert.equal(
		db.prepare('SELECT COUNT(*) AS n FROM raw_fts WHERE raw_fts MATCH ?').get('pnpm').n,
		1,
	)

	db.prepare('UPDATE raw SET text = ? WHERE id = ?').run('这个仓库用 npm', 'r_1')
	assert.equal(db.prepare('SELECT COUNT(*) AS n FROM raw_fts WHERE raw_fts MATCH ?').get('pnpm').n, 0)
	assert.equal(db.prepare('SELECT COUNT(*) AS n FROM raw_fts WHERE raw_fts MATCH ?').get('npm').n, 1)

	db.prepare('DELETE FROM raw WHERE id = ?').run('r_1')
	assert.equal(db.prepare('SELECT COUNT(*) AS n FROM raw_fts WHERE raw_fts MATCH ?').get('npm').n, 0)
})

test('the schema is idempotent and the data survives a reopen', () => {
	const path = temporaryDbPath()
	const first = openDatabase(path)
	first
		.prepare(
			'INSERT INTO memory (id, text, kind, keys, scope_kind, scope_key, provenance, raw_ids, source, confidence, status, pinned, created_at, updated_at, last_used_at, use_count, deleted_at) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, 0, ?, ?, NULL, 0, NULL)',
		)
		.run('m_keep', '关掉再开还在', 'note', '[]', 'person', '', '[]', 'user', 1, 'active', 10, 10)
	const before = first.prepare('SELECT COUNT(*) AS n FROM sqlite_master').get().n
	first.close()

	const second = openDatabase(path)
	opened.push(second)
	assert.equal(second.prepare('SELECT COUNT(*) AS n FROM sqlite_master').get().n, before)
	assert.equal(second.prepare('SELECT text FROM memory WHERE id = ?').get('m_keep').text, '关掉再开还在')
})

test('a file written before the tier history existed gains it on the next open', () => {
	const path = temporaryDbPath()
	const first = openDatabase(path)
	// The file as ticket 02 left it: two tables and the index, no scope_change.
	first.exec('DROP TABLE scope_change')
	assert.equal(first.prepare(`SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'scope_change'`).get().n, 0)
	first.close()

	const second = openDatabase(path)
	opened.push(second)
	assert.doesNotThrow(() => second.prepare('SELECT id, undone_at FROM scope_change').all())
})

test('a raw table written before M3 gains deleted_at on the next open', () => {
	const path = temporaryDbPath()
	const first = openDatabase(path)
	// The file as ticket 02 left it: a `raw` with no soft-delete column at
	// all. Dropping and recreating is how the old shape is reproduced without
	// a second copy of the old schema living in the tests.
	first.exec('DROP TABLE raw_fts')
	first.exec('DROP TABLE raw')
	first.exec(
		'CREATE TABLE raw (id TEXT PRIMARY KEY, text TEXT, session_id TEXT, seq INTEGER, ts INTEGER, scope_kind TEXT, scope_key TEXT, topic_key TEXT, embedding BLOB)',
	)
	first.prepare('INSERT INTO raw (id, text, session_id, seq, ts, scope_kind, scope_key) VALUES (?, ?, ?, ?, ?, ?, ?)')
		.run('r_old', '一句老原话', 'session-1', 1, 1, 'person', '')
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
	first.exec('DROP TABLE raw_fts')
	first.exec('DROP TABLE raw')
	first.exec(
		'CREATE TABLE raw (id TEXT PRIMARY KEY, text TEXT, session_id TEXT, seq INTEGER, ts INTEGER, scope_kind TEXT, scope_key TEXT, topic_key TEXT, embedding BLOB, deleted_at INTEGER)',
	)
	first.prepare(
		'INSERT INTO raw (id, text, session_id, seq, ts, scope_kind, scope_key) VALUES (?, ?, ?, ?, ?, ?, ?)',
	).run('r_old', '一句老原话', 'session-1', 1, 1, 'person', '')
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
