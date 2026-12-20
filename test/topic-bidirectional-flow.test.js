import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { buildTopicPointerSummary, consolidateMemory } from '../src/consolidate.js'
import { GLOBAL_MEMORY_PROMPT_MAX_CHARS, resolveMusePaths } from '../src/muse-files.js'
import { undoConsolidation } from '../src/slim-snapshots.js'
import { openStore } from '../src/store.js'

test('buildTopicPointerSummary extracts concise 20-32 char key summary from archived blocks', () => {
	const summary = buildTopicPointerSummary([
		{ parentLine: '- 2026-12-01 UI 门禁：修改 locale 后必须跑 sync-locale' },
		{ parentLine: '- 2026-12-02 打包基线：禁止引入新运行时依赖' },
	])
	assert.ok(summary.includes('UI 门禁'))
	assert.ok(summary.includes('打包基线'))
	assert.ok(Array.from(summary).length <= 36)
})

test('hot topic promotes bullets back to MEMORY.md and tiny topic folds back cleanly with snapshot undo', () => {
	const home = mkdtempSync(join(tmpdir(), 'memora-topic-flow-'))
	const store = openStore(join(home, 'mind.db'))
	try {
		const paths = resolveMusePaths(home)
		const topicsDir = join(paths.root, 'topics')
		mkdirSync(topicsDir, { recursive: true })

		const mainBefore =
			'# 全体记忆\n\n## 跨项目记忆\n- 详见专题分片：[topics/发布规范.md](topics/发布规范.md)（2026-11-01 归档）\n'
		const topicPath = join(topicsDir, '发布规范.md')
		const topicBefore = '# 发布规范\n\n- 版本规则：发版前必须跑完整单测与 lint\n'
		writeFileSync(paths.globalMemory, mainBefore, 'utf8')
		writeFileSync(topicPath, topicBefore, 'utf8')

		const now = 1_800_000_000_000
		store.recordTopicHit({ scopeKey: 'person', topic: '发布规范', now: now - 1000 })
		store.recordTopicHit({ scopeKey: 'person', topic: '发布规范', now: now - 500 })
		store.recordTopicHit({ scopeKey: 'person', topic: '发布规范', now })

		const res = consolidateMemory({ home, store, dryRun: false, now })
		assert.ok(res.promotedTopics.includes('发布规范') || res.foldedTopics.includes('发布规范'))

		const mainAfter = readFileSync(paths.globalMemory, 'utf8')
		assert.match(mainAfter, /版本规则：发版前必须跑完整单测与 lint/)
		assert.ok(!existsSync(topicPath), 'folded tiny topic file should be removed')
		assert.ok(!mainAfter.includes('详见专题分片：[topics/发布规范.md]'), 'stale pointer should be cleaned')

		// Running consolidateMemory a second time must not re-shard it
		const res2 = consolidateMemory({ home, store, dryRun: false, now: now + 1000 })
		assert.equal(res2.shardedTopics.length, 0)

		// Snapshot undo restores both MEMORY.md and the deleted topic file
		const undone = undoConsolidation(home, res.snapshotId)
		assert.equal(undone.ok, true)
		assert.equal(readFileSync(paths.globalMemory, 'utf8'), mainBefore)
		assert.equal(readFileSync(topicPath, 'utf8'), topicBefore)
	} finally {
		store.close()
		rmSync(home, { recursive: true, force: true })
	}
})

const charLen = (text) => Array.from(String(text ?? '').trim()).length

function makeBullet(date, label, size) {
	const prefix = '- ' + date + ' ' + label + '：'
	return prefix + '甲'.repeat(size - charLen(prefix))
}

