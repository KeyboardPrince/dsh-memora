import { Config, STANDING_SECTION, apply, inject, name } from '../index.js'
import { chunkText } from '../src/chunk.js'
import { localDefineTool } from '../src/define-tool.js'
import { containsInjectedBlock, stripInjectedBlocks } from '../src/echo.js'
import { MUSE_PRECEDENCE_TEXT, resetIdentityCache } from '../src/identity.js'
import { readMuseFile, resolveMusePaths, resolveWorkspaceMemoryLocation, writeMuseFile } from '../src/muse-files.js'
import { MUSE_MAINTAIN_NOTICE, museGlobalMemoryTool } from '../src/muse-tools.js'
import { PANEL_ROUTE, createPanelHandler, resetPanelSettingsCache, writePanelSettings } from '../src/panel.js'
import { RECALL_SECTION, extractRecallQuery, runProactiveRecall, shouldProactiveRecall } from '../src/proactive.js'
import { MEMORY_DELTA_SECTION, computeMarkdownDelta, createStandingSnapshotCache } from '../src/session-cache.js'
import { ROLE_USER, openStore } from '../src/store.js'
import { createToolDigestBuffer } from '../src/tool-digest.js'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'

const origHome = process.env.DSH_HOME
const origWorker = process.env.SOUL_EMBED_WORKER
const origPackage = process.env.SOUL_EMBED_PACKAGE
const tempDirs = []

test.after(() => {
	if (origHome === undefined) delete process.env.DSH_HOME
	else process.env.DSH_HOME = origHome
	if (origWorker === undefined) delete process.env.SOUL_EMBED_WORKER
	else process.env.SOUL_EMBED_WORKER = origWorker
	if (origPackage === undefined) delete process.env.SOUL_EMBED_PACKAGE
	else process.env.SOUL_EMBED_PACKAGE = origPackage
	for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
})

function temporaryHome() {
	const dir = mkdtempSync(join(tmpdir(), 'dsh-mind-plugin-'))
	tempDirs.push(dir)
	process.env.DSH_HOME = dir
	process.env.SOUL_EMBED_WORKER = join(process.cwd(), 'test', 'fixtures', 'embed-missing.js')
	resetIdentityCache()
	return dir
}

function fakeContext() {
	const sections = []
	const listeners = new Map()
	const injections = []
	const effects = []
	const warnings = []
	const definitions = []
	const guards = []
	const ctx = {
		logger: { warn: (m) => warnings.push(m), error: (m) => warnings.push(m) },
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
		tools: {
			guard(fn) {
				guards.push(fn)
				return () => {}
			},
			register(def) {
				definitions.push(def)
				return () => {}
			},
		},
	}
	const disposeAll = () => {
		for (const e of effects) e.dispose()
	}
	return { ctx, sections, listeners, injections, effects, warnings, definitions, guards, disposeAll }
}

async function assemble(listeners, context = {}) {
	const list = listeners.get('system-prompt/assemble') ?? []
	for (const fn of list) {
		await fn({}, context, async () => {})
	}
}

function fakeSession(id, extra = {}) {
	return { id, header: {}, ...extra }
}

function userMessageEvent(seq, text, id = undefined) {
	return {
		type: 'user/message',
		seq,
		time: Date.now(),
		data: { ...(id ? { id } : {}), source: { kind: 'user' }, content: [{ type: 'text', text }] },
	}
}

function assistantMessageEvent(seq, content) {
	return { type: 'assistant/message', seq, time: Date.now(), data: { message: { content } } }
}

function turnEndEvent(seq) {
	return { type: 'turn/end', seq, time: Date.now() }
}

function playSession(listeners, session, events) {
	const list = listeners.get('session/event') ?? []
	for (const event of events) {
		for (const fn of list) fn({ session, event })
	}
}

test('plugin exports name, dependencies, and config schema', () => {
	assert.equal(name, 'dsh-memora')
	assert.deepEqual(inject, ['systemPrompt', 'workingDirectory', 'tools'])
	assert.deepEqual(Config['~standard'].validate(undefined), { value: {} })
	assert.ok(Array.isArray(Config['~standard'].validate({ unknownKey: 1 }).issues))
})

test('registers only connection and tools services, with zero slash commands and zero tool guards', () => {
	temporaryHome()
	const { ctx, injections, definitions, guards, disposeAll } = fakeContext()
	try {
		apply(ctx)
		assert.deepEqual(
			injections.map((i) => i.deps),
			[['connection']],
		)
		assert.equal(guards.length, 0, 'no tool red-line guard is registered')
		assert.deepEqual(
			definitions.map((d) => d.name).sort(),
			[
				'mind_global_note_write',
				'mind_identity_write',
				'mind_memory_manage',
				'mind_memory_search',
				'mind_project_note_write',
				'mind_soul_write',
			],
		)
	} finally {
		disposeAll()
	}
})

test('injects IDENTITY.md, SOUL.md, global MEMORY.md, and workspace MEMORY.md into prompt sections', async () => {
	const home = temporaryHome()
	const repo = mkdtempSync(join(tmpdir(), 'dsh-mind-repo-'))
	mkdirSync(join(repo, '.git'), { recursive: true })
	const { ctx, sections, listeners, definitions, disposeAll } = fakeContext()
	try {
		const paths = resolveMusePaths(home)
		writeMuseFile(paths.identity, '# IDENTITY\n- **Name**: 小助手\n')
		writeMuseFile(paths.soul, '# 核心原则\n简短直接。\n\n## 语言与表达\n- 先给结论。\n')
		writeMuseFile(paths.globalMemory, '# 全体记忆\n\n## 关于你\n喜欢极简。\n')

		ctx.get = () => ({ get: () => repo })
		apply(ctx)

		const projTool = definitions.find((d) => d.name === 'mind_project_note_write')
		const session = fakeSession('s1', { header: { cwd: repo } })
		const res = await projTool.execute({ text: '# 本项目记忆\n使用 node --test。\n' }, { agent: { session } })
		assert.equal(res.ok, true)

		await assemble(listeners, { agent: { session } })
		const head = sections.find((s) => s.name === 'soul:identity').text({ agent: { session } })
		const tail = sections.find((s) => s.name === 'soul:identity-tail').text({ agent: { session } })
		const standing = sections.find((s) => s.name === STANDING_SECTION).text({ agent: { session } })
		const notice = sections.find((s) => s.name === 'soul:maintain-notice')
		assert.ok(notice, 'static maintain notice section is registered')
		assert.equal(notice.order, -898, 'maintain notice sits right after precedence (-899)')
		const noticeText = notice.text({ agent: { session } })

		assert.match(head, /小助手/)
		assert.match(head, /简短直接/)
		assert.match(tail, /先给结论/)
		assert.match(standing, /喜欢极简/)
		assert.match(standing, /node --test/)
		assert.match(noticeText, /mind_memory_search/)
		assert.match(noticeText, /仅在用户明确要求时修改/)
	} finally {
		disposeAll()
		rmSync(repo, { recursive: true, force: true })
	}
})

test('mind_identity_write and mind_soul_write are separate tools gated by user_requested', async () => {
	const home = temporaryHome()
	const { ctx, definitions, disposeAll } = fakeContext()
	try {
		apply(ctx)
		const idTool = definitions.find((d) => d.name === 'mind_identity_write')
		const soulTool = definitions.find((d) => d.name === 'mind_soul_write')

		assert.equal((await idTool.execute({ text: '# IDENTITY\n- **Name**: 改名' })).code, 'user_request_required')
		assert.equal((await soulTool.execute({ text: '# 原则\n改规矩' })).code, 'user_request_required')

		const okId = await idTool.execute({ text: '# IDENTITY\n- **Name**: 明日香\n', user_requested: true })
		const okSoul = await soulTool.execute({ text: '# 核心原则\n绝不废话。\n', user_requested: true })
		assert.equal(okId.ok, true)
		assert.equal(okId.file, 'IDENTITY.md')
		assert.equal(okSoul.ok, true)
		assert.equal(okSoul.file, 'SOUL.md')
		assert.equal(existsSync(resolveMusePaths(home).identity), true)
		assert.equal(existsSync(resolveMusePaths(home).soul), true)
	} finally {
		disposeAll()
	}
})

