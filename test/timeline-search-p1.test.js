import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { createVectorLifecycle } from '../src/vector-lifecycle.js'
import { createModelToolRegistrations, parseTimeBound } from '../src/host-tools.js'
import { PANEL_ROUTE, createPanelHandler } from '../src/panel.js'
import { PERSON_SCOPE_KEY, SCOPE_PERSON, SCOPE_PROJECT, scopeForRoot } from '../src/scope.js'
import { slimExpiredAiRaws } from '../src/skeleton-slim.js'
import { openStore } from '../src/store.js'

const DAY_MS = 86_400_000

async function withTempHarness(nowMs, { projectRoot = '/repo/alpha', embedQuery = null } = {}, fn) {
	const dir = mkdtempSync(join(tmpdir(), 'dsh-memora-p1-'))
	const store = openStore(join(dir, 'test.sqlite'), { now: () => nowMs })
	const registered = new Map()
	const regs = createModelToolRegistrations({
		defineTool: (def) => def,
		memoryEnabled: () => true,
		projectRootForSession: () => projectRoot,
		getStore: () => store,
		embedQuery,
	})
	const toolsApi = {
		register(def) {
			registered.set(def.name, def)
			return () => registered.delete(def.name)
		},
	}
	for (const [, factory] of regs) {
		factory(toolsApi)
	}
	const searchTool = registered.get('mind_memory_search')
	try {
		return await fn({ store, searchTool, projectScope: scopeForRoot(projectRoot) })
	} finally {
		store.close()
		rmSync(dir, { recursive: true, force: true })
	}
}

test('parseTimeBound handles YYYY-MM-DD local bounds, ISO timestamps, epoch ms, and invalid inputs', () => {
	const startRes = parseTimeBound('2026-12-01', 'start')
	assert.equal(startRes.ok, true)
	assert.equal(startRes.ts, new Date(2026, 11, 1, 0, 0, 0, 0).getTime())

	const endRes = parseTimeBound('2026-12-01', 'end')
	assert.equal(endRes.ok, true)
	assert.equal(endRes.ts, new Date(2026, 11, 1, 23, 59, 59, 999).getTime())

	const isoRes = parseTimeBound('2026-12-01T15:30:00Z', 'start')
	assert.equal(isoRes.ok, true)
	assert.equal(isoRes.ts, Date.parse('2026-12-01T15:30:00Z'))

	const numRes = parseTimeBound(1700000000000, 'start')
	assert.equal(numRes.ok, true)
	assert.equal(numRes.ts, 1700000000000)

	const badRes = parseTimeBound('2026-02-31', 'start')
	assert.equal(badRes.ok, false)
	assert.equal(badRes.code, 'invalid_time_bound')

	const badStr = parseTimeBound('not-a-date', 'end')
	assert.equal(badStr.ok, false)
	assert.equal(badStr.code, 'invalid_time_bound')
})

test('mind_memory_search enforces query XOR anchor_raw_id and rejects query-only params in anchor mode', async () => {
	const nowMs = Date.UTC(2026, 11, 22, 12, 0, 0)
	await withTempHarness(nowMs, {}, async ({ searchTool }) => {
		const neither = await searchTool.execute({}, {})
		assert.equal(neither.ok, false)
		assert.equal(neither.code, 'invalid_arguments')
		assert.ok(Array.isArray(neither.examples) && neither.examples.length >= 2)

		const both = await searchTool.execute({ query: 'hello', anchor_raw_id: 'r_123' }, {})
		assert.equal(both.ok, false)
		assert.equal(both.code, 'invalid_arguments')

		for (const badParam of [
			{ mode: 'exact' },
			{ since: '2026-12-01' },
			{ until: '2026-12-10' },
			{ days: 7 },
			{ as_of: '2026-12-10' },
			{ role: 'user' },
			{ include_history: true },
		]) {
			const res = await searchTool.execute({ anchor_raw_id: 'r_123', ...badParam }, {})
			assert.equal(res.ok, false, `anchor mode must reject ${Object.keys(badParam)[0]}`)
			assert.equal(res.code, 'invalid_arguments')
		}

		const badDepth = await searchTool.execute({ anchor_raw_id: 'r_123', context_depth: 9 }, {})
		assert.equal(badDepth.ok, false)
		assert.equal(badDepth.code, 'invalid_arguments')
	})
})

