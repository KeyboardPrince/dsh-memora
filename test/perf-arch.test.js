/**
 * Tests for the performance architecture: the latencies and the invariants the
 * optimization is supposed to buy, pinned so a later change cannot quietly
 * give them back.
 *
 * Every test here runs offline and never touches a real `mind.db`: the model
 * is a fixture worker and the databases are `:memory:` or a temporary
 * directory.
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { apply, STANDING_SECTION } from '../index.js'
import { ACTIVE_TABLES, SCHEMA_VERSION, openDatabase } from '../src/db.js'
import {
	EMBED_CLOSED,
	EMBED_IDLE,
	EMBED_LOADING,
	EMBED_PACKAGE_ENV,
	EMBED_READY,
	EMBED_UNAVAILABLE,
} from '../src/embed-protocol.js'
import { createEmbedder } from '../src/embed.js'
import { resetIdentityCache } from '../src/identity.js'
import { JsonLineWorker } from '../src/json-line-worker.js'
import {
	getMuseSearchCacheStats,
	getStandingSourceStamp,
	resolveMusePaths,
	resolveWorkspaceMemoryLocation,
	searchMuseNotes,
} from '../src/muse-files.js'
import { extractRecallQuery, runProactiveRecall } from '../src/proactive.js'
import { searchRaws } from '../src/retrieve.js'
import { MEMORY_DELTA_SECTION } from '../src/session-cache.js'
import { openStore, ROLE_USER } from '../src/store.js'
import { tokenizeForIndex } from '../src/tokenize.js'

const fixture = (name) => fileURLToPath(new URL('./fixtures/' + name, import.meta.url))
const REAL_WORKER = fileURLToPath(new URL('../src/embed-worker.js', import.meta.url))
const SLOW_BATCH = fixture('embed-slow-batch.js')

// ---- Task 1: request-level timeout and dual-priority worker queue ----

test('embed() enforces waitMs as end-to-end request timeout when worker is already ready', async (t) => {
	const embedder = createEmbedder({ workerPath: SLOW_BATCH })
	t.after(() => embedder.close())

	const warm = await embedder.embed(['预热'], { mode: 'query', waitMs: 5_000 })
	assert.equal(warm?.length, 1, 'the fixture worker is ready before the timing starts')

	// A background batch occupies the worker for a quarter of a second.
	const batch = embedder.embed(['甲', '乙', '丙'], { mode: 'passage', waitMs: 5_000 })
	const started = Date.now()
	const vectors = await embedder.embed(['问题'], { mode: 'query', waitMs: 50 })
	const elapsed = Date.now() - started

	assert.equal(vectors, null, 'a busy worker cannot answer inside the wait budget')
	assert.ok(elapsed < 150, 'the budget bounds the call itself, took ' + elapsed + 'ms')
	assert.equal((await batch)?.length, 3, 'the batch behind it still completes')

	// The abandoned request answers later; that stale line must not disturb the
	// next one, and the worker must not be restarted over it.
	const after = await embedder.embed(['之后'], { mode: 'query', waitMs: 5_000 })
	assert.equal(after?.length, 1, 'the late answer of the abandoned request does not poison the next one')
	assert.equal(embedder.status().state, EMBED_READY)
})

test('embed() enforces minRequestMs floor when awaitReady consumes most of waitMs', async (t) => {
	// The child holds `ready` back until most of the budget is gone, so a budget
	// computed from what is left (300 ms) would time out a request that needs
	// 400 ms; only the floor keeps the answer coming. The margins are wide on
	// purpose: this file runs beside every other suite, and a child process
	// booting under that load must not turn the assertion into a coin toss.
	const embedder = createEmbedder({
		workerPath: SLOW_BATCH,
		env: {
			EMBED_FIXTURE_READY_AT: String(Date.now() + 1_200),
			EMBED_FIXTURE_QUERY_MS: '400',
		},
	})
	t.after(() => embedder.close())

	const vectors = await embedder.embed(['问题'], { mode: 'query', waitMs: 1_500, minRequestMs: 1_000 })
	assert.equal(vectors?.length, 1, 'the request budget is floored, not spent on waiting for readiness')
})

test('embed-worker prioritizes mode=query ahead of queued passage batches', async (t) => {
	const worker = new JsonLineWorker({
		workerPath: REAL_WORKER,
		env: { ...process.env, [EMBED_PACKAGE_ENV]: pathToFileURL(SLOW_BATCH).href },
		protocol: {
			idle: EMBED_IDLE,
			loading: EMBED_LOADING,
			ready: EMBED_READY,
			unavailable: EMBED_UNAVAILABLE,
			closed: EMBED_CLOSED,
		},
		responseKey: 'vectors',
		processName: 'embedding',
		requestTimeoutMs: 20_000,
		coldBackoffMs: 0,
		idleTimeoutMs: 0,
	})
	t.after(() => worker.close())

	worker.start()
	assert.equal(await worker.awaitReady(10_000), true, 'the real worker loads the fixture as its model')

	const order = []
	const issue = (label, payload) =>
		worker.request(payload, 20_000).then((vectors) => {
			order.push(label)
			return vectors
		})

	// Three slow batches queue up first; the query arrives behind all of them.
	const batches = [
		issue('p1', { texts: ['甲', '乙'] }),
		issue('p2', { texts: ['丙', '丁'] }),
		issue('p3', { texts: ['戊', '己'] }),
	]
	const query = issue('q', { texts: ['问题'], mode: 'query' })
	await Promise.all([...batches, query])

	assert.deepEqual(
		order.slice(0, 2),
		['p1', 'q'],
		'a foreground query jumps the queued passage batches, got order ' + order.join(','),
	)
})

// ---- Task 2: parsed-section note cache, 6-source standing stamp, query passthrough ----

/** A harness context that records what `apply` mounts, without starting DSH. */
function fakePluginContext() {
	const sections = []
	const listeners = new Map()
	const ctx = {
		logger: { warn: () => {}, error: () => {} },
		systemPrompt: {
			section(def) {
				sections.push(def)
				return () => {}
			},
		},
		on(event, fn) {
			const list = listeners.get(event) ?? []
			list.push(fn)
			listeners.set(event, list)
			return () => {}
		},
		effect(fn) {
			const dispose = fn()
			return typeof dispose === 'function' ? dispose : () => {}
		},
		inject() {},
		get() {
			return undefined
		},
		tools: {
			guard: () => () => {},
			register: () => () => {},
		},
	}
	return { ctx, sections, listeners }
}

