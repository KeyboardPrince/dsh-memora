import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { createPanelHandler, PANEL_ROUTE } from '../src/panel.js'
import { compareCold, consolidateMemory, extractBlockDateMs, parseSectionBlocks } from '../src/consolidate.js'
import { openDatabase } from '../src/db.js'
import { BUDGET_REMINDER_RATIO, computeHealthReminders, syncDocumentLedger } from '../src/maintenance.js'
import { resetMuseFileCache, resolveMusePaths, resolveTopicLocation, resolveWorkspaceMemoryLocation, writeMuseFile } from '../src/muse-files.js'
import { scopeKeyForPath } from '../src/scope.js'
import { openStore, ROLE_USER } from '../src/store.js'

function makeEnv(options = {}) {
	const home = mkdtempSync(join(tmpdir(), 'dsh-audit-'))
	const repo = options.noRepo === true ? null : mkdtempSync(join(tmpdir(), 'dsh-audit-repo-'))
	if (repo) mkdirSync(join(repo, '.git'), { recursive: true })
	const store = openStore(join(home, 'mind', 'mind.db'))
	let identitySaves = 0
	const handler = createPanelHandler({
		getStore: () => store,
		home,
		resolveSessionCwd: () => repo || '',
		embeddingStatus: () => ({ state: 'unavailable', reason: null }),
		embedPassages: options.embedPassages,
		onIdentitySaved: () => { identitySaves += 1 },
		openExternalDir: options.openExternalDir,
	})
	const get = async (qs = '') => {
		const res = await handler(new Request('http://host' + PANEL_ROUTE + (qs ? '?' + qs : '')))
		return { status: res.status, body: await res.json() }
	}
	const post = async (data) => {
		const res = await handler(new Request('http://host' + PANEL_ROUTE, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) }))
		return { status: res.status, body: await res.json() }
	}
	return {
		home,
		repo,
		store,
		get,
		post,
		identitySaves: () => identitySaves,
		cleanup: () => {
			store.close()
			rmSync(home, { recursive: true, force: true })
			if (repo) rmSync(repo, { recursive: true, force: true })
		},
	}
}

test('audit fix 1: semantic duplicate selected in preview is actually applied on execution', async () => {
	let embedCalls = 0
	const embedPassages = async (texts) => {
		embedCalls += 1
		return texts.map((text) => (/阿波罗|月面着陆/.test(text) ? [1, 0, 0, 0] : [0, 1, 0, 0]))
	}
	const env = makeEnv({ embedPassages })
	try {
		const paths = resolveMusePaths(env.home)
		writeMuseFile(paths.globalMemory, '# 全体记忆\n\n## 当前状态\n- 阿波罗计划使用火箭\n- 月面着陆依赖运载工具\n- 今天天气晴朗\n')
		resetMuseFileCache()
		const dry = await env.post({ op: 'consolidate', dryRun: true })
		assert.equal(dry.status, 200)
		assert.equal(dry.body.ok, true)
		const item = dry.body.report.items.find((it) => it.kind === 'duplicate' && /阿波罗|月面着陆/.test(it.oldLine + it.keptLine))
		assert.ok(item, 'semantic preview produced a duplicate candidate')
		assert.equal(item.id.length > 0, true)
		const callsBeforeApply = embedCalls
		const applied = await env.post({ op: 'consolidate', dryRun: false, selectedIds: [item.id] })
		assert.equal(applied.body.ok, true)
		assert.ok(embedCalls > callsBeforeApply, 'execution still uses the semantic embedder')
		const after = readFileSync(paths.globalMemory, 'utf8')
		assert.equal(after.includes('阿波罗计划使用火箭'), false, 'selected semantic duplicate was really removed')
		assert.match(after, /月面着陆依赖运载工具/)
		assert.equal(applied.body.report.deduplicated, 1)
		assert.ok(applied.body.report.snapshotId)
	} finally {
		env.cleanup()
	}
})