test('resolveRawAnchorContext and anchor mode handle live, deleted, retired, not_found, and out_of_scope statuses', async () => {
	const nowMs = Date.UTC(2026, 11, 22, 12, 0, 0)
	await withTempHarness(nowMs, { projectRoot: '/repo/alpha' }, async ({ store, searchTool, projectScope }) => {
		const ids = []
		for (let seq = 1; seq <= 7; seq += 1) {
			ids.push(
				store.insertRaw({
					scopeKind: projectScope.kind,
					scopeKey: projectScope.key,
					role: seq % 2 === 1 ? 'user' : 'assistant',
					text: `Alpha turn ${seq}`,
					sessionId: 'sess-alpha',
					seq,
					ts: nowMs - (10 - seq) * 1000,
				}),
			)
		}
		const deletedId = store.insertRaw({
			scopeKind: projectScope.kind,
			scopeKey: projectScope.key,
			role: 'user',
			text: 'Deleted anchor row',
			sessionId: 'sess-del',
			seq: 1,
			ts: nowMs - 5000,
		})
		store.softDeleteRaw(deletedId, nowMs)

		const retiredId = store.insertRaw({
			scopeKind: projectScope.kind,
			scopeKey: projectScope.key,
			role: 'user',
			text: 'Retired anchor row',
			sessionId: 'sess-ret',
			seq: 1,
			ts: nowMs - 5000,
		})
		store.retireRaw(retiredId, nowMs)

		const otherScope = scopeForRoot('/repo/beta')
		const otherId = store.insertRaw({
			scopeKind: otherScope.kind,
			scopeKey: otherScope.key,
			role: 'user',
			text: 'Beta workspace anchor row',
			sessionId: 'sess-beta',
			seq: 1,
			ts: nowMs - 5000,
		})

		// Live anchor with default depth = 3 -> seq 4 gets before [1,2,3], after [5,6,7]
		const liveRes = await searchTool.execute({ anchor_raw_id: ids[3] }, {})
		assert.equal(liveRes.ok, true)
		assert.equal(liveRes.anchor.id, ids[3])
		assert.equal(liveRes.before.length, 3)
		assert.equal(liveRes.after.length, 3)

		// Unavailable statuses
		const notFound = await searchTool.execute({ anchor_raw_id: 'r_does_not_exist' }, {})
		assert.equal(notFound.ok, false)
		assert.equal(notFound.code, 'anchor_unavailable')
		assert.equal(notFound.status, 'not_found')

		const delRes = await searchTool.execute({ anchor_raw_id: deletedId }, {})
		assert.equal(delRes.ok, false)
		assert.equal(delRes.code, 'anchor_unavailable')
		assert.equal(delRes.status, 'deleted')

		const retRes = await searchTool.execute({ anchor_raw_id: retiredId }, {})
		assert.equal(retRes.ok, false)
		assert.equal(retRes.code, 'anchor_unavailable')
		assert.equal(retRes.status, 'retired')

		const oosRes = await searchTool.execute({ anchor_raw_id: otherId }, {})
		assert.equal(oosRes.ok, false)
		assert.equal(oosRes.code, 'anchor_unavailable')
		assert.equal(oosRes.status, 'out_of_scope')

		// scope: 'all' allows cross-workspace expansion
		const allRes = await searchTool.execute({ anchor_raw_id: otherId, scope: 'all' }, {})
		assert.equal(allRes.ok, true)
		assert.equal(allRes.anchor.id, otherId)
	})
})

function basisVec(axis, dim = 16) {
	const v = new Float32Array(dim)
	v[axis % dim] = 1.0
	return v
}

test('aux_vec lifecycle retains historical fact vectors across pruneStaleAuxEmbeddings and immediately syncs auxMap on pruneHistoricalFacts', async () => {
	const nowMs = Date.UTC(2026, 11, 22, 12, 0, 0)
	await withTempHarness(nowMs, { projectRoot: '/repo/alpha' }, async ({ store, projectScope }) => {
		const vOld = basisVec(0)
		const vNew = basisVec(1)
		const factA = store.upsertFact({
			scopeKind: projectScope.kind,
			scopeKey: projectScope.key,
			subject: 'Cache',
			predicate: 'backend',
			object: 'memcached',
			summary: 'Cache backend was memcached',
			eventTs: nowMs - 30 * DAY_MS,
			validFrom: nowMs - 30 * DAY_MS,
		})
		store.upsertAuxEmbedding({ refType: 'fact', refId: factA.id, scopeKind: projectScope.kind, scopeKey: projectScope.key, embedding: vOld, ts: nowMs - 30 * DAY_MS })

		const factB = store.upsertFact({
			scopeKind: projectScope.kind,
			scopeKey: projectScope.key,
			subject: 'Cache',
			predicate: 'backend',
			object: 'redis',
			summary: 'Cache backend is redis',
			eventTs: nowMs - 10 * DAY_MS,
			validFrom: nowMs - 10 * DAY_MS,
		})
		store.upsertAuxEmbedding({ refType: 'fact', refId: factB.id, scopeKind: projectScope.kind, scopeKey: projectScope.key, embedding: vNew, ts: nowMs - 10 * DAY_MS })

		const beforePrune = store.searchAuxByVector({ vector: vOld, scope: projectScope, refTypes: ['fact'], includeHistory: true, minScore: 0.5 })
		assert.equal(beforePrune.some((h) => h.refId === factA.id), true)

		store.pruneStaleAuxEmbeddings()
		const afterStale = store.searchAuxByVector({ vector: vOld, scope: projectScope, refTypes: ['fact'], includeHistory: true, minScore: 0.5 })
		assert.equal(afterStale.some((h) => h.refId === factA.id), true)

		const pruned = store.pruneHistoricalFacts({ maxPerKey: 0, maxAgeMs: 0, now: nowMs })
		assert.equal(pruned.removed, 1)
		const afterPhysical = store.searchAuxByVector({ vector: vOld, scope: projectScope, refTypes: ['fact'], includeHistory: true, minScore: 0.5 })
		assert.equal(afterPhysical.some((h) => h.refId === factA.id), false)
	})
})

