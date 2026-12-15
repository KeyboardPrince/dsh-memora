import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply } from '../index.js'
import { resetIdentityCache } from '../src/identity.js'
import { isJunkRaw } from '../src/noise.js'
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
