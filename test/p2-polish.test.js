import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { extractRelativeDateAnchor } from '../src/graph.js'
import { renderSearchMarkdown } from '../src/host-tools.js'
import { adjudicateProactiveWithRerank, formatRecallInjection } from '../src/proactive.js'
import { SCOPE_PERSON, SCOPE_PROJECT } from '../src/scope.js'
import { openStore } from '../src/store.js'
import { captureGitFileBlobs, createToolDigestBuffer } from '../src/tool-digest.js'

function makeTempDir(prefix) {
	return mkdtempSync(join(tmpdir(), prefix))
}

test('P2-1: captureGitFileBlobs uses pure Node SHA-1 cache matching git hash-object', () => {
	const repo = makeTempDir('memora-p2-blob-repo-')
	const nonRepo = makeTempDir('memora-p2-blob-nonrepo-')
	try {
		const git = (args) =>
			execFileSync('git', ['-c', `safe.directory=${repo.replaceAll('\\', '/')}`, ...args], {
				cwd: repo,
				encoding: 'utf8',
			})
		git(['init'])
		writeFileSync(join(repo, 'app.js'), 'export const v = 1\n')
		const expectedOid = git(['hash-object', 'app.js']).trim()

		const first = captureGitFileBlobs(repo, ['app.js', '../escape.js', 'missing.js'])
		assert.equal(first['app.js'], expectedOid)
		assert.equal(first['../escape.js'], undefined)
		assert.equal(first['missing.js'], undefined)

		// Second call hits cache and returns identical OID
		const second = captureGitFileBlobs(repo, ['app.js'])
		assert.equal(second['app.js'], expectedOid)

		// Modifying file content with different size invalidates cache immediately
		writeFileSync(join(repo, 'app.js'), 'export const v = 222\n')
		const expectedOid2 = git(['hash-object', 'app.js']).trim()
		const third = captureGitFileBlobs(repo, ['app.js'])
		assert.equal(third['app.js'], expectedOid2)
		assert.notEqual(third['app.js'], expectedOid)

		// Non-git directory returns {}
		writeFileSync(join(nonRepo, 'x.js'), 'x\n')
		assert.deepEqual(captureGitFileBlobs(nonRepo, ['x.js']), {})
	} finally {
		rmSync(repo, { recursive: true, force: true })
		rmSync(nonRepo, { recursive: true, force: true })
	}
})

test('P2-1 & P2-2: renderSearchMarkdown annotates codeDrifted and fixPairs without dropping rows', () => {
	const out = renderSearchMarkdown(
		{ query: 'TypeError' },
		{
			ok: true,
			hits: 0,
			rows: [],
			digests: [
				{
					id: 'd_1',
					date: '2026-12-28',
					summary: '修复构建报错',
					codeDrifted: true,
					changedFiles: ['src/app.js', 'src/util.js'],
					fixPairs: [{ error: 'TypeError: x is undefined', fixCmd: 'npm test', files: ['src/app.js'] }],
				},
			],
		},
	)
	const text = out[0]?.text ?? ''
	assert.match(text, /\[文件已变更: app\.js, util\.js\]/)
	assert.match(text, /修复参考: npm test（app\.js）/)
})

