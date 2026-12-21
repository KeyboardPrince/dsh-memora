import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { resolveMemoryBudget, validateConfig } from '../src/config.js'
import { consolidateMemory } from '../src/consolidate.js'
import { computeHealthReminders, runIdleMaintenance } from '../src/maintenance.js'
import { resolveMusePaths, resolveWorkspaceMemoryLocation } from '../src/muse-files.js'
import { createModelToolRegistrations } from '../src/host-tools.js'
import { museGlobalMemoryTool, museWorkspaceMemoryTool, recordDocWrite, writeModeSubtitle } from '../src/muse-tools.js'
import { createPanelHandler } from '../src/panel.js'
import { SCOPE_PERSON, SCOPE_PROJECT } from '../src/scope.js'
import { openStore } from '../src/store.js'

function makeTempHome() {
	return mkdtempSync(join(tmpdir(), 'dsh-memora-l0-p2-'))
}

test('validateConfig accepts optional budget overrides and rejects unknown or invalid keys', () => {
	assert.deepEqual(validateConfig(undefined), { value: {} })
	assert.deepEqual(validateConfig({}), { value: {} })
	assert.ok(validateConfig({ unknownKey: 1 }).issues?.length > 0)
	assert.ok(validateConfig({ globalMemoryMaxChars: 0 }).issues?.length > 0)
	assert.ok(validateConfig({ globalMemoryMaxChars: -1 }).issues?.length > 0)
	assert.ok(validateConfig({ workspaceMemoryMaxChars: 'abc' }).issues?.length > 0)
	assert.ok(validateConfig({ workspaceMemoryMaxChars: 100 }).issues?.length > 0)
	assert.ok(validateConfig({ workspaceMemoryMaxChars: 2000.5 }).issues?.length > 0)
	assert.ok(validateConfig({ workspaceMemoryMaxCharsByKey: { badkey: 2500 } }).issues?.length > 0)
	assert.ok(validateConfig({ workspaceMemoryMaxCharsByKey: { ea5a0c9c37ea: 150 } }).issues?.length > 0)

	const valid = validateConfig({
		globalMemoryMaxChars: 3200,
		workspaceMemoryMaxChars: 2100,
		workspaceMemoryMaxCharsByKey: { ea5a0c9c37ea: 2500 },
	})
	assert.deepEqual(valid, {
		value: {
			globalMemoryMaxChars: 3200,
			workspaceMemoryMaxChars: 2100,
			workspaceMemoryMaxCharsByKey: { ea5a0c9c37ea: 2500 },
		},
	})

	assert.equal(resolveMemoryBudget(valid.value, { scopeKind: SCOPE_PROJECT, scopeKey: 'ea5a0c9c37ea' }), 2500)
	assert.equal(resolveMemoryBudget(valid.value, { scopeKind: SCOPE_PROJECT, scopeKey: '000000000000' }), 2100)
	assert.equal(resolveMemoryBudget(valid.value, { scopeKind: SCOPE_PERSON }), 3200)
	assert.equal(resolveMemoryBudget({}, { scopeKind: SCOPE_PROJECT, scopeKey: 'ea5a0c9c37ea' }), 2000)
	assert.equal(resolveMemoryBudget({}, { scopeKind: SCOPE_PERSON }), 3000)
})

