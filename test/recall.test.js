/**
 * Consolidated recall windowing, excerpt selection, keyword-cache reuse, and R4
 * end-to-end integration tests (merged from window-query/excerpt/cache/recall-integration).
 */
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test } from 'node:test'

import { apply } from '../index.js'
import { resetIdentityCache } from '../src/identity.js'
import { SCOPE_PERSON } from '../src/scope.js'
import { PANEL_ROUTE, writePanelSettings } from '../src/panel.js'
import {
	RECALL_QUERY_WINDOW_CHARS,
	RECALL_SECTION,
	buildProactiveRecall,
	buildRecallEmbeddingText,
	buildRecallQueryWindows,
	cleanPromptForEmbedding,
	cleanPromptText,
	embedRecallQueryWindows,
	extractRecallQuery,
	orderRecallWindows,
} from '../src/proactive.js'
import { ROLE_USER, openStore } from '../src/store.js'
import { createTempMindEnv, userMessageEvent } from './helpers.js'

const origHome = process.env.DSH_HOME
const origWorker = process.env.SOUL_EMBED_WORKER
const origStubMap = process.env.SOUL_EMBED_STUB_MAP

test.after(() => {
	if (origHome === undefined) delete process.env.DSH_HOME
	else process.env.DSH_HOME = origHome
	if (origWorker === undefined) delete process.env.SOUL_EMBED_WORKER
	else process.env.SOUL_EMBED_WORKER = origWorker
	if (origStubMap === undefined) delete process.env.SOUL_EMBED_STUB_MAP
	else process.env.SOUL_EMBED_STUB_MAP = origStubMap
})

function withStoreEnv(prefix, fn) {
	const env = createTempMindEnv(prefix)
	const store = env.trackHandle(openStore(env.dbPath))
	try { return fn(env, store) } finally { env.cleanup() }
}

test('buildRecallQueryWindows: short prompt is one window; long prompt keeps a middle-only ask', () => {
	const short = '数据库备份放哪个盘？'
	assert.deepEqual(buildRecallQueryWindows(short), [short])
	assert.deepEqual(buildRecallQueryWindows('   '), [])
	const marker = '另外补充一个关键点：发布前必须先跑完 eval 再打 tag，灰度比例 20%。'
	const windows = buildRecallQueryWindows('甲'.repeat(600) + marker + '乙'.repeat(600))
	assert.ok(windows.length > 1, 'long prompt splits into multiple windows')
	assert.ok(windows.some((w) => w.includes('灰度比例')), 'the middle ask is present in a window')
	for (const w of windows) assert.ok(Array.from(w).length <= RECALL_QUERY_WINDOW_CHARS, 'each window within budget')
})

test('buildRecallQueryWindows: very long prompt is capped but still covers the middle (no gaps)', () => {
	const windows = buildRecallQueryWindows('甲'.repeat(10000) + '这里藏着中间唯一的答案MIDPOINT' + '乙'.repeat(10000))
	assert.ok(windows.length >= 1 && windows.length <= 90, 'window count is bounded even for a 20k-char prompt')
	assert.ok(windows.some((w) => w.includes('MIDPOINT')), 'middle marker covered even for very long prompts')
	for (const w of windows) assert.ok(Array.from(w).length <= 480, 'window stays model-readable')
})

test('cleanPromptText keeps the whole prompt while cleanPromptForEmbedding still clips to the head', () => {
	const noisy = '<system-reminder>skip</system-reminder>\n请看 https://example.com/a\n```js\nconst x=1\n```\n' + '数据库备份'.repeat(80)
	const full = cleanPromptText(noisy)
	assert.equal(full.includes('<system-reminder>'), false)
	assert.equal(full.includes('```'), false)
	assert.equal(full.includes('https://'), false)
	assert.ok(Array.from(full).length > 320, 'cleanPromptText does not clip')
	assert.ok(Array.from(cleanPromptForEmbedding(noisy)).length <= 320, 'cleanPromptForEmbedding keeps the 320-char head')
})

test('extractRecallQuery: a buried question is not crowded out by earlier filler terms', () => {
	const filler = '今天的项目进展记录如下，我们检查了界面样式和列表滚动，整体没有大问题，顺手整理了几份普通记录，其他一切照旧。'
	const query = extractRecallQuery(filler.slice(0, 120) + '另外请确认一下，火星仓库的发布门禁到底为什么需要双人评审？' + filler.slice(0, 120))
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
	const windows = Array.from({ length: 72 }, (_, i) => (i === 35 ? '另外请确认一下，发布门禁为什么会卡住？' : '普通记录' + i))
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
		async (texts) => { clock += 50; return texts.map((_, i) => new Float32Array([i + 1, 0])) },
		{ budgetMs: 500, now: () => clock },
	)
	assert.equal(result.vectors.length, windows.length, 'vectors stay aligned with the original windows')
	assert.ok(result.embedded > 0 && result.embedded < windows.length, 'the budget embeds only part of the prompt')
	assert.equal(result.vectors.filter((v) => v !== null).length, result.embedded)
	assert.equal(result.budgetExhausted, true, 'the caller knows some windows were skipped')
})