async function assemblePrompt(listeners, context) {
	for (const fn of listeners.get('system-prompt/assemble') ?? []) {
		await fn({}, context, async () => {})
	}
}

function playSessionEvent(listeners, session, event) {
	for (const fn of listeners.get('session/event') ?? []) {
		fn(session, event)
	}
}

test('searchMuseNotes caches parsed sections & token sets by file path in both allWorkspaces and scopeKey modes and invalidates on edit/delete', () => {
	const home = mkdtempSync(join(tmpdir(), 'dsh-perf-notes-'))
	const repo = join(home, 'repo')
	mkdirSync(repo, { recursive: true })
	try {
		const paths = resolveMusePaths(home)
		mkdirSync(join(paths.root, 'topics'), { recursive: true })
		writeFileSync(paths.globalMemory, '# 全体记忆\n\n## 关于你\n- 偏好中文回复\n', 'utf8')
		for (let i = 0; i < 5; i += 1) {
			writeFileSync(
				join(paths.root, 'topics', 'topic-' + i + '.md'),
				'# 专题' + i + '\n\n## 细节\n- 冷备目录在 D 盘 topic' + i + '\n',
				'utf8',
			)
		}
		const ws = resolveWorkspaceMemoryLocation(home, { projectRoot: repo })
		mkdirSync(join(dirname(ws.path), 'topics'), { recursive: true })
		writeFileSync(ws.path, '# 项目记忆\n\n## 约定\n- 备份路径统一放 D 盘\n', 'utf8')
		writeFileSync(
			join(dirname(ws.path), 'topics', 'ws-topic.md'),
			'# 部署\n\n## 踩坑\n- PowerShell 执行策略拦截\n',
			'utf8',
		)

		const first = searchMuseNotes(home, { query: '冷备目录', allWorkspaces: true, limit: 10 })
		assert.ok(first.length > 0, 'the seeded topics are searchable')
		const before = getMuseSearchCacheStats()
		const second = searchMuseNotes(home, { query: '冷备目录', allWorkspaces: true, limit: 10 })
		assert.deepEqual(second, first, 'a cached search answers the same as the cold one')
		const after = getMuseSearchCacheStats()
		assert.ok(after.hits > before.hits, 'the second search is served from the parsed-section cache')
		assert.equal(after.misses, before.misses, 'nothing had to be parsed again')

		// The scopeKey branch assembles its workspace documents from a location, so
		// the cache has a real path to stat there too.
		const scoped = searchMuseNotes(home, { query: '执行策略', scopeKey: ws.scopeKey, limit: 10 })
		assert.ok(scoped.some((hit) => hit.topic === 'ws-topic'))
		const scopedBefore = getMuseSearchCacheStats()
		assert.doesNotThrow(() => searchMuseNotes(home, { query: '执行策略', scopeKey: ws.scopeKey, limit: 10 }))
		const scopedAfter = getMuseSearchCacheStats()
		assert.ok(scopedAfter.hits > scopedBefore.hits, 'the scopeKey branch caches by path as well')

		// An outside edit of the same length still has to be seen immediately.
		const target = join(paths.root, 'topics', 'topic-0.md')
		writeFileSync(target, '# 专题0\n\n## 细节\n- 热备目录在 E 盘 topic0\n', 'utf8')
		const edited = searchMuseNotes(home, { query: '热备目录', allWorkspaces: true, limit: 10 })
		assert.ok(edited.some((hit) => hit.topic === 'topic-0'), 'the new text is searchable at once')
		const stale = searchMuseNotes(home, { query: '冷备目录', allWorkspaces: true, limit: 10 })
		assert.equal(
			stale.some((hit) => hit.text.includes('冷备目录在 D 盘 topic0')),
			false,
			'the text the file no longer holds is gone from the cached index',
		)

		unlinkSync(join(paths.root, 'topics', 'topic-4.md'))
		const afterDelete = searchMuseNotes(home, { query: '冷备目录', allWorkspaces: true, limit: 10 })
		assert.equal(
			afterDelete.some((hit) => hit.topic === 'topic-4'),
			false,
			'a deleted topic is not answered from the cache',
		)
	} finally {
		rmSync(home, { recursive: true, force: true })
	}
})

