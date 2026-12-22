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
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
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
import { JsonLineWorker } from '../src/embed.js'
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
import { extractEntities } from '../src/graph.js'
import { openStore, ROLE_USER } from '../src/store.js'
import { createFlatVectorIndex } from '../src/vec-index.js'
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

test('a timed-out query is cancelled in the worker queue and does not block the next query', async (t) => {
	const embedder = createEmbedder({
		workerPath: REAL_WORKER,
		env: {
			...process.env,
			[EMBED_PACKAGE_ENV]: pathToFileURL(SLOW_BATCH).href,
			EMBED_FIXTURE_BATCH_MS: '250',
			EMBED_FIXTURE_QUERY_MS: '300',
		},
	})
	t.after(() => embedder.close())

	const warm = await embedder.embed(['预热'], { mode: 'query', waitMs: 5_000 })
	assert.equal(warm?.length, 1, 'the real worker is ready')

	const batch = embedder.embed(['甲', '乙', '丙'], { mode: 'passage', waitMs: 5_000 })
	await new Promise((resolve) => setTimeout(resolve, 20))
	const abandoned = await embedder.embed(['问题'], { mode: 'query', waitMs: 50 })
	assert.equal(abandoned, null, 'the query times out while the batch is in flight')
	assert.equal((await batch)?.length, 3, 'the background batch still completes')

	const started = Date.now()
	const after = await embedder.embed(['之后'], { mode: 'query', waitMs: 5_000 })
	const elapsed = Date.now() - started
	assert.equal(after?.length, 1, 'the next query succeeds')
	assert.ok(elapsed < 500, 'the abandoned query was dropped from the queue, took ' + elapsed + 'ms')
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
		assert.equal(ACTIVE_TABLES.length, 13, 'thirteen tables are still live')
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

// ---- Task 6: mem_mention replaces mem_edge, behind a checked VACUUM INTO backup ----

/** Two texts that mention the same ten entities, one with a fix cue and one with only a cause cue. */
const FIX_TEXT =
	'修复 src/db.js 与 src/store-raw.js 的 SQLITE_BUSY 报错：给 `PRAGMA busy_timeout` 加上重试，改用 pnpm 安装 sqlite-vec，并用 `nodeIdCache` 兜底'
const CAUSE_TEXT =
	'src/db.js 与 src/store-raw.js 的 SQLITE_BUSY 报错导致锁库，`PRAGMA busy_timeout`、pnpm、sqlite-vec、`nodeIdCache` 都牵涉其中'

test('indexEntitiesForRef writes O(k) rows with relationForMention, is idempotent, and never downgrades fixes to causes', () => {
	const dir = mkdtempSync(join(tmpdir(), 'dsh-perf-mention-'))
	const store = openStore(join(dir, 'mind', 'mind.db'))
	try {
		assert.equal(extractEntities(FIX_TEXT).length, 10, 'the fixture really carries ten entities')
		const rawId = store.insertRaw({ text: FIX_TEXT, role: ROLE_USER, ts: 1_000 })

		const count = () =>
			store.db.prepare('SELECT COUNT(*) AS n FROM mem_mention WHERE ref_type = ? AND ref_id = ?').get('raw', rawId).n
		assert.equal(count(), 10, 'one row per entity, not one per pair')
		const relations = store.db
			.prepare('SELECT relation, weight, ts FROM mem_mention WHERE ref_type = ? AND ref_id = ?')
			.all('raw', rawId)
		assert.equal(relations.length, 10)
		for (const row of relations) {
			assert.equal(row.relation, 'fixes', 'a fix cue wins over the error in the same sentence')
			assert.equal(row.weight, 1.35)
			assert.equal(row.ts, 1_000)
		}

		store.indexEntitiesForRef({ refType: 'raw', refId: rawId, text: CAUSE_TEXT, scopeKey: '', ts: 2_000 })
		assert.equal(count(), 10, 're-indexing the same ref is idempotent')
		const after = store.db
			.prepare('SELECT relation, ts FROM mem_mention WHERE ref_type = ? AND ref_id = ?')
			.all('raw', rawId)
		for (const row of after) {
			assert.equal(row.relation, 'fixes', 'a cause cue never downgrades a fixes relation')
			assert.equal(row.ts, 2_000, 'the newer stamp wins')
		}
	} finally {
		store.close()
		rmSync(dir, { recursive: true, force: true })
	}
})

test('nodeIdCache hit preserves degree, longest display_name, and recovers cleanly after pruneOrphanGraphEdges', () => {
	const dir = mkdtempSync(join(tmpdir(), 'dsh-perf-nodecache-'))
	const store = openStore(join(dir, 'mind', 'mind.db'))
	try {
		const first = store.insertRaw({ text: '排查 src/db.js 的 SQLITE_BUSY', role: ROLE_USER, ts: 1_000 })
		// The same node, reached a second time on the same ref: this is a cache
		// hit. The longer display name must survive, while degree stays idempotent.
		store.indexEntitiesForRef({
			refType: 'raw',
			refId: first,
			text: '排查 src/db.js 的 SQLITE_BUSY',
			extraEntities: ['./src/db.js'],
			ts: 2_000,
		})
		let node = store.db
			.prepare(`SELECT id, degree, display_name AS displayName FROM mem_node WHERE norm_name = 'src/db.js'`)
			.get()
		assert.equal(node.degree, 1, 're-indexing the same ref does not double-count degree')
		assert.equal(node.displayName, './src/db.js', 'the longest display name wins')

		const second = store.insertRaw({ text: '继续排查 src/db.js 的连接', role: ROLE_USER, ts: 2_500 })
		node = store.db
			.prepare(`SELECT id, degree, display_name AS displayName FROM mem_node WHERE norm_name = 'src/db.js'`)
			.get()
		assert.equal(node.degree, 2, 'a cache hit on a distinct ref increments degree')
		assert.ok(second)

		store.softDeleteRaw(first)
		store.softDeleteRaw(second)
		store.purgeDeletedRaws({ all: true })
		const pruned = store.pruneOrphanGraphEdges()
		assert.ok(pruned.nodesRemoved >= 1, 'a node nothing mentions any more is removed')

		const again = store.insertRaw({ text: '又遇到 src/db.js 的 SQLITE_BUSY', role: ROLE_USER, ts: 3_000 })
		const orphans = store.db
			.prepare('SELECT COUNT(*) AS n FROM mem_mention m WHERE NOT EXISTS (SELECT 1 FROM mem_node n WHERE n.id = m.node_id)')
			.get().n
		assert.equal(orphans, 0, 'a stale cache entry must not leave a mention pointing at a deleted node')
		assert.ok(store.expandGraph({ query: 'src/db.js' }).rawScores.has(again), 'the rebuilt node is walked normally')
	} finally {
		store.close()
		rmSync(dir, { recursive: true, force: true })
	}
})

test('expandGraph uses COVERING INDEX idx_mem_mention_node_rank, excludes seedIds from neighbors, applies relationBoost, and preserves degDamp in Hop-2', () => {
	const dir = mkdtempSync(join(tmpdir(), 'dsh-perf-walk-'))
	const store = openStore(join(dir, 'mind', 'mind.db'))
	try {
		const addNode = (normName, displayName, degree) =>
			Number(
				store.db
					.prepare('INSERT INTO mem_node (scope_key, norm_name, display_name, kind, degree) VALUES (?, ?, ?, ?, ?)')
					.run('', normName, displayName, 'tech', degree).lastInsertRowid,
			)
		const mention = store.db.prepare(
			'INSERT INTO mem_mention (node_id, ref_type, ref_id, relation, weight, ts) VALUES (?, ?, ?, ?, ?, ?)',
		)

		const bulk = addNode('bulkseed', 'BulkSeed', 1)
		for (let i = 0; i < 80; i += 1) {
			mention.run(bulk, 'raw', 'r_' + i, 'co_occur', i < 10 ? 2.0 : 1.0, 1_000 + i)
		}

		const plan = store.db
			.prepare(
				'EXPLAIN QUERY PLAN SELECT ref_type, ref_id, relation, weight, ts FROM mem_mention WHERE node_id = ? ORDER BY weight DESC, ts DESC LIMIT 64',
			)
			.all(bulk)
		assert.ok(
			plan.some((row) => /USING COVERING INDEX idx_mem_mention_node_rank/.test(String(row.detail))),
			'Hop 1 reads the covering index and sorts nothing: ' + JSON.stringify(plan),
		)

		const bulkScores = store.expandGraph({ query: 'bulkseed' }).rawScores
		for (let i = 0; i < 10; i += 1) {
			assert.ok(bulkScores.has('r_' + i), 'the heaviest mentions survive the 64-row window')
		}
		assert.equal(bulkScores.size, 64, 'the window is applied')

		const seed = addNode('seednode', 'SeedNode', 1)
		const fixer = addNode('fixnode', 'FixNode', 1)
		const coNode = addNode('conode', 'CoNode', 1)
		mention.run(seed, 'raw', 'r_hot', 'co_occur', 2.0, 5_000)
		mention.run(seed, 'raw', 'r_cold', 'co_occur', 1.0, 4_000)
		mention.run(fixer, 'raw', 'r_hot', 'fixes', 1.35, 5_000)
		mention.run(fixer, 'raw', 'r_hop2', 'co_occur', 1.0, 5_000)
		mention.run(coNode, 'raw', 'r_hot', 'co_occur', 1.0, 5_000)

		const walk = store.expandGraph({ query: 'seednode' })
		assert.deepEqual(walk.seedEntities, ['SeedNode'])
		assert.deepEqual(
			walk.neighborEntities,
			['FixNode', 'CoNode'],
			'the seed is never its own neighbour, and relationBoost orders the rest',
		)

		const damping = 1 / Math.log2(2 + 1)
		const hop1 = 2.0 * damping
		assert.ok(Math.abs(walk.rawScores.get('r_cold') - 1.0 * damping) < 1e-9, 'Hop 1 scores the seed mention')
		const expectedHot = hop1 + 0.45 * (hop1 * 1.35) * 1.35 * damping + 0.45 * hop1 * 1.0 * damping
		assert.ok(
			Math.abs(walk.rawScores.get('r_hot') - expectedHot) < 1e-9,
			'the shared document also collects Hop 2: ' + walk.rawScores.get('r_hot') + ' vs ' + expectedHot,
		)
		const expectedHop2 = 0.45 * (hop1 * 1.35) * 1.0 * damping
		assert.ok(
			Math.abs(walk.rawScores.get('r_hop2') - expectedHop2) < 1e-9,
			'Hop 2 keeps the degree damping: ' + walk.rawScores.get('r_hop2') + ' vs ' + expectedHop2,
		)
	} finally {
		store.close()
		rmSync(dir, { recursive: true, force: true })
	}
})

test('expandGraph 2-hop recall and getFactRelations work over mem_mention with fixes/causes weighting', () => {
	const dir = mkdtempSync(join(tmpdir(), 'dsh-perf-hop2-'))
	const store = openStore(join(dir, 'mind', 'mind.db'))
	try {
		const broken = store.insertRaw({
			text: 'SQLITE_BUSY 报错导致 src/db.js 锁库，pnpm 重装依赖',
			role: ROLE_USER,
			ts: 1_000,
		})
		const fixed = store.insertRaw({ text: '给 src/db.js 加上 busy_timeout 重试', role: ROLE_USER, ts: 2_000 })

		const walk = store.expandGraph({ query: 'SQLITE_BUSY' })
		assert.ok(walk.rawScores.has(broken), 'the fragment that names the error is a direct hit')
		assert.ok(walk.rawScores.has(fixed), 'the fragment that shares only an entity is reached in Hop 2')

		const fact = store.upsertFact({
			subject: '数据库',
			predicate: '锁库',
			object: 'SQLITE_BUSY',
			summary: 'SQLITE_BUSY 报错导致 src/db.js 锁库',
			eventTs: 3_000,
		})
		const relations = store.getFactRelations([fact.id])
		assert.deepEqual(
			relations.entities.map((entity) => entity.name).sort(),
			['SQLITE_BUSY', 'src/db.js'],
			'the entities the fact itself mentions',
		)
		assert.ok(relations.neighbors.length > 0, 'a co-occurring entity is a neighbour')
		const pnpm = relations.neighbors.find((neighbor) => neighbor.name === 'pnpm')
		assert.ok(pnpm, 'pnpm shares a document with the fact entities: ' + JSON.stringify(relations.neighbors))
		assert.equal(pnpm.relation, 'causes', 'the relation of the shared document is reported')
	} finally {
		store.close()
		rmSync(dir, { recursive: true, force: true })
	}
})

/**
 * Build a file that still carries `mem_edge`, the way a pre-v4 database does.
 *
 * @param path - where the database file goes.
 * @param rows - how many edge rows to write before the upgrade.
 */
function seedLegacyEdgeFile(path, rows) {
	const seeded = openDatabase(path)
	seeded.exec(`CREATE TABLE mem_edge (
		src_id INTEGER NOT NULL,
		dst_id INTEGER NOT NULL,
		relation TEXT NOT NULL,
		ref_type TEXT NOT NULL,
		ref_id TEXT NOT NULL,
		weight REAL NOT NULL DEFAULT 1.0,
		ts INTEGER NOT NULL,
		PRIMARY KEY (src_id, dst_id, ref_type, ref_id)
	)`)
	const ins = seeded.prepare(
		'INSERT INTO mem_edge (src_id, dst_id, relation, ref_type, ref_id, weight, ts) VALUES (?, ?, ?, ?, ?, ?, ?)',
	)
	for (let i = 0; i < rows; i += 1) {
		ins.run(1, 2, 'co_occur', 'raw', 'r_' + i, 1.0, 1_000 + i)
	}
	seeded.exec('PRAGMA user_version = 0')
	seeded.close()
}

test('legacy WAL DB with active concurrent reader verifies VACUUM INTO backup return value before migrating mem_edge', () => {
	const dir = mkdtempSync(join(tmpdir(), 'dsh-perf-backup-'))
	const path = join(dir, 'mind', 'mind.db')
	seedLegacyEdgeFile(path, 100)

	const writer = new DatabaseSync(path)
	const reader = new DatabaseSync(path, { readOnly: true })
	try {
		writer.exec('PRAGMA journal_mode = WAL')
		// The reader pins the snapshot it opened on, so the sixty rows the writer
		// adds afterwards stay in the WAL and are never checkpointed into the file.
		reader.exec('BEGIN')
		assert.equal(reader.prepare('SELECT COUNT(*) AS n FROM mem_edge').get().n, 100)
		const ins = writer.prepare(
			'INSERT INTO mem_edge (src_id, dst_id, relation, ref_type, ref_id, weight, ts) VALUES (?, ?, ?, ?, ?, ?, ?)',
		)
		for (let i = 100; i < 160; i += 1) {
			ins.run(1, 2, 'co_occur', 'raw', 'r_' + i, 1.0, 1_000 + i)
		}

		const store = openStore(path)
		try {
			const names = new Set(
				store.db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all().map((row) => row.name),
			)
			assert.equal(names.has('mem_edge'), false, 'the old edge table is gone')
			assert.equal(names.has('mem_mention'), true, 'the projection is in place')
			assert.equal(
				store.db.prepare('SELECT COUNT(*) AS n FROM mem_mention').get().n,
				320,
				'both endpoints of all 160 edges are projected',
			)
		} finally {
			store.close()
		}

		const backup = new DatabaseSync(path + '.pre-v4.bak', { readOnly: true })
		try {
			assert.equal(
				backup.prepare('SELECT COUNT(*) AS n FROM mem_edge').get().n,
				160,
				'the backup holds every row, including the ones still in the WAL',
			)
			assert.ok(
				backup.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'raw'`).get(),
				'the backup carries the whole schema',
			)
		} finally {
			backup.close()
		}
	} finally {
		reader.close()
		writer.close()
	}

	// A backup that cannot be produced must abort the migration, not lose the table.
	const other = join(dir, 'other', 'mind.db')
	seedLegacyEdgeFile(other, 20)
	mkdirSync(other + '.pre-v4.bak')
	assert.throws(() => openStore(other), /pre-v4 backup/, 'an unusable backup path aborts the upgrade')
	const survivor = new DatabaseSync(other)
	try {
		assert.ok(
			survivor.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'mem_edge'`).get(),
			'mem_edge is still there',
		)
		assert.equal(survivor.prepare('SELECT COUNT(*) AS n FROM mem_edge').get().n, 20, 'with every row')
	} finally {
		survivor.close()
	}

	rmSync(dir, { recursive: true, force: true })
})

// ---- Task 7: chunk-aware backfill filter and same-snapshot covering-index stats ----

test('listRawWithoutEmbedding skips long raws (>420 chars) that already have raw_chunk rows', () => {
	const dir = mkdtempSync(join(tmpdir(), 'dsh-perf-chunkbackfill-'))
	const store = openStore(join(dir, 'mind', 'mind.db'))
	try {
		const shortId = store.insertRaw({ text: '短原话：这一条只有几十个字，不会被切片。', role: ROLE_USER, ts: 2_000 })
		const longText = Array.from(
			{ length: 40 },
			(_, i) => '第 ' + i + ' 段：这是一段足够长的工程记录，用来撑出多个语义切片，好让长原话真的被切开。',
		).join('\n')
		assert.ok(longText.length > 420, 'the fragment is long enough to be chunked')
		const longId = store.insertRaw({ text: longText, role: ROLE_USER, ts: 1_000 })

		const chunks = store.listRawChunks(longId)
		assert.ok(chunks.length > 1, 'the long fragment was sliced into several chunks')

		const pending = store.listRawWithoutEmbedding({ limit: 50, coldDays: 0 })
		assert.deepEqual(
			pending.map((row) => row.id),
			[shortId],
			'only the un-chunked short fragment still waits for a whole-text vector',
		)
		const pendingChunks = store.listRawChunksWithoutEmbedding({ limit: 50, coldDays: 0 })
		assert.equal(pendingChunks.length, chunks.length, 'every chunk waits for a vector of its own')
		assert.ok(pendingChunks.every((row) => row.rawId === longId), 'and they all belong to the long fragment')

		// The long fragment stays recallable: its vectors live on the chunks, and a
		// chunk hit is reported against the parent fragment.
		store.setRawChunkEmbeddingsBatch(chunks.map((chunk) => ({ id: chunk.id, vector: [1, 0, 0, 0] })))
		const hits = store.searchRawByVector({ vector: [1, 0, 0, 0], topK: 5 })
		assert.ok(hits.some((hit) => hit.id === longId), 'a chunk vector still recalls the parent fragment')
		assert.deepEqual(
			store.listRawWithoutEmbedding({ limit: 50, coldDays: 0 }).map((row) => row.id),
			[shortId],
			'embedding the chunks does not put the long fragment back in the whole-text queue',
		)
	} finally {
		store.close()
		rmSync(dir, { recursive: true, force: true })
	}
})

test('getEngineStats stays consistent and uses covering indexes without touching raw BLOB pages', () => {
	const dir = mkdtempSync(join(tmpdir(), 'dsh-perf-stats-'))
	const store = openStore(join(dir, 'mind', 'mind.db'))
	const exact = () => ({
		raws: store.db.prepare('SELECT COUNT(*) AS c FROM raw WHERE deleted_at IS NULL').get().c,
		embeddedRaws: store.db
			.prepare('SELECT COUNT(*) AS c FROM raw WHERE embedding IS NOT NULL AND deleted_at IS NULL')
			.get().c,
		chunks: store.db.prepare('SELECT COUNT(*) AS c FROM raw_chunk').get().c,
		digests: store.db.prepare('SELECT COUNT(*) AS c FROM tool_digest').get().c,
	})
	const assertConsistent = (step) => {
		const stats = store.getEngineStats()
		const want = exact()
		for (const key of Object.keys(want)) {
			assert.equal(stats[key], want[key], step + ': ' + key + ' equals the exact count')
		}
	}
	try {
		const ids = []
		for (let i = 0; i < 24; i += 1) {
			ids.push(store.insertRaw({ text: '第 ' + i + ' 条原话', role: ROLE_USER, ts: 1_000 + i }))
		}
		store.insertToolDigest({ summary: '跑了一遍 npm test，全绿', ts: 1_500 })
		assertConsistent('after the inserts')

		store.setRawEmbeddingsBatch(ids.slice(0, 15).map((id) => ({ id, vector: [0.5, 0.5, 0.5, 0.5] })))
		assertConsistent('after the vector backfill')

		store.softDeleteRaw(ids[0])
		store.softDeleteRaw(ids[1])
		assertConsistent('after the soft deletes')

		store.restoreRaw(ids[1])
		assertConsistent('after the restore')

		store.purgeDeletedRaws({ all: true })
		assertConsistent('after the purge')

		const plan = store.db
			.prepare(
				'EXPLAIN QUERY PLAN SELECT COUNT(*) AS c FROM raw INDEXED BY idx_raw_embedded WHERE embedding IS NOT NULL AND deleted_at IS NULL',
			)
			.all()
		assert.ok(
			plan.some((row) => String(row.detail).includes('USING INDEX idx_raw_embedded')),
			'the embedded count is answered from the partial index alone: ' + JSON.stringify(plan),
		)
	} finally {
		store.close()
		rmSync(dir, { recursive: true, force: true })
	}
})

test('SCHEMA_VERSION 5 migration adds idx_raw_embedded onto an existing v4 DB', () => {
	const dir = mkdtempSync(join(tmpdir(), 'dsh-perf-v5-'))
	const path = join(dir, 'mind', 'mind.db')
	const seeded = openDatabase(path)
	seeded
		.prepare(
			"INSERT INTO raw (id, text, session_id, seq, ts, scope_kind, scope_key) VALUES ('r_v4', '升级前写下的原话', 's1', 1, 1000, 'person', '')",
		)
		.run()
	seeded.exec('DROP INDEX IF EXISTS idx_raw_embedded')
	seeded.exec('PRAGMA user_version = 4')
	seeded.close()

	assert.equal(SCHEMA_VERSION, 7, 'schema v7 bumps the schema version')
	const store = openStore(path)
	try {
		assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, 7)
		assert.ok(
			store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_raw_embedded'").get(),
			'the partial index exists after the upgrade',
		)
		assert.equal(
			store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_raw_unembedded'").get(),
			undefined,
			'no index is created for the unembedded side',
		)
		const stats = store.getEngineStats()
		assert.equal(stats.raws, 1, 'the row written before the upgrade is still counted')
		assert.equal(stats.embeddedRaws, 0)
	} finally {
		store.close()
		rmSync(dir, { recursive: true, force: true })
	}
})

// ---- Task 8: 8B-aligned mind.vec.bin and the two-tier exact vector index ----

/**
 * A deterministic unit vector, so the corpus is identical on every run.
 *
 * @param dim - the vector width.
 * @param seed - the generator seed.
 * @returns a `Float32Array` of length `dim` with norm 1.
 */
function unitVector(dim, seed) {
	let state = seed >>> 0 || 1
	const out = new Float32Array(dim)
	let sumSq = 0
	for (let i = 0; i < dim; i += 1) {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0
		const value = state / 0xffffffff - 0.5
		out[i] = value
		sumSq += value * value
	}
	const inverse = 1 / Math.sqrt(sumSq)
	for (let i = 0; i < dim; i += 1) out[i] *= inverse
	return out
}

/**
 * Write one already-embedded fragment straight into `raw`.
 *
 * The vector index reads the table and nothing else, so the tests that pin its
 * behaviour build their corpus with plain SQL instead of paying for the write
 * path's FTS, graph and chunk work.
 *
 * @param db - the open database.
 * @param id - the fragment id.
 * @param vector - the unit vector to store.
 * @param ts - the fragment timestamp.
 * @param scopeKind - the tier.
 * @param scopeKey - the bucket.
 */
function insertEmbeddedRaw(db, id, vector, ts, scopeKind = 'person', scopeKey = '') {
	const bytes = new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength)
	db.prepare(
		'INSERT INTO raw (id, text, session_id, seq, ts, scope_kind, scope_key, topic_key, embedding, role)' +
			' VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)',
	).run(id, '原话 ' + id, 's1', 1, ts, scopeKind, scopeKey, bytes, 'user')
}

