import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createTempMindEnv } from './helpers.js'
import { openStore } from '../src/store.js'

describe('Task 1: calibrated retrieval signals and idByKey', () => {
	it('searchFacts exposes non-negative bm25Score from FTS5', () => {
		const env = createTempMindEnv('dsh-prec-t1-')
		const store = env.trackHandle(openStore(env.dbPath))
		try {
			store.upsertFact({
				scopeKind: 'project',
				scopeKey: 'proj_a',
				subject: 'SQLite WAL',
				predicate: 'lock_mitigation',
				object: 'busy_timeout 5000ms',
				summary: 'SQLite WAL 锁库缓解: 设置 busy_timeout 5000ms',
			})
			const hits = store.searchFacts({
				query: 'SQLite WAL 锁库',
				scope: { kind: 'project', key: 'proj_a' },
				limit: 5,
			})
			assert.equal(hits.length, 1)
			assert.equal(typeof hits[0].bm25Score, 'number')
			assert.ok(hits[0].bm25Score >= 0)
		} finally {
			env.cleanup()
		}
	})

	it('syncDocumentFacts returns idByKey mapping normalized subject+predicate to active fact IDs', () => {
		const env = createTempMindEnv('dsh-prec-t1c-')
		const store = env.trackHandle(openStore(env.dbPath))
		try {
			const res = store.syncDocumentFacts({
				scopeKind: 'project',
				scopeKey: 'proj_a',
				facts: [
					{ subject: 'TopicA', predicate: 'k1', object: 'v1' },
					{ subject: 'TopicB', predicate: 'k2', object: 'v2' },
				],
			})
			assert.equal(typeof res.idByKey['topica\0k1'], 'string')
			assert.equal(typeof res.idByKey['topicb\0k2'], 'string')
			assert.notEqual(res.idByKey['topica\0k1'], res.idByKey['topicb\0k2'])
		} finally {
			env.cleanup()
		}
	})

	it('searchAuxByVector computes query-level zScore and background stats in one pass', () => {
		const env = createTempMindEnv('dsh-prec-t1b-')
		const store = env.trackHandle(openStore(env.dbPath))
		try {
			for (let i = 0; i < 14; i += 1) {
				store.upsertAuxEmbedding({
					refType: 'fact',
					refId: 'f_bg_' + i,
					scopeKind: 'project',
					scopeKey: 'proj_a',
					embedding: new Float32Array([0.98, 0.1 + (i % 3) * 0.01, 0, 0]),
					textHash: 'h_' + i,
				})
			}
			store.upsertAuxEmbedding({
				refType: 'fact',
				refId: 'f_target',
				scopeKind: 'project',
				scopeKey: 'proj_a',
				embedding: new Float32Array([0.1, 0.99, 0, 0]),
				textHash: 'h_target',
			})
			const hits = store.searchAuxByVector({
				vector: new Float32Array([0.1, 0.99, 0, 0]),
				scope: { kind: 'project', key: 'proj_a' },
				refTypes: ['fact'],
				limit: 5,
				minScore: 0.1,
			})
			assert.equal(hits[0].refId, 'f_target')
			assert.equal(hits[0].corpusSize, 15)
			assert.ok(hits[0].zScore >= 2.5, `expected spike zScore >= 2.5, got ${hits[0].zScore}`)
			assert.ok(hits[0].bgMean < 0.35)
		} finally {
			env.cleanup()
		}
	})
})
