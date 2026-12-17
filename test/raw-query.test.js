import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { createPanelHandler } from '../src/panel.js'
import { openStore, ROLE_USER } from '../src/store.js'

function withRawStore(run) {
	const dir = mkdtempSync(join(tmpdir(), 'dsh-memora-raw-page-'))
	const store = openStore(join(dir, 'mind', 'mind.db'))
	const get = async (query) => {
		const handler = createPanelHandler({ getStore: () => store, home: dir })
		const response = await handler(new Request('http://local/api/dsh-mind/memory?' + query))
		return { status: response.status, body: await response.json() }
	}
	return Promise.resolve()
		.then(() => run({ store, get }))
		.finally(() => {
			store.close()
			rmSync(dir, { recursive: true, force: true })
		})
}

test('compact literal quote pages have exact totals, cursors, snippets and inline first detail', async () => {
	await withRawStore(async ({ store, get }) => {
		const base = Date.UTC(2026, 0, 10, 12)
		const items = Array.from({ length: 430 }, (_, i) => ({
			text: '量子批次原话编号 ' + i + '：' + '说明'.repeat(80),
			role: ROLE_USER,
			ts: base + i * 1000,
			sessionId: 'raw-page',
			seq: i,
		}))
		const inserted = store.insertRawBatch(items).inserted
		store.upsertFact({
			scopeKind: 'person',
			scopeKey: '',
			subject: '引用测试',
			predicate: '来源',
			object: '保留引用说明',
			sourceRawIds: [inserted[inserted.length - 1]],
		})

		let cursor = null
		let revision = ''
		const ids = []
		let firstTotal = -1
		let citedRow = null
		do {
			const params = [
				'raws=1',
				'paged=1',
				'compact=1',
				'role=user',
				'q=' + encodeURIComponent('量子批次'),
				'limit=37',
			]
			if (cursor === null) params.push('includeDetail=1')
			else {
				params.push('cursor=' + encodeURIComponent(cursor))
				params.push('revision=' + encodeURIComponent(revision))
			}
			const page = await get(params.join('&'))
			assert.equal(page.status, 200)
			if (firstTotal < 0) firstTotal = page.body.total
			assert.equal(page.body.total, 430)
			assert.equal(page.body.compact, true)
			assert.equal(Object.prototype.hasOwnProperty.call(page.body.rows[0], 'text'), false)
			assert.match(page.body.rows[0].snippet, /量子批次/)
			const cited = page.body.rows.find((row) => row.id === inserted[inserted.length - 1])
			if (cited) citedRow = cited
			if (cursor === null) {
				assert.equal(page.body.detail.id, page.body.rows[0].id)
				assert.match(page.body.detail.text, /说明说明/)
			}
			revision = page.body.revision
			ids.push(...page.body.rows.map((row) => row.id))
			cursor = page.body.nextCursor
			if (!page.body.hasMore) break
		} while (cursor !== null)
		assert.equal(firstTotal, 430)
		assert.equal(ids.length, 430)
		assert.equal(new Set(ids).size, 430)
		assert.equal(citedRow.refCount, 1)
		assert.ok(citedRow.citingTexts.includes('引用测试 · 来源：保留引用说明'))
	})
})

test('quote browse pages and selected full detail stay consistent under raw mutations', async () => {
	await withRawStore(async ({ store, get }) => {
		const base = Date.UTC(2026, 1, 10, 12)
		store.insertRawBatch(
			Array.from({ length: 65 }, (_, i) => ({
				text: '浏览分页原话 ' + i,
				role: ROLE_USER,
				ts: base + i * 1000,
				sessionId: 'browse',
				seq: i,
			})),
		)
		const first = await get('raws=1&paged=1&compact=1&role=user&limit=50&includeDetail=1')
		assert.equal(first.status, 200)
		assert.equal(first.body.total, 65)
		assert.equal(first.body.rows.length, 50)
		assert.equal(first.body.hasMore, true)
		assert.ok(first.body.nextCursor)

		const detail = await get('view=raw-detail&id=' + encodeURIComponent(first.body.detail.id))
		assert.equal(detail.status, 200)
		assert.equal(detail.body.row.id, first.body.detail.id)
		assert.match(detail.body.row.text, /浏览分页原话/)

		const second = await get(
			'raws=1&paged=1&compact=1&role=user&limit=50&cursor=' +
				encodeURIComponent(first.body.nextCursor) +
				'&revision=' +
				encodeURIComponent(first.body.revision),
		)
		assert.equal(second.status, 200)
		assert.equal(second.body.rows.length, 15)
		assert.equal(new Set(first.body.rows.map((row) => row.id).concat(second.body.rows.map((row) => row.id))).size, 65)

		store.insertRaw({ text: '分页中途新增的原话', role: ROLE_USER, ts: base + 99_000, sessionId: 'browse', seq: 99 })
		const stale = await get(
			'raws=1&paged=1&compact=1&role=user&limit=50&cursor=' +
				encodeURIComponent(first.body.nextCursor) +
				'&revision=' +
				encodeURIComponent(first.body.revision),
		)
		assert.equal(stale.status, 409)
		assert.equal(stale.body.code, 'raw_stale')
	})
})

test('paged quote lanes keep literal matches exact and move graph/semantic recall into marked related rows', async () => {
	await withRawStore(async ({ store, get }) => {
		const literal = store.insertRaw({
			text: '在 src/db.js 触发了 SQLITE_BUSY 锁库',
			role: ROLE_USER,
			ts: 1000,
		})
		const graph = store.insertRaw({
			text: '给 src/db.js 加上 busy_timeout 参数就稳了',
			role: ROLE_USER,
			ts: 2000,
		})
		const literalPage = await get(
			'raws=1&paged=1&compact=1&role=user&semantic=0&limit=20&q=' +
				encodeURIComponent('SQLITE_BUSY'),
		)
		assert.equal(literalPage.status, 200)
		assert.deepEqual(literalPage.body.rows.map((row) => row.id), [literal])
		assert.equal(literalPage.body.rows[0].matchKind, 'keyword')
		assert.equal(literalPage.body.rows[0].related, undefined)
		assert.equal(literalPage.body.total, 1)

		const relatedPage = await get(
			'raws=1&paged=1&compact=1&role=user&semanticOnly=1&limit=20&q=' +
				encodeURIComponent('SQLITE_BUSY'),
		)
		assert.equal(relatedPage.status, 200)
		const relatedId = relatedPage.body.rows.find((row) => row.id === graph)?.id
		assert.equal(relatedId, graph)
		const related = relatedPage.body.rows.find((row) => row.id === graph)
		assert.equal(related.related, true)
		assert.equal(related.matchKind, 'graph')
		assert.equal(Object.prototype.hasOwnProperty.call(related, 'text'), false)
		assert.equal(relatedPage.body.approximateTotal, true)
	})
})
