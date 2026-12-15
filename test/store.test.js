import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openStore, SecretRefusedError, RAW_ID_PATTERN, ROLE_USER, ROLE_ASSISTANT, tierFilter, tierFilterInclusive } from '../src/store.js'
import { SCOPE_PERSON, SCOPE_PROJECT } from '../src/scope.js'

function makeStore(options = {}) {
	const dir = mkdtempSync(join(tmpdir(), 'dsh-mind-store-'))
	const store = openStore(join(dir, 'mind.db'), options)
	return {
		store,
		cleanup: () => {
			store.close()
			rmSync(dir, { recursive: true, force: true })
		},
	}
}

test('insertRaw, getRaw, listRaw, findRaw, and secret guard work end to end', () => {
	const { store, cleanup } = makeStore()
	try {
		const id = store.insertRaw({ text: '发布前必须跑完测试', role: ROLE_USER, sessionId: 's1', seq: 1 })
		assert.match(id, RAW_ID_PATTERN)
		const row = store.getRaw(id)
		assert.equal(row.text, '发布前必须跑完测试')
		assert.equal(row.role, ROLE_USER)

		assert.throws(
			() => store.insertRaw({ text: 'my key is sk-test-1234567890abcdef1234567890', role: ROLE_USER }),
			SecretRefusedError,
		)

		const found = store.findRaw({ query: '跑完测试' })
		assert.equal(found.length, 1)
		assert.equal(found[0].id, id)
	} finally {
		cleanup()
	}
})

test('forgetRaw, undoForget, restoreRaw, and purgeDeletedRaws manage the recycle bin', () => {
	let clock = 10_000
	const { store, cleanup } = makeStore({ now: () => clock })
	try {
		const id1 = store.insertRaw({ text: '第一条原话', role: ROLE_USER, ts: clock })
		const id2 = store.insertRaw({ text: '第二条原话', role: ROLE_ASSISTANT, ts: clock + 1 })

		const receipt = store.forgetRaw(id1)
		assert.ok(receipt.handle)
		assert.equal(store.getRaw(id1), null)
		assert.ok(store.getRaw(id1, { includeDeleted: true }))

		const undone = store.undoForget(receipt.handle)
		assert.equal(undone.complete, true)
		assert.deepEqual(undone.restored.raws, [id1])
		assert.ok(store.getRaw(id1))

		store.softDeleteRaw(id1, clock)
		store.softDeleteRaw(id2, clock)
		const purged = store.purgeDeletedRaws({ all: true })
		assert.equal(purged, 2)
		assert.equal(store.getRaw(id1, { includeDeleted: true }), null)
		assert.equal(store.getRaw(id2, { includeDeleted: true }), null)
	} finally {
		cleanup()
	}
})

test('tidyNoiseRaws removes junk phrases and preserves meaningful messages', () => {
	const { store, cleanup } = makeStore()
	try {
		const junk = store.insertRaw({ text: '改吧', role: ROLE_USER })
		const keep = store.insertRaw({ text: '把这四个默认预设去掉', role: ROLE_USER })
		const removed = store.tidyNoiseRaws()
		assert.deepEqual(removed, [junk])
		assert.equal(store.getRaw(junk), null)
		assert.ok(store.getRaw(keep))
	} finally {
		cleanup()
	}
})

test('findRaw matches every word of a spaced query anywhere in the text, then supplements with OR hits', () => {
	const { store, cleanup } = makeStore()
	try {
		const both = store.insertRaw({ text: '备份脚本要写到 D 盘的路径下面', role: ROLE_USER, ts: 1000 })
		const oneWord = store.insertRaw({ text: '这条只提到了路径', role: ROLE_USER, ts: 2000 })
		store.insertRaw({ text: '今天买了两斤苹果', role: ROLE_USER, ts: 3000 })

		assert.deepEqual(store.findRaw({ query: '备份' }).map((row) => row.id), [both])
		assert.deepEqual(store.findRaw({ query: '备份路径' }).map((row) => row.id), [], 'a whole-string LIKE misses a spaced query')

		const spaced = store.findRaw({ query: '备份 路径' })
		assert.equal(spaced[0].id, both, 'the AND hit comes first')
		assert.deepEqual(spaced.map((row) => row.id), [both, oneWord], 'the OR supplement follows it')

		const enough = store.findRaw({ query: '备份 路径', limit: 1 })
		assert.deepEqual(enough.map((row) => row.id), [both], 'a full page of AND hits is never padded')
	} finally {
		cleanup()
	}
})

