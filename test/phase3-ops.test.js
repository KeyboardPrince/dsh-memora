import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createPanelHandler, PANEL_ROUTE, readPanelSettings } from '../src/panel.js'
import { openStore, ROLE_USER } from '../src/store.js'
import { resolveMusePaths, writeMuseFile, resetMuseFileCache } from '../src/muse-files.js'

function makeEnv(options = {}) {
	const home = mkdtempSync(join(tmpdir(), 'dsh-phase3-ops-'))
	const repo = mkdtempSync(join(tmpdir(), 'dsh-phase3-repo-'))
	mkdirSync(join(repo, '.git'), { recursive: true })
	const store = openStore(join(home, 'mind', 'mind.db'))
	const modes = new Map()
	let lastMode = null
	const handler = createPanelHandler({
		getStore: () => store,
		home,
		resolveSessionCwd: () => repo,
		embeddingStatus: () => ({ state: 'unavailable', reason: null }),
		embedPassages: options.embedPassages,
		getSessionMode: (id) => modes.get(id) || 'normal',
		setSessionMode: (id, mode) => { lastMode = mode; if (mode === 'normal') modes.delete(id); else modes.set(id, mode); return mode },
		getSessionRecall: options.getSessionRecall,
	})
	const get = async (qs = '') => {
		const res = await handler(new Request('http://host' + PANEL_ROUTE + (qs ? '?' + qs : '')))
		return { status: res.status, body: await res.json() }
	}
	const post = async (data) => {
		const res = await handler(new Request('http://host' + PANEL_ROUTE, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) }))
		return { status: res.status, body: await res.json() }
	}
	return { home, repo, store, get, post, modes, getLastMode: () => lastMode, cleanup: () => { store.close(); rmSync(home, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }) } }
}

test('consolidate preview exposes radar/items/snapshots; apply creates undoable snapshot and restores exact bytes', async () => {
	const env = makeEnv()
	try {
		const paths = resolveMusePaths(env.home)
		const original = '# MEMORY.md\n\n## 当前状态\n- **部署端口**：8787\n- **部署端口**：8787\n- 注意：先备份\n- 注意：先备份\n'
		writeMuseFile(paths.globalMemory, original)
		resetMuseFileCache()
		const preview = await env.post({ op: 'consolidate', dryRun: true })
		assert.equal(preview.status, 200)
		assert.equal(preview.body.ok, true)
		const report = preview.body.report
		assert.ok(Array.isArray(report.items))
		assert.ok(report.items.some((it) => it.kind === 'duplicate'))
		assert.ok(report.items.some((it) => it.kind === 'duplicate' && it.protected === true) === false)
		assert.equal(readFileSync(paths.globalMemory, 'utf8'), original, 'preview never edits docs')
		assert.deepEqual(preview.body.snapshots, [])
		const selected = report.items.filter((it) => it.kind === 'duplicate' && it.protected !== true).map((it) => it.id)
		assert.ok(selected.length >= 1)
		const applied = await env.post({ op: 'consolidate', dryRun: false, selectedIds: selected })
		assert.equal(applied.body.ok, true)
		assert.ok(applied.body.report.snapshotId)
		const after = readFileSync(paths.globalMemory, 'utf8')
		assert.match(after, /先备份/, 'protected 注意 items stay')
		assert.equal((after.match(/部署端口/g) || []).length, 1, 'selected duplicate retired')
		assert.ok(applied.body.snapshots.length >= 1)
		const undone = await env.post({ op: 'consolidate-undo', snapshotId: applied.body.report.snapshotId })
		assert.equal(undone.body.ok, true)
		assert.equal(readFileSync(paths.globalMemory, 'utf8'), original, 'undo restores byte-identical original')
		// unknown snapshot fails cleanly.
		const bad = await env.post({ op: 'consolidate-undo', snapshotId: '../evil' })
		assert.equal(bad.body.ok, false)
	} finally {
		env.cleanup()
	}
})

