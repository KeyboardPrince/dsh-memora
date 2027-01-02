import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { createModelToolRegistrations } from '../src/host-tools.js'
import { openStore } from '../src/store.js'

function mountManageTool(store, retiredEvents = [], extra = {}, home) {
	const registered = new Map()
	const regs = createModelToolRegistrations({
		defineTool: (def) => def,
		memoryEnabled: () => true,
		home,
		projectRootForSession: extra.projectRootForSession ?? (() => undefined),
		getStore: () => store,
		embedQuery: async () => null,
		onIdentitySaved: () => {},
		recentTurnRawIdsForSession: () => [],
		onMemoryRetired: (ev) => retiredEvents.push(ev),
	})
	const toolsApi = {
		register(def) {
			registered.set(def.name, def)
			return () => registered.delete(def.name)
		},
	}
	for (const [, factory] of regs) factory(toolsApi)
	return registered.get('mind_memory_manage')
}

test('purgeDeletedRawsDetailed detaches tool_digest soft refs while protecting active mem_fact refs', () => {
	const home = mkdtempSync(join(tmpdir(), 'memora-purge-detail-'))
	const store = openStore(join(home, 'mind.db'))
	try {
		const rawDigestOnly = store.insertRaw({ text: '临时测试原话只被摘要引用', role: 'user' })
		const rawFactCited = store.insertRaw({ text: '重要结论原话被活跃事实引用', role: 'user' })
		store.insertToolDigest({
			sessionId: 's1',
			summary: '修改文件: a.js',
			entities: ['a.js'],
			sourceRawIds: [rawDigestOnly],
		})
		store.upsertFact({
			scopeKind: 'person',
			scopeKey: 'person',
			subject: '规则',
			predicate: '关键约定',
			object: '保留引用',
			sourceRawIds: [rawFactCited],
		})
		store.softDeleteRaw(rawDigestOnly)
		store.softDeleteRaw(rawFactCited)

		const res = store.purgeDeletedRawsDetailed({ all: true, detachDigestRefs: true })
		assert.equal(res.removed, 1)
		assert.equal(res.detachedDigests, 1)
		assert.equal(res.skippedCited, 1)
		assert.equal(store.getRaw(rawDigestOnly, { includeDeleted: true }), null)
		assert.ok(store.getRaw(rawFactCited, { includeDeleted: true }))
	} finally {
		store.close()
		rmSync(home, { recursive: true, force: true })
	}
})

test('mind_memory_manage enforces user_requested, batch preview guard, deletion, and onMemoryRetired', async () => {
	const home = mkdtempSync(join(tmpdir(), 'memora-manage-tool-'))
	const store = openStore(join(home, 'mind.db'))
	const retired = []
	try {
		const tool = mountManageTool(store, retired, {}, home)
		assert.ok(tool, 'mind_memory_manage tool must be registered')

		const r1 = store.insertRaw({ text: '删除测试目标 Alpha 01', role: 'user' })

		// Refuses when user_requested is missing/false
		const denied = await tool.execute({ action: 'trash_raw', ids: [r1], user_requested: false }, {})
		assert.match(String(denied?.content ?? denied?.text ?? JSON.stringify(denied)), /user_requested|明确要求/)
		assert.ok(store.getRaw(r1))

		// Executes when user_requested: true and triggers onMemoryRetired
		const ok = await tool.execute({ action: 'trash_raw', ids: [r1], user_requested: true, reason: '用户要求清理' }, {})
		assert.equal(store.getRaw(r1), null)
		assert.ok(store.getRaw(r1, { includeDeleted: true }))
		assert.ok(retired.some((e) => Array.isArray(e.rawIds) && e.rawIds.includes(r1)))

		// Batch safety guard: > 10 query matches without confirm_batch returns dry-run preview without deleting
		for (let i = 0; i < 12; i++) {
			store.insertRaw({ text: `批量噪音测试条目 batchnoise_${i}`, role: 'user' })
		}
		const preview = await tool.execute({ action: 'trash_raw', query: 'batchnoise', user_requested: true }, {})
		const previewText = typeof preview === 'string' ? preview : JSON.stringify(preview)
		assert.match(previewText, /confirm_batch|预览|dry_run/i)
		const stillAlive = store.db.prepare("SELECT count(*) AS c FROM raw WHERE text LIKE '%batchnoise%' AND deleted_at IS NULL").get().c
		assert.equal(stillAlive, 12)
	} finally {
		store.close()
		rmSync(home, { recursive: true, force: true })
	}
})
test('MUSE_MAINTAIN_NOTICE and mind_memory_manage guide proactive engineering notes and conversational retirement', async () => {
	const { MUSE_MAINTAIN_NOTICE } = await import('../src/muse-tools.js')
	assert.ok(Array.from(MUSE_MAINTAIN_NOTICE).length <= 280, 'notice must stay compact')
	assert.match(MUSE_MAINTAIN_NOTICE, /代码改动|决策|踩坑|结论/)
	assert.match(MUSE_MAINTAIN_NOTICE, /过时|别再翻|删除/)
	assert.match(MUSE_MAINTAIN_NOTICE, /mind_memory_manage/)
	assert.match(MUSE_MAINTAIN_NOTICE, /conflict_verified/)
})

