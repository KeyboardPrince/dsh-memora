import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { apply } from '../index.js'
import { createModelToolRegistrations } from '../src/host-tools.js'
import { createPanelHandler } from '../src/panel.js'
import { writePanelSettings } from '../src/panel-settings.js'
import { RECALL_SECTION } from '../src/proactive.js'
import {
	hashObservabilityId,
	recordMemorySearchEvent,
	recordProactiveDelivery,
	resolveObservabilityPath,
} from '../src/recall-observability.js'
import { openStore, ROLE_USER } from '../src/store.js'

function withTempHome(run) {
	const home = mkdtempSync(join(tmpdir(), 'dsh-memora-obs-'))
	return Promise.resolve()
		.then(() => run({ home, mindDir: join(home, 'mind') }))
		.finally(() => {
			rmSync(home, { recursive: true, force: true })
		})
}

function readEvents(home) {
	const path = resolveObservabilityPath(home)
	const raw = readFileSync(path, 'utf8').trim()
	if (!raw) return []
	return raw.split('\n').map((line) => JSON.parse(line))
}

test('recordProactiveDelivery logs non-content metadata with hashed sessionId and ref, skips empty items', async () => {
	await withTempHome(({ home }) => {
		const skipped = recordProactiveDelivery({ channel: 'pre_step', sessionId: 'sess_secret_123', items: [] }, { home })
		assert.equal(skipped, false)

		const ok = recordProactiveDelivery(
			{
				channel: 'pre_step',
				sessionId: 'sess_secret_123',
				preset: 'active',
				items: [
					{
						ref: 'topic:workspace:private-architecture-plan',
						kind: 'topic',
						finalScore: 0.78,
						text: 'SENSITIVE_CONVERSATION_BODY',
					},
				],
			},
			{ home },
		)
		assert.equal(ok, true)

		const rawText = readFileSync(resolveObservabilityPath(home), 'utf8')
		assert.ok(!rawText.includes('sess_secret_123'))
		assert.ok(!rawText.includes('private-architecture-plan'))
		assert.ok(!rawText.includes('SENSITIVE_CONVERSATION_BODY'))

		const events = readEvents(home)
		assert.equal(events.length, 1)
		const ev = events[0]
		assert.equal(ev.v, 1)
		assert.equal(ev.type, 'proactive_delivered')
		assert.equal(typeof ev.ts, 'number')
		assert.equal(ev.channel, 'pre_step')
		assert.equal(ev.preset, 'active')
		assert.equal(ev.count, 1)
		assert.equal(ev.sessionHash, hashObservabilityId('sess_secret_123'))
		assert.equal(ev.items[0].rank, 1)
		assert.equal(ev.items[0].kind, 'topic')
		assert.equal(ev.items[0].refHash, hashObservabilityId('topic:workspace:private-architecture-plan'))
		assert.equal(ev.items[0].scoreBucket, 'high')
	})
})

test('mind_memory_search records ok results (zero hits and anchor) without query text and skips invalid args', async () => {
	await withTempHome(async ({ home, mindDir }) => {
		const store = openStore(join(mindDir, 'mind.db'))
		try {
			const r1 = store.insertRaw({ text: '数据库备份密钥策略讨论内容', role: ROLE_USER, sessionId: 's_raw_1', seq: 1 })
			let searchDef = null
			const regs = createModelToolRegistrations({
				defineTool: (def) => def,
				memoryEnabled: () => true,
				projectRootForSession: () => undefined,
				getStore: () => store,
				observabilityHome: home,
			})
			const searchReg = regs.find(([name]) => name === 'mind_memory_search')
			assert.ok(searchReg)
			searchReg[1]({ register: (def) => { searchDef = def } })

			// Invalid args -> ok:false -> must NOT log
			const bad = await searchDef.execute({}, { agent: { session: { id: 'sess_search_99' } } })
			assert.equal(bad.ok, false)

			// Zero-hit search -> ok:true -> must log without query text
			const zero = await searchDef.execute(
				{ query: 'SUPER_UNIQUE_SECRET_QUERY_TOKEN' },
				{ agent: { session: { id: 'sess_search_99' } } },
			)
			assert.equal(zero.ok, true)
			assert.equal(zero.hits, 0)

			// Anchor mode -> ok:true -> must log with isAnchor:true
			const anchor = await searchDef.execute(
				{ anchor_raw_id: r1, context_depth: 1 },
				{ agent: { session: { id: 'sess_search_99' } } },
			)
			assert.equal(anchor.ok, true)

			const rawText = readFileSync(resolveObservabilityPath(home), 'utf8')
			assert.ok(!rawText.includes('SUPER_UNIQUE_SECRET_QUERY_TOKEN'))
			assert.ok(!rawText.includes('sess_search_99'))
			assert.ok(!rawText.includes(r1))

			const events = readEvents(home)
			assert.equal(events.length, 2)
			assert.equal(events[0].type, 'memory_search')
			assert.equal(events[0].hits, 0)
			assert.equal(events[0].isAnchor, false)
			assert.equal(typeof events[0].durationMs, 'number')
			assert.equal(events[0].sessionHash, hashObservabilityId('sess_search_99'))

			assert.equal(events[1].type, 'memory_search')
			assert.equal(events[1].isAnchor, true)
			assert.ok(events[1].hits >= 1)
		} finally {
			store.close()
		}
	})
})