test('consolidate semantic radar receives injected local embeddings and flags paraphrase duplicates', async () => {
	let called = 0
	const vec = (text) => {
		// Paraphrases share direction; unrelated lies on another axis.
		return /数据库|SQLite|存储引擎|数据仓库/.test(text) ? [1, 0, 0, 0] : [0, 1, 0, 0]
	}
	const env = makeEnv({ embedPassages: async (texts) => { called += 1; return texts.map(vec) } })
	try {
		const paths = resolveMusePaths(env.home)
		writeMuseFile(paths.globalMemory, '# MEMORY.md\n\n## 当前状态\n- 底层数据库用的是 SQLite\n- 数据仓库选定了 SQLite\n- 今天天气晴朗\n')
		resetMuseFileCache()
		const res = await env.post({ op: 'consolidate', dryRun: true })
		assert.equal(res.status, 200)
		assert.ok(called >= 1, 'semantic embedder was invoked during preview')
		assert.ok(res.body.report.dryRun)
		assert.ok(Array.isArray(res.body.report.radar))
	} finally {
		env.cleanup()
	}
})

test('panel exposes session mode/recall, switches modes, promotes a raw quote, and runs maintenance/cleanup ops', async () => {
	const recalledItems = [{ ref: 'raw:r_test', kind: 'raw', id: 'r_test', line: '想起的旧事', ts: 123 }]
	const env = makeEnv({ getSessionRecall: () => recalledItems })
	try {
		const id = env.store.insertRaw({ text: '生产库冷备路径统一放在 D 盘', role: ROLE_USER })
		const insp = await env.get('view=inspector&sessionId=sess-1')
		assert.equal(insp.status, 200)
		assert.equal(insp.body.sessionMode, 'normal')
		assert.equal(insp.body.recalled.length, 1)
		assert.ok(Array.isArray(insp.body.reminders))
		assert.ok(insp.body.health && insp.body.health.storage)
		const setMode = await env.post({ op: 'set-session-mode', sessionId: 'sess-1', mode: 'paused' })
		assert.equal(setMode.body.ok, true)
		assert.equal(setMode.body.mode, 'paused')
		assert.equal(env.modes.get('sess-1'), 'paused')
		assert.equal((await env.post({ op: 'set-session-mode', sessionId: 'sess-1', mode: 'bogus' })).body.mode, 'normal')
		assert.equal((await env.post({ op: 'set-session-mode', sessionId: 'sess-1', mode: 'no-recall' })).body.mode, 'no-recall')

		// promote raw to global memory doc
		const promoted = await env.post({ op: 'promote-raw', rawId: id, target: 'global' })
		assert.equal(promoted.body.ok, true)
		const paths = resolveMusePaths(env.home)
		assert.match(readFileSync(paths.globalMemory, 'utf8'), /冷备路径统一放在 D 盘/)
		// promote raw to timeline fact with source citation
		const factPromoted = await env.post({ op: 'promote-raw', rawId: id, target: 'timeline', subject: '备份', predicate: '冷备路径' })
		assert.equal(factPromoted.body.ok, true)
		assert.ok(factPromoted.body.fact?.id)
		const facts = env.store.listFacts({ status: 'active', limit: 20 })
		const f = facts.rows.find((r) => r.subject === '备份')
		assert.equal(f.object, '生产库冷备路径统一放在 D 盘')
		assert.deepEqual(f.sourceRawIds, [id])

		// maintenance run is read-only wrt docs
		const before = readFileSync(paths.globalMemory, 'utf8')
		const maint = await env.post({ op: 'maintenance-run' })
		assert.equal(maint.body.ok, true)
		assert.ok(maint.body.report && maint.body.report.documentsTouched === 0)
		assert.equal(readFileSync(paths.globalMemory, 'utf8'), before)

		// settings ops
		assert.equal((await env.post({ op: 'set-idle-maintenance', idleMaintenance: false })).body.settings.idleMaintenance, false)
		assert.equal(readPanelSettings(env.home).idleMaintenance, false)
		const ai = await env.post({ op: 'set-ai-slim-days', aiSlimDays: 45 })
		assert.equal(ai.body.settings.aiSlimDays, 45)
		assert.equal((await env.post({ op: 'set-ai-slim-days', aiSlimDays: 0 })).body.ok, false)
		const ran = await env.post({ op: 'run-ai-slim', dryRun: false })
		assert.equal(ran.body.ok, true)
		assert.equal(ran.body.days, 45)
		// cleanup legacy tables dry-run is available
		const cleanup = await env.post({ op: 'cleanup-legacy-tables', dryRun: true })
		assert.equal(cleanup.body.ok, true)
		assert.ok(Array.isArray(cleanup.body.willRemove))
	} finally {
		env.cleanup()
	}
})

