import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply } from '../index.js'
import { resetIdentityCache } from '../src/identity.js'
import { hasAssistantSubstance, isAssistantNoise, isJunkRaw } from '../src/noise.js'
import { createPanelHandler, PANEL_ROUTE, readPanelSettings, writePanelSettings } from '../src/panel.js'
import { openStore } from '../src/store.js'

const origHome = process.env.DSH_HOME
const origWorker = process.env.SOUL_EMBED_WORKER
const tempDirs = []

test.after(() => {
	if (origHome === undefined) delete process.env.DSH_HOME
	else process.env.DSH_HOME = origHome
	if (origWorker === undefined) delete process.env.SOUL_EMBED_WORKER
	else process.env.SOUL_EMBED_WORKER = origWorker
	for (const d of tempDirs) rmSync(d, { recursive: true, force: true })
})

function makeHome() {
	const dir = mkdtempSync(join(tmpdir(), 'dsh-mind-raw-slim-'))
	tempDirs.push(dir)
	process.env.DSH_HOME = dir
	process.env.SOUL_EMBED_WORKER = join(process.cwd(), 'test', 'fixtures', 'embed-missing.js')
	resetIdentityCache()
	return dir
}

function makeFakeHost() {
	const listeners = new Map()
	const effects = []
	const ctx = {
		logger: { warn() {}, error() {} },
		systemPrompt: { section: () => () => {} },
		on(event, fn) {
			const list = listeners.get(event) ?? []
			list.push(fn)
			listeners.set(event, list)
			return () => {}
		},
		effect(fn) {
			const dispose = fn()
			effects.push(typeof dispose === 'function' ? dispose : () => {})
			return dispose
		},
		inject() {},
		get() { return undefined },
	}
	return {
		ctx,
		emit(session, events) {
			for (const event of events) {
				for (const fn of listeners.get('session/event') ?? []) fn({ session, event })
			}
		},
		dispose() {
			for (const d of effects) d()
		},
	}
}

test('isJunkRaw filters pure acknowledgements and keeps actionable short commands', () => {
	for (const junk of ['好的', '改吧', '行了', '明白了', '嗯好', '算了']) {
		assert.equal(isJunkRaw(junk), true, junk + ' should be junk')
	}
	for (const keep of ['做2', '动手吧', '开工', '没问题就修吧']) {
		assert.equal(isJunkRaw(keep), false, keep + ' should be kept')
	}
})

test('rawSlim drops junk user messages and collapses intermediate assistant chatter by default', () => {
	const home = makeHome()
	const host = makeFakeHost()
	try {
		apply(host.ctx)
		const session = { id: 's-slim', header: {} }
		host.emit(session, [
			{ type: 'user/message', seq: 1, time: 1000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '改吧' }] } },
			{ type: 'user/message', seq: 2, time: 1001, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '把四个默认预设去掉' }] } },
			{ type: 'assistant/message', seq: 3, time: 1002, data: { message: { content: [{ type: 'text', text: '我先查一下配置文件。' }] } } },
			{ type: 'assistant/message', seq: 4, time: 1003, data: { message: { content: [{ type: 'text', text: '已经把四个默认预设去掉了。' }] } } },
			{ type: 'turn/end', seq: 5, time: 1004 },
		])
		const store = openStore(join(home, 'mind', 'mind.db'))
		const rows = store.listRaw({ limit: 20 }).map((r) => ({ role: r.role, text: r.text }))
		store.close()
		assert.deepEqual(
			rows.sort((a, b) => a.role.localeCompare(b.role)),
			[
				{ role: 'assistant', text: '已经把四个默认预设去掉了。' },
				{ role: 'user', text: '把四个默认预设去掉' },
			],
		)
	} finally {
		host.dispose()
	}
})

test('panel set-raw-slim toggles rawSlim without disturbing other settings', async () => {
	const home = makeHome()
	writePanelSettings({ enabled: true, trashDays: 10 }, home)
	const store = openStore(join(home, 'mind', 'mind.db'))
	try {
		const handler = createPanelHandler({ getStore: () => store, home })
		const res = await handler(
			new Request('http://host' + PANEL_ROUTE, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ op: 'set-raw-slim', rawSlim: false }),
			}),
		)
		const body = await res.json()
		assert.equal(body.ok, true)
		assert.equal(readPanelSettings(home).rawSlim, false)
		assert.equal(readPanelSettings(home).trashDays, 10)
	} finally {
		store.close()
	}
})

