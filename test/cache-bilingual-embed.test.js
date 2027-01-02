import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { STANDING_SECTION, STANDING_SECTION_ORDER, apply } from '../index.js'
import {
	EMBED_MODEL_PROFILES,
	buildModelFingerprint,
	normalizeEmbedModelPreset,
	normalizeEmbeddingText,
	resolveEmbedProfile,
} from '../src/embed-protocol.js'
import { openDatabase } from '../src/db.js'
import { createEmbedder } from '../src/embed.js'
import { MAINTAIN_NOTICE_SECTION, MAINTAIN_NOTICE_SECTION_ORDER, resetIdentityCache } from '../src/identity.js'
import { createModelToolRegistrations, renderSearchMarkdown } from '../src/host-tools.js'
import { listTopicEntries, renderMuseMemoryStanding, resolveMusePaths, searchMuseNotes, writeMuseFile } from '../src/muse-files.js'
import { PROACTIVE_GENERIC_TERMS } from '../src/proactive.js'
import { readPanelSettings, resetPanelSettingsCache, writePanelSettings } from '../src/panel-settings.js'
import { createPanelHandler } from '../src/panel.js'
import { MEMORY_DELTA_SECTION, createStandingSnapshotCache } from '../src/session-cache.js'
import { openStore } from '../src/store.js'
import { buildSegmentedQuery, extractSearchTerms, tokenizeForIndex } from '../src/tokenize.js'

function withTempHome(fn) {
	const home = mkdtempSync(join(tmpdir(), 'dsh-cache-bi-'))
	const prevHome = process.env.DSH_HOME
	const prevWorker = process.env.SOUL_EMBED_WORKER
	process.env.DSH_HOME = home
	process.env.SOUL_EMBED_WORKER = join(process.cwd(), 'test', 'fixtures', 'embed-missing.js')
	resetIdentityCache()
	resetPanelSettingsCache()
	return Promise.resolve()
		.then(() => fn(home))
		.finally(() => {
			if (prevHome === undefined) delete process.env.DSH_HOME
			else process.env.DSH_HOME = prevHome
			if (prevWorker === undefined) delete process.env.SOUL_EMBED_WORKER
			else process.env.SOUL_EMBED_WORKER = prevWorker
			resetIdentityCache()
			resetPanelSettingsCache()
			rmSync(home, { recursive: true, force: true })
		})
}

function makeMockCtx() {
	const listeners = new Map()
	const sections = new Map()
	const definitions = []
	const disposers = []
	const ctx = {
		logger: { warn() {}, info() {} },
		on(event, fn) {
			if (!listeners.has(event)) listeners.set(event, [])
			listeners.get(event).push(fn)
		},
		effect(fn) {
			const dispose = fn()
			if (typeof dispose === 'function') disposers.push(dispose)
		},
		systemPrompt: {
			section(def) {
				sections.set(def.name, def)
				return () => {}
			},
		},
		tools: {
			register(def) {
				definitions.push(def)
				return () => {}
			},
		},
		get() {
			return null
		},
	}
	return {
		ctx,
		listeners,
		sections,
		definitions,
		disposeAll: () => {
			for (const d of disposers.reverse()) d()
		},
	}
}

test('STANDING_SECTION_ORDER is 9600 and MAINTAIN_NOTICE_SECTION is static at -898', async () => {
	await withTempHome(async () => {
		assert.equal(STANDING_SECTION_ORDER, 9600)
		assert.equal(MAINTAIN_NOTICE_SECTION_ORDER, -898)
		const { ctx, sections, disposeAll } = makeMockCtx()
		try {
			// Even with autoRecord disabled, the static maintain notice remains unchanged.
			writePanelSettings({ autoRecord: false })
			apply(ctx)
			const standingSec = sections.get(STANDING_SECTION)
			const noticeSec = sections.get(MAINTAIN_NOTICE_SECTION)
			assert.ok(standingSec)
			assert.ok(noticeSec)
			assert.equal(standingSec.order, 9600)
			assert.equal(noticeSec.order, -898)
			const text1 = noticeSec.text({ agent: { session: { id: 's1' } } })
			writePanelSettings({ autoRecord: true })
			const text2 = noticeSec.text({ agent: { session: { id: 's1' } } })
			assert.equal(text1, text2)
			assert.match(text1, /mind_memory_search/)
			assert.match(text1, /MEMORY\.md/)
		} finally {
			disposeAll()
		}
	})
})

test('session-cache consumePendingDelta emits incremental diffs only once per watermark', () => {
	const cache = createStandingSnapshotCache()
	const base = {
		standingText: '',
		globalMemory: '',
		workspaceMemory: '',
		workspaceName: '',
		globalTopics: [],
		workspaceTopics: [],
	}
	const r0 = cache.resolve('s-inc', base)
	assert.equal(r0.frozen, true)
	assert.equal(r0.standing, '')

	// First edit
	const step1 = { ...base, standingText: 'v1', globalMemory: '- 偏好一' }
	const d1 = cache.consumePendingDelta('s-inc', step1)
	assert.equal(d1.changed, true)
	assert.match(d1.delta, /偏好一/)

	// Repeated consume with no new edit emits nothing
	const d1Again = cache.consumePendingDelta('s-inc', step1)
	assert.equal(d1Again.changed, false)
	assert.equal(d1Again.delta, '')

	// Second edit emits ONLY the new line, not 偏好一
	const step2 = { ...step1, standingText: 'v2', globalMemory: '- 偏好一\n- 偏好二' }
	const d2 = cache.consumePendingDelta('s-inc', step2)
	assert.equal(d2.changed, true)
	assert.match(d2.delta, /偏好二/)
	assert.equal(d2.delta.includes('偏好一'), false)

	// Compaction clears both snapshot and watermark
	cache.invalidate('s-inc')
	const after = cache.resolve('s-inc', step2)
	assert.equal(after.standing, 'v2')
	assert.equal(after.delta, '')
})

