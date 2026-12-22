import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { openStore } from '../src/store.js'

function withTempStore(fn) {
	const dir = mkdtempSync(join(tmpdir(), 'memora-graph-p0-'))
	const dbPath = join(dir, 'mind.db')
	const store = openStore(dbPath)
	try {
		return fn({ store, dbPath, dir })
	} finally {
		store.close()
		rmSync(dir, { recursive: true, force: true })
	}
}

test('re-indexing the same ref does not increment degree', () => {
	withTempStore(({ store }) => {
		const rawId = store.insertRaw({
			text: '修复了 `src/db.js` 中的 `SQLITE_BUSY` 锁库问题',
			scopeKind: 'project',
			scopeKey: 'proj-a',
			role: 'assistant',
		})

		store.indexEntitiesForRef({
			refType: 'raw',
			refId: rawId,
			text: '修复了 `src/db.js` 中的 `SQLITE_BUSY` 锁库问题',
			scopeKey: 'proj-a',
		})
		store.indexEntitiesForRef({
			refType: 'raw',
			refId: rawId,
			text: '修复了 `src/db.js` 中的 `SQLITE_BUSY` 锁库问题',
			scopeKey: 'proj-a',
		})

		const rows = store.db
			.prepare(
				`SELECT n.id, n.norm_name AS normName, n.degree,
					(SELECT COUNT(*) FROM mem_mention m WHERE m.node_id = n.id) AS actual
				FROM mem_node n`,
			)
			.all()

		assert.ok(rows.length >= 2)
		for (const row of rows) {
			assert.equal(row.degree, row.actual, `degree mismatch for ${row.normName}`)
		}
	})
})

test('refreshGraphDegrees repairs a deliberately corrupted degree', () => {
	withTempStore(({ store }) => {
		const rawId = store.insertRaw({
			text: '检查 `src/graph.js` 的逻辑',
			scopeKind: 'project',
			scopeKey: 'proj-a',
			role: 'user',
		})
		const node = store.db
			.prepare("SELECT id FROM mem_node WHERE scope_key = 'proj-a' AND norm_name = 'src/graph.js'")
			.get()
		assert.ok(node, 'node should exist')
		assert.ok(rawId)

		store.db.prepare('UPDATE mem_node SET degree = 9 WHERE id = ?').run(node.id)

		const res = store.refreshGraphDegrees()
		assert.equal(res.mismatchesBefore, 1)
		assert.ok(res.nodesUpdated >= 1)

		const updated = store.db.prepare('SELECT degree FROM mem_node WHERE id = ?').get(node.id)
		assert.equal(updated.degree, 1)
	})
})

test('pruneOrphanGraphEdges removes dangling raw, fact, and digest mentions and repairs degrees', () => {
	withTempStore(({ store }) => {
		const liveRaw1 = store.insertRaw({
			text: '调试 `src/db.js` 连接池',
			scopeKind: 'project',
			scopeKey: 'proj-a',
			role: 'user',
		})
		const liveRaw2 = store.insertRaw({
			text: '再次检查 `src/db.js` 性能',
			scopeKind: 'project',
			scopeKey: 'proj-a',
			role: 'assistant',
		})
		assert.ok(liveRaw1 && liveRaw2)

		const node = store.db
			.prepare("SELECT id FROM mem_node WHERE scope_key = 'proj-a' AND norm_name = 'src/db.js'")
			.get()
		assert.ok(node)

		// Add dangling mentions for missing raw, missing fact, and deleted digest.
		store.db
			.prepare(
				"INSERT INTO mem_mention (node_id, ref_type, ref_id, relation, weight, ts) VALUES (?, 'raw', 'missing_raw_id', 'mentions', 1.0, 100)",
			)
			.run(node.id)
		store.db
			.prepare(
				"INSERT INTO mem_mention (node_id, ref_type, ref_id, relation, weight, ts) VALUES (?, 'fact', 'missing_fact_id', 'mentions', 1.0, 100)",
			)
			.run(node.id)
		store.db
			.prepare(
				`INSERT INTO tool_digest (id, session_id, seq, ts, scope_kind, scope_key, summary, entities, source_raw_ids, deleted_at)
				VALUES ('d_deleted', 's1', 1, 100, 'project', 'proj-a', 'deleted digest', '[]', '[]', 200)`,
			)
			.run()
		store.db
			.prepare(
				"INSERT INTO mem_mention (node_id, ref_type, ref_id, relation, weight, ts) VALUES (?, 'digest', 'd_deleted', 'mentions', 1.0, 100)",
			)
			.run(node.id)

		const before = store.getGraphHealth()
		assert.equal(before.danglingMentions.raw, 1)
		assert.equal(before.danglingMentions.fact, 1)
		assert.equal(before.danglingMentions.digest, 1)
		assert.equal(before.danglingMentions.total, 3)

		const pruned = store.pruneOrphanGraphEdges()
		assert.ok(pruned.edgesRemoved >= 3)

		const after = store.getGraphHealth()
		assert.equal(after.danglingMentions.total, 0)
		assert.equal(after.degreeMismatches, 0)
		assert.equal(after.degreeDelta, 0)
	})
})