test('budgetConfig is honored across museWorkspaceMemoryTool, maintenance, consolidateMemory, and panel', async () => {
	const home = makeTempHome()
	try {
		const paths = resolveMusePaths(home)
		const repoDir = join(home, 'long-kb')
		mkdirSync(repoDir, { recursive: true })
		const loc = resolveWorkspaceMemoryLocation(home, { projectRoot: repoDir })
		mkdirSync(join(loc.path, '..'), { recursive: true })
		const body1700 = '# 本项目记忆\n\n## 项目定位\n' + '知'.repeat(1680)
		writeFileSync(loc.path, body1700, 'utf8')
		mkdirSync(paths.root, { recursive: true })
		writeFileSync(paths.globalMemory, '# 全体记忆\n\n## 关于你\n- 短偏好\n', 'utf8')

		const budgetConfig = {
			workspaceMemoryMaxCharsByKey: { [loc.scopeKey]: 2500 },
		}

		// museWorkspaceMemoryTool honors budgetLimit override
		const writeRes = museWorkspaceMemoryTool(
			home,
			{ projectRoot: repoDir, scopeKey: loc.scopeKey },
			{ text: body1700 },
			{ budgetLimit: 2500 },
		)
		assert.equal(writeRes.ok, true)
		assert.equal(writeRes.maxChars, 2500)
		assert.equal(writeRes.nearBudget, false)
		assert.equal(writeRes.truncatedInPrompt, false)

		// computeHealthReminders honors budgetConfig (1700/2500 = 68% < 85%)
		const health = computeHealthReminders({ home, store: null, budgetConfig })
		const wsBudgetReminder = health.reminders.find((r) => r.scopeKey === loc.scopeKey)
		assert.equal(wsBudgetReminder, undefined)
		const wsDoc = health.health.docs.find((d) => d.scopeKey === loc.scopeKey)
		assert.equal(wsDoc?.budget, 2500)

		// consolidateMemory honors budgetConfig for target maxChars
		const preview = consolidateMemory({ home, dryRun: true, scopeKey: loc.scopeKey, budgetConfig })
		const wsPlan = preview.workspaces.find((w) => w.scopeKey === loc.scopeKey)
		assert.equal(wsPlan?.budget, 2500)

		// runIdleMaintenance honors budgetConfig (does not treat 68% as nearBudget)
		const maint = runIdleMaintenance({ home, store: null, autoConsolidate: true, budgetConfig })
		assert.equal(maint.autoConsolidated, null)

		// createPanelHandler exposes budgetConfig in readMuseView budgets
		const store = openStore(join(paths.root, 'mind.db'))
		try {
			const handler = createPanelHandler({
				home,
				getStore: () => store,
				resolveSessionCwd: () => repoDir,
				budgetConfig,
			})
			const res = await handler(new Request('http://local/api/dsh-mind/memory'))
			const data = await res.json()
			assert.equal(res.status, 200, JSON.stringify(data))
			assert.equal(data.muse.budgets.workspaceMemory, 2500)
		} finally {
			store.close()
		}
	} finally {
		rmSync(home, { recursive: true, force: true })
	}
})

