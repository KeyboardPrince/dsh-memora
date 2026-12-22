import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { openStore } from '../src/store.js'

function withTempStore(fn) {
	const dir = mkdtempSync(join(tmpdir(), 'memora-v2-res-'))
	const store = openStore(join(dir, 'mind.db'))
	try {
		fn(store)
	} finally {
		store.close()
		rmSync(dir, { recursive: true, force: true })
	}
}

function getById(store, id) {
	return store.listToolDigests({ scopeKind: 'project', scopeKey: 'p1', limit: 100 }).rows.find((r) => r.id === id) ?? null
}

test('test_cross_turn_tier_cmd_and_test_close_error', () => {
	withTempStore((store) => {
		const t0 = 1_700_000_000_000
		const errId = store.insertToolDigest({
			sessionId: 's1',
			seq: 1,
			ts: t0,
			scopeKind: 'project',
			scopeKey: 'p1',
			summary: '执行命令: npm test ✗',
			entities: ['src/auth.js', 'AssertionError'],
			status: 'error',
			gitBranch: 'main',
			gitHead: 'aaaa111',
			meta: {
				files: [],
				commands: [{ category: '测试', cmd: 'npm test', ok: false, tests: { passed: 4, failed: 1, total: 5, executed: 5 } }],
				errors: ['AssertionError: token mismatch'],
				failingTests: ['verifies refresh token'],
				errorSigs: [
					{
						sigKey: 'test|npm test|AssertionError|*',
						verifyKind: 'test',
						cmdNorm: 'npm test',
						isFullSuite: true,
						targetPath: 'src/auth.js',
						codes: ['AssertionError'],
						failingTests: ['verifies refresh token'],
					},
				],
			},
		})

		// > 6 turns and > 45 min later in same session
		const passId = store.insertToolDigest({
			sessionId: 's1',
			seq: 15,
			ts: t0 + 90 * 60 * 1000,
			scopeKind: 'project',
			scopeKey: 'p1',
			summary: '修改文件: src/auth.js；执行命令: npm test ✓',
			entities: ['src/auth.js'],
			status: 'ok',
			gitBranch: 'main',
			gitHead: 'aaaa111',
			meta: {
				files: ['src/auth.js'],
				commands: [{ category: '测试', cmd: 'npm test', ok: true, tests: { passed: 5, failed: 0, total: 5, executed: 5 } }],
				errors: [],
			},
		})

		const res = store.resolvePriorDigestErrors(passId)
		assert.deepEqual(res.resolvedIds, [errId])
		const oldRow = getById(store, errId)
		assert.equal(oldRow.status, 'fixed')
		assert.equal(oldRow.meta.resolution.state, 'fixed')
		assert.equal(oldRow.meta.resolution.tier, 'cmd')
		assert.equal(oldRow.meta.resolution.byDigestId, passId)

		const newRow = getById(store, passId)
		assert.deepEqual(newRow.meta.resolvedErrorIds, [errId])
	})
})