test('vector lifecycle runOnce rebuilds both active and historical fact aux_vec rows after wipe', async () => {
	const nowMs = Date.UTC(2026, 11, 22, 12, 0, 0)
	const dir = mkdtempSync(join(tmpdir(), 'dsh-memora-fact-aux-'))
	const home = join(dir, 'home')
	const store = openStore(join(dir, 'test.sqlite'), { now: () => nowMs })
	try {
		const projectScope = scopeForRoot('/repo/alpha')
		const factA = store.upsertFact({
			scopeKind: projectScope.kind,
			scopeKey: projectScope.key,
			subject: 'DB',
			predicate: 'engine',
			object: 'mysql',
			summary: 'DB engine was mysql',
			eventTs: nowMs - 20 * DAY_MS,
			validFrom: nowMs - 20 * DAY_MS,
		})
		const factB = store.upsertFact({
			scopeKind: projectScope.kind,
			scopeKey: projectScope.key,
			subject: 'DB',
			predicate: 'engine',
			object: 'sqlite',
			summary: 'DB engine is sqlite',
			eventTs: nowMs - 5 * DAY_MS,
			validFrom: nowMs - 5 * DAY_MS,
		})
		store.upsertAuxEmbedding({ refType: 'fact', refId: factA.id, scopeKind: projectScope.kind, scopeKey: projectScope.key, embedding: basisVec(1), ts: nowMs })
		store.upsertAuxEmbedding({ refType: 'fact', refId: factB.id, scopeKind: projectScope.kind, scopeKey: projectScope.key, embedding: basisVec(2), ts: nowMs })
		store.deleteAuxEmbedding('fact', factA.id)
		store.deleteAuxEmbedding('fact', factB.id)
		assert.equal(store.getAuxEmbeddingMeta('fact', factA.id), null)
		assert.equal(store.getAuxEmbeddingMeta('fact', factB.id), null)

		const lifecycle = createVectorLifecycle({
			getStore: () => store,
			embedder: {
				embed: async (texts) => texts.map((_, idx) => basisVec(idx)),
				status: () => ({ state: 'ready' }),
				profile: () => ({ modelId: 'fake-fact-aux', key: 'test' }),
			},
			resolveHome: () => home,
		})
		await lifecycle.runOnce()

		const metaA = store.getAuxEmbeddingMeta('fact', factA.id)
		const metaB = store.getAuxEmbeddingMeta('fact', factB.id)
		assert.ok(metaA !== null && typeof metaA.textHash === 'string' && metaA.textHash.length > 0)
		assert.ok(metaB !== null && typeof metaB.textHash === 'string' && metaB.textHash.length > 0)
	} finally {
		store.close()
		rmSync(dir, { recursive: true, force: true })
	}
})