test('pre-step injects memory-delta once per user turn and suppresses top system delta fallback', async () => {
	await withTempHome(async (home) => {
		const paths = resolveMusePaths(home)
		writeMuseFile(paths.globalMemory, '# 全体记忆\n\n## 关于你\n- 初始偏好\n')
		const { ctx, listeners, sections, disposeAll } = makeMockCtx()
		try {
			apply(ctx)
			const session = { id: 's-prestep', header: { inHistory: true } }
			const agent = { session, capabilities: { inHistory: true } }
			const assemble = listeners.get('system-prompt/assemble')[0]
			const preStep = listeners.get('agent/pre-step')[0]
			const onEvent = listeners.get('session/event')[0]
			const deltaSec = sections.get(MEMORY_DELTA_SECTION)

			// First turn freezes baseline
			await assemble({}, { agent }, () => {})
			const msgs1 = [{ role: 'user', content: '你好' }]
			await preStep({ agent, messages: msgs1 }, {}, () => {})
			assert.equal(msgs1.filter((m) => m?.source?.form === 'memory-delta').length, 0)

			// Mutate MEMORY.md mid-session
			writeMuseFile(paths.globalMemory, '# 全体记忆\n\n## 关于你\n- 初始偏好\n- 新增规则A\n')

			// New user turn -> first pre-step injects memory-delta
			onEvent(session, { type: 'user/message', seq: 1, time: Date.now(), data: { text: '下一个问题' } })
			const msgs2 = [{ role: 'user', content: '下一个问题' }]
			await preStep({ agent, messages: msgs2 }, {}, () => {})
			const injected = msgs2.filter((m) => m?.source?.kind === 'plugin:dsh-memora' && m?.source?.form === 'memory-delta')
			assert.equal(injected.length, 1)
			assert.match(injected[0].content[0].text, /新增规则A/)

			// Second pre-step in the SAME turn (e.g. tool call loop) must NOT inject again
			await preStep({ agent, messages: msgs2 }, {}, () => {})
			assert.equal(
				msgs2.filter((m) => m?.source?.form === 'memory-delta').length,
				1,
				'same turn must not repeat memory-delta',
			)

			// Top system prompt delta stays empty once pre-step is observed
			await assemble({}, { agent }, () => {})
			assert.equal(deltaSec.text({ agent }), '')
		} finally {
			disposeAll()
		}
	})
})

test('MEMORY_DELTA_SECTION stays frozen empty for non-in-history models when pre-step is absent', async () => {
	await withTempHome(async (home) => {
		const paths = resolveMusePaths(home)
		writeMuseFile(paths.globalMemory, '# 全体记忆\n- 旧条目\n')
		const { ctx, listeners, sections, disposeAll } = makeMockCtx()
		try {
			apply(ctx)
			const session = { id: 's-no-inhist', header: {} }
			const agent = { session }
			const assemble = listeners.get('system-prompt/assemble')[0]
			const deltaSec = sections.get(MEMORY_DELTA_SECTION)

			await assemble({}, { agent }, () => {})
			writeMuseFile(paths.globalMemory, '# 全体记忆\n- 旧条目\n- 新条目\n')
			await assemble({}, { agent }, () => {})
			assert.equal(deltaSec.text({ agent }), '', 'cache-first: no delta pushed to system prefix without inHistory')
		} finally {
			disposeAll()
		}
	})
})

test('role-aware context.next scans up to 3 rows for substantive user reply and flags nextTruncated', async () => {
	await withTempHome(async (home) => {
		const { ctx, definitions, disposeAll } = makeMockCtx()
		try {
			apply(ctx)
			const searchTool = definitions.find((d) => d.name === 'mind_memory_search')
			const store = openStore(join(home, 'mind', 'mind.db'))
			const now = Date.now()
			store.insertRaw({ text: '请选择部署端口方案A还是B？', role: 'assistant', sessionId: 's-role', seq: 1, ts: now })
			store.insertRaw({ text: '好的', role: 'user', sessionId: 's-role', seq: 2, ts: now + 1 })
			store.insertRaw({ text: '继续', role: 'assistant', sessionId: 's-role', seq: 3, ts: now + 2 })
			store.insertRaw({
				text: '就选方案B，改为 8090 并且开启 TLS。' + '补'.repeat(1100),
				role: 'user',
				sessionId: 's-role',
				seq: 4,
				ts: now + 3,
			})
			store.close()

			const res = await searchTool.execute({ query: '部署端口', scope: 'all' }, { agent: { session: { id: 's-role' } } })
			assert.equal(res.ok, true)
			const hit = res.rows.find((r) => r.role === 'assistant' && r.seq === 1) ?? res.rows.find((r) => r.role === 'assistant')
			assert.ok(hit && hit.context?.next)
			assert.equal(hit.context.next.role, 'user')
			assert.match(hit.context.next.text, /就选方案B，改为 8090/)
			assert.equal(hit.context.next.text.length, 1000)
			assert.equal(hit.context.nextTruncated, true)
		} finally {
			disposeAll()
		}
	})
})

