import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
	RECALL_QUERY_WINDOW_CHARS,
	buildRecallEmbeddingText,
	buildRecallQueryWindows,
	cleanPromptText,
	cleanPromptForEmbedding,
	embedRecallQueryWindows,
	extractRecallQuery,
	orderRecallWindows,
} from '../src/proactive.js'

test('buildRecallQueryWindows: short prompt is one window; long prompt keeps a middle-only ask', () => {
	const short = '数据库备份放哪个盘？'
	assert.deepEqual(buildRecallQueryWindows(short), [short])
	assert.deepEqual(buildRecallQueryWindows('   '), [])

	// A question buried in the middle of a long, otherwise-unrelated prompt must
	// appear inside at least one window (this is the whole point of windowing).
	const marker = '另外补充一个关键点：发布前必须先跑完 eval 再打 tag，灰度比例 20%。'
	const long = '甲'.repeat(600) + marker + '乙'.repeat(600)
	const windows = buildRecallQueryWindows(long)
	assert.ok(windows.length > 1, 'long prompt splits into multiple windows')
	assert.ok(windows.some((w) => w.includes('灰度比例')), 'the middle ask is present in a window')
	for (const w of windows) {
		assert.ok(Array.from(w).length <= RECALL_QUERY_WINDOW_CHARS, 'each window within budget')
	}
})

test('buildRecallQueryWindows: very long prompt is capped but still covers the middle (no gaps)', () => {
	const marker = '这里藏着中间唯一的答案MIDPOINT'
	const long = '甲'.repeat(10000) + marker + '乙'.repeat(10000)
	const windows = buildRecallQueryWindows(long)
	assert.ok(windows.length >= 1)
	assert.ok(windows.length <= 90, 'window count is bounded even for a 20k-char prompt')
	// Even when tiled/capped, some window must contain the middle marker.
	assert.ok(windows.some((w) => w.includes('MIDPOINT')), 'middle marker covered even for very long prompts')
	// A window must never grow past what the embedding model can read (~512 tokens).
	for (const w of windows) assert.ok(Array.from(w).length <= 480, 'window stays model-readable')
})

test('cleanPromptText keeps the whole prompt while cleanPromptForEmbedding still clips to the head', () => {
	const noisy = '<system-reminder>skip</system-reminder>\n请看 https://example.com/a\n```js\nconst x=1\n```\n' + '数据库备份'.repeat(80)
	const full = cleanPromptText(noisy)
	assert.equal(full.includes('<system-reminder>'), false)
	assert.equal(full.includes('```'), false)
	assert.equal(full.includes('https://'), false)
	assert.ok(Array.from(full).length > 320, 'cleanPromptText does not clip')
	const clipped = cleanPromptForEmbedding(noisy)
	assert.ok(Array.from(clipped).length <= 320, 'cleanPromptForEmbedding keeps the 320-char head')
})

test('extractRecallQuery: a buried question is not crowded out by earlier filler terms', () => {
	const filler = '今天的项目进展记录如下，我们检查了界面样式和列表滚动，整体没有大问题，顺手整理了几份普通记录，其他一切照旧。'
	const window = filler.slice(0, 120) + '另外请确认一下，火星仓库的发布门禁到底为什么需要双人评审？' + filler.slice(0, 120)
	const query = extractRecallQuery(window)
	assert.match(query, /火星/, 'the question subject survives extraction')
	assert.match(query, /门禁|评审/, 'the question content survives extraction')
	assert.doesNotMatch(query, /^项目 进展 记录/, 'leading filler does not consume the query budget')
})

test('extractRecallQuery: a question mark alone promotes its clause', () => {
	const query = extractRecallQuery('普通说明甲，普通说明乙，灰度比例定了吗？')
	assert.match(query, /比例/, 'the question clause still contributes terms')
	assert.ok(query.indexOf('比例') >= 0 && query.indexOf('比例') < query.indexOf('普通'), 'question terms come first')
})