test('audit fix 2: fact-retract removes dated block with children; writeDoc updates the right section and keeps pins', async () => {
	const env = makeEnv()
	try {
		const paths = resolveMusePaths(env.home)
		writeMuseFile(paths.globalMemory, [
			'# 全体记忆',
			'',
			'## 当前状态',
			'- **包管理器（2026-12-14）**：pnpm',
			'  - 团队约定：锁文件必须提交',
			'  - 升级前先看变更日志',
			'- **保留项**：不要动',
			'',
		].join('\n'))
		resetMuseFileCache()
		const created = await env.post({ op: 'fact-upsert', subject: '当前状态', predicate: '包管理器', object: 'pnpm' })
		assert.equal(created.body.ok, true)
		const retracted = await env.post({ op: 'fact-retract', id: created.body.result.id })
		assert.equal(retracted.body.ok, true)
		assert.equal(retracted.body.docSynced, true)
		let doc = readFileSync(paths.globalMemory, 'utf8')
		assert.equal(doc.includes('包管理器'), false)
		assert.equal(doc.includes('团队约定'), false, 'indented child line removed with the block')
		assert.equal(doc.includes('升级前先看变更日志'), false)
		assert.match(doc, /保留项/)
		syncDocumentLedger({ home: env.home, store: env.store })
		const activeAfterSync = env.store.listFacts({ status: 'active', limit: 50 }).rows
		assert.equal(activeAfterSync.some((f) => f.predicate === '包管理器'), false, 'ledger sync does not resurrect the retracted fact')

		writeMuseFile(paths.globalMemory, [
			'# 全体记忆',
			'',
			'## 当前状态',
			'- 📌 **部署端口**：8787',
			'  - 线上 env 文件同步修改',
			'- **包管理器（2026-12-14）**：pnpm',
			'',
			'## 偏好',
			'- **部署端口**：9999',
			'- [pin] **数据库（2026-12-14）**：PostgreSQL',
			'',
		].join('\n'))
		resetMuseFileCache()
		const up1 = await env.post({ op: 'fact-upsert', subject: '当前状态', predicate: '部署端口', object: '9090', writeDoc: true })
		assert.equal(up1.body.ok, true)
		assert.equal(up1.body.docWrite.ok, true)
		assert.equal(up1.body.docWrite.updated, true)
		doc = readFileSync(paths.globalMemory, 'utf8')
		assert.match(doc, /- 📌 \*\*部署端口\*\*：9090/)
		assert.match(doc, /线上 env 文件同步修改/, 'indented child lines are preserved')
		assert.match(doc, /## 偏好[\s\S]*- \*\*部署端口\*\*：9999/, 'another section with the same predicate is untouched')
		assert.equal((doc.match(/\*\*部署端口\*\*/g) || []).length, 2)
		const up2 = await env.post({ op: 'fact-upsert', subject: '偏好', predicate: '数据库', object: 'SQLite', writeDoc: true })
		assert.equal(up2.body.ok, true)
		assert.equal(up2.body.docWrite.updated, true)
		doc = readFileSync(paths.globalMemory, 'utf8')
		assert.match(doc, /- \[pin\] \*\*数据库\*\*：SQLite/)
		assert.equal((doc.match(/\*\*数据库/g) || []).length, 1)
	} finally {
		env.cleanup()
	}
})

test('audit fix 3: v7 migration vacuums and truncates WAL; cleanupLegacyTables reclaims freelist without legacy tables', () => {
	const dir = mkdtempSync(join(tmpdir(), 'dsh-audit-migrate-'))
	const dbPath = join(dir, 'mind.db')
	try {
		const seed = openStore(dbPath)
		try {
			const insert = seed.db.prepare('INSERT INTO raw (id, text, ts, scope_kind, scope_key, role) VALUES (?, ?, ?, ?, ?, ?)')
			const big = '迁移压缩测试正文。'.repeat(160)
			for (let i = 0; i < 420; i += 1) insert.run('r_big_' + i, big, 1000 + i, 'person', '', 'user')
			seed.db.exec('DELETE FROM raw')
			seed.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
			seed.db.exec('PRAGMA user_version = 6')
		} finally {
			seed.close()
		}
		const before = statSync(dbPath).size
		const upgraded = openDatabase(dbPath)
		try {
			assert.equal(upgraded.prepare('PRAGMA user_version').get().user_version, 7)
			assert.equal(Number(upgraded.prepare('PRAGMA freelist_count').get().freelist_count), 0, 'freelist emptied by VACUUM')
		} finally {
			upgraded.close()
		}
		const after = statSync(dbPath).size
		assert.ok(before > 500_000, 'seed database was large: ' + before)
		assert.ok(after < before * 0.5, 'VACUUM shrinks the migrated file: ' + before + ' -> ' + after)
		const walPath = dbPath + '-wal'
		assert.ok(!existsSync(walPath) || statSync(walPath).size < 32_768, 'WAL was truncated')
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}

	const dir2 = mkdtempSync(join(tmpdir(), 'dsh-audit-freelist-'))
	const path2 = join(dir2, 'mind.db')
	const store = openStore(path2)
	try {
		const insert = store.db.prepare('INSERT INTO raw (id, text, ts, scope_kind, scope_key, role) VALUES (?, ?, ?, ?, ?, ?)')
		const big = '大扫除空闲页回收测试。'.repeat(120)
		for (let i = 0; i < 320; i += 1) insert.run('r_free_' + i, big, 2000 + i, 'person', '', 'user')
		store.db.exec('DELETE FROM raw')
		store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
		const dry = store.cleanupLegacyTables({ dryRun: true })
		assert.deepEqual(dry.tables, [])
		assert.equal(dry.freelistBytes > 0, true, 'dry-run reports reclaimable freelist bytes')
		assert.equal(dry.reclaimableBytes > 0, true)
		const before = statSync(path2).size
		const result = store.cleanupLegacyTables({ dryRun: false })
		assert.equal(result.ok, true)
		assert.deepEqual(result.removed, [])
		assert.equal(result.backupPath, null)
		assert.equal(result.reclaimedBytes > 0, true, 'reclaimedBytes reports real compaction')
		assert.ok(result.bytesAfter < result.bytesBefore)
		assert.ok(statSync(path2).size < before, 'file on disk shrinks')
		assert.equal(Number(store.db.prepare('PRAGMA freelist_count').get().freelist_count), 0)
	} finally {
		store.close()
		rmSync(dir2, { recursive: true, force: true })
	}
})

test('audit fix 4+5+8: JSON import takes a restorable snapshot, syncs ledger, and undo restores docs/identity/ledger', async () => {
	const env = makeEnv()
	try {
		const paths = resolveMusePaths(env.home)
		const originalGlobal = '# 全体记忆\n\n## 当前状态\n- **数据库**：PostgreSQL\n'
		const originalIdentity = '# IDENTITY\n- **Name**: 原来的名字\n'
		const originalSoul = '# 核心原则\n原来的原则。\n'
		writeMuseFile(paths.globalMemory, originalGlobal)
		writeMuseFile(paths.identity, originalIdentity)
		writeMuseFile(paths.soul, originalSoul)
		resetMuseFileCache()
		syncDocumentLedger({ home: env.home, store: env.store })
		assert.equal(env.store.listFacts({ status: 'active', limit: 20 }).rows.some((f) => f.object === 'PostgreSQL'), true)
		env.identitySaves()
		const data = {
			version: 2,
			documents: {
				identity: '# IDENTITY\n- **Name**: 导入的新名字\n',
				soul: '# 核心原则\n导入的新原则。\n',
				globalMemory: '# 全体记忆\n\n## 当前状态\n- **数据库**：SQLite\n',
				workspaces: [{ scopeKey: 'abcdef123456', workspaceName: 'imported', content: '# 本项目记忆\n- **部署端口**：8787\n' }],
			},
		}
		const res = await env.post({ op: 'import-json', data })
		assert.equal(res.status, 200)
		assert.equal(res.body.ok, true)
		assert.match(res.body.snapshotId, /^consolidate-\d+-[a-z0-9]+$/i)
		assert.match(readFileSync(paths.globalMemory, 'utf8'), /SQLite/)
		assert.equal(env.store.listFacts({ status: 'active', limit: 20 }).rows.some((f) => f.object === 'SQLite'), true, 'import syncs timeline facts')
		const snapPath = join(env.home, 'mind', 'snapshots', res.body.snapshotId + '.json')
		assert.equal(existsSync(snapPath), true)
		const snap = JSON.parse(readFileSync(snapPath, 'utf8'))
		assert.equal(snap.meta.kind, 'import-json')
		const globalPre = snap.files.find((f) => f.path === paths.globalMemory)
		assert.ok(globalPre && globalPre.existed === true && globalPre.content === originalGlobal)
		const wsLoc = resolveWorkspaceMemoryLocation(env.home, { scopeKey: 'abcdef123456' })
		const wsPre = snap.files.find((f) => f.path === wsLoc.path)
		assert.ok(wsPre && wsPre.existed === false)
		const savesAfterImport = env.identitySaves()
		const undone = await env.post({ op: 'consolidate-undo', snapshotId: res.body.snapshotId })
		assert.equal(undone.status, 200)
		assert.equal(undone.body.ok, true)
		assert.equal(readFileSync(paths.globalMemory, 'utf8'), originalGlobal)
		assert.equal(readFileSync(paths.identity, 'utf8'), originalIdentity)
		assert.equal(readFileSync(paths.soul, 'utf8'), originalSoul)
		assert.equal(existsSync(wsLoc.path), false, 'newly created imported workspace file is removed on undo')
		assert.ok(env.identitySaves() > savesAfterImport, 'identity cache is refreshed on undo of IDENTITY/SOUL')
		const activeAfterUndo = env.store.listFacts({ status: 'active', limit: 30 }).rows
		assert.equal(activeAfterUndo.some((f) => f.object === 'PostgreSQL'), true, 'timeline reflects restored document')
		assert.equal(activeAfterUndo.some((f) => f.object === 'SQLite'), false)
	} finally {
		env.cleanup()
	}

	const envFail = makeEnv()
	try {
		const paths = resolveMusePaths(envFail.home)
		const original = '# 全体记忆\n\n原来的内容。\n'
		writeMuseFile(paths.globalMemory, original)
		resetMuseFileCache()
		writeFileSync(join(envFail.home, 'mind', 'snapshots'), 'blocker', 'utf8')
		const res = await envFail.post({ op: 'import-json', data: { documents: { globalMemory: '# 全体记忆\n\n导入的新内容。\n' } } })
		assert.equal(res.body.ok, false)
		assert.equal(res.body.code, 'snapshot_failed')
		assert.equal(readFileSync(paths.globalMemory, 'utf8'), original, 'snapshot failure aborts before any write')
		assert.equal(envFail.identitySaves(), 0)
	} finally {
		envFail.cleanup()
	}
})

test('audit fix 6: consolidate reports retired raw count and can move them to recycle bin on apply', async () => {
	const env = makeEnv()
	try {
		const retiredId = env.store.insertRaw({ text: '已标为过时的旧原话', role: ROLE_USER })
		const activeId = env.store.insertRaw({ text: '仍在使用的原话', role: ROLE_USER })
		assert.equal(env.store.retireRaw(retiredId), true)
		const dry = await env.post({ op: 'consolidate', dryRun: true })
		assert.equal(dry.body.ok, true)
		assert.equal(dry.body.report.retiredRawCount, 1)
		assert.equal(dry.body.report.trashedRetiredRaws, 0)
		let row = env.store.db.prepare('SELECT deleted_at, retired_at FROM raw WHERE id = ?').get(retiredId)
		assert.equal(row.deleted_at, null, 'dry-run does not modify raws')
		assert.notEqual(row.retired_at, null)
		const withoutFlag = await env.post({ op: 'consolidate', dryRun: false })
		assert.equal(withoutFlag.body.report.retiredRawCount, 1)
		assert.equal(withoutFlag.body.report.trashedRetiredRaws, 0)
		row = env.store.db.prepare('SELECT deleted_at FROM raw WHERE id = ?').get(retiredId)
		assert.equal(row.deleted_at, null, 'flag absent leaves retired raws untouched')
		const trashed = await env.post({ op: 'consolidate', dryRun: false, trashRetiredRaws: true })
		assert.equal(trashed.body.ok, true)
		assert.equal(trashed.body.report.trashedRetiredRaws, 1)
		row = env.store.db.prepare('SELECT deleted_at, retired_at FROM raw WHERE id = ?').get(retiredId)
		assert.notEqual(row.deleted_at, null, 'retired raw moved to recycle bin')
		assert.notEqual(row.retired_at, null)
		const activeRow = env.store.db.prepare('SELECT deleted_at, retired_at FROM raw WHERE id = ?').get(activeId)
		assert.equal(activeRow.deleted_at, null)
		assert.equal(activeRow.retired_at, null)
		assert.equal(env.store.restoreRaw(retiredId), true, 'trashed raw is restorable')
		row = env.store.db.prepare('SELECT deleted_at FROM raw WHERE id = ?').get(retiredId)
		assert.equal(row.deleted_at, null)
	} finally {
		env.cleanup()
	}
})

test('audit fix 7: open-data-dir ignores client paths and opens only the backend mind root', async () => {
	const opened = []
	const env = makeEnv({ openExternalDir: async (dir) => { opened.push(dir) } })
	try {
		const expected = resolveMusePaths(env.home).root
		const res = await env.post({
			op: 'open-data-dir',
			path: 'C:\\\\Windows\\\\System32',
			dir: '../outside',
			home: '/tmp/attacker',
		})
		assert.equal(res.status, 200)
		assert.equal(res.body.ok, true)
		assert.equal(res.body.path, expected)
		assert.deepEqual(opened, [expected])
		assert.equal(existsSync(expected), true)
	} finally {
		env.cleanup()
	}
	const failing = makeEnv({ openExternalDir: async () => { throw new Error('explorer unavailable') } })
	try {
		const res = await failing.post({ op: 'open-data-dir', path: 'C:\\evil' })
		assert.equal(res.body.ok, false)
		assert.match(res.body.error, /explorer unavailable/)
	} finally {
		failing.cleanup()
	}
})

test('audit fix 9: compareCold archives earlier undated same-size entries first', () => {
	const base = { sectionIndex: 1, blockIndex: 3, position: 9, chars: 12, dateMs: Number.POSITIVE_INFINITY }
	const earlier = { ...base, position: 2 }
	assert.ok(compareCold(earlier, base) < 0, 'smaller position (higher up) is colder')
	assert.ok(compareCold(base, earlier) > 0)
	const earlierBlock = { ...base, position: 5, blockIndex: 1 }
	const laterBlock = { ...base, position: 5, blockIndex: 4 }
	assert.ok(compareCold(earlierBlock, laterBlock) < 0)
	const earlierSection = { ...base, position: 5, blockIndex: 2, sectionIndex: 0 }
	const laterSection = { ...base, position: 5, blockIndex: 2, sectionIndex: 2 }
	assert.ok(compareCold(earlierSection, laterSection) < 0)
	const olderDated = { ...base, position: 30, dateMs: Date.UTC(2020, 0, 1) }
	assert.ok(compareCold(olderDated, earlier) < 0, 'explicit older dates stay first')
})

test('audit fix 10: quick-note and promote-raw honor explicit/raw workspace scopeKey over the current project', async () => {
	const env = makeEnv()
	const tmpDirs = []
	const keyFor = () => {
		const dir = mkdtempSync(join(tmpdir(), 'dsh-audit-key-'))
		tmpDirs.push(dir)
		return scopeKeyForPath(dir)
	}
	try {
		const currentKey = scopeKeyForPath(env.repo)
		const targetKey = keyFor()
		const rawKey = keyFor()
		const wsFile = (key) => resolveWorkspaceMemoryLocation(env.home, { scopeKey: key }).path
		const currentFile = wsFile(currentKey)
		const quick = await env.post({ op: 'quick-note', target: 'workspace', scopeKey: targetKey, text: '写给另一个项目的速记' })
		assert.equal(quick.status, 200)
		assert.equal(quick.body.ok, true)
		assert.match(readFileSync(wsFile(targetKey), 'utf8'), /写给另一个项目的速记/)
		assert.equal(existsSync(currentFile) ? readFileSync(currentFile, 'utf8').includes('写给另一个项目的速记') : false, false, 'current project untouched')
		const badQuick = await env.post({ op: 'quick-note', target: 'workspace', scopeKey: '../../evil', text: 'x' })
		assert.equal(badQuick.status, 400)
		assert.equal(badQuick.body.code, 'invalid_scope')

		const raw1 = env.store.insertRaw({ text: '从原话收进指定项目', role: ROLE_USER })
		const promoted = await env.post({ op: 'promote-raw', rawId: raw1, target: 'workspace', scopeKey: targetKey, text: '从原话收进指定项目' })
		assert.equal(promoted.body.ok, true)
		assert.match(readFileSync(wsFile(targetKey), 'utf8'), /从原话收进指定项目/)
		const lastActivity = env.store.listActivity({ limit: 5 }).find((a) => a.kind === 'quick_note' || a.kind === 'doc_write' || String(a.title || '').includes('从原话收进'))
		assert.ok(lastActivity)
		assert.equal(lastActivity.target, 'ws:' + targetKey)

		const raw2 = env.store.insertRaw({ text: '原话自己归属的项目', role: ROLE_USER, scopeKind: 'project', scopeKey: rawKey })
		const promotedRawScope = await env.post({ op: 'promote-raw', rawId: raw2, target: 'workspace', text: '原话自己归属的项目' })
		assert.equal(promotedRawScope.body.ok, true)
		assert.match(readFileSync(wsFile(rawKey), 'utf8'), /原话自己归属的项目/)
		assert.equal(existsSync(currentFile) ? readFileSync(currentFile, 'utf8').includes('原话自己归属的项目') : false, false, 'raw scopeKey beats current project')
		const badPromote = await env.post({ op: 'promote-raw', rawId: raw1, target: 'workspace', scopeKey: '../../evil' })
		assert.equal(badPromote.status, 400)
		assert.equal(badPromote.body.code, 'invalid_scope')
	} finally {
		env.cleanup()
		for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true })
	}
})