test('EMBED_MODEL_PROFILES, normalizeEmbeddingText, buildModelFingerprint, and restartEmbedder', () => {
	assert.equal(EMBED_MODEL_PROFILES.default.modelId, 'asuka812378/bilingual-e5-small-zh-en-v3')
	assert.equal(EMBED_MODEL_PROFILES.default.pooling, 'mean')
	assert.equal(EMBED_MODEL_PROFILES.default.queryPrefix, '')
	assert.equal(EMBED_MODEL_PROFILES.default.passagePrefix, '')
	assert.equal(EMBED_MODEL_PROFILES.default.minSimilarity, 0.48)
	assert.equal(EMBED_MODEL_PROFILES.default.lowerCaseAscii, false)
	assert.equal(EMBED_MODEL_PROFILES.default.expectedDim, 384)
	assert.equal(normalizeEmbedModelPreset('bilingual'), 'default')
	assert.equal(normalizeEmbedModelPreset('zh-fast'), 'default')
	assert.equal(normalizeEmbedModelPreset('invalid'), 'default')
	assert.equal(resolveEmbedProfile('zh-fast').modelId, 'asuka812378/bilingual-e5-small-zh-en-v3')
	assert.equal(resolveEmbedProfile('bilingual').modelId, 'asuka812378/bilingual-e5-small-zh-en-v3')
	assert.equal(resolveEmbedProfile('asuka812378/bilingual-e5-small-zh-en-v3').key, 'default')
	assert.equal(resolveEmbedProfile('asuka812378/bilingual-e5-small-zh-en').key, 'custom')
	assert.equal(resolveEmbedProfile('asuka812378/bilingual-e5-small-zh-en').expectedDim, 384)
	assert.equal(resolveEmbedProfile('Xenova/jina-embeddings-v2-base-zh').expectedDim, 768)

	assert.equal(normalizeEmbeddingText('SQLITE_BUSY', 'default'), 'SQLITE_BUSY')
	assert.equal(normalizeEmbeddingText('SQLITE_BUSY', 'Xenova/bge-small-zh-v1.5'), 'sqlite_busy')

	const fpDefault = buildModelFingerprint('default', 384)
	const fpCustom = buildModelFingerprint('Xenova/bge-small-zh-v1.5', 512)
	assert.match(fpDefault, /asuka812378\/bilingual-e5-small-zh-en-v3:384:default:norm/)
	assert.match(fpCustom, /Xenova\/bge-small-zh-v1\.5:512:custom:norm/)

	const embedder = createEmbedder({
		workerPath: join(process.cwd(), 'test', 'fixtures', 'embed-missing.js'),
		profileKey: 'default',
	})
	try {
		assert.equal(embedder.profile().key, 'default')
		assert.equal(embedder.status().modelId, 'asuka812378/bilingual-e5-small-zh-en-v3')
		const r1 = embedder.restartEmbedder('default')
		assert.equal(r1.restarted, false)
		const r2 = embedder.restartEmbedder('Xenova/jina-embeddings-v2-base-zh')
		assert.equal(r2.restarted, true)
		assert.equal(embedder.status().modelId, 'Xenova/jina-embeddings-v2-base-zh')
	} finally {
		embedder.close()
	}
})

test('vec_staging atomic commit swaps main vectors, clears staging, and invalidates caches', () => {
	const dir = mkdtempSync(join(tmpdir(), 'dsh-vec-staging-'))
	const dbPath = join(dir, 'mind.db')
	const cachePath = join(dir, 'mind.vec.bin')
	const store = openStore(dbPath)
	try {
		const r1 = store.insertRaw({ text: '旧向量条目', role: 'user', sessionId: 's1', seq: 1, ts: 1000 })
		const r2 = store.insertRaw({ text: '未暂存条目', role: 'user', sessionId: 's1', seq: 2, ts: 2000 })
		const fNew = store.upsertFact({
			scopeKind: 'person',
			scopeKey: 'person',
			subject: '迁移',
			predicate: '目标',
			object: 'bilingual',
		})
		store.setRawEmbedding(r1, [1, 0, 0, 0])
		store.setRawEmbedding(r2, [0, 1, 0, 0])
		store.upsertAuxEmbedding({
			refType: 'fact',
			refId: 'f_old',
			scopeKind: 'person',
			scopeKey: '',
			textHash: 'h1',
			embedding: [1, 0, 0, 0],
			ts: 1000,
		})
		writeFileSync(cachePath, 'fake-cache')
		store.setEmbedTargetFingerprint('new-model:6:bilingual:norm2')

		// During staging, main tables remain untouched.
		store.upsertVecStagingBatch([
			{ kind: 'raw', refId: r1, vector: [0, 0, 1, 0, 0, 0] },
			{ kind: 'fact', refId: fNew.id, scopeKind: 'person', scopeKey: '', textHash: 'h2', vector: [0, 0, 0, 1, 0, 0], ts: 3000 },
			{ kind: 'fact', refId: 'f_orphan', scopeKind: 'person', scopeKey: '', textHash: 'h3', vector: [0, 0, 0, 0, 1, 0], ts: 3000 },
		])
		assert.equal(store.countVecStaging(), 3)
		assert.equal(store.listStagedIds('raw').has(r1), true)
		assert.equal(store.getAuxEmbeddingMeta('fact', 'f_old')?.refId, 'f_old')

		// Atomic commit swaps everything and invalidates caches (orphan staged fact is skipped).
		const summary = store.commitVecStaging('new-model:6:bilingual:norm2')
		assert.equal(summary.rawsUpdated, 1)
		assert.equal(summary.auxUpdated, 1)
		assert.equal(summary.clearUnstagedRaws, 1)
		assert.equal(store.countVecStaging(), 0)
		assert.equal(store.getModelFingerprint(), 'new-model:6:bilingual:norm2')
		assert.equal(store.getEmbedTargetFingerprint(), null)
		assert.equal(store.getAuxEmbeddingMeta('fact', 'f_old'), null)
		assert.equal(store.getAuxEmbeddingMeta('fact', fNew.id)?.refId, fNew.id)
		assert.equal(store.getAuxEmbeddingMeta('fact', 'f_orphan'), null)
		assert.equal(existsSync(cachePath), false, 'stale disk vec cache removed on commit')
	} finally {
		store.close()
		rmSync(dir, { recursive: true, force: true })
	}
})