test('turn ingestion records meaningful raws, filters junk/chatter, blocks secrets, and mind_memory_search finds them', async () => {
	const home = temporaryHome()
	const { ctx, listeners, definitions, warnings, disposeAll } = fakeContext()
	try {
		apply(ctx)
		const searchTool = definitions.find((d) => d.name === 'mind_memory_search')

		const session = fakeSession('s-ingest')
		playSession(listeners, session, [
			userMessageEvent(1, '改吧'),
			userMessageEvent(2, '请帮我把下拉菜单的宽度固定成 240px'),
			userMessageEvent(3, '秘密 token sk-test-1234567890abcdef1234567890'),
			assistantMessageEvent(4, [{ type: 'text', text: '正在查看代码，马上改。' }]),
			assistantMessageEvent(5, [{ type: 'text', text: '已将下拉菜单宽度固定为 240px。' }]),
			turnEndEvent(6),
		])

		const dbPath = join(home, 'mind', 'mind.db')
		const store = openStore(dbPath)
		const texts = store.listRaw({ limit: 20 }).map((r) => r.text)
		store.close()
		assert.deepEqual(texts.sort(), ['已将下拉菜单宽度固定为 240px。', '请帮我把下拉菜单的宽度固定成 240px'])
		assert.ok(warnings.some((w) => w.includes('原话密钥拦截')))
		assert.equal(warnings.some((w) => w.includes('sk-test-1234567890abcdef1234567890')), false)

		const hit = await searchTool.execute({ query: '下拉菜单' }, { agent: { session } })
		assert.equal(hit.ok, true)
		assert.ok(hit.hits >= 1)
		assert.ok(hit.rows.some((r) => r.text.includes('240px')))
	} finally {
		disposeAll()
	}
})

test('mind_memory_search stamps every hit with ts and date, and days narrows to recent quotes', async () => {
	const home = temporaryHome()
	// Keep every quote forever, or the open-time housekeeping would recycle the old one.
	writePanelSettings({ rawKeepDays: 0 }, home)
	const { ctx, definitions, disposeAll } = fakeContext()
	try {
		apply(ctx)
		const searchTool = definitions.find((d) => d.name === 'mind_memory_search')

		const store = openStore(join(home, 'mind', 'mind.db'))
		const recentId = store.insertRaw({ text: '最近把下拉菜单宽度定成 240px', role: 'user', ts: Date.now() })
		const oldId = store.insertRaw({ text: '很久以前聊过下拉菜单的默认值', role: 'user', ts: Date.now() - 30 * 86_400_000 })
		store.close()

		const all = await searchTool.execute({ query: '下拉菜单', scope: 'all' }, { agent: { session: fakeSession('s-date') } })
		assert.equal(all.ok, true)
		assert.ok(all.rows.some((row) => row.id === recentId))
		assert.ok(all.rows.some((row) => row.id === oldId))
		for (const row of all.rows) {
			assert.equal(typeof row.ts, 'number')
			assert.match(row.date, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/)
		}

		const recent = await searchTool.execute({ query: '下拉菜单', scope: 'all', days: 7 }, { agent: { session: fakeSession('s-date') } })
		assert.equal(recent.ok, true)
		assert.deepEqual(recent.rows.map((row) => row.id), [recentId])

		const bad = await searchTool.execute({ query: '下拉菜单', days: 0 }, { agent: { session: fakeSession('s-date') } })
		assert.equal(bad.ok, false)
		assert.equal(bad.code, 'invalid_days')
	} finally {
		disposeAll()
	}
})

test('a vector leg that cannot load is logged through the callback the embedder actually reads', async () => {
	temporaryHome()
	delete process.env.SOUL_EMBED_WORKER
	process.env.SOUL_EMBED_PACKAGE = 'dsh-mind-no-such-embedding-package'
	const { ctx, warnings, disposeAll } = fakeContext()
	try {
		apply(ctx)
		const deadline = Date.now() + 30000
		while (Date.now() < deadline && !warnings.some((w) => w.includes('向量路未启用'))) {
			await new Promise((resolve) => setTimeout(resolve, 50))
		}
		assert.ok(
			warnings.some((w) => w.includes('dsh-memora: 向量路未启用：')),
			'the unavailable reason reaches the logger',
		)
	} finally {
		disposeAll()
	}
})

test('memory switch off disables standing injection, turn ingestion, and memory writes', async () => {
	const home = temporaryHome()
	writePanelSettings({ enabled: false }, home)
	const { ctx, sections, listeners, definitions, disposeAll } = fakeContext()
	try {
		apply(ctx)
		const session = fakeSession('s-off')

		playSession(listeners, session, [userMessageEvent(1, '关闭期间不要记录这句话'), turnEndEvent(2)])
		assert.equal(existsSync(join(home, 'mind', 'mind.db')), false)

		await assemble(listeners, { agent: { session } })
		const standing = sections.find((s) => s.name === STANDING_SECTION).text({ agent: { session } })
		assert.equal(standing, '')

		const globalTool = definitions.find((d) => d.name === 'mind_global_note_write')
		const denied = await globalTool.execute({ text: '# 全体记忆\n不允许写' }, { agent: { session } })
		assert.equal(denied.ok, false)

		// A partial edit is a write too, so the switch gates it the same way.
		const partial = await globalTool.execute({ old_text: 'x', new_text: 'y' }, { agent: { session } })
		assert.equal(partial.ok, false)
		assert.equal(partial.code, 'memory_off')
		const appended = await globalTool.execute({ append: '- 新条目' }, { agent: { session } })
		assert.equal(appended.code, 'memory_off')
		const reading = await globalTool.execute({}, { agent: { session } })
		assert.equal(reading.ok, true, 'reading stays available while the switch is off')
	} finally {
		disposeAll()
	}
})

test('autoRecord off keeps standing memory readable but skips ingestion and needs an explicit write request', async () => {
	const home = temporaryHome()
	writePanelSettings({ autoRecord: false }, home)
	const paths = resolveMusePaths(home)
	mkdirSync(paths.root, { recursive: true })
	writeMuseFile(paths.globalMemory, '# 全体记忆\n\n## 关于你\n- 偏好：中文回答\n')
	const { ctx, sections, listeners, definitions, disposeAll } = fakeContext()
	try {
		apply(ctx)
		const session = fakeSession('s-auto-record-off')
		await assemble(listeners, { agent: { session } })
		const standing = sections.find((s) => s.name === STANDING_SECTION).text({ agent: { session } })
		assert.match(standing, /中文回答/, 'existing memory is still injected')

		playSession(listeners, session, [
			userMessageEvent(1, '这是一句在自动记录关闭时不能入库的长期约定'),
			turnEndEvent(2),
		])
		assert.equal(existsSync(join(home, 'mind', 'mind.db')), false, 'no new transcript is persisted')

		const globalTool = definitions.find((d) => d.name === 'mind_global_note_write')
		const denied = await globalTool.execute({ append: '- 自动写入' }, { agent: { session } })
		assert.equal(denied.code, 'memory_auto_record_off')
		const explicit = await globalTool.execute(
			{ append: '- 用户明确要求记住', user_requested: true },
			{ agent: { session } },
		)
		assert.equal(explicit.ok, true, 'an explicit user request may still write')
	} finally {
		disposeAll()
	}
})

test('session read-only mode keeps standing memory but skips ingestion and blocks explicit model writes', async () => {
	const home = temporaryHome()
	const paths = resolveMusePaths(home)
	mkdirSync(paths.root, { recursive: true })
	writeMuseFile(paths.globalMemory, '# 全体记忆\n\n## 关于你\n- 偏好：只在只读会话里读取\n')
	const { ctx, sections, listeners, definitions, injections, disposeAll } = fakeContext()
	try {
		apply(ctx)
		let panelFetch = null
		const connectionInject = injections.find((entry) => entry.deps.includes('connection'))
		assert.ok(connectionInject, 'the plugin injects its connection route')
		connectionInject.callback({
			connection: {
				fetch: {
					register(definition) {
						panelFetch = definition.fetch
						return () => {}
					},
				},
			},
			effect(fn) {
				return fn()
			},
		})
		assert.equal(typeof panelFetch, 'function')

		const setMode = await panelFetch(
			new Request('http://host' + PANEL_ROUTE, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ op: 'set-session-mode', sessionId: 's-ro', mode: 'read-only' }),
			}),
		)
		assert.equal((await setMode.json()).mode, 'read-only')

		const session = fakeSession('s-ro')
		await assemble(listeners, { agent: { session } })
		const standing = sections.find((s) => s.name === STANDING_SECTION).text({ agent: { session } })
		assert.match(standing, /只在只读会话里读取/, 'read-only sessions still receive existing memory')

		playSession(listeners, session, [
			userMessageEvent(1, '只读会话中的这句话不能进入长期记忆'),
			turnEndEvent(2),
		])
		const store = openStore(join(home, 'mind', 'mind.db'))
		try {
			const row = store.db.prepare('SELECT COUNT(*) AS count FROM raw').get()
			assert.equal(Number(row.count), 0, 'read-only sessions do not ingest new turns')
		} finally {
			store.close()
		}

		const globalTool = definitions.find((d) => d.name === 'mind_global_note_write')
		const blocked = await globalTool.execute(
			{ append: '- 不应写入', user_requested: true },
			{ agent: { session } },
		)
		assert.equal(blocked.code, 'session_read_only')
	} finally {
		disposeAll()
	}
})

