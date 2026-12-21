import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { BUDGET_REMINDER_RATIO } from '../src/maintenance.js'
import {
	GLOBAL_MEMORY_PROMPT_MAX_CHARS,
	WORKSPACE_MEMORY_PROMPT_MAX_CHARS,
	clipMarkdownForPrompt,
	effectiveCharCount,
	isSubstantiveMarkdown,
	stripHtmlComments,
} from '../src/muse-files.js'
import { WRITE_NEAR_BUDGET_RATIO, museGlobalMemoryTool } from '../src/muse-tools.js'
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