test('buildRecallEmbeddingText: a question clause becomes a smaller semantic query', () => {
	const filler = '今天的项目进展记录如下，我们检查了界面样式和列表滚动，整体没有大问题，顺手整理了几份普通记录，其他一切照旧。'
	const window = filler.slice(0, 120) + '另外请确认一下，火星仓库的发布门禁到底为什么需要双人评审？' + filler.slice(0, 120)
	const focus = buildRecallEmbeddingText(window)
	assert.match(focus, /火星仓库|火星 仓库/)
	assert.ok(Array.from(focus).length < Array.from(window).length, 'the focused query is smaller than the window')
	assert.doesNotMatch(focus.slice(0, 40), /今天的项目进展记录/)
})

test('buildRecallEmbeddingText: a window with no cue keeps its full text', () => {
	const window = '今天的项目进展记录如下，我们检查了界面样式和列表滚动。火星仓库的发布门禁由双人评审完成。'
	assert.equal(buildRecallEmbeddingText(window), window)
})

test('buildRecallEmbeddingText: a weak 需要 does not crop ordinary context', () => {
	const window = '今天的项目进展记录如下，需要继续检查界面样式和列表滚动。'
	assert.equal(buildRecallEmbeddingText(window), window)
})

test('buildRecallEmbeddingText: an arrangement still becomes a focused query', () => {
	const filler = '今天的项目进展记录如下，我们检查了界面样式和列表滚动，整体没有大问题。'
	const window = filler + '上线前的关卡安排为两名评审跑完，先放一定比例流量。' + filler
	const focus = buildRecallEmbeddingText(window)
	assert.match(focus, /两名评审|上线前的关卡/)
	assert.ok(Array.from(focus).length < Array.from(window).length)
})

test('orderRecallWindows: head, tail and a question get first slots; every window appears once', () => {
	const windows = Array.from({ length: 72 }, (_, i) =>
		i === 35 ? '另外请确认一下，发布门禁为什么会卡住？' : '普通记录' + i,
	)
	const order = orderRecallWindows(windows)
	assert.equal(order.length, windows.length, 'every window is scheduled')
	assert.equal(new Set(order).size, windows.length, 'no duplicate windows')
	assert.deepEqual(order.slice(0, 4), [0, 1, 70, 71], 'head and tail come first')
	assert.ok(order.slice(4, 12).includes(35), 'the buried question is in the first batch')
	assert.ok(order.slice(4, 12).some((i) => i % 6 === 0), 'the whole-prompt skeleton is interleaved')
})

test('embedRecallQueryWindows stops at the budget and keeps unembedded windows as null', async () => {
	let clock = 0
	const windows = Array.from({ length: 72 }, (_, i) => '窗口' + i)
	const result = await embedRecallQueryWindows(
		windows,
		async (texts) => {
			clock += 50
			return texts.map((_, i) => new Float32Array([i + 1, 0]))
		},
		{ budgetMs: 500, now: () => clock },
	)
	assert.equal(result.vectors.length, windows.length, 'vectors stay aligned with the original windows')
	assert.ok(result.embedded > 0 && result.embedded < windows.length, 'the budget embeds only part of the prompt')
	assert.equal(result.vectors.filter((vector) => vector !== null).length, result.embedded)
	assert.equal(result.budgetExhausted, true, 'the caller knows some windows were skipped')
})

test('embedRecallQueryWindows stops sending after one timed-out batch', async () => {
	let calls = 0
	const windows = Array.from({ length: 72 }, (_, i) => '窗口' + i)
	const result = await embedRecallQueryWindows(
		windows,
		async () => {
			calls += 1
			return null
		},
		{ budgetMs: 1500 },
	)
	assert.equal(calls, 1, 'a timed-out batch is not followed by more queued work')
	assert.equal(result.embedded, 0)
	assert.equal(result.attempted, 0)
})
