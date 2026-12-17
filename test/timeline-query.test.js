import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { createPanelHandler } from '../src/panel.js'
import { openStore } from '../src/store.js'

function withStore(run) {
	const dir = mkdtempSync(join(tmpdir(), 'dsh-memora-timeline-'))
	const store = openStore(join(dir, 'mind', 'mind.db'))
	const get = async (query) => {
		const handler = createPanelHandler({ getStore: () => store, home: dir })
		const response = await handler(new Request('http://local/api/dsh-mind/memory?' + query))
		return { status: response.status, body: await response.json() }
	}
	return Promise.resolve()
		.then(() => run({ dir, store, get }))
		.finally(() => {
			store.close()
			rmSync(dir, { recursive: true, force: true })
		})
}

function addVersion(store, subject, object, ts, extra = {}) {
	return store.upsertFact({
		scopeKind: 'person',
		scopeKey: '',
		subject,
		predicate: '结论',
		object,
		eventTs: ts,
		forceVersion: true,
		...extra,
	})
}

test('timeline query search exceeds the old 400-row pool with exact total and lossless cursor pages', async () => {
	await withStore(async ({ store }) => {
		const base = Date.UTC(2026, 0, 10, 12)
		for (let i = 0; i < 430; i += 1) {
			addVersion(store, '批量主题' + String(i).padStart(3, '0'), '量子批次结论 ' + i, base + i * 1000)
		}
		let cursor = null
		const ids = []
		let firstTotal = -1
		do {
			const page = store.listFactsTimeline({
				query: '量子批次',
				status: 'active',
				limit: 37,
				cursor,
			})
			if (firstTotal < 0) firstTotal = page.total
			ids.push(...page.rows.map((row) => row.id))
			cursor = page.nextCursor
			if (!page.hasMore) break
		} while (cursor !== null)
		assert.equal(firstTotal, 430)
		assert.equal(ids.length, 430)
		assert.equal(new Set(ids).size, 430)
	})
})

test('timeline month, changed-only, status counts, months and cursor pages agree with the complete table', async () => {
	await withStore(async ({ store }) => {
		const jan = Date.UTC(2026, 0, 10, 12)
		const feb = Date.UTC(2026, 1, 10, 12)
		const mar = Date.UTC(2026, 2, 10, 12)
		addVersion(store, '主题A', 'A1', jan)
		addVersion(store, '主题A', 'A2', feb)
		addVersion(store, '主题A', 'A3', mar)
		const topicB = addVersion(store, '主题B', 'B1', jan)
		addVersion(store, '主题C', 'C1', feb)

		let cursor = null
		const grouped = []
		do {
			const page = store.listFactsTimeline({
				status: 'all',
				grouped: true,
				limit: 1,
				cursor,
			})
			assert.equal(page.total, 3)
			assert.deepEqual(page.months, ['2026-03', '2026-02', '2026-01'])
			grouped.push(...page.rows)
			cursor = page.nextCursor
			if (!page.hasMore) break
		} while (cursor !== null)
		assert.deepEqual(grouped.map((row) => row.subject), ['主题A', '主题C', '主题B'])
		assert.deepEqual(grouped.map((row) => row.versionCount), [3, 1, 1])

		const changed = store.listFactsTimeline({
			status: 'all',
			grouped: true,
			onlyChanged: true,
			limit: 50,
		})
		assert.deepEqual(changed.rows.map((row) => row.subject), ['主题A'])
		assert.equal(changed.total, 1)

		const february = store.listFactsTimeline({
			status: 'all',
			grouped: true,
			month: '2026-02',
			limit: 50,
		})
		assert.deepEqual(february.rows.map((row) => row.subject), ['主题C'])
		assert.equal(february.total, 1)
		assert.deepEqual(february.counts, { active: 1, superseded: 1, all: 2 })

		const changedMarch = store.listFactsTimeline({
			status: 'active',
			month: '2026-03',
			onlyChanged: true,
			limit: 50,
		})
		assert.deepEqual(changedMarch.rows.map((row) => row.object), ['A3'])
		assert.equal(changedMarch.total, 1)

		store.pinFact(topicB.id, true)
		let pinnedCursor = null
		const pinnedOrder = []
		do {
			const page = store.listFactsTimeline({
				status: 'all',
				grouped: true,
				limit: 1,
				cursor: pinnedCursor,
			})
			pinnedOrder.push(...page.rows.map((row) => row.subject))
			pinnedCursor = page.nextCursor
			if (!page.hasMore) break
		} while (pinnedCursor !== null)
		assert.deepEqual(pinnedOrder, ['主题B', '主题A', '主题C'])
	})
})

test('timeline handler returns first detail in the same response and rejects stale cursor appends', async () => {
	await withStore(async ({ store, get }) => {
		const ts = Date.UTC(2026, 4, 10, 12)
		const first = addVersion(store, '并发主题', '第一版', ts)
		addVersion(store, '第二个主题', '第二版', ts + 5000)

		const page = await get('view=timeline&status=active&limit=1&includeDetail=1')
		assert.equal(page.status, 200)
		assert.equal(page.body.rows.length, 1)
		assert.equal(page.body.total, 2)
		assert.equal(page.body.detail.rowId, page.body.rows[0].id)
		assert.equal(page.body.detail.history.length, 1)
		assert.ok(page.body.nextCursor)
		assert.ok(page.body.revision)

		store.insertRaw({ text: '与事实时间线无关的新原话', role: 'user' })
		const unrelated = await get(
			'view=timeline&status=active&limit=1&cursor=' +
				encodeURIComponent(page.body.nextCursor) +
				'&revision=' +
				encodeURIComponent(page.body.revision),
		)
		assert.equal(unrelated.status, 200, 'unrelated raw writes do not invalidate a fact cursor')
		assert.equal(unrelated.body.revision, page.body.revision)

		addVersion(store, '并发主题', '修订版', ts + 10_000)
		const stale = await get(
			'view=timeline&status=active&limit=1&cursor=' +
				encodeURIComponent(page.body.nextCursor) +
				'&revision=' +
				encodeURIComponent(page.body.revision),
		)
		assert.equal(stale.status, 409)
		assert.equal(stale.body.code, 'timeline_stale')

		const invalidMonth = await get('view=timeline&month=2026-99')
		assert.equal(invalidMonth.status, 400)
		assert.equal(invalidMonth.body.code, 'invalid_month')
		const invalidCursor = await get('view=timeline&cursor=not-a-cursor')
		assert.equal(invalidCursor.status, 400)
		assert.equal(invalidCursor.body.code, 'invalid_cursor')
		assert.equal(store.getFactHistory({ subject: '并发主题', predicate: '结论' }).length, 2)
		assert.equal(first.id !== undefined, true)
	})
})