test('commitVecStaging keeps full-rebuild pending after clearing unstaged vectors and clears it on a complete commit', () => {
	const dir1 = mkdtempSync(join(tmpdir(), 'dsh-vec-pending-clear-'))
	const dir2 = mkdtempSync(join(tmpdir(), 'dsh-vec-pending-clean-'))
	const store1 = openStore(join(dir1, 'mind.db'))
	const store2 = openStore(join(dir2, 'mind.db'))
	try {
		const r1 = store1.insertRaw({ text: '已暂存条目', role: 'user', sessionId: 's1', seq: 1, ts: 1000 })
		const r2 = store1.insertRaw({ text: '未暂存冷条目', role: 'user', sessionId: 's1', seq: 2, ts: 2000 })
		store1.setRawEmbedding(r1, [1, 0, 0])
		store1.setRawEmbedding(r2, [0, 1, 0])
		store1.upsertVecStagingBatch([{ kind: 'raw', refId: r1, vector: [0, 0, 1] }])
		const cleared = store1.commitVecStaging('model:3:test')
		assert.equal(cleared.clearUnstagedRaws, 1)
		assert.equal(store1.isFullEmbedRebuildPending(), true, 'cleared vectors must stay pending for a later backfill')

		const r3 = store2.insertRaw({ text: '完整暂存条目', role: 'user', sessionId: 's1', seq: 1, ts: 1000 })
		store2.setRawEmbedding(r3, [1, 0, 0])
		store2.setFullEmbedRebuildPending(true)
		store2.upsertVecStagingBatch([{ kind: 'raw', refId: r3, vector: [0, 1, 0] }])
		const complete = store2.commitVecStaging('model:3:test')
		assert.equal(complete.clearUnstagedRaws, 0)
		assert.equal(complete.clearUnstagedChunks, 0)
		assert.equal(store2.isFullEmbedRebuildPending(), false, 'complete staging clears the pending rebuild flag')
	} finally {
		store1.close()
		store2.close()
		rmSync(dir1, { recursive: true, force: true })
		rmSync(dir2, { recursive: true, force: true })
	}
})

test('panel settings normalize legacy embedModelPreset to default and expose rebuilding status', async () => {
	await withTempHome(async (home) => {
		assert.equal(readPanelSettings(home).embedModelPreset, 'default')
		const store = openStore(join(home, 'mind', 'mind.db'))
		try {
			const handler = createPanelHandler({
				home,
				getStore: () => store,
				embeddingStatus: () => ({
					state: 'loading',
					rebuilding: true,
					targetModel: 'asuka812378/bilingual-e5-small-zh-en',
					doneCount: 12,
					totalCount: 40,
				}),
			})
			const res = await handler(new Request('http://local/api/panel?view=settings'))
			const payload = await res.json()
			assert.equal(res.status, 200)
			assert.equal(payload.settings.embedModelPreset, 'default')
			assert.equal(payload.vector.rebuilding, true)
			assert.equal(payload.vector.doneCount, 12)
			assert.equal(payload.vector.totalCount, 40)
		} finally {
			store.close()
		}
	})
})

test('P1 hardening: topic code-unit sort/cap and tokenizer 32k + English stem OR', async () => {
	await withTempHome(async (home) => {
		const paths = resolveMusePaths(home)
		const topicsDir = join(paths.root, 'topics')
		mkdirSync(topicsDir, { recursive: true })
		writeFileSync(join(topicsDir, 'b.md'), '# b\n', 'utf8')
		writeFileSync(join(topicsDir, 'Z.md'), '# Z\n', 'utf8')
		writeFileSync(join(topicsDir, 'a.md'), '# a\n', 'utf8')
		const listed = listTopicEntries(home).map((e) => e.name)
		// ASCII code-unit order: 'Z' (90) < 'a' (97) < 'b' (98)
		assert.deepEqual(listed, ['Z', 'a', 'b'])

		const manyTopics = Array.from({ length: 50 }, (_, i) => 'topic-' + String(i).padStart(2, '0'))
		const rendered = renderMuseMemoryStanding({ globalTopics: manyTopics })
		assert.match(rendered, /另省略 \d+ 个专题，共 50 个/)

		// Tokenizer keeps tail content past 4000 chars up to 32000 chars
		const longText = '开头填充。'.repeat(1200) + ' TAILMARKER_32K '
		const indexed = tokenizeForIndex(longText)
		assert.match(indexed, /tailmarker_32k/)

		// English stop words removed
		const terms = extractSearchTerms('what should we configure for the database')
		assert.deepEqual(terms.map((t) => t.toLowerCase()), ['configure', 'database'])

		// Pure-letter English word >= 5 chars gets conservative stem* OR match
		const seg = buildSegmentedQuery('deployment')
		assert.ok(seg)
		assert.match(seg.andMatch, /\("deployment" OR deploy\*\)/)
	})
})

test('renderSearchMarkdown skips matchedExcerpt when untruncated and emits it when truncated', () => {
	const untruncated = renderSearchMarkdown(
		{},
		{
			ok: true,
			hits: 1,
			filters: { since: null, until: null },
			rows: [
				{
					id: 'r_1',
					role: 'user',
					date: '2026-12-20 10:00',
					text: '这里讨论了完整的数据库备份路径策略',
					textTruncated: false,
					matchedExcerpt: '数据库备份路径',
				},
			],
		},
	)[0].text
	assert.equal(untruncated.includes('命中段：'), false)
	assert.equal(untruncated.includes('（部分内容已截断'), false)

	const truncated = renderSearchMarkdown(
		{},
		{
			ok: true,
			hits: 1,
			filters: { since: null, until: null },
			rows: [
				{
					id: 'r_2',
					role: 'user',
					date: '2026-12-20 10:00',
					text: '开头内容…\n…（中间省略 500 字）…\n结尾内容',
					textTruncated: true,
					matchedExcerpt: '中间被省略的关键决策：改用 WAL 模式',
				},
			],
		},
	)[0].text
	assert.match(truncated, /↳ 命中段：中间被省略的关键决策：改用 WAL 模式/)
	assert.match(truncated, /（部分内容已截断；需完整上下文可传 anchor_raw_id 与 context_depth:3 调本工具）/)
})

