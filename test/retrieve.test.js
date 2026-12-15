import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { MIN_VECTOR_SIMILARITY, buildFtsMatch, conflictDownrankMultiplier, recencyMultiplier, searchRaws } from '../src/retrieve.js'
import { openStore, ROLE_USER, ROLE_ASSISTANT } from '../src/store.js'
import { SCOPE_PERSON, SCOPE_PROJECT } from '../src/scope.js'

test('buildFtsMatch strips FTS5 operators and quotes tokens', () => {
	assert.equal(buildFtsMatch('数据库 备份'), '"数据库" OR "备份"')
	assert.equal(buildFtsMatch('***'), null)
})

test('searchRaws fuses keyword and vector hits over verbatim raws', () => {
	const dir = mkdtempSync(join(tmpdir(), 'dsh-mind-retrieve-'))
	const store = openStore(join(dir, 'mind.db'))
	try {
		const kwId = store.insertRaw({ text: '请帮我检查下拉菜单的样式', role: ROLE_USER, ts: 1000 })
		const vecId = store.insertRaw({ text: '我讨厌长篇大论，回答越短越好', role: ROLE_USER, ts: 2000 })
		const otherId = store.insertRaw({ text: '今天买了两斤苹果', role: ROLE_ASSISTANT, ts: 3000 })
		store.setRawEmbedding(kwId, [0, 1, 0])
		store.setRawEmbedding(vecId, [1, 0, 0])
		store.setRawEmbedding(otherId, [0, 0, 1])

		const kwRes = searchRaws(store, { query: '下拉菜单' })
		assert.equal(kwRes.rows[0].id, kwId)

		const vecRes = searchRaws(store, { query: '阅读风格偏好', queryVector: [0.99, 0.01, 0] })
		assert.equal(vecRes.rows[0].id, vecId)
	} finally {
		store.close()
		rmSync(dir, { recursive: true, force: true })
	}
})

test('searchRaws finds a two-character Chinese word and a spaced multi-word query', () => {
	const dir = mkdtempSync(join(tmpdir(), 'dsh-mind-retrieve-'))
	const store = openStore(join(dir, 'mind.db'))
	try {
		const both = store.insertRaw({ text: '备份脚本要写到 D 盘的路径下面', role: ROLE_USER, ts: 1000 })
		const oneWord = store.insertRaw({ text: '这条只提到了路径，没说别的', role: ROLE_ASSISTANT, ts: 2000 })
		store.insertRaw({ text: '今天买了两斤苹果', role: ROLE_USER, ts: 3000 })

		const twoChar = searchRaws(store, { query: '备份' })
		assert.deepEqual(twoChar.rows.map((row) => row.id), [both])

		// The two words sit apart in the text, so neither a trigram index nor a
		// whole-string LIKE could find the row; the AND leg does.
		const spaced = searchRaws(store, { query: '备份 路径' })
		assert.equal(spaced.rows[0].id, both)
		assert.ok(spaced.rows.some((row) => row.id === oneWord), 'the OR supplement rides along after the AND hit')
		assert.ok(
			spaced.rows.findIndex((row) => row.id === oneWord) > spaced.rows.findIndex((row) => row.id === both),
			'an AND hit always outranks an OR hit',
		)
	} finally {
		store.close()
		rmSync(dir, { recursive: true, force: true })
	}
})

test('searchRaws never lets another workspace answer this workspace’s query', () => {
	const dir = mkdtempSync(join(tmpdir(), 'dsh-mind-retrieve-'))
	const store = openStore(join(dir, 'mind.db'))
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

		const scoped = searchRaws(store, { query: '备份 路径', scope: { kind: SCOPE_PROJECT, key: 'aaaaaaaaaaaa' } })
		assert.deepEqual(scoped.rows.map((row) => row.id), [mine])

		const all = searchRaws(store, { query: '备份 路径' })
		assert.deepEqual(all.rows.map((row) => row.id).sort(), [mine, theirs].sort())
	} finally {
		store.close()
		rmSync(dir, { recursive: true, force: true })
	}
})

