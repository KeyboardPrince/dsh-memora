import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { openStore } from '../src/store.js'
import {
	DEFAULT_EPISODE_CONFIG,
	resolveActiveEpisodeHint,
	determineEpisodeAssignment,
} from '../src/store-raw.js'

function withTempStore(fn) {
	const dir = mkdtempSync(join(tmpdir(), 'memora-v2-ep-'))
	const store = openStore(join(dir, 'mind.db'))
	try {
		fn(store)
	} finally {
		store.close()
		rmSync(dir, { recursive: true, force: true })
	}
}

test('test_episode_append_only_and_structural_splits', () => {
	assert.equal(DEFAULT_EPISODE_CONFIG.idleGapMs, 20 * 60 * 1000)
	assert.equal(DEFAULT_EPISODE_CONFIG.bigramThreshold, 0.2)

	const t0 = 1_700_000_000_000
	const turns = []
	const ep0 = determineEpisodeAssignment(turns, {
		id: 'd_1',
		ts: t0,
		taskHint: '重构存储引擎',
		gitBranch: 'feat/refactor',
		gitHead: 'h1',
		meta: { files: ['src/f0.js'], commands: [] },
	})
	assert.equal(ep0.isNewEpisode, true)
	assert.equal(ep0.splitReason, 'no_session_or_first')
	assert.ok(ep0.episodeId.startsWith('ep_'))

	// 10-turn refactor touching 15 files stays in 1 episode_id (no count-based splits!)
	turns.push({
		id: 'd_1',
		episodeId: ep0.episodeId,
		seq: 1,
		ts: t0,
		taskHint: '重构存储引擎',
		gitBranch: 'feat/refactor',
		gitHead: 'h1',
		meta: { files: ['src/f0.js', 'src/f1.js'], commands: [] },
	})
	for (let i = 2; i <= 10; i += 1) {
		const prevFile = `src/f${i - 1}.js`
		const nextFile = `src/f${i}.js`
		const nextTurn = {
			id: `d_${i}`,
			episodeId: ep0.episodeId,
			seq: i,
			ts: t0 + i * 60_000,
			taskHint: '继续',
			gitBranch: 'feat/refactor',
			gitHead: 'h1',
			meta: { files: [prevFile, nextFile, `src/extra${i}.js`], commands: [] },
		}
		const assign = determineEpisodeAssignment(turns, nextTurn)
		assert.equal(assign.isNewEpisode, false, `turn ${i} should stay in same episode`)
		assert.equal(assign.episodeId, ep0.episodeId)
		turns.push(nextTurn)
	}

	// Branch switch splits
	const branchSplit = determineEpisodeAssignment(turns, {
		id: 'd_branch',
		ts: t0 + 11 * 60_000,
		taskHint: '继续',
		gitBranch: 'main',
		gitHead: 'h1',
		meta: { files: ['src/f10.js'], commands: [] },
	})
	assert.equal(branchSplit.isNewEpisode, true)
	assert.equal(branchSplit.splitReason, 'branch_switch')

	// Idle gap > 20m splits
	const idleSplit = determineEpisodeAssignment(turns, {
		id: 'd_idle',
		ts: t0 + 10 * 60_000 + 25 * 60_000,
		taskHint: '继续',
		gitBranch: 'feat/refactor',
		gitHead: 'h1',
		meta: { files: ['src/f10.js'], commands: [] },
	})
	assert.equal(idleSplit.isNewEpisode, true)
	assert.equal(idleSplit.splitReason, 'idle_gap')

	// Disjoint topic + file + dir + command reset splits
	const topicSplit = determineEpisodeAssignment(turns, {
		id: 'd_topic',
		ts: t0 + 11 * 60_000,
		taskHint: '编写部署文档说明',
		gitBranch: 'feat/refactor',
		gitHead: 'h1',
		meta: { files: ['docs/deploy.md'], commands: [{ category: '构建', cmd: 'mkdocs build', ok: true }] },
	})
	assert.equal(topicSplit.isNewEpisode, true)
	assert.equal(topicSplit.splitReason, 'topic_and_artifact_reset')
})

test('test_active_episode_hint_anchors_to_first_non_continuation', () => {
	assert.equal(
		resolveActiveEpisodeHint([
			{ ts: 1, seq: 1, taskHint: '修复 SQLite 锁冲突' },
			{ ts: 2, seq: 2, taskHint: '继续' },
			{ ts: 3, seq: 3, taskHint: '再跑一次测试' },
		]),
		'修复 SQLite 锁冲突',
	)
	assert.equal(
		resolveActiveEpisodeHint([
			{ ts: 1, seq: 1, taskHint: '继续' },
			{ ts: 2, seq: 2, taskHint: '再试' },
		]),
		'再试',
	)
})

