import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
	CORE_SECTIONS,
	L0_LONG_ENTRY_MIN_CHARS,
	SOFT_CORE_SECTIONS,
	findLongL0Entries,
} from '../src/consolidate.js'
import { createModelToolRegistrations } from '../src/host-tools.js'
import { BUDGET_REMINDER_RATIO, computeHealthReminders } from '../src/maintenance.js'
import {
	DEFAULT_GLOBAL_MEMORY_TEMPLATE,
	GLOBAL_MEMORY_PROMPT_MAX_CHARS,
	TOPIC_SCOPE_MAX_CHARS,
	WORKSPACE_MEMORY_PROMPT_MAX_CHARS,
	clipMarkdownForPrompt,
	defaultWorkspaceMemoryTemplate,
	effectiveCharCount,
	getStandingSourceStamp,
	isSubstantiveMarkdown,
	listTopicEntries,
	parseTopicScope,
	renderMuseMemoryStanding,
	resolveMusePaths,
	stripHtmlComments,
} from '../src/muse-files.js'
import {
	MUSE_MAINTAIN_NOTICE,
	WRITE_NEAR_BUDGET_RATIO,
	museGlobalMemoryTool,
} from '../src/muse-tools.js'
import { computeMarkdownDelta } from '../src/session-cache.js'

function makeTempHome() {
	return mkdtempSync(join(tmpdir(), 'dsh-memora-l0-gov-'))
}

test('stripHtmlComments removes single-line and multi-line HTML comments outside fences', () => {
	const input = [
		'## 项目定位',
		'<!-- single line comment -->',
		'正文第一行 <!-- inline comment --> 尾巴',
		'<!--',
		'multi line',
		'comment block',
		'-->',
		'正文第二行',
	].join('\n')
	assert.equal(
		stripHtmlComments(input),
		['## 项目定位', '正文第一行  尾巴', '正文第二行'].join('\n'),
	)
})

test('stripHtmlComments preserves HTML comments inside backtick and tilde fences and inline code', () => {
	const input = [
		'```html',
		'<!-- keep in backtick fence -->',
		'```',
		'~~~md',
		'<!-- keep in tilde fence -->',
		'~~~',
		'示例：`<!-- keep inline -->` 和 <!-- remove me -->',
	].join('\n')
	assert.equal(
		stripHtmlComments(input),
		[
			'```html',
			'<!-- keep in backtick fence -->',
			'```',
			'~~~md',
			'<!-- keep in tilde fence -->',
			'~~~',
			'示例：`<!-- keep inline -->` 和 ',
		].join('\n'),
	)
})

test('stripHtmlComments leaves unclosed comments and unclosed fences intact', () => {
	const unclosedComment = '前文\n<!-- 未闭合注释\n后文保留'
	assert.equal(stripHtmlComments(unclosedComment), unclosedComment)

	const unclosedFence = '前文\n```html\n<!-- 未闭合代码块中的注释 -->\n末尾'
	assert.equal(stripHtmlComments(unclosedFence), unclosedFence)
})

test('stripHtmlComments drops comment-only lines without phantom newlines', () => {
	const input = '<!--\n第一行\n第二行\n-->\n<!-- 单行 -->\n   <!-- 空白包裹 -->   '
	assert.equal(stripHtmlComments(input), '')
	assert.equal(effectiveCharCount(input), 0)
})

test('clipMarkdownForPrompt ignores HTML comments before checking maxChars', () => {
	const doc = '## 标题\n' + '<!-- ' + '注释'.repeat(80) + ' -->\n正文内容很短'
	const clipped = clipMarkdownForPrompt(doc, 30)
	assert.equal(clipped, '## 标题\n正文内容很短')
	assert.doesNotMatch(clipped, /较早内容较长已截断/)
})