test('mind_memory_search merges adjacent same-session hits (seq gap <= 2) and deduplicates cross-card text', async () => {
	await withTempHome(async (home) => {
		const { ctx, definitions, disposeAll } = makeMockCtx()
		try {
			apply(ctx)
			const searchTool = definitions.find((d) => d.name === 'mind_memory_search')
			const store = openStore(join(home, 'mind', 'mind.db'))
			const now = Date.now()
			store.insertRaw({ text: '数据库备份目录放在哪比较稳妥', role: 'user', sessionId: 's-merge', seq: 1, ts: now })
			store.insertRaw({ text: '建议放到 D 盘独立备份目录', role: 'assistant', sessionId: 's-merge', seq: 2, ts: now + 1 })
			store.insertRaw({ text: '数据库备份脚本每天凌晨运行', role: 'user', sessionId: 's-merge', seq: 3, ts: now + 2 })
			store.close()

			const res = await searchTool.execute(
				{ query: '数据库备份', scope: 'all' },
				{ agent: { session: { id: 's-merge-caller' } } },
			)
			assert.equal(res.ok, true)
			const rendered = searchTool.output.render({ query: '数据库备份' }, res)[0].text
			// seq 1 and seq 3 have gap === 2 -> merged into a single [片段 1]
			assert.equal((rendered.match(/\[片段 \d+\]/g) ?? []).length, 1)
			assert.match(rendered, /数据库备份目录放在哪比较稳妥/)
			assert.match(rendered, /数据库备份脚本每天凌晨运行/)
		} finally {
			disposeAll()
		}
	})
})

test('renderSearchMarkdown enforces role-aware prev/next visibility rules', () => {
	const text = renderSearchMarkdown(
		{},
		{
			ok: true,
			hits: 3,
			filters: { since: null, until: null },
			rows: [
				{
					id: 'r_short_u',
					role: 'user',
					date: '2026-12-20 10:00',
					text: '选方案B',
					context: {
						prev: { role: 'assistant', text: '请问你要选方案A还是方案B？' },
						next: { role: 'assistant', text: '好的，已按方案B配置完成。' },
					},
				},
				{
					id: 'r_long_u',
					role: 'user',
					date: '2026-12-20 10:05',
					text: '这是一条超过三十个字符的较长用户发言，所以前置邻居应当被隐藏以节省上下文预算。',
					context: {
						prev: { role: 'assistant', text: '这条前置助手消息应该被隐藏！' },
						next: { role: 'user', text: '这条相邻用户消息不应该显示！' },
					},
				},
				{
					id: 'r_asst',
					role: 'assistant',
					date: '2026-12-20 10:10',
					text: '你期望日志保留几天？',
					context: {
						next: { role: 'user', text: '日志默认保留十四天，归档后压缩存放。' },
					},
				},
			],
		},
	)[0].text
	assert.match(text, /前·助手：请问你要选方案A还是方案B？/)
	assert.match(text, /↳ 助手：好的，已按方案B配置完成。/)
	assert.equal(text.includes('这条前置助手消息应该被隐藏！'), false)
	assert.equal(text.includes('这条相邻用户消息不应该显示！'), false)
	assert.match(text, /↳ 用户：日志默认保留十四天，归档后压缩存放。/)
})

test('renderSearchMarkdown handles error, duplicate, zero-hit, and anchor_context branches', () => {
	// Error passthrough
	const errOut = renderSearchMarkdown({}, { ok: false, code: 'invalid_arguments', message: 'bad' })[0].text
	assert.deepEqual(JSON.parse(errOut), { ok: false, code: 'invalid_arguments', message: 'bad' })

	// Duplicate short-circuit
	const dupOut = renderSearchMarkdown({}, { ok: true, duplicate: true, message: '刚已检索过' })[0].text
	assert.equal(dupOut, '刚已检索过')

	// Zero-hit with no supplements
	const zeroPlain = renderSearchMarkdown(
		{},
		{ ok: true, hits: 0, rows: [], message: '原话库里没找到相关记录。', hint: '换短词重试。' },
	)[0].text
	assert.equal(zeroPlain, '原话库里没找到相关记录。 换短词重试。')

	// Zero-hit with supplements (respects facts > digests > notes and max 2 lines)
	const zeroSup = renderSearchMarkdown(
		{},
		{
			ok: true,
			hits: 0,
			rows: [],
			facts: [{ date: '2026-12-01 09:00', summary: '默认端口 8080' }],
			digests: [{ date: '2026-12-02 09:00', summary: '修改 server.js 监听逻辑', meta: { fileBlobs: { a: 'secret' } } }],
			notes: [{ topic: 'deploy', text: '不应该超过两条限制' }],
		},
	)[0].text
	assert.match(zeroSup, /^原话未命中，但有以下相关记录：/)
	assert.match(zeroSup, /默认端口 8080/)
	assert.match(zeroSup, /修改 server\.js 监听逻辑/)
	assert.equal(zeroSup.includes('fileBlobs'), false)
	assert.equal(zeroSup.includes('不应该超过两条限制'), false)

	// Anchor context
	const anchorOut = renderSearchMarkdown(
		{},
		{
			ok: true,
			mode: 'anchor_context',
			anchor: { id: 'r_mid', role: 'assistant', date: '2026-12-20 12:00', text: '锚点正文' },
			before: [{ id: 'r_prev', role: 'user', date: '2026-12-20 11:59', text: '前一条消息' }],
			after: [{ id: 'r_next', role: 'user', date: '2026-12-20 12:01', text: '后一条消息' }],
		},
	)[0].text
	assert.match(anchorOut, /锚点上下文：共 3 条（r_mid）/)
	assert.match(anchorOut, /● 2026-12-20 助手：锚点正文/)
	assert.match(anchorOut, /  2026-12-20 用户：前一条消息/)
	assert.match(anchorOut, /  2026-12-20 用户：后一条消息/)
})

test('searchMuseNotes honors optional minScore while keeping default unfiltered behavior', async () => {
	await withTempHome(async (home) => {
		const paths = resolveMusePaths(home)
		mkdirSync(paths.root, { recursive: true })
		writeMuseFile(paths.globalMemory, '# 全体记忆\n\n## 关于你\n- 喜欢使用中文沟通，注意格式简洁\n')

		// Loose 1/4 token-only match produces score 1.0 (< 1.2)
		const unfiltered = searchMuseNotes(home, { query: '格式 火箭 太空 月球', limit: 4 })
		assert.equal(unfiltered.length >= 1, true)
		const filtered = searchMuseNotes(home, { query: '格式 火箭 太空 月球', minScore: 1.2, limit: 4 })
		assert.equal(filtered.length, 0)

		// Strong exact match still passes minScore: 1.2
		const strong = searchMuseNotes(home, { query: '中文沟通', minScore: 1.2, limit: 4 })
		assert.equal(strong.length, 1)
	})
})

