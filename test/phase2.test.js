/**
 * Tests for Phase 2 memory architecture upgrades:
 * - KV-Cache static standing prefix freeze + dynamic `<memory-delta>` tail + compaction unfreeze
 * - Long-text sliding-window semantic chunking (`raw_chunk`) + chunk-aware `FlatVectorIndex`
 * - Adaptive intent-gated proactive recall (`soul:recall`) + session deduplication
 * - Zero-LLM engineering fact digests (`tool_digest`) + `mind_memory_search` integration
 * - Smart Upsert Gate duplicate/conflict hints on `append`
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { apply, STANDING_SECTION } from '../index.js'
import { chunkText } from '../src/chunk.js'
import { containsInjectedBlock, stripInjectedBlocks } from '../src/echo.js'
import { resetIdentityCache } from '../src/identity.js'
import { resolveMusePaths, writeMuseFile } from '../src/muse-files.js'
import { museGlobalMemoryTool } from '../src/muse-tools.js'
import { resetPanelSettingsCache, writePanelSettings } from '../src/panel.js'
import {
	RECALL_SECTION,
	extractRecallQuery,
	runProactiveRecall,
	shouldProactiveRecall,
} from '../src/proactive.js'
import {
	MEMORY_DELTA_SECTION,
	computeMarkdownDelta,
	createStandingSnapshotCache,
} from '../src/session-cache.js'
import { openStore, ROLE_USER } from '../src/store.js'
import { createToolDigestBuffer } from '../src/tool-digest.js'

const origHome = process.env.DSH_HOME
const origWorker = process.env.SOUL_EMBED_WORKER
const tempDirs = []

test.after(() => {
	if (origHome === undefined) delete process.env.DSH_HOME
	else process.env.DSH_HOME = origHome
	if (origWorker === undefined) delete process.env.SOUL_EMBED_WORKER
	else process.env.SOUL_EMBED_WORKER = origWorker
	resetIdentityCache()
	resetPanelSettingsCache()
	for (const d of tempDirs) rmSync(d, { recursive: true, force: true })
})

function temporaryHome() {
	const dir = mkdtempSync(join(tmpdir(), 'dsh-phase2-'))
	tempDirs.push(dir)
	process.env.DSH_HOME = dir
	process.env.SOUL_EMBED_WORKER = join(process.cwd(), 'test', 'fixtures', 'embed-missing.js')
	resetIdentityCache()
	resetPanelSettingsCache()
	return dir
}

function fakeContext() {
	const sections = []
	const listeners = new Map()
	const injections = []
	const effects = []
	const ctx = {
		logger: { warn() {}, error() {} },
		systemPrompt: {
			section(def) {
				sections.push(def)
				return () => {}
			},
		},
		on(event, fn) {
			const list = listeners.get(event) ?? []
			list.push(fn)
			listeners.set(event, list)
			return () => {}
		},
		effect(fn, label) {
			const dispose = fn()
			effects.push({ label, dispose: typeof dispose === 'function' ? dispose : () => {} })
			return dispose
		},
		inject(deps, callback) {
			injections.push({ deps, callback })
		},
		get() {
			return undefined
		},
	}
	return {
		ctx,
		sections,
		listeners,
		injections,
		disposeAll: () => {
			for (const e of effects) e.dispose()
		},
	}
}

function toolScope(injections) {
	const definitions = []
	const inj = injections.find((i) => i.deps.includes('tools'))
	if (!inj) return definitions
	inj.callback({
		tools: {
			guard: () => () => {},
			register(def) {
				definitions.push(def)
				return () => {}
			},
		},
		effect: (fn) => fn(),
		logger: { warn() {} },
	})
	return definitions
}

async function assemble(listeners, context = {}) {
	for (const fn of listeners.get('system-prompt/assemble') ?? []) {
		await fn({}, context, async () => {})
	}
}

function emitEvents(listeners, session, events) {
	const list = listeners.get('session/event') ?? []
	for (const event of events) {
		for (const fn of list) fn({ session, event })
	}
}

test('KV-Cache snapshot cache freezes static prefix and emits compact delta until compaction', () => {
	const cache = createStandingSnapshotCache()
	const base = '# 全体记忆\n\n## 关于你\n- 喜欢极简\n'
	const first = cache.resolve('s1', {
		standingText: 'STATIC_V1',
		globalMemory: base,
		workspaceMemory: '',
		globalTopics: [],
		workspaceTopics: [],
	})
	assert.equal(first.standing, 'STATIC_V1')
	assert.equal(first.delta, '')
	assert.equal(first.changed, false)

	// Mid-session memory update: prefix MUST remain byte-for-byte frozen; delta carries only the change.
	const updated = base + '- 新增习惯：统一用 UTC 时间\n'
	const second = cache.resolve('s1', {
		standingText: 'STATIC_V2_WOULD_BREAK_CACHE',
		globalMemory: updated,
		workspaceMemory: '',
		globalTopics: ['database'],
		workspaceTopics: [],
	})
	assert.equal(second.standing, 'STATIC_V1', 'standing prefix stays byte-for-byte identical for KV-Cache')
	assert.equal(second.changed, true)
	assert.match(second.delta, /本会话记忆更新/)
	assert.match(second.delta, /\+ - 新增习惯：统一用 UTC 时间/)
	assert.match(second.delta, /新增专题分片：database/)

	// Echo scrubber also strips dynamic delta and recall blocks cleanly.
	assert.equal(containsInjectedBlock(second.delta), true)
	assert.equal(stripInjectedBlocks('正常对话\n' + second.delta), '正常对话')

	// Context compaction unfreezes and merges cleanly on next turn.
	cache.invalidate('s1')
	const afterCompact = cache.resolve('s1', {
		standingText: 'STATIC_V2_MERGED',
		globalMemory: updated,
		workspaceMemory: '',
		globalTopics: ['database'],
		workspaceTopics: [],
	})
	assert.equal(afterCompact.standing, 'STATIC_V2_MERGED')
	assert.equal(afterCompact.delta, '')
	assert.deepEqual(computeMarkdownDelta(base, updated).added, ['- 新增习惯：统一用 UTC 时间'])
})

test('plugin end-to-end freezes STANDING_SECTION across mid-session writes and emits soul:memory-delta', async () => {
	const home = temporaryHome()
	const { ctx, sections, listeners, injections, disposeAll } = fakeContext()
	try {
		const paths = resolveMusePaths(home)
		writeMuseFile(paths.globalMemory, '# 全体记忆\n\n## 关于你\n- 偏好中文回复\n')
		apply(ctx)
		const defs = toolScope(injections)
		const globalTool = defs.find((d) => d.name === 'mind_global_note_write')
		const session = { id: 's-kv', header: {} }

		// Turn 1: freezes standing snapshot.
		await assemble(listeners, { agent: { session } })
		const s1 = sections.find((s) => s.name === STANDING_SECTION).text({ agent: { session } })
		const d1 = sections.find((s) => s.name === MEMORY_DELTA_SECTION).text({ agent: { session } })
		assert.match(s1, /偏好中文回复/)
		assert.equal(d1, '')

		// Mid-session write.
		const w = await globalTool.execute({ append: '- 回答尽量带代码示例', section: '## 关于你' }, { agent: { session } })
		assert.equal(w.ok, true)

		// Turn 2: STANDING_SECTION is byte-for-byte identical, delta sits at tail!
		await assemble(listeners, { agent: { session } })
		const s2 = sections.find((s) => s.name === STANDING_SECTION).text({ agent: { session } })
		const d2 = sections.find((s) => s.name === MEMORY_DELTA_SECTION).text({ agent: { session } })
		assert.equal(s2, s1, 'prefix section byte-for-byte frozen')
		assert.match(d2, /回答尽量带代码示例/)

		// Compaction merges cleanly into a fresh static snapshot.
		emitEvents(listeners, session, [{ type: 'session/compacted', seq: 99, time: Date.now() }])
		await assemble(listeners, { agent: { session } })
		const s3 = sections.find((s) => s.name === STANDING_SECTION).text({ agent: { session } })
		const d3 = sections.find((s) => s.name === MEMORY_DELTA_SECTION).text({ agent: { session } })
		assert.match(s3, /回答尽量带代码示例/)
		assert.equal(d3, '')
	} finally {
		disposeAll()
	}
})

test('semantic chunking splits long raw fragments and FlatVectorIndex recalls conclusions buried in tail chunks', () => {
	const short = '一句短原话，不超过 420 字。'
	assert.deepEqual(chunkText(short), [short])

	const longIntro = '前半段是背景讨论与普通铺垫。'.repeat(80)
	const tailConclusion = '最终架构铁律：生产数据库备份路径定在 D 盘冷备目录，且每晚两点校验哈希。'
	const longText = longIntro + '\n\n## 最终结论\n' + tailConclusion
	const slices = chunkText(longText)
	assert.ok(slices.length >= 3)
	assert.ok(slices[slices.length - 1].includes('D 盘冷备目录'), 'tail conclusion preserved in final chunk')

	const dir = mkdtempSync(join(tmpdir(), 'dsh-phase2-chunk-'))
	const store = openStore(join(dir, 'mind.db'))
	try {
		const shortId = store.insertRaw({ text: short, role: ROLE_USER, ts: 1000 })
		assert.equal(store.listRawChunks(shortId).length, 0, 'short raw creates zero chunk rows')

		const longId = store.insertRaw({ text: longText, role: ROLE_USER, ts: 2000 })
		const chunks = store.listRawChunks(longId)
		assert.ok(chunks.length >= 3, 'long raw persisted multiple semantic chunks')

		// Embed short raw + head chunk with orthogonal vectors, and ONLY tail chunk with [1, 0, 0, 0].
		store.setRawEmbedding(shortId, [0, 1, 0, 0])
		const chunkPairs = chunks.map((c, idx) => ({
			id: c.id,
			vector: idx === chunks.length - 1 ? [1, 0, 0, 0] : [0, 0, 1, 0],
		}))
		assert.equal(store.setRawChunkEmbeddingsBatch(chunkPairs), chunks.length)

		const hits = store.searchRawByVector({ vector: [1, 0, 0, 0], topK: 5 })
		assert.equal(hits[0].id, longId, 'tail chunk vector recalls parent long raw')
		assert.ok(hits[0].similarity > 0.99)

		// Soft-deleting parent raw removes all its chunk slots from vector search.
		store.softDeleteRaw(longId)
		assert.equal(store.searchRawByVector({ vector: [1, 0, 0, 0], topK: 5, minSimilarity: 0.5 }).length, 0)
		store.restoreRaw(longId)
		assert.equal(store.searchRawByVector({ vector: [1, 0, 0, 0], topK: 5, minSimilarity: 0.5 })[0].id, longId)
	} finally {
		store.close()
		rmSync(dir, { recursive: true, force: true })
	}
})

test('adaptive proactive recall skips junk/short prompts, surfaces high-confidence clues, and deduplicates per session', async () => {
	assert.equal(shouldProactiveRecall('好的'), false)
	assert.equal(shouldProactiveRecall('继续'), false)
	assert.equal(shouldProactiveRecall('跑测试'), false)
	assert.equal(shouldProactiveRecall('```js\nconst a = 1\n```'), false)
	assert.equal(shouldProactiveRecall('上次怎么修的'), true)
	assert.equal(shouldProactiveRecall('帮我看一下数据库备份路径之前的方案'), true)
	assert.match(extractRecallQuery('帮我查下数据库备份\n```js\nignored()\n```'), /数据.*备份/)

	const home = temporaryHome()
	writePanelSettings({ rawKeepDays: 0 }, home)
	const { ctx, sections, listeners, disposeAll } = fakeContext()
	try {
		// Seed an L1 topic shard + a raw quote.
		museGlobalMemoryTool(home, {
			topic: 'database',
			text: '# 数据库专题\n\n## SQLite 调优\n生产环境统一开启 WAL 和 synchronous=NORMAL。\n',
		})
		const seed = openStore(join(home, 'mind', 'mind.db'))
		seed.insertRaw({ text: '数据库备份路径统一放到 D 盘冷备目录', role: ROLE_USER, ts: Date.now() })
		seed.close()

		apply(ctx)
		const session = { id: 's-proactive', header: {} }

		// Turn 1: junk acknowledgement -> proactive recall stays silent.
		emitEvents(listeners, session, [
			{ type: 'user/message', seq: 1, time: Date.now(), data: { id: 'u1', source: { kind: 'user' }, content: [{ type: 'text', text: '好的' }] } },
		])
		await assemble(listeners, { agent: { session } })
		assert.equal(sections.find((s) => s.name === RECALL_SECTION).text({ agent: { session } }), '')

		// Turn 2: relevant question -> proactively surfaces topic & raw clues!
		emitEvents(listeners, session, [
			{
				type: 'user/message',
				seq: 2,
				time: Date.now(),
				data: { id: 'u2', source: { kind: 'user' }, content: [{ type: 'text', text: '帮我确认一下数据库备份和 SQLite WAL 约定' }] },
			},
		])
		await assemble(listeners, { agent: { session } })
		const recall1 = sections.find((s) => s.name === RECALL_SECTION).text({ agent: { session } })
		assert.match(recall1, /相关历史线索/)
		assert.match(recall1, /专题:database|D 盘冷备目录/)

		// Turn 3: asking again in the same session does NOT re-inject identical refs.
		emitEvents(listeners, session, [
			{
				type: 'user/message',
				seq: 3,
				time: Date.now(),
				data: { id: 'u3', source: { kind: 'user' }, content: [{ type: 'text', text: '再确认一下数据库备份和 SQLite WAL 约定' }] },
			},
		])
		await assemble(listeners, { agent: { session } })
		const recall2 = sections.find((s) => s.name === RECALL_SECTION).text({ agent: { session } })
		assert.equal(recall2, '', 'already-injected refs are deduplicated within the session')

		// Standalone call sanity check with explicit vector.
		const st = openStore(join(home, 'mind', 'mind.db'))
		try {
			const res = runProactiveRecall({ store: st, home, prompt: '上次数据库备份路径放哪了' })
			assert.ok(res.clues.length >= 1)
		} finally {
			st.close()
		}
	} finally {
		disposeAll()
	}
})

test('zero-LLM tool_digest captures file edits, commands, errors, scrubs secrets, and integrates with mind_memory_search', async () => {
	const buf = createToolDigestBuffer()
	const secret = 'sk' + '-proj-abcdefghijklmnopqrstuvwx'
	buf.record('s1', {
		type: 'tool/call',
		seq: 1,
		time: 1000,
		data: { name: 'edit_file', arguments: JSON.stringify({ Path: 'c:/repo/src/db.js' }) },
	})
	buf.record('s1', {
		type: 'tool/call',
		seq: 2,
		time: 1001,
		data: { name: 'bash', arguments: JSON.stringify({ command: 'curl -H "Authorization: Bearer ' + secret + '" https://api.test' }) },
	})
	buf.record('s1', {
		type: 'tool/result',
		seq: 3,
		time: 1002,
		data: { name: 'bash', error: 'Error: SQLITE_BUSY database is locked' },
	})
	// Internal mind_* tools must be ignored.
	buf.record('s1', {
		type: 'tool/call',
		seq: 4,
		time: 1003,
		data: { name: 'mind_global_note_write', arguments: JSON.stringify({ append: 'x' }) },
	})

	const drained = buf.drain('s1')
	assert.ok(drained !== null)
	assert.match(drained.summary, /src\/db\.js/)
	assert.match(drained.summary, /SQLITE_BUSY/)
	assert.equal(drained.summary.includes(secret), false, 'credentials scrubbed from command digest')
	assert.ok(drained.entities.includes('src/db.js'))
	assert.ok(drained.entities.includes('SQLITE_BUSY'))
	assert.equal(buf.drain('s1'), null, 'buffer cleared after drain')

	// Full plugin turn ingestion + mind_memory_search lookup.
	const home = temporaryHome()
	const { ctx, listeners, injections, disposeAll } = fakeContext()
	try {
		apply(ctx)
		const defs = toolScope(injections)
		const searchTool = defs.find((d) => d.name === 'mind_memory_search')
		const session = { id: 's-digest', header: {} }

		emitEvents(listeners, session, [
			{ type: 'user/message', seq: 1, time: Date.now(), data: { id: 'u1', source: { kind: 'user' }, content: [{ type: 'text', text: '修一下数据库报错' }] } },
			{ type: 'tool/call', seq: 2, time: Date.now(), data: { name: 'edit_file', arguments: JSON.stringify({ Path: 'src/store-raw.js' }) } },
			{ type: 'tool/result', seq: 3, time: Date.now(), data: { name: 'run_command', stderr: 'SQLITE_BUSY: locked' } },
			{ type: 'assistant/message', seq: 4, time: Date.now(), data: { message: { content: [{ type: 'text', text: '已经修好了，测试通过。' }] } } },
			{ type: 'turn/end', seq: 5, time: Date.now() },
		])

		const hit = await searchTool.execute({ query: 'SQLITE_BUSY', scope: 'all' }, { agent: { session } })
		assert.equal(hit.ok, true)
		assert.ok(Array.isArray(hit.digests) && hit.digests.length >= 1, 'engineering digest returned by mind_memory_search')
		assert.match(hit.digests[0].summary, /store-raw\.js/)
		assert.match(hit.digests[0].summary, /SQLITE_BUSY/)
	} finally {
		disposeAll()
	}
})

test('tool_digest reads the real DSH event shapes: the pwsh tool, object arguments, and message-wrapped results', () => {
	const buf = createToolDigestBuffer()
	// DSH appends tool/call as { turn, step, callId, name, arguments } with object arguments.
	buf.record('s-real', {
		type: 'tool/call',
		seq: 10,
		time: 2000,
		data: { turn: 1, step: 0, callId: 'call-1', name: 'pwsh', arguments: { command: 'npm test', description: 'Run the test suite' } },
	})
	buf.record('s-real', {
		type: 'tool/call',
		seq: 11,
		time: 2001,
		data: { turn: 1, step: 0, callId: 'call-2', name: 'write', arguments: { file_path: 'C:\\repo\\src\\db.js', content: 'x' } },
	})
	// DSH appends tool/result as { turn, step, message: { content, isError } } — the event carries no tool name.
	buf.record('s-real', {
		type: 'tool/result',
		seq: 12,
		time: 2002,
		data: {
			turn: 1,
			step: 0,
			message: {
				role: 'tool',
				source: { kind: 'tool', callId: 'call-1' },
				toolCallId: 'call-1',
				content: [{ type: 'text', text: 'Error: SQLITE_BUSY database is locked' }],
				isError: true,
			},
		},
	})
	// A mind_* result is recognised through its callId and stays out of the digest.
	buf.record('s-real', {
		type: 'tool/call',
		seq: 13,
		time: 2003,
		data: { turn: 1, step: 0, callId: 'call-3', name: 'mind_memory_search', arguments: { query: 'x' } },
	})
	buf.record('s-real', {
		type: 'tool/result',
		seq: 14,
		time: 2004,
		data: {
			turn: 1,
			step: 0,
			message: {
				role: 'tool',
				source: { kind: 'tool', callId: 'call-3' },
				toolCallId: 'call-3',
				content: [{ type: 'text', text: 'ERR_FROM_MEMORY should never surface' }],
				isError: false,
			},
		},
	})

	const drained = buf.drain('s-real')
	assert.ok(drained !== null, 'the turn produced a digest')
	assert.match(drained.summary, /npm test/, 'the pwsh command is captured')
	assert.match(drained.summary, /src\/db\.js/, 'the written file is captured')
	assert.match(drained.summary, /SQLITE_BUSY/, 'the error code inside message.content is captured')
	assert.equal(drained.summary.includes('ERR_FROM_MEMORY'), false, 'mind_* results stay out of the digest')
	assert.ok(drained.entities.includes('src/db.js'))
	assert.equal(drained.seq, 14)
	assert.equal(drained.ts, 2004)
})

test('Smart Upsert Gate flags near-duplicate or conflicting appends without blocking writes', () => {
	const home = mkdtempSync(join(tmpdir(), 'dsh-phase2-upsert-'))
	try {
		museGlobalMemoryTool(home, {
			text: '# 全体记忆\n\n## 关于你\n- 默认数据库方案统一采用 SQLite WAL 本地单文件存储\n',
		})

		// Unrelated entry -> no conflict hint.
		const unrelated = museGlobalMemoryTool(home, {
			append: '- 前端界面偏好高对比度深色主题',
			section: '## 关于你',
		})
		assert.equal(unrelated.ok, true)
		assert.equal(unrelated.similarExisting, undefined)
		assert.equal(unrelated.conflictHint, undefined)

		// Similar/conflicting entry on the same topic -> surfaces similarExisting + conflictHint.
		const conflict = museGlobalMemoryTool(home, {
			append: '- 默认数据库方案改为 PostgreSQL 替代 SQLite WAL 本地存储',
			section: '## 关于你',
		})
		assert.equal(conflict.ok, true)
		assert.ok(Array.isArray(conflict.similarExisting) && conflict.similarExisting.length >= 1)
		assert.match(conflict.similarExisting[0], /SQLite WAL/)
		assert.match(conflict.conflictHint, /old_text \+ new_text/)
	} finally {
		rmSync(home, { recursive: true, force: true })
	}
})
