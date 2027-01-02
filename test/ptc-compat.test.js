import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { apply } from '../index.js'
import { localDefineTool } from '../src/define-tool.js'
import { createModelToolRegistrations, renderSearchMarkdown } from '../src/host-tools.js'
import { IDENTITY_SECTION, IDENTITY_TAIL_SECTION, resetIdentityCache } from '../src/identity.js'
import {
	buildTopicAuxChunks,
	parseTopicAuxRef,
	readMuseFile,
	resolveMusePaths,
	resolveTopicLocation,
	resolveTopicSectionContent,
	splitTopicBodyWindows,
	writeMuseFile,
} from '../src/muse-files.js'
import { syncMuseScopeFacts } from '../src/muse-tools.js'
import { resetPanelSettingsCache, writePanelSettings } from '../src/panel.js'
import { buildProactiveRecall, collectWideRerankCandidates } from '../src/proactive.js'
import { SCOPE_PERSON, SCOPE_PROJECT } from '../src/scope.js'
import { openStore } from '../src/store.js'
import { buildCompactionBridge } from '../src/tool-digest.js'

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
	const dir = mkdtempSync(join(tmpdir(), 'dsh-ptc-compat-'))
	tempDirs.push(dir)
	process.env.DSH_HOME = dir
	process.env.SOUL_EMBED_WORKER = join(process.cwd(), 'test', 'fixtures', 'embed-missing.js')
	resetIdentityCache()
	resetPanelSettingsCache()
	return dir
}

function fakeContext(options = {}) {
	const sections = []
	const listeners = new Map()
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
		inject() {},
		get(service) {
			if (service === 'sandboxPolicy' && options.sandboxPolicy) return options.sandboxPolicy
			if (service === 'planMode' && options.planMode) return options.planMode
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
		definitions,
		disposeAll: () => {
			for (const e of effects) e.dispose()
		},
	}
}

function emitSessionEvent(listeners, session, event) {
	for (const fn of listeners.get('session/event') ?? []) {
		fn(session, event)
	}
}

async function runPreStep(listeners, payload, nextResult = { kind: 'enter', messages: [] }) {
	const handlers = listeners.get('agent/pre-step') ?? []
	let out = nextResult
	for (const fn of handlers) {
		out = await fn(payload, async () => out)
	}
	return out
}

test('soul:identity (-900) and soul:identity-tail (10150) are populated immediately on apply() before any assemble waterfall', () => {
	const home = temporaryHome()
	const paths = resolveMusePaths(home)
	writeMuseFile(paths.identity, '# IDENTITY\n- **Name**: 首轮即就绪\n')
	writeMuseFile(paths.soul, '# 核心原则\n诚实第一。\n\n## 语言与表达\n- 简体中文直接回复。\n')

	const { ctx, sections, disposeAll } = fakeContext()
	try {
		apply(ctx)
		const headSec = sections.find((s) => s.name === IDENTITY_SECTION)
		const tailSec = sections.find((s) => s.name === IDENTITY_TAIL_SECTION)
		assert.ok(headSec && tailSec, 'both identity sections are registered')

		const firstHead = headSec.text()
		const firstTail = tailSec.text()
		assert.match(firstHead, /首轮即就绪/)
		assert.match(firstHead, /诚实第一/)
		assert.match(firstTail, /简体中文直接回复/)

		assert.equal(headSec.text(), firstHead)
		assert.equal(tailSec.text(), firstTail)
	} finally {
		disposeAll()
	}
})

