import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { resolveMemoryBudget, validateConfig } from '../src/config.js'
import { consolidateMemory } from '../src/consolidate.js'
import { computeHealthReminders, runIdleMaintenance } from '../src/maintenance.js'
import { resolveMusePaths, resolveWorkspaceMemoryLocation } from '../src/muse-files.js'
import { museWorkspaceMemoryTool } from '../src/muse-tools.js'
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
