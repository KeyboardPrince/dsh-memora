import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openStore, SecretRefusedError, RAW_ID_PATTERN, ROLE_USER, ROLE_ASSISTANT } from '../src/store.js'
import { SCOPE_PROJECT } from '../src/scope.js'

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