test('P0-1/2/3: memory_off blocks dry_run, sandboxPolicy read-only does NOT block memory writes, planMode.get(agent) (active & pending) and legacy fallback + subagent gate writes', async () => {
	const home = temporaryHome()
	const paths = resolveMusePaths(home)
	writeMuseFile(paths.globalMemory, '# 全体记忆\n\n## 关于你\n- 初始基线\n')

	const planStates = new WeakMap()
	const { ctx, listeners, definitions, disposeAll } = fakeContext({
		// DSH default sandboxPolicy is read-only for workspace files; it MUST NOT block ~/.dsh/mind writes.
		sandboxPolicy: { resolve: () => ({ mode: 'read-only' }) },
		planMode: {
			get(agent) {
				return planStates.get(agent)
			},
		},
	})
	try {
		apply(ctx)
		const globalTool = definitions.find((d) => d.name === 'mind_global_note_write')
		const manageTool = definitions.find((d) => d.name === 'mind_memory_manage')
		const searchTool = definitions.find((d) => d.name === 'mind_memory_search')
		const baseline = readMuseFile(paths.globalMemory).content

		// 1. P0-2: Default DSH sandboxPolicy read-only does NOT block memory writes.
		const normalSession = { id: 's-sandbox-default', header: {} }
		const normalAgent = { session: normalSession }
		const wroteUnderSandboxRo = await globalTool.execute(
			{ append: '- 默认沙箱只读允许写记忆', section: '## 关于你' },
			{ agent: normalAgent },
		)
		assert.equal(wroteUnderSandboxRo.ok, true)
		assert.equal(wroteUnderSandboxRo.wrote, true)

		// 2. P0-3: planMode.get(agent) with { active: false, pending: true } blocks writes, allows reads & dry_run.
		const pendingSession = { id: 's-plan-pending', header: {} }
		const pendingAgent = { session: pendingSession }
		planStates.set(pendingAgent, { active: false, pending: true })

		const blockedPending = await globalTool.execute(
			{ append: '- pending 计划态不应写入', user_requested: true },
			{ agent: pendingAgent },
		)
		assert.equal(blockedPending.ok, false)
		assert.equal(blockedPending.code, 'session_read_only')

		const readPending = await globalTool.execute({}, { agent: pendingAgent })
		assert.equal(readPending.ok, true)
		assert.match(readPending.note.text, /初始基线/)

		const dryRunPending = await manageTool.execute(
			{ action: 'trash_raw', query: '基线', dry_run: true, user_requested: true },
			{ agent: pendingAgent },
		)
		assert.equal(dryRunPending.ok, true)
		assert.equal(dryRunPending.dry_run, true)

		// Exiting planMode unblocks writes.
		planStates.set(pendingAgent, { active: false, pending: false })
		const allowedAfterPending = await globalTool.execute(
			{ append: '- 退出 pending 计划后可写', section: '## 关于你' },
			{ agent: pendingAgent },
		)
		assert.equal(allowedAfterPending.ok, true)
		assert.equal(allowedAfterPending.wrote, true)

		// 3. P0-3 legacy fallback: when planMode.get(agent) returns undefined, fall back to live plan/mode event & snapshotEvents().
		const liveSession = { id: 's-plan-live', header: {} }
		emitSessionEvent(listeners, liveSession, { type: 'plan/mode', seq: 1, time: Date.now(), data: { active: true } })
		const blockedLive = await globalTool.execute(
			{ append: '- 计划中不应落盘', user_requested: true },
			{ agent: { session: liveSession } },
		)
		assert.equal(blockedLive.ok, false)
		assert.equal(blockedLive.code, 'session_read_only')

		emitSessionEvent(listeners, liveSession, { type: 'plan/mode', seq: 2, time: Date.now(), data: { active: false } })
		const unblockedLive = await globalTool.execute(
			{ append: '- 退出 live 计划后可写', section: '## 关于你' },
			{ agent: { session: liveSession } },
		)
		assert.equal(unblockedLive.ok, true)

		const restoredPlanSession = {
			id: 's-plan-snapshot',
			header: {},
			snapshotEvents: () => [{ type: 'plan/mode', data: { active: true } }],
		}
		const blockedSnapshot = await globalTool.execute(
			{ append: '- 恢复会话计划态不应写入' },
			{ agent: { session: restoredPlanSession } },
		)
		assert.equal(blockedSnapshot.ok, false)
		assert.equal(blockedSnapshot.code, 'session_read_only')

		// 4. Subagent session blocks default writes, allows explicit user_requested: true.
		const subSession = { id: 's-sub-1', header: { origin: 'subagent', delegationDepth: 1 } }
		const blockedSub = await globalTool.execute(
			{ append: '- 子代理默认不应写记忆' },
			{ agent: { session: subSession } },
		)
		assert.equal(blockedSub.ok, false)
		assert.equal(blockedSub.code, 'session_read_only')

		const explicitSub = await globalTool.execute(
			{ append: '- 子代理经用户明示可写', section: '## 关于你', user_requested: true },
			{ agent: { session: subSession } },
		)
		assert.equal(explicitSub.ok, true)
		assert.equal(explicitSub.wrote, true)

		// 5. P0-1: Global memoryEnabled() === false MUST block mind_memory_manage even when dry_run: true, and block search/writes.
		writePanelSettings({ enabled: false }, home)
		resetPanelSettingsCache()
		const manageDryOff = await manageTool.execute(
			{ action: 'trash_raw', query: '基线', dry_run: true, user_requested: true },
			{ agent: normalAgent },
		)
		assert.equal(manageDryOff.ok, false)
		assert.equal(manageDryOff.code, 'memory_off')

		const searchOff = await searchTool.execute({ query: '基线' }, { agent: normalAgent })
		assert.equal(searchOff.ok, false)
		assert.equal(searchOff.code, 'memory_off')

		const writeOff = await globalTool.execute(
			{ append: '- 总开关关闭不应写', user_requested: true },
			{ agent: normalAgent },
		)
		assert.equal(writeOff.ok, false)
		assert.equal(writeOff.code, 'memory_off')
		assert.notEqual(readMuseFile(paths.globalMemory).content, baseline)
	} finally {
		disposeAll()
	}
})