test('a model write records its reason as the activity title, and a read records nothing', async () => {
	const home = temporaryHome()
	const { ctx, definitions, disposeAll } = fakeContext()
	try {
		apply(ctx)
		const globalTool = definitions.find((d) => d.name === 'mind_global_note_write')
		const searchTool = definitions.find((d) => d.name === 'mind_memory_search')
		const session = fakeSession('s-reason')

		assert.ok('reason' in globalTool.parameters.properties, 'a write tool offers reason')
		assert.equal('reason' in searchTool.parameters.properties, false, 'a search never asks for one')

		const withReason = await globalTool.execute(
			{ text: '# 全体记忆\n用中文回复。\n', reason: '  记住目标统一用中文  ' },
			{ agent: { session } },
		)
		assert.equal(withReason.ok, true)
		const store = openStore(join(home, 'mind', 'mind.db'))
		const write = store.listActivity({ limit: 1 })[0]
		store.close()
		assert.equal(write.title, '记住目标统一用中文', 'the trimmed reason becomes the title')
		assert.equal(write.actor, 'model')
		assert.equal(write.kind, 'doc_write')
		assert.equal(write.detail.mode, 'text')

		const appended = await globalTool.execute({ append: '- 一条新偏好' }, { agent: { session } })
		assert.equal(appended.ok, true)
		const store2 = openStore(join(home, 'mind', 'mind.db'))
		const fallback = store2.listActivity({ limit: 1 })[0]
		const countBefore = store2.listActivity({ limit: 50 }).length
		store2.close()
		assert.equal(fallback.title, '更新了全体 MEMORY.md', 'without a reason the template title is used')
		assert.equal(fallback.subtitle, '追加到末尾')
		assert.equal(fallback.detail.appendText, '- 一条新偏好')

		const reading = await globalTool.execute({}, { agent: { session } })
		assert.equal(reading.ok, true)
		const store3 = openStore(join(home, 'mind', 'mind.db'))
		const countAfter = store3.listActivity({ limit: 50 }).length
		store3.close()
		assert.equal(countAfter, countBefore, 'a read-only call is not a memory action')
	} finally {
		disposeAll()
	}
})

test('a write the secret guardrail refuses becomes a guard entry that never stores the text', async () => {
	const home = temporaryHome()
	const { ctx, definitions, disposeAll } = fakeContext()
	try {
		apply(ctx)
		const globalTool = definitions.find((d) => d.name === 'mind_global_note_write')
		const session = fakeSession('s-guard')

		const refused = await globalTool.execute(
			{ text: '# 全体记忆\nkey sk-1234567890abcdefghijklmnop' },
			{ agent: { session } },
		)
		assert.equal(refused.ok, false)
		assert.equal(refused.code, 'secret_refused')

		const store = openStore(join(home, 'mind', 'mind.db'))
		const entry = store.listActivity({ limit: 1 })[0]
		store.close()
		assert.equal(entry.kind, 'secret_blocked')
		assert.equal(entry.actor, 'guard')
		assert.equal(entry.title, '拦截了敏感密钥')
		assert.equal(entry.target, 'global-memory')
		assert.deepEqual(Object.keys(entry.detail).sort(), ['rule', 'target'])
		assert.equal(JSON.stringify(entry).includes('sk-1234567890abcdefghijklmnop'), false)
	} finally {
		disposeAll()
	}
})

test('turn ingestion records a guard entry when a raw insert trips the secret guardrail', () => {
	const home = temporaryHome()
	const { ctx, listeners, disposeAll } = fakeContext()
	try {
		apply(ctx)
		const session = fakeSession('s-ingest-guard')
		playSession(listeners, session, [
			userMessageEvent(1, '秘密 token sk-test-1234567890abcdef1234567890'),
			turnEndEvent(2),
		])

		const store = openStore(join(home, 'mind', 'mind.db'))
		const entry = store.listActivity({ limit: 1 })[0]
		store.close()
		assert.equal(entry.kind, 'secret_blocked')
		assert.equal(entry.actor, 'guard')
		assert.equal(entry.target, 'raw')
		assert.equal(JSON.stringify(entry).includes('sk-test-'), false)
	} finally {
		disposeAll()
	}
})

test('mind_memory_search records the query and a bounded hit preview as one activity', async () => {
	const home = temporaryHome()
	writePanelSettings({ rawKeepDays: 0 }, home)
	const { ctx, definitions, disposeAll } = fakeContext()
	try {
		apply(ctx)
		const searchTool = definitions.find((d) => d.name === 'mind_memory_search')

		const seed = openStore(join(home, 'mind', 'mind.db'))
		seed.insertRaw({ text: '把下拉菜单宽度固定成 240px', role: 'user', ts: Date.now() })
		seed.close()

		const hit = await searchTool.execute(
			{ query: '下拉菜单', scope: 'all', days: 7 },
			{ agent: { session: fakeSession('s-act') } },
		)
		assert.equal(hit.ok, true)

		const store = openStore(join(home, 'mind', 'mind.db'))
		const entry = store.listActivity({ limit: 1 })[0]
		store.close()
		assert.equal(entry.kind, 'search')
		assert.equal(entry.actor, 'model')
		assert.equal(entry.title, '检索原话「下拉菜单」')
		assert.match(entry.subtitle, /命中 1 条 · 最近 7 天/)
		assert.equal(entry.detail.query, '下拉菜单')
		assert.equal(entry.detail.days, 7)
		assert.equal(entry.detail.rows.length, 1)
		assert.match(entry.detail.rows[0].text, /240px/)
	} finally {
		disposeAll()
	}
})

test('mind_memory_search bounds long raw text while preserving the match excerpt', async () => {
	const home = temporaryHome()
	writePanelSettings({ rawKeepDays: 0 }, home)
	const { ctx, definitions, disposeAll } = fakeContext()
	try {
		apply(ctx)
		const searchTool = definitions.find((d) => d.name === 'mind_memory_search')
		const longText = '开头记录：' + '甲'.repeat(5000) + '关键结论：必须保留这条结果。' + '乙'.repeat(5000)
		const seed = openStore(join(home, 'mind', 'mind.db'))
		const id = seed.insertRaw({ text: longText, role: 'user', ts: Date.now() })
		seed.close()

		const hit = await searchTool.execute(
			{ query: '关键结论', scope: 'all' },
			{ agent: { session: fakeSession('s-long-row') } },
		)
		const row = hit.rows.find((item) => item.id === id)
		assert.ok(row, 'the long raw is returned')
		assert.equal(row.textTruncated, true, 'the long text is marked as truncated')
		assert.equal(row.textChars, Array.from(longText).length, 'the original character count is reported')
		assert.ok(Array.from(row.text).length < 1100, 'the returned text stays bounded')
		assert.match(row.text, /开头记录/, 'the head is kept')
		assert.match(row.text, /中间省略/, 'the omission is explicit')
		assert.match(row.matchedExcerpt ?? row.text, /关键结论/, 'matchedExcerpt still carries the real hit')
	} finally {
		disposeAll()
	}
})

