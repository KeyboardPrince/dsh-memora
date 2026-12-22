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

test('extractEntities picks up high-precision paths, identifiers, acronyms, and titles', () => {
	const text =
		'检查 task_hint 是否正确，参考 MCP、ID 和 SELECT，运行 --apply，复习《自动控制原理》，' +
		'并确认 GraphRAG 与 HEAD 不要混成同一类实体，然后修改 ' +
		'@C:\\Users\\Administrator\\Desktop\\dsh_memora_tool_registration_fix.md。'
	const entities = extractEntities(text)
	const names = new Set(entities.map((entity) => entity.normName))

	assert.ok(names.has('dsh_memora_tool_registration_fix.md'))
	assert.ok(!names.has('dsh_memora_tool_registration_fix'), 'path-shaped snake_case must not split into a second node')
	assert.ok(names.has('mcp'))
	assert.ok(names.has('task_hint'))
	assert.ok(names.has('--apply'))
	assert.ok(names.has('自动控制原理'))
	assert.ok(names.has('graphrag'))
	assert.ok(!names.has('id'), 'common two-letter words must not become acronym nodes')
	assert.ok(!names.has('select'), 'uppercase SQL keywords must not become acronym nodes')
	assert.ok(!names.has('head'), 'noisy all-caps words must stay out of the graph')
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
