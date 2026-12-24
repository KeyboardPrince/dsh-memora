import assert from 'node:assert/strict'
import test from 'node:test'

import {
	createToolDigestBuffer,
	distillTaskTitle,
	extractGitAnchor,
	extractTestSummary,
	projectDigestForPanel,
	resolveDigestTaskHint,
	summarizeCommand,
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
	assert.ok(Array.from(resolveDigestTaskHint('继续', { files: ['a-very-long-file-name-that-exceeds-the-limit.js', 'b.js'], totalFiles: 2 })).length <= 96)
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
	assert.equal(digest.summary.includes('任务:'), false)
	assert.equal(digest.summary.includes('C:\\Users'), false)
	assert.equal(digest.meta.summaryVersion, 2)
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

test('resolveDigestTaskHint compacts relative @path references without losing action words or mangling emails/npm scopes', () => {
	assert.equal(
		resolveDigestTaskHint('@docs/plans/2026-12-21-raw-slimming-redesign.md 审查这份 plan'),
		'2026-12-21-raw-slimming-redesign.md 审查这份 plan',
	)
	assert.equal(resolveDigestTaskHint('@./foo.md 检查格式'), 'foo.md 检查格式')
	assert.equal(resolveDigestTaskHint('@README.md 更新安装说明'), 'README.md 更新安装说明')
	assert.equal(resolveDigestTaskHint('@docs/plan.md，帮我看看'), 'plan.md，帮我看看')
	assert.equal(resolveDigestTaskHint('联系 foo@bar.com 处理 @scope/pkg 升级'), '联系 foo@bar.com 处理 @scope/pkg 升级')
})

test('tool_digest packs 4 files and 2 long inline commands atomically with no mid-sentence ellipsis or task duplication', () => {
	const buf = createToolDigestBuffer()
	const sid = 'sess-inline'
	buf.record(sid, {
		type: 'user/message',
		seq: 1,
		time: 1000,
		data: {
			id: 'u1',
			source: { kind: 'user' },
			content: [{ type: 'text', text: '优化 `client.js` 中「原话搜索」（含「引号高亮」与分页游标刷新）' }],
		},
	})
	for (const [i, file] of [
		'src/tool-digest.js',
		'src/store-raw.js',
		'src/panel.js',
		'test/tool-digest-quality.test.js',
	].entries()) {
		buf.record(sid, {
			type: 'tool/ptc-dispatch',
			seq: 2 + i,
			time: 1100 + i,
			data: { name: 'edit_file', arguments: { path: file }, isError: false },
		})
	}
	const longInlineCmd =
		'node --input-type=module -e "import { tokenizeForIndex } from \'./src/tokenize.js\'; console.log(tokenizeForIndex(\'uniqueDeepParamToken\'))"'
	buf.record(sid, {
		type: 'tool/ptc-dispatch-start',
		seq: 10,
		time: 1200,
		data: { name: 'pwsh', subCallId: 'c1', arguments: { command: longInlineCmd, description: '验证分词边界' } },
	})
	buf.record(sid, {
		type: 'tool/ptc-dispatch',
		seq: 11,
		time: 1201,
		data: { name: 'pwsh', subCallId: 'c1', content: 'ok', isError: false },
	})
	buf.record(sid, {
		type: 'tool/ptc-dispatch-start',
		seq: 12,
		time: 1202,
		data: {
			name: 'pwsh',
			subCallId: 'c2',
			arguments: { command: 'cd C:\\repo && npm test 2>&1 | Select-Object -Last 15', description: '运行测试' },
		},
	})
	buf.record(sid, {
		type: 'tool/ptc-dispatch',
		seq: 13,
		time: 1203,
		data: { name: 'pwsh', subCallId: 'c2', content: 'pass 300, fail 0', isError: false },
	})

	const digest = buf.drain(sid)
	assert.ok(digest)
	assert.equal(digest.meta.summaryVersion, 2)
	assert.equal(digest.summary.includes('任务:'), false)
	assert.equal(digest.summary.includes('…'), false)
	assert.equal(digest.summary.includes('tokenizeF…'), false)
	assert.ok(digest.summary.includes('tokenizeForIndex'))
	assert.match(digest.summary, /\[300\/300\]/)
	assert.match(digest.summary, /✓/)
	assert.ok(digest.meta.commands[0].cmd.length > 64, 'stored cmd must keep > 64 chars')
	assert.equal(digest.meta.commands[0].displayCmd, 'node -e (tokenizeForIndex)')
	assert.equal(summarizeCommand(longInlineCmd), 'node -e (tokenizeForIndex)')
})

test('tool_digest session dedup includes taskHint so different tasks with identical edits/commands both emit', () => {
	const buf = createToolDigestBuffer()
	const sid = 'sess-dedup-task'
	const emitTurn = (seq, prompt) => {
		buf.record(sid, {
			type: 'user/message',
			seq,
			time: 1000 + seq * 10,
			data: { id: 'u' + seq, source: { kind: 'user' }, content: [{ type: 'text', text: prompt }] },
		})
		buf.record(sid, {
			type: 'tool/ptc-dispatch',
			seq: seq + 1,
			time: 1005 + seq * 10,
			data: { name: 'edit_file', arguments: { path: 'src/panel.js' }, isError: false },
		})
		buf.record(sid, {
			type: 'tool/ptc-dispatch',
			seq: seq + 2,
			time: 1008 + seq * 10,
			data: { name: 'pwsh', arguments: { command: 'npm test' }, isError: false },
		})
		return buf.drain(sid)
	}
	const first = emitTurn(1, '第一轮修复标题截断')
	const second = emitTurn(10, '第二轮优化分页逻辑')
	assert.ok(first)
	assert.ok(second)
	assert.notEqual(first.taskHint, second.taskHint)
})

test('projectDigestForPanel restores legacy truncated taskHint, summary, and errorSigs command losslessly', () => {
	const legacyRow = {
		id: 'd_legacy',
		taskHint: '@docs/plans/2026-12-21-raw-slimming-redesign.md…',
		summary: '修改文件: src/a.js；执行命令: node --input-type=module -e "import { tokenizeF…) ✗；任务: @docs/plans/2026-12-21-raw-slimming-redesign.md…',
		meta: {
			files: ['src/a.js'],
			commands: [
				{
					category: '测试',
					cmd: 'node --input-type=module -e "import { tokenizeForIndex } from …',
					description: '验证分词边界',
					ok: false,
				},
			],
			errors: ['AssertionError: boom'],
			errorSigs: [
				{
					cmdNorm:
						'node --input-type=module -e "import { tokenizeForIndex } from \'./src/tokenize.js\'; console.log(1)"',
				},
			],
		},
	}
	const userText = '@docs/plans/2026-12-21-raw-slimming-redesign.md 审查这份 plan'
	const projected = projectDigestForPanel(legacyRow, userText)
	assert.equal(projected.taskHintDisplay, '2026-12-21-raw-slimming-redesign.md 审查这份 plan')
	assert.equal(projected.summaryDisplay.includes('任务:'), false)
	assert.equal(projected.summaryDisplay.includes('tokenizeF…'), false)
	assert.equal(projected.meta.commands[0].displayCmd, 'node -e (tokenizeForIndex)')
	assert.ok(projected.meta.commands[0].cmd.includes("console.log(1)"))

	// Mismatched userText must NOT overwrite truncated legacy taskHint.
	const mismatched = projectDigestForPanel(legacyRow, '完全不相关的另一轮用户消息')
	assert.equal(mismatched.taskHintDisplay, legacyRow.taskHint)
})

test('distillTaskTitle handles short prompts, explanatory parens, lists, background openers, courtesy prefixes, backticks, and fallbacks', () => {
	const cases = [
		{
			name: 'short prompt <= 56 chars untouched',
			input: '修复 SQLite 锁冲突并补全单测',
			context: {},
			expected: '修复 SQLite 锁冲突并补全单测',
		},
		{
			name: 'case 1: strips explanatory parens and picks clean action clause without ellipsis',
			input:
				'优化 `client.js` 中「原话搜索」（含「全部对话 / 我说的 / 工程摘要」三个子视图）左侧栏顶部的筛选区布局，将其从当前容易掉行的双排结构收拢为紧凑单排并同步更新样式',
			context: {},
			expected: '优化 `client.js` 中「原话搜索」左侧栏顶部的筛选区布局',
		},
		{
			name: 'case 2: skips background + negative constraint and folds explicit numbered list',
			input:
				'基于当前 `dsh-memora` 仓库的 `HEAD`（不要改动「时间线」与「工程摘要」两处现有的外框和间距规范），只修复以下 3 个问题：\n1. 筛选区折行\n2. 标题截断\n3. 图标对齐',
			context: {},
			expected: '只修复筛选区折行 等 3 项',
		},
		{
			name: 'background-first prompt picks action clause',
			input:
				'现在详情页有个很明显的布局问题，会导致工具栏上的按钮文字在窄屏窗口下被挤成两行并遮挡部分状态标签。帮我把筛选区收拢成一行。',
			context: {},
			expected: '帮我把筛选区收拢成一行',
		},
		{
			name: 'courtesy prefix strips only prefix',
			input: '好的，那就帮我把筛选区改一下。',
			context: {},
			expected: '那就帮我把筛选区改一下。',
		},
		{
			name: 'dangling 只修复… rejected by quality gate and falls back to structured title',
			input: '只修复…',
			context: { files: ['src/panel.js', 'client.js'], totalFiles: 2 },
			expected: '修改 src/panel.js、client.js',
		},
		{
			name: 'dangling candidate falls back to command description first',
			input: '只修复…',
			context: {
				commands: [{ description: '运行筛选区回归测试', cmd: 'npm test' }],
				files: ['src/panel.js'],
			},
			expected: '运行筛选区回归测试',
		},
		{
			name: 'backtick code spans containing parens and commas are preserved intact',
			input:
				'重构 `formatTitle(a, b)`（含旧版兼容逻辑与边界检查的说明文字）的调用路径，将其统一收敛到公共工具模块以便后续复用和维护',
			context: {},
			expected: '重构 `formatTitle(a, b)`的调用路径',
		},
	]

	for (const tc of cases) {
		const actual = distillTaskTitle(tc.input, tc.context)
		assert.equal(actual, tc.expected, tc.name)
		assert.ok(!actual.endsWith('…'), `${tc.name}: should not end with ellipsis`)
	}
})

test('tool_digest stores distilled meta.taskTitle without altering task_hint, summary, or session dedup', () => {
	const buf = createToolDigestBuffer()
	const sid = 'sess-distill-invariant'
	const longPrompt =
		'基于当前 `dsh-memora` 仓库的 `HEAD`（不要改动「时间线」与「工程摘要」两处现有的外框和间距规范），只修复以下 3 个问题：\n1. 筛选区折行\n2. 标题截断\n3. 图标对齐'
	buf.record(sid, {
		type: 'user/message',
		seq: 1,
		time: 1000,
		data: { id: 'u1', source: { kind: 'user' }, content: [{ type: 'text', text: longPrompt }] },
	})
	buf.record(sid, {
		type: 'tool/ptc-dispatch',
		seq: 2,
		time: 1100,
		data: { name: 'edit_file', arguments: { path: 'src/panel.js' }, isError: false },
	})
	const digest = buf.drain(sid)
	assert.ok(digest)
	assert.equal(digest.taskHint, resolveDigestTaskHint(longPrompt.replace(/\s+/g, ' ').trim()))
	assert.equal(digest.meta.taskTitle, '只修复筛选区折行 等 3 项')
	assert.equal(digest.summary.includes('任务:'), false)
	assert.ok(Array.from(digest.taskHint).length <= 96)

	// Re-emitting exact same turn deduplicates identically.
	buf.record(sid, {
		type: 'user/message',
		seq: 10,
		time: 2000,
		data: { id: 'u2', source: { kind: 'user' }, content: [{ type: 'text', text: longPrompt }] },
	})
	buf.record(sid, {
		type: 'tool/ptc-dispatch',
		seq: 11,
		time: 2100,
		data: { name: 'edit_file', arguments: { path: 'src/panel.js' }, isError: false },
	})
	assert.equal(buf.drain(sid), null)

	// projectDigestForPanel prefers meta.taskTitle identically in list and detail views.
	const listProjected = projectDigestForPanel({ taskHint: digest.taskHint, summary: digest.summary, meta: digest.meta })
	const detailProjected = projectDigestForPanel({ taskHint: digest.taskHint, summary: digest.summary, meta: digest.meta }, longPrompt)
	assert.equal(listProjected.taskHintDisplay, '只修复筛选区折行 等 3 项')
	assert.equal(detailProjected.taskHintDisplay, '只修复筛选区折行 等 3 项')
})

test('projectDigestForPanel distills legacy rows with and without userText', () => {
	const fullPrompt =
		'优化 `client.js` 中「原话搜索」（含「全部对话 / 我说的 / 工程摘要」三个子视图）左侧栏顶部的筛选区布局，将其从当前容易掉行的双排结构收拢为紧凑单排'
	const legacyRow = {
		id: 'd_legacy_distill',
		taskHint:
			'优化 `client.js` 中「原话搜索」（含「全部对话 / 我说的 / 工程摘要」三个子视图）左侧栏顶部的筛选区布局，将其从当前容易掉行的双排结构收拢为紧凑单排',
		summary: '修改文件: client.js',
		meta: { files: ['client.js'], fileCount: 1 },
	}
	const listProjected = projectDigestForPanel(legacyRow)
	assert.equal(listProjected.taskHintDisplay, '优化 `client.js` 中「原话搜索」左侧栏顶部的筛选区布局')

	const detailProjected = projectDigestForPanel(legacyRow, fullPrompt)
	assert.equal(detailProjected.taskHintDisplay, '优化 `client.js` 中「原话搜索」左侧栏顶部的筛选区布局')

	// Legacy dangling truncated row without userText falls back safely to structured meta title.
	const danglingLegacy = {
		id: 'd_legacy_dangling',
		taskHint: '只修复…',
		summary: '修改文件: src/panel.js',
		meta: { files: ['src/panel.js'], fileCount: 1 },
	}
	const danglingProjected = projectDigestForPanel(danglingLegacy)
	assert.equal(danglingProjected.taskHintDisplay, '修改 src/panel.js')
})