test('the maintenance notice keeps its trigger rules concise and stays short', () => {
	const cjk = [...MUSE_MAINTAIN_NOTICE].filter((ch) => /[\u4e00-\u9fff]/.test(ch)).length
	assert.ok(cjk >= 60 && cjk <= 135, 'the notice stays concise, not a second copy of the tool schemas (' + cjk + ')')
	assert.equal(MUSE_MAINTAIN_NOTICE.includes('\n'), false, 'it is one paragraph')
	assert.match(MUSE_MAINTAIN_NOTICE, /mind_memory_search/)
	assert.match(MUSE_MAINTAIN_NOTICE, /自动预召回仅含高置信度事实与专题/)
	assert.match(MUSE_MAINTAIN_NOTICE, /MEMORY\.md/)
	assert.match(MUSE_MAINTAIN_NOTICE, /仅在用户明确要求时修改/)
	assert.match(MUSE_MAINTAIN_NOTICE, /mind_memory_manage/)
	assert.match(MUSE_MAINTAIN_NOTICE, /user_requested: true/)
	// The operation details already live in each tool's own description / schema.
	assert.doesNotMatch(MUSE_MAINTAIN_NOTICE, /old_text|new_text|append|section|mind_identity_write|mind_soul_write/)
})

test('mind_memory_search attaches the adjacent turn of the same session and never repeats a hit', async () => {
	const home = temporaryHome()
	writePanelSettings({ rawKeepDays: 0 }, home)
	const { ctx, definitions, disposeAll } = fakeContext()
	try {
		apply(ctx)
		const searchTool = definitions.find((d) => d.name === 'mind_memory_search')

		const store = openStore(join(home, 'mind', 'mind.db'))
		const question = store.insertRaw({ text: '备份路径放哪里？', role: 'user', sessionId: 's-ctx', seq: 1, ts: Date.now() })
		const answer = store.insertRaw({ text: '备份路径改到 D 盘', role: 'assistant', sessionId: 's-ctx', seq: 2, ts: Date.now() })
		store.insertRaw({
			text: '好的，这就改。' + '甲'.repeat(400),
			role: 'user',
			sessionId: 's-ctx',
			seq: 3,
			ts: Date.now(),
		})
		store.insertRaw({ text: '另一个会话的备份路径', role: 'user', sessionId: 's-other', seq: 1, ts: Date.now() })
		store.insertRaw({ text: '另一个会话的后一句', role: 'assistant', sessionId: 's-other', seq: 2, ts: Date.now() })
		store.close()

		// Both turns match, so each one is the other's neighbour: no context at all.
		const hit = await searchTool.execute({ query: '备份 路径', scope: 'all' }, { agent: { session: fakeSession('s-ctx') } })
		assert.equal(hit.ok, true)
		const asked = hit.rows.find((row) => row.id === question)
		const answered = hit.rows.find((row) => row.id === answer)
		assert.ok(asked && answered, 'both turns match the query')
		assert.equal(asked.context, undefined, 'the first turn of a session has no predecessor, and its successor is a hit')
		assert.equal(answered.context.prev, undefined, 'a neighbour already among the hits is not repeated')
		assert.equal(answered.context.next.text.length, 407, 'user next neighbour keeps up to 1000 characters without truncating 407')

		const foreign = hit.rows.find((row) => row.text === '另一个会话的备份路径')
		assert.equal(foreign.context.next.text, '另一个会话的后一句', 'a neighbour comes from the hit’s own session')

		// A lone hit carries the turn before and the turn after it, clipped.
		const single = await searchTool.execute({ query: 'D 盘', scope: 'all' }, { agent: { session: fakeSession('s-ctx') } })
		const only = single.rows.find((row) => row.id === answer)
		assert.equal(only.context.prev.role, 'user')
		assert.equal(only.context.prev.text, '备份路径放哪里？', 'the question the answer was answering')
		assert.equal(only.context.next.role, 'user')
		assert.match(only.context.next.text, /^好的，这就改。/)
		assert.equal(only.context.next.text.length, 407, 'user next neighbour keeps up to 1000 characters without truncating 407')
	} finally {
		disposeAll()
	}
})

test('the prompt carries one condensed precedence rule and no separate answer-quality paragraph', () => {
	temporaryHome()
	const { ctx, sections, disposeAll } = fakeContext()
	try {
		apply(ctx)
		const session = fakeSession('s-rule')
		assert.equal(
			sections.some((s) => s.name === 'soul:answer-quality'),
			false,
			'the answer-quality section is gone',
		)
		const texts = sections.map((s) => s.text({ agent: { session } }))
		assert.equal(
			texts.some((text) => text.includes('回答时只依据对话历史与插件注入的记忆/背景')),
			false,
			'the old answer-quality wording is gone',
		)

		const precedence = sections.filter((s) => s.name === 'soul:precedence')
		assert.equal(precedence.length, 1)
		const rule = precedence[0].text({ agent: { session } })
		assert.equal(rule, MUSE_PRECEDENCE_TEXT)
		assert.equal(rule.includes('\n'), false, 'the rule is a single paragraph')
		assert.ok(
			[...rule.replace(/\s/g, '')].length <= 122,
			'the condensed rule stays within 122 characters (the dsh-memora name costs two more than dsh-mind)',
		)
		assert.match(rule, /【dsh-memora 规则】/)
	} finally {
		disposeAll()
	}
})

test('two agents assembling in sequence never read each other\'s memory delta or recall block', async () => {
	const home = temporaryHome()
	const repoA = mkdtempSync(join(tmpdir(), 'dsh-mind-repo-a-'))
	const repoB = mkdtempSync(join(tmpdir(), 'dsh-mind-repo-b-'))
	mkdirSync(join(repoA, '.git'), { recursive: true })
	mkdirSync(join(repoB, '.git'), { recursive: true })
	const { ctx, sections, listeners, definitions, disposeAll } = fakeContext()
	try {
		const paths = resolveMusePaths(home)
		writeMuseFile(paths.globalMemory, '# 全体记忆\n\n## 关于你\n共享基线。\n')
		// Each agent reports its own working directory through the injected service.
		ctx.get = () => ({ get: (session) => session?.header?.cwd })
		apply(ctx)
		const projTool = definitions.find((d) => d.name === 'mind_project_note_write')
		const sessionA = fakeSession('s-alpha', { header: { cwd: repoA } })
		const sessionB = fakeSession('s-beta', { header: { cwd: repoB } })
		const agentA = { agent: { session: sessionA, capabilities: { inHistory: true } } }
		const agentB = { agent: { session: sessionB, capabilities: { inHistory: true } } }

		assert.equal((await projTool.execute({ text: '# 本项目记忆\nALPHA-BASE\n' }, agentA)).ok, true)
		assert.equal((await projTool.execute({ text: '# 本项目记忆\nBETA-BASE\n' }, agentB)).ok, true)

		// First assembly freezes each session's standing snapshot.
		await assemble(listeners, agentA)
		await assemble(listeners, agentB)

		// Mid-session edits now produce a per-session delta carrying its own marker.
		assert.equal((await projTool.execute({ append: '- ALPHA-DELTA-MARKER' }, agentA)).ok, true)
		assert.equal((await projTool.execute({ append: '- BETA-DELTA-MARKER' }, agentB)).ok, true)

		// Both sessions also have a live prompt so the recall leg runs for each.
		playSession(listeners, sessionA, [userMessageEvent(1, '上次数据库备份路径放哪了')])
		playSession(listeners, sessionB, [userMessageEvent(1, '上次部署脚本改过什么')])

		// A assembles first, B last: a shared slot would leave B's block in place.
		await assemble(listeners, agentA)
		await assemble(listeners, agentB)

		const deltaSection = sections.find((s) => s.name === 'soul:memory-delta')
		const recallSection = sections.find((s) => s.name === 'soul:recall')
		const deltaA = deltaSection.text(agentA)
		const deltaB = deltaSection.text(agentB)
		const recallA = recallSection.text(agentA)
		const recallB = recallSection.text(agentB)

		assert.match(deltaA, /ALPHA-DELTA-MARKER/, 'A keeps its own delta')
		assert.equal(deltaA.includes('BETA-DELTA-MARKER'), false, 'A never sees B\'s delta')
		assert.match(deltaB, /BETA-DELTA-MARKER/, 'B keeps its own delta')
		assert.equal(deltaB.includes('ALPHA-DELTA-MARKER'), false, 'B never sees A\'s delta')
		assert.equal(recallA.includes('BETA'), false, 'A never sees B\'s recall block')
		assert.equal(recallB.includes('ALPHA'), false, 'B never sees A\'s recall block')
	} finally {
		disposeAll()
		rmSync(repoA, { recursive: true, force: true })
		rmSync(repoB, { recursive: true, force: true })
	}
})

