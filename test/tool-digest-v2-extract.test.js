import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, unlinkSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'

import { SCHEMA_VERSION, openDatabase } from '../src/db.js'
import { openStore } from '../src/store.js'
import {
	createToolDigestBuffer,
	extractTestSummary,
	extractDiffInfo,
	extractFailingTests,
	buildErrorSignatures,
	captureGitFileBlobs,
	charBigramSimilarity,
	isContinuationTaskHint,
} from '../src/tool-digest.js'

function makeTempDir(prefix) {
	return mkdtempSync(join(tmpdir(), prefix))
}

test('test_schema_v7_to_v8_atomic_migration', () => {
	const dir = makeTempDir('memora-v8-mig-')
	const dbPath = join(dir, 'mind.db')
	try {
		// Create a minimal v7 database without the 5 new v8 columns
		const rawDb = new DatabaseSync(dbPath)
		rawDb.exec(`CREATE TABLE tool_digest (
			id TEXT PRIMARY KEY,
			session_id TEXT,
			seq INTEGER,
			ts INTEGER NOT NULL,
			scope_kind TEXT NOT NULL,
			scope_key TEXT NOT NULL,
			summary TEXT NOT NULL,
			entities TEXT,
			deleted_at INTEGER DEFAULT NULL,
			retired_at INTEGER DEFAULT NULL,
			task_hint TEXT DEFAULT NULL,
			source_raw_ids TEXT DEFAULT NULL,
			status TEXT DEFAULT NULL,
			meta_json TEXT DEFAULT NULL
		)`)
		rawDb.exec(
			`INSERT INTO tool_digest (id, session_id, seq, ts, scope_kind, scope_key, summary, entities, status, meta_json)
			 VALUES ('d_legacy_1', 's1', 1, 1700000000000, 'project', 'p1', '修改文件: src/a.js', '["src/a.js"]', 'ok', NULL)`,
		)
		rawDb.exec('PRAGMA user_version = 7')
		rawDb.close()

		assert.equal(SCHEMA_VERSION, 9)
		const db = openDatabase(dbPath)
		try {
			assert.equal(Number(db.prepare('PRAGMA user_version').get().user_version), 9)
			const cols = new Set(db.prepare('PRAGMA table_info(tool_digest)').all().map((c) => c.name))
			for (const col of ['episode_id', 'superseded_by', 'supersession_reason', 'git_branch', 'git_head']) {
				assert.ok(cols.has(col), `missing column ${col}`)
			}
			const indexes = new Set(
				db
					.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'tool_digest'")
					.all()
					.map((r) => r.name),
			)
			for (const idx of [
				'idx_tool_digest_episode',
				'idx_tool_digest_superseded',
				'idx_tool_digest_active_scope',
			]) {
				assert.ok(indexes.has(idx), `missing index ${idx}`)
			}
			assert.equal(existsSync(dbPath + '.pre-v8.bak'), false, 'no pre-v8.bak should be created')
		} finally {
			db.close()
		}

		// Verify store decoding of legacy NULL meta_json row
		const store = openStore(dbPath)
		try {
			const res = store.listToolDigests({ scopeKind: 'project', scopeKey: 'p1' })
			assert.equal(res.rows.length, 1)
			const row = res.rows[0]
			assert.equal(row.id, 'd_legacy_1')
			assert.equal(row.meta, null)
			assert.equal(row.episodeId, null)
			assert.equal(row.supersededBy, null)
			assert.equal(row.supersessionReason, null)
			assert.equal(row.gitBranch, null)
			assert.equal(row.gitHead, null)
		} finally {
			store.close()
		}
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test('test_record_call_outcome_and_drain_meta_extraction', () => {
	const buf = createToolDigestBuffer()
	const sessionId = 's-extract-1'

	buf.record(sessionId, {
		type: 'user/message',
		seq: 1,
		time: 1000,
		data: { source: { kind: 'user' }, content: '修复 parseTokens 边界条件' },
	})

	// apply_patch edit with diff and symbol
	const patch = [
		'*** Begin Patch',
		'*** Update File: src/parser.js',
		'@@',
		'-function oldHelper(x) {',
		'-  return x',
		'-}',
		'+export function parseTokens(input) {',
		'+  return input.trim().split(/\\s+/)',
		'+}',
		'*** End Patch',
	].join('\n')
	buf.record(sessionId, {
		type: 'tool/call',
		seq: 2,
		time: 1100,
		data: { name: 'apply_patch', callId: 'c1', arguments: { input: patch } },
	})
	buf.record(sessionId, {
		type: 'tool/result',
		seq: 3,
		time: 1200,
		data: { name: 'apply_patch', callId: 'c1', isError: false, content: 'ok' },
	})

	// edit_file via ptc-dispatch (both start and finish fire -> must NOT double-count diffStats)
	const editArgs = {
		path: 'src/utils.js',
		old_string: 'const a = 1\n',
		new_string: 'export function helperFn() { return 2 }\nconst a = 2\n',
	}
	buf.record(sessionId, {
		type: 'tool/ptc-dispatch-start',
		seq: 4,
		time: 1300,
		data: { name: 'edit_file', subCallId: 'c2', arguments: editArgs },
	})
	buf.record(sessionId, {
		type: 'tool/ptc-dispatch',
		seq: 5,
		time: 1400,
		data: { name: 'edit_file', subCallId: 'c2', arguments: editArgs, isError: false, output: 'updated' },
	})

	// Oversized payload > 200KB must be safely skipped
	buf.record(sessionId, {
		type: 'tool/call',
		seq: 6,
		time: 1450,
		data: {
			name: 'edit_file',
			callId: 'c_big',
			arguments: { path: 'src/big.js', old_string: 'a'.repeat(210 * 1024), new_string: 'b'.repeat(210 * 1024) },
		},
	})

	// Failing npm test with failing test name and skipped count
	buf.record(sessionId, {
		type: 'tool/call',
		seq: 7,
		time: 1500,
		data: { name: 'pwsh', callId: 'c3', arguments: { command: 'npm test' } },
	})
	buf.record(sessionId, {
		type: 'tool/result',
		seq: 8,
		time: 1600,
		data: {
			name: 'pwsh',
			callId: 'c3',
			isError: true,
			stderr: [
				'✖ parseTokens handles empty input (2.1ms)',
				'AssertionError: Expected [] to equal [""]',
				'ℹ tests 10',
				'ℹ pass 8',
				'ℹ fail 1',
				'ℹ skipped 1',
			].join('\n'),
		},
	})

	const digest = buf.drain(sessionId)
	assert.ok(digest)
	assert.equal(digest.status, 'error')
	assert.ok(digest.meta.diffStats)
	// apply_patch: +3 -3; edit_file: +2 -1 (NOT doubled to +4 -2!)
	assert.equal(digest.meta.diffStats.added, 5)
	assert.equal(digest.meta.diffStats.removed, 4)
	assert.ok(Array.isArray(digest.meta.symbols))
	assert.ok(digest.meta.symbols.includes('parseTokens'))
	assert.ok(digest.meta.symbols.includes('helperFn'))
	assert.ok(Array.isArray(digest.meta.failingTests))
	assert.ok(digest.meta.failingTests.some((t) => t.includes('parseTokens handles empty input')))
	assert.ok(Array.isArray(digest.meta.errorSigs) && digest.meta.errorSigs.length > 0)
	assert.equal(digest.meta.errorSigs[0].verifyKind, 'test')
	const testCmd = digest.meta.commands.find((c) => c.category === '测试')
	assert.ok(testCmd?.tests)
	assert.equal(testCmd.tests.passed, 8)
	assert.equal(testCmd.tests.failed, 1)
	assert.equal(testCmd.tests.skipped, 1)
	assert.equal(testCmd.tests.executed, 9)
})

test('test_extended_extract_test_summary_skipped_and_zero_executed', () => {
	const nodeOut = 'ℹ tests 12\nℹ pass 10\nℹ fail 0\nℹ skipped 2'
	const n = extractTestSummary(nodeOut)
	assert.equal(n.passed, 10)
	assert.equal(n.failed, 0)
	assert.equal(n.total, 12)
	assert.equal(n.skipped, 2)
	assert.equal(n.executed, 10)

	const pytestOut = '3 passed, 1 failed, 2 skipped in 0.42s'
	const p = extractTestSummary(pytestOut)
	assert.equal(p.passed, 3)
	assert.equal(p.failed, 1)
	assert.equal(p.skipped, 2)
	assert.equal(p.executed, 4)

	assert.equal(extractTestSummary('[no test files]')?.executed, 0)
	assert.equal(extractTestSummary('No tests found, exiting with code 0')?.executed, 0)
	assert.equal(extractTestSummary('0 passed, 0 failed')?.executed, 0)
})

test('test_working_tree_blob_oid_and_fallbacks', () => {
	const repo = makeTempDir('memora-git-blobs-')
	const nonRepo = makeTempDir('memora-non-git-')
	try {
		const safeRepo = repo.replaceAll('\\', '/')
		const git = (args) =>
			execFileSync('git', ['-c', `safe.directory=${safeRepo}`, ...args], {
				cwd: repo,
				encoding: 'utf8',
				stdio: ['ignore', 'pipe', 'pipe'],
			})
		git(['init'])
		writeFileSync(join(repo, 'a.js'), 'export const a = 1\n')
		writeFileSync(join(repo, 'b.js'), 'export const b = 1\n')
		writeFileSync(join(repo, 'c.js'), 'export const c = 1\n')
		git(['add', '--', 'a.js', 'b.js', 'c.js'])
		git(['-c', 'user.email=test@example.com', '-c', 'user.name=Test', 'commit', '-m', 'init'])

		const headOidA = git(['rev-parse', 'HEAD:a.js']).trim()
		const headOidB = git(['rev-parse', 'HEAD:b.js']).trim()

		// Modify a.js & b.js WITHOUT committing; delete c.js
		writeFileSync(join(repo, 'a.js'), 'export const a = 2\n')
		writeFileSync(join(repo, 'b.js'), 'export const b = 2\n')
		unlinkSync(join(repo, 'c.js'))

		const blobs = captureGitFileBlobs(repo, ['a.js', 'b.js', 'c.js', 'a.js'], { timeoutMs: 500 })
		assert.ok(blobs['a.js'])
		assert.ok(blobs['b.js'])
		assert.equal(blobs['c.js'], undefined)
		assert.notEqual(blobs['a.js'], headOidA, 'must return working-tree blob OID, not HEAD')
		assert.notEqual(blobs['b.js'], headOidB, 'must return working-tree blob OID, not HEAD')
		assert.match(blobs['a.js'], /^[0-9a-f]{40,64}$/)

		// Non-Git directory returns {}
		writeFileSync(join(nonRepo, 'x.js'), 'x\n')
		assert.deepEqual(captureGitFileBlobs(nonRepo, ['x.js']), {})

		// Impossible timeout returns {} without throwing
		const timedOut = captureGitFileBlobs(repo, ['a.js'], { timeoutMs: 1 })
		assert.equal(typeof timedOut, 'object')
	} finally {
		rmSync(repo, { recursive: true, force: true })
		rmSync(nonRepo, { recursive: true, force: true })
	}
})

test('test_fts_v3_indexes_symbols_failing_tests_and_git', () => {
	const dir = makeTempDir('memora-fts-v3-')
	const dbPath = join(dir, 'mind.db')
	const store = openStore(dbPath)
	try {
		const id = store.insertToolDigest({
			sessionId: 's1',
			seq: 1,
			ts: Date.now(),
			scopeKind: 'project',
			scopeKey: 'p1',
			summary: '修改文件: src/engine.js；执行命令: npm test ✗',
			entities: ['src/engine.js'],
			status: 'error',
			gitBranch: 'feat/v2-digest',
			gitHead: 'abc1234567',
			meta: {
				files: ['src/engine.js'],
				symbols: ['reconcileQuantumCache'],
				failingTests: ['handles concurrent lock retry'],
				git: { branch: 'feat/v2-digest' },
			},
		})
		assert.ok(id)

		const ftsVer = Number(
			store.db.prepare("SELECT value FROM meta WHERE key = 'tool_digest_fts_schema'").get()?.value ?? 0,
		)
		// Trigger rebuild check if not yet written on fresh db
		store.searchToolDigests({ query: 'reconcileQuantumCache', scopeKind: 'project', scopeKey: 'p1' })
		const ftsVerAfter = Number(
			store.db.prepare("SELECT value FROM meta WHERE key = 'tool_digest_fts_schema'").get()?.value ?? 0,
		)
		assert.equal(Math.max(ftsVer, ftsVerAfter), 4)

		const symHits = store.searchToolDigests({
			query: 'reconcileQuantumCache',
			scopeKind: 'project',
			scopeKey: 'p1',
		})
		assert.equal(symHits.length, 1)
		assert.equal(symHits[0].id, id)

		const failHits = store.searchToolDigests({
			query: 'concurrent lock retry',
			scopeKind: 'project',
			scopeKey: 'p1',
		})
		assert.equal(failHits.length, 1)
		assert.equal(failHits[0].id, id)

		// Command description and > 64 char command arguments are both FTS-searchable in v4.
		const cmdDescId = store.insertToolDigest({
			sessionId: 's2',
			seq: 2,
			ts: Date.now(),
			scopeKind: 'project',
			scopeKey: 'p1',
			summary: '修改文件: src/search.js',
			entities: ['src/search.js'],
			status: 'ok',
			gitBranch: 'feat/unretire-branch',
			meta: {
				files: ['src/search.js'],
				commands: [
					{
						category: '脚本运行',
						description: '校验近重复阈值边界',
						cmd: 'node --input-type=module -e "import { tokenizeForIndex } from \'./src/tokenize.js\'; console.log(\'needleAfter65CharsToken\')"',
						ok: true,
					},
				],
			},
		})
		assert.equal(
			store.searchToolDigests({ query: '近重复阈值边界', scopeKind: 'project', scopeKey: 'p1' })[0]?.id,
			cmdDescId,
		)
		assert.equal(
			store.searchToolDigests({ query: 'needleAfter65CharsToken', scopeKind: 'project', scopeKey: 'p1' })[0]?.id,
			cmdDescId,
		)
		// unretireToolDigest must preserve gitBranch in FTS index.
		store.retireToolDigest(cmdDescId)
		store.unretireToolDigest(cmdDescId)
		assert.equal(
			store.searchToolDigests({ query: 'unretire-branch', scopeKind: 'project', scopeKey: 'p1' })[0]?.id,
			cmdDescId,
		)
	} finally {
		store.close()
		rmSync(dir, { recursive: true, force: true })
	}
})

test('test_extract_helpers_basics', () => {
	const diff = extractDiffInfo('write_file', {
		path: 'src/demo.js',
		content: 'export async function buildWidget(x) {\n  return x + 1\n}\n',
	})
	assert.ok(diff.added >= 3)
	assert.ok(diff.symbols.includes('buildWidget'))

	const failing = extractFailingTests('FAIL tests/a.test.js > parses unicode tokens\n✖ handles null input (4ms)')
	assert.ok(failing.length >= 1)

	const sigs = buildErrorSignatures(
		[{ cause: 'AssertionError: bad', codes: ['AssertionError'], category: '测试' }],
		[{ category: '测试', cmd: 'npm test', ok: false }],
		['src/demo.js'],
		failing,
	)
	assert.equal(sigs.length, 1)
	assert.equal(sigs[0].verifyKind, 'test')
	assert.equal(sigs[0].isFullSuite, true)

	assert.equal(isContinuationTaskHint('继续'), true)
	assert.equal(isContinuationTaskHint('修复 SQLite 锁冲突'), false)
	assert.ok(charBigramSimilarity('修复数据库锁', '修复数据库冲突') > 0.2)
	assert.equal(charBigramSimilarity('修复数据库锁', '添加前端样式'), 0)
})
