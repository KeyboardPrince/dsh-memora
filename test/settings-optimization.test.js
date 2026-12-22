import assert from 'node:assert/strict'
import test from 'node:test'

import { consolidateMemory } from '../src/consolidate.js'
import { computeHealthReminders } from '../src/maintenance.js'
import { resolveMusePaths, writeMuseFile } from '../src/muse-files.js'
import { readPanelSettings, writePanelSettings } from '../src/panel-settings.js'
import { buildProactiveRecall } from '../src/proactive.js'
import { recallProfile } from '../src/recall-presets.js'
import { openStore } from '../src/store.js'
import { createTempMindEnv } from './helpers.js'

test('panel settings normalize auto-record, recall presets, muted refs, and merged auto-maintenance', () => {
	const env = createTempMindEnv('dsh-settings-opt-')
	try {
		const defaults = readPanelSettings(env.home)
		assert.equal(defaults.autoRecord, true)
		assert.equal(defaults.autoConsolidate, true)
		assert.equal(defaults.idleMaintenance, true)
		assert.equal(defaults.recallPreset, 'balanced')
		assert.deepEqual(defaults.recallMutedRefs, [])

		const next = writePanelSettings(
			{
				autoConsolidate: false,
				autoRecord: false,
				recallPreset: 'active',
				recallMutedRefs: ['fact:1', 'fact:1', '', 'x'.repeat(241), 'topic:global:deploy'],
			},
			env.home,
		)
		assert.equal(next.autoConsolidate, false)
		assert.equal(next.idleMaintenance, false)
		assert.equal(next.autoRecord, false)
		assert.equal(next.recallPreset, 'active')
		assert.deepEqual(next.recallMutedRefs, ['fact:1', 'topic:global:deploy'])

		const restored = writePanelSettings({ idleMaintenance: true, recallPreset: 'bogus' }, env.home)
		assert.equal(restored.autoConsolidate, true, 'legacy idleMaintenance writes the merged switch')
		assert.equal(restored.idleMaintenance, true)
		assert.equal(restored.recallPreset, 'balanced', 'invalid presets normalize to balanced')
	} finally {
		env.cleanup()
	}
})

test('recall presets stay internal and muted refs are skipped with a human-readable reason', () => {
	const env = createTempMindEnv('dsh-recall-opt-')
	const store = env.trackHandle(openStore(env.dbPath))
	try {
		const active = recallProfile('active')
		const balanced = recallProfile('balanced')
		const restrained = recallProfile('restrained')
		assert.ok(active.vectorSim < balanced.vectorSim && balanced.vectorSim < restrained.vectorSim)
		assert.ok(active.maxClues > restrained.maxClues)

		const fact = store.upsertFact({
			scopeKind: 'project',
			scopeKey: 'proj_a',
			subject: 'SQLite WAL',
			predicate: 'busy_timeout',
			object: '5000ms',
			summary: 'SQLite WAL · busy_timeout：5000ms',
		})
		const base = {
			store,
			home: env.home,
			prompt: 'SQLite WAL 多少',
			scope: { kind: 'project', key: 'proj_a' },
		}
		const recalled = buildProactiveRecall({ ...base, recallPreset: 'balanced' })
		assert.equal(recalled.items.length, 1)
		const item = recalled.items[0]
		assert.equal(item.ref, 'fact:' + fact.id)
		assert.equal(item.reasonKind, 'keyword')
		assert.ok(Array.isArray(item.reasonTerms) && item.reasonTerms.length > 0)

		const muted = buildProactiveRecall({ ...base, mutedRefs: [item.ref] })
		assert.equal(muted.items.length, 0, 'a muted ref never enters proactive recall')
	} finally {
		env.cleanup()
	}
})

test('health reports pending conflicts and the timestamp of the last applied tidy', () => {
	const env = createTempMindEnv('dsh-health-opt-')
	const store = env.trackHandle(openStore(env.dbPath))
	try {
		const markdown =
			'# 全体记忆\n\n## 关于你\n- 称呼：主人\n\n## 跨项目记忆\n- **默认测试框架**：Vitest\n- **默认测试框架**：node --test\n'
		const paths = resolveMusePaths(env.home)
		writeMuseFile(paths.globalMemory, markdown)

		const before = computeHealthReminders({ home: env.home, store })
		assert.ok(before.health.consolidation.conflictCount >= 1)
		assert.equal(before.health.consolidation.lastAt, null)

		consolidateMemory({ home: env.home, store, dryRun: false, autoSafeOnly: true })
		const after = computeHealthReminders({ home: env.home, store })
		assert.ok(Number.isFinite(after.health.consolidation.lastAt))
		assert.ok(after.health.consolidation.conflictCount >= 1, 'conflicts remain untouched for manual review')
	} finally {
		env.cleanup()
	}
})