test('P2-2: tool-digest records same-turn fixPairs and cross-turn resolution attaches fixPairs', () => {
	const buffer = createToolDigestBuffer()
	buffer.record('s1', {
		type: 'user/message',
		seq: 1,
		time: 1000,
		data: { source: { kind: 'user' }, content: '修复 test/a.test.js 断言失败' },
	})
	buffer.record('s1', {
		type: 'tool/call',
		seq: 2,
		time: 1100,
		data: { name: 'run_command', callId: 'c1', arguments: { command: 'npm test' } },
	})
	buffer.record('s1', {
		type: 'tool/result',
		seq: 3,
		time: 1200,
		data: {
			name: 'run_command',
			callId: 'c1',
			isError: true,
			content: 'FAIL test/a.test.js\nAssertionError: expected 1 to equal 2',
		},
	})
	buffer.record('s1', {
		type: 'tool/call',
		seq: 4,
		time: 1300,
		data: { name: 'edit_file', callId: 'c2', arguments: { path: 'src/a.js', target: '1', replacement: '2' } },
	})
	buffer.record('s1', {
		type: 'tool/result',
		seq: 5,
		time: 1400,
		data: { name: 'edit_file', callId: 'c2', isError: false, content: 'ok' },
	})
	buffer.record('s1', {
		type: 'tool/call',
		seq: 6,
		time: 1500,
		data: { name: 'run_command', callId: 'c3', arguments: { command: 'npm test' } },
	})
	buffer.record('s1', {
		type: 'tool/result',
		seq: 7,
		time: 1600,
		data: { name: 'run_command', callId: 'c3', isError: false, content: 'pass 5\nfail 0' },
	})
	const digest = buffer.drain('s1')
	assert.ok(digest)
	assert.equal(digest.status, 'fixed')
	assert.ok(Array.isArray(digest.meta?.fixPairs))
	assert.ok(digest.meta.fixPairs.length >= 1)
	assert.match(digest.meta.fixPairs[0].error, /AssertionError/)
	assert.equal(digest.meta.fixPairs[0].fixCmd, 'npm test')
	assert.ok(digest.meta.fixPairs[0].files.includes('src/a.js'))

	// Cross-turn resolution
	const dir = makeTempDir('memora-p2-crossturn-')
	const store = openStore(join(dir, 'mind.db'))
	try {
		const errId = store.insertToolDigest({
			sessionId: 's_cross',
			scopeKind: SCOPE_PROJECT,
			scopeKey: 'proj12345678',
			seq: 1,
			ts: 1000,
			status: 'error',
			summary: '运行测试失败',
			meta: {
				commands: [{ category: '测试', cmd: 'npm test', ok: false, tests: { executed: 1, passed: 0, failed: 1 } }],
				errors: ['ReferenceError: foo is not defined'],
				errorSigs: [{ sigKey: 'test|npm test|ReferenceError|*', verifyKind: 'test', cmdNorm: 'npm test', isFullSuite: true, codes: ['ReferenceError'] }],
			},
		})
		const fixId = store.insertToolDigest({
			sessionId: 's_cross',
			scopeKind: SCOPE_PROJECT,
			scopeKey: 'proj12345678',
			seq: 2,
			ts: 2000,
			status: 'ok',
			summary: '修改 src/foo.js 并通过测试',
			meta: {
				files: ['src/foo.js'],
				commands: [{ category: '测试', cmd: 'npm test', ok: true, tests: { executed: 1, passed: 1, failed: 0 } }],
			},
		})
		const res = store.resolvePriorDigestErrors(fixId)
		assert.ok(res.resolvedIds.includes(errId))
		const updatedErr = store.getToolDigest(errId)
		assert.equal(updatedErr.status, 'fixed')
		assert.ok(Array.isArray(updatedErr.meta?.fixPairs))
		assert.equal(updatedErr.meta.fixPairs[0].fixCmd, 'npm test')
		assert.deepEqual(updatedErr.meta.fixPairs[0].files, ['src/foo.js'])
	} finally {
		store.close()
		rmSync(dir, { recursive: true, force: true })
	}
})

test('P2-3: extractRelativeDateAnchor computes sidecar anchors from source ts without mutating stored text', () => {
	// Use explicit local timestamp: 2026-12-28 12:00:00 local time (Monday)
	const refTs = new Date(2026, 11, 28, 12, 0, 0).getTime()
	assert.equal(extractRelativeDateAnchor('昨天上线了新接口', refTs), '2026-12-27')
	assert.equal(extractRelativeDateAnchor('今天要发布版本', refTs), '2026-12-28')
	assert.equal(extractRelativeDateAnchor('前天遇到过崩溃', refTs), '2026-12-26')
	assert.equal(extractRelativeDateAnchor('明天切流量', refTs), '2026-12-29')
	assert.equal(extractRelativeDateAnchor('后天做回归', refTs), '2026-12-30')
	assert.equal(extractRelativeDateAnchor('上周完成迁移', refTs), '2026-12-21..2026-12-27')
	assert.equal(extractRelativeDateAnchor('本周重点重构', refTs), '2026-12-28..2027-01-03')
	assert.equal(extractRelativeDateAnchor('上月账单已结清', refTs), '2026-11')
	assert.equal(extractRelativeDateAnchor('deployed yesterday', refTs), '2026-12-27')
	assert.equal(extractRelativeDateAnchor('shipped last month', refTs), '2026-11')
	// Explicit absolute date suppresses relative anchor
	assert.equal(extractRelativeDateAnchor('昨天 2026-12-27 上线了', refTs), null)
	assert.equal(extractRelativeDateAnchor('2026年11月已完成', refTs), null)

	// Stored fact object/summary remains unmodified; dateAnchor is sidecar only
	const dir = makeTempDir('memora-p2-anchor-')
	const store = openStore(join(dir, 'mind.db'))
	try {
		store.upsertFact({
			scopeKind: SCOPE_PERSON,
			subject: '发布计划',
			predicate: '状态',
			object: '明天切流量',
			eventTs: refTs,
		})
		const hits = store.searchFacts({ query: '发布计划' })
		assert.equal(hits.length, 1)
		assert.equal(hits[0].object, '明天切流量')
		assert.equal(hits[0].dateAnchor, '2026-12-29')

		// Sidecar appears in search markdown & proactive injection block
		const md = renderSearchMarkdown(
			{ query: '发布计划' },
			{ ok: true, hits: 0, rows: [], facts: [{ ...hits[0], date: '2026-12-28' }] },
		)[0].text
		assert.match(md, /\[时间锚点: 2026-12-29\]/)

		const injected = formatRecallInjection({
			items: [{ kind: 'fact', line: '[事实 f_1 2026-12-28] 发布计划 · 状态：明天切流量', dateAnchor: '2026-12-29' }],
			mode: 'message',
		})
		assert.match(injected, /\[时间锚点: 2026-12-29\]/)
	} finally {
		store.close()
		rmSync(dir, { recursive: true, force: true })
	}
})