test('strict (section, key) upsert replaces in place, inserts when missing, rejects invalid/ambiguous/multiline, gates writes, and supports undo', async () => {
	const home = makeTempHome()
	const repoDir = join(home, 'upsert-proj')
	mkdirSync(repoDir, { recursive: true })
	const paths = resolveMusePaths(home)
	mkdirSync(paths.root, { recursive: true })
	const store = openStore(join(paths.root, 'mind.db'))
	try {
		const seed = [
			'# 全体记忆',
			'',
			'## 当前高层状态',
			'- **当前版本**：1.0.5',
			'- **当前版本号**：99',
			'- **当前版本（2026-12-01）**：old',
			'- 其他条目：保持不变',
			'',
			'## 跨项目规则',
			'- **当前版本**：other-section',
			'',
		].join('\n')
		writeFileSync(paths.globalMemory, seed, 'utf8')

		// Exact replace in target section only
		const rep = museGlobalMemoryTool(home, {
			section: '## 当前高层状态',
			upsert_key: '当前版本',
			value: '1.0.6',
		}, { store })
		assert.equal(rep.ok, true)
		assert.equal(rep.mode, 'upsert')
		assert.equal(rep.replacedLine, '- **当前版本**：1.0.5')
		assert.equal(rep.writtenLine, '- **当前版本**：1.0.6')
		assert.match(rep.note.text, /- \*\*当前版本\*\*：1\.0\.6/)
		assert.match(rep.note.text, /- \*\*当前版本号\*\*：99/)
		assert.match(rep.note.text, /- \*\*当前版本（2026-12-01）\*\*：old/)
		assert.match(rep.note.text, /- \*\*当前版本\*\*：other-section/)

		// Missing key appends in section
		const ins = museGlobalMemoryTool(home, {
			section: '## 当前高层状态',
			upsert_key: '下一步',
			value: '完成盲评',
		}, { store })
		assert.equal(ins.ok, true)
		assert.equal(ins.replacedLine, null)
		assert.equal(ins.writtenLine, '- **下一步**：完成盲评')
		assert.match(ins.note.text, /- \*\*下一步\*\*：完成盲评/)

		// Validation rejections
		assert.equal(museGlobalMemoryTool(home, { upsert_key: 'a', value: 'b' }).code, 'invalid_args')
		assert.equal(museGlobalMemoryTool(home, { section: '## 当前高层状态', upsert_key: 'a:b', value: 'b' }).code, 'invalid_args')
		assert.equal(museGlobalMemoryTool(home, { section: '## 当前高层状态', upsert_key: '**a**', value: 'b' }).code, 'invalid_args')
		assert.equal(museGlobalMemoryTool(home, { section: '## 当前高层状态', upsert_key: 'a', value: 'line1\nline2' }).code, 'multiline_value_not_supported')
		assert.equal(museGlobalMemoryTool(home, { section: '## 当前高层状态', upsert_key: 'a', value: 'b', append: '- x' }).code, 'invalid_args')

		// Ambiguous duplicate key rejection
		const dupDoc = '# 全体记忆\n\n## 当前高层状态\n- **重复键**：1\n- **重复键**：2\n'
		writeFileSync(paths.globalMemory, dupDoc, 'utf8')
		const dupRes = museGlobalMemoryTool(home, { section: '## 当前高层状态', upsert_key: '重复键', value: '3' })
		assert.equal(dupRes.ok, false)
		assert.equal(dupRes.code, 'ambiguous_match')

		// Multiline indented continuation rejection
		const multiDoc = '# 全体记忆\n\n## 当前高层状态\n- **多行键**：首行\n  - 子行\n'
		writeFileSync(paths.globalMemory, multiDoc, 'utf8')
		const multiRes = museGlobalMemoryTool(home, { section: '## 当前高层状态', upsert_key: '多行键', value: '覆盖' })
		assert.equal(multiRes.ok, false)
		assert.equal(multiRes.code, 'multiline_value_not_supported')

		// writeModeSubtitle
		assert.equal(writeModeSubtitle('upsert', '## 当前高层状态', '当前版本'), '按键更新「当前版本」')

		// Memory-off gating via host-tools isWrite
		const registered = new Map()
		const regs = createModelToolRegistrations({
			defineTool: (spec) => spec,
			getStore: () => store,
			projectRootForSession: () => repoDir,
			scopeForRoot: () => null,
			memoryEnabled: () => false,
			embedQuery: async () => null,
			onIdentitySaved: () => {},
		})
		const fakeTools = { register(spec) { registered.set(spec.name, spec); return () => {} } }
		for (const [, factory] of regs) factory(fakeTools)
		const gated = await registered.get('mind_global_note_write').execute(
			{ section: '## 当前高层状态', upsert_key: '当前版本', value: '2.0.0' },
			{},
		)
		assert.equal(gated.ok, false)

		// Panel revert-activity supports both replace-upsert and insert-upsert
		writeFileSync(paths.globalMemory, seed, 'utf8')
		const handler = createPanelHandler({ home, getStore: () => store, resolveSessionCwd: () => repoDir })
		const rep2 = museGlobalMemoryTool(home, { section: '## 当前高层状态', upsert_key: '当前版本', value: '1.0.6' }, { store })
		const repAct = recordDocWrite(store, {
			actor: 'model',
			kind: 'doc_write',
			target: 'global-memory',
			title: '更新版本',
			subtitle: writeModeSubtitle('upsert', '## 当前高层状态', '当前版本'),
			mode: 'upsert',
			file: 'MEMORY.md',
			oldText: rep2.replacedLine,
			newText: rep2.writtenLine,
		})
		const revRep = await handler(new Request('http://local/api/dsh-mind/memory', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ op: 'revert-activity', id: repAct }),
		}))
		assert.equal(revRep.status, 200)
		assert.match(museGlobalMemoryTool(home, {}).note.text, /- \*\*当前版本\*\*：1\.0\.5/)

		const ins2 = museGlobalMemoryTool(home, { section: '## 当前高层状态', upsert_key: '临时槽', value: 'abc' }, { store })
		const insAct = recordDocWrite(store, {
			actor: 'model',
			kind: 'doc_write',
			target: 'global-memory',
			title: '新增槽',
			subtitle: writeModeSubtitle('upsert', '## 当前高层状态', '临时槽'),
			mode: 'upsert',
			file: 'MEMORY.md',
			appendText: ins2.writtenLine,
		})
		const revIns = await handler(new Request('http://local/api/dsh-mind/memory', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ op: 'revert-activity', id: insAct }),
		}))
		assert.equal(revIns.status, 200)
		assert.doesNotMatch(museGlobalMemoryTool(home, {}).note.text, /临时槽/)
	} finally {
		store.close()
		rmSync(home, { recursive: true, force: true })
	}
})