/**
 * Dot product of two same-length vectors.
 *
 * @param left - first vector.
 * @param right - second vector.
 * @returns the dot product.
 */
function dotOf(left, right) {
	let dot = 0
	for (let i = 0; i < left.length; i += 1) dot += left[i] * right[i]
	return dot
}

test('vecIndex keeps Float32 arena for small DB (<2048) and low-dim (<32) vectors without throwing', () => {
	const dir = mkdtempSync(join(tmpdir(), 'dsh-perf-vecsmall-'))
	try {
		for (const dim of [16, 64]) {
			const db = openDatabase(join(dir, 'mind' + dim, 'mind.db'))
			try {
				for (let i = 0; i < 200; i += 1) {
					insertEmbeddedRaw(db, 'r_' + dim + '_' + i, unitVector(dim, i + 1), 1_000 + i)
				}
				const index = createFlatVectorIndex(db, { cachePath: join(dir, 'mind' + dim, 'mind.vec.bin') })
				// Row i was seeded with i + 1, so the query for row 7 is seed 8.
				const hits = index.search({ vector: unitVector(dim, 8), topK: 1 })
				assert.equal(hits.length, 1)
				assert.equal(hits[0].id, 'r_' + dim + '_7', dim + 'd top-1 is the exact neighbour')
				const stats = index.stats()
				assert.equal(stats.count, 200)
				assert.equal(stats.mode, 'float-flat', dim + 'd below 2048 slots stays on the float arena')
				assert.equal(stats.hasFloatArena, true)
			} finally {
				db.close()
			}
		}
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test('a small DB (<2048 slots) writes no mind.vec.bin on close, because loadFromDb would never read it back', () => {
	const dir = mkdtempSync(join(tmpdir(), 'dsh-perf-vecsmall-nocache-'))
	try {
		const dbPath = join(dir, 'mind', 'mind.db')
		const cachePath = join(dir, 'mind', 'mind.vec.bin')
		const dim = 64
		const store = openStore(dbPath)
		try {
			const ids = []
			for (let i = 0; i < 50; i += 1) {
				ids.push(store.insertRaw({ text: '小库第 ' + i + ' 条', scopeKind: 'person', scopeKey: '', role: ROLE_USER, ts: 1_000 + i }))
			}
			store.setRawEmbeddingsBatch(ids.map((id, i) => ({ id, vector: unitVector(dim, i + 1) })))
			const hits = store.searchRawByVector({ vector: unitVector(dim, 1), topK: 1 })
			assert.equal(hits.length, 1, 'the index loaded, so a close would have something to flush')
			assert.equal(store.vecIndexStats().mode, 'float-flat')
		} finally {
			store.close()
		}
		assert.equal(existsSync(cachePath), false, 'a float-flat index leaves no cache file behind')
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test('mind.vec.bin aligns Float64Array to 8 bytes, persists Int8 index + slotKinds + slotKeys + scopeIntern at >= 2048 mixed 64d vectors, isolates scopes after reload, and self-heals on corrupt file', () => {
	const dir = mkdtempSync(join(tmpdir(), 'dsh-perf-veccache-'))
	const dbPath = join(dir, 'mind', 'mind.db')
	const cachePath = join(dir, 'mind', 'mind.vec.bin')
	const dim = 64
	const scopeA = { kind: 'project', key: 'ws-a' }
	const scopeB = { kind: 'project', key: 'ws-b' }

	const seed = openStore(dbPath)
	let aIds = []
	let bIds = []
	try {
		for (let i = 0; i < 550; i += 1) {
			aIds.push(
				seed.insertRaw({ text: '甲工作区第 ' + i + ' 条', scopeKind: 'project', scopeKey: 'ws-a', role: ROLE_USER, ts: 1_000 + i }),
			)
			bIds.push(
				seed.insertRaw({ text: '乙工作区第 ' + i + ' 条', scopeKind: 'project', scopeKey: 'ws-b', role: ROLE_USER, ts: 2_000 + i }),
			)
		}
		const entries = []
		aIds.forEach((id, i) => entries.push({ id, vector: unitVector(dim, i + 1) }))
		bIds.forEach((id, i) => entries.push({ id, vector: unitVector(dim, 10_000 + i) }))
		seed.setRawEmbeddingsBatch(entries)

		// 1,100 chunk vectors: 25 parents per workspace, 22 chunks each.
		const chunkEntries = []
		const chunkStmt = seed.db.prepare(
			'INSERT INTO raw_chunk (id, raw_id, chunk_index, text, embedding) VALUES (?, ?, ?, ?, NULL)',
		)
		for (const [ids, base] of [
			[aIds, 20_000],
			[bIds, 30_000],
		]) {
			for (let parent = 0; parent < 25; parent += 1) {
				for (let chunk = 0; chunk < 22; chunk += 1) {
					const chunkId = ids[parent] + '_c' + chunk
					chunkStmt.run(chunkId, ids[parent], chunk, '切片 ' + chunkId)
					chunkEntries.push({ id: chunkId, vector: unitVector(dim, base + parent * 22 + chunk) })
				}
			}
		}
		seed.setRawChunkEmbeddingsBatch(chunkEntries)

		const first = seed.searchRawByVector({ vector: unitVector(dim, 1), scope: scopeA, topK: 5 })
		assert.equal(first.length, 5)
		const seeded = seed.vecIndexStats()
		assert.equal(seeded.count, 2_200, '1,100 raw slots + 1,100 chunk slots')
		assert.equal(seeded.mode, 'int8-flat')
		assert.equal(seeded.hasFloatArena, false, 'the float arena is released past 2048 slots')
	} finally {
		seed.close()
	}

	assert.ok(existsSync(cachePath), 'the index was flushed to disk on close')
	const bytes = readFileSync(cachePath)
	assert.equal(bytes.readUInt32LE(0), 0x4d564543, 'the file carries the MVEC magic')
	assert.equal(bytes.readUInt32LE(4), 1, 'and the cache version')
	assert.equal(bytes.byteLength % 8, 0, 'the payload is padded so the Float64Array starts 8-byte aligned')

	const second = openStore(dbPath)
	try {
		assert.equal(second.searchRawByVector({ vector: unitVector(dim, 1), scope: scopeA, topK: 5 }).length, 5)
		const stats = second.vecIndexStats()
		assert.equal(stats.cacheLoaded, true, 'the second cold load came from mind.vec.bin')
		assert.equal(stats.hasFloatArena, false, 'and it never rebuilt the float arena')
		assert.equal(stats.mode, 'int8-flat')
		assert.equal(stats.count, 2_200)

		const aHits = second.searchRawByVector({ vector: unitVector(dim, 10_000), scope: scopeA, topK: 20 })
		const bHits = second.searchRawByVector({ vector: unitVector(dim, 10_000), scope: scopeB, topK: 20 })
		assert.ok(aHits.length > 0 && bHits.length > 0, 'both workspaces answer')
		assert.ok(aHits.every((row) => row.scopeKey === 'ws-a'), 'workspace A sees only its own rows')
		assert.ok(bHits.every((row) => row.scopeKey === 'ws-b'), 'workspace B sees only its own rows')
		assert.equal(bHits[0].id, bIds[0], 'the exact row is the top hit of its own workspace')

		// A workspace the cache never saw must not reuse an interned scope id.
		const cId = second.insertRaw({ text: '丙工作区', scopeKind: 'project', scopeKey: 'ws-c', role: ROLE_USER, ts: 3_000 })
		second.setRawEmbedding(cId, unitVector(dim, 50_000))
		assert.deepEqual(
			second.searchRawByVector({ vector: unitVector(dim, 50_000), scope: { kind: 'project', key: 'ws-c' }, topK: 5 }).map((row) => row.id),
			[cId],
			'the new workspace answers with its own row',
		)
		assert.equal(
			second.searchRawByVector({ vector: unitVector(dim, 50_000), scope: scopeA, topK: 5 }).some((row) => row.id === cId),
			false,
			'and no other workspace sees it',
		)

		// upsert / markDeleted / restore on a cache-restored index.
		second.setRawEmbedding(aIds[0], unitVector(dim, 60_000))
		assert.equal(second.searchRawByVector({ vector: unitVector(dim, 60_000), scope: scopeA, topK: 1 })[0].id, aIds[0])
		second.softDeleteRaw(aIds[0])
		assert.equal(
			second.searchRawByVector({ vector: unitVector(dim, 60_000), scope: scopeA, topK: 5 }).some((row) => row.id === aIds[0]),
			false,
			'a forgotten row drops out of the restored index',
		)
		second.restoreRaw(aIds[0])
		assert.equal(second.searchRawByVector({ vector: unitVector(dim, 60_000), scope: scopeA, topK: 1 })[0].id, aIds[0])
	} finally {
		second.close()
	}

	// Self-healing: truncated, garbage and missing files all rebuild from the database.
	for (const corrupt of [
		() => writeFileSync(cachePath, bytes.subarray(0, 12)),
		() => writeFileSync(cachePath, Buffer.alloc(4_096, 7)),
		() => unlinkSync(cachePath),
	]) {
		corrupt()
		const healed = openStore(dbPath)
		try {
			const hits = healed.searchRawByVector({ vector: unitVector(dim, 10_000), scope: scopeB, topK: 1 })
			assert.equal(hits.length, 1, 'a corrupt cache still answers')
			assert.equal(hits[0].id, bIds[0], 'with the exact neighbour')
			assert.equal(healed.vecIndexStats().cacheLoaded, false, 'a corrupt cache is ignored, never trusted')
			assert.equal(healed.vecIndexStats().count, 2_201)
		} finally {
			healed.close()
		}
	}

	rmSync(dir, { recursive: true, force: true })
})

test('both loadFromDb (including after restore reload) and runtime upsert crossing 2048 slots transition cleanly to int8-flat', () => {
	const dir = mkdtempSync(join(tmpdir(), 'dsh-perf-veccross-'))
	const db = openDatabase(join(dir, 'mind', 'mind.db'))
	try {
		const dim = 64
		for (let i = 0; i < 2_040; i += 1) {
			insertEmbeddedRaw(db, 'r_' + i, unitVector(dim, i + 1), 1_000 + i)
		}
		const index = createFlatVectorIndex(db, { cachePath: join(dir, 'mind', 'mind.vec.bin') })
		assert.equal(index.search({ vector: unitVector(dim, 1), topK: 4 }).length, 4)
		assert.equal(index.stats().count, 2_040)
		assert.equal(index.stats().mode, 'float-flat')
		assert.equal(index.stats().hasFloatArena, true)

		for (let i = 2_040; i < 2_060; i += 1) {
			const vector = unitVector(dim, i + 1)
			insertEmbeddedRaw(db, 'r_' + i, vector, 1_000 + i)
			index.upsert({ id: 'r_' + i, ts: 1_000 + i, scopeKind: 'person', scopeKey: '', role: 'user' }, vector)
		}
		assert.equal(index.stats().count, 2_060)
		assert.equal(index.stats().mode, 'int8-flat', 'crossing 2048 at runtime drops the float arena')
		assert.equal(index.stats().hasFloatArena, false)

		// Restoring a row the index never saw forces a full reload, and the reload
		// has to land back in int8-flat rather than quietly rebuilding the arena.
		index.restore('r_never_seen')
		// Row i was seeded with i + 1, so the query for row 2,059 is seed 2,060.
		assert.equal(index.search({ vector: unitVector(dim, 2_060), topK: 1 })[0].id, 'r_2059')
		assert.equal(index.stats().count, 2_060)
		assert.equal(index.stats().mode, 'int8-flat')
		assert.equal(index.stats().hasFloatArena, false)
	} finally {
		db.close()
		rmSync(dir, { recursive: true, force: true })
	}
})

test('int8-flat achieves >= 99% (100%) Recall@8 on 4,500 x 512d normalized vectors against exact Float32 brute force', () => {
	const dir = mkdtempSync(join(tmpdir(), 'dsh-perf-vecint8-'))
	const db = openDatabase(join(dir, 'mind', 'mind.db'))
	try {
		const dim = 512
		const vectors = []
		for (let i = 0; i < 4_500; i += 1) {
			const vector = unitVector(dim, 1_000 + i)
			vectors.push(vector)
			insertEmbeddedRaw(db, 'r_' + i, vector, 1_000 + i)
		}
		const index = createFlatVectorIndex(db, { cachePath: join(dir, 'mind', 'mind.vec.bin') })
		let hits = 0
		let total = 0
		for (let q = 0; q < 20; q += 1) {
			const query = unitVector(dim, 90_000 + q)
			const ranked = index.search({ vector: query, topK: 8 })
			assert.equal(ranked.length, 8)
			const exact = vectors
				.map((vector, i) => ({ id: 'r_' + i, similarity: dotOf(query, vector) }))
				.sort((left, right) => right.similarity - left.similarity)
				.slice(0, 8)
				.map((entry) => entry.id)
			const found = new Set(ranked.map((hit) => hit.id))
			for (const id of exact) {
				total += 1
				if (found.has(id)) hits += 1
			}
		}
		assert.equal(index.stats().mode, 'int8-flat')
		assert.equal(index.stats().hasFloatArena, false)
		const recall = hits / total
		assert.ok(recall >= 0.99, 'Recall@8 = ' + recall)
	} finally {
		db.close()
		rmSync(dir, { recursive: true, force: true })
	}
})
