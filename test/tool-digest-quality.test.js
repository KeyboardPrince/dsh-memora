import assert from 'node:assert/strict'
import test from 'node:test'

import {
	createToolDigestBuffer,
	extractGitAnchor,
	extractTestSummary,
	resolveDigestTaskHint,
} from '../src/tool-digest.js'

test('tool_digest filters ToolArgsError, FsError, CodeRunFailedError and transient apply_patch retries', () => {
	const buf = createToolDigestBuffer()
	const sid = 'sess-noise'
	buf.record(sid, {
		type: 'tool/ptc-dispatch',
		seq: 1,
		time: 1000,
		data: {
			name: 'apply_patch',
			arguments: { patch: '*** Update File: src/panel.js\n' },
			isError: true,
			error: 'ToolArgsError: invalid arguments: "arguments" must be an object',
		},
	})
	buf.record(sid, {
		type: 'tool/ptc-dispatch',
		seq: 2,
		time: 1100,
		data: {
			name: 'apply_patch',
			arguments: { patch: '*** Update File: src/panel.js\n' },
			isError: true,
			error: 'FsError: - operation 2 (update src/panel.js, patch line 12): cannot patch',
		},
	})
	buf.record(sid, {
		type: 'tool/ptc-dispatch',
		seq: 3,
		time: 1200,
		data: {
			name: 'apply_patch',
			arguments: { patch: '*** Update File: src/panel.js\n' },
			isError: false,
		},
	})
	const digest = buf.drain(sid)
	assert.ok(digest)
	assert.equal(digest.status, 'ok', 'transient apply_patch retries must not mark turn as fixed')
	assert.deepEqual(digest.meta.fixed, [])
	assert.deepEqual(digest.meta.errors, [])
	for (const bad of ['ToolArgsError', 'FsError', 'CodeRunFailedError']) {
		assert.ok(!digest.entities.includes(bad), `entities must not contain ${bad}`)
	}
})

test('tool_digest normalizes npm.cmd/npm and preserves final tests & git commits on long turns', () => {
	const buf = createToolDigestBuffer()
	const sid = 'sess-long'
	const files = [
		'a.js', 'b.js', 'c.js', 'd.js', 'e.js', 'f.js',
		'src/slim-snapshots.js', 'src/store-raw.js', 'client.js',
	]
	let seq = 1
	for (const f of files) {
		buf.record(sid, {
			type: 'tool/ptc-dispatch',
			seq: seq++,
			time: 1000 + seq * 10,
			data: { name: 'edit_file', arguments: { path: f }, isError: false },
		})
	}
	// Duplicate shim commands
	buf.record(sid, {
		type: 'tool/ptc-dispatch',
		seq: seq++,
		time: 2000,
		data: { name: 'pwsh', arguments: { command: 'npm run sync-locale' }, isError: false },
	})
	buf.record(sid, {
		type: 'tool/ptc-dispatch',
		seq: seq++,
		time: 2100,
		data: { name: 'pwsh', arguments: { command: 'npm.cmd run sync-locale' }, isError: false },
	})
	// Later test + git commit must survive into summary & meta.commands
	buf.record(sid, {
		type: 'tool/ptc-dispatch',
		seq: seq++,
		time: 2200,
		data: { name: 'pwsh', arguments: { command: 'node scripts/run-tests.mjs' }, isError: false },
	})
	buf.record(sid, {
		type: 'tool/ptc-dispatch',
		seq: seq++,
		time: 2300,
		data: { name: 'pwsh', arguments: { command: 'git commit -m "feat: task 8"' }, isError: false },
	})

	const digest = buf.drain(sid)
	assert.ok(digest)
	const syncCmds = digest.meta.commands.filter((c) => c.cmd.includes('sync-locale'))
	assert.equal(syncCmds.length, 1, 'npm and npm.cmd running the same script must deduplicate')
	assert.ok(digest.summary.includes('git commit') || digest.meta.commands.some((c) => c.cmd.includes('git commit')))
	assert.ok(digest.summary.includes('run-tests.mjs') || digest.meta.commands.some((c) => c.cmd.includes('run-tests.mjs')))
})

test('resolveDigestTaskHint replaces trivial continuation prompts with edited files or the primary command', () => {
	assert.equal(
		resolveDigestTaskHint('继续', { files: ['src/panel.js', 'src/panel-export.js'], totalFiles: 2 }),
		'修改 src/panel.js、src/panel-export.js',
	)
	assert.equal(
		resolveDigestTaskHint('继续', { files: ['a.js', 'b.js', 'c.js'], totalFiles: 6 }),
		'修改 a.js、b.js 等 6 个文件',
	)
	assert.equal(
		resolveDigestTaskHint('好的', { commands: [{ description: 'Lint and commit Task 2', cmd: 'npm run lint' }] }),
		'Lint and commit Task 2',
	)
	assert.equal(
		resolveDigestTaskHint('好的', { commands: [{ cmd: 'npm run lint' }] }),
		'npm run lint',
	)
	assert.equal(resolveDigestTaskHint('继续', { deliverables: ['reports/summary.md'] }), '交付 reports/summary.md')
})

test('resolveDigestTaskHint compacts a bare @path execution prompt', () => {
	assert.equal(
		resolveDigestTaskHint('@C:\\Users\\Administrator\\Desktop\\2026_12_20_post_105_hardening.md 执行吧'),
		'执行 2026_12_20_post_105_hardening.md',
	)
	assert.equal(resolveDigestTaskHint('执行 @/home/user/notes/plan.md'), '执行 plan.md')
})