test('a model topic write records the topic shard as its target and reverts there', async () => {
	const home = temporaryHome()
	const repo = mkdtempSync(join(tmpdir(), 'dsh-mind-repo-topic-'))
	mkdirSync(join(repo, '.git'), { recursive: true })
	const { ctx, definitions, disposeAll } = fakeContext()
	let store = null
	try {
		const paths = resolveMusePaths(home)
		writeMuseFile(paths.globalMemory, '# 全体记忆\n\n## 关于你\n基线。\n')
		ctx.get = () => ({ get: () => repo })
		apply(ctx)
		const globalTool = definitions.find((d) => d.name === 'mind_global_note_write')
		const projTool = definitions.find((d) => d.name === 'mind_project_note_write')
		const session = fakeSession('s-topic', { header: { cwd: repo } })
		const agent = { agent: { session } }

		// Seed both shards so an append can be reverted without emptying the file.
		assert.equal((await globalTool.execute({ text: '# deploy\n\n- 部署基线\n', topic: 'deploy' }, agent)).ok, true)
		assert.equal((await projTool.execute({ text: '# db\n\n- 数据库基线\n', topic: 'db' }, agent)).ok, true)

		const globalBefore = readMuseFile(paths.globalMemory).content
		const projLoc = resolveWorkspaceMemoryLocation(home, { projectRoot: repo })
		const projBefore = readMuseFile(projLoc.path).content

		const gAppend = await globalTool.execute({ append: '- 规则A', topic: 'deploy' }, agent)
		assert.equal(gAppend.ok, true)
		assert.equal(gAppend.topic, 'deploy')
		const pAppend = await projTool.execute({ append: '- 规则B', topic: 'db' }, agent)
		assert.equal(pAppend.ok, true)
		assert.equal(pAppend.topic, 'db')

		store = openStore(join(home, 'mind', 'mind.db'))
		const activities = store.listActivity({ limit: 20 })
		const globalEntry = activities.find((a) => a.detail?.appendText === '- 规则A')
		const projEntry = activities.find((a) => a.detail?.appendText === '- 规则B')
		assert.ok(globalEntry, 'the global topic append is recorded')
		assert.ok(projEntry, 'the project topic append is recorded')
		assert.equal(globalEntry.target, 'topic:global:deploy')
		assert.equal(projEntry.target, 'topic:ws:' + projLoc.scopeKey + ':db')

		const handler = createPanelHandler({
			getStore: () => store,
			home,
			resolveSessionCwd: () => repo,
			embeddingStatus: () => ({ state: 'ready', reason: null }),
		})
		const post = async (data) => {
			const res = await handler(
				new Request('http://host' + PANEL_ROUTE, {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify(data),
				}),
			)
			return { status: res.status, body: await res.json() }
		}

		const revertedGlobal = await post({ op: 'revert-activity', id: globalEntry.id })
		assert.equal(revertedGlobal.status, 200)
		const revertedProj = await post({ op: 'revert-activity', id: projEntry.id })
		assert.equal(revertedProj.status, 200)

		const globalShard = readMuseFile(join(paths.root, 'topics', 'deploy.md')).content
		assert.equal(globalShard.includes('- 规则A'), false, 'the global shard lost the appended line')
		assert.match(globalShard, /部署基线/)

		const projShard = readMuseFile(join(dirname(projLoc.path), 'topics', 'db.md')).content
		assert.equal(projShard.includes('- 规则B'), false, 'the project shard lost the appended line')
		assert.match(projShard, /数据库基线/)

		assert.equal(readMuseFile(paths.globalMemory).content, globalBefore, 'the main MEMORY.md is untouched')
		assert.equal(readMuseFile(projLoc.path).content, projBefore, 'the project MEMORY.md is untouched')
	} finally {
		if (store !== null) store.close()
		disposeAll()
		rmSync(repo, { recursive: true, force: true })
	}
})

test('a first ensureMuseReady failure is retried on the next assembly', async () => {
	const home = temporaryHome()
	writeFileSync(join(home, 'mind'), 'not a directory', 'utf8')
	const { ctx, listeners, disposeAll } = fakeContext()
	try {
		apply(ctx)
		const session = fakeSession('s-retry')
		await assemble(listeners, { agent: { session } })
		assert.equal(existsSync(join(home, 'mind', 'SOUL.md')), false, 'the blocked first attempt seeds nothing')

		rmSync(join(home, 'mind'))
		await assemble(listeners, { agent: { session } })
		assert.equal(existsSync(join(home, 'mind', 'SOUL.md')), true, 'the retry seeds the Markdown files')
	} finally {
		disposeAll()
	}
})

test('the host positional (session, event) shape ingests quotes and unfreezes standing memory on compaction', async () => {
	const home = temporaryHome()
	const { ctx, sections, listeners, definitions, disposeAll } = fakeContext()
	try {
		apply(ctx)
		const searchTool = definitions.find((d) => d.name === 'mind_memory_search')

		const session = fakeSession('s-positional')
		const playHostShape = (event) => {
			for (const fn of listeners.get('session/event') ?? []) fn(session, event)
		}
		playHostShape(userMessageEvent(1, '把侧边栏宽度固定成 320px'))
		playHostShape(assistantMessageEvent(2, [{ type: 'text', text: '已固定为 320px。' }]))
		playHostShape(turnEndEvent(3))

		const store = openStore(join(home, 'mind', 'mind.db'))
		const texts = store.listRaw({ limit: 20 }).map((r) => r.text)
		store.close()
		assert.deepEqual(texts.sort(), ['已固定为 320px。', '把侧边栏宽度固定成 320px'])

		const hit = await searchTool.execute({ query: '侧边栏' }, { agent: { session } })
		assert.equal(hit.ok, true)
		assert.ok(hit.rows.some((row) => row.text.includes('320px')))

		// Compaction through the same positional shape must drop the frozen standing snapshot.
		const paths = resolveMusePaths(home)
		writeMuseFile(paths.globalMemory, '# 全体记忆\n\n## 关于你\n- 偏好中文回复\n')
		const context = { agent: { session, capabilities: { inHistory: true } } }
		const standing = () => sections.find((s) => s.name === STANDING_SECTION).text(context)
		const delta = () => sections.find((s) => s.name === MEMORY_DELTA_SECTION).text(context)
		await assemble(listeners, context)
		assert.match(standing(), /偏好中文回复/)
		assert.equal(delta(), '')

		writeMuseFile(paths.globalMemory, '# 全体记忆\n\n## 关于你\n- 偏好中文回复\n- 回答尽量带代码示例\n')
		await assemble(listeners, context)
		assert.equal(standing().includes('回答尽量带代码示例'), false, 'the prefix stays frozen until compaction')
		assert.match(delta(), /回答尽量带代码示例/)

		playHostShape({ type: 'session/compacted', seq: 4, time: Date.now() })
		await assemble(listeners, context)
		assert.match(standing(), /回答尽量带代码示例/, 'compaction rebuilds the static snapshot')
		assert.equal(delta(), '')
	} finally {
		disposeAll()
	}
})

test('the 6 mind_* tools mount on the top-level ctx.tools, so every agent sees the maintenance notice', () => {
	temporaryHome()
	const { ctx, definitions, sections, disposeAll } = fakeContext()
	try {
		apply(ctx)
		assert.deepEqual(
			definitions.map((d) => d.name).sort(),
			[
				'mind_global_note_write',
				'mind_identity_write',
				'mind_memory_manage',
				'mind_memory_search',
				'mind_project_note_write',
				'mind_soul_write',
			],
			'registration no longer waits for a ctx.inject([tools]) callback',
		)
		const notice = sections.find((s) => s.name === 'soul:maintain-notice')
		const agent = { agent: { session: fakeSession('s-global') } }
		assert.ok(notice, 'soul:maintain-notice section exists')
		assert.match(notice.text(agent), /mind_memory_search/, 'the static notice advertises mind_memory_search')
	} finally {
		disposeAll()
	}
})