test('panel mute, unmute, and clear emit hashed recall_mute events', async () => {
	await withTempHome(async ({ home, mindDir }) => {
		const store = openStore(join(mindDir, 'mind.db'))
		try {
			const handler = createPanelHandler({ getStore: () => store, home })
			const post = (body) =>
				handler(
					new Request('http://local/api/dsh-mind/memory', {
						method: 'POST',
						headers: { 'content-type': 'application/json' },
						body: JSON.stringify(body),
					}),
				)

			const secretRef = 'topic:workspace:secret-topic-name'
			assert.equal((await post({ op: 'mute-recall-ref', ref: secretRef })).status, 200)
			assert.equal((await post({ op: 'unmute-recall-ref', ref: secretRef })).status, 200)
			assert.equal((await post({ op: 'clear-recall-mutes' })).status, 200)

			const rawText = readFileSync(resolveObservabilityPath(home), 'utf8')
			assert.ok(!rawText.includes('secret-topic-name'))

			const events = readEvents(home)
			assert.equal(events.length, 3)
			assert.deepEqual(
				events.map((e) => e.action),
				['mute', 'unmute', 'clear'],
			)
			assert.equal(events[0].refHash, hashObservabilityId(secretRef))
			assert.equal(events[0].count, 1)
			assert.equal(events[1].refHash, hashObservabilityId(secretRef))
			assert.equal(events[1].count, 0)
			assert.equal(events[2].count, 0)
		} finally {
			store.close()
		}
	})
})

test('observability silently swallows IO errors when target directory cannot be created', async () => {
	await withTempHome(({ home }) => {
		// Create a file where `mind` directory should be so mkdirSync fails.
		writeFileSync(home + '-blocker', 'not-a-dir', 'utf8')
		const ok = recordMemorySearchEvent(
			{ sessionId: 's1', mode: 'hybrid', isAnchor: false, hits: 1, durationMs: 5 },
			{ mindDir: home + '-blocker' },
		)
		assert.equal(ok, false)
		rmSync(home + '-blocker', { force: true })
	})
})

test('mind_memory_search skips :memory:, writes next to temp disk db, and swallows post-search getStore errors', async () => {
	await withTempHome(async ({ home, mindDir }) => {
		// 1) :memory: DB without observabilityHome -> does not write anywhere in home
		const memStore = openStore(':memory:')
		try {
			memStore.insertRaw({ text: '内存测试记录 alpha', role: ROLE_USER, sessionId: 'mem-1', seq: 1 })
			let memDef = null
			const regs = createModelToolRegistrations({
				defineTool: (def) => def,
				memoryEnabled: () => true,
				projectRootForSession: () => undefined,
				getStore: () => memStore,
			})
			regs.find(([name]) => name === 'mind_memory_search')[1]({ register: (def) => { memDef = def } })
			const res = await memDef.execute({ query: 'alpha' }, { agent: { session: { id: 'mem-s' } } })
			assert.equal(res.ok, true)
			assert.equal(existsSync(resolveObservabilityPath(home)), false)
		} finally {
			memStore.close()
		}

		// 2) Temp disk DB without observabilityHome -> auto-derives <mindDir>/observability/recall-events.jsonl
		const diskStore = openStore(join(mindDir, 'mind.db'))
		try {
			diskStore.insertRaw({ text: '磁盘测试记录 beta', role: ROLE_USER, sessionId: 'disk-1', seq: 1 })
			let diskDef = null
			const regs = createModelToolRegistrations({
				defineTool: (def) => def,
				memoryEnabled: () => true,
				projectRootForSession: () => undefined,
				getStore: () => diskStore,
			})
			regs.find(([name]) => name === 'mind_memory_search')[1]({ register: (def) => { diskDef = def } })
			const res = await diskDef.execute({ query: 'beta' }, { agent: { session: { id: 'disk-s' } } })
			assert.equal(res.ok, true)
			const events = readEvents(home)
			assert.equal(events.length, 1)
			assert.equal(events[0].type, 'memory_search')
		} finally {
			diskStore.close()
		}

		// 3) getStore throwing on the second (observability) call must NOT break the search result
		const throwStore = openStore(join(mindDir, 'throw.db'))
		try {
			throwStore.insertRaw({ text: '异常容错记录 gamma', role: ROLE_USER, sessionId: 'th-1', seq: 1 })
			let calls = 0
			let throwDef = null
			const regs = createModelToolRegistrations({
				defineTool: (def) => def,
				memoryEnabled: () => true,
				projectRootForSession: () => undefined,
				getStore: () => {
					calls += 1
					if (calls > 1) throw new Error('post-search store unavailable')
					return throwStore
				},
			})
			regs.find(([name]) => name === 'mind_memory_search')[1]({ register: (def) => { throwDef = def } })
			const res = await throwDef.execute({ query: 'gamma' }, { agent: { session: { id: 'th-s' } } })
			assert.equal(res.ok, true)
			assert.ok(res.hits >= 1)
		} finally {
			throwStore.close()
		}
	})
})