test('isSubstantiveMarkdown and computeMarkdownDelta respect fences for HTML comments', () => {
	const commentOnly = '## 标题\n<!-- 只有注释 -->\n<!--\n多行注释\n-->'
	assert.equal(isSubstantiveMarkdown(commentOnly), false)

	const fencedComment = '## 标题\n```html\n<!-- 示例注释 -->\n```'
	assert.equal(isSubstantiveMarkdown(fencedComment), true)

	const delta = computeMarkdownDelta(
		'## 标题\n<!-- 旧注释 -->\n- 保留条目',
		'## 标题\n<!-- 新注释 -->\n- 保留条目\n```html\n<!-- 代码注释 -->\n```',
	)
	assert.deepEqual(delta.removed, [])
	assert.ok(delta.added.includes('<!-- 代码注释 -->'))
})

test('budgetFields warns accurately for overflow, nearBudget at 0.75, and ignores HTML comments', () => {
	assert.equal(WRITE_NEAR_BUDGET_RATIO, 0.75)
	assert.equal(BUDGET_REMINDER_RATIO, 0.85)
	assert.equal(GLOBAL_MEMORY_PROMPT_MAX_CHARS, 3000)
	assert.equal(WORKSPACE_MEMORY_PROMPT_MAX_CHARS, 2000)

	const home = makeTempHome()
	try {
		const overText = '甲'.repeat(3050)
		const over = museGlobalMemoryTool(home, { text: overText })
		assert.equal(over.ok, true)
		assert.equal(over.truncatedInPrompt, true)
		assert.equal(over.nearBudget, true)
		assert.equal(over.ratio, Number((3050 / 3000).toFixed(4)))
		assert.match(over.warning, /已超出常驻注入上限（3000 字）50 字/)
		assert.match(over.warning, /置顶与最新尾部条目/)
		assert.doesNotMatch(over.warning, /超出上限的末尾内容下轮不会被注入/)

		const nearText = '乙'.repeat(Math.ceil(3000 * 0.75))
		const near = museGlobalMemoryTool(home, { text: nearText })
		assert.equal(near.truncatedInPrompt, false)
		assert.equal(near.nearBudget, true)
		assert.match(near.warning, /topic/)

		const underText = '丙'.repeat(Math.ceil(3000 * 0.75) - 1)
		const under = museGlobalMemoryTool(home, { text: underText })
		assert.equal(under.truncatedInPrompt, false)
		assert.equal(under.nearBudget, false)
		assert.equal(under.warning, undefined)

		const commentPadded = '短正文\n<!-- ' + '注'.repeat(3500) + ' -->'
		const padded = museGlobalMemoryTool(home, { text: commentPadded })
		assert.equal(padded.truncatedInPrompt, false)
		assert.equal(padded.nearBudget, false)
		assert.equal(padded.warning, undefined)
	} finally {
		rmSync(home, { recursive: true, force: true })
	}
})