test('test_episode_commit_sealed_and_post_commit_verification', () => {
	const t0 = 1_700_000_000_000
	const turns = [
		{
			id: 'd_1',
			episodeId: 'ep_1',
			seq: 1,
			ts: t0,
			taskHint: '提交补丁',
			gitBranch: 'main',
			gitHead: 'abc1234',
			meta: { files: ['src/a.js'], commands: [{ category: 'Git 提交', cmd: 'git commit -m "fix"', ok: true }] },
		},
	]
	// Post-commit verification-only turn at SAME committedHead merges into ep_1
	const verifyMerge = determineEpisodeAssignment(turns, {
		id: 'd_2',
		ts: t0 + 30_000,
		taskHint: '跑测试',
		gitBranch: 'main',
		gitHead: 'abc1234',
		meta: { files: [], commands: [{ category: '测试', cmd: 'npm test', ok: true }] },
	})
	assert.equal(verifyMerge.isNewEpisode, false)
	assert.equal(verifyMerge.episodeId, 'ep_1')

	// Different gitHead starts new episode
	const headChanged = determineEpisodeAssignment(turns, {
		id: 'd_3',
		ts: t0 + 60_000,
		taskHint: '跑测试',
		gitBranch: 'main',
		gitHead: 'def5678',
		meta: { files: [], commands: [{ category: '测试', cmd: 'npm test', ok: true }] },
	})
	assert.equal(headChanged.isNewEpisode, true)
	assert.equal(headChanged.splitReason, 'commit_sealed')

	// File edit after commit starts new episode
	const editAfterCommit = determineEpisodeAssignment(turns, {
		id: 'd_4',
		ts: t0 + 60_000,
		taskHint: '新改动',
		gitBranch: 'main',
		gitHead: 'abc1234',
		meta: { files: ['src/a.js'], commands: [] },
	})
	assert.equal(editAfterCommit.isNewEpisode, true)
	assert.equal(editAfterCommit.splitReason, 'commit_sealed')
})

test('test_episode_list_view_aggregates_and_supports_legacy_null_episode_id', () => {
	withTempStore((store) => {
		const t0 = 1_700_000_000_000
		store.insertToolDigest({
			id: 'd_leg',
			sessionId: 's1',
			seq: 1,
			ts: t0,
			scopeKind: 'project',
			scopeKey: 'p1',
			summary: '修改文件: src/old.js',
			entities: ['src/old.js'],
			status: 'ok',
			episodeId: null,
			meta: null,
		})
		store.insertToolDigest({
			id: 'd_e1',
			sessionId: 's2',
			seq: 1,
			ts: t0 + 1000,
			scopeKind: 'project',
			scopeKey: 'p1',
			summary: '修改文件: src/a.js',
			entities: ['src/a.js'],
			taskHint: '修复锁冲突',
			status: 'error',
			episodeId: 'ep_abc',
			meta: { files: ['src/a.js'] },
		})
		store.insertToolDigest({
			id: 'd_e2',
			sessionId: 's2',
			seq: 2,
			ts: t0 + 2000,
			scopeKind: 'project',
			scopeKey: 'p1',
			summary: '执行命令: npm test ✓',
			entities: ['src/a.js'],
			taskHint: '继续',
			status: 'ok',
			episodeId: 'ep_abc',
			meta: { files: ['src/a.js'] },
		})

		const res = store.listToolEpisodes({ scopeKind: 'project', scopeKey: 'p1' })
		assert.equal(res.total, 2)
		const ep = res.rows.find((r) => r.episodeId === 'ep_abc')
		assert.ok(ep)
		assert.equal(ep.turnCount, 2)
		assert.equal(ep.title, '修复锁冲突')
		const leg = res.rows.find((r) => r.episodeId === 'd_leg')
		assert.ok(leg)
		assert.equal(leg.turnCount, 1)
	})
})

test('test_episode_recompute_is_reversible', () => {
	withTempStore((store) => {
		const t0 = 1_700_000_000_000
		const id1 = store.insertToolDigest({
			sessionId: 's_rev',
			seq: 1,
			ts: t0,
			scopeKind: 'project',
			scopeKey: 'p1',
			summary: '修改文件: src/a.js',
			entities: ['src/a.js'],
			taskHint: '优化查询',
			status: 'ok',
			gitBranch: 'main',
			gitHead: 'h1',
			meta: { files: ['src/a.js'] },
		})
		const id2 = store.insertToolDigest({
			sessionId: 's_rev',
			seq: 2,
			ts: t0 + 15 * 60_000, // 15 min gap
			scopeKind: 'project',
			scopeKey: 'p1',
			summary: '修改文件: src/a.js；执行命令: npm test ✓',
			entities: ['src/a.js'],
			taskHint: '继续',
			status: 'ok',
			gitBranch: 'main',
			gitHead: 'h1',
			meta: { files: ['src/a.js'] },
		})

		// With 20m gap -> 1 episode
		store.recomputeEpisodesForSession('s_rev', { idleGapMs: 20 * 60_000 })
		assert.equal(store.getToolDigest(id1).episodeId, store.getToolDigest(id2).episodeId)

		// With 10m gap -> 2 episodes, without mutating summary or seq!
		store.recomputeEpisodesForSession('s_rev', { idleGapMs: 10 * 60_000 })
		assert.notEqual(store.getToolDigest(id1).episodeId, store.getToolDigest(id2).episodeId)
		assert.equal(store.getToolDigest(id1).summary, '修改文件: src/a.js')
		assert.equal(store.getToolDigest(id1).seq, 1)
		assert.equal(store.getToolDigest(id2).seq, 2)
	})
})