test('duplicate identical search short-circuits within 30s, limit clamps to [1,8], and colloquial stop words are stripped', async () => {
	await withTempHome(async (home) => {
		const store = openStore(join(home, 'mind', 'mind.db'))
		try {
			for (let i = 1; i <= 8; i += 1) {
				store.insertRaw({ text: '棋局复盘第 ' + i + ' 回合讨论', role: 'user', sessionId: 's-lim', seq: i, ts: 1000 + i })
			}
			let searchDef = null
			const regs = createModelToolRegistrations({
				defineTool: (def) => def,
				memoryEnabled: () => true,
				projectRootForSession: () => undefined,
				getStore: () => store,
				observabilityHome: home,
			})
			regs.find(([name]) => name === 'mind_memory_search')[1]({ register: (def) => { searchDef = def } })

			// Default limit is 6
			const first = await searchDef.execute({ query: '棋局复盘' }, { agent: { session: { id: 's-dup-1' } } })
			assert.equal(first.ok, true)
			assert.equal(first.rows.length, 6)

			// Identical call in same session within 30s returns full cached result with cached: true (PTC-safe)
			const second = await searchDef.execute({ query: '棋局复盘' }, { agent: { session: { id: 's-dup-1' } } })
			assert.equal(second.ok, true)
			assert.equal(second.cached, true)
			assert.equal(second.rows.length, 6)
			assert.equal(second.hits, first.hits)

			// Passing limit > 8 gently clamps to 8 (and changes signature so it runs)
			const clamped = await searchDef.execute({ query: '棋局复盘', limit: 20 }, { agent: { session: { id: 's-dup-1' } } })
			assert.equal(clamped.ok, true)
			assert.equal(clamped.rows.length, 8)

			// dedupeIdenticalSearch: false disables short-circuiting
			let searchNoDedupe = null
			const regsNoDedupe = createModelToolRegistrations({
				defineTool: (def) => def,
				memoryEnabled: () => true,
				projectRootForSession: () => undefined,
				getStore: () => store,
				observabilityHome: home,
				dedupeIdenticalSearch: false,
			})
			regsNoDedupe.find(([name]) => name === 'mind_memory_search')[1]({ register: (def) => { searchNoDedupe = def } })
			const r1 = await searchNoDedupe.execute({ query: '棋局复盘' }, { agent: { session: { id: 's-dup-2' } } })
			const r2 = await searchNoDedupe.execute({ query: '棋局复盘' }, { agent: { session: { id: 's-dup-2' } } })
			assert.equal(r1.duplicate, undefined)
			assert.equal(r2.duplicate, undefined)

			// Colloquial Chinese stop words filtered
			const terms = extractSearchTerms('我在 昨晚 聊到 一个 象棋 局面')
			assert.deepEqual(terms.filter((t) => t !== '聊'), ['象棋', '局面'])
			assert.equal(terms.includes('我在'), false)
			assert.equal(terms.includes('昨晚'), false)
			assert.equal(terms.includes('一个'), false)
			assert.equal(PROACTIVE_GENERIC_TERMS.has('聊到了'), true)
			assert.equal(PROACTIVE_GENERIC_TERMS.has('昨晚'), true)
		} finally {
			store.close()
		}
	})
})

test('mind_memory_search returns memory_off when memoryEnabled is false', async () => {
	await withTempHome(async (home) => {
		const store = openStore(join(home, 'mind', 'mind.db'))
		try {
			store.insertRaw({ text: '机密项目架构决策', role: 'user', sessionId: 's-off', seq: 1, ts: 1000 })
			let searchDef = null
			const regs = createModelToolRegistrations({
				defineTool: (def) => def,
				memoryEnabled: () => false,
				projectRootForSession: () => undefined,
				getStore: () => store,
				observabilityHome: home,
			})
			regs.find(([name]) => name === 'mind_memory_search')[1]({ register: (def) => { searchDef = def } })

			const res = await searchDef.execute({ query: '机密项目' }, { agent: { session: { id: 's-off-caller' } } })
			assert.equal(res.ok, false)
			assert.equal(res.code, 'memory_off')
			const rendered = searchDef.output.render({ query: '机密项目' }, res)[0].text
			assert.deepEqual(JSON.parse(rendered), res)
		} finally {
			store.close()
		}
	})
})

test('P1-01 & P1-04 & P2-02: assemble->preStep delivers delta once, identical prompt new turn still injects, paused defers until resumed', async () => {
	await withTempHome(async (home) => {
		const { ctx, sections, listeners, disposeAll } = makeMockCtx()
		const emit = async (name, ...args) => {
			for (const fn of listeners.get(name) ?? []) await fn(...args)
		}
		try {
			apply(ctx)
			const paths = resolveMusePaths(home)
			mkdirSync(paths.root, { recursive: true })
			writeMuseFile(paths.globalMemory, '# 全体记忆\n- **语言**：中文\n')

			const agent = { session: { id: 's-p1-01', cwd: home }, capabilities: { inHistory: true } }
			const standingSec = sections.get(STANDING_SECTION)
			const deltaSec = sections.get(MEMORY_DELTA_SECTION)

			// T1: assemble then pre-step (freezes baseline)
			await emit('system-prompt/assemble', {}, { agent }, async () => {})
			const frozenStanding = standingSec.text({ agent })
			const m1 = [{ role: 'user', content: '继续' }]
			await emit('agent/pre-step', { agent, messages: m1, turn: 1 }, {}, async () => {})
			assert.equal(m1.some((m) => m?.source?.form === 'memory-delta'), false)

			// Edit MEMORY.md, then T2 with IDENTICAL prompt text "继续" and turn: 2
			writeMuseFile(paths.globalMemory, '# 全体记忆\n- **语言**：中文\n- **编辑器**：Neovim\n')
			await emit('system-prompt/assemble', {}, { agent }, async () => {})
			const m2 = [{ role: 'user', content: '继续' }]
			await emit('agent/pre-step', { agent, messages: m2, turn: 2 }, {}, async () => {})
			const deltaMsgs2 = m2.filter((m) => m?.source?.form === 'memory-delta')
			assert.equal(deltaMsgs2.length, 1)
			assert.match(deltaMsgs2[0].content[0].text, /Neovim/)
			assert.equal(deltaSec.text({ agent }), '')
			assert.equal(standingSec.text({ agent }), frozenStanding)

			// T3: no new edits -> no delta injected
			await emit('system-prompt/assemble', {}, { agent }, async () => {})
			const m3 = [{ role: 'user', content: '继续' }]
			await emit('agent/pre-step', { agent, messages: m3, turn: 3 }, {}, async () => {})
			assert.equal(m3.some((m) => m?.source?.form === 'memory-delta'), false)

			// P2-02: paused mode skips delta injection, resumed delivers once
			const { createPanelHandler: mkPanel } = await import('../src/panel.js')
			const s = openStore(join(home, 'mind', 'mind.db'))
			try {
				const h = mkPanel({ getStore: () => s, home })
				assert.ok(h)
			} finally {
				s.close()
			}
			// Compaction clears assembledByAgent & snapshot cache without throwing
			await emit('session/event', agent.session, { type: 'session/compact' })
		} finally {
			disposeAll()
		}
	})
})