test('tidyNoiseRaws cleans user acks, assistant progress/courtesy noise, and optional legacy empty-shell digests', () => {
	const home = makeHome()
	const store = openStore(join(home, 'mind', 'mind.db'))
	try {
		const uAck = store.insertRaw({ text: '好的', role: 'user', ts: 1000 })
		const uKeep = store.insertRaw({ text: '数据库备份路径放在 D 盘', role: 'user', ts: 1001 })
		const aProgress = store.insertRaw({ text: '找到两个相关仓库。读取它们的说明。', role: 'assistant', ts: 1002 })
		const aCloser = store.insertRaw({ text: '好，那就等两个 PR 合并即可。有需要再叫我。', role: 'assistant', ts: 1003 })
		const aKeep = store.insertRaw({ text: '已将 src/db.js 中的超时改成了 5000ms。', role: 'assistant', ts: 1004 })

		const dShell = store.insertToolDigest({ summary: '遇到错误: CodeRunFailedError, ToolCallError, EXIT', ts: 1005 })
		const dMixedShell = store.insertToolDigest({
			summary: '遇到错误: NativeCommandError, TypeError, CodeRunFailedError, SyntaxError',
			entities: ['NativeCommandError', 'TypeError', 'CodeRunFailedError', 'SyntaxError'],
			ts: 1006,
		})
		const dRealErr = store.insertToolDigest({ summary: '遇到错误: SQLITE_BUSY', entities: ['SQLITE_BUSY'], meta: { errors: ['SQLITE_BUSY: database is locked'] }, ts: 1007 })
		const dKeep = store.insertToolDigest({ summary: '修改了 src/db.js | 遇到错误: SQLITE_BUSY', ts: 1008 })

		const res = store.tidyNoiseRaws({ includeDigests: true })
		assert.equal(res.length, 3)
		assert.equal(res.rawsCleaned, 3)
		assert.equal(res.digestsCleaned, 2)
		assert.equal(res.cleaned, 5)

		assert.equal(store.getRaw(uAck), null)
		assert.equal(store.getRaw(aProgress), null)
		assert.equal(store.getRaw(aCloser), null)
		assert.ok(store.getRaw(uKeep))
		assert.ok(store.getRaw(aKeep))

		const digests = store.listToolDigests({ limit: 20 }).rows.map((d) => d.id)
		assert.equal(digests.includes(dShell), false)
		assert.equal(digests.includes(dMixedShell), false)
		assert.equal(digests.includes(dRealErr), true)
		assert.equal(digests.includes(dKeep), true)
	} finally {
		store.close()
	}
})

test('cleanup-raws dryRun returns exact counts for noise raws, legacy digests, and expired AI replies without mutating SQLite', async () => {
	const home = makeHome()
	writePanelSettings({ enabled: true, aiSlimDays: 14 }, home)
	const store = openStore(join(home, 'mind', 'mind.db'))
	try {
		const now = Date.now()
		store.insertRaw({ text: '好的', role: 'user', ts: now - 1000 })
		store.insertRaw({ text: '稍等，让我看看相关文件。', role: 'assistant', ts: now - 1000 })
		store.insertRaw({ text: '关键说明。'.repeat(120), role: 'assistant', ts: now - 20 * 86_400_000 })
		store.insertRaw({ text: '这条是正常保留的长期用户消息', role: 'user', ts: now - 300 * 86_400_000 })
		store.insertToolDigest({ summary: '遇到错误: CodeRunFailedError, ToolCallError, EXIT', ts: now - 1000 })
		const rawState = () => store.db.prepare('SELECT id, deleted_at, retired_at FROM raw ORDER BY id').all()
		const digestState = () => store.db.prepare('SELECT id, deleted_at, retired_at FROM tool_digest ORDER BY id').all()
		const rawsBefore = rawState()
		const digestsBefore = digestState()
		const handler = createPanelHandler({ getStore: () => store, home })
		const post = async (body) => {
			const res = await handler(new Request('http://host' + PANEL_ROUTE, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify(body),
			}))
			return { status: res.status, body: await res.json() }
		}

		const dry = await post({ op: 'cleanup-raws', dryRun: true })
		assert.equal(dry.status, 200)
		assert.equal(dry.body.ok, true)
		assert.equal(dry.body.dryRun, true)
		assert.equal(dry.body.days, 14)
		assert.ok(dry.body.rawsCleaned > 0, 'counts noise raws')
		assert.ok(dry.body.digestsCleaned > 0, 'counts legacy digests')
		assert.ok(dry.body.expiredRemoved > 0, 'counts expired uncited AI replies')
		assert.equal(dry.body.total, dry.body.rawsCleaned + dry.body.digestsCleaned + dry.body.expiredRemoved)
		assert.ok(Array.isArray(dry.body.samples), 'dryRun includes preview samples')
		assert.ok(dry.body.samples.length >= 1 && dry.body.samples.length <= 5, 'caps preview samples to 5 items')
		for (const sample of dry.body.samples) {
			assert.ok(['noise', 'expired', 'digest'].includes(sample.kind))
			assert.equal(typeof sample.text, 'string')
			assert.ok(sample.text.length > 0)
		}
		assert.deepEqual(rawState(), rawsBefore, 'dry-run leaves every raw row and deleted_at untouched')
		assert.deepEqual(digestState(), digestsBefore, 'dry-run leaves every digest row and deleted_at untouched')
		assert.equal(store.listRaw({ limit: 50 }).length, rawsBefore.filter((row) => row.deleted_at === null).length)

		const actual = await post({ op: 'cleanup-raws' })
		assert.equal(actual.status, 200)
		assert.equal(actual.body.ok, true)
		assert.equal(actual.body.rawsCleaned, dry.body.rawsCleaned)
		assert.equal(actual.body.digestsCleaned, dry.body.digestsCleaned)
		assert.equal(actual.body.expiredRemoved, dry.body.expiredRemoved)
		assert.equal(actual.body.cleaned, dry.body.total)
	} finally {
		store.close()
	}
})

