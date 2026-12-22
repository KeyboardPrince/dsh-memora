import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { searchRaws } from '../src/retrieve.js'
import { openStore } from '../src/store.js'

function withTempStore(fn) {
	const dir = mkdtempSync(join(tmpdir(), 'memora-graph-p1-'))
	const dbPath = join(dir, 'mind.db')
	const store = openStore(dbPath)
	try {
		return fn({ store, dbPath, dir })
	} finally {
		store.close()
		rmSync(dir, { recursive: true, force: true })
	}
}

test('graph replay compares off and legacy without changing default search', async () => {
	const { buildStructuralGraphQueries, runGraphReplay } = await import('../scripts/eval-graph-retrieval.mjs')
	withTempStore(({ store, dbPath }) => {
		const bridgeRaw = store.insertRaw({
			text: 'alpha-svc 与 beta-svc 在 src/db.js 上共享连接池配置',
			scopeKind: 'project',
			scopeKey: 'proj-a',
			role: 'assistant',
		})
		const hop2Raw = store.insertRaw({
			text: 'beta-svc 出现 SQLITE_BUSY 超时并完成退避重试',
			scopeKind: 'project',
			scopeKey: 'proj-a',
			role: 'assistant',
		})
		const noEntityRaw = store.insertRaw({
			text: '今天中午吃了很好吃的牛肉面',
			scopeKind: 'project',
			scopeKey: 'proj-a',
			role: 'user',
		})
		assert.ok(bridgeRaw && hop2Raw && noEntityRaw)

		const defaultRes = searchRaws(store, {
			query: 'alpha-svc',
			mode: 'hybrid',
			scope: { kind: 'project', key: 'proj-a' },
			includeMatchKind: true,
			limit: 5,
		})
		const legacyRes = searchRaws(store, {
			query: 'alpha-svc',
			mode: 'hybrid',
			scope: { kind: 'project', key: 'proj-a' },
			graphMode: 'legacy',
			graphWeight: 0.55,
			includeMatchKind: true,
			limit: 5,
		})
		const offRes = searchRaws(store, {
			query: 'alpha-svc',
			mode: 'hybrid',
			scope: { kind: 'project', key: 'proj-a' },
			graphMode: 'off',
			includeMatchKind: true,
			limit: 5,
		})
		const zeroWeightRes = searchRaws(store, {
			query: 'alpha-svc',
			mode: 'hybrid',
			scope: { kind: 'project', key: 'proj-a' },
			graphWeight: 0,
			includeMatchKind: true,
			limit: 5,
		})

		assert.ok(Array.isArray(defaultRes.rows))
		assert.ok(Array.isArray(legacyRes.rows))
		assert.ok(Array.isArray(offRes.rows))
		assert.deepEqual(
			defaultRes.rows.map((r) => r.id),
			legacyRes.rows.map((r) => r.id),
			'default searchRaws must match explicit legacy mode',
		)
		assert.deepEqual(
			offRes.rows.map((r) => r.id),
			zeroWeightRes.rows.map((r) => r.id),
			'graphWeight 0 must match graphMode off',
		)
		assert.ok(
			!offRes.rows.some((r) => r.matchKind === 'graph'),
			'graphMode off must exclude graph-only rows',
		)
		assert.ok(
			legacyRes.rows.some((r) => r.id === hop2Raw),
			'legacy graph should discover 2-hop target raw',
		)

		const queries = buildStructuralGraphQueries({ store, limit: 10 })
		assert.ok(Array.isArray(queries) && queries.length > 0)

		const replay = runGraphReplay({ dbPath, queries, graphModes: ['off', 'legacy'], limit: 5 })
		assert.ok(replay.modes.off)
		assert.ok(replay.modes.legacy)
		assert.equal(typeof replay.modes.legacy.recallAt5, 'number')
		assert.equal(typeof replay.modes.legacy.mrrAt10, 'number')
		assert.ok(Array.isArray(replay.rows))
	})
})
