import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { openStore } from '../src/store.js'
import { computeCodeDrift } from '../src/store-raw.js'

function withTempStore(fn) {
	const dir = mkdtempSync(join(tmpdir(), 'memora-v2-sup-'))
	const store = openStore(join(dir, 'mind.db'))
	try {
		fn(store)
	} finally {
		store.close()
		rmSync(dir, { recursive: true, force: true })
	}
}

test('test_supersession_requires_ancestry_and_working_blob_change', () => {
	withTempStore((store) => {
		const t0 = 1_700_000_000_000
		const oldId = store.insertToolDigest({
			sessionId: 's1',
			seq: 1,
			ts: t0,
			scopeKind: 'project',
			scopeKey: 'p1',
			summary: '修改文件: src/a.js',
			entities: ['src/a.js'],
			status: 'ok',
			gitBranch: 'main',
			gitHead: 'oldhead1',
			meta: {
				files: ['src/a.js'],
				fileBlobs: { 'src/a.js': '1111111111111111111111111111111111111111' },
			},
		})
		const newId = store.insertToolDigest({
			sessionId: 's2',
			seq: 1,
			ts: t0 + 1000,
			scopeKind: 'project',
			scopeKey: 'p1',
			summary: '修改文件: src/a.js (v2)',
			entities: ['src/a.js'],
			status: 'ok',
			gitBranch: 'main',
			gitHead: 'newhead2',
			meta: {
				files: ['src/a.js'],
				fileBlobs: { 'src/a.js': '2222222222222222222222222222222222222222' },
			},
		})

		// Non-ancestor does NOT supersede
		assert.deepEqual(store.markSupersededDigests(newId, { isGitAncestor: () => false }), [])
		assert.equal(store.getToolDigest(oldId).supersededBy, null)

		// Ancestor with changed working-tree blob OIDs supersedes
		const superseded = store.markSupersededDigests(newId, {
			isGitAncestor: (o, n) => o === 'oldhead1' && n === 'newhead2',
		})
		assert.deepEqual(superseded, [oldId])
		const oldRow = store.getToolDigest(oldId)
		assert.equal(oldRow.supersededBy, newId)
		assert.equal(oldRow.supersessionReason, 'ancestry_blob_replaced')
		assert.equal(oldRow.retiredAt, null, 'auto-supersession must never set retired_at')
		assert.equal(oldRow.meta.supersession.ancestorVerified, true)
		assert.deepEqual(oldRow.meta.supersession.changedBlobs, ['src/a.js'])
	})
})

test('test_supersession_rejects_empty_or_null_branch', () => {
	withTempStore((store) => {
		const t0 = 1_700_000_000_000
		const mk = (id, sessionId, branch, head, blob) =>
			store.insertToolDigest({
				id,
				sessionId,
				seq: 1,
				ts: t0 + (sessionId === 's_new' ? 1000 : 0),
				scopeKind: 'project',
				scopeKey: 'p1',
				summary: '修改文件: src/a.js',
				entities: ['src/a.js'],
				status: 'ok',
				gitBranch: branch,
				gitHead: head,
				meta: { files: ['src/a.js'], fileBlobs: { 'src/a.js': blob } },
			})

		const bNull = mk('d_null', 's1', null, 'h1', '1'.repeat(40))
		const bEmpty = mk('d_empty', 's2', '', 'h1', '1'.repeat(40))
		const bOther = mk('d_other', 's3', 'feat/x', 'h1', '1'.repeat(40))
		const newMain = mk('d_new_main', 's_new', 'main', 'h2', '2'.repeat(40))
		const newNull = mk('d_new_null', 's_new', null, 'h2', '2'.repeat(40))

		assert.deepEqual(store.markSupersededDigests(newMain, { isGitAncestor: () => true }), [])
		assert.deepEqual(store.markSupersededDigests(newNull, { isGitAncestor: () => true }), [])
		assert.equal(store.getToolDigest(bNull).supersededBy, null)
		assert.equal(store.getToolDigest(bEmpty).supersededBy, null)
		assert.equal(store.getToolDigest(bOther).supersededBy, null)
	})
})

test('test_supersession_requires_every_old_file_to_be_replaced', () => {
	withTempStore((store) => {
		const t0 = 1_700_000_000_000
		const oldId = store.insertToolDigest({
			sessionId: 's-old',
			seq: 1,
			ts: t0,
			scopeKind: 'project',
			scopeKey: 'p1',
			summary: '修改 a 和 b',
			entities: ['src/a.js', 'src/b.js'],
			status: 'ok',
			gitBranch: 'main',
			gitHead: 'h1',
			meta: {
				files: ['src/a.js', 'src/b.js'],
				fileBlobs: { 'src/a.js': '1'.repeat(40), 'src/b.js': '2'.repeat(40) },
			},
		})
		const newId = store.insertToolDigest({
			sessionId: 's-new',
			seq: 1,
			ts: t0 + 1000,
			scopeKind: 'project',
			scopeKey: 'p1',
			summary: '只改了 a',
			entities: ['src/a.js'],
			status: 'ok',
			gitBranch: 'main',
			gitHead: 'h2',
			meta: {
				files: ['src/a.js'],
				fileBlobs: { 'src/a.js': '3'.repeat(40) },
			},
		})
		assert.deepEqual(store.markSupersededDigests(newId, { isGitAncestor: () => true }), [])
		assert.equal(store.getToolDigest(oldId).supersededBy, null)
	})
})