test('index.js pre-step skips logging when alreadyInMessages and keeps pre_step/system_prompt delivery mutually exclusive', async () => {
	const home = mkdtempSync(join(tmpdir(), 'dsh-memora-obs-idx-'))
	const prevHome = process.env.DSH_HOME
	process.env.DSH_HOME = home
	const disposers = []
	const listeners = new Map()
	const sections = []
	const ctx = {
		effect(fn) {
			const dispose = fn()
			if (typeof dispose === 'function') disposers.push(dispose)
			return dispose
		},
		on(event, handler) {
			if (!listeners.has(event)) listeners.set(event, [])
			listeners.get(event).push(handler)
			return () => {}
		},
		systemPrompt: {
			section(spec) {
				sections.push(spec)
				return () => {}
			},
		},
		tools: { register() { return () => {} } },
		logger: { warn() {}, info() {}, error() {} },
	}
	try {
		writePanelSettings({ rawKeepDays: 0 }, home)
		const seed = openStore(join(home, 'mind', 'mind.db'))
		seed.upsertFact({ scopeKind: 'person', subject: '生产数据库', predicate: '冷备路径', object: 'D 盘冷备目录', eventTs: Date.now() })
		seed.insertRaw({ text: '生产数据库冷备路径统一放到 D 盘冷备目录', role: ROLE_USER, ts: Date.now() })
		seed.close()

		apply(ctx)
		const preSteps = listeners.get('agent/pre-step') ?? []
		const recallSec = sections.find((s) => s.name === RECALL_SECTION)
		const play = (session, text, id) => {
			for (const fn of listeners.get('session/event') ?? []) {
				fn({
					session,
					event: {
						type: 'user/message',
						seq: 1,
						time: Date.now(),
						data: { id, source: { kind: 'user' }, content: [{ type: 'text', text }] },
					},
				})
			}
		}

		// 1) alreadyInMessages = true -> must NOT record proactive_delivered
		const sDup = { id: 's-dup', header: { cwd: home } }
		play(sDup, '帮我确认一下生产数据库冷备路径放哪了', 'u-dup')
		const dupPayload = {
			agent: { session: sDup },
			messages: [{ role: 'user', source: { kind: 'plugin:dsh-memora', form: 'recall' }, content: [{ type: 'text', text: 'existing' }] }],
		}
		for (const fn of preSteps) await fn(dupPayload, async () => {})
		assert.equal(existsSync(resolveObservabilityPath(home)), false, 'alreadyInMessages must not log delivery')

		// 2) normal pre-step delivery -> logs exactly 1 pre_step event, RECALL_SECTION returns empty
		const sPre = { id: 's-pre', header: { cwd: home } }
		play(sPre, '帮我确认一下生产数据库冷备路径放哪了', 'u-pre')
		const prePayload = { agent: { session: sPre }, messages: [] }
		for (const fn of preSteps) await fn(prePayload, async () => {})
		for (const fn of listeners.get('system-prompt/assemble') ?? []) await fn({}, { agent: { session: sPre } }, async () => {})
		assert.equal(recallSec.text({ agent: { session: sPre } }), '')
		let events = readEvents(home)
		assert.equal(events.length, 1)
		assert.equal(events[0].channel, 'pre_step')

		// 3) system_prompt fallback delivery (no pre-step) -> logs exactly 1 system_prompt event
		const sSys = { id: 's-sys', header: { cwd: home } }
		const sysAgent = { session: sSys }
		play(sSys, '帮我确认一下生产数据库冷备路径放哪了', 'u-sys')
		for (const fn of listeners.get('system-prompt/assemble') ?? []) await fn({}, { agent: sysAgent }, async () => {})
		const sysText = recallSec.text({ agent: sysAgent })
		assert.ok(sysText.includes('D 盘冷备目录'))
		assert.equal(recallSec.text({ agent: sysAgent }), '', 'system_prompt consumed once')
		events = readEvents(home)
		assert.equal(events.length, 2)
		assert.equal(events[1].channel, 'system_prompt')
	} finally {
		for (const dispose of disposers.reverse()) {
			try { dispose() } catch {}
		}
		if (prevHome === undefined) delete process.env.DSH_HOME
		else process.env.DSH_HOME = prevHome
		rmSync(home, { recursive: true, force: true })
	}
})
