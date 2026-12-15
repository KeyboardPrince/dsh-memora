import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openStore, ROLE_ASSISTANT, ROLE_USER } from '../src/store.js'
import { DAY_MS } from '../src/raw-keep.js'
import { previewExpiredAiRaws, slimExpiredAiRaws } from '../src/skeleton-slim.js'

function longProse(prefix) {
	return prefix + '\n' + Array.from({ length: 32 }, (_, i) => '第 ' + i + ' 段：这是一段较长的自然语言回复，用来验证保骨瘦身的规则，包含足够的说明文字。').join('\n')
}

test('30-day skeleton slim protects user/cited/fresh/short rows, unloads only old uncited AI long replies, and restores/purges', () => {
	const dir = mkdtempSync(join(tmpdir(), 'dsh-skeleton-slim-'))
	const now = 200 * DAY_MS
	const store = openStore(join(dir, 'mind.db'), { now: () => now })
	try {
		const oldUserLong = store.insertRaw({ text: longProse('用户很早以前的长原话。'), role: ROLE_USER, ts: now - 90 * DAY_MS })
		const oldNullRoleLong = store.insertRaw({ text: longProse('没有角色标记的老长文本。'), ts: now - 90 * DAY_MS })
		const target = store.insertRaw({
			text: longProse('已修改 src/db.js 中的备份逻辑并验证通过。'),
			role: ROLE_ASSISTANT,
			ts: now - 30 * DAY_MS,
		})
		const factCited = store.insertRaw({ text: longProse('被事实引用的 AI 长回复。'), role: ROLE_ASSISTANT, ts: now - 80 * DAY_MS })
		const digestCited = store.insertRaw({ text: longProse('被工程摘要引用的 AI 长回复。'), role: ROLE_ASSISTANT, ts: now - 80 * DAY_MS })
		const fresh = store.insertRaw({ text: longProse('三十天内刚生成的 AI 长回复。'), role: ROLE_ASSISTANT, ts: now - 10 * DAY_MS })
		const shortOld = store.insertRaw({ text: '很短的一条旧 AI 回复。', role: ROLE_ASSISTANT, ts: now - 90 * DAY_MS })

		const fact = store.upsertFact({
			scopeKind: 'person',
			scopeKey: '',
			subject: '备份',
			predicate: '策略',
			object: '冷备',
			eventTs: now - 80 * DAY_MS,
			sourceRawIds: [factCited],
		})
		assert.ok(fact.id)
		const digest = store.insertToolDigest({
			summary: '修改了 src/db.js 并运行测试',
			sourceRawIds: [digestCited],
			ts: now - 80 * DAY_MS,
		})
		assert.ok(digest)

		// Give the target embeddings and a graph mention so cleanup is observable.
		store.setRawEmbedding(target, [0, 0, 0, 1])
		const targetChunks = store.listRawChunks(target)
		assert.ok(targetChunks.length >= 2)
		store.setRawChunkEmbeddingsBatch(targetChunks.map((c) => ({ id: c.id, vector: [0, 1, 0, 0] })))
		const mentionCount = () => store.db.prepare("SELECT COUNT(*) AS n FROM mem_mention WHERE ref_type = 'raw' AND ref_id = ?").get(target).n
		assert.ok(mentionCount() > 0, 'target raw has graph mentions')
		assert.ok(store.searchRawByVector({ vector: [0, 1, 0, 0], topK: 10 }).some((hit) => hit.id === target))

		const preview = previewExpiredAiRaws(store, { days: 30, now })
		assert.equal(preview.mode, 'preview')
		assert.equal(preview.counts.liveTotal, 7)
		assert.equal(preview.counts.expiredAssistantLong, 1)
		assert.equal(preview.counts.unloaded, 0)
		assert.equal(preview.counts.keptUser, 2, 'user and role-less rows are permanent')
		assert.equal(preview.counts.keptCited, 2)
		assert.equal(preview.counts.keptFresh, 1)
		assert.equal(preview.counts.shortKept, 1)
		assert.equal(preview.wouldUnload, 1)
		assert.deepEqual(preview.candidateIds, [target])
		assert.deepEqual(preview.unloadedIds, [])
		assert.ok(store.getRaw(target), 'preview performs no writes')
		assert.equal(store.listRawChunks(target).length, targetChunks.length)

		const report = slimExpiredAiRaws(store, { days: 30, now })
		assert.equal(report.mode, 'slim')
		assert.equal(report.days, 30)
		assert.equal(report.counts.expiredAssistantLong, 1)
		assert.equal(report.counts.unloaded, 1)
		assert.deepEqual(report.unloadedIds, [target])

		assert.ok(store.getRaw(oldUserLong), 'old user long raw is never touched')
		assert.ok(store.getRaw(oldNullRoleLong), 'non-assistant role is never touched')
		assert.ok(store.getRaw(factCited), 'fact-cited AI raw is never unloaded')
		assert.ok(store.getRaw(digestCited), 'digest-cited AI raw is never unloaded')
		assert.ok(store.getRaw(fresh), 'fresh AI raw stays intact')
		assert.ok(store.getRaw(shortOld), 'short AI raw stays intact')
		assert.ok(store.listToolDigests({ limit: 10 }).rows.some((row) => row.id === digest), 'digest itself is untouched')

		assert.equal(store.getRaw(target), null, 'target is soft-deleted out of live raws')
		const deleted = store.getRaw(target, { includeDeleted: true })
		assert.ok(deleted && deleted.deletedAt === now, 'recoverable from recycle bin')
		assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM raw_chunk WHERE raw_id = ?').get(target).n, 0, 'chunks removed')
		assert.equal(mentionCount(), 0, 'graph mentions removed')
		assert.equal(store.searchRawByVector({ vector: [0, 1, 0, 0], topK: 10 }).some((hit) => hit.id === target), false)
		assert.equal(store.searchRawByVector({ vector: [0, 0, 0, 1], topK: 10 }).some((hit) => hit.id === target), false)

		// Restore brings the raw text back and rebuilds offset chunks (unembedded).
		assert.equal(store.restoreRaw(target), true)
		assert.ok(store.getRaw(target))
		const restoredChunks = store.listRawChunks(target)
		assert.ok(restoredChunks.length >= 2, 'restored raw gets its offset chunks back')
		assert.ok(store.db.prepare('SELECT COUNT(*) AS n FROM raw_chunk WHERE raw_id = ? AND text IS NULL').get(target).n >= 2)

		// Slim again, then permanently purge from trash.
		const second = slimExpiredAiRaws(store, { days: 30, now })
		assert.deepEqual(second.unloadedIds, [target])
		const purged = store.purgeDeletedRaws({ all: true, now })
		assert.ok(purged >= 1)
		assert.equal(store.getRaw(target, { includeDeleted: true }), null, 'trash purge reclaims the raw row')
		assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM raw_chunk WHERE raw_id = ?').get(target).n, 0)
		assert.equal(mentionCount(), 0)

		// hard: true deletes eligible rows immediately.
		const hardTarget = store.insertRaw({ text: longProse('直接彻底卸载的 AI 长回复。'), role: ROLE_ASSISTANT, ts: now - 100 * DAY_MS })
		const hardReport = slimExpiredAiRaws(store, { days: 30, now, hard: true })
		assert.equal(hardReport.mode, 'slim-hard')
		assert.deepEqual(hardReport.unloadedIds, [hardTarget])
		assert.equal(store.getRaw(hardTarget, { includeDeleted: true }), null)
	} finally {
		store.close()
		rmSync(dir, { recursive: true, force: true })
	}
})