test('embedRecallQueryWindows stops sending after one timed-out batch', async () => {
	let calls = 0
	const windows = Array.from({ length: 72 }, (_, i) => '窗口' + i)
	const result = await embedRecallQueryWindows(windows, async () => { calls += 1; return null }, { budgetMs: 1500 })
	assert.equal(calls, 1, 'a timed-out batch is not followed by more queued work')
	assert.equal(result.embedded, 0)
	assert.equal(result.attempted, 0)
})

test('proactive recall reuses keyword-leg results for the same query', () => {
	withStoreEnv('dsh-memora-cache-', (env, store) => {
		store.upsertFact({ scopeKind: SCOPE_PERSON, subject: '火星仓库', predicate: '发布门禁', object: '双人评审' })
		const counts = { facts: 0, digests: 0, segmented: 0 }
		const orig = { f: store.searchFacts, d: store.searchToolDigests, s: store.searchRawSegmented }
		store.searchFacts = (...args) => { counts.facts += 1; return orig.f(...args) }
		store.searchToolDigests = (...args) => { counts.digests += 1; return orig.d(...args) }
		store.searchRawSegmented = (...args) => { counts.segmented += 1; return orig.s(...args) }
		const opts = {
			store, home: env.home,
			prompt: '火星仓库的发布门禁安排为双人评审。',
			gateText: '火星仓库的发布门禁安排为双人评审。',
			preExtractedQuery: '火星 仓库 发布 门禁',
			queryVector: null, keywordCache: new Map(), now: 1000,
		}
		buildProactiveRecall(opts)
		buildProactiveRecall(opts)
		assert.equal(counts.facts, 1, 'facts are queried once per turn query')
		assert.equal(counts.digests, 0, 'digests are never queried by semantic-only proactive recall')
		assert.equal(counts.segmented, 0, 'raw keyword search is never queried by semantic-only proactive recall')
	})
})

test('multi-vector raw search keeps the winning vector for excerpt selection', () => {
	withStoreEnv('dsh-memora-excerpt-', (_env, store) => {
		const intro = '苹果香蕉是这次要讨论的关键词，但这一段只是背景说明。'.repeat(40)
		const id = store.insertRaw({ text: intro + '\n\n## 结论\n最终确认：水果和蔬菜的采购节奏由周五改成周一，避免库存积压。', role: ROLE_USER, ts: 1000 })
		const chunks = store.listRawChunks(id)
		assert.ok(chunks.length >= 2, 'the long raw was chunked')
		const tailIndex = chunks.length - 1
		store.setRawChunkEmbeddingsBatch(chunks.map((chunk, i) => ({ id: chunk.id, vector: i === tailIndex ? [1, 0, 0, 0] : [0, 1, 0, 0] })))
		const single = store.searchRawByVector({ vector: [1, 0, 0, 0], topK: 3 }).find((row) => row.id === id)
		const multi = store.searchRawByVectorMulti({ vectors: [[1, 0, 0, 0], [0, 0, 1, 0]], topK: 3, query: '苹果 香蕉 怎么处理' }).find((row) => row.id === id)
		assert.ok(single && multi, 'both single- and multi-vector search returned the raw')
		assert.equal(single.matchedChunkIdx, tailIndex, 'single-vector search picks the vector-matched tail')
		assert.equal(multi.matchedChunkIdx, tailIndex, 'multi-vector search keeps the winning tail chunk')
		assert.match(multi.matchedExcerpt, /最终确认/, 'the displayed excerpt contains the real conclusion')
	})
})

test('a neutral statement in a long window still reaches keyword fallback recall', () => {
	withStoreEnv('dsh-memora-neutral-', (env, store) => {
		const fact = store.upsertFact({ scopeKind: SCOPE_PERSON, subject: '火星仓库', predicate: '发布门禁', object: '双人评审完成' })
		const filler = '今天的项目进展记录如下，我们检查了界面样式和列表滚动，整体没有大问题。'
		const window = filler.repeat(2) + '火星仓库的发布门禁由双人评审完成。' + filler.repeat(2)
		const recalled = buildProactiveRecall({ store, home: env.home, prompt: window, gateText: window, queryVector: null, preExtractedQuery: extractRecallQuery(window), now: 1000 })
		assert.ok(recalled.refs.includes('fact:' + fact.id), 'keyword fallback finds the matching semantic fact')
	})
})

