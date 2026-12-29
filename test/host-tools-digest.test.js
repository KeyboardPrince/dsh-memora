import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { localDefineTool } from '../src/define-tool.js'
import { createModelToolRegistrations, renderSearchMarkdown } from '../src/host-tools.js'
import { scopeKeyForPath } from '../src/scope.js'
import { captureGitFileBlobs } from '../src/tool-digest.js'
import { openStore } from '../src/store.js'
import { mkdirSync, writeFileSync } from 'node:fs'

function setupSearchTool(store, root) {
	let captured = null
	const registrations = createModelToolRegistrations({
		defineTool: localDefineTool,
		memoryEnabled: () => true,
		projectRootForSession: () => root,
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
	return captured
}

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

test('mind_memory_search scope=all only marks code drift for digests in the current repository', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'dsh-memora-host-drift-scope-'))
	const repoA = join(dir, 'repo-a')
	const repoB = join(dir, 'repo-b')
	mkdirSync(join(repoA, '.git'), { recursive: true })
	mkdirSync(join(repoB, '.git'), { recursive: true })
	mkdirSync(join(repoA, 'src'), { recursive: true })
	mkdirSync(join(repoB, 'src'), { recursive: true })
	writeFileSync(join(repoA, 'src', 'shared.js'), 'export const value = "A-changed"\n')
	writeFileSync(join(repoB, 'src', 'shared.js'), 'export const value = "B-original"\n')
	writeFileSync(join(repoB, 'src', 'only-b.js'), 'export const b = 1\n')

	const store = openStore(join(dir, 'mind', 'mind.db'))
	try {
		const keyA = scopeKeyForPath(repoA)
		const keyB = scopeKeyForPath(repoB)
		const blobsB = captureGitFileBlobs(repoB, ['src/shared.js', 'src/only-b.js'])
		store.insertToolDigest({
			summary: 'driftcrossrepo 项目A的共享文件修复',
			scopeKind: 'project',
			scopeKey: keyA,
			meta: { files: ['src/shared.js'], fileBlobs: { 'src/shared.js': '0'.repeat(40) } },
			ts: 1000,
		})
		const idB = store.insertToolDigest({
			summary: 'driftcrossrepo 项目B的共享文件修复',
			scopeKind: 'project',
			scopeKey: keyB,
			meta: { files: ['src/shared.js', 'src/only-b.js'], fileBlobs: blobsB },
			ts: 2000,
		})

		const tool = setupSearchTool(store, repoA)
		const result = await tool.execute({ query: 'driftcrossrepo', scope: 'all' }, {})
		assert.equal(result.ok, true)
		assert.equal(result.digests.length, 2)
		const rowA = result.digests.find((d) => d.scopeKey !== keyB)
		const rowB = result.digests.find((d) => d.scopeKey === keyB || d.id === idB)
		assert.equal(rowA.codeDrifted, true)
		assert.deepEqual(rowA.changedFiles, ['src/shared.js'])
		assert.equal(rowB.codeDrifted, null)
		assert.equal(Object.prototype.hasOwnProperty.call(rowB, 'changedFiles'), false)

		const rendered = renderSearchMarkdown({ query: 'driftcrossrepo' }, { ...result, rows: [{ id: 'r_x', role: 'user', text: '占位原话' }] })
		const text = rendered.map((part) => part.text || '').join('\n')
		assert.equal((text.match(/\[文件已变更/g) || []).length, 1, 'only the current repository digest is tagged as changed: ' + text)
		assert.ok(text.indexOf('项目B的共享文件修复 [文件已变更') === -1)
	} finally {
		store.close()
		rmSync(dir, { recursive: true, force: true })
	}
})

test('mind_memory_search aux_vec digest supplements never cross-label another repository as drifted', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'dsh-memora-host-aux-drift-'))
	const repoA = join(dir, 'repo-a')
	const repoB = join(dir, 'repo-b')
	mkdirSync(join(repoA, '.git'), { recursive: true })
	mkdirSync(join(repoB, '.git'), { recursive: true })
	writeFileSync(join(repoA, 'a.js'), 'const a = 1\n')
	writeFileSync(join(repoB, 'b-only.js'), 'const b = 1\n')

	const store = openStore(join(dir, 'mind', 'mind.db'))
	try {
		const blobsA = captureGitFileBlobs(repoA, ['a.js'])
		const blobsB = captureGitFileBlobs(repoB, ['b-only.js'])
		const idA = store.insertToolDigest({
			summary: 'auxdriftunique 向量补充A',
			scopeKind: 'project',
			scopeKey: scopeKeyForPath(repoA),
			meta: { fileBlobs: blobsA },
			ts: 1000,
		})
		const idB = store.insertToolDigest({
			summary: 'auxdriftunique 向量补充B',
			scopeKind: 'project',
			scopeKey: scopeKeyForPath(repoB),
			meta: { fileBlobs: blobsB },
			ts: 2000,
		})
		store.searchAuxByVector = () => [
			{ refType: 'digest', refId: idA, similarity: 0.99 },
			{ refType: 'digest', refId: idB, similarity: 0.98 },
		]

		const registrations = createModelToolRegistrations({
			defineTool: localDefineTool,
			memoryEnabled: () => true,
			projectRootForSession: () => repoA,
			getStore: () => store,
			embedQuery: async () => new Float32Array([1, 0, 0]),
			recentTurnRawIdsForSession: () => [],
			budgetConfig: {},
		})
		let captured = null
		registrations.find(([name]) => name === 'mind_memory_search')[1]({
			register(definition) {
				captured = definition
				return () => {}
			},
		})
		const result = await captured.execute({ query: 'zzz_no_fts_match_auxdrift', scope: 'all' }, {})
		assert.equal(result.ok, true)
		const rowA = result.digests.find((d) => d.id === idA)
		const rowB = result.digests.find((d) => d.id === idB)
		assert.ok(rowA && rowB, 'both aux digest hits are returned')
		assert.equal(rowA.codeDrifted, false)
		assert.equal(rowB.codeDrifted, null)
		assert.equal(Object.prototype.hasOwnProperty.call(rowB, 'changedFiles'), false)
		const rendered = renderSearchMarkdown({ query: 'zzz_no_fts_match_auxdrift' }, { ...result, rows: [{ id: 'r_y', role: 'user', text: '向量补充触发原话' }] })
		const text = rendered.map((part) => part.text || '').join('\n')
		assert.equal(text.includes('[文件已变更'), false, 'unchanged current repo and foreign repo produce no drift tag: ' + text)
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