test('isAssistantNoise handles Chinese error-investigation progress and English chatter without false positives', () => {
	const noiseCases = [
		'我先排查一下这个报错。',
		'我看看报错情况。',
		'好的，我这就去查。',
		'我先把测试跑一遍。',
		'正在编译中。',
		'Let me check the config file.',
		'Checking the logs now.',
		'Sure, let me know if you need anything else.',
		'Hope this helps!',
	]
	for (const text of noiseCases) {
		assert.equal(isAssistantNoise(text), true, text + ' should be assistant noise')
	}

	const keepCases = [
		'报错原因：端口 3000 被占用了。',
		'报错信息是 SQLITE_BUSY: database is locked。',
		'已将 src/db.js 中的超时改成了 5000ms。',
		'Let me check the config file; port 3000 is blocked.',
		'另外重启一下就生效了。',
	]
	for (const text of keepCases) {
		assert.equal(isAssistantNoise(text), false, text + ' should be kept')
	}
	assert.equal(hasAssistantSubstance('报错原因：端口 3000 被占用了。'), true)
	assert.equal(hasAssistantSubstance('另外重启一下就生效了。'), false)
})

test('rawSlim preserves an earlier substantive assistant reply when followed by a short non-substantive follow-up', () => {
	const home = makeHome()
	const host = makeFakeHost()
	try {
		apply(host.ctx)
		const session = { id: 's-keep-substantive', header: {} }
		const mainAnswer = '原因是 src/panel.js 的游标参数在翻页时没有清空，修复方式是在切换筛选条件时重置 cursor 为 null。'
		const followUp = '另外重启一下就生效了。'
		host.emit(session, [
			{ type: 'user/message', seq: 1, time: 2000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '翻页串数据怎么修' }] } },
			{ type: 'assistant/message', seq: 2, time: 2001, data: { message: { content: [{ type: 'text', text: '我先排查一下这个报错。' }] } } },
			{ type: 'assistant/message', seq: 3, time: 2002, data: { message: { content: [{ type: 'text', text: mainAnswer }] } } },
			{ type: 'assistant/message', seq: 4, time: 2003, data: { message: { content: [{ type: 'text', text: followUp }] } } },
			{ type: 'turn/end', seq: 5, time: 2004 },
		])
		const store = openStore(join(home, 'mind', 'mind.db'))
		const rows = store.listRaw({ limit: 20 }).map((r) => ({ role: r.role, text: r.text }))
		store.close()
		assert.deepEqual(
			rows.sort((a, b) => a.text.localeCompare(b.text)),
			[
				{ role: 'assistant', text: mainAnswer },
				{ role: 'assistant', text: followUp },
				{ role: 'user', text: '翻页串数据怎么修' },
			].sort((a, b) => a.text.localeCompare(b.text)),
		)
	} finally {
		host.dispose()
	}
})
