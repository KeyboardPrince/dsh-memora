import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
	BUDGET_REMINDER_RATIO,
	computeHealthReminders,
	runIdleMaintenance,
	shouldRunIdleMaintenance,
	syncDocumentLedger,
} from '../src/maintenance.js'
import { writePanelSettings, readPanelSettings } from '../src/panel-settings.js'
import { resetMuseFileCache, resolveMusePaths, writeMuseFile } from '../src/muse-files.js'
import { GLOBAL_MEMORY_PROMPT_MAX_CHARS } from '../src/muse-files.js'
import { openStore, ROLE_USER } from '../src/store.js'

function makeHome() {
	const home = mkdtempSync(join(tmpdir(), 'dsh-memora-maint-'))
	mkdirSync(join(home, 'mind'), { recursive: true })
	resetMuseFileCache()
	return home
}

test('panel settings merge legacy idleMaintenance into autoConsolidate and preserve aiSlimDays compatibility', () => {
	const home = makeHome()
	try {
		const defaults = readPanelSettings(home)
		assert.equal(defaults.enabled, true)
		assert.equal(defaults.autoRecord, true)
		assert.equal(defaults.autoConsolidate, true)
		assert.equal(defaults.idleMaintenance, true)
		assert.equal(defaults.recallPreset, 'balanced')
		assert.equal(Object.hasOwn(defaults, 'aiSlimDays'), false)
		const next = writePanelSettings({ idleMaintenance: false, aiSlimDays: 45 }, home)
		assert.equal(next.idleMaintenance, false)
		assert.equal(next.autoConsolidate, false)
		assert.equal(next.aiSlimDays, 45)
		const reread = readPanelSettings(home)
		assert.equal(reread.idleMaintenance, false)
		assert.equal(reread.autoConsolidate, false)
		assert.equal(reread.aiSlimDays, 45)
		// Invalid values are ignored, valid earlier value survives.
		const again = writePanelSettings({ aiSlimDays: 0 }, home)
		assert.equal(again.aiSlimDays, 45)
	} finally {
		rmSync(home, { recursive: true, force: true })
	}
})

test('idle maintenance syncs ledger and derived indexes without rewriting any Markdown document', () => {
	const home = makeHome()
	const now = 500 * 86_400_000
	const store = openStore(join(home, 'mind', 'mind.db'), { now: () => now })
	try {
		const paths = resolveMusePaths(home)
		const md = '# MEMORY.md\n\n## 当前状态\n- **部署端口**：8787\n- **数据库**：SQLite\n'
		writeMuseFile(paths.globalMemory, md)
		const before = readFileSync(paths.globalMemory, 'utf8')
		store.insertRaw({ text: '更新前回忆内容', role: ROLE_USER, ts: now - 1000 })

		const ledger = syncDocumentLedger({ home, store, now })
		assert.ok(ledger.scopes >= 1)
		assert.ok(ledger.upserted >= 2)
		const facts = store.listFacts({ status: 'active', limit: 50 })
		assert.ok(facts.rows.some((f) => f.object === '8787'))
		assert.equal(store.getRaw(store.listRaw({ limit: 5 })[0].id).retiredAt, null)

		let resumed = 0
		const report = runIdleMaintenance({ home, store, now, onResumeIndex: () => { resumed += 1 } })
		assert.equal(report.documentsTouched, 0)
		assert.equal(report.indexResumeRequested, true)
		assert.equal(resumed, 1)
		assert.equal(report.optimized, true)
		assert.ok(report.ledger && report.ledger.scopes >= 1)
		assert.equal(readFileSync(paths.globalMemory, 'utf8'), before, 'maintenance must never rewrite user-facing docs')
		// Second pass is idempotent for the ledger.
		assert.equal(report.ledger.retired, 0)
		assert.equal(report.ledger.upserted, 0)
	} finally {
		store.close()
		rmSync(home, { recursive: true, force: true })
	}
})

test('shouldRunIdleMaintenance fires once per idle window and respects disabled/min interval', () => {
	const now = 100_000_000
	const idleMs = 300_000
	assert.equal(shouldRunIdleMaintenance({ enabled: false, now, lastActivityAt: now - 1_000_000, idleMs }), false)
	assert.equal(shouldRunIdleMaintenance({ enabled: true, now, lastActivityAt: now - 1000, idleMs }), false)
	assert.equal(shouldRunIdleMaintenance({ enabled: true, now, lastActivityAt: now - 400_000, idleMs }), true)
	assert.equal(shouldRunIdleMaintenance({ enabled: true, now, lastActivityAt: now - 400_000, lastRunAt: now - 400_000, idleMs }), false)
	// New activity opens a new window.
	assert.equal(shouldRunIdleMaintenance({ enabled: true, now, lastActivityAt: now - 310_000, lastRunAt: now - 400_000, idleMs }), true)
	// Sub-minute requests are clamped up to one minute.
	assert.equal(shouldRunIdleMaintenance({ now, lastActivityAt: now - 5000, idleMs: 1 }), false)
})