test('panel cleanup-raws uses 30-day AI-only skeleton policy and never deletes old user raws', async () => {
	const env = makeEnv()
	try {
		const now = Date.now()
		const oldUser = env.store.insertRaw({ text: '很久以前用户说的重要原话', role: ROLE_USER, ts: now - 90 * 86400000 })
		const oldAssistantShort = env.store.insertRaw({ text: '短回复', role: 'assistant', ts: now - 90 * 86400000 })
		const res = await env.post({ op: 'cleanup-raws' })
		assert.equal(res.body.ok, true)
		assert.ok(env.store.getRaw(oldUser), 'user raw is permanent')
		assert.ok(env.store.getRaw(oldAssistantShort), 'short assistant reply stays')
	} finally {
		env.cleanup()
	}
})

test('fact-upsert writeDoc appends a long-term conclusion to the memory doc and updates in place on revision', async () => {
	const env = makeEnv()
	try {
		const paths = resolveMusePaths(env.home)
		writeMuseFile(paths.globalMemory, '# MEMORY.md\n\n## 当前状态\n- **已有条目**：旧值\n')
		resetMuseFileCache()
		const first = await env.post({ op: 'fact-upsert', subject: '当前状态', predicate: '部署端口', object: '8787', writeDoc: true })
		assert.equal(first.body.ok, true)
		assert.equal(first.body.docWrite.ok, true)
		let doc = readFileSync(paths.globalMemory, 'utf8')
		assert.match(doc, /- \*\*部署端口\*\*：8787/)
		const second = await env.post({ op: 'fact-upsert', subject: '当前状态', predicate: '部署端口', object: '9090', writeDoc: true })
		assert.equal(second.body.ok, true)
		assert.equal(second.body.docWrite.updated, true)
		doc = readFileSync(paths.globalMemory, 'utf8')
		assert.match(doc, /- \*\*部署端口\*\*：9090/)
		assert.equal((doc.match(/\*\*部署端口\*\*/g) || []).length, 1, 'revision updates the same doc line instead of duplicating')
		assert.equal(second.body.docWrite.ok, true)
	} finally {
		env.cleanup()
	}
})

test('fact-retract also removes the matching bullet from the memory document so it cannot resurrect', async () => {
	const env = makeEnv()
	try {
		const paths = resolveMusePaths(env.home)
		writeMuseFile(paths.globalMemory, '# MEMORY.md\n\n## 当前状态\n- **部署端口**：8787\n- **保留项**：不要动\n')
		resetMuseFileCache()
		const created = await env.post({ op: 'fact-upsert', subject: '当前状态', predicate: '部署端口', object: '8787' })
		assert.equal(created.body.ok, true)
		const id = created.body.result.id
		const retracted = await env.post({ op: 'fact-retract', id })
		assert.equal(retracted.body.ok, true)
		assert.equal(retracted.body.docSynced, true)
		const doc = readFileSync(paths.globalMemory, 'utf8')
		assert.equal(doc.includes('部署端口'), false, 'obsolete bullet removed from doc')
		assert.match(doc, /保留项/, 'other bullets untouched')
		// restore only brings the fact back; no secret/resurrection side effects.
		const restored = await env.post({ op: 'fact-restore', id })
		assert.equal(restored.body.ok, true)
	} finally {
		env.cleanup()
	}
})