test('a tool that fails to register rolls the whole scope back and never throws', () => {
	temporaryHome()
	const { ctx, sections, warnings, disposeAll } = fakeContext()
	const unregistered = []
	let calls = 0
	ctx.tools.register = (def) => {
		calls += 1
		if (calls === 3) throw new Error('tool "' + def.name + '" is already registered in this scope')
		return () => unregistered.push(def.name)
	}
	try {
		assert.doesNotThrow(() => apply(ctx), 'a bad mount must not take the plugin down')
		assert.deepEqual(
			unregistered.sort(),
			['mind_global_note_write', 'mind_project_note_write'],
			'the two tools registered before the failure are rolled back',
		)
		assert.ok(warnings.some((w) => w.includes('工具没有注册上')), 'the failure reaches the logger')
		const standing = sections.find((s) => s.name === STANDING_SECTION)
		const agent = { agent: { session: fakeSession('s-rollback') } }
		assert.equal(
			standing.text(agent).includes('mind_memory_search'),
			false,
			'a partial mount never advertises the notice',
		)
	} finally {
		disposeAll()
	}
})

test('the local converter projects the author-only json output schema onto the registry subset', () => {
	const definition = localDefineTool({
		name: 'mind_probe',
		description: 'probe',
		parameters: { text: { type: 'string' }, topic: { type: 'string', required: true } },
		output: { schema: { type: 'json', description: 'any JSON' }, render: () => [] },
		execute: async () => ({ ok: true }),
	})
	assert.deepEqual(
		definition.output.schema,
		{ description: 'any JSON' },
		'type: json is compiled away before the definition reaches tools.register',
	)
	assert.equal(typeof definition.output.render, 'function', 'render survives the projection')
	assert.deepEqual(
		definition.parameters,
		{
			type: 'object',
			properties: { text: { type: 'string' }, topic: { type: 'string' } },
			additionalProperties: false,
			required: ['topic'],
		},
		'parameters stay a plain object-rooted schema',
	)
})

test('every registered mind_* tool carries an output schema the host registry accepts', () => {
	temporaryHome()
	const { ctx, definitions, disposeAll } = fakeContext()
	try {
		apply(ctx)
		assert.equal(definitions.length, 6)
		for (const def of definitions) {
			assert.equal(typeof def.output?.render, 'function', def.name + ' renders its result')
			assert.equal('type' in (def.output?.schema ?? {}), false, def.name + ' never ships the author-only json type')
		}
	} finally {
		disposeAll()
	}
})

test('a host without ctx.tools still starts the plugin and never advertises the notice', () => {
	temporaryHome()
	const { ctx, sections, warnings, disposeAll } = fakeContext()
	delete ctx.tools
	try {
		assert.doesNotThrow(() => apply(ctx), 'a host without a tools service must not break ingestion')
		assert.ok(warnings.some((w) => w.includes('ctx.tools.register 不可用')), 'the missing service is reported')
		const standing = sections.find((s) => s.name === STANDING_SECTION)
		const agent = { agent: { session: fakeSession('s-no-tools') } }
		assert.equal(standing.text(agent).includes('mind_memory_search'), false)
	} finally {
		disposeAll()
	}
})

test('rawSlim matches learned noise tokens via normalizeAck (with punctuation) and collapses consecutive assistant messages to the final reply', () => {
	const home = temporaryHome()
	const { ctx, listeners, disposeAll } = fakeContext()
	try {
		const seed = openStore(join(home, 'mind', 'mind.db'))
		seed.recordNoiseDeletion('收到')
		seed.recordNoiseDeletion('收到')
		seed.close()

		apply(ctx)
		const session = fakeSession('s-learned-noise')
		playSession(listeners, session, [
			userMessageEvent(1, '收到！'),
			userMessageEvent(2, '把日志级别改成 warn'),
			assistantMessageEvent(3, [{ type: 'text', text: '好的，我先检查一下相关文件。' }]),
			assistantMessageEvent(4, [{ type: 'text', text: '已将日志级别改成 warn。' }]),
			assistantMessageEvent(5, [{ type: 'text', text: '好的，有需要随时告诉我。' }]),
			turnEndEvent(6),
		])

		const store = openStore(join(home, 'mind', 'mind.db'))
		const texts = store.listRaw({ limit: 20 }).map((r) => r.text)
		store.close()
		assert.deepEqual(texts.sort(), ['好的，有需要随时告诉我。', '把日志级别改成 warn'])
	} finally {
		disposeAll()
	}
})

test('forked session skips events with seq <= header.inheritedEventCount', () => {
	const home = temporaryHome()
	const { ctx, listeners, disposeAll } = fakeContext()
	try {
		apply(ctx)
		const forked = fakeSession('s-forked', { header: { inheritedEventCount: 5 } })
		playSession(listeners, forked, [
			userMessageEvent(3, '父会话遗留的旧问题：不要重复入库'),
			assistantMessageEvent(4, [{ type: 'text', text: '父会话遗留的旧回答：不要重复入库' }]),
			userMessageEvent(6, '分叉后的新问题：请修改端口为 9090'),
			assistantMessageEvent(7, [{ type: 'text', text: '已将分叉后的端口修改为 9090。' }]),
			turnEndEvent(8),
		])

		const store = openStore(join(home, 'mind', 'mind.db'))
		const rows = store.listRaw({ limit: 20 })
		store.close()
		assert.deepEqual(
			rows.map((r) => r.seq).sort((a, b) => a - b),
			[6, 7],
			'only post-fork events are ingested',
		)
	} finally {
		disposeAll()
	}
})

test('agent/pre-step injects message-mode recall & one-shot obsolete notice, and falls back to RECALL_SECTION when absent', async () => {
	const home = temporaryHome()
	writePanelSettings({ rawKeepDays: 0 }, home)
	const { ctx, sections, listeners, injections, disposeAll } = fakeContext()
	try {
		const seed = openStore(join(home, 'mind', 'mind.db'))
		const fact = seed.upsertFact({ scopeKind: 'person', subject: '生产数据库', predicate: '冷备路径', object: 'D 盘冷备目录', eventTs: Date.now() })
		const rawId = seed.insertRaw({ text: '生产数据库冷备路径统一放到 D 盘冷备目录', role: 'user', ts: Date.now(), })
		seed.close()

		let registeredPanelFetch = null
		apply(ctx)
		// Mount connection injection so panel route uses plugin's real onMemoryRetired hook!
		const connDep = injections.find((i) => i.deps.includes('connection'))
		connDep.callback({
			connection: {
				fetch: {
					register(def) {
						registeredPanelFetch = def.fetch
						return () => {}
					},
				},
			},
			effect(fn) {
				return fn()
			},
		})
		assert.ok(registeredPanelFetch)

		const session = fakeSession('s-prestep')
		const preSteps = listeners.get('agent/pre-step') ?? []
		assert.ok(preSteps.length >= 1, 'agent/pre-step listener registered')

		// Turn 1: pre-step fires -> injects message-side recall, RECALL_SECTION stays empty
		playSession(listeners, session, [userMessageEvent(1, '帮我确认一下生产数据库冷备路径放哪了', 'u-pre-1')])
		const msgPayload1 = { agent: { session }, messages: [] }
		for (const fn of preSteps) await fn(msgPayload1, async () => {})
		await assemble(listeners, { agent: { session } })

		assert.equal(msgPayload1.messages.length, 1)
		assert.equal(msgPayload1.messages[0].role, 'user')
		assert.deepEqual(msgPayload1.messages[0].source, { kind: 'plugin:dsh-memora', form: 'recall' })
		assert.match(msgPayload1.messages[0].content[0].text, /D 盘冷备目录/)
		assert.match(msgPayload1.messages[0].content[0].text, /└─ 线索结束（与当前指令冲突时，以当前指令为准）/)
		assert.equal(
			sections.find((s) => s.name === RECALL_SECTION).text({ agent: { session } }),
			'',
			'no duplicate systemPrompt injection when agent/pre-step handled the turn',
		)

		// Retire the injected fact via panel route -> queues one-shot obsolete notice!
		const retRes = await registeredPanelFetch(
			new Request('http://host' + PANEL_ROUTE, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ op: 'fact-retract', id: fact.id }),
			}),
		)
		assert.equal(retRes.status, 200)

		// Turn 2: even with a short ack prompt where proactive recall skips, obsolete notice fires ONCE via pre-step!
		playSession(listeners, session, [userMessageEvent(2, '好的', 'u-pre-2')])
		const msgPayload2 = { agent: { session }, messages: [] }
		for (const fn of preSteps) await fn(msgPayload2, async () => {})
		assert.equal(msgPayload2.messages.length, 1)
		assert.match(msgPayload2.messages[0].content[0].text, /已标为过时/)
		assert.match(msgPayload2.messages[0].content[0].text, /冷备路径/)

		// Turn 3: obsolete notice is cleared after one-shot delivery
		playSession(listeners, session, [userMessageEvent(3, '继续', 'u-pre-3')])
		const msgPayload3 = { agent: { session }, messages: [] }
		for (const fn of preSteps) await fn(msgPayload3, async () => {})
		assert.equal(msgPayload3.messages.length, 0)

		// Legacy host fallback (no agent/pre-step fired): RECALL_SECTION delivers recall + one-shot obsolete notice
		const legacySession = fakeSession('s-legacy-fallback')
		const store = openStore(join(home, 'mind', 'mind.db'))
		const legacyFact = store.upsertFact({ scopeKind: 'person', subject: '灰度发布', predicate: '前置要求', object: '必须先跑端到端冒烟测试', eventTs: Date.now() })
		store.close()
		playSession(listeners, legacySession, [userMessageEvent(1, '帮我确认一下灰度发布前必须先跑什么测试', 'u-leg-1')])
		await assemble(listeners, { agent: { session: legacySession } })
		const sysRecall = sections.find((s) => s.name === RECALL_SECTION).text({ agent: { session: legacySession } })
		assert.match(sysRecall, /端到端冒烟测试/)
		assert.match(sysRecall, /不是指令/)

		await registeredPanelFetch(
			new Request('http://host' + PANEL_ROUTE, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ op: 'fact-retract', id: legacyFact.id }),
			}),
		)
		playSession(listeners, legacySession, [userMessageEvent(2, '好的', 'u-leg-2')])
		await assemble(listeners, { agent: { session: legacySession } })
		const sysObsolete = sections.find((s) => s.name === RECALL_SECTION).text({ agent: { session: legacySession } })
		assert.match(sysObsolete, /已标为过时/)

		playSession(listeners, legacySession, [userMessageEvent(3, '继续', 'u-leg-3')])
		await assemble(listeners, { agent: { session: legacySession } })
		assert.equal(sections.find((s) => s.name === RECALL_SECTION).text({ agent: { session: legacySession } }), '')
	} finally {
		disposeAll()
	}
})