test('resolveDigestTaskHint preserves descriptive prompts and falls back to the original when context is empty', () => {
	assert.equal(
		resolveDigestTaskHint('查一下：代码审查发现的 4 个风险点', { files: ['src/panel.js'] }),
		'查一下：代码审查发现的 4 个风险点',
	)
	assert.equal(resolveDigestTaskHint('继续', {}), '继续')
	assert.equal(resolveDigestTaskHint('', {}), '')
	assert.ok(Array.from(resolveDigestTaskHint('继续', { files: ['a-very-long-file-name-that-exceeds-the-limit.js', 'b.js'], totalFiles: 2 })).length <= 48)
})

test('tool_digest drains low-information task hints with resolved titles instead of the raw continuation', () => {
	const buf = createToolDigestBuffer()
	const sid = 'sess-hint'
	buf.record(sid, {
		type: 'user/message',
		seq: 1,
		time: 1000,
		data: { id: 'u1', source: { kind: 'user' }, content: [{ type: 'text', text: '@C:\\Users\\Administrator\\Desktop\\2026_12_20_post_105_hardening.md 执行吧' }] },
	})
	buf.record(sid, {
		type: 'tool/ptc-dispatch',
		seq: 2,
		time: 1100,
		data: { name: 'edit_file', arguments: { path: 'src/panel.js' }, isError: false },
	})
	const digest = buf.drain(sid)
	assert.ok(digest)
	assert.equal(digest.taskHint, '执行 2026_12_20_post_105_hardening.md')
	assert.ok(digest.summary.includes('执行 2026_12_20_post_105_hardening.md'))
	assert.equal(digest.summary.includes('C:\\Users'), false)
})

test('tool_digest keeps distinct multi-package paths and trims absolute paths', () => {
	const buf = createToolDigestBuffer()
	const sid = 'sess-paths'
	let seq = 1
	for (const path of [
		'packages/a/src/index.js',
		'packages/b/src/index.js',
		'C:\\Users\\Administrator\\Desktop\\plugin\\dsh-memora\\src\\panel.js',
	]) {
		buf.record(sid, {
			type: 'tool/ptc-dispatch',
			seq: seq++,
			time: 1000 + seq,
			data: { name: 'edit_file', arguments: { path }, isError: false },
		})
	}
	const digest = buf.drain(sid)
	assert.ok(digest)
	assert.deepEqual(digest.meta.files, [
		'packages/a/src/index.js',
		'packages/b/src/index.js',
		'plugin/dsh-memora/src/panel.js',
	])
})

test('extractTestSummary understands node, jest/vitest and compact pass/fail output', () => {
	assert.deepEqual(extractTestSummary('ℹ tests 262\nℹ pass 262\nℹ fail 0'), { passed: 262, failed: 0, total: 262, executed: 262 })
	assert.deepEqual(extractTestSummary('Tests: 1 failed, 11 passed, 12 total'), { passed: 11, failed: 1, total: 12, executed: 12 })
	assert.deepEqual(extractTestSummary('12 passing (34ms)\n2 failing'), { passed: 12, failed: 2, total: 14, executed: 14 })
	assert.deepEqual(extractTestSummary('pass 262, fail 0'), { passed: 262, failed: 0, total: 262, executed: 262 })
	assert.equal(extractTestSummary('all checks are clean'), null)
})

test('tool_digest stores test counts and git commit anchors in structured meta', () => {
	assert.deepEqual(extractGitAnchor('git commit -m "feat: x"', '[main 6c6433b] feat: x'), {
		branch: 'main',
		head: '6c6433b',
		subject: 'feat: x',
	})
	assert.deepEqual(extractGitAnchor('git rev-parse --short HEAD', '6c6433b\n'), { head: '6c6433b' })
	assert.deepEqual(extractGitAnchor('git status', 'On branch feature/x\n'), { branch: 'feature/x' })
	assert.deepEqual(extractGitAnchor('git status --short --branch', '## feature/y...origin/main\n'), { branch: 'feature/y' })

	const buf = createToolDigestBuffer()
	const sid = 'sess-structured'
	buf.record(sid, {
		type: 'tool/ptc-dispatch-start',
		seq: 1,
		time: 1000,
		data: { name: 'pwsh', subCallId: 'c1', arguments: { command: 'npm test', description: '运行测试' } },
	})
	buf.record(sid, {
		type: 'tool/ptc-dispatch',
		seq: 2,
		time: 1001,
		data: { name: 'pwsh', subCallId: 'c1', content: 'pass 262, fail 0', isError: false },
	})
	buf.record(sid, {
		type: 'tool/ptc-dispatch-start',
		seq: 3,
		time: 1002,
		data: { name: 'pwsh', subCallId: 'c2', arguments: { command: 'git commit -m "feat: x"' } },
	})
	buf.record(sid, {
		type: 'tool/ptc-dispatch',
		seq: 4,
		time: 1003,
		data: { name: 'pwsh', subCallId: 'c2', content: '[main 6c6433b] feat: x', isError: false },
	})

	const digest = buf.drain(sid)
	assert.ok(digest)
	assert.deepEqual(digest.meta.git, { branch: 'main', head: '6c6433b', subject: 'feat: x' })
	const testCommand = digest.meta.commands.find((command) => command.cmd === 'npm test')
	assert.deepEqual(testCommand.tests, { passed: 262, failed: 0, total: 262, executed: 262 })
	assert.match(digest.summary, /262\/262/)
})