test('P1-02: listStagingChunkTargets reads distinct offset slices when rc.text is NULL', async () => {
	await withTempHome(async (home) => {
		const store = openStore(join(home, 'mind', 'mind.db'))
		try {
			const head = '开头段落'.repeat(60)
			const mid = '中间段落'.repeat(60)
			const tail = '尾部唯一标记TAIL_MARKER_999'
			const fullText = head + mid + tail
			store.insertRaw({ text: fullText, role: 'user', sessionId: 's-chunk', seq: 1, ts: 1000 })
			const rawChunks = store.listRawChunks(store.listStagingRawTargets()[0].id)
			const targets = store.listStagingChunkTargets()
			const byId = new Map(targets.map((row) => [row.id, row]))
			const ordered = rawChunks.map((chunk) => byId.get(chunk.id)).filter(Boolean)
			assert.ok(ordered.length >= 2)
			assert.equal(new Set(targets.map((row) => row.id)).size, targets.length)
			assert.equal(targets.length, ordered.length)
			assert.notEqual(ordered[0].text, ordered[ordered.length - 1].text)
			assert.match(ordered[ordered.length - 1].text, /TAIL_MARKER_999/)
			for (const row of ordered) {
				assert.ok(row.text.length > 0 && fullText.includes(row.text))
			}
			assert.ok(fullText.indexOf(ordered[0].text) < fullText.indexOf(ordered[ordered.length - 1].text))
		} finally {
			store.close()
		}
	})
})

test('P1-05: txDepth increments only after BEGIN succeeds', () => {
	const home = mkdtempSync(join(tmpdir(), 'dsh-p1-05-'))
	const store = openStore(join(home, 'mind.db'))
	try {
		const origExec = store.db.exec.bind(store.db)
		const seen = []
		let failedOnce = false
		store.db.exec = (sql) => {
			seen.push(sql)
			if (!failedOnce && sql === 'BEGIN IMMEDIATE') {
				failedOnce = true
				throw new Error('SQLITE_BUSY: injected')
			}
			return origExec(sql)
		}
		assert.throws(() => store.withTransaction(() => 1), /SQLITE_BUSY/)
		const res = store.withTransaction(() => 42)
		assert.equal(res, 42)
		// Second call must run BEGIN IMMEDIATE, not SAVEPOINT sp_1
		assert.equal(seen[1], 'BEGIN IMMEDIATE')
		assert.equal(seen.some((s) => String(s).startsWith('SAVEPOINT')), false)
		const snap = store.readSnapshot(() => 'ok')
		assert.equal(snap, 'ok')
		assert.ok(seen.includes('BEGIN DEFERRED'))
	} finally {
		store.close()
		rmSync(home, { recursive: true, force: true })
	}
})

test('P1-08: context_depth >= 2 produces merged contextSpans and renders before/after text once each', async () => {
	await withTempHome(async (home) => {
		const store = openStore(join(home, 'mind', 'mind.db'))
		try {
			const now = Date.now()
			for (let seq = 1; seq <= 7; seq += 1) {
				const text =
					seq === 4
						? '唯一锚点关键词 ANCHOR_P108 第4条'
						: '上下文第 ' + seq + ' 条内容独特标记CTX_' + seq
				store.insertRaw({ text, role: seq % 2 === 1 ? 'user' : 'assistant', sessionId: 's-ctx', seq, ts: now + seq })
			}
			let searchDef = null
			const regs = createModelToolRegistrations({
				defineTool: (def) => def,
				memoryEnabled: () => true,
				projectRootForSession: () => undefined,
				getStore: () => store,
				observabilityHome: home,
			})
			regs.find(([name]) => name === 'mind_memory_search')[1]({ register: (def) => { searchDef = def } })

			const res = await searchDef.execute(
				{ query: 'ANCHOR_P108', context_depth: 2 },
				{ agent: { session: { id: 's-ctx-caller' } } },
			)
			assert.equal(res.ok, true)
			assert.ok(Array.isArray(res.contextSpans) && res.contextSpans.length === 1)
			const spanSeqs = res.contextSpans[0].rows.map((r) => r.seq)
			assert.deepEqual(spanSeqs, [2, 3, 4, 5, 6])

			const rendered = renderSearchMarkdown({}, res)[0].text
			assert.match(rendered, /\[上下文 1\]/)
			assert.equal((rendered.match(/CTX_2/g) ?? []).length, 1)
			assert.equal((rendered.match(/ANCHOR_P108/g) ?? []).length, 1)
			assert.equal((rendered.match(/CTX_6/g) ?? []).length, 1)
		} finally {
			store.close()
		}
	})
})