test('P0-4: PTC 30s repeat search returns full cached payload without re-embedding, supports parallel distinct queries, and invalidates on write', async () => {
	const home = temporaryHome()
	const paths = resolveMusePaths(home)
	writeMuseFile(paths.globalMemory, '# 全体记忆\n\n## 关于你\n- 喜欢极简输出\n')
	const store = openStore(join(home, 'mind', 'mind.db'))
	try {
		const rawA = store.insertRaw({ text: '数据库 PostgreSQL 连接池设为 20', role: 'user', sessionId: 'hist-1', seq: 1, ts: 1000 })
		store.insertRaw({ text: '缓存 Redis 使用 volatile-lru 策略', role: 'user', sessionId: 'hist-1', seq: 2, ts: 2000 })

		let embedCalls = 0
		const registered = new Map()
		const regs = createModelToolRegistrations({
			defineTool: localDefineTool,
			memoryEnabled: () => true,
			projectRootForSession: () => undefined,
			getStore: () => store,
			embedQuery: async () => {
				embedCalls += 1
				return null
			},
			observabilityHome: home,
		})
		for (const [, factory] of regs) factory({ register: (d) => { registered.set(d.name, d); return () => {} } })

		const searchTool = registered.get('mind_memory_search')
		const globalWriteTool = registered.get('mind_global_note_write')
		const exec = { agent: { session: { id: 's-ptc-cache' } } }

		// Parallel distinct queries A and B in the same session
		const [resA1, resB1] = await Promise.all([
			searchTool.execute({ query: 'PostgreSQL 连接池' }, exec),
			searchTool.execute({ query: 'Redis volatile-lru' }, exec),
		])
		assert.equal(resA1.ok, true)
		assert.equal(resB1.ok, true)
		assert.equal(resA1.rows.length, 1)
		assert.equal(resB1.rows.length, 1)
		assert.equal(embedCalls, 2)

		// Re-querying A within 30s returns FULL payload (not empty duplicate shell) with 0 extra embed call
		const resA2 = await searchTool.execute({ query: 'PostgreSQL 连接池' }, exec)
		assert.equal(resA2.ok, true)
		assert.equal(resA2.cached, true)
		assert.equal(resA2.duplicate, undefined)
		assert.equal(resA2.rows.length, 1)
		assert.equal(resA2.rows[0].id, rawA)
		assert.equal(embedCalls, 2, 'cached hit must skip embedQuery')
		const rendered = renderSearchMarkdown({}, resA2)[0].text
		assert.match(rendered, /PostgreSQL 连接池设为 20/)

		// Anchor mode also caches cleanly under 30s
		const anc1 = await searchTool.execute({ anchor_raw_id: rawA, context_depth: 2 }, exec)
		const anc2 = await searchTool.execute({ anchor_raw_id: rawA, context_depth: 2 }, exec)
		assert.equal(anc1.ok, true)
		assert.equal(anc2.ok, true)
		assert.equal(anc2.cached, true)
		assert.equal(anc2.anchor.id, rawA)

		// Writing a note invalidates cached search results in the same session
		const wrote = await globalWriteTool.execute({ append: '- 新增测试记录', section: '## 关于你' }, exec)
		assert.equal(wrote.ok, true)
		const resA3 = await searchTool.execute({ query: 'PostgreSQL 连接池' }, exec)
		assert.equal(resA3.ok, true)
		assert.equal(resA3.cached, undefined)
		assert.equal(embedCalls, 3)
	} finally {
		store.close()
	}
})

test('P0-5: retract_fact removes fact from both SQLite and Markdown and does not resurrect on syncMuseScopeFacts', async () => {
	const home = temporaryHome()
	const paths = resolveMusePaths(home)
	writeMuseFile(paths.globalMemory, '# 全体记忆\n\n## 跨项目规则\n- **部署端口**: 8080\n- **日志级别**: info\n')
	const store = openStore(join(home, 'mind', 'mind.db'))
	try {
		syncMuseScopeFacts({
			store,
			scopeKind: SCOPE_PERSON,
			scopeKey: 'person',
			defaultSubject: '全局偏好',
			markdown: readMuseFile(paths.globalMemory).content,
		})
		const before = store.listFacts({ status: 'active' }).rows
		const portFact = before.find((f) => f.predicate === '部署端口')
		assert.ok(portFact, 'synced fact exists before retract')

		const registered = new Map()
		const regs = createModelToolRegistrations({
			defineTool: localDefineTool,
			memoryEnabled: () => true,
			projectRootForSession: () => undefined,
			getStore: () => store,
			observabilityHome: home,
		})
		for (const [, factory] of regs) factory({ register: (d) => { registered.set(d.name, d); return () => {} } })

		const manageTool = registered.get('mind_memory_manage')
		const res = await manageTool.execute(
			{ action: 'retract_fact', ids: [portFact.id], conflict_verified: true, reason: '端口已改为 9090' },
			{},
		)
		assert.equal(res.ok, true)
		assert.equal(res.affected, 1)
		assert.equal(readMuseFile(paths.globalMemory).content.includes('部署端口'), false)

		// Re-syncing from Markdown must NOT resurrect the retracted fact
		syncMuseScopeFacts({
			store,
			scopeKind: SCOPE_PERSON,
			scopeKey: 'person',
			defaultSubject: '全局偏好',
			markdown: readMuseFile(paths.globalMemory).content,
		})
		const after = store.listFacts({ status: 'active' }).rows
		assert.equal(after.some((f) => f.predicate === '部署端口'), false)
		assert.equal(after.some((f) => f.predicate === '日志级别'), true)
	} finally {
		store.close()
	}
})