test('findRaw keeps one workspace out of another workspace’s answer', () => {
	const { store, cleanup } = makeStore()
	try {
		const mine = store.insertRaw({
			text: '备份脚本要写到 D 盘的路径下面',
			role: ROLE_USER,
			ts: 1000,
			scopeKind: SCOPE_PROJECT,
			scopeKey: 'aaaaaaaaaaaa',
		})
		const theirs = store.insertRaw({
			text: '备份脚本要写到 E 盘的路径下面',
			role: ROLE_USER,
			ts: 2000,
			scopeKind: SCOPE_PROJECT,
			scopeKey: 'bbbbbbbbbbbb',
		})

		const scoped = store.findRaw({ query: '备份 路径', scope: { kind: SCOPE_PROJECT, key: 'aaaaaaaaaaaa' } })
		assert.deepEqual(scoped.map((row) => row.id), [mine])
		assert.deepEqual(store.findRaw({ query: '备份 路径' }).map((row) => row.id), [theirs, mine])
	} finally {
		cleanup()
	}
})

test('getRawNeighbors reads the adjacent live turns of one session only', () => {
	const { store, cleanup } = makeStore()
	try {
		const first = store.insertRaw({ text: '备份路径放哪里？', role: ROLE_USER, sessionId: 's1', seq: 1, ts: 1000 })
		const middle = store.insertRaw({ text: '备份路径改到 D 盘', role: ROLE_ASSISTANT, sessionId: 's1', seq: 2, ts: 2000 })
		const forgotten = store.insertRaw({ text: '这句已经被忘掉了', role: ROLE_USER, sessionId: 's1', seq: 3, ts: 3000 })
		const last = store.insertRaw({ text: '好的，这就改。', role: ROLE_USER, sessionId: 's1', seq: 4, ts: 4000 })
		store.insertRaw({ text: '另一个会话的备份路径', role: ROLE_USER, sessionId: 's2', seq: 2, ts: 5000 })
		store.softDeleteRaw(forgotten)

		const around = store.getRawNeighbors('s1', 2)
		assert.equal(around.prev.id, first)
		assert.equal(around.next.id, last, 'a forgotten row is not a neighbour')

		const edge = store.getRawNeighbors('s1', 1)
		assert.equal(edge.prev, null)
		assert.equal(edge.next.id, middle)
		const tail = store.getRawNeighbors('s1', 4)
		assert.equal(tail.prev.id, middle)
		assert.equal(tail.next, null)
		assert.deepEqual(store.getRawNeighbors('', 2), { prev: null, next: null })
		assert.deepEqual(store.getRawNeighbors('s1', Number.NaN), { prev: null, next: null })
		assert.deepEqual(store.getRawNeighbors(null, 2), { prev: null, next: null })
	} finally {
		cleanup()
	}
})

test('vector embeddings persist and rank by cosine similarity', () => {
	const { store, cleanup } = makeStore()
	try {
		const a = store.insertRaw({ text: '数据库迁移方案', role: ROLE_USER })
		const b = store.insertRaw({ text: '今天天气不错', role: ROLE_USER })
		store.setRawEmbedding(a, [1, 0, 0])
		store.setRawEmbedding(b, [0, 1, 0])

		const hits = store.searchRawByVector({ vector: [0.98, 0.02, 0], topK: 5 })
		assert.equal(hits[0].id, a)
		assert.ok(hits[0].similarity > hits[1].similarity)
	} finally {
		cleanup()
	}
})