test('MIN_VECTOR_SIMILARITY (0.46), recencyMultiplier floor (0.5), inclusive project+person ranking, conflict downrank, and matchedExcerpt', () => {
	assert.equal(MIN_VECTOR_SIMILARITY, 0.46)
	assert.equal(recencyMultiplier(0), 1)
	assert.ok(Math.abs(recencyMultiplier(30) - 0.5) < 1e-9)
	assert.equal(recencyMultiplier(365), 0.5, 'recency decay floors at 0.5')

	const dir = mkdtempSync(join(tmpdir(), 'dsh-mind-retrieve-p1-'))
	const now = 100 * 86_400_000
	const store = openStore(join(dir, 'mind.db'), { now: () => now })
	try {
		const scopeA = { kind: SCOPE_PROJECT, key: 'aaaaaaaaaaaa' }
		// 1. Vector below 0.46 noise floor is excluded; >= 0.46 is kept.
		const noisyId = store.insertRaw({ text: '完全无关的噪音记录', role: ROLE_USER, ts: now, scopeKind: SCOPE_PERSON, scopeKey: '' })
		const validId = store.insertRaw({ text: '关于全局偏好：回复简短直接', role: ROLE_USER, ts: now - 5 * 86_400_000, scopeKind: SCOPE_PERSON, scopeKey: '' })
		const projId = store.insertRaw({ text: '关于全局偏好：本项目也简短直接', role: ROLE_USER, ts: now - 5 * 86_400_000, scopeKind: SCOPE_PROJECT, scopeKey: 'aaaaaaaaaaaa' })
		const otherProjId = store.insertRaw({ text: '关于全局偏好：另一个项目', role: ROLE_USER, ts: now, scopeKind: SCOPE_PROJECT, scopeKey: 'bbbbbbbbbbbb' })

		// cos([1,0], [0.42, 0.9075]) ≈ 0.42 < 0.46
		store.setRawEmbedding(noisyId, [0.42, 0.9075, 0, 0])
		store.setRawEmbedding(validId, [0.85, 0.5268, 0, 0])
		store.setRawEmbedding(projId, [0.85, 0.5268, 0, 0])
		store.setRawEmbedding(otherProjId, [0.99, 0.14, 0, 0])

		const vecHits = store.searchRawByVector({ vector: [1, 0, 0, 0], scope: scopeA, minSimilarity: MIN_VECTOR_SIMILARITY, topK: 10 })
		const vecIds = vecHits.map((r) => r.id)
		assert.equal(vecIds.includes(noisyId), false, 'below 0.46 noise floor excluded')
		assert.equal(vecIds.includes(otherProjId), false, 'other project strictly isolated')
		assert.equal(vecIds[0], projId, 'project match outranks equal-similarity person match')
		assert.ok(vecIds.includes(validId), 'person match visible inside project scope')

		// 2. Conflict downranking demotes older raw superseded by an active fact.
		const oldRaw = store.insertRaw({ text: '数据库方案决定使用 SQLite 存储', role: ROLE_USER, ts: now - 20 * 86_400_000, scopeKind: SCOPE_PROJECT, scopeKey: 'aaaaaaaaaaaa' })
		const newRaw = store.insertRaw({ text: '数据库方案已经切换成 PostgreSQL 集群', role: ROLE_USER, ts: now - 1 * 86_400_000, scopeKind: SCOPE_PROJECT, scopeKey: 'aaaaaaaaaaaa' })
		const f1 = store.upsertFact({ scopeKind: SCOPE_PROJECT, scopeKey: 'aaaaaaaaaaaa', subject: '数据库', predicate: '方案', object: 'SQLite', eventTs: now - 20 * 86_400_000, sourceRawIds: [oldRaw] })
		store.upsertFact({ scopeKind: SCOPE_PROJECT, scopeKey: 'aaaaaaaaaaaa', subject: '数据库', predicate: '方案', object: 'PostgreSQL', eventTs: now - 2 * 86_400_000, sourceRawIds: [newRaw] })
		assert.ok(f1.id)
		const activeFacts = store.searchFacts({ query: '数据库 方案', scope: scopeA })
		assert.ok(conflictDownrankMultiplier({ id: oldRaw, text: '数据库方案决定使用 SQLite 存储', ts: now - 20 * 86_400_000 }, activeFacts) < 1)
		assert.equal(conflictDownrankMultiplier({ id: newRaw, text: '数据库方案已经切换成 PostgreSQL 集群', ts: now - 1 * 86_400_000 }, activeFacts), 1)
		const conflictRes = searchRaws(store, { query: '数据库 方案', scope: scopeA, now })
		assert.equal(conflictRes.rows[0].id, newRaw)

		// 3. Long multi-chunk raw preserves matchedExcerpt & matchedChunkIdx on searchRawByVector and searchRaws.
		const intro = '前面是一大段无关的日常闲聊和普通日志背景内容。'.repeat(60)
		const tail = '最终上线规范：容器镜像必须打上不可变 Git Commit 标签后推仓。'
		const longId = store.insertRaw({ text: intro + '\n\n## 上线规范\n' + tail, role: ROLE_USER, ts: now, scopeKind: SCOPE_PROJECT, scopeKey: 'aaaaaaaaaaaa' })
		const chunks = store.listRawChunks(longId)
		assert.ok(chunks.length >= 2)
		store.setRawChunkEmbeddingsBatch(chunks.map((c, idx) => ({
			id: c.id,
			vector: idx === chunks.length - 1 ? [0, 0, 1, 0] : [0, 0, 0, 1],
		})))
		const chunkVecHits = store.searchRawByVector({ vector: [0, 0, 1, 0], scope: scopeA, topK: 5 })
		const longVecHit = chunkVecHits.find((r) => r.id === longId)
		assert.ok(longVecHit)
		assert.equal(longVecHit.matchedChunkIdx, chunks.length - 1)
		assert.match(longVecHit.matchedExcerpt, /不可变 Git Commit 标签/)

		const chunkLexRes = searchRaws(store, { query: '不可变 Git Commit', scope: scopeA, now })
		const longLexHit = chunkLexRes.rows.find((r) => r.id === longId)
		assert.ok(longLexHit)
		assert.match(longLexHit.matchedExcerpt, /不可变 Git Commit 标签/)
	} finally {
		store.close()
		rmSync(dir, { recursive: true, force: true })
	}
})