test('shard fix 1: oversized project 当前状态 archives 2026-12-14 cold entries to topics/历史状态.md while keeping 2026-12-15 fresh entries', () => {
	const env = makeEnv()
	try {
		const scopeKey = scopeKeyForPath(env.repo)
		const loc = resolveWorkspaceMemoryLocation(env.home, { scopeKey, workspaceName: 'demo-project' })
		const oldLines = Array.from({ length: 16 }, (_, i) =>
			`- **旧里程碑_${i}_${i * 13 + 5}（2026-12-14 三个提交）**：旧状态_${i + 100} 启用参数 alpha_${i} 与 beta_${i * 3}，完成第 ${i + 1} 轮灰度校验与回滚演练。`,
		)
		const freshLines = Array.from({ length: 4 }, (_, i) =>
			`- **新里程碑_${i}_${i * 17 + 3}（2026-12-15 晚，本地 main=abc_${i}）**：最新状态_${i + 300} 启用参数 gamma_${i} 与 delta_${i * 3}，完成第 ${i + 1} 轮发布与验证。`,
		)
		const before = ['# 本项目记忆', '', '## 当前状态', ...oldLines, ...freshLines, ''].join('\n')
		assert.ok(Array.from(before).length > 2000 * 0.85)
		writeMuseFile(loc.path, before)
		resetMuseFileCache()
		const report = consolidateMemory({ home: env.home, store: env.store, scopeKey, now: Date.UTC(2026, 11, 15, 12) })
		assert.equal(report.workspaces.length, 1)
		assert.equal(report.workspaces[0].budget, 2000)
		assert.ok(report.shardedTopics.includes('历史状态'))
		const wsReport = report.workspaces[0]
		assert.ok(wsReport.shardPreviews.some((s) => s.slug === '历史状态' && s.heading === '当前状态'))
		const topicLoc = resolveTopicLocation(env.home, { scopeKey, topic: '历史状态' })
		const topic = readFileSync(topicLoc.path, 'utf8')
		assert.match(topic, /^# 历史状态/)
		const movedOld = wsReport.moves.find((m) => /旧里程碑_/.test(m.text))
		assert.ok(movedOld, 'an old dated entry is archived')
		assert.match(movedOld.text, /（2026-12-14 三个提交）/)
		assert.equal(wsReport.moves.some((m) => /新里程碑_/.test(m.text)), false, 'fresh entries are not archived')
		const movedKey = /旧里程碑_\d+_\d+/.exec(movedOld.text)[0]
		assert.ok(topic.includes(movedKey))
		const after = readFileSync(loc.path, 'utf8')
		assert.equal(after.includes(movedKey), false, 'old dated entry moved out of main')
		for (const line of freshLines) assert.ok(after.includes(line), 'fresh dated entry stays in main: ' + line.slice(0, 22))
		assert.match(after, /## 当前状态/)
		assert.match(after, /\[topics\/历史状态\.md\]\(topics\/历史状态\.md\)/)
		assert.ok(Array.from(after).length <= 2000, 'main document drops back under its workspace budget')
		assert.ok(Array.from(after).length < Array.from(before).length)
	} finally {
		env.cleanup()
	}
})

test('shard fix 1: with only today-dated fresh entries and undated old entries, undated entries archive first and today stays', () => {
	const env = makeEnv()
	try {
		const paths = resolveMusePaths(env.home)
		const uq = (i) => Array.from({ length: 8 }, (_, k) => 'uq' + (i * 10 + k) + 'x' + ((i + 1) * (k + 3))).join(' ')
		const undatedLines = Array.from({ length: 20 }, (_, i) =>
			`- **无日期旧记录_${i}_${i * 11 + 7}**：早先状况_${i + 50} 启用参数 old_${i} 与 prev_${i * 3}，完成第 ${i + 1} 轮历史归档与回归演练，覆盖构建验证、索引重建、快照回滚、账本同步与跨工作区检查等详细记录。${uq(i)}`,
		)
		const todayLines = Array.from({ length: 8 }, (_, i) =>
			`- **今日记录_${i}_${i * 7 + 5}（2026-12-15 晚，本地 main=abc_${i}）**：当前状态_${i + 200} 启用参数 now_${i} 与 next_${i * 3}，完成第 ${i + 1} 轮发布与校验，覆盖回归测试、评估脚本、基准测试、界面检查与文档同步等详细记录。${uq(i + 50)}`,
		)
		const before = ['# 全体记忆', '', '## 当前状态', ...undatedLines, ...todayLines, ''].join('\n')
		assert.ok(Array.from(before).length > 3000 * 0.85)
		writeMuseFile(paths.globalMemory, before)
		resetMuseFileCache()
		const report = consolidateMemory({ home: env.home, store: env.store, now: Date.UTC(2026, 11, 15, 12) })
		assert.equal(report.deduplicated, 0, 'fixture entries are distinct; only sharding should act')
		assert.ok(report.shardedTopics.includes('历史状态'))
		const topic = readFileSync(join(paths.root, 'topics', '历史状态.md'), 'utf8')
		const movedUndated = report.moves.find((m) => /无日期旧记录_/.test(m.text))
		assert.ok(movedUndated, 'an undated old entry is archived first')
		const movedUndatedKey = /无日期旧记录_\d+_\d+/.exec(movedUndated.text)[0]
		assert.ok(topic.includes(movedUndatedKey))
		assert.equal(topic.includes('今日记录_0_5'), false, 'fresh today entries are not archived ahead of undated old ones')
		const after = readFileSync(paths.globalMemory, 'utf8')
		assert.equal(after.includes(movedUndatedKey), false, 'undated old entry archived first')
		for (const line of todayLines) assert.ok(after.includes(line), 'today-dated entry stays in main: ' + line.slice(0, 20))
		assert.ok(Array.from(after).length <= 3000)
		// Cold/neutral/hot ordering and soft-core tier priority.
		const base = { tier: 0, chars: 10, position: 1, blockIndex: 1, sectionIndex: 1 }
		const oldDated = { ...base, dateMs: Date.UTC(2026, 11, 14), freshDate: false }
		const undated = { ...base, dateMs: Number.POSITIVE_INFINITY }
		const freshToday = { ...base, dateMs: Date.UTC(2026, 11, 15), freshDate: true }
		assert.ok(compareCold(oldDated, undated) < 0, 'old dated bucket 0 before neutral undated bucket 1')
		assert.ok(compareCold(undated, freshToday) < 0, 'neutral undated bucket 1 before fresh bucket 2')
		assert.ok(compareCold(freshToday, undated) > 0)
		const softCore = { ...undated, tier: 1 }
		assert.ok(compareCold(undated, softCore) < 0, 'normal section tier 0 always before soft-core 当前状态 tier 1')
		assert.ok(compareCold(softCore, undated) > 0)
	} finally {
		env.cleanup()
	}
})

test('reminder fix 2: budget reminders trigger only at >=85% and sort by over-budget ratio descending', () => {
	const home = mkdtempSync(join(tmpdir(), 'dsh-audit-reminders-'))
	try {
		assert.equal(BUDGET_REMINDER_RATIO, 0.85)
		const paths = resolveMusePaths(home)
		const exact = (prefix, total) => prefix + '甲'.repeat(total - Array.from(prefix).length)
		const wsHigh = resolveWorkspaceMemoryLocation(home, { scopeKey: 'aaaaaaaaaaaa', workspaceName: 'high' })
		const wsMid = resolveWorkspaceMemoryLocation(home, { scopeKey: 'bbbbbbbbbbbb', workspaceName: 'mid' })
		writeMuseFile(paths.globalMemory, exact('# 全体记忆\n', 2520)) // 84% of 3000
		writeMuseFile(wsHigh.path, exact('# 项目A\n', 1900)) // 95% of 2000
		writeMuseFile(wsMid.path, exact('# 项目B\n', 1800)) // 90% of 2000
		resetMuseFileCache()
		let result = computeHealthReminders({ home, store: null })
		assert.equal(result.reminders.length, 2, '80-84% never triggers a reminder')
		assert.equal(result.reminders.some((r) => r.id === 'budget:person:person'), false)
		assert.deepEqual(result.reminders.map((r) => r.ratio), [0.95, 0.9])
		assert.deepEqual(result.reminders.map((r) => r.label), ['high', 'mid'])

		writeMuseFile(paths.globalMemory, exact('# 全体记忆\n', 2550)) // exactly 85%
		resetMuseFileCache()
		result = computeHealthReminders({ home, store: null })
		assert.equal(result.reminders.length, 3, '>=85% triggers')
		assert.deepEqual(result.reminders.map((r) => r.ratio), [0.95, 0.9, 0.85])
	} finally {
		rmSync(home, { recursive: true, force: true })
	}
})

test('shard fix 1: extractBlockDateMs handles explained parentheses, all date formats, and picks the latest date', () => {
	const firstBlock = (lines) => parseSectionBlocks(lines)[0]
	assert.equal(extractBlockDateMs(firstBlock(['- **条目（2026-12-15 晚，本地 main=abc）**：内容'])), Date.UTC(2026, 11, 15))
	assert.equal(extractBlockDateMs(firstBlock(['- **条目（2026-12-14 三个提交）**：内容'])), Date.UTC(2026, 11, 14))
	assert.equal(extractBlockDateMs(firstBlock(['- 发布记录 2026-12-14 22:41 已推送'])), Date.UTC(2026, 11, 14))
	assert.equal(extractBlockDateMs(firstBlock(['- 记录 2026/12/11'])), Date.UTC(2026, 11, 11))
	assert.equal(extractBlockDateMs(firstBlock(['- 记录 2026年12月09日'])), Date.UTC(2026, 11, 9))
	assert.equal(extractBlockDateMs(firstBlock(['- **条目（2026-12-14 三个提交）**：后来 2026-12-15 复验'])), Date.UTC(2026, 11, 15), 'latest date within the entry wins')
	assert.equal(extractBlockDateMs(firstBlock(['- 主行 2026-12-14', '  - 子项 2026-12-16'])), Date.UTC(2026, 11, 16), 'child text dates participate in latest-date selection')
	assert.equal(extractBlockDateMs(firstBlock(['- 没有任何日期的条目'])), Number.POSITIVE_INFINITY)
})