test('the prepared-statement cache stays bounded across variable-length IN queries', () => {
	const { store, cleanup } = makeStore()
	try {
		const ids = []
		for (let i = 0; i < 320; i += 1) {
			ids.push(store.insertRaw({ text: '第 ' + i + ' 条原话', role: ROLE_USER }))
		}
		const factIds = Array.from({ length: 320 }, (_, i) => 'f_' + String(i).padStart(12, '0'))

		// Every array length is a different SQL string, so an unbounded cache grows forever.
		for (let n = 1; n <= 300; n += 1) {
			assert.equal(store.getRawsByIds(ids.slice(0, n)).length, n, 'length ' + n + ' still answers')
			assert.deepEqual(store.getFactRelations(factIds.slice(0, n)), { entities: [], neighbors: [] })
		}

		assert.ok(store.stmtCacheSize() <= 256, 'the statement cache never grows past its cap: ' + store.stmtCacheSize())
	} finally {
		cleanup()
	}
})


test('a refused secret names its rule whatever shape the detector answers with', () => {
	const { store, cleanup } = makeStore()
	try {
		assert.throws(
			() => store.insertRaw({ text: 'my key is sk-test-1234567890abcdef1234567890', role: ROLE_USER }),
			(error) => {
				assert.ok(error instanceof SecretRefusedError)
				assert.equal(typeof error.rule, 'string')
				assert.notEqual(error.rule, '')
				assert.equal(error.rule.includes('undefined'), false)
				assert.equal(error.message.includes('undefined'), false)
				return true
			},
		)
		assert.equal(new SecretRefusedError('规则名').rule, '规则名')
		assert.equal(new SecretRefusedError({ rule: '对象规则' }).rule, '对象规则')
		assert.equal(new SecretRefusedError(undefined).rule, '未知规则')
	} finally {
		cleanup()
	}
})

test('retireRaw and unretireRaw hide and restore raws across FTS5, vecIndex, and listRawPage', () => {
	const { store, cleanup } = makeStore()
	try {
		const id = store.insertRaw({ text: '旧配置：数据库连接超时设为 500ms', role: ROLE_USER, ts: 1000 })
		store.setRawEmbedding(id, [1, 0, 0, 0])

		assert.equal(store.retireRaw(id, 2000), true)
		assert.equal(store.retireRaw(id, 2000), false)
		assert.equal(store.getRaw(id).retiredAt, 2000)
		assert.equal(store.searchRawSegmented({ query: '数据库连接' }).andHits.length, 0)
		assert.equal(store.searchRawByVector({ vector: [1, 0, 0, 0], topK: 5 }).length, 0)
		assert.equal(store.listRawPage({ status: 'active' }).total, 0)
		assert.equal(store.listRawPage({ status: 'retired' }).rows[0].id, id)

		assert.equal(store.unretireRaw(id), true)
		assert.equal(store.getRaw(id).retiredAt, null)
		assert.equal(store.searchRawSegmented({ query: '数据库连接' }).andHits[0].id, id)
		assert.equal(store.searchRawByVector({ vector: [1, 0, 0, 0], topK: 5 })[0].id, id)
		assert.equal(store.listRawPage({ status: 'active' }).total, 1)
	} finally {
		cleanup()
	}
})