test('P2-4: adjudicateProactiveWithRerank marks retained Channel A items with rerankConfirmed', () => {
	const baseItems = [
		{ ref: 'topic:global:ops#s0', kind: 'topic', line: '[专题:ops > 构建约定] 使用 pnpm', reasonKind: 'hybrid', evidenceScore: 0.7, finalScore: 0.7 },
	]
	const wideCandidates = [
		{ ref: 'topic:global:arch#s0', kind: 'topic', line: '[专题:arch > 架构] 分层设计', vectorSim: 0.55 },
	]
	const ceProbsByRef = new Map([
		['topic:global:ops#s0', 0.92],
		['topic:global:arch#s0', 0.88],
	])
	const kept = adjudicateProactiveWithRerank({ baseItems, wideCandidates, ceProbsByRef, recallPreset: 'balanced' })
	const itemA = kept.find((i) => i.ref === 'topic:global:ops#s0')
	const itemB = kept.find((i) => i.ref === 'topic:global:arch#s0')
	assert.equal(itemA?.rerankConfirmed, true)
	assert.equal(itemA?.reasonKind, 'hybrid')
	assert.equal(itemB?.reasonKind, 'rerank')
})

test('P2-5: pruneTopicAuxEmbeddings supports scope isolation and deleting the last topic file', () => {
	const dir = makeTempDir('memora-p2-prune-')
	const home = join(dir, 'home')
	mkdirSync(home, { recursive: true })
	const store = openStore(join(dir, 'mind.db'))
	try {
		const vec = new Float32Array([1, 0, 0, 0])
		const wsA = 'aaaa11112222'
		const wsB = 'bbbb33334444'

		store.upsertAuxEmbedding({ refType: 'topic', refId: 'global:old-topic#s0', scopeKind: SCOPE_PERSON, scopeKey: '', textHash: 'h1', embedding: vec, ts: 1 })
		store.upsertAuxEmbedding({ refType: 'topic', refId: 'global:keep-topic#s0', scopeKind: SCOPE_PERSON, scopeKey: '', textHash: 'h2', embedding: vec, ts: 1 })
		store.upsertAuxEmbedding({ refType: 'topic', refId: `${wsA}:only-topic#s0`, scopeKind: SCOPE_PROJECT, scopeKey: wsA, textHash: 'h3', embedding: vec, ts: 1 })
		store.upsertAuxEmbedding({ refType: 'topic', refId: `${wsB}:other-topic#s0`, scopeKind: SCOPE_PROJECT, scopeKey: wsB, textHash: 'h4', embedding: vec, ts: 1 })

		// Scoped prune with global + wsA (empty!) MUST remove old-topic & wsA's last topic,
		// while preserving keep-topic AND unscanned wsB!
		const removed = store.pruneTopicAuxEmbeddings(new Set(['global:keep-topic#s0']), {
			scopes: [
				{ scopeKind: SCOPE_PERSON, scopeKey: '' },
				{ scopeKind: SCOPE_PROJECT, scopeKey: wsA },
			],
		})
		assert.equal(removed, 2)
		assert.equal(store.getAuxEmbeddingMeta('topic', 'global:old-topic#s0'), null)
		assert.ok(store.getAuxEmbeddingMeta('topic', 'global:keep-topic#s0'))
		assert.equal(store.getAuxEmbeddingMeta('topic', `${wsA}:only-topic#s0`), null)
		assert.ok(store.getAuxEmbeddingMeta('topic', `${wsB}:other-topic#s0`), 'unscanned workspace must not be pruned')

		// Empty scopes array is a safe no-op
		assert.equal(store.pruneTopicAuxEmbeddings(new Set(), { scopes: [] }), 0)
		assert.ok(store.getAuxEmbeddingMeta('topic', `${wsB}:other-topic#s0`))
	} finally {
		store.close()
		rmSync(dir, { recursive: true, force: true })
	}
})