test('test_cross_turn_scans_all_error_signatures_and_prefers_full_suite', () => {
	withTempStore((store) => {
		const t0 = 1_700_000_000_000
		const errId = store.insertToolDigest({
			sessionId: 's-multi',
			seq: 1,
			ts: t0,
			scopeKind: 'project',
			scopeKey: 'p1',
			summary: '构建与测试均失败',
			entities: ['src/a.js', 'TypeError', 'AssertionError'],
			status: 'error',
			gitBranch: 'main',
			gitHead: 'h1',
			meta: {
				files: ['src/a.js'],
				commands: [
					{ category: '构建', cmd: 'npm run build', ok: false },
					{ category: '测试', cmd: 'npm test', ok: false, tests: { passed: 4, failed: 1, total: 5, skipped: 0, executed: 5 } },
				],
				failingTests: ['case A'],
				errorSigs: [
					{ sigKey: 'build|npm run build|TypeError|*', verifyKind: 'build', cmdNorm: 'npm run build', isFullSuite: false, targetPath: 'src/a.js', codes: ['TypeError'], failingTests: [] },
					{ sigKey: 'test|npm test|AssertionError|case A', verifyKind: 'test', cmdNorm: 'npm test', isFullSuite: true, targetPath: 'src/a.js', codes: ['AssertionError'], failingTests: ['case A'] },
				],
			},
		})
		const passId = store.insertToolDigest({
			sessionId: 's-multi',
			seq: 2,
			ts: t0 + 1000,
			scopeKind: 'project',
			scopeKey: 'p1',
			summary: '窄测后全量测试通过',
			entities: ['src/a.js'],
			status: 'ok',
			gitBranch: 'main',
			gitHead: 'h1',
			meta: {
				files: ['src/a.js'],
				commands: [
					{ category: '测试', cmd: 'node --test test/foo.test.js', ok: true, tests: { passed: 1, failed: 0, total: 1, skipped: 0, executed: 1 } },
					{ category: '测试', cmd: 'npm test', ok: true, tests: { passed: 5, failed: 0, total: 5, skipped: 0, executed: 5 } },
				],
				errors: [],
			},
		})

		const res = store.resolvePriorDigestErrors(passId)
		assert.deepEqual(res.resolvedIds, [errId])
		const oldRow = getById(store, errId)
		assert.equal(oldRow.status, 'fixed')
		assert.equal(oldRow.meta.resolution.state, 'fixed')
		assert.equal(oldRow.meta.resolution.byCmd, 'npm test')
	})
})

test('test_cross_turn_scope_and_zero_test_guards', () => {
	withTempStore((store) => {
		const t0 = 1_700_000_000_000
		const errId = store.insertToolDigest({
			sessionId: 's2',
			seq: 1,
			ts: t0,
			scopeKind: 'project',
			scopeKey: 'p1',
			summary: '执行命令: npm test ✗',
			entities: ['src/a.js'],
			status: 'error',
			gitBranch: 'main',
			gitHead: 'h1',
			meta: {
				files: ['src/a.js'],
				commands: [{ category: '测试', cmd: 'npm test', ok: false, tests: { passed: 8, failed: 2, total: 10, skipped: 0, executed: 10 } }],
				failingTests: ['case A', 'case B'],
				errorSigs: [
					{
						sigKey: 'test|npm test|AssertionError|src/a.js',
						verifyKind: 'test',
						cmdNorm: 'npm test',
						isFullSuite: true,
						targetPath: 'src/a.js',
						codes: ['AssertionError'],
						failingTests: ['case A', 'case B'],
					},
				],
			},
		})

		// 1) Zero executed tests must be rejected
		const zeroId = store.insertToolDigest({
			sessionId: 's2',
			seq: 2,
			ts: t0 + 1000,
			scopeKind: 'project',
			scopeKey: 'p1',
			summary: '修改文件: src/a.js；执行命令: npm test ✓',
			entities: ['src/a.js'],
			status: 'ok',
			gitBranch: 'main',
			gitHead: 'h1',
			meta: {
				files: ['src/a.js'],
				commands: [{ category: '测试', cmd: 'npm test', ok: true, tests: { passed: 0, failed: 0, total: 0, skipped: 0, executed: 0 } }],
			},
		})
		const zeroRes = store.resolvePriorDigestErrors(zeroId)
		assert.equal(zeroRes.resolvedIds.length, 0)
		assert.equal(getById(store, errId).status, 'error')

		// 2) Narrow single-test pass -> partially_fixed, MUST keep status === 'error'
		const narrowId = store.insertToolDigest({
			sessionId: 's2',
			seq: 3,
			ts: t0 + 2000,
			scopeKind: 'project',
			scopeKey: 'p1',
			summary: '修改文件: src/a.js；执行命令: node --test test/a.test.js ✓',
			entities: ['src/a.js'],
			status: 'ok',
			gitBranch: 'main',
			gitHead: 'h1',
			meta: {
				files: ['src/a.js'],
				commands: [
					{ category: '测试', cmd: 'node --test test/a.test.js', ok: true, tests: { passed: 1, failed: 0, total: 1, skipped: 0, executed: 1 } },
				],
			},
		})
		store.resolvePriorDigestErrors(narrowId)
		let oldRow = getById(store, errId)
		assert.equal(oldRow.status, 'error', 'partially_fixed MUST preserve status=error')
		assert.equal(oldRow.meta.resolution.state, 'partially_fixed')

		// 3) Full-suite rerun with increased skipped count -> partially_fixed, MUST keep status === 'error'
		const skipDeltaId = store.insertToolDigest({
			sessionId: 's2',
			seq: 4,
			ts: t0 + 3000,
			scopeKind: 'project',
			scopeKey: 'p1',
			summary: '修改文件: src/a.js；执行命令: npm test ✓',
			entities: ['src/a.js'],
			status: 'ok',
			gitBranch: 'main',
			gitHead: 'h1',
			meta: {
				files: ['src/a.js'],
				commands: [{ category: '测试', cmd: 'npm test', ok: true, tests: { passed: 8, failed: 0, total: 10, skipped: 2, executed: 8 } }],
			},
		})
		store.resolvePriorDigestErrors(skipDeltaId)
		oldRow = getById(store, errId)
		assert.equal(oldRow.status, 'error', 'skip-delta downgrade MUST preserve status=error')
		assert.equal(oldRow.meta.resolution.state, 'partially_fixed')
		assert.equal(oldRow.meta.resolution.reason, 'scope_or_skip_changed')
	})
})