test('retired raws are excluded from vecIndex reload after closing and reopening the store', () => {
	const dir = mkdtempSync(join(tmpdir(), 'dsh-mind-retire-reopen-'))
	const dbPath = join(dir, 'mind.db')
	try {
		const s1 = openStore(dbPath)
		const activeId = s1.insertRaw({ text: '有效配置：冷备放在 D 盘', role: ROLE_USER, ts: 1000 })
		const retiredId = s1.insertRaw({ text: '过时配置：冷备放在 C 盘', role: ROLE_USER, ts: 1001 })
		s1.setRawEmbedding(activeId, [1, 0, 0, 0])
		s1.setRawEmbedding(retiredId, [0.99, 0.1, 0, 0])
		assert.equal(s1.searchRawByVector({ vector: [1, 0, 0, 0], topK: 5 }).length, 2)
		assert.equal(s1.vecIndexStats().liveCount, 2)
		assert.equal(s1.retireRaw(retiredId, 2000), true)
		assert.equal(s1.vecIndexStats().liveCount, 1)
		s1.close()

		const s2 = openStore(dbPath)
		try {
			const hits = s2.searchRawByVector({ vector: [1, 0, 0, 0], topK: 5 })
			assert.deepEqual(hits.map((h) => h.id), [activeId])
			const stats = s2.vecIndexStats()
			assert.equal(stats.liveCount, 1, 'reopened vecIndex liveCount excludes retired raws')
			assert.equal(stats.count, 1, 'retired raw is not loaded back into vecIndex')
		} finally {
			s2.close()
		}
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test('fact-cited raws are protected from expiration and report accurate refCount & countRawCitations', () => {
	const { store, cleanup } = makeStore()
	try {
		const citedId = store.insertRaw({ text: '生产冷备放到 D 盘', role: ROLE_USER, ts: 1000 })
		const uncitedId = store.insertRaw({ text: '十天前的普通记录', role: ROLE_USER, ts: 1000 })

		store.upsertFact({
			subject: '备份',
			predicate: '路径',
			object: 'D盘',
			sourceRawIds: [citedId],
			eventTs: 2000,
		})

		assert.equal(store.countRawCitations(citedId), 1)
		assert.equal(store.countRawCitations(uncitedId), 0)

		const page = store.listRawPage({ limit: 10 })
		const citedRow = page.rows.find((r) => r.id === citedId)
		const uncitedRow = page.rows.find((r) => r.id === uncitedId)
		assert.equal(citedRow.refCount, 1)
		assert.equal(citedRow.citingTexts.length, 1)
		assert.equal(uncitedRow.refCount, 0)

		const expired = store.softDeleteExpiredRaws({ cutoff: 5000, now: 10_000 })
		assert.deepEqual(expired, [uncitedId])
		assert.ok(store.getRaw(citedId), 'fact-cited raw is never expired')

		const immediate = store.softDeleteExpiredRaws({ immediate: true, now: 10_000 })
		assert.deepEqual(immediate, [], 'fact-cited raw survives even immediate cleanup')
	} finally {
		cleanup()
	}
})

test('aux_vec, model fingerprint, tierFilterInclusive, and tool_digest upgrades work end to end', () => {
	const { store, cleanup } = makeStore()
	try {
		assert.equal(store.getModelFingerprint(), null)
		store.setModelFingerprint('bge-small-zh-v1.5:512')
		assert.equal(store.getModelFingerprint(), 'bge-small-zh-v1.5:512')

		const projA = { kind: SCOPE_PROJECT, key: 'aaaaaaaaaaaa' }
		const projB = { kind: SCOPE_PROJECT, key: 'bbbbbbbbbbbb' }
		assert.match(tierFilter(projA).sql, /scope_kind = \? AND scope_key = \?/)
		assert.match(tierFilterInclusive(projA).sql, /OR scope_kind = \?/)

		store.upsertAuxEmbedding({
			refType: 'fact',
			refId: 'f_global',
			scopeKind: SCOPE_PERSON,
			scopeKey: '',
			textHash: 'h1',
			embedding: [1, 0, 0, 0],
			ts: 1000,
		})
		store.upsertAuxEmbedding({
			refType: 'topic',
			refId: 'ws:aaaaaaaaaaaa:db',
			scopeKind: SCOPE_PROJECT,
			scopeKey: 'aaaaaaaaaaaa',
			textHash: 'h2',
			embedding: [0.95, 0.31, 0, 0],
			ts: 2000,
		})
		store.upsertAuxEmbedding({
			refType: 'digest',
			refId: 'd_other',
			scopeKind: SCOPE_PROJECT,
			scopeKey: 'bbbbbbbbbbbb',
			textHash: 'h3',
			embedding: [1, 0, 0, 0],
			ts: 3000,
		})

		const auxHits = store.searchAuxByVector({ vector: [1, 0, 0, 0], scope: projA, limit: 5, minScore: 0.5 })
		const auxIds = auxHits.map((h) => h.refId)
		assert.ok(auxIds.includes('f_global'), 'person aux_vec visible inside project A')
		assert.ok(auxIds.includes('ws:aaaaaaaaaaaa:db'), 'project A aux_vec visible')
		assert.equal(auxIds.includes('d_other'), false, 'project B aux_vec strictly isolated')
		assert.equal(store.deleteAuxEmbedding('fact', 'f_global'), true)
		assert.equal(store.getAuxEmbeddingMeta('fact', 'f_global'), null)

		// Tool digest upgrades: metadata persistence, retirement/deletion, and turn-raw resolution.
		const u1 = store.insertRaw({ text: '帮我修一下 db 锁库', role: ROLE_USER, sessionId: 's_dig', seq: 1, ts: 1000 })
		const a1 = store.insertRaw({ text: '已加上 busy_timeout=5000', role: ROLE_ASSISTANT, sessionId: 's_dig', seq: 2, ts: 1100 })
		const d1 = store.insertToolDigest({
			sessionId: 's_dig',
			seq: 3,
			ts: 1200,
			scopeKind: SCOPE_PROJECT,
			scopeKey: 'aaaaaaaaaaaa',
			summary: '编辑 src/db.js，设置 busy_timeout',
			entities: ['src/db.js'],
			taskHint: '修复 SQLITE_BUSY',
			status: 'ok',
			meta: { toolCount: 2 },
		})
		const d2 = store.insertToolDigest({
			sessionId: 's_dig2',
			seq: 10,
			ts: 1300,
			scopeKind: SCOPE_PERSON,
			scopeKey: '',
			summary: '全局脚本：备份路径配置',
			sourceRawIds: [u1],
		})
		const dOther = store.insertToolDigest({
			scopeKind: SCOPE_PROJECT,
			scopeKey: 'bbbbbbbbbbbb',
			summary: '其他项目配置 busy_timeout',
		})

		const dSearch = store.searchToolDigests({ query: 'busy_timeout 备份路径', scope: projA, limit: 10 })
		assert.ok(dSearch.some((d) => d.id === d1))
		assert.equal(dSearch.some((d) => d.id === dOther), false, 'other project digest isolated')
		const d1Row = dSearch.find((d) => d.id === d1)
		assert.equal(d1Row.taskHint, '修复 SQLITE_BUSY')
		assert.equal(d1Row.status, 'ok')
		assert.deepEqual(d1Row.meta, { toolCount: 2 })

		// Turn raws resolution: via (session_id, seq) pair and via sourceRawIds
		const turnRaws = store.getDigestTurnRaws(d1)
		assert.deepEqual(turnRaws.map((r) => r.id), [u1, a1])
		assert.equal(turnRaws.user.id, u1)
		assert.equal(turnRaws.assistant.id, a1)
		assert.deepEqual(store.getDigestTurnRaws(d2).map((r) => r.id), [u1])

		// Retire / unretire / delete tool_digest
		assert.equal(store.retireToolDigest(d1, 2000), true)
		assert.equal(store.listToolDigests({ scope: projA, status: 'active' }).rows.some((d) => d.id === d1), false)
		assert.equal(store.listToolDigests({ scope: projA, status: 'retired' }).rows[0].id, d1)
		assert.equal(store.unretireToolDigest(d1), true)
		assert.equal(store.listToolDigests({ scope: projA, status: 'active' }).rows.some((d) => d.id === d1), true)
		assert.equal(store.deleteToolDigest(d2, 2500), true)
		assert.equal(store.listToolDigests({ status: 'deleted' }).rows[0].id, d2)
	} finally {
		cleanup()
	}
})

