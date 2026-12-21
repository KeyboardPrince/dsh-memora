import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createTempMindEnv } from './helpers.js'
import { openStore } from '../src/store.js'
import {
	clipOneLine,
	focusExcerptOneLine,
	shouldProactiveRecall,
} from '../src/proactive.js'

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

describe('Task 2: code-stripped gating and solvable excerpt clipping', () => {
	it('shouldProactiveRecall strips code blocks before gating and rejects generic low-density prompts', () => {
		assert.equal(shouldProactiveRecall('审查一下V2版本'), false)
		assert.equal(shouldProactiveRecall('帮我改一下这个文件'), false)
		assert.equal(shouldProactiveRecall('为什么这个测试失败'), false)
		assert.equal(shouldProactiveRecall('看一下\n```js\nconst history = loadHistory()\n```'), false)
		assert.equal(shouldProactiveRecall('上次那个锁库问题怎么修的'), true)
		assert.equal(shouldProactiveRecall('检查 src/proactive.js 的阈值'), true)
		assert.equal(shouldProactiveRecall('SQLITE_BUSY 锁库怎么排查'), true)
	})

	it('focusExcerptOneLine preserves long matched identifier without splitting ASCII tokens', () => {
		const text = '合并 SQL 的 WHERE id = ? 建议补上 deleted_at_timestamp_ms IS NULL AND retired_at_timestamp_ms IS NULL'
		const out = focusExcerptOneLine(text, ['retired_at_timestamp_ms'], 48)
		assert.ok(Array.from(out).length <= 48, `length ${Array.from(out).length} > 48: ${out}`)
		assert.ok(out.includes('retired_at_timestamp_ms'), `missing full ident in: ${out}`)
		const body = out.replace(/^…/, '').replace(/…$/, '')
		if (out.startsWith('…')) {
			const rawIdx = text.indexOf(body)
			if (rawIdx > 0) {
				assert.ok(!/[A-Za-z0-9_./:-]/.test(text[rawIdx - 1]) || !/[A-Za-z0-9_./:-]/.test(body[0]), `split start: ${out}`)
			}
		}
		if (out.endsWith('…')) {
			const rawIdx = text.indexOf(body)
			if (rawIdx >= 0 && rawIdx + body.length < text.length) {
				assert.ok(!/[A-Za-z0-9_./:-]/.test(text[rawIdx + body.length]) || !/[A-Za-z0-9_./:-]/.test(body.at(-1)), `split end: ${out}`)
			}
		}
	})

	it('focusExcerptOneLine keeps normal backtick span balanced and intact', () => {
		const out = focusExcerptOneLine('配置项 `busy_timeout_ms = 5000` 用于防止并发锁库', ['并发锁库'], 36)
		assert.ok(Array.from(out).length <= 36, `length ${Array.from(out).length} > 36: ${out}`)
		assert.equal((out.match(/`/g) ?? []).length % 2, 0, `unbalanced backticks in: ${out}`)
	})

	it('focusExcerptOneLine collapses oversized non-matched backtick span', () => {
		const out = focusExcerptOneLine('`' + 'a'.repeat(80) + '` 设置 busy_timeout 防止并发锁库', ['并发锁库'], 40)
		assert.ok(out.includes('[代码片段略]'), `expected placeholder in: ${out}`)
		assert.ok(out.includes('并发锁库'), `expected match in: ${out}`)
		assert.equal((out.match(/`/g) ?? []).length % 2, 0, `unbalanced backticks in: ${out}`)
		assert.ok(Array.from(out).length <= 40, `length ${Array.from(out).length} > 40: ${out}`)
	})

	it('clipOneLine collapses oversized sole backtick span', () => {
		const out = clipOneLine('`' + 'x'.repeat(120) + '`', 40)
		assert.equal(out, '[代码片段略]')
		assert.ok(Array.from(out).length <= 40)
	})

	it('focusExcerptOneLine collapses oversized matched backtick span without unbalanced backticks', () => {
		const out = focusExcerptOneLine('前缀说明 `' + 'foo_bar_'.repeat(10) + 'target_token` 后续上下文', ['target_token'], 40)
		assert.ok(out.includes('[代码片段略]'), `expected placeholder in: ${out}`)
		assert.equal((out.match(/`/g) ?? []).length % 2, 0, `unbalanced backticks in: ${out}`)
		assert.ok(Array.from(out).length <= 40, `length ${Array.from(out).length} > 40: ${out}`)
	})
})