test('getStandingSourceStamp tracks all 6 inputs (global/workspace MEMORY.md, global/workspace topics/, workspaces.json with ENOENT tolerance, and workspaces/ dir)', () => {
	const home = mkdtempSync(join(tmpdir(), 'dsh-perf-stamp-'))
	const repo = join(home, 'repo')
	mkdirSync(repo, { recursive: true })
	try {
		const paths = resolveMusePaths(home)
		mkdirSync(paths.root, { recursive: true })

		// No workspaces.json yet: a missing input is encoded, never thrown.
		const stamp0 = getStandingSourceStamp(home, repo)
		assert.equal(typeof stamp0, 'string')
		assert.equal(getStandingSourceStamp(home, repo), stamp0, 'a missing workspaces.json is tolerated and stable')

		writeFileSync(paths.globalMemory, '# 全体记忆\n\n## 关于你\n- 偏好中文回复\n', 'utf8')
		const stamp1 = getStandingSourceStamp(home, repo)
		assert.notEqual(stamp1, stamp0, 'global MEMORY.md')

		mkdirSync(join(paths.root, 'topics'), { recursive: true })
		const stamp2 = getStandingSourceStamp(home, repo)
		assert.notEqual(stamp2, stamp1, 'global topics/')

		const ws = resolveWorkspaceMemoryLocation(home, { projectRoot: repo })
		mkdirSync(dirname(ws.path), { recursive: true })
		writeFileSync(ws.path, '# 项目记忆\n\n## 约定\n- 备份路径统一放 D 盘\n', 'utf8')
		const stamp3 = getStandingSourceStamp(home, repo)
		assert.notEqual(stamp3, stamp2, 'workspace MEMORY.md')

		mkdirSync(join(dirname(ws.path), 'topics'), { recursive: true })
		const stamp4 = getStandingSourceStamp(home, repo)
		assert.notEqual(stamp4, stamp3, 'workspace topics/')

		writeFileSync(join(paths.root, 'workspaces.json'), JSON.stringify({ workspaces: [] }), 'utf8')
		const stamp5 = getStandingSourceStamp(home, repo)
		assert.notEqual(stamp5, stamp4, 'workspaces.json')

		const extra = join(paths.workspacesDir, 'other-000000000000')
		mkdirSync(extra, { recursive: true })
		const stamp6 = getStandingSourceStamp(home, repo)
		assert.notEqual(stamp6, stamp5, 'workspaces/ dir')
		renameSync(extra, join(paths.workspacesDir, 'renamed-000000000000'))
		assert.notEqual(getStandingSourceStamp(home, repo), stamp6, 'renaming a workspace directory')
	} finally {
		rmSync(home, { recursive: true, force: true })
	}
})

