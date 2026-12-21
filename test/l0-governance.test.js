import assert from 'node:assert/strict'
import test from 'node:test'

import {
	clipMarkdownForPrompt,
	effectiveCharCount,
	isSubstantiveMarkdown,
	stripHtmlComments,
} from '../src/muse-files.js'
import { computeMarkdownDelta } from '../src/session-cache.js'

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