test('P1-1: read-only concurrency on 4 doc tools, search timeoutMs & signal abort, dual defineTool parity, and no host:independent', async () => {
	const home = temporaryHome()
	const store = openStore(join(home, 'mind', 'mind.db'))
	try {
		// Host-style defineTool matching @deepseek-ai/dsh-tools schema projection
		const hostLikeDefineTool = (opts) => {
			const built = localDefineTool(opts)
			assert.equal(built.output?.schema && 'type' in built.output.schema, false, 'type:json projected away')
			return built
		}

		for (const converter of [localDefineTool, hostLikeDefineTool]) {
			const registered = new Map()
			let receivedSignal = null
			const regs = createModelToolRegistrations({
				defineTool: converter,
				memoryEnabled: () => true,
				projectRootForSession: () => undefined,
				getStore: () => store,
				embedQuery: async (_q, opts) => {
					receivedSignal = opts?.signal ?? null
					return new Promise((resolve) => {
						const t = setTimeout(() => resolve(null), 50)
						opts?.signal?.addEventListener('abort', () => {
							clearTimeout(t)
							resolve(null)
						}, { once: true })
					})
				},
				observabilityHome: home,
			})
			for (const [, factory] of regs) factory({ register: (d) => { registered.set(d.name, d); return () => {} } })

			// None of the 6 tools declare host: 'independent' (explicitly skipped per owner instruction)
			for (const def of registered.values()) {
				assert.equal(def.host, undefined, def.name + ' must not set host')
			}

			// 4 doc tools allow read-only concurrency and block write concurrency
			for (const name of ['mind_project_note_write', 'mind_global_note_write', 'mind_identity_write', 'mind_soul_write']) {
				const def = registered.get(name)
				assert.equal(typeof def.isConcurrencySafe, 'function', name + ' declares isConcurrencySafe')
				assert.equal(def.isConcurrencySafe({}), true, name + ' read-only is concurrency safe')
				assert.equal(def.isConcurrencySafe({ topic: 'deploy' }), true, name + ' topic read is concurrency safe')
				assert.equal(def.isConcurrencySafe({ append: 'x' }), false, name + ' append is not concurrency safe')
				assert.equal(def.isConcurrencySafe({ old_text: 'a', new_text: 'b' }), false, name + ' replace is not concurrency safe')
				assert.equal(def.isConcurrencySafe({ upsert_key: 'k', value: 'v' }), false, name + ' upsert is not concurrency safe')
				assert.equal(def.isConcurrencySafe({ text: 'full' }), false, name + ' full rewrite is not concurrency safe')
			}

			// mind_memory_manage stays serialized
			const manageDef = registered.get('mind_memory_manage')
			assert.equal(manageDef.isConcurrencySafe, undefined)

			// mind_memory_search declares isConcurrencySafe + timeoutMs + respects exec.signal
			const searchDef = registered.get('mind_memory_search')
			assert.equal(searchDef.isConcurrencySafe(), true)
			assert.equal(searchDef.timeoutMs, 15_000)

			// Pre-aborted signal returns aborted immediately
			const preAc = new AbortController()
			preAc.abort()
			const preAborted = await searchDef.execute({ query: '测试取消' }, { signal: preAc.signal })
			assert.equal(preAborted.ok, false)
			assert.equal(preAborted.code, 'aborted')

			// Mid-embed abort propagates signal and returns aborted
			const midAc = new AbortController()
			const pending = searchDef.execute({ query: '中途取消' }, { signal: midAc.signal })
			setTimeout(() => midAc.abort(), 5)
			const midAborted = await pending
			assert.equal(receivedSignal, midAc.signal)
			assert.equal(midAborted.ok, false)
			assert.equal(midAborted.code, 'aborted')
		}
	} finally {
		store.close()
	}
})

