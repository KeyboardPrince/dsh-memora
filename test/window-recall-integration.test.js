/**
 * R4 — end-to-end coverage for the windowed proactive-recall branch.
 *
 * Goes through the real plugin entry (`apply` → `agent/pre-step` →
 * `prepareRecallForTurn`), not just the `buildRecallQueryWindows` unit. A long
 * message whose actual ask is buried in the middle must still inject the
 * matching memory — exactly once — via the multi-window path.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply } from '../index.js'
import { resetIdentityCache } from '../src/identity.js'
import { PANEL_ROUTE, writePanelSettings } from '../src/panel.js'
import { buildRecallEmbeddingText, buildRecallQueryWindows, RECALL_SECTION } from '../src/proactive.js'
import { openStore } from '../src/store.js'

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

function fakeContext() {
	const sections = []
	const listeners = new Map()
	const injections = []
	const effects = []
	const ctx = {
		logger: { warn: () => {}, error: () => {} },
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
		effect(fn) {
			const dispose = fn()
			effects.push(typeof dispose === 'function' ? dispose : () => {})
			return dispose
		},
		inject(deps, callback) {
			injections.push({ deps, callback })
		},
		get() {
			return undefined
		},
		tools: {
			guard() {
				return () => {}
			},
			register() {
				return () => {}
			},
		},
	}
	return {
		ctx,
		sections,
		listeners,
		injections,
		disposeAll: () => {
			for (const dispose of effects) dispose()
		},
	}
}

async function assemble(listeners, context = {}) {
	for (const fn of listeners.get('system-prompt/assemble') ?? []) await fn({}, context, async () => {})
}

function playSession(listeners, session, events) {
	for (const event of events) {
		for (const fn of listeners.get('session/event') ?? []) fn({ session, event })
	}
}

function userMessage(seq, text) {
	return {
		type: 'user/message',
		seq,
		time: Date.now(),
		data: { id: 'r4-u-' + seq, source: { kind: 'user' }, content: [{ type: 'text', text }] },
	}
}

test('R4: windowed proactive recall injects a memory whose ask is buried mid-prompt (end-to-end)', async () => {
	const home = mkdtempSync(join(tmpdir(), 'dsh-memora-r4-'))
	process.env.DSH_HOME = home
	try {
		writePanelSettings({ rawKeepDays: 0 }, home)

		const rawText = '发版前的强制门禁是完整评测通过并打上标记，先放两成流量，出问题就切回旧镜像。'
		const ask = '另外确认一下，上线之前那道关卡到底要评审跑完吗？放多少比例？出岔子怎么退回？'
		const lead = '我把界面样式和列表滚动又检查了一遍，整体没什么大问题，顺手清了几处冗余的注释。'
		const trail = '另外还整理了几份记录，改了几个不太重要的小地方，其他一切照旧，没什么特别的。'
		const prompt = lead.repeat(5) + ask + trail.repeat(5)
		assert.ok(Array.from(prompt).length > 320, 'prompt is long enough to split into windows')

		// Stub vectors: the seeded memory and the window that carries the ask
		// share [0,1]; every other window is orthogonal [1,0].
		const windows = buildRecallQueryWindows(prompt)
		assert.ok(windows.length > 1, 'long prompt yields multiple windows')
		const askWindow = windows.findIndex((w) => w.includes('关卡'))
		assert.ok(askWindow >= 0, 'the ask is contained in one window')
		const stubMap = { 'dsh-memora': [1, 0], [rawText]: [0, 1] }
		windows.forEach((w, i) => {
			stubMap[buildRecallEmbeddingText(w)] = i === askWindow ? [0, 1] : [1, 0]
		})
		process.env.SOUL_EMBED_WORKER = join(process.cwd(), 'test', 'fixtures', 'embed-stub.js')
		process.env.SOUL_EMBED_STUB_MAP = JSON.stringify(stubMap)

		// Seed one memory before the plugin starts, so startup backfill embeds it.
		const seed = openStore(join(home, 'mind', 'mind.db'))
		seed.insertRaw({ text: rawText, role: 'user', ts: Date.now() })
		seed.close()

		resetIdentityCache()
		const { ctx, sections, listeners, injections, disposeAll } = fakeContext()
		try {
			apply(ctx)
			let panelFetch = null
			const connDep = injections.find((i) => i.deps.includes('connection'))
			assert.ok(connDep, 'connection injection registered')
			connDep.callback({
				connection: {
					fetch: {
						register(def) {
							panelFetch = def.fetch
							return () => {}
						},
					},
				},
				effect: (fn) => fn(),
			})
			assert.ok(panelFetch, 'panel route registered')
			await panelFetch(new Request('http://host' + PANEL_ROUTE))

			// Wait until the stub worker is ready and the seeded raw is embedded.
			const deadline = Date.now() + 10000
			let ready = false
			while (Date.now() < deadline) {
				const probe = openStore(join(home, 'mind', 'mind.db'))
				const fp = probe.getModelFingerprint()
				const unembedded = probe.listRawWithoutEmbedding({ limit: 10 }).length
				probe.close()
				if (fp && unembedded === 0) {
					ready = true
					break
				}
				await new Promise((resolve) => setTimeout(resolve, 40))
			}
			assert.equal(ready, true, 'stub worker ready and the seeded memory backfilled')

			// Drive the real pre-step + prompt-assembly path with the long prompt.
			const session = { id: 'r4-session', header: {} }
			playSession(listeners, session, [userMessage(1, prompt)])
			const preSteps = listeners.get('agent/pre-step') ?? []
			assert.ok(preSteps.length >= 1, 'agent/pre-step listener registered')
			const payload = { agent: { session }, messages: [] }
			for (const fn of preSteps) await fn(payload, async () => {})
			await assemble(listeners, { agent: { session } })

			const recallMessages = payload.messages.filter(
				(m) => m?.source?.kind === 'plugin:dsh-memora' && m?.source?.form === 'recall',
			)
			assert.equal(recallMessages.length, 1, 'exactly one recall message injected')
			const text = recallMessages[0].content[0].text
			assert.match(text, /强制门禁/, 'the memory buried behind a mid-prompt ask is injected')
			assert.equal((text.match(/强制门禁/g) ?? []).length, 1, 'the clue is not duplicated')
			const recallSection = sections.find((s) => s.name === RECALL_SECTION)
			assert.equal(
				recallSection.text({ agent: { session } }),
				'',
				'no duplicate system-prompt recall when pre-step already injected',
			)
		} finally {
			disposeAll()
		}
	} finally {
		rmSync(home, { recursive: true, force: true })
	}
})