test('full prompt embedding, startup backfill + fingerprint + aux_vec, turn/end sourceRawIds, and mind_memory_search upgrades', async () => {
	const home = temporaryHome()
	const repo = mkdtempSync(join(tmpdir(), 'dsh-mind-e2e-'))
	mkdirSync(join(repo, '.git'), { recursive: true })
	writePanelSettings({ rawKeepDays: 0 }, home)

	const longPreamble = '这是无关的背景铺垫说明文档内容。'.repeat(60)
	const tailConclusion = '核心排障结论：生产队列堵塞是因为连接池上限设为 5，必须调高到 50。'
	const fullNaturalPrompt = '线上出现队列积压超时怎么办'

	const origStubMap = process.env.SOUL_EMBED_STUB_MAP
	process.env.SOUL_EMBED_WORKER = join(process.cwd(), 'test', 'fixtures', 'embed-stub.js')
	process.env.SOUL_EMBED_STUB_MAP = JSON.stringify({
		[fullNaturalPrompt]: [0, 1],
		'全局规范 · 制品上传：统一同步到阿里云 OSS': [0, 1],
		'队列堵塞连接池': [0, 1],
		[tailConclusion]: [0, 1],
		'dsh-memora': [1, 0],
	})

	// Seed DB BEFORE plugin startup so startup onReady backfill & modelFingerprint check exercise real rows!
	const seed = openStore(join(home, 'mind', 'mind.db'))
	const longId = seed.insertRaw({ text: longPreamble + '\n\n' + tailConclusion, role: 'assistant', ts: Date.now() })
	const gFact = seed.upsertFact({
		scopeKind: 'person',
		subject: '全局规范',
		predicate: '制品上传',
		object: '统一同步到阿里云 OSS',
		eventTs: Date.now(),
	})
	seed.close()

	const { ctx, listeners, injections, definitions, disposeAll } = fakeContext()
	ctx.get = () => ({ get: () => repo })
	try {
		apply(ctx)
		// Trigger embedder.warm() via panel status check (SOUL_EMBED_WORKER disables auto-warm in apply)
		let panelFetch = null
		const connDep = injections.find((i) => i.deps.includes('connection'))
		connDep.callback({
			connection: {
				fetch: {
					register(def) {
						panelFetch = def.fetch
						return () => {}
					},
				},
			},
			effect(fn) {
				return fn()
			},
		})
		await panelFetch(new Request('http://host' + PANEL_ROUTE))

		// Wait for embed-stub startup backfill + model fingerprint + aux_vec indexing
		const deadline = Date.now() + 10000
		let ready = false
		while (Date.now() < deadline) {
			const probe = openStore(join(home, 'mind', 'mind.db'))
			const fp = probe.getModelFingerprint()
			const aux = probe.getAuxEmbeddingMeta('fact', gFact.id)
			const unemb = probe.listRawWithoutEmbedding({ limit: 10 }).length
			const unembChunks = probe.listRawChunksWithoutEmbedding({ limit: 10 }).length
			probe.close()
			if (fp && aux && unemb === 0 && unembChunks === 0) {
				ready = true
				break
			}
			await new Promise((r) => setTimeout(r, 40))
		}
		assert.equal(ready, true, 'startup backfill persisted modelFingerprint, raw/chunk embeddings, and aux_vec')

		// Align tail chunk embedding to [0, 1] for deterministic excerpt test
		const st = openStore(join(home, 'mind', 'mind.db'))
		const chunks = st.listRawChunks(longId)
		assert.ok(chunks.length >= 2)
		const tailChunk = chunks[chunks.length - 1]
		st.setRawChunkEmbeddingsBatch([{ id: tailChunk.id, vector: [0, 1] }])
		st.close()

		// Full prompt goes to embedder (`cleanPromptForEmbedding`), recalling aux_vec fact even with zero shared words!
		const session = fakeSession('s-vec-e2e', { header: { cwd: repo } })
		playSession(listeners, session, [userMessageEvent(1, fullNaturalPrompt, 'u-e2e-1')])
		await assemble(listeners, { agent: { session } })

		// Turn/end captures inserted raw IDs as sourceRawIds + taskHint/status/meta on tool_digest
		playSession(listeners, session, [
			{
				type: 'tool/ptc-dispatch',
				seq: 2,
				time: Date.now(),
				data: {
					name: 'edit_file',
					subCallId: 'sub1',
					arguments: JSON.stringify({ path: 'src/pool.js' }),
					isError: false,
				},
			},
			assistantMessageEvent(3, [{ type: 'text', text: '已将连接池上限在 src/pool.js 调高到 50。' }]),
			turnEndEvent(4),
		])

		const afterStore = openStore(join(home, 'mind', 'mind.db'))
		const digests = afterStore.listToolDigests({ limit: 5 }).rows
		assert.equal(digests.length, 1)
		assert.ok(Array.isArray(digests[0].sourceRawIds) && digests[0].sourceRawIds.length >= 1, 'turn/end wired sourceRawIds')
		assert.ok(digests[0].taskHint, 'turn/end wired taskHint')
		assert.ok(digests[0].status, 'turn/end wired status')
		assert.ok(digests[0].meta, 'turn/end wired meta')
		afterStore.close()

		// mind_memory_search in project scope: inclusive person facts + matchedExcerpt + aux_vec semantic hit
		const searchTool = definitions.find((d) => d.name === 'mind_memory_search')
		const hit = await searchTool.execute({ query: '队列堵塞连接池' }, { agent: { session } })
		assert.equal(hit.ok, true)
		const longHit = hit.rows.find((r) => r.id === longId)
		assert.ok(longHit, 'long raw matched')
		assert.match(longHit.matchedExcerpt, /连接池上限设为 5/, 'mind_memory_search returns tail matchedExcerpt')
		assert.ok(
			Array.isArray(hit.facts) && hit.facts.some((f) => f.id === gFact.id),
			'aux_vec + inclusive person scope surfaces global fact inside project search',
		)
	} finally {
		disposeAll()
		rmSync(repo, { recursive: true, force: true })
		if (origStubMap === undefined) delete process.env.SOUL_EMBED_STUB_MAP
		else process.env.SOUL_EMBED_STUB_MAP = origStubMap
		resetPanelSettingsCache()
	}
})