test('test_cross_turn_verify_kind_and_flaky_guards', () => {
	withTempStore((store) => {
		const t0 = 1_700_000_000_000
		const errId = store.insertToolDigest({
			sessionId: 's3',
			seq: 1,
			ts: t0,
			scopeKind: 'project',
			scopeKey: 'p1',
			summary: '执行命令: npm test ✗',
			entities: ['src/b.js'],
			status: 'error',
			gitBranch: 'main',
			gitHead: 'h1',
			meta: {
				files: ['src/b.js'],
				commands: [{ category: '测试', cmd: 'npm test', ok: false }],
				errorSigs: [
					{
						sigKey: 'test|npm test|TypeError|src/b.js',
						verifyKind: 'test',
						cmdNorm: 'npm test',
						isFullSuite: true,
						targetPath: 'src/b.js',
						codes: ['TypeError'],
						failingTests: [],
					},
				],
			},
		})

		// Pass without any edit in between -> passed_without_edit, MUST keep status === 'error'
		const flakyId = store.insertToolDigest({
			sessionId: 's3',
			seq: 2,
			ts: t0 + 1000,
			scopeKind: 'project',
			scopeKey: 'p1',
			summary: '执行命令: npm test ✓',
			entities: [],
			status: 'ok',
			gitBranch: 'main',
			gitHead: 'h1',
			meta: {
				files: [],
				commands: [{ category: '测试', cmd: 'npm test', ok: true, tests: { passed: 5, failed: 0, total: 5, executed: 5 } }],
			},
		})
		store.resolvePriorDigestErrors(flakyId)
		const afterFlaky = getById(store, errId)
		assert.equal(afterFlaky.status, 'error', 'passed_without_edit MUST preserve status=error')
		assert.equal(afterFlaky.meta.resolution.state, 'passed_without_edit')

		// Cross-kind build pass cannot close test error even with an edit
		const buildId = store.insertToolDigest({
			sessionId: 's3',
			seq: 3,
			ts: t0 + 2000,
			scopeKind: 'project',
			scopeKey: 'p1',
			summary: '修改文件: src/b.js；执行命令: npm run build ✓',
			entities: ['src/b.js'],
			status: 'ok',
			gitBranch: 'main',
			gitHead: 'h1',
			meta: {
				files: ['src/b.js'],
				commands: [{ category: '构建', cmd: 'npm run build', ok: true }],
			},
		})
		store.resolvePriorDigestErrors(buildId)
		assert.equal(getById(store, errId).status, 'error')
		assert.equal(getById(store, errId).meta.resolution.state, 'passed_without_edit')
	})
})