test('as_of and include_history support pure-semantic recall, scope-qualified history chains, maxTs context fence, and time-range validation', async () => {
	const nowMs = Date.UTC(2026, 11, 22, 12, 0, 0)
	const vOld = basisVec(3)
	await withTempHarness(nowMs, { projectRoot: '/repo/alpha', embedQuery: async () => vOld }, async ({ store, searchTool, projectScope }) => {
		const tDec05 = new Date(2026, 11, 5, 10, 0, 0).getTime()
		const tDec15 = new Date(2026, 11, 15, 10, 0, 0).getTime()
		const factA = store.upsertFact({
			scopeKind: projectScope.kind,
			scopeKey: projectScope.key,
			subject: 'Queue',
			predicate: 'broker',
			object: 'rabbitmq',
			summary: 'Queue broker was rabbitmq',
			eventTs: tDec05,
			validFrom: tDec05,
		})
		store.upsertAuxEmbedding({ refType: 'fact', refId: factA.id, scopeKind: projectScope.kind, scopeKey: projectScope.key, embedding: vOld, ts: tDec05 })

		const factB = store.upsertFact({
			scopeKind: projectScope.kind,
			scopeKey: projectScope.key,
			subject: 'Queue',
			predicate: 'broker',
			object: 'kafka',
			summary: 'Queue broker is kafka',
			eventTs: tDec15,
			validFrom: tDec15,
		})
		store.upsertAuxEmbedding({ refType: 'fact', refId: factB.id, scopeKind: projectScope.kind, scopeKey: projectScope.key, embedding: basisVec(4), ts: tDec15 })

		const personFact1 = store.upsertFact({
			scopeKind: SCOPE_PERSON,
			scopeKey: PERSON_SCOPE_KEY,
			subject: 'Queue',
			predicate: 'broker',
			object: 'nats',
			summary: 'Personal Queue broker was nats',
			eventTs: tDec05,
			validFrom: tDec05,
		})
		store.upsertAuxEmbedding({ refType: 'fact', refId: personFact1.id, scopeKind: SCOPE_PERSON, scopeKey: PERSON_SCOPE_KEY, embedding: vOld, ts: tDec05 })
		store.upsertAuxEmbedding({ refType: 'topic', refId: 'global:undated-topic', scopeKind: SCOPE_PERSON, scopeKey: PERSON_SCOPE_KEY, embedding: vOld, ts: tDec15 })

		const asOfRes = await searchTool.execute({ query: 'unrelated semantic probe', as_of: '2026-12-10' }, {})
		assert.equal(asOfRes.ok, true)
		assert.equal(asOfRes.notesSkippedReason, 'as_of_active')
		assert.equal(asOfRes.facts.some((f) => f.id === factA.id), true)
		assert.equal(asOfRes.facts.some((f) => f.id === factB.id), false)

		const untilOnlyRes = await searchTool.execute({ query: 'unrelated semantic probe', until: '2026-12-10' }, {})
		assert.equal(untilOnlyRes.ok, true)
		assert.equal(untilOnlyRes.notesSkippedReason, 'time_range_active')
		assert.equal(untilOnlyRes.notes?.length ?? 0, 0, 'until-only search must skip undated topic notes')

		const defaultRes = await searchTool.execute({ query: 'unrelated semantic probe' }, {})
		assert.equal(defaultRes.facts?.some((f) => f.id === factA.id) ?? false, false)

		const histRes = await searchTool.execute({ query: 'unrelated semantic probe', include_history: true }, {})
		assert.equal(histRes.ok, true)
		const projHit = histRes.facts.find((f) => f.id === factA.id)
		const personHit = histRes.facts.find((f) => f.id === personFact1.id)
		assert.ok(projHit, 'include_history must recall superseded project factA semantically')
		assert.ok(Array.isArray(projHit.history) && projHit.history.length === 2)
		assert.ok(personHit, 'include_history must recall person fact1')
		assert.ok(Array.isArray(personHit.history) && personHit.history.length === 1)

		const tDec09 = new Date(2026, 11, 9, 23, 0, 0).getTime()
		const tDec10 = new Date(2026, 11, 10, 10, 0, 0).getTime()
		const tDec11 = new Date(2026, 11, 11, 9, 0, 0).getTime()
		store.insertRaw({ scopeKind: projectScope.kind, scopeKey: projectScope.key, role: 'user', text: 'Seq 1 prior evening context', sessionId: 'sess-fence', seq: 1, ts: tDec09 })
		const hitId = store.insertRaw({ scopeKind: projectScope.kind, scopeKey: projectScope.key, role: 'user', text: 'Seq 2 FENCE_MARKER_TOKEN target', sessionId: 'sess-fence', seq: 2, ts: tDec10 })
		store.insertRaw({ scopeKind: projectScope.kind, scopeKey: projectScope.key, role: 'assistant', text: 'Seq 3 FUTURE_LEAK_AFTER_AS_OF', sessionId: 'sess-fence', seq: 3, ts: tDec11 })

		const fenceD1 = await searchTool.execute({ query: 'FENCE_MARKER_TOKEN', since: '2026-12-10', as_of: '2026-12-10', context_depth: 1 }, {})
		assert.equal(fenceD1.ok, true)
		assert.equal(fenceD1.rows[0].id, hitId)
		assert.ok(fenceD1.rows[0].context?.prev?.text.includes('Seq 1'))
		assert.equal(fenceD1.rows[0].context?.next, undefined)
		assert.equal(fenceD1.filters.contextBounds.minTs, null)
		assert.equal(fenceD1.filters.contextBounds.maxTs, new Date(2026, 11, 10, 23, 59, 59, 999).getTime())

		const fenceD3 = await searchTool.execute({ query: 'FENCE_MARKER_TOKEN', since: '2026-12-10', as_of: '2026-12-10', context_depth: 3 }, {})
		assert.equal(fenceD3.ok, true)
		assert.equal(JSON.stringify(fenceD3).includes('FUTURE_LEAK_AFTER_AS_OF'), false)

		const badRange1 = await searchTool.execute({ query: 'FENCE_MARKER_TOKEN', since: '2026-12-12', until: '2026-12-10' }, {})
		assert.equal(badRange1.ok, false)
		assert.equal(badRange1.code, 'invalid_time_range')

		const badRange2 = await searchTool.execute({ query: 'FENCE_MARKER_TOKEN', until: '2026-12-12', as_of: '2026-12-10' }, {})
		assert.equal(badRange2.ok, false)
		assert.equal(badRange2.code, 'invalid_time_range')

		const badRange3 = await searchTool.execute({ query: 'FENCE_MARKER_TOKEN', days: 7, since: '2026-12-01' }, {})
		assert.equal(badRange3.ok, false)
		assert.equal(badRange3.code, 'invalid_time_range')
	})
})