test('mind_memory_manage allows verified conflict retraction for retract_fact with ids and reason, and blocks misuse', async () => {
	const home = mkdtempSync(join(tmpdir(), 'memora-manage-conflict-'))
	const store = openStore(join(home, 'mind.db'))
	const retired = []
	try {
		const tool = mountManageTool(store, retired, {}, home)
		const f = store.upsertFact({
			scopeKind: 'project',
			scopeKey: 'demo',
			subject: '当前状态',
			predicate: '版本',
			object: '1.0.2',
		})

		// Missing reason is rejected
		const noReason = await tool.execute({ action: 'retract_fact', ids: [f.id], conflict_verified: true }, {})
		assert.equal(noReason.ok, false)
		assert.equal(noReason.code, 'user_requested_required')

		// Non-retract_fact action still requires user_requested: true
		const r1 = store.insertRaw({ text: '不能用 conflict_verified 删原话', role: 'user' })
		const wrongAction = await tool.execute({ action: 'trash_raw', ids: [r1], conflict_verified: true, reason: '尝试绕过' }, {})
		assert.equal(wrongAction.ok, false)
		assert.equal(wrongAction.code, 'user_requested_required')
		assert.ok(store.getRaw(r1))

		// Valid conflict_verified retract_fact succeeds without user_requested
		const ok = await tool.execute(
			{ action: 'retract_fact', ids: [f.id], conflict_verified: true, reason: 'package.json 已升级到 1.0.5' },
			{},
		)
		assert.equal(ok.ok, true)
		assert.equal(ok.affected, 1)
		const listed = store.listFacts({ status: 'active' })
		assert.equal(listed.rows.some((row) => row.id === f.id), false)
	} finally {
		store.close()
		rmSync(home, { recursive: true, force: true })
	}
})

test('mind_memory_manage P1-07: scope=project binds strictly to current project and checks explicit ids', async () => {
	const { scopeForRoot } = await import('../src/scope.js')
	const home = mkdtempSync(join(tmpdir(), 'memora-manage-scope-'))
	const projA = join(home, 'project-a')
	const projB = join(home, 'project-b')
	const keyA = scopeForRoot(projA).key
	const keyB = scopeForRoot(projB).key
	const store = openStore(join(home, 'mind.db'))
	try {
		const a1 = store.insertRaw({ text: '共享关键词 备份策略 alpha', role: 'user', scopeKind: 'project', scopeKey: keyA })
		const b1 = store.insertRaw({ text: '共享关键词 备份策略 beta', role: 'user', scopeKind: 'project', scopeKey: keyB })
		const tool = mountManageTool(store, [], {
			projectRootForSession: (session) => {
				if (session?.id === 's-a') return projA
				if (session?.id === 's-b') return projB
				return undefined
			},
		}, home)

		// Outside any project workspace -> no_project
		const noProj = await tool.execute(
			{ action: 'trash_raw', query: '共享关键词', scope: 'project', user_requested: true },
			{ agent: { session: { id: 's-none' } } },
		)
		assert.equal(noProj.ok, false)
		assert.equal(noProj.code, 'no_project')

		// Explicit id belonging to project B under project A session -> out_of_scope
		const crossId = await tool.execute(
			{ action: 'trash_raw', ids: [b1], scope: 'project', user_requested: true },
			{ agent: { session: { id: 's-a' } } },
		)
		assert.equal(crossId.ok, false)
		assert.equal(crossId.code, 'out_of_scope')
		assert.ok(store.getRaw(b1))

		// Query with scope=project under project A deletes only A's row, leaving B intact
		const delA = await tool.execute(
			{ action: 'trash_raw', query: '共享关键词', scope: 'project', user_requested: true },
			{ agent: { session: { id: 's-a' } } },
		)
		assert.equal(delA.ok, true)
		assert.equal(delA.affected, 1)
		assert.equal(store.getRaw(a1), null)
		assert.ok(store.getRaw(b1))
	} finally {
		store.close()
		rmSync(home, { recursive: true, force: true })
	}
})