test('test_cross_turn_git_ancestry_and_append_only_reopen', () => {
	withTempStore((store) => {
		const t0 = 1_700_000_000_000
		const errId = store.insertToolDigest({
			sessionId: 's4',
			seq: 1,
			ts: t0,
			scopeKind: 'project',
			scopeKey: 'p1',
			summary: '执行命令: npm test ✗',
			entities: ['src/c.js'],
			status: 'error',
			gitBranch: 'feat/x',
			gitHead: 'old111',
			meta: {
				files: ['src/c.js'],
				commands: [{ category: '测试', cmd: 'npm test', ok: false }],
				errorSigs: [
					{
						sigKey: 'test|npm test|AssertionError|src/c.js',
						verifyKind: 'test',
						cmdNorm: 'npm test',
						isFullSuite: true,
						targetPath: 'src/c.js',
						codes: ['AssertionError'],
						failingTests: ['c works'],
					},
				],
			},
		})

		// Non-ancestor HEAD -> invalidated_by_git_change, status stays 'error'
		const unrelatedId = store.insertToolDigest({
			sessionId: 's4',
			seq: 2,
			ts: t0 + 1000,
			scopeKind: 'project',
			scopeKey: 'p1',
			summary: '修改文件: src/c.js；执行命令: npm test ✓',
			entities: ['src/c.js'],
			status: 'ok',
			gitBranch: 'feat/x',
			gitHead: 'unrelated999',
			meta: {
				files: ['src/c.js'],
				commands: [{ category: '测试', cmd: 'npm test', ok: true, tests: { passed: 5, failed: 0, total: 5, executed: 5 } }],
			},
		})
		store.resolvePriorDigestErrors(unrelatedId, { isGitAncestor: () => false })
		let oldRow = getById(store, errId)
		assert.equal(oldRow.status, 'error', 'invalidated_by_git_change MUST preserve status=error')
		assert.equal(oldRow.meta.resolution.state, 'invalidated_by_git_change')

		// Ancestor commit advance -> fixed
		const fixId = store.insertToolDigest({
			sessionId: 's4',
			seq: 3,
			ts: t0 + 2000,
			scopeKind: 'project',
			scopeKey: 'p1',
			summary: '修改文件: src/c.js；执行命令: npm test ✓',
			entities: ['src/c.js'],
			status: 'ok',
			gitBranch: 'feat/x',
			gitHead: 'new222',
			meta: {
				files: ['src/c.js'],
				commands: [{ category: '测试', cmd: 'npm test', ok: true, tests: { passed: 5, failed: 0, total: 5, executed: 5 } }],
			},
		})
		store.resolvePriorDigestErrors(fixId, { isGitAncestor: (o, n) => o === 'old111' && n === 'new222' })
		oldRow = getById(store, errId)
		assert.equal(oldRow.status, 'fixed')

		// Regression: NEVER flip oldRow.status back to 'error'; annotate oldRow & link new row
		const regErrId = store.insertToolDigest({
			sessionId: 's4',
			seq: 4,
			ts: t0 + 3000,
			scopeKind: 'project',
			scopeKey: 'p1',
			summary: '执行命令: npm test ✗ (regression)',
			entities: ['src/c.js'],
			status: 'error',
			gitBranch: 'feat/x',
			gitHead: 'new222',
			meta: {
				files: ['src/c.js'],
				commands: [{ category: '测试', cmd: 'npm test', ok: false }],
				errorSigs: [
					{
						sigKey: 'test|npm test|AssertionError|src/c.js',
						verifyKind: 'test',
						cmdNorm: 'npm test',
						isFullSuite: true,
						targetPath: 'src/c.js',
						codes: ['AssertionError'],
						failingTests: ['c works'],
					},
				],
			},
		})
		const reopened = store.annotateRegressedErrors(regErrId)
		assert.deepEqual(reopened, [errId])
		const oldAfter = getById(store, errId)
		const newAfter = getById(store, regErrId)
		assert.equal(oldAfter.status, 'fixed', 'append-only invariant: NEVER flip fixed back to error')
		assert.equal(oldAfter.meta.reopenedBy, regErrId)
		assert.equal(oldAfter.meta.reopenedAt, t0 + 3000)
		assert.equal(newAfter.status, 'error')
		assert.equal(newAfter.meta.regressionOf, errId)
	})
})
