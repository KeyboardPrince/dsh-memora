import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { extractEntities } from '../src/graph.js'
import { runIdleMaintenance } from '../src/maintenance.js'
import { openStore } from '../src/store.js'

test('extractEntities rejects wrapper errors, git refs, event names, and short commit hashes while keeping real entities', () => {
	const text =
		'推送 `origin/main` 失败触发 `CodeRunFailedError` 和 `FsError`，' +
		'监听 `agent/created` 与 `compaction/end` 后提交 `2fb8e29`，' +
		'修复了 `src/db.js` 里的 `SQLITE_BUSY` 问题。'
	const entities = extractEntities(text, ['ToolArgsError', 'src/panel.js'])
	const names = entities.map((e) => e.normName)

	for (const bad of ['origin/main', 'agent/created', 'compaction/end', '2fb8e29', 'coderunfailederror', 'fserror', 'toolargserror']) {
		assert.ok(!names.includes(bad), `noisy entity should be filtered: ${bad}`)
	}
	assert.ok(names.includes('src/db.js'))
	assert.ok(names.includes('src/panel.js'))
	assert.ok(names.includes('sqlite_busy'))
})

test('pruneNoisyGraphNodes removes pre-existing dirty nodes without touching valid nodes', () => {
	const home = mkdtempSync(join(tmpdir(), 'memora-prune-graph-'))
	const store = openStore(join(home, 'mind.db'))
	try {
		store.db.prepare("INSERT INTO mem_node (scope_key, norm_name, display_name, kind, degree) VALUES ('s1', 'origin/main', 'origin/main', 'file', 20)").run()
		store.db.prepare("INSERT INTO mem_node (scope_key, norm_name, display_name, kind, degree) VALUES ('s1', 'coderunfailederror', 'CodeRunFailedError', 'error', 27)").run()
		store.db.prepare("INSERT INTO mem_node (scope_key, norm_name, display_name, kind, degree) VALUES ('s1', '2fb8e29', '2fb8e29', 'symbol', 2)").run()
		store.db.prepare("INSERT INTO mem_node (scope_key, norm_name, display_name, kind, degree) VALUES ('s1', 'src/db.js', 'src/db.js', 'file', 15)").run()

		const res = store.pruneNoisyGraphNodes()
		assert.equal(res.nodesRemoved, 3)

		const remaining = store.db.prepare('SELECT norm_name FROM mem_node').all().map((r) => r.norm_name)
		assert.deepEqual(remaining, ['src/db.js'])

		const maint = runIdleMaintenance({ home, store })
		assert.equal(typeof maint.noisyNodesPruned?.nodesRemoved, 'number')
	} finally {
		store.close()
		rmSync(home, { recursive: true, force: true })
	}
})