test('hot topic promotion stops before pushing MEMORY.md over SHARD_TRIGGER_RATIO (85%)', () => {
	const home = mkdtempSync(join(tmpdir(), 'memora-topic-ceiling-hot-'))
	const store = openStore(join(home, 'mind.db'))
	try {
		const paths = resolveMusePaths(home)
		const topicsDir = join(paths.root, 'topics')
		mkdirSync(topicsDir, { recursive: true })
		const base = '# 全体记忆\n\n## 跨项目记忆\n- 详见专题分片：[topics/发布规范.md](topics/发布规范.md)（2026-11-01 归档）\n'
		const fillerPrefix = '- 2026-11-02 常驻记录：'
		const filler = fillerPrefix + '常'.repeat(2220 - charLen(base) - charLen(fillerPrefix))
		const mainBefore = base + filler + '\n'
		assert.ok(charLen(mainBefore) < GLOBAL_MEMORY_PROMPT_MAX_CHARS * 0.75)
		const topicPath = join(topicsDir, '发布规范.md')
		writeFileSync(paths.globalMemory, mainBefore, 'utf8')
		writeFileSync(topicPath, '# 发布规范\n\n' + makeBullet('2026-10-01', '版本规则', 250) + '\n' + makeBullet('2026-10-02', '灰度规则', 250) + '\n', 'utf8')

		const now = 1_800_000_000_000
		store.recordTopicHit({ scopeKey: 'person', topic: '发布规范', now: now - 2000 })
		store.recordTopicHit({ scopeKey: 'person', topic: '发布规范', now: now - 1000 })
		store.recordTopicHit({ scopeKey: 'person', topic: '发布规范', now })

		const res = consolidateMemory({ home, store, dryRun: false, now })
		const triggerChars = Math.floor(GLOBAL_MEMORY_PROMPT_MAX_CHARS * 0.85)
		assert.ok(res.promotedTopics.includes('发布规范'), 'the hot topic must promote at least one block')
		const mainAfter = readFileSync(paths.globalMemory, 'utf8')
		assert.ok(charLen(mainAfter) <= triggerChars, 'promotion must stop at the 85% ceiling')

		const res2 = consolidateMemory({ home, store, dryRun: false, now: now + 1000 })
		assert.equal(res2.shardedTopics.length, 0, 'a second pass must not immediately re-shard')
		assert.ok(charLen(readFileSync(paths.globalMemory, 'utf8')) <= triggerChars)
	} finally {
		store.close()
		rmSync(home, { recursive: true, force: true })
	}
})

test('tiny topic fold is skipped when folding remaining bullets would push MEMORY.md over SHARD_TRIGGER_RATIO (85%)', () => {
	const home = mkdtempSync(join(tmpdir(), 'memora-topic-ceiling-fold-'))
	const store = openStore(join(home, 'mind.db'))
	try {
		const paths = resolveMusePaths(home)
		const topicsDir = join(paths.root, 'topics')
		mkdirSync(topicsDir, { recursive: true })
		const base = '# 全体记忆\n\n## 跨项目记忆\n'
		const fillerPrefix = '- 2026-11-02 常驻记录：'
		const filler = fillerPrefix + '常'.repeat(2249 - charLen(base) - 1 - charLen(fillerPrefix))
		const mainBefore = base + filler + '\n'
		assert.equal(charLen(mainBefore), 2249)
		assert.ok(charLen(mainBefore) < GLOBAL_MEMORY_PROMPT_MAX_CHARS * 0.75)
		const topicPath = join(topicsDir, '发布规范.md')
		writeFileSync(paths.globalMemory, mainBefore, 'utf8')
		writeFileSync(
			topicPath,
			'# 发布规范\n\n' + makeBullet('2026-10-01', '甲规则', 150) + '\n' + makeBullet('2026-10-02', '乙规则', 150) + '\n',
			'utf8',
		)

		const res = consolidateMemory({ home, store, dryRun: false, now: 1_800_000_000_000 })
		const triggerChars = Math.floor(GLOBAL_MEMORY_PROMPT_MAX_CHARS * 0.85)
		assert.equal(res.foldedTopics.includes('发布规范'), false, 'the fold must be skipped at the ceiling')
		assert.equal(existsSync(topicPath), true, 'the tiny topic must stay on disk when the fold is skipped')
		assert.equal(readFileSync(paths.globalMemory, 'utf8'), mainBefore, 'MEMORY.md must stay unchanged')
		assert.ok(charLen(readFileSync(paths.globalMemory, 'utf8')) <= triggerChars)
	} finally {
		store.close()
		rmSync(home, { recursive: true, force: true })
	}
})
