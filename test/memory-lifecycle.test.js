import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { createModelToolRegistrations } from '../src/host-tools.js'
import { createMemoryLifecycle } from '../src/memory-lifecycle.js'
import { readMuseFile, resolveMusePaths, writeMuseFile } from '../src/muse-files.js'
import { createPanelHandler, PANEL_ROUTE } from '../src/panel.js'
import { openStore } from '../src/store.js'
import { PERSON_SCOPE_KEY, SCOPE_PERSON } from '../src/scope.js'
import { syncMuseScopeFacts } from '../src/muse-tools.js'

function makeCtx() {
	const home = mkdtempSync(join(tmpdir(), 'memora-lifecycle-'))
	const store = openStore(join(home, 'mind', 'mind.db'))
	const retired = []
	return {
		home,
		store,
		retired,
		close() {
			try { store.close() } catch {}
			rmSync(home, { recursive: true, force: true })
		},
	}
}

function seedFact(home, store, { key = '数据库端口', value = '5432', section = '服务配置', nextSection = '其他配置' } = {}) {
	const docPath = resolveMusePaths(home).globalMemory
	const markdown = [
		'# 全体记忆',
		'',
		'## ' + section,
		'- **' + key + '**：' + value,
		'- **常驻说明**：不要动我',
		'',
		'## ' + nextSection,
		'- **备注**：保留这条',
		'',
	].join('\n')
	const saved = writeMuseFile(docPath, markdown)
	assert.equal(saved.ok, true, saved.message)
	const syncRes = syncMuseScopeFacts({ home, store, scopeKind: SCOPE_PERSON, scopeKey: PERSON_SCOPE_KEY })
	assert.ok(syncRes)
	const fact = store.listFacts({ status: 'active', limit: 200 }).rows.find((row) => row.predicate === key && row.object === value)
	assert.ok(fact, 'seeded bullet must become an active fact')
	return { fact, docPath, bullet: '- **' + key + '**：' + value }
}

function mountManageTool(store, home, retired = []) {
	const registered = new Map()
	const regs = createModelToolRegistrations({
		defineTool: (d) => d,
		memoryEnabled: () => true,
		home,
		projectRootForSession: () => undefined,
		getStore: () => store,
		embedQuery: async () => null,
		onIdentitySaved: () => {},
		recentTurnRawIdsForSession: () => [],
		onMemoryRetired: (ev) => retired.push(ev),
	})
	const api = { register(def) { registered.set(def.name, def); return () => registered.delete(def.name) } }
	for (const entry of regs) entry[1](api)
	return registered.get('mind_memory_manage')
}

function makePanel(store, home) {
	return createPanelHandler({
		getStore: () => store,
		home,
		resolveSessionCwd: () => home,
		onMemoryRetired: () => {},
	})
}

async function panelPost(handler, data) {
	const res = await handler(new Request('http://host' + PANEL_ROUTE, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(data),
	}))
	return { status: res.status, body: await res.json() }
}

function fillActivities(store, count) {
	for (let i = 0; i < count; i++) {
		store.recordActivity({ actor: 'user', kind: 'note', title: 'filler-' + i, detail: { i } })
	}
	assert.ok(store.listActivity({ limit: 200 }).length <= 50, 'activity ring must cap at 50 rows')
}

function assertUnderSection(markdown, headingText, bulletLine, nextHeadingText) {
	const start = markdown.indexOf('## ' + headingText)
	const end = markdown.indexOf('## ' + nextHeadingText)
	assert.ok(start >= 0 && end > start, 'both section headings must exist in order')
	const idx = markdown.indexOf(bulletLine)
	assert.ok(idx > start && idx < end, 'restored bullet must sit under its original heading')
}