test('P1-2: Post-Compaction Working Memory Bridge extracts unclosed errors <=400 chars, dedupes by compactionId, and survives rejected pre-step', async () => {
	// Unit checks on buildCompactionBridge
	const hugeErr = 'SQLITE_BUSY: ' + 'x'.repeat(500)
	const unitBridge = buildCompactionBridge(
		[
			{
				id: 'd_open',
				status: 'error',
				summary: '执行 npm test 失败',
				meta: {
					errors: [hugeErr],
					commands: [{ cmd: 'npm test', displayCmd: 'npm test', ok: false }],
					files: ['src/store-raw.js', 'index.js'],
				},
			},
			{
				id: 'd_closed',
				status: 'fixed',
				summary: '已修复旧错',
				meta: {
					errors: ['SHOULD_NOT_APPEAR_FIXED'],
					fixed: ['SHOULD_NOT_APPEAR_FIXED'],
					resolution: { state: 'fixed' },
					commands: [{ cmd: 'npm run old-fail', ok: false }],
					files: ['src/old.js'],
				},
			},
		],
		{ maxChars: 400 },
	)
	assert.ok(unitBridge.includes('SQLITE_BUSY'))
	assert.ok(unitBridge.includes('npm test'))
	assert.ok(unitBridge.includes('src/store-raw.js'))
	assert.equal(unitBridge.includes('SHOULD_NOT_APPEAR_FIXED'), false)
	assert.ok(Array.from(unitBridge).length <= 400, 'bridge must stay <= 400 chars, got ' + Array.from(unitBridge).length)
	assert.equal(buildCompactionBridge([{ id: 'd_empty', status: 'ok', summary: '无文件改动', meta: {} }]), '')

	// End-to-end integration via index.js compaction/summary -> agent/pre-step
	const home = temporaryHome()
	const seedStore = openStore(join(home, 'mind', 'mind.db'))
	seedStore.insertToolDigest({
		id: 'd_err_open',
		sessionId: 's-comp-1',
		seq: 1,
		ts: 1000,
		scopeKind: SCOPE_PERSON,
		scopeKey: 'person',
		summary: '执行测试失败 ECONNRESET',
		status: 'error',
		meta: {
			errors: ['ECONNRESET_BRIDGE_MARKER'],
			commands: [{ cmd: 'node --test test/net.test.js', displayCmd: 'node --test test/net.test.js', ok: false }],
			files: ['src/net.js'],
		},
	})
	seedStore.insertToolDigest({
		id: 'd_err_fixed',
		sessionId: 's-comp-1',
		seq: 2,
		ts: 2000,
		scopeKind: SCOPE_PERSON,
		scopeKey: 'person',
		summary: '已修复报错',
		status: 'fixed',
		meta: {
			errors: ['ALREADY_RESOLVED_MARKER'],
			resolution: { state: 'fixed' },
			commands: [{ cmd: 'npm run lint', ok: true }],
			files: ['src/fixed.js'],
		},
	})
	seedStore.close()

	const { ctx, listeners, disposeAll } = fakeContext()
	try {
		apply(ctx)
		const session = { id: 's-comp-1', header: {} }
		emitSessionEvent(listeners, session, { type: 'compaction/start', seq: 10, data: { compactionId: 'cmp_1' } })
		emitSessionEvent(listeners, session, { type: 'compaction/summary', seq: 11, data: { compactionId: 'cmp_1' } })
		emitSessionEvent(listeners, session, { type: 'compaction/end', seq: 12, data: { compactionId: 'cmp_1' } })

		// Rejected step MUST NOT consume the bridge
		const rejected = await runPreStep(
			listeners,
			{ agent: { session }, turn: 1, messages: [{ role: 'user', content: '继续修测试' }] },
			{ kind: 'reject', reason: 'retry' },
		)
		assert.equal(rejected.kind, 'reject')

		// Accepted step receives the bridge once via append-only memory-delta
		const accepted = await runPreStep(
			listeners,
			{ agent: { session }, turn: 1, messages: [{ role: 'user', content: '继续修测试' }] },
			{ kind: 'enter', messages: [{ role: 'user', content: '继续修测试' }] },
		)
		const deltaMsgs = accepted.messages.filter((m) => m?.source?.kind === 'plugin:dsh-memora' && m?.source?.form === 'memory-delta')
		assert.equal(deltaMsgs.length, 1)
		const bridgeText = deltaMsgs[0].content[0].text
		assert.match(bridgeText, /ECONNRESET_BRIDGE_MARKER/)
		assert.match(bridgeText, /node --test test\/net\.test\.js/)
		assert.match(bridgeText, /src\/net\.js/)
		assert.equal(bridgeText.includes('ALREADY_RESOLVED_MARKER'), false)
		assert.ok(Array.from(bridgeText).length <= 400)

		// Next turn does NOT re-inject the consumed bridge
		const nextTurn = await runPreStep(
			listeners,
			{ agent: { session }, turn: 2, messages: [{ role: 'user', content: '再看一眼' }] },
			{ kind: 'enter', messages: [{ role: 'user', content: '再看一眼' }] },
		)
		const nextDelta = nextTurn.messages.filter((m) => m?.source?.kind === 'plugin:dsh-memora' && m?.source?.form === 'memory-delta')
		assert.equal(nextDelta.length, 0)

		// Duplicate compaction/summary with same compactionId is deduped
		emitSessionEvent(listeners, session, { type: 'compaction/summary', seq: 13, data: { compactionId: 'cmp_1' } })
		const dupTurn = await runPreStep(
			listeners,
			{ agent: { session }, turn: 3, messages: [{ role: 'user', content: '第三轮' }] },
			{ kind: 'enter', messages: [{ role: 'user', content: '第三轮' }] },
		)
		const dupDelta = dupTurn.messages.filter((m) => m?.source?.kind === 'plugin:dsh-memora' && m?.source?.form === 'memory-delta')
		assert.equal(dupDelta.length, 0)
	} finally {
		disposeAll()
	}
})