test('slimExpiredAiRaws respects minChars and days boundaries and skips deleted/retired raws', () => {
	const dir = mkdtempSync(join(tmpdir(), 'dsh-skeleton-boundary-'))
	const now = 500 * DAY_MS
	const store = openStore(join(dir, 'mind.db'), { now: () => now })
	try {
		const exactlyExpired = store.insertRaw({ text: longProse('恰好在第 30 天到期。'), role: ROLE_ASSISTANT, ts: now - 30 * DAY_MS })
		const justFresh = store.insertRaw({ text: longProse('差一毫秒不满 30 天。'), role: ROLE_ASSISTANT, ts: now - 30 * DAY_MS + 1 })
		const minEdgeShort = store.insertRaw({ text: '字'.repeat(419), role: ROLE_ASSISTANT, ts: now - 40 * DAY_MS })
		const minEdgeLong = store.insertRaw({ text: '字'.repeat(420), role: ROLE_ASSISTANT, ts: now - 40 * DAY_MS })
		const deleted = store.insertRaw({ text: longProse('已经在回收站的回复。'), role: ROLE_ASSISTANT, ts: now - 90 * DAY_MS })
		store.softDeleteRaw(deleted, now - DAY_MS)
		const retired = store.insertRaw({ text: longProse('已标为过时的回复。'), role: ROLE_ASSISTANT, ts: now - 90 * DAY_MS })
		store.retireRaw(retired, now - DAY_MS)

		const report = slimExpiredAiRaws(store, { days: 30, now })
		assert.deepEqual(report.unloadedIds.sort(), [exactlyExpired, minEdgeLong].sort())
		assert.ok(store.getRaw(justFresh))
		assert.ok(store.getRaw(minEdgeShort))
		assert.ok(store.getRaw(minEdgeLong, { includeDeleted: true }))
		assert.equal(report.counts.expiredAssistantLong, 2)
		assert.equal(report.counts.shortKept, 1)
		const custom = slimExpiredAiRaws(store, { days: 30, now, minChars: 600 })
		assert.equal(custom.counts.unloaded, 0)
	} finally {
		store.close()
		rmSync(dir, { recursive: true, force: true })
	}
})