test('split provenance protection: superseded facts protect raw text but allow cold vector unload, pinned historical facts stay protected', async () => {
	const nowMs = Date.UTC(2026, 11, 22, 12, 0, 0)
	await withTempHarness(nowMs, {}, async ({ store, projectScope }) => {
		const oldTs = nowMs - 40 * DAY_MS
		const longAiText = 'A'.repeat(480) + ' superseded provenance text'
		const rawSuperseded = store.insertRaw({
			scopeKind: projectScope.kind,
			scopeKey: projectScope.key,
			role: 'assistant',
			text: longAiText,
			sessionId: 'sess-prov',
			seq: 1,
			ts: oldTs,
		})
		const rawPinnedSuperseded = store.insertRaw({
			scopeKind: projectScope.kind,
			scopeKey: projectScope.key,
			role: 'assistant',
			text: 'B'.repeat(480) + ' pinned historical provenance',
			sessionId: 'sess-prov',
			seq: 2,
			ts: oldTs,
		})
		const rawActive = store.insertRaw({
			scopeKind: projectScope.kind,
			scopeKey: projectScope.key,
			role: 'user',
			text: 'Active fact provenance text',
			sessionId: 'sess-prov',
			seq: 3,
			ts: oldTs,
		})
		store.setRawEmbedding(rawSuperseded, basisVec(0))
		store.setRawEmbedding(rawPinnedSuperseded, basisVec(1))
		store.setRawEmbedding(rawActive, basisVec(2))

		const factOld = store.upsertFact({
			scopeKind: projectScope.kind,
			scopeKey: projectScope.key,
			subject: 'DB',
			predicate: 'engine',
			object: 'mysql',
			summary: 'DB engine was mysql',
			sourceRawIds: [rawSuperseded],
			validFrom: oldTs,
		})
		store.upsertFact({
			scopeKind: projectScope.kind,
			scopeKey: projectScope.key,
			subject: 'DB',
			predicate: 'engine',
			object: 'postgres',
			summary: 'DB engine is postgres',
			sourceRawIds: [rawActive],
			validFrom: nowMs - 20 * DAY_MS,
		})

		const factPinnedOld = store.upsertFact({
			scopeKind: projectScope.kind,
			scopeKey: projectScope.key,
			subject: 'Cache',
			predicate: 'engine',
			object: 'memcached',
			summary: 'Cache engine was memcached',
			sourceRawIds: [rawPinnedSuperseded],
			validFrom: oldTs,
		})
		store.db.prepare('UPDATE mem_fact SET pinned = 1 WHERE id = ?').run(factPinnedOld.id)
		store.upsertFact({
			scopeKind: projectScope.kind,
			scopeKey: projectScope.key,
			subject: 'Cache',
			predicate: 'engine',
			object: 'redis',
			summary: 'Cache engine is redis',
			validFrom: nowMs - 20 * DAY_MS,
		})

		const unloaded = store.unloadColdRawVectors({ now: nowMs, coldDays: 14 })
		assert.equal(unloaded.ids.includes(rawSuperseded), true, 'superseded-fact raw must unload cold vector')
		assert.equal(unloaded.ids.includes(rawPinnedSuperseded), true, 'pinned superseded-fact raw must unload cold vector')
		assert.equal(unloaded.ids.includes(rawActive), false, 'active-fact raw must keep cold vector')

		const slimmed = slimExpiredAiRaws(store, { now: nowMs, days: 30 })
		assert.equal(slimmed.unloadedIds.length, 0, 'skeleton slim must protect raws cited by historical facts')

		const softDel1 = store.softDeleteExpiredRaws({ now: nowMs, cutoff: nowMs - 30 * DAY_MS })
		assert.equal(softDel1.includes(rawSuperseded), false, 'softDelete must protect raws cited by historical facts')
		assert.equal(softDel1.includes(rawPinnedSuperseded), false)
		assert.equal(softDel1.includes(rawActive), false)

		const pruned = store.pruneHistoricalFacts({ now: nowMs + 15 * DAY_MS, maxAgeMs: 10 * DAY_MS, maxPerKey: 1 })
		assert.equal(pruned.removed, 1, 'only unpinned superseded fact should be pruned')
		assert.equal(store.db.prepare('SELECT id FROM mem_fact WHERE id = ?').get(factOld.id), undefined)
		assert.ok(store.db.prepare('SELECT id FROM mem_fact WHERE id = ?').get(factPinnedOld.id), 'pinned historical fact remains')

		const softDel2 = store.softDeleteExpiredRaws({ now: nowMs, cutoff: nowMs - 30 * DAY_MS })
		assert.equal(softDel2.includes(rawSuperseded), true, 'after historical fact is physically pruned, its raw can expire')
		assert.equal(softDel2.includes(rawPinnedSuperseded), false, 'pinned historical fact continues protecting its raw')
	})
})