function fakeContext() {
	const sections = [], listeners = new Map(), injections = [], effects = []
	const ctx = {
		logger: { warn: () => {}, error: () => {} },
		systemPrompt: { section(def) { sections.push(def); return () => {} } },
		on(event, fn) { const list = listeners.get(event) ?? []; list.push(fn); listeners.set(event, list); return () => {} },
		effect(fn) { const d = fn(); effects.push(typeof d === 'function' ? d : () => {}); return d },
		inject(deps, callback) { injections.push({ deps, callback }) },
		get() { return undefined },
		tools: { guard() { return () => {} }, register() { return () => {} } },
	}
	return { ctx, sections, listeners, injections, disposeAll: () => { for (const d of effects) d() } }
}

test('R4: windowed proactive recall injects a memory whose ask is buried mid-prompt (end-to-end)', async () => {
	const env = createTempMindEnv('dsh-memora-r4-')
	process.env.DSH_HOME = env.home
	try {
		writePanelSettings({ rawKeepDays: 0 }, env.home)
		const rawText = '发版前的强制门禁是完整评测通过并打上标记，先放两成流量，出问题就切回旧镜像。'
		const ask = '另外确认一下，上线之前那道关卡到底要评审跑完吗？放多少比例？出岔子怎么退回？'
		const prompt = '我把界面样式和列表滚动又检查了一遍，整体没什么大问题，顺手清了几处冗余的注释。'.repeat(5) + ask + '另外还整理了几份记录，改了几个不太重要的小地方，其他一切照旧，没什么特别的。'.repeat(5)
		const windows = buildRecallQueryWindows(prompt)
		assert.ok(windows.length > 1, 'long prompt yields multiple windows')
		const askWindow = windows.findIndex((w) => w.includes('关卡'))
		assert.ok(askWindow >= 0, 'the ask is contained in one window')
		const stubMap = { 'dsh-memora': [1, 0], [rawText]: [0, 1], ['发版门禁 · 要求：' + rawText]: [0, 1] }
		windows.forEach((w, i) => { stubMap[buildRecallEmbeddingText(w)] = i === askWindow ? [0, 1] : [1, 0] })
		process.env.SOUL_EMBED_WORKER = join(process.cwd(), 'test', 'fixtures', 'embed-stub.js')
		process.env.SOUL_EMBED_STUB_MAP = JSON.stringify(stubMap)

		const seed = openStore(env.dbPath)
		const fact = seed.upsertFact({ scopeKind: SCOPE_PERSON, subject: '发版门禁', predicate: '要求', object: rawText, eventTs: Date.now() })
		seed.insertRaw({ text: rawText, role: 'user', ts: Date.now() })
		seed.close()

		resetIdentityCache()
		const { ctx, sections, listeners, injections, disposeAll } = fakeContext()
		try {
			apply(ctx)
			let panelFetch = null
			injections.find((i) => i.deps.includes('connection')).callback({
				connection: { fetch: { register(def) { panelFetch = def.fetch; return () => {} } } },
				effect: (fn) => fn(),
			})
			await panelFetch(new Request('http://host' + PANEL_ROUTE))

			const deadline = Date.now() + 10000
			let ready = false
			while (Date.now() < deadline) {
				const probe = openStore(env.dbPath)
				const hasAux = probe.db.prepare('SELECT 1 FROM aux_vec WHERE ref_type = ? AND ref_id = ?').get('fact', fact.id)
				const ok = probe.getModelFingerprint() && Boolean(hasAux)
				probe.close()
				if (ok) { ready = true; break }
				await new Promise((resolve) => setTimeout(resolve, 40))
			}
			assert.equal(ready, true, 'stub worker ready and the seeded fact backfilled')

			const session = { id: 'r4-session', header: {} }
			for (const fn of listeners.get('session/event') ?? []) fn({ session, event: userMessageEvent(1, prompt, { id: 'r4-u-1' }) })
			const payload = { agent: { session }, messages: [] }
			for (const fn of listeners.get('agent/pre-step') ?? []) await fn(payload, async () => {})
			for (const fn of listeners.get('system-prompt/assemble') ?? []) await fn({}, { agent: { session } }, async () => {})

			const recallMessages = payload.messages.filter((m) => m?.source?.kind === 'plugin:dsh-memora' && m?.source?.form === 'recall')
			assert.equal(recallMessages.length, 1, 'exactly one recall message injected')
			const text = recallMessages[0].content[0].text
			assert.match(text, /强制门禁/, 'the memory buried behind a mid-prompt ask is injected')
			assert.equal((text.match(/强制门禁/g) ?? []).length, 1, 'the clue is not duplicated')
			assert.equal(sections.find((s) => s.name === RECALL_SECTION).text({ agent: { session } }), '', 'no duplicate system-prompt recall when pre-step already injected')
		} finally { disposeAll() }
	} finally { env.cleanup() }
})