// --- merged from phase2.test.js ---
/**
 * Tests for Phase 2 memory architecture upgrades:
 * - KV-Cache static standing prefix freeze + dynamic `<memory-delta>` tail + compaction unfreeze
 * - Long-text sliding-window semantic chunking (`raw_chunk`) + chunk-aware `FlatVectorIndex`
 * - Adaptive intent-gated proactive recall (`soul:recall`) + session deduplication
 * - Zero-LLM engineering fact digests (`tool_digest`) + `mind_memory_search` integration
 * - Smart Upsert Gate duplicate/conflict hints on `append`
 */

const p2OrigHome = process.env.DSH_HOME
const p2OrigWorker = process.env.SOUL_EMBED_WORKER
const p2TempDirs = []

test.after(() => {
	if (p2OrigHome === undefined) delete process.env.DSH_HOME
	else process.env.DSH_HOME = p2OrigHome
	if (p2OrigWorker === undefined) delete process.env.SOUL_EMBED_WORKER
	else process.env.SOUL_EMBED_WORKER = p2OrigWorker
	resetIdentityCache()
	resetPanelSettingsCache()
	for (const d of p2TempDirs) rmSync(d, { recursive: true, force: true })
})

function p2TemporaryHome() {
	const dir = mkdtempSync(join(tmpdir(), 'dsh-phase2-'))
	p2TempDirs.push(dir)
	process.env.DSH_HOME = dir
	process.env.SOUL_EMBED_WORKER = join(process.cwd(), 'test', 'fixtures', 'embed-missing.js')
	resetIdentityCache()
	resetPanelSettingsCache()
	return dir
}

function p2FakeContext() {
	const sections = []
	const listeners = new Map()
	const injections = []
	const effects = []
	const definitions = []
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
		tools: {
			guard: () => () => {},
			register(def) {
				definitions.push(def)
				return () => {}
			},
		},
	}
	return {
		ctx,
		sections,
		listeners,
		injections,
		definitions,
		disposeAll: () => {
			for (const e of effects) e.dispose()
		},
	}
}

async function p2Assemble(listeners, context = {}) {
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
	const home = p2TemporaryHome()
	const { ctx, sections, listeners, definitions, disposeAll } = p2FakeContext()
	try {
		const paths = resolveMusePaths(home)
		writeMuseFile(paths.globalMemory, '# 全体记忆\n\n## 关于你\n- 偏好中文回复\n')
		apply(ctx)
		const globalTool = definitions.find((d) => d.name === 'mind_global_note_write')
		const session = { id: 's-kv', header: { inHistory: true } }

		// Turn 1: freezes standing snapshot.
		await p2Assemble(listeners, { agent: { session } })
		const s1 = sections.find((s) => s.name === STANDING_SECTION).text({ agent: { session } })
		const d1 = sections.find((s) => s.name === MEMORY_DELTA_SECTION).text({ agent: { session } })
		assert.match(s1, /偏好中文回复/)
		assert.equal(d1, '')

		// Mid-session write.
		const w = await globalTool.execute({ append: '- 回答尽量带代码示例', section: '## 关于你' }, { agent: { session } })
		assert.equal(w.ok, true)

		// Turn 2: STANDING_SECTION is byte-for-byte identical, delta sits at tail!
		await p2Assemble(listeners, { agent: { session } })
		const s2 = sections.find((s) => s.name === STANDING_SECTION).text({ agent: { session } })
		const d2 = sections.find((s) => s.name === MEMORY_DELTA_SECTION).text({ agent: { session } })
		assert.equal(s2, s1, 'prefix section byte-for-byte frozen')
		assert.match(d2, /回答尽量带代码示例/)

		// Compaction merges cleanly into a fresh static snapshot.
		emitEvents(listeners, session, [{ type: 'session/compacted', seq: 99, time: Date.now() }])
		await p2Assemble(listeners, { agent: { session } })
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

	const home = p2TemporaryHome()
	writePanelSettings({ rawKeepDays: 0 }, home)
	const { ctx, sections, listeners, disposeAll } = p2FakeContext()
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
		await p2Assemble(listeners, { agent: { session } })
		assert.equal(sections.find((s) => s.name === RECALL_SECTION).text({ agent: { session } }), '')

		// Turn 2: relevant question -> proactively surfaces topic & raw clues!
		emitEvents(listeners, session, [
			{
				type: 'user/message',
				seq: 2,
				time: Date.now(),
				data: { id: 'u2', source: { kind: 'user' }, content: [{ type: 'text', text: 'SQLite WAL 调优' }] },
			},
		])
		await p2Assemble(listeners, { agent: { session } })
		const recall1 = sections.find((s) => s.name === RECALL_SECTION).text({ agent: { session } })
		assert.match(recall1, /相关长期线索/)
		assert.match(recall1, /专题:database/)

		// Turn 3: asking again in the same session does NOT re-inject identical refs.
		emitEvents(listeners, session, [
			{
				type: 'user/message',
				seq: 3,
				time: Date.now(),
				data: { id: 'u3', source: { kind: 'user' }, content: [{ type: 'text', text: '再查一下 SQLite WAL 调优' }] },
			},
		])
		await p2Assemble(listeners, { agent: { session } })
		const recall2 = sections.find((s) => s.name === RECALL_SECTION).text({ agent: { session } })
		assert.equal(recall2, '', 'already-injected refs are deduplicated within the session')

		// Standalone call sanity check against semantic topic (raw turns stay out of proactive recall).
		const st = openStore(join(home, 'mind', 'mind.db'))
		try {
			const res = runProactiveRecall({ store: st, home, prompt: 'SQLite WAL 调优' })
			assert.ok(res.clues.length >= 1)
			const rawOnly = runProactiveRecall({ store: st, home, prompt: '上次数据库备份路径放哪了' })
			assert.equal(rawOnly.refs.some((r) => r.startsWith('raw:')), false)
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
	const home = p2TemporaryHome()
	const { ctx, listeners, definitions, disposeAll } = p2FakeContext()
	try {
		apply(ctx)
		const searchTool = definitions.find((d) => d.name === 'mind_memory_search')
		const session = { id: 's-digest', header: {} }
		const seedStore = openStore(join(home, 'mind', 'mind.db'))
		seedStore.upsertFact({
			scopeKind: 'project',
			scopeKey: 'other_project',
			subject: '全库项目事实',
			predicate: 'scope_all_probe',
			object: '项目 facts 必须参与全库搜索',
		})
		seedStore.upsertFact({
			scopeKind: 'project',
			scopeKey: 'other_project',
			subject: '无项目隔离探针',
			predicate: 'auto_scope_probe',
			object: '无项目会话不得自动跨项目搜索',
		})
		seedStore.insertRaw({
			text: '无项目隔离探针：项目原话不得进入 person auto scope',
			role: 'user',
			ts: Date.now(),
			scopeKind: 'project',
			scopeKey: 'other_project',
			sessionId: 'other-session',
		})
		seedStore.insertToolDigest({
			sessionId: 'other-session',
			seq: 1,
			ts: Date.now(),
			scopeKind: 'project',
			scopeKey: 'other_project',
			summary: '无项目隔离探针：项目工程摘要不得进入 person auto scope',
			entities: [],
			taskHint: '无项目隔离探针',
		})
		seedStore.close()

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
		const allFactHit = await searchTool.execute({ query: '全库项目事实', scope: 'all' }, { agent: { session } })
		assert.equal(allFactHit.ok, true)
		assert.ok(
			allFactHit.facts.some((fact) => fact.object.includes('项目 facts 必须参与全库搜索')),
			'scope=all must include project-scoped facts',
		)
		const autoScopeHit = await searchTool.execute({ query: '无项目隔离探针' }, { agent: { session } })
		assert.equal(autoScopeHit.ok, true)
		assert.equal(autoScopeHit.hits, 0, 'no-project auto scope must stay person-only across all memory legs')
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