test('health reminders flag docs at or over 85% budget and report read-only storage sizes', () => {
	const home = makeHome()
	const store = openStore(join(home, 'mind', 'mind.db'))
	try {
		const paths = resolveMusePaths(home)
		const filler = '- **条目' + '长'.repeat(180) + '**：' + '内容'.repeat(100) + '\n'
		writeMuseFile(paths.globalMemory, '# 全体记忆\n' + filler.repeat(12))
		const result = computeHealthReminders({ home, store })
		const chars = Array.from(readFileSync(paths.globalMemory, 'utf8')).length
		assert.ok(chars / GLOBAL_MEMORY_PROMPT_MAX_CHARS >= BUDGET_REMINDER_RATIO)
		const budget = result.reminders.find((r) => r.kind === 'budget')
		assert.ok(budget, 'over-budget doc should raise a gentle reminder')
		assert.equal(budget.scope, 'person')
		assert.ok(budget.ratio >= BUDGET_REMINDER_RATIO)
		assert.ok(result.health.storage.dbBytes > 0)
		assert.ok(result.health.engine.raws === 0)
	} finally {
		store.close()
		rmSync(home, { recursive: true, force: true })
	}
})

test('computeHealthReminders reports read-only topic diagnostics across a scope', () => {
	const home = makeHome()
	const now = Date.UTC(2025, 5, 15)
	let store = null
	try {
		const paths = resolveMusePaths(home)
		const topicsDir = join(paths.root, 'topics')
		mkdirSync(topicsDir, { recursive: true })
		writeMuseFile(paths.globalMemory, '- [Missing](topics/missing.md)\n')
		const oldFiles = [
			join(topicsDir, 'old.md'),
			join(topicsDir, '发布规范.md'),
			join(topicsDir, '发布-规范.md'),
			join(topicsDir, 'warm.md'),
		]
		writeMuseFile(oldFiles[0], '## Same\n- duplicate\n- duplicate\n')
		writeMuseFile(oldFiles[1], '## 发布\n- a\n')
		writeMuseFile(oldFiles[2], '## 发布\n- b\n')
		writeMuseFile(oldFiles[3], '## Warm\n- used\n')
		for (const file of oldFiles) {
			const oldSeconds = (now - 8 * 86_400_000) / 1000
			utimesSync(file, oldSeconds, oldSeconds)
		}
		store = openStore(join(home, 'mind', 'mind.db'))
		store.recordTopicHit({ scopeKey: 'person', topic: 'warm', now: now - 10 * 86_400_000 })

		const result = computeHealthReminders({ home, store, now })
		assert.equal(result.metrics.brokenTopicLinks, 1)
		assert.equal(result.metrics.orphanTopics, 3)
		assert.equal(result.metrics.similarTopics, 1)
		assert.equal(result.metrics.bloatedTopics, 1)
		assert.equal(result.diagnostics.every((item) => item.severity === 'info'), true)
	} finally {
		store?.close()
		rmSync(home, { recursive: true, force: true })
	}
})

test('computeHealthReminders inspects a workspace that only contains topics', () => {
	const home = makeHome()
	const now = Date.UTC(2025, 5, 15)
	let store = null
	try {
		const topicsDir = join(home, 'mind', 'workspaces', 'solo-abcdef123456', 'topics')
		mkdirSync(topicsDir, { recursive: true })
		const file = join(topicsDir, 'orphan.md')
		writeMuseFile(file, '## Orphan\n- value\n')
		const oldSeconds = (now - 8 * 86_400_000) / 1000
		utimesSync(file, oldSeconds, oldSeconds)
		store = openStore(join(home, 'mind', 'mind.db'))
		const result = computeHealthReminders({ home, store, now })
		assert.equal(result.metrics.orphanTopics, 1)
	} finally {
		store?.close()
		rmSync(home, { recursive: true, force: true })
	}
})

test('topic diagnostics are strictly read-only', () => {
	const home = makeHome()
	const store = openStore(join(home, 'mind', 'mind.db'))
	try {
		const paths = resolveMusePaths(home)
		mkdirSync(join(paths.root, 'topics'), { recursive: true })
		writeMuseFile(paths.globalMemory, '- [Missing](topics/missing.md)\n')
		const topicFile = join(paths.root, 'topics', 'old.md')
		writeMuseFile(topicFile, '## Same\n- duplicate\n- duplicate\n')
		const before = readFileSync(paths.globalMemory, 'utf8')
		const beforeMtime = statSync(paths.globalMemory).mtimeMs
		const beforeTopic = readFileSync(topicFile, 'utf8')
		const beforeTopicMtime = statSync(topicFile).mtimeMs
		const beforeTopicFiles = readdirSync(join(paths.root, 'topics')).sort()
		const beforeFacts = store.listFacts({ status: 'all', limit: 100 }).rows.length

		const result = computeHealthReminders({ home, store })

		assert.equal(readFileSync(paths.globalMemory, 'utf8'), before)
		assert.equal(statSync(paths.globalMemory).mtimeMs, beforeMtime)
		assert.equal(readFileSync(topicFile, 'utf8'), beforeTopic)
		assert.equal(statSync(topicFile).mtimeMs, beforeTopicMtime)
		assert.deepEqual(readdirSync(join(paths.root, 'topics')).sort(), beforeTopicFiles)
		assert.equal(store.listFacts({ status: 'all', limit: 100 }).rows.length, beforeFacts)
		assert.equal(result.reminders.every((item) => item.kind === 'budget'), true)
		assert.ok(result.diagnostics.some((item) => item.kind === 'broken_topic_link'))
		assert.ok(result.diagnostics.some((item) => item.kind === 'topic_bloat'))
	} finally {
		store.close()
		rmSync(home, { recursive: true, force: true })
	}
})