test('standingSnapshotFor invalidates stamp cache on session/compacted so KV-Cache baseline rebuilds cleanly', async () => {
	const home = mkdtempSync(join(tmpdir(), 'dsh-perf-standing-'))
	const previousHome = process.env.DSH_HOME
	const previousWorker = process.env.SOUL_EMBED_WORKER
	process.env.DSH_HOME = home
	process.env.SOUL_EMBED_WORKER = join(process.cwd(), 'test', 'fixtures', 'embed-missing.js')
	resetIdentityCache()
	const { ctx, sections, listeners } = fakePluginContext()
	try {
		apply(ctx)
		const paths = resolveMusePaths(home)
		mkdirSync(paths.root, { recursive: true })
		writeFileSync(paths.globalMemory, '# 全体记忆\n\n## 关于你\n- 偏好中文回复\n', 'utf8')

		const session = { id: 's-compact', header: {} }
		const context = { agent: { session } }
		const standing = () => sections.find((s) => s.name === STANDING_SECTION).text(context)
		const delta = () => sections.find((s) => s.name === MEMORY_DELTA_SECTION).text(context)

		await assemblePrompt(listeners, context)
		assert.match(standing(), /偏好中文回复/)
		assert.equal(delta(), '')

		writeFileSync(
			paths.globalMemory,
			'# 全体记忆\n\n## 关于你\n- 偏好中文回复\n- 回答尽量带代码示例\n',
			'utf8',
		)
		await assemblePrompt(listeners, context)
		assert.equal(standing().includes('回答尽量带代码示例'), false, 'the prefix stays frozen until compaction')
		assert.match(delta(), /回答尽量带代码示例/)

		playSessionEvent(listeners, session, { type: 'session/compacted', seq: 1, time: Date.now() })
		await assemblePrompt(listeners, context)
		assert.match(standing(), /回答尽量带代码示例/, 'compaction rebuilds the static baseline')
		assert.equal(delta(), '', 'the delta written before compaction is not replayed')
	} finally {
		if (previousHome === undefined) delete process.env.DSH_HOME
		else process.env.DSH_HOME = previousHome
		if (previousWorker === undefined) delete process.env.SOUL_EMBED_WORKER
		else process.env.SOUL_EMBED_WORKER = previousWorker
		resetIdentityCache()
		rmSync(home, { recursive: true, force: true })
	}
})

test('runProactiveRecall respects preExtractedQuery without re-running extractRecallQuery', () => {
	const home = mkdtempSync(join(tmpdir(), 'dsh-perf-recall-'))
	try {
		const paths = resolveMusePaths(home)
		mkdirSync(join(paths.root, 'topics'), { recursive: true })
		writeFileSync(
			join(paths.root, 'topics', 'backup.md'),
			'# 备份专题\n\n## 冷备\n- 数据库备份路径：冷备目录统一放 D 盘\n',
			'utf8',
		)

		const prompt = '上次数据库备份路径放在哪里了'
		const extracted = extractRecallQuery(prompt)
		assert.notEqual(extracted, '', 'the prompt yields a query to reuse')

		const baseline = runProactiveRecall({ home, prompt })
		assert.ok(baseline.clues.length > 0, 'the default path recalls the backup topic')
		const reused = runProactiveRecall({ home, prompt, preExtractedQuery: extracted })
		assert.deepEqual(reused, baseline, 'the same query, extracted once, recalls exactly the same clues')

		const ignored = runProactiveRecall({ home, prompt, preExtractedQuery: '完全不相关的检索词' })
		assert.deepEqual(ignored, { block: '', refs: [], clues: [] }, 'the caller-supplied query is the one that is used')
	} finally {
		rmSync(home, { recursive: true, force: true })
	}
})

