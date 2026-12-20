import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'

import { runIdleMaintenance, syncDocumentLedger } from '../src/maintenance.js'
import { resolveWorkspaceMemoryLocation } from '../src/muse-files.js'
import { syncMuseScopeFacts } from '../src/muse-tools.js'
import { SCOPE_PROJECT } from '../src/scope.js'
import { openStore } from '../src/store.js'

test('syncDocumentLedger and syncMuseScopeFacts do not ping-pong retire topic facts', () => {
	const home = mkdtempSync(join(tmpdir(), 'memora-pingpong-'))
	const proj = join(home, 'repo')
	mkdirSync(proj, { recursive: true })
	const store = openStore(join(home, 'mind.db'))
	try {
		const ws = resolveWorkspaceMemoryLocation(home, { projectRoot: proj })
		mkdirSync(join(dirname(ws.path), 'topics'), { recursive: true })
		writeFileSync(ws.path, '# 项目记忆\n\n## 当前状态\n- 发布状态：v1.0.5 已就绪\n', 'utf8')
		writeFileSync(
			join(dirname(ws.path), 'topics', '关键约定与踩坑.md'),
			'# 关键约定与踩坑\n\n- UI 门禁：必须跑 sync-locale\n',
			'utf8',
		)

		const first = syncMuseScopeFacts({
			home,
			store,
			scopeKind: SCOPE_PROJECT,
			scopeKey: ws.scopeKey,
			workspaceName: ws.workspaceName,
		})
		assert.ok(first.upserted >= 2)

		// Running idle maintenance syncDocumentLedger right after must NOT retire or re-insert anything
		const second = syncDocumentLedger({ home, store })
		assert.equal(second.retired, 0, 'idle sync must not retire topic facts synced by muse-tools')
		assert.equal(second.upserted, 0, 'idle sync must not re-insert unchanged topic facts')

		const third = syncMuseScopeFacts({
			home,
			store,
			scopeKind: SCOPE_PROJECT,
			scopeKey: ws.scopeKey,
			workspaceName: ws.workspaceName,
		})
		assert.equal(third.retired, 0)
		assert.equal(third.upserted, 0)
	} finally {
		store.close()
		rmSync(home, { recursive: true, force: true })
	}
})

test('pruneHistoricalFacts deduplicates identical superseded rows and caps history per key without touching active or pinned rows', () => {
	const home = mkdtempSync(join(tmpdir(), 'memora-prune-facts-'))
	const store = openStore(join(home, 'mind.db'))
	try {
		const baseTs = 1_700_000_000_000
		for (let i = 0; i < 10; i++) {
			store.upsertFact({
				scopeKind: 'person',
				scopeKey: 'person',
				subject: '关键约定',
				predicate: 'UI 门禁',
				object: i % 2 === 0 ? '值 A' : '值 B',
				eventTs: baseTs + i * 60_000,
				coalesceWindowMs: 0,
			})
		}
		const before = store.db.prepare('SELECT count(*) AS c FROM mem_fact WHERE valid_to IS NOT NULL').get().c
		assert.equal(before, 9)

		const res = store.pruneHistoricalFacts({ maxPerKey: 3, maxAgeMs: 365 * 86_400_000, now: baseTs + 1_000_000 })
		assert.ok(res.removed >= 6)

		const afterActive = store.db.prepare('SELECT count(*) AS c FROM mem_fact WHERE valid_to IS NULL').get().c
		const afterHist = store.db.prepare('SELECT count(*) AS c FROM mem_fact WHERE valid_to IS NOT NULL').get().c
		assert.equal(afterActive, 1)
		assert.ok(afterHist <= 3)

		// Also verify runIdleMaintenance wires pruneHistoricalFacts
		const maint = runIdleMaintenance({ home, store, now: baseTs + 2_000_000 })
		assert.equal(typeof maint.factsPruned?.removed, 'number')
	} finally {
		store.close()
		rmSync(home, { recursive: true, force: true })
	}
})