test('model retract receipt survives >50 activity rows and restores under original heading idempotently', () => {
	const ctx = makeCtx()
	try {
		const { fact, docPath, bullet } = seedFact(ctx.home, ctx.store, { key: '缓存后端', value: 'redis-7', section: '基础设施', nextSection: '网络设置' })
		const lifecycle = createMemoryLifecycle({ getStore: () => ctx.store, resolveHome: () => ctx.home, onMemoryRetired: (p) => ctx.retired.push(p) })

		const r = lifecycle.runAction({ action: 'retract_fact', ids: [fact.id], user_requested: true, reason: '测试模型撤回' })
		assert.equal(r.ok, true)
		assert.equal(r.affected, 1)
		const afterRetract = readMuseFile(docPath).content
		assert.equal(afterRetract.includes(bullet), false)
		assert.equal(ctx.store.getFactRetractUndo(fact.id)?.factId, fact.id)

		fillActivities(ctx.store, 60)
		const restored = lifecycle.restoreFact({ id: fact.id, restoreDocs: true })
		assert.equal(restored.ok, true)
		assert.equal(restored.docRestored, true)
		const afterRestore = readMuseFile(docPath).content
		assert.equal(afterRestore.split(bullet).length - 1, 1)
		assertUnderSection(afterRestore, '基础设施', bullet, '网络设置')
		assert.equal(restored.restoredDocs[0].label.length > 0, true)

		const again = lifecycle.restoreFact({ id: fact.id, restoreDocs: true })
		assert.equal(again.ok, true)
		assert.equal(again.docRestored, false)
		assert.equal(readMuseFile(docPath).content, afterRestore)
		assert.ok(ctx.store.getFactRetractUndo(fact.id), 'receipt stays after restore')
	} finally {
		ctx.close()
	}
})

test('panel fact-retract survives >50 activity rows and restores through panel fact-restore', async () => {
	const ctx = makeCtx()
	try {
		const { fact, docPath, bullet } = seedFact(ctx.home, ctx.store, { key: '面板密钥名', value: 'alpha-key', section: '密钥表', nextSection: '尾部' })
		const panel = makePanel(ctx.store, ctx.home)
		const retracted = await panelPost(panel, { op: 'fact-retract', id: fact.id, syncDocs: true })
		assert.equal(retracted.status, 200)
		assert.equal(retracted.body.docSynced, true)
		assert.equal(readMuseFile(docPath).content.includes(bullet), false)

		fillActivities(ctx.store, 60)
		const restored = await panelPost(panel, { op: 'fact-restore', id: fact.id, restoreDocs: true })
		assert.equal(restored.status, 200)
		assert.equal(restored.body.docRestored, true)
		assert.equal(readMuseFile(docPath).content.split(bullet).length - 1, 1)
		assertUnderSection(readMuseFile(docPath).content, '密钥表', bullet, '尾部')
	} finally {
		ctx.close()
	}
})

test('cross-entry: model tool retract_fact then panel fact-restore restores bullet and fact (temp home only)', async () => {
	const ctx = makeCtx()
	const prevDshHome = process.env.DSH_HOME
	process.env.DSH_HOME = ctx.home
	try {
		const { fact, docPath, bullet } = seedFact(ctx.home, ctx.store, { key: '跨入口超时', value: '9000', section: '运行时' , nextSection: '日志配置' })
		const tool = mountManageTool(ctx.store, ctx.home, ctx.retired)
		const ret = await tool.execute({ action: 'retract_fact', ids: [fact.id], user_requested: true }, { agent: { session: { id: 's1' } } })
		assert.equal(ret.ok, true)
		assert.equal(ret.affected, 1)
		assert.equal(readMuseFile(docPath).content.includes(bullet), false)

		fillActivities(ctx.store, 65)
		const panel = makePanel(ctx.store, ctx.home)
		const res = await panelPost(panel, { op: 'fact-restore', id: fact.id, restoreDocs: true })
		assert.equal(res.status, 200)
		assert.equal(res.body.ok, true)
		assert.equal(res.body.docRestored, true)
		const after = readMuseFile(docPath).content
		assert.equal(after.split(bullet).length - 1, 1)
		assertUnderSection(after, '运行时', bullet, '日志配置')
		const live = ctx.store.listFacts({ status: 'active', limit: 200 }).rows
		assert.ok(live.some((row) => row.id === fact.id))
	} finally {
		if (prevDshHome === undefined) delete process.env.DSH_HOME
		else process.env.DSH_HOME = prevDshHome
		ctx.close()
	}
})