// ---- Task 3: json_each statement-cache shape and batched versionCount ----

test('getRawsByIds and searchRawByVector do not grow stmtCache across varying id list lengths', () => {
	const dir = mkdtempSync(join(tmpdir(), 'dsh-perf-stmt-'))
	const store = openStore(join(dir, 'mind', 'mind.db'))
	try {
		const ids = []
		for (let i = 0; i < 31; i += 1) {
			const id = store.insertRaw({ text: '第 ' + i + ' 条原话', role: ROLE_USER, ts: 1_000 + i })
			store.setRawEmbedding(id, [Math.cos(i), Math.sin(i), 0.5, 0.25])
			ids.push(id)
		}

		const beforeIds = store.stmtCacheSize()
		for (const n of [1, 3, 7, 15, 31]) {
			assert.equal(store.getRawsByIds(ids.slice(0, n)).length, n, n + ' ids come back')
		}
		const idGrowth = store.stmtCacheSize() - beforeIds
		assert.ok(idGrowth <= 2, 'getRawsByIds prepared ' + idGrowth + ' extra statements')

		const beforeVec = store.stmtCacheSize()
		for (const k of [1, 3, 7, 15, 31]) {
			assert.equal(store.searchRawByVector({ vector: [1, 0, 0, 0], topK: k }).length, k, k + ' hits come back')
		}
		const vecGrowth = store.stmtCacheSize() - beforeVec
		assert.ok(vecGrowth <= 2, 'searchRawByVector prepared ' + vecGrowth + ' extra statements')
	} finally {
		store.close()
		rmSync(dir, { recursive: true, force: true })
	}
})

test('listFacts computes identical versionCount in batch for ASCII, CJK, and non-ASCII Unicode subjects', () => {
	const dir = mkdtempSync(join(tmpdir(), 'dsh-perf-facts-'))
	const store = openStore(join(dir, 'mind', 'mind.db'))
	try {
		const seed = (subject, predicate, versions) => {
			for (let v = 0; v < versions; v += 1) {
				store.upsertFact({ subject, predicate, object: '第 ' + v + ' 版', eventTs: 1_000 + v })
			}
		}
		seed('SQLite', '存储引擎', 3)
		seed('存储架构', '选型', 2)
		seed('ÉCOLE', '备注', 3)
		seed('Ärger', '备注', 3)

		const countsOf = (rows, subject) => rows.filter((row) => row.subject === subject).map((row) => row.versionCount)
		const all = store.listFacts({ status: 'all', limit: 200 }).rows
		const active = store.listFacts({ status: 'active', limit: 200 }).rows

		assert.deepEqual(countsOf(all, 'SQLite'), [3, 3, 3])
		assert.deepEqual(countsOf(all, '存储架构'), [2, 2])
		assert.deepEqual(countsOf(all, 'ÉCOLE'), [3, 3, 3])
		assert.deepEqual(countsOf(all, 'Ärger'), [3, 3, 3])
		assert.deepEqual(countsOf(active, 'SQLite'), [3])
		assert.deepEqual(countsOf(active, '存储架构'), [2])
		assert.deepEqual(countsOf(active, 'ÉCOLE'), [3])
		assert.deepEqual(countsOf(active, 'Ärger'), [3])
	} finally {
		store.close()
		rmSync(dir, { recursive: true, force: true })
	}
})

// ---- Task 4: PRAGMA user_version fast path and the 13 dead legacy tables ----

/** The tables an earlier version created that nothing in the plugin reads or writes any more. */
const DEAD_LEGACY_TABLES = [
	'memory',
	'memory_fts',
	'scope_change',
	'repair',
	'memory_merge',
	'extract_cache',
	'extraction_state',
	'narrative',
	'injection',
	'raw_track',
	'raw_track_event',
	'project_note',
	'retrieval_trace',
]

