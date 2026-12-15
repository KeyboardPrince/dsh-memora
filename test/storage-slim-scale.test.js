import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'

import { openStore, ROLE_ASSISTANT, ROLE_USER } from '../src/store.js'
import { DAY_MS } from '../src/raw-keep.js'
import { slimExpiredAiRaws } from '../src/skeleton-slim.js'
import { encodeVectorCompact } from '../src/vector-codec.js'

test('50k synthetic raw scale: bulk insert, ms-level queries, and 30-day slim boundary stay bounded', (t) => {
	const dir = mkdtempSync(join(tmpdir(), 'dsh-storage-scale-'))
	const now = 500 * DAY_MS
	const oldTs = now - 60 * DAY_MS
	const freshTs = now - 5 * DAY_MS
	const store = openStore(join(dir, 'mind.db'), { now: () => now })
	try {
		const longText = '这是一段用于规模压测的自然语言说明文字，包含数据库备份、索引迁移与恢复步骤。'.repeat(12)
		const shortText = '一条旧的短 AI 回复。'
		const insertRaw = store.db.prepare(
			'INSERT INTO raw (id, text, session_id, seq, ts, scope_kind, scope_key, role, deleted_at, retired_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)',
		)
		const insertChunk = store.db.prepare(
			'INSERT INTO raw_chunk (id, raw_id, chunk_index, text, char_start, char_end, skip_embed, embedding) VALUES (?, ?, ?, NULL, 0, ?, 0, ?)',
		)
		const eligibleIds = []
		const citedIds = []
		const embed = encodeVectorCompact([1, 0, 0, 0])
		const heapBefore = process.memoryUsage().heapUsed
		const tInsert0 = performance.now()
		store.db.exec('BEGIN IMMEDIATE')
		let seq = 0
		const add = (id, text, role, ts) => {
			insertRaw.run(id, text, 's-scale', seq, ts, 'person', '', role)
			seq += 1
		}
		for (let i = 0; i < 5_000; i += 1) add('r_user_' + i, longText, ROLE_USER, oldTs)
		for (let i = 0; i < 1_000; i += 1) {
			const id = 'r_ai_old_long_' + i
			add(id, longText, ROLE_ASSISTANT, oldTs)
			eligibleIds.push(id)
		}
		for (let i = 0; i < 39_000; i += 1) add('r_ai_old_short_' + i, shortText, ROLE_ASSISTANT, oldTs)
		for (let i = 0; i < 4_000; i += 1) add('r_ai_fresh_short_' + i, shortText, ROLE_ASSISTANT, freshTs)
		for (let i = 0; i < 1_000; i += 1) add('r_ai_fresh_long_' + i, longText, ROLE_ASSISTANT, freshTs)
		for (let i = 0; i < 250; i += 1) {
			const id = eligibleIds[i]
			insertChunk.run(id + '_c0', id, 0, 200, embed)
		}
		store.db.exec('COMMIT')
		const insertMs = performance.now() - tInsert0

		// Cite the first 20 eligible rows via an active fact; they must survive slim.
		const fact = store.upsertFact({
			scopeKind: 'person',
			scopeKey: '',
			subject: '压测',
			predicate: '引用',
			object: '保留',
			eventTs: now - 100 * DAY_MS,
			sourceRawIds: eligibleIds.slice(0, 20),
		})
		assert.ok(fact.id)
		for (const id of eligibleIds.slice(0, 20)) citedIds.push(id)

		const measure = (fn) => {
			const t0 = performance.now()
			const value = fn()
			return { ms: performance.now() - t0, value }
		}
		const qCount = measure(() => store.countRaw({}))
		const qGet = measure(() => store.getRaw(eligibleIds[500]))
		const qList = measure(() => store.listRawPage({ limit: 20, offset: 1000 }))
		const qFind = measure(() => store.findRaw({ query: '规模压测 数据库备份', limit: 10 }))
		assert.equal(qCount.value, 50_000)
		assert.ok(qGet.value)
		assert.equal(qList.value.rows.length, 20)
		assert.ok(qFind.value.length > 0)
		const queryMs = {
			countRaw: qCount.ms,
			getRaw: qGet.ms,
			listRawPage: qList.ms,
			findRaw: qFind.ms,
		}
		for (const [name, ms] of Object.entries(queryMs)) {
			assert.ok(ms < 2_000, name + ' query took ' + ms.toFixed(1) + 'ms (expected ms-level)')
		}

		const tSlim0 = performance.now()
		const preview = slimExpiredAiRaws(store, { days: 30, now, dryRun: true })
		const previewMs = performance.now() - tSlim0
		assert.equal(preview.counts.liveTotal, 50_000)
		assert.equal(preview.counts.expiredAssistantLong, 980)
		assert.equal(preview.counts.keptUser, 5_000)
		assert.equal(preview.counts.keptCited, 20)
		assert.equal(preview.counts.keptFresh, 5_000)
		assert.equal(preview.counts.shortKept, 39_000)
		assert.equal(preview.wouldUnload, 980)

		const tSlim1 = performance.now()
		const slim = slimExpiredAiRaws(store, { days: 30, now })
		const slimMs = performance.now() - tSlim1
		assert.equal(slim.counts.unloaded, 980)
		assert.equal(slim.unloadedIds.length, 980)
		assert.ok(slim.unloadedIds.every((id) => !citedIds.includes(id)))
		assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM raw_chunk').get().n, 20, 'cited chunks remain; unloaded chunks removed')
		assert.equal(store.getRaw(eligibleIds[500], { includeDeleted: true }).deletedAt, now)
		assert.ok(store.getRaw(eligibleIds[0]))
		assert.equal(store.countRaw({}), 49_020)
		const heapAfter = process.memoryUsage().heapUsed
		const report = {
			insertMs: Number(insertMs.toFixed(1)),
			previewMs: Number(previewMs.toFixed(1)),
			slimMs: Number(slimMs.toFixed(1)),
			queryMs: Object.fromEntries(Object.entries(queryMs).map(([k, v]) => [k, Number(v.toFixed(2))])),
			heapDeltaBytes: heapAfter - heapBefore,
		}
		t.diagnostic(JSON.stringify(report))
		assert.ok(insertMs < 15_000, 'bulk insert stays bounded: ' + insertMs.toFixed(1) + 'ms')
		assert.ok(previewMs < 5_000 && slimMs < 10_000, 'slim stays bounded')
	} finally {
		store.close()
		rmSync(dir, { recursive: true, force: true })
	}
})
