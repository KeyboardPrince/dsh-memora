import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { apply } from '../index.js'
import { callDreamModel, pickDreamEffort } from '../src/dream-models.js'
import { resetIdentityCache } from '../src/identity.js'
import { ensureMuseFiles, resolveMusePaths, writeMuseFile } from '../src/muse-files.js'

function withTempHome(fn) {
	const dir = mkdtempSync(join(tmpdir(), 'dsh-memora-040-'))
	const prev = process.env.DSH_HOME
	process.env.DSH_HOME = dir
	resetIdentityCache()
	return Promise.resolve()
		.then(() => fn(dir))
		.finally(() => {
			if (prev === undefined) delete process.env.DSH_HOME
			else process.env.DSH_HOME = prev
			resetIdentityCache()
			rmSync(dir, { recursive: true, force: true })
		})
}

function createHostMock({ workspaceRegistry = null } = {}) {
	const listeners = new Map()
	const sections = []
	const disposers = []
	const ctx = {
		logger: { info() {}, warn() {}, error() {}, debug() {} },
		effect(fn) {
			const dispose = fn()
			if (typeof dispose === 'function') disposers.push(dispose)
			return dispose
		},
		on(name, fn) {
			if (!listeners.has(name)) listeners.set(name, [])
			listeners.get(name).push(fn)
			return () => {}
		},
		get(key) {
			if (key === 'workspaceRegistry') return workspaceRegistry
			return null
		},
		systemPrompt: {
			section(def) {
				sections.push(def)
				return () => {}
			},
		},
		tools: {
			register() {
				return () => {}
			},
		},
	}
	return {
		ctx,
		listeners,
		sections,
		dispose() {
			for (const d of disposers) {
				try { d() } catch {}
			}
		},
	}
}

test('package.json engines.dsh admits 0.4.0-rc.1 and 0.4.x while excluding 0.5.0', () => {
	const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
	const range = String(pkg?.engines?.dsh || '')
	assert.ok(range.includes('>=0.4.0-rc.1'), 'engines.dsh must include >=0.4.0-rc.1 prerelease comparator')
	assert.ok(range.includes('<0.5.0-0'), 'engines.dsh upper bound must exclude 0.5.0 prereleases')
	assert.equal(pkg?.dsh?.compatibility?.dshReleases?.['0.4.0-rc.1'], 'compatible')
})

test('agent/pre-step assigns unique id to injected user messages and preserves waterfall enter decision', async () => {
	await withTempHome(async (home) => {
		ensureMuseFiles(home)
		const paths = resolveMusePaths(home)
		writeMuseFile(paths.globalMemory, '# 全体记忆\n\n## 关于你\n- 偏好简洁回复\n')

		const host = createHostMock()
		try {
			apply(host.ctx, { enabled: true })
			const assembleFn = host.listeners.get('system-prompt/assemble')?.[0]
			const preStepFn = host.listeners.get('agent/pre-step')?.[0]
			assert.equal(typeof assembleFn, 'function')
			assert.equal(typeof preStepFn, 'function')

			const session = { id: 'sess-040-id', header: {} }
			const agent = { session }
			// Turn 1: freeze standing snapshot
			await assembleFn({}, { agent }, () => 'ok')

			// Mutate global MEMORY.md to create a pending <memory-delta>
			writeMuseFile(paths.globalMemory, '# 全体记忆\n\n## 关于你\n- 偏好简洁回复\n- 新增一条跨会话规则\n')
			await assembleFn({}, { agent }, () => 'ok')

			const baseUserMsg = {
				id: 'u-1',
				role: 'user',
				source: { kind: 'user' },
				content: [{ type: 'text', text: '继续吧' }],
			}
			const payload = {
				agent,
				turn: 2,
				messages: [baseUserMsg],
			}
			const downstreamDecision = {
				kind: 'enter',
				startsRequestSeries: true,
				messages: [baseUserMsg],
			}
			const decision = await preStepFn(payload, async () => downstreamDecision)
			assert.equal(decision.kind, 'enter')
			assert.equal(decision.startsRequestSeries, true)
			assert.equal(decision.messages.length, 2, 'should append delta message via waterfall decision')
			const injected = decision.messages[1]
			assert.equal(typeof injected.id, 'string')
			assert.ok(injected.id.startsWith('memora-') && injected.id.length > 10)
			assert.equal(injected.role, 'user')
			assert.equal(injected.source?.kind, 'plugin:dsh-memora')
			assert.equal(injected.source?.form, 'memory-delta')
			assert.ok(Array.isArray(injected.content) && injected.content[0].text.includes('新增一条跨会话规则'))
			// Downstream original array was not mutated in place
			assert.equal(downstreamDecision.messages.length, 1)
		} finally {
			host.dispose()
		}
	})
})

test('sessionDirectory falls back to 0.4 workspaceRegistry mainDirectory when session cwd is absent', async () => {
	await withTempHome(async (home) => {
		const repoDir = join(home, 'demo-multi-repo')
		mkdirSync(join(repoDir, '.git'), { recursive: true })
		writeFileSync(join(repoDir, 'README.md'), '# demo\n', 'utf8')

		const workspaceRegistry = {
			resolveBySession(sid) {
				return sid === 'sess-multi' ? { id: 'ws-1', defaultEnvironmentId: 'env-1' } : null
			},
			environments: {
				mainDirectory(envId) {
					return envId === 'env-1' ? repoDir : undefined
				},
			},
		}

		const host = createHostMock({ workspaceRegistry })
		try {
			ensureMuseFiles(home)
			apply(host.ctx, { enabled: true })
			const assembleFn = host.listeners.get('system-prompt/assemble')?.[0]
			const session = { id: 'sess-multi', header: {} }
			const agent = { session }
			// Should resolve project root from workspaceRegistry without throwing
			const res = await assembleFn({}, { agent }, () => 'assembled')
			assert.equal(res, 'assembled')
		} finally {
			host.dispose()
		}
	})
})

test('pickDreamEffort maps none to off when provider exposes off instead of none', () => {
	assert.equal(pickDreamEffort('none', { efforts: ['off', 'low', 'medium', 'high'] }), 'off')
	assert.equal(pickDreamEffort('off', { efforts: ['none', 'low', 'high'] }), 'none')
	assert.equal(pickDreamEffort('off', { efforts: ['off', 'low', 'high'] }), 'off')
})

test('callDreamModel throws real provider error on finish error chunk without burning a retry', async () => {
	let calls = 0
	const llm = {
		stream() {
			calls += 1
			return {
				async *[Symbol.asyncIterator]() {
					yield {
						type: 'finish',
						reason: {
							kind: 'error',
							failure: { code: 'AUTH_INVALID', message: 'Invalid API key (401)' },
						},
					}
				},
			}
		},
	}
	await assert.rejects(
		() =>
			callDreamModel({
				llm,
				modelValue: 'deepseek-official/deepseek-chat',
				effort: 'low',
				system: 'sys',
				userText: 'hi',
			}),
		(err) => err?.code === 'AUTH_INVALID' && /Invalid API key/.test(err?.message || ''),
	)
	assert.equal(calls, 1, 'must not retry when provider explicitly reports finish error')
})