test('openDatabase sets PRAGMA user_version, opens fresh DB cleanly without POST_UPGRADE_INDEX errors, and omits 13 dead legacy tables', () => {
	const dir = mkdtempSync(join(tmpdir(), 'dsh-perf-schema-'))
	const db = openDatabase(join(dir, 'mind', 'mind.db'))
	try {
		assert.equal(db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION, 'the version is stamped')
		const names = new Set(
			db
				.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`)
				.all()
				.map((row) => row.name),
		)
		for (const dead of DEAD_LEGACY_TABLES) {
			assert.equal(names.has(dead), false, dead + ' is not created in a fresh database')
		}
		assert.equal(ACTIVE_TABLES.length, 12, 'twelve tables are still live')
		for (const active of ACTIVE_TABLES) {
			assert.equal(names.has(active), true, active + ' exists')
		}
	} finally {
		db.close()
		rmSync(dir, { recursive: true, force: true })
	}
})

test('openDatabase preserves legacy and unrecognized tables untouched when opening a pre-v2 database', () => {
	const dir = mkdtempSync(join(tmpdir(), 'dsh-perf-legacy-'))
	const path = join(dir, 'mind', 'mind.db')
	mkdirSync(dirname(path), { recursive: true })
	const old = new DatabaseSync(path)
	try {
		old.exec(`CREATE TABLE memory (id TEXT PRIMARY KEY, text TEXT, kind TEXT, keys TEXT,
			scope_kind TEXT, scope_key TEXT, provenance TEXT, raw_ids TEXT, source TEXT,
			confidence REAL, status TEXT, pinned INTEGER, created_at INTEGER, updated_at INTEGER,
			last_used_at INTEGER, use_count INTEGER, deleted_at INTEGER)`)
		old.exec(`INSERT INTO memory (id, text) VALUES ('m_old', '老的一条')`)
		old.exec('CREATE TABLE project_note (scope_key TEXT PRIMARY KEY, text TEXT, updated_at INTEGER)')
		old.exec(`INSERT INTO project_note (scope_key, text) VALUES ('k1', '老笔记')`)
		old.exec('CREATE TABLE note_section (id TEXT PRIMARY KEY, text TEXT)')
		old.exec(`INSERT INTO note_section (id, text) VALUES ('n1', '遗留分节')`)
		old.exec(`CREATE VIRTUAL TABLE note_section_fts USING fts5(text)`)
		old.exec('PRAGMA user_version = 0')
	} finally {
		old.close()
	}

	const db = openDatabase(path)
	try {
		assert.equal(db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION, 'the old file is upgraded')
		assert.equal(db.prepare('SELECT text FROM memory WHERE id = ?').get('m_old').text, '老的一条')
		assert.equal(db.prepare('SELECT text FROM project_note WHERE scope_key = ?').get('k1').text, '老笔记')
		assert.equal(db.prepare('SELECT text FROM note_section WHERE id = ?').get('n1').text, '遗留分节')
		assert.doesNotThrow(() => db.prepare('SELECT rowid FROM note_section_fts').all(), 'the unknown FTS table survives')
	} finally {
		db.close()
		rmSync(dir, { recursive: true, force: true })
	}
})

// ---- Task 5: contentless raw_fts_seg and startup-only raw_fts retirement ----

/**
 * Write a file that looks the way an older version left it: `raw_fts` with its
 * three triggers, twenty fragments, and a segmented index that is contentless
 * only when the caller says so.
 *
 * @param path - where the database file goes.
 * @param options - `contentless` keeps `raw_fts_seg` on the new shape.
 */
function seedLegacyFtsFile(path, { contentless }) {
	const store = openStore(path)
	const texts = []
	for (let i = 0; i < 20; i += 1) {
		const text = '第 ' + i + ' 条原话 冷备目录'
		texts.push(text)
		store.insertRaw({ text, role: ROLE_USER, ts: 1_000 + i })
	}
	store.close()

	const legacy = new DatabaseSync(path)
	try {
		if (!contentless) {
			legacy.exec('DROP TABLE raw_fts_seg')
			legacy.exec(
				`CREATE VIRTUAL TABLE raw_fts_seg USING fts5(tokens, tokenize='unicode61 remove_diacritics 2')`,
			)
			const ins = legacy.prepare('INSERT INTO raw_fts_seg (rowid, tokens) VALUES (?, ?)')
			texts.forEach((text, index) => ins.run(index + 1, tokenizeForIndex(text)))
		}
		legacy.exec(`CREATE VIRTUAL TABLE raw_fts USING fts5(text, content=raw, content_rowid=rowid, tokenize='trigram')`)
		legacy.exec(`CREATE TRIGGER raw_fts_insert AFTER INSERT ON raw BEGIN
			INSERT INTO raw_fts (rowid, text) VALUES (new.rowid, new.text);
		END`)
		legacy.exec(`CREATE TRIGGER raw_fts_delete AFTER DELETE ON raw BEGIN
			INSERT INTO raw_fts (raw_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
		END`)
		legacy.exec(`CREATE TRIGGER raw_fts_update AFTER UPDATE OF text ON raw BEGIN
			INSERT INTO raw_fts (raw_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
			INSERT INTO raw_fts (rowid, text) VALUES (new.rowid, new.text);
		END`)
		// An old file says it has caught up with every fragment, so only the
		// rebuild that drops the contentful index may move this watermark.
		legacy.exec(
			`INSERT INTO meta (key, value, updated_at) VALUES ('fts_seg_v1_rowid', '20', 0)
			 ON CONFLICT(key) DO UPDATE SET value = '20', updated_at = 0`,
		)
		legacy.exec('PRAGMA user_version = 0')
	} finally {
		legacy.close()
	}
}

test('fresh DB uses contentless raw_fts_seg, omits raw_fts triggers, and searchRawText still throws TypeError on empty match', () => {
	const dir = mkdtempSync(join(tmpdir(), 'dsh-perf-fts-'))
	const store = openStore(join(dir, 'mind', 'mind.db'))
	try {
		const objects = new Map(
			store.db
				.prepare(`SELECT name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'`)
				.all()
				.map((row) => [row.name, row.sql]),
		)
		assert.equal(objects.get('raw_fts'), undefined, 'a fresh database no longer creates the trigram index')
		assert.equal(objects.get('raw_fts_insert'), undefined, 'nor the trigger that fed it')
		const segSql = String(objects.get('raw_fts_seg') ?? '')
		assert.match(segSql, /content\s*=\s*''/, 'the segmented index keeps no copy of the text')
		assert.match(segSql, /contentless_delete\s*=\s*1/, 'so a row is deleted by rowid alone')

		assert.throws(() => store.searchRawText({}), TypeError, 'the parameter check still runs first')
		assert.deepEqual(store.searchRawText({ match: '长篇大论' }), [], 'a valid match answers with nothing')

		const kept = store.insertRaw({
			text: '备份路径改成 D 盘\n┌─ 全体记忆\n- 旧注入词\n└─',
			role: ROLE_USER,
			ts: 1_000,
		})
		const purged = store.insertRaw({ text: '待回收的孤立词', role: ROLE_USER, ts: 2_000 })

		assert.doesNotThrow(() => store.stripEchoRaws(), 're-indexing a stripped row deletes from a contentless index')
		assert.doesNotThrow(() => {
			store.softDeleteRaw(purged)
			store.purgeDeletedRaws({ all: true })
		}, 'purging a fragment deletes from a contentless index')

		const recalls = (query) => {
			const seg = store.searchRawSegmented({ query, limit: 20 })
			return [...seg.andHits, ...seg.orHits].map((row) => row.id)
		}
		assert.equal(recalls('旧注入词').includes(kept), false, 'the stripped words left the index')
		assert.equal(recalls('备份路径').includes(kept), true, 'the words that survived are still indexed')
		assert.equal(recalls('孤立词').length, 0, 'a purged fragment leaves nothing behind')
	} finally {
		store.close()
		rmSync(dir, { recursive: true, force: true })
	}
})

test('searchRaws recalls 2-char CJK, code identifiers, 1-char CJK, and mid-word English substrings without raw_fts', () => {
	const dir = mkdtempSync(join(tmpdir(), 'dsh-perf-seg-'))
	const store = openStore(join(dir, 'mind', 'mind.db'))
	try {
		store.insertRaw({ text: 'SQLite WAL 模式', role: ROLE_USER, ts: 1_000 })
		store.insertRaw({ text: '排查 listRawPage 瓶颈', role: ROLE_USER, ts: 2_000 })
		store.insertRaw({ text: '冷备目录', role: ROLE_USER, ts: 3_000 })
		assert.equal(store.hasTrigramFts(), false, 'the trigram leg is gone')

		const textsFor = (query) => searchRaws(store, { query, limit: 8 }).rows.map((row) => row.text)
		assert.deepEqual(textsFor('冷备'), ['冷备目录'], 'a two-character Chinese word')
		assert.deepEqual(textsFor('listRawPage'), ['排查 listRawPage 瓶颈'], 'a camelCase identifier')
		assert.deepEqual(textsFor('冷'), ['冷备目录'], 'a single Chinese character falls back to the LIKE leg')
		assert.deepEqual(textsFor('qlite'), ['SQLite WAL 模式'], 'a mid-word English substring')
	} finally {
		store.close()
		rmSync(dir, { recursive: true, force: true })
	}
})

test('legacy DB with contentful raw_fts_seg rebuilds on open, syncs without DDL during retrieve, and retires raw_fts on next open', () => {
	const dir = mkdtempSync(join(tmpdir(), 'dsh-perf-legacyfts-'))
	const path = join(dir, 'mind', 'mind.db')
	seedLegacyFtsFile(path, { contentless: false })

	const first = openStore(path)
	try {
		const segSql = String(
			first.db.prepare(`SELECT sql FROM sqlite_master WHERE name = 'raw_fts_seg'`).get()?.sql ?? '',
		)
		assert.match(segSql, /contentless_delete\s*=\s*1/, 'the contentful index is rebuilt as contentless')
		assert.equal(
			first.db.prepare(`SELECT value FROM meta WHERE key = 'fts_seg_v1_rowid'`).get()?.value,
			'0',
			'the watermark is reset, or the emptied index would look caught up',
		)
		assert.equal(first.hasTrigramFts(), true, 'raw_fts is not dropped before the new index has caught up')

		const synced = first.syncSegmentedFts()
		assert.equal(synced, 20, 'every fragment is indexed again')
		assert.equal(first.hasTrigramFts(), true, 'catching up never runs DDL')
		assert.equal(
			first.db.prepare(`SELECT value FROM meta WHERE key = 'fts_seg_v1_rowid'`).get()?.value,
			'20',
			'the watermark now covers every fragment',
		)
	} finally {
		first.close()
	}

	const second = openStore(path)
	try {
		assert.equal(second.hasTrigramFts(), false, 'the next open retires the trigram index')
		const names = new Set(
			second.db
				.prepare(`SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'`)
				.all()
				.map((row) => row.name),
		)
		assert.equal(names.has('raw_fts'), false, 'the table is gone')
		for (const trigger of ['raw_fts_insert', 'raw_fts_delete', 'raw_fts_update']) {
			assert.equal(names.has(trigger), false, trigger + ' is gone')
		}
		assert.equal(
			searchRaws(second, { query: '冷备', limit: 50 }).rows.length,
			20,
			'every fragment is still recallable',
		)
	} finally {
		second.close()
		rmSync(dir, { recursive: true, force: true })
	}
})

test('legacy DB already on contentless raw_fts_seg with fts_seg_v1_rowid >= MAX(raw.rowid) retires raw_fts immediately on open', () => {
	const dir = mkdtempSync(join(tmpdir(), 'dsh-perf-readyfts-'))
	const path = join(dir, 'mind', 'mind.db')
	seedLegacyFtsFile(path, { contentless: true })

	const store = openStore(path)
	try {
		assert.equal(store.hasTrigramFts(), false, 'a caught-up file retires the trigram index on its first open')
		const names = new Set(
			store.db
				.prepare(`SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'`)
				.all()
				.map((row) => row.name),
		)
		assert.equal(names.has('raw_fts'), false, 'the table is gone')
		assert.equal(
			searchRaws(store, { query: '冷备', limit: 50 }).rows.length,
			20,
			'nothing was lost by retiring it',
		)
	} finally {
		store.close()
		rmSync(dir, { recursive: true, force: true })
	}
})
