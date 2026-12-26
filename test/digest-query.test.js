import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { createPanelHandler } from '../src/panel.js'
import { openStore } from '../src/store.js'

function withDigestStore(run) {
	const dir = mkdtempSync(join(tmpdir(), 'dsh-memora-digest-page-'))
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

test('engineering digest search has exact totals and lossless cursor pages beyond the old pool', async () => {
	await withDigestStore(async ({ store, get }) => {
		for (let i = 0; i < 430; i += 1) {
			store.insertToolDigest({
				summary: '量子摘要批次 ' + String(i).padStart(3, '0') + '：' + '背景说明'.repeat(50),
				entities: ['src/quantum.js'],
				ts: 10_000 + i,
			})
		}
		let cursor = null
		let revision = ''
		const ids = []
		let firstTotal = -1
		do {
			const params = [
				'view=digests',
				'paged=1',
				'status=all',
				'limit=37',
				'q=' + encodeURIComponent('量子摘要'),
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
			assert.equal(Object.prototype.hasOwnProperty.call(page.body.rows[0], 'turnRaws'), false)
			assert.match(page.body.rows[0].snippet, /量子摘要批次/)
			if (cursor === null) {
				assert.equal(page.body.detail.id, page.body.rows[0].id)
				assert.ok(Array.isArray(page.body.detail.turnRaws))
			}
			revision = page.body.revision
			ids.push(...page.body.rows.map((row) => row.id))
			cursor = page.body.nextCursor
			if (!page.body.hasMore) break
		} while (cursor !== null)
		assert.equal(firstTotal, 430)
		assert.equal(ids.length, 430)
		assert.equal(new Set(ids).size, 430)
	})
})

test('digest detailId resolves the exact digest even when it is outside the requested page', async () => {
	await withDigestStore(async ({ store, get }) => {
		const ids = []
		for (let i = 0; i < 60; i += 1) {
			ids.push(store.insertToolDigest({ summary: '目标摘要 ' + i, ts: 30_000 + i }))
		}
		const oldest = ids[0]
		const page = await get(
			'view=digests&paged=1&status=all&limit=10&includeDetail=1&detailId=' + encodeURIComponent(oldest),
		)
		assert.equal(page.status, 200)
		assert.equal(page.body.rows.length, 10)
		assert.equal(page.body.detail.id, oldest)
		assert.equal(page.body.rows.some((row) => row.id === oldest), false)
	})
})

test('digest search covers files and commands stored in metadata', async () => {
	await withDigestStore(async ({ store, get }) => {
		const id = store.insertToolDigest({
			summary: '完成了一次界面修复，没有在正文里写工具名',
			taskHint: '处理按钮状态',
			meta: {
				files: ['src/very-specific-widget.js'],
				commands: [{ cmd: 'npm run unique-build-check', ok: true }],
				errors: ['unique-runtime-error'],
			},
			ts: 50_000,
		})
		for (const query of ['very-specific-widget', 'unique-build-check', 'unique-runtime-error']) {
			const page = await get('view=digests&paged=1&status=all&limit=10&q=' + encodeURIComponent(query))
			assert.equal(page.status, 200)
			assert.equal(page.body.total, 1, query + ' must find the digest')
			assert.equal(page.body.rows[0].id, id)
			assert.match(page.body.rows[0].snippet, new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
		}
	})
})

test('unretireToolDigest restores metadata terms to the search index', async () => {
	await withDigestStore(async ({ store }) => {
		const id = store.insertToolDigest({
			summary: '完成了一次没有写入命令名的摘要',
			meta: { commands: [{ cmd: 'npm run unique-retire-check', ok: true }] },
			ts: 51_000,
		})
		assert.equal(store.searchToolDigests({ query: 'unique-retire-check' }).some((row) => row.id === id), true)
		assert.equal(store.retireToolDigest(id), true)
		assert.equal(store.searchToolDigests({ query: 'unique-retire-check' }).some((row) => row.id === id), false)
		assert.equal(store.unretireToolDigest(id), true)
		assert.equal(store.searchToolDigests({ query: 'unique-retire-check' }).some((row) => row.id === id), true)
	})
})

test('digest cursor pages stay stable until a digest mutation invalidates the revision', async () => {
	await withDigestStore(async ({ store, get }) => {
		const ids = []
		for (let i = 0; i < 65; i += 1) {
			ids.push(store.insertToolDigest({ summary: '工程摘要分页 ' + i, ts: 20_000 + i }))
		}
		const first = await get('view=digests&paged=1&status=all&limit=50')
		assert.equal(first.status, 200)
		assert.equal(first.body.total, 65)
		assert.equal(first.body.rows.length, 50)
		assert.ok(first.body.nextCursor)

		const detail = await get('view=digest-detail&id=' + encodeURIComponent(ids[55]))
		assert.equal(detail.status, 200)
		assert.equal(detail.body.id, ids[55])

		const second = await get(
			'view=digests&paged=1&status=all&limit=50&cursor=' +
				encodeURIComponent(first.body.nextCursor) +
				'&revision=' +
				encodeURIComponent(first.body.revision),
		)
		assert.equal(second.status, 200)
		assert.equal(second.body.rows.length, 15)
		const allIds = first.body.rows.map((row) => row.id).concat(second.body.rows.map((row) => row.id))
		assert.equal(new Set(allIds).size, 65)

		assert.equal(store.retireToolDigest(ids[60]), true)
		const stale = await get(
			'view=digests&paged=1&status=all&limit=50&cursor=' +
				encodeURIComponent(first.body.nextCursor) +
				'&revision=' +
				encodeURIComponent(first.body.revision),
		)
		assert.equal(stale.status, 409)
		assert.equal(stale.body.code, 'digest_stale')
	})
})

test('engineering digest filtering, counts and search stay exact across workspace scopes and days', async () => {
	await withDigestStore(async ({ store, get }) => {
		store.insertToolDigest({
			summary: '项目旧摘要 保留在项目',
			scopeKind: 'project',
			scopeKey: 'aaaaaaaaaaaa',
			ts: Date.now() - 20 * 86_400_000,
		})
		store.insertToolDigest({
			summary: '项目新摘要 可搜索',
			scopeKind: 'project',
			scopeKey: 'aaaaaaaaaaaa',
			ts: Date.now() - 1_000,
		})
		store.insertToolDigest({
			summary: '另一个项目不能泄露',
			scopeKind: 'project',
			scopeKey: 'bbbbbbbbbbbb',
			ts: Date.now() - 1_000,
		})
		store.insertToolDigest({
			summary: '全体记忆的摘要',
			scopeKind: 'person',
			scopeKey: '',
			ts: Date.now() - 1_000,
		})

		const project = await get('view=digests&paged=1&status=all&scope=workspace&scopeKey=aaaaaaaaaaaa&limit=50')
		assert.equal(project.status, 200)
		assert.deepEqual(project.body.rows.map((row) => row.summary).sort(), ['项目新摘要 可搜索', '项目旧摘要 保留在项目'].sort())
		assert.equal(project.body.total, 2)

		const recent = await get(
			'view=digests&paged=1&status=all&scope=workspace&scopeKey=aaaaaaaaaaaa&days=7&limit=50',
		)
		assert.equal(recent.status, 200)
		assert.equal(recent.body.total, 1)
		assert.match(recent.body.rows[0].summary, /项目新摘要/)

		const searched = await get(
			'view=digests&paged=1&status=all&scope=workspace&scopeKey=aaaaaaaaaaaa&q=' +
				encodeURIComponent('可搜索') +
				'&limit=50',
		)
		assert.equal(searched.status, 200)
		assert.equal(searched.body.total, 1)
		assert.equal(searched.body.rows[0].summary, '项目新摘要 可搜索')
		assert.match(searched.body.rows[0].snippet, /可搜索/)

		// P1-06: missing detailId + 0 matching rows must return 200 with detail: null (not 500)
		const missingDetail = await get(
			'view=digests&paged=1&includeDetail=1&detailId=r_missing&q=' + encodeURIComponent('绝无命中词xyz'),
		)
		assert.equal(missingDetail.status, 200)
		assert.equal(missingDetail.body.rows.length, 0)
		assert.equal(missingDetail.body.detail, null)
	})
})