test('repairGraph supports dry-run without mutating and apply mode with full repair', () => {
	withTempStore(({ store }) => {
		const r1 = store.insertRaw({ text: '排查 `src/panel.js` 问题', scopeKind: 'project', scopeKey: 'p1', role: 'user' })
		const r2 = store.insertRaw({ text: '修复 `src/panel.js` 渲染', scopeKind: 'project', scopeKey: 'p1', role: 'assistant' })
		assert.ok(r1 && r2)
		const node = store.db
			.prepare("SELECT id FROM mem_node WHERE scope_key = 'p1' AND norm_name = 'src/panel.js'")
			.get()
		store.db.prepare('UPDATE mem_node SET degree = 42 WHERE id = ?').run(node.id)
		store.db
			.prepare(
				"INSERT INTO mem_mention (node_id, ref_type, ref_id, relation, weight, ts) VALUES (?, 'fact', 'ghost_fact', 'mentions', 1.0, 100)",
			)
			.run(node.id)

		const dry = store.repairGraph({ apply: false })
		assert.equal(dry.applied, false)
		assert.equal(dry.before.degreeMismatches, 1)
		assert.equal(dry.before.danglingMentions.fact, 1)
		assert.equal(dry.after.degreeMismatches, 1)
		assert.equal(dry.after.danglingMentions.fact, 1)

		const applied = store.repairGraph({ apply: true })
		assert.equal(applied.applied, true)
		assert.equal(applied.after.degreeMismatches, 0)
		assert.equal(applied.after.danglingMentions.total, 0)
		assert.ok(applied.changesApplied.edgesRemoved >= 1)
		assert.ok(applied.changesApplied.nodesUpdated >= 1)
	})
})

test('rebuildGraphIndex previews safely and rebuilds the graph from current entities', () => {
	withTempStore(({ store }) => {
		const r1 = store.insertRaw({
			text: '检查 src/rebuild.js 和 task_hint 的正确性',
			scopeKind: 'project',
			scopeKey: 'p1',
			role: 'user',
		})
		const r2 = store.insertRaw({
			text: '再次确认 src/rebuild.js 的修复结果',
			scopeKind: 'project',
			scopeKey: 'p1',
			role: 'assistant',
		})
		assert.ok(r1 && r2)

		store.db.exec('DELETE FROM mem_mention; DELETE FROM mem_node;')
		assert.equal(store.getGraphHealth().mentions, 0)

		const dry = store.rebuildGraphIndex({ apply: false })
		assert.equal(dry.applied, false)
		assert.equal(store.getGraphHealth().mentions, 0)

		const applied = store.rebuildGraphIndex({ apply: true })
		assert.equal(applied.applied, true)
		assert.ok(applied.changesApplied.rawsIndexed >= 2)
		assert.equal(applied.after.degreeMismatches, 0)
		assert.equal(applied.after.danglingMentions.total, 0)
		assert.ok(applied.after.coverage.raw.covered >= 2)
		assert.ok(applied.topNodes.length >= 1)
	})
})

test('audit-graph reports degree mismatch and coverage buckets', async () => {
	const { auditGraph } = await import('../scripts/audit-graph.mjs')
	withTempStore(({ store, dbPath }) => {
		const coveredRaw = store.insertRaw({
			text: '排查 `src/db.js` 锁库问题',
			scopeKind: 'project',
			scopeKey: 'proj-a',
			role: 'user',
		})
		const noEntityRaw = store.insertRaw({
			text: '今天天气不错，晚上去吃拉面吧',
			scopeKind: 'project',
			scopeKey: 'proj-a',
			role: 'user',
		})
		assert.ok(coveredRaw && noEntityRaw)

		const node = store.db
			.prepare("SELECT id FROM mem_node WHERE scope_key = 'proj-a' AND norm_name = 'src/db.js'")
			.get()
		store.db.prepare('UPDATE mem_node SET degree = 7 WHERE id = ?').run(node.id)

		const report = auditGraph({ dbPath })
		assert.equal(report.nodes, 1)
		assert.equal(report.mentions, 1)
		assert.equal(report.degreeMismatches, 1)
		assert.equal(report.degreeDelta, 6)
		assert.equal(report.coverage.raw.covered, 1)
		assert.equal(report.coverage.raw.total, 2)
		assert.equal(report.uncovered.raw.noEntity, 1)
		assert.ok(Array.isArray(report.topHubs))
		assert.equal(report.topHubs.length, 1)
		assert.equal(report.topHubs[0].actualMentions, 1)
	})
})