test('timeline factDetailOf returns explicit tombstones for deleted, retired, and missing source raws', async () => {
	const nowMs = Date.UTC(2026, 11, 22, 12, 0, 0)
	const dir = mkdtempSync(join(tmpdir(), 'dsh-memora-p1-tombstone-'))
	const store = openStore(join(dir, 'test.sqlite'), { now: () => nowMs })
	try {
		const liveId = store.insertRaw({ scopeKind: SCOPE_PERSON, scopeKey: PERSON_SCOPE_KEY, role: 'user', text: 'Live provenance quote', sessionId: 's-t', seq: 1, ts: nowMs - 3000 })
		const deletedId = store.insertRaw({ scopeKind: SCOPE_PERSON, scopeKey: PERSON_SCOPE_KEY, role: 'user', text: 'Deleted provenance quote', sessionId: 's-t', seq: 2, ts: nowMs - 2000 })
		const retiredId = store.insertRaw({ scopeKind: SCOPE_PERSON, scopeKey: PERSON_SCOPE_KEY, role: 'assistant', text: 'Retired provenance quote', sessionId: 's-t', seq: 3, ts: nowMs - 1000 })
		store.softDeleteRaw(deletedId, nowMs)
		store.retireRaw(retiredId, nowMs)

		store.upsertFact({
			scopeKind: SCOPE_PERSON,
			scopeKey: PERSON_SCOPE_KEY,
			subject: 'Editor',
			predicate: 'theme',
			object: 'dark',
			summary: 'Editor theme is dark',
			sourceRawIds: [liveId, deletedId, retiredId, 'raw_missing_id'],
			validFrom: nowMs - 1000,
		})

		const handler = createPanelHandler({
			getStore: () => store,
			home: dir,
			resolveSessionCwd: () => dir,
		})
		const res = await handler(new Request('http://host' + PANEL_ROUTE + '?view=timeline&scope=person&includeDetail=1'))
		assert.equal(res.status, 200)
		const body = await res.json()
		const sources = body.detail.sourceRaws
		assert.equal(sources.length, 4)
		assert.equal(sources[0].id, liveId)
		assert.equal(sources[0].tombstone, undefined)
		assert.equal(sources[0].text, 'Live provenance quote')
		assert.deepEqual({ id: sources[1].id, tombstone: sources[1].tombstone, status: sources[1].status }, { id: deletedId, tombstone: true, status: 'deleted' })
		assert.deepEqual({ id: sources[2].id, tombstone: sources[2].tombstone, status: sources[2].status }, { id: retiredId, tombstone: true, status: 'retired' })
		assert.deepEqual({ id: sources[3].id, tombstone: sources[3].tombstone, status: sources[3].status }, { id: 'raw_missing_id', tombstone: true, status: 'missing' })
	} finally {
		store.close()
		rmSync(dir, { recursive: true, force: true })
	}
})