test('P1-3: long topic ## section chunking, heading prefix, matched-section display, <=1 slot merge, and orphan vector cleanup', async () => {
	// 1. Short topic keeps whole-topic refId
	const shortChunks = buildTopicAuxChunks({
		topic: 'short-note',
		content: '# 短专题\n\n## 要点\n- 内容不多。\n',
		scopeKind: SCOPE_PERSON,
	})
	assert.equal(shortChunks.length, 1)
	assert.equal(shortChunks[0].refId, 'global:short-note')
	assert.match(shortChunks[0].embedText, /^\[专题:short-note \| 全局\]/)

	// 2. Long multi-## topic splits into section chunks with deterministic prefixes and ignores ## inside code fences
	const longTopicContent = [
		'# 运维手册',
		'> 适用范围：线上排障与发布流程',
		'',
		'## 常规发布',
		'- 发布步骤详述：' + '每次上线前先执行灰度校验并确认监控指标稳定。'.repeat(25),
		'```md',
		'## 代码块里的假标题不应切分',
		'```',
		'',
		'## 监控告警',
		'- 告警阈值说明：' + 'CPU 持续高于 85% 持续五分钟自动发送钉钉告警。'.repeat(25),
		'',
		'## 灾备切换',
		'- 异地多活主备切换必须先执行 `dr-failover --verify-quorum` 校验法定人数再切流量。',
		'- 切换完成后观察延迟 15 分钟并核对账单对账任务。',
	].join('\n')

	const longChunks = buildTopicAuxChunks({
		topic: 'ops-runbook',
		content: longTopicContent,
		scopeKind: SCOPE_PROJECT,
		scopeKey: 'proj12345678',
	})
	const bySection = (idx) => longChunks.filter((c) => c.sectionIndex === idx)
	const sec0Chunks = bySection(0)
	const sec1Chunks = bySection(1)
	const sec2Chunks = bySection(2)
	assert.ok(sec0Chunks.length > 1, 'oversized 常规发布 section splits into focused windows')
	assert.ok(sec1Chunks.length > 1, 'oversized 监控告警 section splits into focused windows')
	assert.equal(sec2Chunks.length, 1, 'short 灾备切换 section stays a single window')
	assert.ok(sec0Chunks.every((c) => /^ws:proj12345678:ops-runbook#s0w\d+$/.test(c.refId)))
	assert.equal(sec2Chunks[0].refId, 'ws:proj12345678:ops-runbook#s2')
	assert.equal(longChunks.filter((c) => c.heading === '代码块里的假标题不应切分').length, 0, 'fenced ## is not a section')
	assert.match(sec2Chunks[0].embedText, /^\[专题:ops-runbook > 灾备切换 \| 项目\]/)
	assert.match(sec2Chunks[0].embedText, /dr-failover --verify-quorum/)
	for (const c of sec0Chunks) {
		assert.ok(c.windowIndex >= 0 && c.windowCount === sec0Chunks.length)
		const windowBody = c.embedText.slice(c.embedText.indexOf('\n') + 1)
		assert.ok(Array.from(windowBody).length <= 100, 'window body stays within TOPIC_WINDOW_MAX_CHARS')
		assert.ok(windowBody.length > 0)
	}
	assert.ok(sec0Chunks.some((c) => c.embedText.includes('发布步骤详述')))
	assert.ok(sec0Chunks.some((c) => c.embedText.includes('代码块里的假标题不应切分')))
	const win0Parsed = parseTopicAuxRef(sec0Chunks[0].refId)
	assert.equal(win0Parsed.sectionIndex, 0)
	assert.equal(win0Parsed.windowIndex, 0)
	assert.match(resolveTopicSectionContent(longTopicContent, 0, 0).body, /发布步骤详述/)
	assert.equal(resolveTopicSectionContent(longTopicContent, 0, 0).body.includes('监控告警'), false)

	// parseTopicAuxRef & resolveTopicSectionContent backward compatibility
	assert.deepEqual(parseTopicAuxRef('global:deploy'), {
		scope: 'global',
		scopeKey: '',
		topic: 'deploy',
		baseRefId: 'global:deploy',
		sectionIndex: null,
	})
	assert.deepEqual(parseTopicAuxRef('ws:proj12345678:ops-runbook#s2'), {
		scope: 'workspace',
		scopeKey: 'proj12345678',
		topic: 'ops-runbook',
		baseRefId: 'ws:proj12345678:ops-runbook',
		sectionIndex: 2,
	})
	const resolvedSec = resolveTopicSectionContent(longTopicContent, 2)
	assert.equal(resolvedSec.heading, '灾备切换')
	assert.match(resolvedSec.fullText, /dr-failover --verify-quorum/)
	assert.equal(resolvedSec.fullText.includes('常规发布'), false)

	// 3. End-to-end store + proactive recall + mind_memory_search + orphan cleanup
	const home = temporaryHome()
	const topicLoc = resolveTopicLocation(home, { topic: 'ops-runbook' })
	writeMuseFile(topicLoc.path, longTopicContent)
	const store = openStore(join(home, 'mind', 'mind.db'))
	try {
		const globalChunks = buildTopicAuxChunks({
			topic: 'ops-runbook',
			content: longTopicContent,
			scopeKind: SCOPE_PERSON,
		})
		// The 灾备切换 section window matches query vector [0, 0, 1, 0]; sibling sections are orthogonal or partial.
		for (let i = 0; i < globalChunks.length; i += 1) {
			const chunk = globalChunks[i]
			const embedding = chunk.heading === '灾备切换' ? [0, 0, 1, 0] : [1, 0, 0, 0]
			store.upsertAuxEmbedding({
				refType: 'topic',
				refId: chunk.refId,
				scopeKind: SCOPE_PERSON,
				scopeKey: 'person',
				embedding,
				ts: Date.now(),
			})
		}

		// Proactive recall: returns <= 1 slot for ops-runbook AND shows Section 2 (灾备切换), NOT file head (常规发布)
		const proactive = buildProactiveRecall({
			store,
			home,
			prompt: 'How do we trigger multi-region disaster recovery failover safely?',
			queryVector: [0, 0, 1, 0],
			scope: { kind: SCOPE_PERSON, key: 'person' },
		})
		const topicItems = proactive.items.filter((it) => it.kind === 'topic')
		assert.equal(topicItems.length, 1, 'multiple section hits from same topic merge into <= 1 slot')
		assert.match(topicItems[0].line, /灾备切换/)
		assert.match(topicItems[0].line, /dr-failover/)
		assert.equal(topicItems[0].line.includes('常规发布'), false)

		// Wide rerank candidates also merge to <= 1 slot and feed matched section into rerankDoc
		const wide = collectWideRerankCandidates({
			store,
			home,
			prompt: 'How do we trigger multi-region disaster recovery failover safely?',
			queryVector: [0, 0, 1, 0],
			scope: { kind: SCOPE_PERSON, key: 'person' },
		})
		const wideTopics = wide.filter((c) => c.kind === 'topic')
		assert.equal(wideTopics.length, 1)
		assert.match(wideTopics[0].rerankDoc, /dr-failover/)
		assert.equal(wideTopics[0].rerankDoc.includes('常规发布'), false)

		// mind_memory_search aux vector hit returns matched section body + heading (NOT file head)
		const registered = new Map()
		const regs = createModelToolRegistrations({
			defineTool: localDefineTool,
			memoryEnabled: () => true,
			projectRootForSession: () => undefined,
			getStore: () => store,
			embedQuery: async () => [0, 0, 1, 0],
			observabilityHome: home,
		})
		for (const [, factory] of regs) factory({ register: (d) => { registered.set(d.name, d); return () => {} } })
		const searchTool = registered.get('mind_memory_search')
		const searchRes = await searchTool.execute({ query: 'disaster failover quorum' }, { agent: { session: { id: 's-sec' } } })
		assert.equal(searchRes.ok, true)
		assert.equal(searchRes.notes.length, 1)
		assert.equal(searchRes.notes[0].heading, '灾备切换')
		assert.match(searchRes.notes[0].text, /dr-failover --verify-quorum/)
		assert.equal(searchRes.notes[0].text.includes('常规发布'), false)

		// Orphan cleanup: pruneTopicAuxEmbeddings drops removed section #s2
		const allRefIds = globalChunks.map((c) => c.refId)
		const keptRefIds = new Set(allRefIds.filter((id) => id !== 'global:ops-runbook#s2'))
		const pruned = store.pruneTopicAuxEmbeddings(keptRefIds)
		assert.equal(pruned, 1)
		assert.equal(store.getAuxEmbeddingMeta('topic', 'global:ops-runbook#s2'), null)
		assert.ok(store.getAuxEmbeddingMeta('topic', keptRefIds.values().next().value))

		// Base topic deleteAuxEmbedding cascades to all section/window children
		const deleted = store.deleteAuxEmbedding('topic', 'global:ops-runbook')
		assert.equal(deleted, true)
		for (const id of allRefIds) assert.equal(store.getAuxEmbeddingMeta('topic', id), null)
	} finally {
		store.close()
	}
})

test('noteWriteOutput.render handles all 5 branches cleanly and mind_memory_search declares isConcurrencySafe', () => {
	temporaryHome()
	const { ctx, definitions, disposeAll } = fakeContext()
	try {
		apply(ctx)
		const globalTool = definitions.find((d) => d.name === 'mind_global_note_write')
		const searchTool = definitions.find((d) => d.name === 'mind_memory_search')

		assert.equal(typeof searchTool.isConcurrencySafe, 'function')
		assert.equal(searchTool.isConcurrencySafe(), true)

		const render = globalTool.output.render

		const b1 = render({}, {
			ok: true,
			file: 'MEMORY.md',
			note: { text: '# 全体记忆\n- 偏好 "极简" 输出\n', updatedAt: 1000, edited: false },
			topics: [{ topic: 'deploy', updatedAt: 1000 }, { topic: 'db', updatedAt: 1000 }],
			workspaces: [{ workspaceName: 'dsh-memora', scopeKey: 'ws1', text: 'SHOULD_NOT_LEAK_PREVIEW' }],
		})[0].text
		assert.match(b1, /^\[memora 只读\] MEMORY\.md \| \d+ 字 \| 专题：deploy、db \| 工作区：dsh-memora\n---\n/)
		assert.match(b1, /- 偏好 "极简" 输出/)
		assert.equal(b1.includes('\\"'), false)
		assert.equal(b1.includes('\\n'), false)
		assert.equal(b1.includes('SHOULD_NOT_LEAK_PREVIEW'), false)

		const b2 = render({}, { ok: true, file: 'topics/missing.md', note: null })[0].text
		assert.match(b2, /文件尚未创建/)
		assert.match(b2, /目标文件不存在/)

		const b3 = render({}, { ok: true, file: 'SOUL.md', text: '# 核心原则\n第一条。\n' })[0].text
		assert.match(b3, /^\[memora 只读\] SOUL\.md \| \d+ 字\n---\n# 核心原则\n第一条。/)

		const b4 = JSON.parse(render({}, {
			ok: true,
			wrote: true,
			file: 'MEMORY.md',
			text: 'FULL_TEXT_STRIPPED',
			note: { text: 'NOTE_TEXT_STRIPPED', updatedAt: 1 },
			_activityDiff: { addedLines: ['a'] },
			charCount: 42,
		})[0].text)
		assert.equal(b4.ok, true)
		assert.equal(b4.wrote, true)
		assert.equal('text' in b4, false)
		assert.equal('text' in b4.note, false)
		assert.equal('_activityDiff' in b4, false)

		const b5 = JSON.parse(render({}, { ok: false, code: 'session_read_only', message: '只读拦截' })[0].text)
		assert.equal(b5.ok, false)
		assert.equal(b5.code, 'session_read_only')
	} finally {
		disposeAll()
	}
})

test('topic windows split bullets with overlap and stay within the body budget', () => {
	const body = [
		'- 第一条规则：值班排班表每周五发布并覆盖下周整周安排。',
		'- 第二条规则：主班连续值守不超过五天，夜班后休息至少二十四小时。',
		'- 第三条规则：换班必须提前十二小时提交并由双方主管审批。',
	].join('\n')
	const wins = splitTopicBodyWindows(body, 65)
	assert.equal(wins.length, 2)
	for (const w of wins) assert.ok(Array.from(w.body).length <= 65)
	assert.equal(wins[0].body.includes('第一条规则'), true)
	assert.equal(wins[wins.length - 1].body.includes('第三条规则'), true)
	const hasOverlap = wins.slice(0, -1).some((w, i) => {
		const prevLines = w.body.split('\n')
		const nextLines = wins[i + 1].body.split('\n')
		return prevLines.length > 1 && prevLines[prevLines.length - 1] === nextLines[0]
	})
	assert.equal(hasOverlap, true, 'boundary unit is shared with the next window')
})

test('buildTopicAuxChunks keeps an empty-body H2 section as one chunk with heading prefix', () => {
	const chunks = buildTopicAuxChunks({
		topic: 'oncall-notes',
		content: '## 值班安排\n值班排班表每周五发布并覆盖下周整周安排。\n## 待补充\n',
		scopeKind: SCOPE_PERSON,
	})
	const emptyChunks = chunks.filter((c) => c.heading === '待补充')
	assert.equal(emptyChunks.length, 1)
	assert.equal(emptyChunks[0].windowIndex, undefined)
	assert.ok(emptyChunks[0].embedText.includes('[专题:oncall-notes > 待补充'))
})