test('default templates, consolidation core/soft-core sets, notice, and tool descriptions match Task 3 spec', () => {
	assert.match(DEFAULT_GLOBAL_MEMORY_TEMPLATE, /## 关于你/)
	assert.match(DEFAULT_GLOBAL_MEMORY_TEMPLATE, /## 跨项目规则/)
	assert.doesNotMatch(DEFAULT_GLOBAL_MEMORY_TEMPLATE, /## 跨项目记忆/)

	const wsTemplate = defaultWorkspaceMemoryTemplate('demo')
	assert.match(wsTemplate, /## 项目定位/)
	assert.match(wsTemplate, /## 当前高层状态/)
	assert.match(wsTemplate, /## 核心边界/)
	assert.match(wsTemplate, /topics\/<topic>\.md/)
	assert.match(wsTemplate, /> 适用范围：/)
	assert.doesNotMatch(wsTemplate, /## 关键约定与踩坑/)

	for (const h of ['关于你', '这是什么', '项目定位', '核心边界']) {
		assert.equal(CORE_SECTIONS.has(h), true, `CORE_SECTIONS should include ${h}`)
	}
	for (const h of ['当前状态', '当前高层状态']) {
		assert.equal(SOFT_CORE_SECTIONS.has(h), true, `SOFT_CORE_SECTIONS should include ${h}`)
	}

	assert.ok(Array.from(MUSE_MAINTAIN_NOTICE).length <= 280)
	const cjkCount = (MUSE_MAINTAIN_NOTICE.match(/[\u4e00-\u9fff]/g) ?? []).length
	assert.ok(cjkCount >= 60 && cjkCount <= 135, `unexpected CJK count: ${cjkCount}`)
	assert.doesNotMatch(MUSE_MAINTAIN_NOTICE, /\n/)
	assert.doesNotMatch(MUSE_MAINTAIN_NOTICE, /old_text|new_text|append|section|mind_identity_write|mind_soul_write/)
	assert.match(MUSE_MAINTAIN_NOTICE, /专题/)
	assert.match(MUSE_MAINTAIN_NOTICE, /瞬时流水/)

	const registered = new Map()
	const regs = createModelToolRegistrations({
		defineTool: (spec) => spec,
		getStore: () => null,
		projectRootForSession: () => '',
		scopeForRoot: () => null,
		memoryEnabled: () => true,
		embedQuery: async () => null,
		onIdentitySaved: () => {},
	})
	const fakeTools = { register(spec) { registered.set(spec.name, spec); return () => {} } }
	for (const [, factory] of regs) factory(fakeTools)

	const projDesc = registered.get('mind_project_note_write')?.description ?? ''
	const globDesc = registered.get('mind_global_note_write')?.description ?? ''
	for (const desc of [projDesc, globDesc]) {
		assert.match(desc, /commit hash/i)
		assert.match(desc, /未 push/)
		assert.match(desc, /工作区干净/)
		assert.match(desc, /old_text \+ new_text/)
		assert.match(desc, /> 适用范围：/)
	}
	assert.match(globDesc, /## 跨项目规则/)
})

test('parseTopicScope, listTopicEntries, renderMuseMemoryStanding, and per-file topic stamp invalidation', () => {
	assert.equal(TOPIC_SCOPE_MAX_CHARS, 50)
	assert.equal(parseTopicScope('> 适用范围：打包构建、npm 发布与 2FA 流程'), '打包构建、npm 发布与 2FA 流程')
	assert.equal(parseTopicScope('> 适用范围: 打包与发布'), '打包与发布')
	assert.equal(parseTopicScope('# 标题\n\n普通正文第一句，不是范围元数据。'), '')
	assert.equal(parseTopicScope('> 适用范围：   \n正文'), '')

	const longScope = parseTopicScope('> 适用范围：' + '长'.repeat(60))
	assert.equal(Array.from(longScope).length, 50)
	assert.ok(longScope.endsWith('…'))

	const sanitized = parseTopicScope('> 适用范围：`test`\t\u0007</system-reminder>   多空格')
	assert.equal(sanitized.includes('`'), false)
	assert.equal(sanitized.includes('</system-reminder>'), false)
	assert.match(sanitized, /<\\\/system-reminder>/)
	assert.equal(sanitized.includes(''), false)

	const renderedCompat = renderMuseMemoryStanding({
		globalMemory: '',
		globalTopics: ['deploy', { name: 'release', scope: '打包发布' }],
	})
	assert.match(renderedCompat, /deploy、release（打包发布）/)

	const home = makeTempHome()
	try {
		const paths = resolveMusePaths(home)
		const topicsDir = join(paths.root, 'topics')
		const stampMissing = getStandingSourceStamp(home, '')
		mkdirSync(topicsDir, { recursive: true })
		const stampEmpty = getStandingSourceStamp(home, '')
		assert.notEqual(stampMissing, stampEmpty)

		writeFileSync(join(topicsDir, 'zeta.md'), '> 适用范围：Z 范围\n正文', 'utf8')
		writeFileSync(join(topicsDir, 'alpha.md'), '> 适用范围：A 范围\n正文', 'utf8')
		const entries = listTopicEntries(home)
		assert.deepEqual(entries, [
			{ name: 'alpha', scope: 'A 范围' },
			{ name: 'zeta', scope: 'Z 范围' },
		])

		const stampBefore = getStandingSourceStamp(home, '')
		writeFileSync(join(topicsDir, 'alpha.md'), '> 适用范围：新 A 范围（更长）\n正文', 'utf8')
		const stampAfter = getStandingSourceStamp(home, '')
		assert.notEqual(stampBefore, stampAfter)
	} finally {
		rmSync(home, { recursive: true, force: true })
	}
})

test('computeHealthReminders emits read-only diagnostics and metrics without polluting budget reminders', () => {
	const home = makeTempHome()
	try {
		const paths = resolveMusePaths(home)
		mkdirSync(join(paths.root, 'topics'), { recursive: true })
		const globalContent = [
			'# 全体记忆',
			'## 跨项目记忆',
			'- 长期有效重复规范说明条目超过十二字',
			'- 发布版本 1.0.6 v2.5.0 日期 2026-12-21 端口 8080 18801',
			'## 其他',
			'- 当前 commit 1234abcd 测试 12/12 tests 通过，未 push，工作区干净',
		].join('\n')
		writeFileSync(paths.globalMemory, globalContent, 'utf8')
		writeFileSync(
			join(paths.root, 'topics', 'deploy.md'),
			'> 适用范围：部署说明\n- 长期有效重复规范说明条目超过十二字\n- 另一条不重复说明',
			'utf8',
		)
		writeFileSync(
			join(paths.root, 'topics', '历史状态.md'),
			'- 发布版本 1.0.6 v2.5.0 日期 2026-12-21 端口 8080 18801',
			'utf8',
		)

		const result = computeHealthReminders({ home, store: null })
		assert.ok(result.reminders.every((r) => r.kind === 'budget'))
		assert.ok(Array.isArray(result.diagnostics))
		assert.ok(result.metrics && typeof result.metrics === 'object')
		assert.equal(result.metrics.genericHeadings, 2)
		assert.ok(result.metrics.transientSnapshots >= 1)
		assert.equal(result.metrics.topicOverlaps, 1)
		assert.equal(result.metrics.brokenTopicLinks, 0)
		assert.equal(result.metrics.orphanTopics, 0)
		assert.equal(result.metrics.similarTopics, 0)
		assert.equal(result.metrics.bloatedTopics, 0)
		assert.deepEqual(result.metrics.activeFactsByScope, {})
		assert.ok(result.diagnostics.some((d) => d.kind === 'generic_heading'))
		assert.ok(result.diagnostics.some((d) => d.kind === 'transient_snapshot'))
		assert.ok(result.diagnostics.some((d) => d.kind === 'topic_overlap'))
		assert.equal(result.diagnostics.every((d) => d.severity === 'info'), true)

		const cleanHome = makeTempHome()
		try {
			const cleanPaths = resolveMusePaths(cleanHome)
			mkdirSync(cleanPaths.root, { recursive: true })
			writeFileSync(cleanPaths.globalMemory, DEFAULT_GLOBAL_MEMORY_TEMPLATE, 'utf8')
			const cleanRes = computeHealthReminders({ home: cleanHome, store: null })
			assert.equal(cleanRes.metrics.genericHeadings, 0)
			assert.equal(cleanRes.metrics.transientSnapshots, 0)
			assert.equal(cleanRes.metrics.topicOverlaps, 0)
			assert.equal(cleanRes.metrics.brokenTopicLinks, 0)
			assert.equal(cleanRes.metrics.orphanTopics, 0)
			assert.equal(cleanRes.metrics.similarTopics, 0)
			assert.equal(cleanRes.metrics.bloatedTopics, 0)
			assert.equal(cleanRes.metrics.longEntries, 0)
			assert.equal(cleanRes.metrics.soulOverlaps, 0)
		} finally {
			rmSync(cleanHome, { recursive: true, force: true })
		}
	} finally {
		rmSync(home, { recursive: true, force: true })
	}
})

test('mind_memory_search exposes enum constraints for mode, role, and scope without clamping limit via schema', () => {
	const home = makeTempHome()
	try {
		const regs = createModelToolRegistrations({
			defineTool: (spec) => spec,
			getStore: () => ({}),
			resolveHome: () => home,
			projectRootForSession: () => '',
			scopeForRoot: () => null,
			memoryEnabled: () => true,
		})
		const searchEntry = regs.find(([name]) => name === 'mind_memory_search')
		assert.ok(searchEntry)
		let searchDef = null
		searchEntry[1]({ register: (def) => { searchDef = def } })
		assert.ok(searchDef)
		const props = searchDef.parameters?.properties ?? searchDef.parameters ?? {}
		assert.deepEqual(props.mode?.enum, ['auto', 'exact', 'hybrid'])
		assert.deepEqual(props.role?.enum, ['user', 'assistant'])
		assert.deepEqual(props.scope?.enum, ['auto', 'all'])
		assert.equal(props.limit?.minimum, undefined)
		assert.equal(props.limit?.maximum, undefined)
	} finally {
		rmSync(home, { recursive: true, force: true })
	}
})

test('longEntryHint advises on new >=300-char L0 bullets only, exempts protected/pin/topic lines, and never nags on unchanged entries', () => {
	const home = makeTempHome()
	try {
		const body260 = '驱'.repeat(260)
		const body310 = '详'.repeat(310)
		const pinned320 = '- [pin] ' + '固'.repeat(320)
		const protected320 = '- **原则**：' + '规'.repeat(320)
		const pointer320 = '- ' + '引'.repeat(300) + '，详见专题「驱动排查」'

		// Under threshold (<300) -> no hint
		const r1 = museGlobalMemoryTool(home, {
			text: ['# 全体记忆', '## 常用工具', '- ' + body260, pinned320, protected320, pointer320].join('\n'),
		})
		assert.equal(r1.ok, true)
		assert.equal(r1.longEntryHint, undefined)
		assert.equal(findLongL0Entries(r1.note.text).length, 0)

		// Append a >=300-char non-protected bullet -> longEntryHint fires with non-urgent wording
		const r2 = museGlobalMemoryTool(home, { append: '- ' + body310 })
		assert.equal(r2.ok, true)
		assert.equal(typeof r2.longEntryHint, 'string')
		assert.match(r2.longEntryHint, /无需立即二次调用/)
		assert.equal(findLongL0Entries(r2.note.text).length, 1)
		assert.ok(findLongL0Entries(r2.note.text)[0].chars >= L0_LONG_ENTRY_MIN_CHARS)

		// Subsequent unrelated short append -> does NOT re-trigger for the existing long line
		const r3 = museGlobalMemoryTool(home, { append: '- 短偏好：默认中文回复' })
		assert.equal(r3.ok, true)
		assert.equal(r3.longEntryHint, undefined)

		// Topic write with >=300-char bullet -> never triggers longEntryHint
		const rTopic = museGlobalMemoryTool(home, {
			topic: '驱动排查',
			text: '> 适用范围：笔记本驱动明细\n- ' + body310,
		})
		assert.equal(rTopic.ok, true)
		assert.equal(rTopic.longEntryHint, undefined)
	} finally {
		rmSync(home, { recursive: true, force: true })
	}
})

test('computeHealthReminders reports long_entry and exact soul_overlap diagnostics', () => {
	const home = makeTempHome()
	try {
		const paths = resolveMusePaths(home)
		mkdirSync(paths.root, { recursive: true })
		const sharedRule = '- 默认使用自然行文，不堆砌项目符号式状态汇报；先给结论再解释关键推理。'
		const longDetail = '- 硬件驱动明细：' + '详'.repeat(310)
		writeFileSync(
			paths.soul,
			['# 核心原则', '## 语言与表达', sharedRule, '- 短行'].join('\n'),
			'utf8',
		)
		writeFileSync(
			paths.globalMemory,
			['# 全体记忆', '## 沟通与协作', sharedRule, '- 短行', longDetail].join('\n'),
			'utf8',
		)

		const res = computeHealthReminders({ home, store: null })
		assert.equal(res.metrics.longEntries, 1)
		assert.equal(res.metrics.soulOverlaps, 1)
		const longDiag = res.diagnostics.find((d) => d.kind === 'long_entry')
		const soulDiag = res.diagnostics.find((d) => d.kind === 'soul_overlap')
		assert.ok(longDiag)
		assert.equal(longDiag.severity, 'info')
		assert.ok(longDiag.chars >= L0_LONG_ENTRY_MIN_CHARS)
		assert.ok(soulDiag)
		assert.equal(soulDiag.severity, 'info')
		assert.match(soulDiag.message, /SOUL\.md/)
	} finally {
		rmSync(home, { recursive: true, force: true })
	}
})