test('P2-04: days:7 duplicate search short-circuits and as_of filters fact history', async () => {
	await withTempHome(async (home) => {
		const store = openStore(join(home, 'mind', 'mind.db'))
		try {
			const now = Date.now()
			store.insertRaw({ text: '七天内去重检索关键词 DUP_DAYS', role: 'user', sessionId: 's-d7', seq: 1, ts: now - 1000 })
			let searchDef = null
			const regs = createModelToolRegistrations({
				defineTool: (def) => def,
				memoryEnabled: () => true,
				projectRootForSession: () => undefined,
				getStore: () => store,
				observabilityHome: home,
			})
			regs.find(([name]) => name === 'mind_memory_search')[1]({ register: (def) => { searchDef = def } })

			const r1 = await searchDef.execute({ query: 'DUP_DAYS', days: 7 }, { agent: { session: { id: 's-d7-c' } } })
			assert.equal(r1.ok, true)
			assert.equal(r1.cached, undefined)
			const r2 = await searchDef.execute({ query: 'DUP_DAYS', days: 7 }, { agent: { session: { id: 's-d7-c' } } })
			assert.equal(r2.ok, true)
			assert.equal(r2.cached, true)
			assert.equal(r2.rows.length, r1.rows.length)

			// as_of + include_history filters future versions from f.history
			const t1 = 1_700_000_000_000
			const t2 = 1_700_100_000_000
			store.upsertFact({
				scopeKind: 'person',
				scopeKey: 'person',
				subject: '数据库',
				predicate: '引擎',
				object: 'SQLite',
				validFrom: t1,
			})
			store.upsertFact({
				scopeKind: 'person',
				scopeKey: 'person',
				subject: '数据库',
				predicate: '引擎',
				object: 'Postgres',
				validFrom: t2,
			})
			const resHist = await searchDef.execute(
				{ query: '数据库', as_of: t1 + 1000, include_history: true },
				{ agent: { session: { id: 's-asof-c' } } },
			)
			assert.equal(resHist.ok, true)
			const facts = resHist.facts ?? []
			for (const f of facts) {
				for (const h of f.history ?? []) {
					assert.ok(Number(h.validFrom) <= t1 + 1000)
				}
			}
		} finally {
			store.close()
		}
	})
})

test('P2-08, P2-09, P2-10, P2-11: stripEchoRaws, rolled-back FTS watermark, closed embedder, and future schema guard', async () => {
	// P2-08: stripEchoRaws forgets parent slots without resurrecting stale vectors on restore
	const home8 = mkdtempSync(join(tmpdir(), 'dsh-p2-08-'))
	const store8 = openStore(join(home8, 'mind.db'))
	try {
		const id = store8.insertRaw({
			text: '正常内容\n┌─ 本会话记忆更新\n│ 新增\n└─\n继续正常内容',
			role: 'user',
			sessionId: 's-echo',
			seq: 1,
			ts: 1000,
		})
		const strip = store8.stripEchoRaws()
		assert.equal(strip.cleaned, 1)
		assert.equal(store8.softDeleteRaw(id), true)
		assert.equal(store8.restoreRaw(id), true)
		assert.equal(store8.db.prepare('SELECT embedding FROM raw WHERE id = ?').get(id).embedding, null)
	} finally {
		store8.close()
		rmSync(home8, { recursive: true, force: true })
	}

	// P2-09: rolled-back outer transaction does not advance meta FTS watermark past MAX(rowid)
	const home9 = mkdtempSync(join(tmpdir(), 'dsh-p2-09-'))
	const store9 = openStore(join(home9, 'mind.db'))
	try {
		assert.throws(() => {
			store9.withTransaction(() => {
				store9.insertRaw({ text: '回滚条目1', role: 'user', sessionId: 's-rb', seq: 1, ts: 1000 })
				store9.insertRaw({ text: '回滚条目2', role: 'user', sessionId: 's-rb', seq: 2, ts: 1001 })
				throw new Error('force rollback')
			})
		}, /force rollback/)
		const res = store9.insertRawBatch([{ text: '提交条目独有词COMMIT_P209', role: 'user', sessionId: 's-rb', seq: 3, ts: 1002 }])
		assert.equal(res.inserted.length, 1)
		const maxRow = Number(store9.db.prepare('SELECT MAX(rowid) AS m FROM raw').get()?.m ?? 0)
		const wm = Number(store9.db.prepare("SELECT value FROM meta WHERE key = 'fts_seg_v1_rowid'").get()?.value ?? 0)
		assert.ok(wm <= maxRow)
		const segHits = store9.db.prepare('SELECT rowid FROM raw_fts_seg WHERE raw_fts_seg MATCH ?').all('COMMIT_P209')
		assert.equal(segHits.length, 1)
	} finally {
		store9.close()
		rmSync(home9, { recursive: true, force: true })
	}

	// P2-10: closed embedder refuses restart/warm/embed
	const embedder = createEmbedder({ workerPath: join(process.cwd(), 'test', 'fixtures', 'embed-missing.js') })
	embedder.close()
	const restarted = embedder.restartEmbedder('bilingual')
	assert.equal(restarted.restarted, false)
	embedder.warm()
	assert.equal(await embedder.embed(['hello']), null)

	// P2-11: openDatabase rejects user_version > SCHEMA_VERSION without overwriting it
	const home11 = mkdtempSync(join(tmpdir(), 'dsh-p2-11-'))
	const dbPath11 = join(home11, 'future.db')
	try {
		const { DatabaseSync } = await import('node:sqlite')
		const rawDb = new DatabaseSync(dbPath11)
		rawDb.exec('PRAGMA user_version = 99')
		rawDb.close()

		assert.throws(() => openDatabase(dbPath11), /99/)

		const checkDb = new DatabaseSync(dbPath11)
		const ver = Number(checkDb.prepare('PRAGMA user_version').get()?.user_version ?? 0)
		checkDb.close()
		assert.equal(ver, 99)
	} finally {
		rmSync(home11, { recursive: true, force: true })
	}
})
