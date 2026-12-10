import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { buildFtsMatch, searchRaws } from '../src/retrieve.js'
import { openStore, ROLE_USER, ROLE_ASSISTANT } from '../src/store.js'
import { SCOPE_PROJECT } from '../src/scope.js'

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
