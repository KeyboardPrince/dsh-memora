import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { localDefineTool } from '../src/define-tool.js'
import { createModelToolRegistrations } from '../src/host-tools.js'
import { openStore } from '../src/store.js'

test('mind_memory_search returns structured engineering digest fields', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'dsh-memora-host-tools-digest-'))
	const store = openStore(join(dir, 'mind', 'mind.db'))
	try {
		const meta = {
			files: ['src/widget.js'],
			commands: [{ cmd: 'npm test', ok: true, tests: { passed: 2, failed: 0, total: 2 } }],
		}
		const id = store.insertToolDigest({
			summary: '修复了 unique-digest-widget 的按钮状态',
			entities: ['src/widget.js'],
			taskHint: '修复按钮状态',
			status: 'fixed',
			meta,
			sourceRawIds: ['r1'],
			ts: 1000,
		})

		let captured = null
		const registrations = createModelToolRegistrations({
			defineTool: localDefineTool,
			memoryEnabled: () => true,
			projectRootForSession: () => null,
			getStore: () => store,
			embedQuery: async () => null,
			recentTurnRawIdsForSession: () => [],
			budgetConfig: {},
		})
		const searchRegistration = registrations.find(([name]) => name === 'mind_memory_search')
		assert.ok(searchRegistration)
		searchRegistration[1]({
			register(definition) {
				captured = definition
				return () => {}
			},
		})
		assert.ok(captured)

		const result = await captured.execute({ query: 'unique-digest-widget' }, {})
		assert.equal(result.ok, true)
		assert.equal(result.digests.length, 1)
		assert.equal(result.digests[0].id, id)
		assert.equal(result.digests[0].status, 'fixed')
		assert.equal(result.digests[0].taskHint, '修复按钮状态')
		assert.deepEqual(result.digests[0].meta, meta)
		assert.deepEqual(result.digests[0].sourceRawIds, ['r1'])
	} finally {
		store.close()
		rmSync(dir, { recursive: true, force: true })
	}
})

test('test_host_tools_digest_fields_and_non_blocking_drift', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'dsh-memora-host-tools-drift-'))
	const store = openStore(join(dir, 'mind', 'mind.db'))
	try {
		const id = store.insertToolDigest({
			summary: '修复了 unique-drift-token 缓存逻辑',
			entities: ['src/cache.js'],
			status: 'ok',
			gitBranch: 'main',
			gitHead: 'abc1234',
			episodeId: 'ep_1',
			meta: { files: ['src/cache.js'], fileBlobs: { 'src/cache.js': '1'.repeat(40) } },
			ts: 1000,
		})

		let captured = null
		const registrations = createModelToolRegistrations({
			defineTool: localDefineTool,
			memoryEnabled: () => true,
			projectRootForSession: () => dir,
			getStore: () => store,
			embedQuery: async () => null,
			recentTurnRawIdsForSession: () => [],
			budgetConfig: {},
		})
		const searchRegistration = registrations.find(([name]) => name === 'mind_memory_search')
		searchRegistration[1]({
			register(definition) {
				captured = definition
				return () => {}
			},
		})
		const result = await captured.execute({ query: 'unique-drift-token' }, {})
		assert.equal(result.ok, true)
		assert.equal(result.digests.length, 1)
		const d = result.digests[0]
		assert.equal(d.id, id)
		assert.equal(d.episodeId, 'ep_1')
		assert.equal(d.supersededBy, null)
		assert.equal(d.supersessionReason, null)
		assert.equal(d.codeDrifted, null)
		assert.equal(d.gitBranch, 'main')
		assert.equal(d.gitHead, 'abc1234')
		assert.equal(d.resolution, null)
	} finally {
		store.close()
		rmSync(dir, { recursive: true, force: true })
	}
})