test('panel raw search supports SQL-exact default, explicit mode=hybrid with offset paging, since/until validation, and view=raw-context', async () => {
	const nowMs = Date.UTC(2026, 11, 22, 12, 0, 0)
	const dir = mkdtempSync(join(tmpdir(), 'dsh-memora-p1-panel-'))
	const store = openStore(join(dir, 'test.sqlite'), { now: () => nowMs })
	try {
		const tDec05 = new Date(2026, 11, 5, 10, 0, 0).getTime()
		const tDec08 = new Date(2026, 11, 8, 10, 0, 0).getTime()
		const tDec15 = new Date(2026, 11, 15, 10, 0, 0).getTime()

		const rBefore = store.insertRaw({ scopeKind: SCOPE_PERSON, scopeKey: PERSON_SCOPE_KEY, role: 'user', text: 'Before turn context', sessionId: 'sess-ui', seq: 1, ts: tDec05 - 1000 })
		const rExact = store.insertRaw({ scopeKind: SCOPE_PERSON, scopeKey: PERSON_SCOPE_KEY, role: 'user', text: 'Hit ECONNRESET_TIMEOUT inside gateway', sessionId: 'sess-ui', seq: 2, ts: tDec05 })
		const rAfter = store.insertRaw({ scopeKind: SCOPE_PERSON, scopeKey: PERSON_SCOPE_KEY, role: 'assistant', text: 'After turn context', sessionId: 'sess-ui', seq: 3, ts: tDec05 + 1000 })
		const rSem = store.insertRaw({ scopeKind: SCOPE_PERSON, scopeKey: PERSON_SCOPE_KEY, role: 'user', text: 'Upstream socket dropped unexpectedly', sessionId: 'sess-ui', seq: 4, ts: tDec08 })
		const rOutOfRange = store.insertRaw({ scopeKind: SCOPE_PERSON, scopeKey: PERSON_SCOPE_KEY, role: 'user', text: 'Late ECONNRESET_TIMEOUT after until', sessionId: 'sess-ui', seq: 5, ts: tDec15 })
		const rDeleted = store.insertRaw({ scopeKind: SCOPE_PERSON, scopeKey: PERSON_SCOPE_KEY, role: 'user', text: 'Deleted anchor', sessionId: 'sess-ui', seq: 6, ts: tDec08 })
		const rRetired = store.insertRaw({ scopeKind: SCOPE_PERSON, scopeKey: PERSON_SCOPE_KEY, role: 'user', text: 'Retired anchor', sessionId: 'sess-ui', seq: 7, ts: tDec08 })
		store.softDeleteRaw(rDeleted, nowMs)
		store.retireRaw(rRetired, nowMs)

		const vProbe = basisVec(6)
		store.setRawEmbedding(rSem, vProbe)
		store.setRawEmbedding(rExact, basisVec(6))
		store.setRawEmbedding(rOutOfRange, vProbe)

		const handler = createPanelHandler({
			getStore: () => store,
			home: dir,
			resolveSessionCwd: () => dir,
			embedQuery: async () => vProbe,
		})
		const get = async (qs) => {
			const res = await handler(new Request('http://host' + PANEL_ROUTE + '?' + qs))
			return { status: res.status, body: await res.json() }
		}

		// 1. Default paged exact mode within [since, until]
		const exactRes = await get('raws=1&paged=1&q=ECONNRESET_TIMEOUT&since=2026-12-01&until=2026-12-10')
		assert.equal(exactRes.status, 200)
		assert.equal(exactRes.body.paginationMode, 'cursor')
		assert.equal(exactRes.body.approximateTotal, false)
		assert.deepEqual(exactRes.body.rows.map((r) => r.id), [rExact])

		// 2. Explicit mode=hybrid keeps semantic hits even for code symbols, enforces [since, until], and paginates by offset
		const hybPage1 = await get('raws=1&paged=1&mode=hybrid&q=ECONNRESET_TIMEOUT&since=2026-12-01&until=2026-12-10&limit=1&offset=0')
		assert.equal(hybPage1.status, 200)
		assert.equal(hybPage1.body.paginationMode, 'pool')
		assert.equal(hybPage1.body.approximateTotal, true)
		assert.equal(hybPage1.body.rows.length, 1)
		assert.equal(hybPage1.body.hasMore, true)
		assert.equal(hybPage1.body.nextOffset, 1)

		const hybPage2 = await get('raws=1&paged=1&mode=hybrid&q=ECONNRESET_TIMEOUT&since=2026-12-01&until=2026-12-10&limit=1&offset=1')
		assert.equal(hybPage2.status, 200)
		assert.equal(hybPage2.body.rows.length, 1)
		assert.notEqual(hybPage2.body.rows[0].id, hybPage1.body.rows[0].id)
		const combinedIds = [hybPage1.body.rows[0].id, hybPage2.body.rows[0].id]
		assert.equal(combinedIds.includes(rExact), true)
		assert.equal(combinedIds.includes(rSem), true)
		assert.equal(combinedIds.includes(rOutOfRange), false)

		// 2b. Scope filtering on raw browse and search isolates project vs global
		const rProj = store.insertRaw({ scopeKind: SCOPE_PROJECT, scopeKey: 'proj-alpha-1234', role: 'user', text: 'Project alpha ECONNRESET_TIMEOUT note', sessionId: 'sess-proj', seq: 1, ts: tDec08 })
		const browseProj = await get('raws=1&paged=1&scope=workspace&scopeKey=proj-alpha-1234')
		assert.equal(browseProj.status, 200)
		assert.deepEqual(browseProj.body.rows.map((r) => r.id), [rProj])
		const searchProj = await get('raws=1&paged=1&q=ECONNRESET_TIMEOUT&scope=workspace&scopeKey=proj-alpha-1234')
		assert.equal(searchProj.status, 200)
		assert.deepEqual(searchProj.body.rows.map((r) => r.id), [rProj])
		const searchGlobal = await get('raws=1&paged=1&q=ECONNRESET_TIMEOUT&scope=global&since=2026-12-01&until=2026-12-10')
		assert.equal(searchGlobal.status, 200)
		assert.deepEqual(searchGlobal.body.rows.map((r) => r.id), [rExact])

		// 3. Invalid time ranges return HTTP 400 invalid_time_range
		const badDaysSince = await get('raws=1&paged=1&days=7&since=2026-12-01')
		assert.equal(badDaysSince.status, 400)
		assert.equal(badDaysSince.body.code, 'invalid_time_range')

		const badOrder = await get('raws=1&paged=1&since=2026-12-12&until=2026-12-10')
		assert.equal(badOrder.status, 400)
		assert.equal(badOrder.body.code, 'invalid_time_range')

		const badFullState = await get('since=2026-12-12&until=2026-12-10')
		assert.equal(badFullState.status, 400)
		assert.equal(badFullState.body.code, 'invalid_time_range')

		// 4. Shared view=raw-context route
		const ctxLive = await get('view=raw-context&id=' + encodeURIComponent(rExact) + '&depth=2')
		assert.equal(ctxLive.status, 200)
		assert.equal(ctxLive.body.anchor.id, rExact)
		assert.deepEqual(ctxLive.body.before.map((r) => r.id), [rBefore])
		assert.equal(ctxLive.body.after[0].id, rAfter)

		const ctxDel = await get('view=raw-context&id=' + encodeURIComponent(rDeleted))
		assert.equal(ctxDel.body.ok, false)
		assert.equal(ctxDel.body.code, 'anchor_unavailable')
		assert.equal(ctxDel.body.status, 'deleted')

		const ctxRet = await get('view=raw-context&id=' + encodeURIComponent(rRetired))
		assert.equal(ctxRet.body.ok, false)
		assert.equal(ctxRet.body.code, 'anchor_unavailable')
		assert.equal(ctxRet.body.status, 'retired')

		const ctxMissing = await get('view=raw-context&id=raw_does_not_exist')
		assert.equal(ctxMissing.status, 404)
		assert.equal(ctxMissing.body.code, 'anchor_unavailable')
		assert.equal(ctxMissing.body.status, 'not_found')
	} finally {
		store.close()
		rmSync(dir, { recursive: true, force: true })
	}
})