test('panel retract module flow preserves manual edits, is idempotent, and syncDocs=false records empty docRemovals', () => {
	const ctx = makeCtx()
	try {
		const { fact, docPath, bullet } = seedFact(ctx.home, ctx.store, { key: '接口超时', value: '45s', section: '网关', nextSection: '鉴权' })
		const lifecycle = createMemoryLifecycle({ getStore: () => ctx.store, resolveHome: () => ctx.home })
		const ret = lifecycle.retractFact({ id: fact.id, syncDocs: true })
		assert.equal(ret.ok, true)
		assert.equal(ret.docSynced, true)
		assert.equal(readMuseFile(docPath).content.includes(bullet), false)

		const manual = readMuseFile(docPath).content + '\n- 手动新增：必须保留\n'
		writeMuseFile(docPath, manual)

		const r1 = lifecycle.restoreFact({ id: fact.id, restoreDocs: true })
		assert.equal(r1.docRestored, true)
		const once = readMuseFile(docPath).content
		assert.ok(once.includes('- 手动新增：必须保留'))
		assert.equal(once.split(bullet).length - 1, 1)
		assertUnderSection(once, '网关', bullet, '鉴权')

		const r2 = lifecycle.restoreFact({ id: fact.id, restoreDocs: true })
		assert.equal(r2.docRestored, false)
		assert.equal(readMuseFile(docPath).content, once)

		// syncDocs=false receipt must not restore bullets that were never removed.
		const rNoSync = lifecycle.retractFact({ id: fact.id, syncDocs: false })
		assert.equal(rNoSync.ok, true)
		assert.equal(rNoSync.docSynced, false)
		assert.deepEqual(ctx.store.getFactRetractUndo(fact.id).docRemovals, [])
		assert.ok(readMuseFile(docPath).content.includes(bullet), 'syncDocs=false keeps the bullet')
		const restoreNoSync = lifecycle.restoreFact({ id: fact.id, restoreDocs: true })
		assert.equal(restoreNoSync.docRestored, false)
		assert.equal(readMuseFile(docPath).content.split(bullet).length - 1, 1)
	} finally {
		ctx.close()
	}
})

test('model trash_raw yields undo handle and module/store undoForget restores the raw', async () => {
	const ctx = makeCtx()
	try {
		const rawId = ctx.store.insertRaw({ text: '待清理的测试原话 trash-me-unique', role: 'user' })
		const tool = mountManageTool(ctx.store, ctx.home, ctx.retired)
		const res = await tool.execute({ action: 'trash_raw', ids: [rawId], user_requested: true }, { agent: { session: { id: 's1' } } })
		assert.equal(res.ok, true)
		assert.equal(res.affected, 1)
		assert.equal(typeof res.handle, 'string')
		assert.ok(Array.isArray(res.handles) && res.handles.includes(res.handle))
		assert.equal(ctx.store.getRaw(rawId), null)

		const lifecycle = createMemoryLifecycle({ getStore: () => ctx.store, resolveHome: () => ctx.home })
		const undone = lifecycle.undoForget({ handle: res.handle })
		assert.equal(undone.ok, true)
		assert.ok(ctx.store.getRaw(rawId))

		// Also verify direct store.undoForget works on a fresh receipt handle.
		const trash2 = lifecycle.runAction({ action: 'trash_raw', ids: [rawId], user_requested: true })
		assert.equal(trash2.affected, 1)
		assert.ok(ctx.store.undoForget(trash2.handle))
		assert.ok(ctx.store.getRaw(rawId))
	} finally {
		ctx.close()
	}
})

test('purge_trash dry_run, purgeableIds/removedIds and receipt null lookup are consistent', () => {
	const ctx = makeCtx()
	try {
		const r1 = ctx.store.insertRaw({ text: '回收站条目一' , role: 'user' })
		const r2 = ctx.store.insertRaw({ text: '回收站条目二' , role: 'user' })
		ctx.store.softDeleteRaw(r1)
		ctx.store.softDeleteRaw(r2)
		assert.equal(ctx.store.getFactRetractUndo('missing-id-xyz'), null)
		assert.equal(ctx.store.getFactRetractUndo(r1), null)

		const dryStore = ctx.store.purgeDeletedRawsDetailed({ all: true, dryRun: true })
		assert.equal(dryStore.purgeable, 2)
		assert.deepEqual(new Set(dryStore.purgeableIds), new Set([r1, r2]))
		assert.equal(dryStore.removed, 0)
		assert.ok(ctx.store.getRaw(r1, { includeDeleted: true }))

		const lifecycle = createMemoryLifecycle({ getStore: () => ctx.store, resolveHome: () => ctx.home })
		const dryModel = lifecycle.runAction({ action: 'purge_trash', dry_run: true, user_requested: true })
		assert.equal(dryModel.dry_run, true)
		assert.ok(ctx.store.getRaw(r1, { includeDeleted: true }), 'model dry_run does not delete')

		const real = lifecycle.runAction({ action: 'purge_trash', user_requested: true })
		assert.equal(real.affected, 2)
		assert.equal(real.removed, 2)
		assert.equal(real.ids.length, real.removed)
		assert.equal(ctx.store.getRaw(r1, { includeDeleted: true }), null)

		const panelDry = lifecycle.runPanelOp('purge-trash', { dryRun: true, trashDays: 30, settingsBroken: false })
		assert.equal(panelDry.purgeable, 0)
	} finally {
		ctx.close()
	}
})
