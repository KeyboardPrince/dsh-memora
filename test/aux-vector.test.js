import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openStore } from '../src/store.js'
import { SCOPE_PERSON } from '../src/scope.js'

function makeStore() {
	const dir = mkdtempSync(join(tmpdir(), 'dsh-mind-aux-'))
	const store = openStore(join(dir, 'mind.db'))
	return {
		store,
		cleanup: () => {
			store.close()
			rmSync(dir, { recursive: true, force: true })
		},
	}
}

function putFactVector(store, id, vector) {
	store.upsertAuxEmbedding({
		refType: 'fact',
		refId: id,
		scopeKind: SCOPE_PERSON,
		scopeKey: '',
		textHash: 'hash-' + id,
		embedding: vector,
		ts: 1000,
	})
}

test('aux vector search filters superseded facts before taking top-K and prunes stale rows', () => {
	const { store, cleanup } = makeStore()
	try {
		const oldIds = []
		for (let i = 0; i < 12; i += 1) {
			const row = store.upsertFact({
				scopeKind: SCOPE_PERSON,
				scopeKey: '',
				subject: '主题' + i,
				predicate: '结论',
				object: '旧结论' + i,
				eventTs: 1000 + i,
			})
			oldIds.push(row.id)
			putFactVector(store, row.id, [1, 0, 0, 0])
			store.retractFact(row.id, 1500 + i)
		}
		const active = store.upsertFact({
			scopeKind: SCOPE_PERSON,
			scopeKey: '',
			subject: '现行主题',
			predicate: '结论',
			object: '现行结论',
			eventTs: 2000,
		})
		putFactVector(store, active.id, [0.8, 0.6, 0, 0])

		const hits = store.searchAuxByVector({
			vector: [1, 0, 0, 0],
			refTypes: ['fact'],
			limit: 3,
			minScore: 0.5,
		})
		assert.ok(hits.some((hit) => hit.refId === active.id), 'active fact must survive top-K selection')
		assert.equal(hits.some((hit) => oldIds.includes(hit.refId)), false, 'superseded facts must not occupy candidates')

		// Historical fact vectors are retained for as_of/include_history while their mem_fact rows exist.
		assert.equal(store.pruneStaleAuxEmbeddings(), 0)
		// Physical deletion via pruneHistoricalFacts immediately removes historical fact aux_vec rows.
		store.pruneHistoricalFacts({ maxPerKey: 0, maxAgeMs: 0 })
		const remaining = store.db
			.prepare("SELECT ref_id AS refId FROM aux_vec WHERE ref_type = 'fact'")
			.all()
			.map((row) => row.refId)
		assert.deepEqual(remaining, [active.id])
		// Orphan aux_vec rows whose source mem_fact no longer exists are cleaned by pruneStaleAuxEmbeddings.
		putFactVector(store, 'fact_orphan_missing', [0, 1, 0, 0])
		assert.equal(store.pruneStaleAuxEmbeddings(), 1)
	} finally {
		cleanup()
	}
})

test('aux vector search excludes retired digests and restores visible facts after re-embedding', () => {
	const { store, cleanup } = makeStore()
	try {
		const fact = store.upsertFact({
			scopeKind: SCOPE_PERSON,
			scopeKey: '',
			subject: '恢复主题',
			predicate: '结论',
			object: '可恢复结论',
			eventTs: 1000,
		})
		putFactVector(store, fact.id, [1, 0, 0, 0])
		store.retractFact(fact.id, 2000)
		assert.equal(
			store.searchAuxByVector({ vector: [1, 0, 0, 0], refTypes: ['fact'], limit: 3, minScore: 0.5 }).length,
			0,
			'retracted fact must not be returned',
		)
		store.restoreFact(fact.id)
		assert.ok(
			store.searchAuxByVector({ vector: [1, 0, 0, 0], refTypes: ['fact'], limit: 3, minScore: 0.5 }).some((hit) => hit.refId === fact.id),
			'restored fact must be searchable again',
		)

		const raw = store.insertRaw({ text: '摘要来源', role: 'user', ts: 1000 })
		const digestId = store.insertToolDigest({
			summary: '修复了问题',
			sourceRawIds: [raw],
			scopeKind: SCOPE_PERSON,
			scopeKey: '',
			ts: 1000,
		})
		store.upsertAuxEmbedding({
			refType: 'digest',
			refId: digestId,
			scopeKind: SCOPE_PERSON,
			scopeKey: '',
			textHash: 'digest-hash',
			embedding: [1, 0, 0, 0],
			ts: 1000,
		})
		store.retireToolDigest(digestId, 2000)
		assert.equal(
			store.searchAuxByVector({ vector: [1, 0, 0, 0], refTypes: ['digest'], limit: 3, minScore: 0.5 }).length,
			0,
			'retired digest must not be returned',
		)
	} finally {
		cleanup()
	}
})

test('valid engineering digest citations protect source raws from expiry and hard deletion', () => {
	const { store, cleanup } = makeStore()
	try {
		const raw = store.insertRaw({ text: '只被工程摘要引用的原话', role: 'user', ts: 1000 })
		const digest = store.insertToolDigest({
			summary: '工程摘要引用来源',
			sourceRawIds: [raw],
			scopeKind: 'person',
			scopeKey: '',
			ts: 1000,
		})
		const removed = store.softDeleteExpiredRaws({ cutoff: 2000, now: 3000 })
		assert.equal(removed.includes(raw), false, 'digest-cited raw must survive expiry cleanup')
		assert.equal(store.getRaw(raw)?.id, raw)
		assert.equal(store.countRawCitations(raw), 1, 'citation count includes valid digests')

		store.retireToolDigest(digest, 3000)
		const removedAfterRetire = store.softDeleteExpiredRaws({ cutoff: 2000, now: 4000 })
		assert.equal(removedAfterRetire.includes(raw), true, 'retired digest no longer protects the raw')
	} finally {
		cleanup()
	}
})

test('unchanged document fact sync does not rewrite rows or advance the fact revision', () => {
	const { store, cleanup } = makeStore()
	try {
		const fact = store.upsertFact({
			scopeKind: 'person',
			scopeKey: '',
			subject: '同步主题',
			predicate: '结论',
			object: '不变内容',
			eventTs: 1000,
		})
		const before = store.getFactRevision()
		const result = store.upsertFact({
			scopeKind: 'person',
			scopeKey: '',
			subject: '同步主题',
			predicate: '结论',
			object: '不变内容',
			eventTs: 2000,
		})
		assert.equal(result.unchanged, true)
		assert.equal(store.getFactRevision(), before)
		const row = store.db.prepare('SELECT event_ts AS eventTs, valid_from AS validFrom FROM mem_fact WHERE id = ?').get(fact.id)
		assert.equal(row.eventTs, 1000, 'sync time must not overwrite the fact event time')
		assert.equal(row.validFrom, 1000)
	} finally {
		cleanup()
	}
})