test('client.js uses unified exact|hybrid mode, offset pagination for hybrid Load More, mutually exclusive date controls, and tombstones', () => {
	const src = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
	assert.equal(src.includes('semanticOnly=1'), false, 'UI must not issue secondary semanticOnly=1 requests')
	assert.equal(src.includes('loadSemanticRaws'), false, 'legacy loadSemanticRaws must be removed')
	assert.equal(src.includes('rawMatchScope'), false, 'legacy rawMatchScope must be replaced by rawSearchMode')
	assert.equal(src.includes('rawExactRows'), false, 'legacy client-side rawExactRows regrouping must be removed')
	assert.equal(src.includes('rawSemanticRows'), false, 'legacy client-side rawSemanticRows regrouping must be removed')
	assert.ok(src.includes("params.push('mode=' + encodeURIComponent(rawSearchMode))"), 'UI must send mode=rawSearchMode')
	assert.ok(src.includes("params.push('offset=' + opts.offset)"), 'hybrid Load More must send offset')
	const depsArrays = src.match(/\}, \[active, rawRole,[^\]]*\]/g) || []
	assert.ok(depsArrays.length > 0, 'the quotes loader declares its filter dependencies in one array')
	const quotesDeps = depsArrays.find((d) => d.includes('rawSearchMode')) || ''
	for (const dep of ['rawStatus', 'rawDays', 'digestScope', 'rawSince', 'rawUntil', 'rawsEpoch', 'rawFocusId']) {
		assert.ok(quotesDeps.includes(dep), 'useEffect deps must include ' + dep)
	}
	assert.ok(src.includes('view=raw-context&id='), 'UI must call shared view=raw-context route')
	assert.ok(src.includes('soul-tl-src-tombstone'), 'timeline provenance must render tombstones')
})