test('test_compute_code_drift_marks_missing_old_file_as_changed', () => {
	const digest = {
		meta: {
			fileBlobs: { 'src/a.js': '1'.repeat(40), 'src/b.js': '2'.repeat(40) },
		},
	}
	assert.deepEqual(computeCodeDrift(digest, { 'src/a.js': '1'.repeat(40) }), {
		drifted: true,
		changedFiles: ['src/b.js'],
	})
})

test('test_supersession_protects_incidents_and_legacy', () => {
	withTempStore((store) => {
		const t0 = 1_700_000_000_000
		const errId = store.insertToolDigest({
			sessionId: 's1',
			seq: 1,
			ts: t0,
			scopeKind: 'project',
			scopeKey: 'p1',
			summary: '遇到错误: boom',
			entities: ['src/a.js'],
			status: 'error',
			gitBranch: 'main',
			gitHead: 'h1',
			meta: { files: ['src/a.js'], fileBlobs: { 'src/a.js': '1'.repeat(40) } },
		})
		const fixId = store.insertToolDigest({
			sessionId: 's2',
			seq: 1,
			ts: t0 + 100,
			scopeKind: 'project',
			scopeKey: 'p1',
			summary: '修复了 boom',
			entities: ['src/a.js'],
			status: 'fixed',
			gitBranch: 'main',
			gitHead: 'h1',
			meta: { files: ['src/a.js'], fileBlobs: { 'src/a.js': '1'.repeat(40) } },
		})
		const legId = store.insertToolDigest({
			sessionId: 's3',
			seq: 1,
			ts: t0 + 200,
			scopeKind: 'project',
			scopeKey: 'p1',
			summary: '修改文件: src/a.js',
			entities: ['src/a.js'],
			status: 'ok',
			gitBranch: 'main',
			gitHead: 'h1',
			meta: null,
		})
		const newId = store.insertToolDigest({
			sessionId: 's4',
			seq: 1,
			ts: t0 + 1000,
			scopeKind: 'project',
			scopeKey: 'p1',
			summary: '修改文件: src/a.js (new)',
			entities: ['src/a.js'],
			status: 'ok',
			gitBranch: 'main',
			gitHead: 'h2',
			meta: { files: ['src/a.js'], fileBlobs: { 'src/a.js': '2'.repeat(40) } },
		})

		assert.deepEqual(store.markSupersededDigests(newId, { isGitAncestor: () => true }), [])
		assert.equal(store.getToolDigest(errId).supersededBy, null)
		assert.equal(store.getToolDigest(fixId).supersededBy, null)
		assert.equal(store.getToolDigest(legId).supersededBy, null)

		// computeCodeDrift checks
		assert.deepEqual(
			computeCodeDrift(store.getToolDigest(errId), { 'src/a.js': '2'.repeat(40) }),
			{ drifted: true, changedFiles: ['src/a.js'] },
		)
		assert.deepEqual(
			computeCodeDrift(store.getToolDigest(errId), { 'src/a.js': '1'.repeat(40) }),
			{ drifted: false, changedFiles: [] },
		)
		assert.deepEqual(computeCodeDrift(store.getToolDigest(legId), { 'src/a.js': '2'.repeat(40) }), {
			drifted: null,
			changedFiles: [],
		})
		assert.deepEqual(computeCodeDrift(store.getToolDigest(errId), {}), {
			drifted: null,
			changedFiles: [],
		})
	})
})

test('test_search_preserves_exact_bm25_order_without_superseded_rows', () => {
	withTempStore((store) => {
		const t0 = 1_700_000_000_000
		const id1 = store.insertToolDigest({
			sessionId: 's1',
			seq: 1,
			ts: t0,
			scopeKind: 'project',
			scopeKey: 'p1',
			summary: 'quantumflux quantumflux engine patch',
			entities: ['src/q.js'],
			status: 'ok',
			gitBranch: 'main',
			gitHead: 'h1',
			meta: { files: ['src/q.js'], fileBlobs: { 'src/q.js': '1'.repeat(40) } },
		})
		const id2 = store.insertToolDigest({
			sessionId: 's2',
			seq: 1,
			ts: t0 + 1000,
			scopeKind: 'project',
			scopeKey: 'p1',
			summary: 'quantumflux note',
			entities: ['src/q.js'],
			status: 'ok',
			gitBranch: 'main',
			gitHead: 'h2',
			meta: { files: ['src/q.js'], fileBlobs: { 'src/q.js': '2'.repeat(40) } },
		})

		const baseline = store.searchToolDigests({
			query: 'quantumflux',
			scope: { kind: 'project', key: 'p1' },
			limit: 5,
		})
		const rrfNoSup = store.searchToolDigests({
			query: 'quantumflux',
			scope: { kind: 'project', key: 'p1' },
			limit: 5,
			rankMode: 'rrf',
		})
		assert.deepEqual(
			rrfNoSup.map((r) => r.id),
			baseline.map((r) => r.id),
			'rrf fallback must match exact BM25 order when no rows are superseded',
		)
		assert.equal(baseline[0].id, id1)
		assert.equal(baseline[1].id, id2)

		// Supersede id1 -> active id2 MUST now rank ahead of superseded id1
		assert.deepEqual(store.markSupersededDigests(id2, { isGitAncestor: () => true }), [id1])
		const after = store.searchToolDigests({
			query: 'quantumflux',
			scope: { kind: 'project', key: 'p1' },
			limit: 5,
		})
		assert.deepEqual(after.map((r) => r.id), [id2, id1])
	})
})
