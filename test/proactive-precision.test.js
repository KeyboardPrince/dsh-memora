import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createTempMindEnv } from './helpers.js'
import { openStore } from '../src/store.js'
import { writeMuseFile, resolveTopicLocation } from '../src/muse-files.js'
import { createStandingSnapshotCache } from '../src/session-cache.js'
import { MUSE_MAINTAIN_NOTICE, museWorkspaceMemoryTool } from '../src/muse-tools.js'
import { createModelToolRegistrations } from '../src/host-tools.js'
import { createSessionBuffer } from '../src/ingest.js'
import {
	buildProactiveRecall,
	buildStandingFactKeys,
	canonicalFactKey,
	clipOneLine,
	deduplicateSemanticItems,
	focusExcerptOneLine,
	formatRecallInjection,
	hasConflictingTechEntity,
	hasUnmatchedConfigKey,
	isFactAlreadyStatedInPrompt,
	shouldProactiveRecall,
} from '../src/proactive.js'

describe('Task 1: calibrated retrieval signals and idByKey', () => {
	it('searchFacts exposes non-negative bm25Score from FTS5', () => {
		const env = createTempMindEnv('dsh-prec-t1-')
		const store = env.trackHandle(openStore(env.dbPath))
		try {
			store.upsertFact({
				scopeKind: 'project',
				scopeKey: 'proj_a',
				subject: 'SQLite WAL',
				predicate: 'lock_mitigation',
				object: 'busy_timeout 5000ms',
				summary: 'SQLite WAL 锁库缓解: 设置 busy_timeout 5000ms',
			})
			const hits = store.searchFacts({
				query: 'SQLite WAL 锁库',
				scope: { kind: 'project', key: 'proj_a' },
				limit: 5,
			})
			assert.equal(hits.length, 1)
			assert.equal(typeof hits[0].bm25Score, 'number')
			assert.ok(hits[0].bm25Score >= 0)
		} finally {
			env.cleanup()
		}
	})

	it('syncDocumentFacts returns idByKey mapping normalized subject+predicate to active fact IDs', () => {
		const env = createTempMindEnv('dsh-prec-t1c-')
		const store = env.trackHandle(openStore(env.dbPath))
		try {
			const res = store.syncDocumentFacts({
				scopeKind: 'project',
				scopeKey: 'proj_a',
				facts: [
					{ subject: 'TopicA', predicate: 'k1', object: 'v1' },
					{ subject: 'TopicB', predicate: 'k2', object: 'v2' },
				],
			})
			assert.equal(typeof res.idByKey['topica\0k1'], 'string')
			assert.equal(typeof res.idByKey['topicb\0k2'], 'string')
			assert.notEqual(res.idByKey['topica\0k1'], res.idByKey['topicb\0k2'])
		} finally {
			env.cleanup()
		}
	})

	it('searchAuxByVector computes query-level zScore and background stats in one pass', () => {
		const env = createTempMindEnv('dsh-prec-t1b-')
		const store = env.trackHandle(openStore(env.dbPath))
		try {
			for (let i = 0; i < 14; i += 1) {
				store.upsertAuxEmbedding({
					refType: 'fact',
					refId: 'f_bg_' + i,
					scopeKind: 'project',
					scopeKey: 'proj_a',
					embedding: new Float32Array([0.98, 0.1 + (i % 3) * 0.01, 0, 0]),
					textHash: 'h_' + i,
				})
			}
			store.upsertAuxEmbedding({
				refType: 'fact',
				refId: 'f_target',
				scopeKind: 'project',
				scopeKey: 'proj_a',
				embedding: new Float32Array([0.1, 0.99, 0, 0]),
				textHash: 'h_target',
			})
			const hits = store.searchAuxByVector({
				vector: new Float32Array([0.1, 0.99, 0, 0]),
				scope: { kind: 'project', key: 'proj_a' },
				refTypes: ['fact'],
				limit: 5,
				minScore: 0.1,
			})
			assert.equal(hits[0].refId, 'f_target')
			assert.equal(hits[0].corpusSize, 15)
			assert.ok(hits[0].zScore >= 2.5, `expected spike zScore >= 2.5, got ${hits[0].zScore}`)
			assert.ok(hits[0].bgMean < 0.35)
		} finally {
			env.cleanup()
		}
	})
})

describe('Task 2: code-stripped gating and solvable excerpt clipping', () => {
	it('shouldProactiveRecall strips code blocks before gating and rejects generic low-density prompts', () => {
		assert.equal(shouldProactiveRecall('审查一下V2版本'), false)
		assert.equal(shouldProactiveRecall('帮我改一下这个文件'), false)
		assert.equal(shouldProactiveRecall('为什么这个测试失败'), false)
		assert.equal(shouldProactiveRecall('看一下\n```js\nconst history = loadHistory()\n```'), false)
		assert.equal(shouldProactiveRecall('上次那个锁库问题怎么修的'), true)
		assert.equal(shouldProactiveRecall('检查 src/proactive.js 的阈值'), true)
		assert.equal(shouldProactiveRecall('SQLITE_BUSY 锁库怎么排查'), true)
	})

	it('focusExcerptOneLine preserves long matched identifier without splitting ASCII tokens', () => {
		const text = '合并 SQL 的 WHERE id = ? 建议补上 deleted_at_timestamp_ms IS NULL AND retired_at_timestamp_ms IS NULL'
		const out = focusExcerptOneLine(text, ['retired_at_timestamp_ms'], 48)
		assert.ok(Array.from(out).length <= 48, `length ${Array.from(out).length} > 48: ${out}`)
		assert.ok(out.includes('retired_at_timestamp_ms'), `missing full ident in: ${out}`)
		const body = out.replace(/^…/, '').replace(/…$/, '')
		if (out.startsWith('…')) {
			const rawIdx = text.indexOf(body)
			if (rawIdx > 0) {
				assert.ok(!/[A-Za-z0-9_./:-]/.test(text[rawIdx - 1]) || !/[A-Za-z0-9_./:-]/.test(body[0]), `split start: ${out}`)
			}
		}
		if (out.endsWith('…')) {
			const rawIdx = text.indexOf(body)
			if (rawIdx >= 0 && rawIdx + body.length < text.length) {
				assert.ok(!/[A-Za-z0-9_./:-]/.test(text[rawIdx + body.length]) || !/[A-Za-z0-9_./:-]/.test(body.at(-1)), `split end: ${out}`)
			}
		}
	})

	it('focusExcerptOneLine keeps normal backtick span balanced and intact', () => {
		const out = focusExcerptOneLine('配置项 `busy_timeout_ms = 5000` 用于防止并发锁库', ['并发锁库'], 36)
		assert.ok(Array.from(out).length <= 36, `length ${Array.from(out).length} > 36: ${out}`)
		assert.equal((out.match(/`/g) ?? []).length % 2, 0, `unbalanced backticks in: ${out}`)
	})

	it('focusExcerptOneLine collapses oversized non-matched backtick span', () => {
		const out = focusExcerptOneLine('`' + 'a'.repeat(80) + '` 设置 busy_timeout 防止并发锁库', ['并发锁库'], 40)
		assert.ok(out.includes('[代码片段略]'), `expected placeholder in: ${out}`)
		assert.ok(out.includes('并发锁库'), `expected match in: ${out}`)
		assert.equal((out.match(/`/g) ?? []).length % 2, 0, `unbalanced backticks in: ${out}`)
		assert.ok(Array.from(out).length <= 40, `length ${Array.from(out).length} > 40: ${out}`)
	})

	it('clipOneLine collapses oversized sole backtick span', () => {
		const out = clipOneLine('`' + 'x'.repeat(120) + '`', 40)
		assert.equal(out, '[代码片段略]')
		assert.ok(Array.from(out).length <= 40)
	})

	it('focusExcerptOneLine collapses oversized matched backtick span without unbalanced backticks', () => {
		const out = focusExcerptOneLine('前缀说明 `' + 'foo_bar_'.repeat(10) + 'target_token` 后续上下文', ['target_token'], 40)
		assert.ok(out.includes('[代码片段略]'), `expected placeholder in: ${out}`)
		assert.equal((out.match(/`/g) ?? []).length % 2, 0, `unbalanced backticks in: ${out}`)
		assert.ok(Array.from(out).length <= 40, `length ${Array.from(out).length} > 40: ${out}`)
	})
})

describe('Task 3: semantic-only proactive recall, cross-corpus scoring, L1 & L0/delta dedup', () => {
	it('never invokes any episodic search method across normal and explicit recall prompts', () => {
		const env = createTempMindEnv('dsh-prec-t3-ep-')
		const store = env.trackHandle(openStore(env.dbPath))
		const calls = { rawVec: 0, rawMulti: 0, rawSeg: 0, digest: 0 }
		const wrapped = Object.create(store)
		wrapped.searchRawByVector = () => { calls.rawVec += 1; return [] }
		wrapped.searchRawByVectorMulti = () => { calls.rawMulti += 1; return [] }
		wrapped.searchRawSegmented = () => { calls.rawSeg += 1; return { andHits: [], quorumHits: [], orHits: [] } }
		wrapped.searchToolDigests = () => { calls.digest += 1; return [] }
		try {
			buildProactiveRecall({
				store: wrapped,
				home: env.home,
				prompt: 'SQLite WAL busy_timeout 设置是多少',
				scope: { kind: 'project', key: 'proj_a' },
				queryVector: new Float32Array([1, 0, 0, 0]),
			})
			buildProactiveRecall({
				store: wrapped,
				home: env.home,
				prompt: '上次那个锁库问题怎么修的',
				scope: { kind: 'project', key: 'proj_a' },
				queryVector: new Float32Array([1, 0, 0, 0]),
			})
			assert.deepEqual(calls, { rawVec: 0, rawMulti: 0, rawSeg: 0, digest: 0 })
		} finally {
			env.cleanup()
		}
	})

	it('unified evidence gate rejects low-zScore clusters even on explicit recall prompts', () => {
		const env = createTempMindEnv('dsh-prec-t3-gate-')
		const store = env.trackHandle(openStore(env.dbPath))
		try {
			for (let i = 0; i < 15; i += 1) {
				const f = store.upsertFact({
					scopeKind: 'project',
					scopeKey: 'proj_a',
					subject: '无关主题' + i,
					predicate: '属性' + i,
					object: '数值' + i,
					summary: '无关主题' + i + ' · 属性' + i + '：数值' + i,
				})
				store.upsertAuxEmbedding({
					refType: 'fact',
					refId: f.id,
					scopeKind: 'project',
					scopeKey: 'proj_a',
					embedding: new Float32Array([0.60, 0.80, 0, 0]),
					textHash: 'h_' + i,
				})
			}
			const res = buildProactiveRecall({
				store,
				home: env.home,
				prompt: '上次提到的配置是什么',
				scope: { kind: 'project', key: 'proj_a' },
				queryVector: new Float32Array([1, 0, 0, 0]),
			})
			assert.equal(res.items.length, 0)
		} finally {
			env.cleanup()
		}
	})

	it('tiny-corpus BM25 (~2.7e-6) does not block a 100% specific-term match', () => {
		const env = createTempMindEnv('dsh-prec-t3-bm25-')
		const store = env.trackHandle(openStore(env.dbPath))
		try {
			const f1 = store.upsertFact({
				scopeKind: 'project',
				scopeKey: 'proj_a',
				subject: 'SQLite WAL',
				predicate: 'busy_timeout',
				object: '5000ms',
				summary: 'SQLite WAL · busy_timeout：5000ms',
			})
			const wrapped = Object.create(store)
			wrapped.searchFacts = () => [{
				id: f1.id,
				scopeKind: 'project',
				scopeKey: 'proj_a',
				subject: 'SQLite WAL',
				predicate: 'busy_timeout',
				object: '5000ms',
				summary: 'SQLite WAL · busy_timeout：5000ms',
				validFrom: Date.now(),
				bm25Score: 2.7e-6,
			}]
			const res = buildProactiveRecall({
				store: wrapped,
				home: env.home,
				prompt: 'SQLite WAL 多少',
				scope: { kind: 'project', key: 'proj_a' },
			})
			assert.equal(res.items.length, 1)
			assert.equal(res.items[0].ref, 'fact:' + f1.id)
			assert.ok(res.items[0].lexScore >= 0.85, `expected lexScore >= 0.85, got ${res.items[0].lexScore}`)
		} finally {
			env.cleanup()
		}
	})

	it('topic generic-term immunity rejects topics matching only generic words', () => {
		const env = createTempMindEnv('dsh-prec-t3-gen-')
		const store = env.trackHandle(openStore(env.dbPath))
		try {
			const loc = resolveTopicLocation(env.home, { scopeKey: 'proj_a', topic: 'generic-doc' })
			writeMuseFile(loc.path, '## 审查\n- 版本：文件调整检查')
			const res = buildProactiveRecall({
				store,
				home: env.home,
				prompt: '审查 SQLite 锁库 版本 文件',
				scope: { kind: 'project', key: 'proj_a' },
			})
			assert.equal(res.items.length, 0)
		} finally {
			env.cleanup()
		}
	})

	it('deduplicateSemanticItems enforces output-grounded L1 clustering and truncation boundary', () => {
		const keyA = canonicalFactKey({ subject: 'sqlite-wal', predicate: 'busy_timeout', object: '5000ms' })
		const keyB = canonicalFactKey({ subject: 'sqlite-wal', predicate: 'wal_autocheckpoint', object: '1000' })
		const singleRes = deduplicateSemanticItems([
			{ ref: 'fact:1', kind: 'fact', factKey: keyA, evidenceScore: 0.88, finalScore: 0.90, line: '[事实 1] sqlite-wal · busy_timeout：5000ms' },
			{ ref: 'topic:workspace:sqlite-wal', kind: 'topic', topic: 'sqlite-wal', rawText: '## sqlite-wal\n- busy_timeout：5000ms', line: '[专题:sqlite-wal] busy_timeout：5000ms', evidenceScore: 0.84, finalScore: 0.86 },
		])
		assert.equal(singleRes.length, 1)
		assert.equal(singleRes[0].ref, 'fact:1')

		const multiRes = deduplicateSemanticItems([
			{ ref: 'fact:1', kind: 'fact', factKey: keyA, evidenceScore: 0.88, finalScore: 0.90, line: '[事实 1] sqlite-wal · busy_timeout：5000ms' },
			{ ref: 'topic:workspace:sqlite-wal', kind: 'topic', topic: 'sqlite-wal', rawText: '## sqlite-wal\n- busy_timeout：5000ms\n- wal_autocheckpoint：1000', line: '[专题:sqlite-wal] busy_timeout：5000ms wal_autocheckpoint：1000', evidenceScore: 0.85, finalScore: 0.86 },
		])
		assert.equal(multiRes.length, 1)
		assert.equal(multiRes[0].ref, 'topic:workspace:sqlite-wal')
		assert.ok(multiRes[0].line.includes('wal_autocheckpoint') && multiRes[0].line.includes('1000'))

		const truncRes = deduplicateSemanticItems([
			{ ref: 'fact:1', kind: 'fact', factKey: keyA, evidenceScore: 0.88, finalScore: 0.90, line: '[事实 1] sqlite-wal · busy_timeout：5000ms' },
			{ ref: 'fact:2', kind: 'fact', factKey: keyB, evidenceScore: 0.80, finalScore: 0.81, line: '[事实 2] sqlite-wal · wal_autocheckpoint：1000' },
			{ ref: 'topic:workspace:sqlite-wal', kind: 'topic', topic: 'sqlite-wal', rawText: '## sqlite-wal\n- busy_timeout：5000ms\n- wal_autocheckpoint：1000', line: '[专题:sqlite-wal] busy_timeout：5000ms wal_autocheckpoint：…', evidenceScore: 0.85, finalScore: 0.86 },
		])
		assert.deepEqual(truncRes.map((i) => i.ref), ['fact:1', 'fact:2'])
	})

	it('pure-evidence margin abstention rejects flat clusters regardless of recency/scope multipliers', () => {
		const env = createTempMindEnv('dsh-prec-t3-margin-')
		const store = env.trackHandle(openStore(env.dbPath))
		try {
			const nowMs = Date.now()
			const rows = []
			for (let i = 0; i < 4; i += 1) {
				rows.push({
					id: 'fm_' + i,
					scopeKind: i === 0 ? 'project' : 'person',
					scopeKey: i === 0 ? 'proj_a' : 'person',
					subject: '缓存策略' + i,
					predicate: '阈值',
					object: String(100 + i),
					summary: '缓存策略' + i + ' · 阈值：' + (100 + i),
					validFrom: i === 0 ? nowMs : nowMs - 90 * 86_400_000,
				})
			}
			const wrapped = Object.create(store)
			wrapped.searchFacts = () => []
			wrapped.searchAuxByVector = () => rows.map((r, i) => ({
				refType: 'fact',
				refId: r.id,
				scopeKind: r.scopeKind,
				scopeKey: r.scopeKey,
				similarity: 0.65 - i * 0.01,
				corpusSize: 20,
				zScore: 2.0,
				ts: r.validFrom,
			}))
			for (const r of rows) {
				store.db.prepare(
					'INSERT INTO mem_fact (id, scope_kind, scope_key, subject, predicate, object, summary, event_ts, valid_from, valid_to, confidence, pinned) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 1.0, 0)',
				).run(r.id, r.scopeKind, r.scopeKey, r.subject, r.predicate, r.object, r.summary, r.validFrom, r.validFrom)
			}
			const res = buildProactiveRecall({
				store: wrapped,
				home: env.home,
				prompt: '排查一下部署异常原因',
				scope: { kind: 'project', key: 'proj_a' },
				queryVector: new Float32Array([1, 0, 0, 0]),
				now: nowMs,
			})
			assert.equal(res.items.length, 0)
		} finally {
			env.cleanup()
		}
	})

	it('standingSnapshots.resolve emits structured visibleDeltaFacts honoring MAX_DELTA_CHARS clipping', () => {
		const cache = createStandingSnapshotCache()
		const snap1 = cache.resolve('s1', {
			standingText: '## 服务配置\n- 地址：localhost',
			globalMemory: '## 服务配置\n- 地址：localhost',
			workspaceMemory: '',
		})
		assert.equal(snap1.changed, false)
		const snap2 = cache.resolve('s1', {
			standingText: '## 服务配置\n- 地址：localhost\n- 端口：8080',
			globalMemory: '## 服务配置\n- 地址：localhost\n- 端口：8080',
			workspaceMemory: '',
		})
		assert.equal(snap2.changed, true)
		assert.ok(Array.isArray(snap2.visibleDeltaFacts))
		assert.ok(snap2.visibleDeltaFacts.some((f) => f.subject === '服务配置' && f.predicate === '端口' && f.object === '8080'))
		const keys = buildStandingFactKeys(snap2.standing, snap2.visibleDeltaFacts)
		assert.ok(keys.has(canonicalFactKey({ subject: '服务配置', predicate: '端口', object: '8080' })))
		assert.ok(keys.has(canonicalFactKey({ subject: '服务配置', predicate: '地址', object: 'localhost' })))

		const bigPad = '说明'.repeat(550)
		const snap3 = cache.resolve('s1', {
			standingText: '## 服务配置\n- 地址：localhost\n- 早期项：old_val\n- 说明：' + bigPad,
			globalMemory: '## 服务配置\n- 地址：localhost\n- 早期项：old_val\n- 说明：' + bigPad,
			workspaceMemory: '',
		})
		assert.ok(!snap3.visibleDeltaFacts.some((f) => f.predicate === '早期项'))
	})
})

describe('Task 4: file-scoped writtenFactIds and same-session semantic suppression', () => {
	it('runMemoryFileTool returns only written file fact IDs even when sibling topic has unsynced edits on disk', () => {
		const env = createTempMindEnv('dsh-prec-t4-ws-')
		const store = env.trackHandle(openStore(env.dbPath))
		try {
			const scopeKey = 'proj_t4'
			const locA = resolveTopicLocation(env.home, { scopeKey, topic: 'sqlite-wal' })
			const locB = resolveTopicLocation(env.home, { scopeKey, topic: 'deploy-steps' })
			writeMuseFile(locA.path, '## sqlite-wal\n- busy_timeout：3000ms')
			writeMuseFile(locB.path, '## deploy-steps\n- 部署策略：手动发布')
			// Simulate unsynced external edit in sibling topic B.
			writeMuseFile(locB.path, '## deploy-steps\n- 部署策略：蓝绿发布\n- 回滚窗口：15分钟')

			const buffer = createSessionBuffer()
			const sessionId = 'session_1'
			const turnId = buffer.beginTurn(sessionId, 't_1')
			const regs = createModelToolRegistrations({
				defineTool: (def) => def,
				memoryEnabled: () => true,
				projectRootForSession: () => env.workspaceRoot,
				getStore: () => store,
				onSemanticWrite: (sid, refs) => {
					buffer.markInjectedRefs(sid, refs, buffer.turnId(sid) || 'write_fallback')
				},
			})
			const wsWriteTool = regs.find(([name]) => name === 'mind_project_note_write')[1]({
				register: (def) => def,
			})
			// Ensure we use the same scopeKey helper as host-tools by testing museWorkspaceMemoryTool directly too:
			const res = museWorkspaceMemoryTool(
				env.home,
				{ projectRoot: env.workspaceRoot, scopeKey },
				{ topic: 'sqlite-wal', text: '## sqlite-wal\n- busy_timeout：5000ms' },
				{ store },
			)
			assert.equal(res.ok, true)
			assert.equal(res.wrote, true)
			assert.ok(Array.isArray(res.writtenFactIds) && res.writtenFactIds.length === 1)

			const allFacts = store.db
				.prepare('SELECT id, subject, predicate, object FROM mem_fact WHERE scope_kind = ? AND scope_key = ? AND valid_to IS NULL')
				.all('project', scopeKey)
			const factA = allFacts.find((f) => f.predicate === 'busy_timeout' && f.object === '5000ms')
			const factB = allFacts.find((f) => f.predicate === '回滚窗口' && f.object === '15分钟')
			assert.ok(factA, 'expected updated fact A in DB')
			assert.ok(factB, 'expected synced sibling fact B in DB')
			assert.deepEqual(res.writtenFactIds, [factA.id])
			assert.ok(!res.writtenFactIds.includes(factB.id))

			// Simulate host-tools onSemanticWrite suppression for topic A + factA.
			buffer.markInjectedRefs(sessionId, ['topic:workspace:sqlite-wal', 'fact:' + factA.id], turnId)

			const nextTurnSameSession = buildProactiveRecall({
				store,
				home: env.home,
				prompt: 'SQLite WAL busy_timeout 设置是多少',
				scope: { kind: 'project', key: scopeKey },
				buffer,
				sessionId,
				turnId: buffer.beginTurn(sessionId, 't_2'),
			})
			assert.equal(nextTurnSameSession.items.length, 0)

			const siblingSameSession = buildProactiveRecall({
				store,
				home: env.home,
				prompt: 'deploy-steps 回滚窗口 多久',
				scope: { kind: 'project', key: scopeKey },
				buffer,
				sessionId,
				turnId: buffer.turnId(sessionId),
			})
			assert.ok(siblingSameSession.items.length >= 1)
			assert.ok(siblingSameSession.refs.some((r) => r === 'topic:workspace:deploy-steps' || r === 'fact:' + factB.id))

			const freshSession = buildProactiveRecall({
				store,
				home: env.home,
				prompt: 'SQLite WAL busy_timeout 设置是多少',
				scope: { kind: 'project', key: scopeKey },
				buffer,
				sessionId: 'session_2',
				turnId: buffer.beginTurn('session_2', 't_1'),
			})
			assert.ok(freshSession.items.length >= 1)
			assert.ok(freshSession.refs.some((r) => r === 'topic:workspace:sqlite-wal' || r === 'fact:' + factA.id))
			assert.ok(wsWriteTool)
		} finally {
			env.cleanup()
		}
	})
})

describe('Scope isolation: omitted scope must stay person-only', () => {
	it('never leaks project facts or topic vectors when scope is undefined', () => {
		const env = createTempMindEnv('dsh-prec-scope-')
		const store = env.trackHandle(openStore(env.dbPath))
		try {
			const person = store.upsertFact({
				scopeKind: 'person',
				scopeKey: '',
				subject: 'scopeleak person',
				predicate: 'owner',
				object: 'person only',
			})
			const projectA = store.upsertFact({
				scopeKind: 'project',
				scopeKey: 'proj_a',
				subject: 'scopeleak project a',
				predicate: 'owner',
				object: 'project A only',
			})
			const projectB = store.upsertFact({
				scopeKind: 'project',
				scopeKey: 'proj_b',
				subject: 'scopeleak project b',
				predicate: 'owner',
				object: 'project B only',
			})
			for (const [fact, scopeKind, scopeKey] of [
				[person, 'person', ''],
				[projectA, 'project', 'proj_a'],
				[projectB, 'project', 'proj_b'],
			]) {
				store.upsertAuxEmbedding({
					refType: 'fact',
					refId: fact.id,
					scopeKind,
					scopeKey,
					embedding: new Float32Array([1, 0, 0, 0]),
					textHash: 'scopeleak-' + fact.id,
				})
			}

			const keywordHits = store.searchFacts({ query: 'scopeleak', limit: 10 })
			assert.deepEqual(keywordHits.map((hit) => hit.id), [person.id])
			const unknownScopeHits = store.searchFacts({
				query: 'scopeleak',
				scope: { kind: 'unknown', key: 'bad' },
				limit: 10,
			})
			assert.deepEqual(unknownScopeHits.map((hit) => hit.id), [person.id])
			const allFactHits = store.searchFacts({
				query: 'scopeleak',
				scope: { kind: 'all', key: '' },
				limit: 10,
			})
			assert.deepEqual(
				new Set(allFactHits.map((hit) => hit.id)),
				new Set([person.id, projectA.id, projectB.id]),
			)

			const vectorHits = store.searchAuxByVector({
				vector: new Float32Array([1, 0, 0, 0]),
				refTypes: ['fact'],
				limit: 10,
			})
			assert.deepEqual(vectorHits.map((hit) => hit.refId), [person.id])
			const unknownScopeVectors = store.searchAuxByVector({
				vector: new Float32Array([1, 0, 0, 0]),
				scope: { kind: 'unknown', key: 'bad' },
				refTypes: ['fact'],
				limit: 10,
			})
			assert.deepEqual(unknownScopeVectors.map((hit) => hit.refId), [person.id])
			const allVectorHits = store.searchAuxByVector({
				vector: new Float32Array([1, 0, 0, 0]),
				scope: { kind: 'all', key: '' },
				refTypes: ['fact'],
				limit: 10,
			})
			assert.deepEqual(
				new Set(allVectorHits.map((hit) => hit.refId)),
				new Set([person.id, projectA.id, projectB.id]),
			)

			const allListed = store.listFacts({
				query: 'scopeleak',
				scope: { kind: 'all', key: '' },
				limit: 10,
			})
			assert.deepEqual(
				new Set(allListed.rows.map((hit) => hit.id)),
				new Set([person.id, projectA.id, projectB.id]),
			)
			const implicitAllListed = store.listFacts({ query: 'scopeleak', limit: 10 })
			assert.deepEqual(
				new Set(implicitAllListed.rows.map((hit) => hit.id)),
				new Set([person.id, projectA.id, projectB.id]),
			)

			const recalled = buildProactiveRecall({
				store,
				home: env.home,
				prompt: '检查 scopeleak 配置参数',
				queryVector: new Float32Array([1, 0, 0, 0]),
				now: 1000,
			})
			assert.ok(recalled.refs.includes('fact:' + person.id))
			assert.ok(!recalled.refs.includes('fact:' + projectA.id))
			assert.ok(!recalled.refs.includes('fact:' + projectB.id))
		} finally {
			env.cleanup()
		}
	})
})

describe('Task 5: progressive-disclosure prompt and tool descriptions', () => {
	it('aligns MUSE_MAINTAIN_NOTICE, mind_memory_search, and formatRecallInjection to semantic-only pre-recall', () => {
		assert.ok(MUSE_MAINTAIN_NOTICE.includes('自动预召回仅含高置信度事实与专题'))
		assert.ok(MUSE_MAINTAIN_NOTICE.includes('不含对话原话与工程流水'))
		assert.ok(MUSE_MAINTAIN_NOTICE.includes('mind_memory_search'))

		const regs = createModelToolRegistrations({
			defineTool: (def) => def,
			memoryEnabled: () => true,
			projectRootForSession: () => null,
			getStore: () => null,
		})
		const searchTool = regs.find(([name]) => name === 'mind_memory_search')[1]({ register: (def) => def })
		assert.ok(searchTool.description.includes('自动预召回不含历史对话原话与工程流水'))

		const msgBlock = formatRecallInjection({ items: ['[事实 1] SQLite WAL · busy_timeout：5000ms'], mode: 'message' })
		const sysBlock = formatRecallInjection({ items: ['[事实 1] SQLite WAL · busy_timeout：5000ms'], mode: 'systemPrompt' })
		assert.ok(msgBlock.includes('仅含事实/专题；查历史原话与工程记录请调 mind_memory_search'))
		assert.ok(sysBlock.includes('仅含事实/专题；查历史原话与工程记录请调 mind_memory_search'))
	})
})

describe('Task 6: numeric redundancy suppression and competitor entity guards', () => {
	it('isFactAlreadyStatedInPrompt suppresses already-stated numeric+unit values across ZH/EN units but preserves confirmation questions', () => {
		assert.equal(isFactAlreadyStatedInPrompt('PostgreSQL 慢查询阈值设 300ms 打出来全是全表扫描，怎么建索引？', '300ms via log_min_duration_statement'), true)
		assert.equal(isFactAlreadyStatedInPrompt('上次定过 Kafka order topic 保留 7 天，为什么磁盘还是满了？', '7 days with snappy compression'), true)
		assert.equal(isFactAlreadyStatedInPrompt('Redis 淘汰策略已经配成 volatile-lru 了，为什么内存还是爆了？', 'volatile-lru with 2GB cap'), true)
		assert.equal(isFactAlreadyStatedInPrompt('我们 PostgreSQL 慢查询阈值是不是 300ms？', '300ms via log_min_duration_statement'), false)
		assert.equal(isFactAlreadyStatedInPrompt('PostgreSQL 慢查询阈值配了多少毫秒？', '300ms via log_min_duration_statement'), false)
		assert.equal(isFactAlreadyStatedInPrompt('Nginx 配了 25MB 上传上限，为什么传 10MB 报 413？', '25MB via client_max_body_size'), true)
	})

	it('hasConflictingTechEntity blocks peer competitor queries and explicit contrast questions without harming normal queries', () => {
		assert.equal(hasConflictingTechEntity('How do we configure eviction policy in Memcached?', 'Redis eviction policy volatile-lru'), true)
		assert.equal(hasConflictingTechEntity('How do we configure eviction policy in Memcached instead of Redis?', 'Redis eviction policy volatile-lru'), true)
		assert.equal(hasConflictingTechEntity('Pulumi 和 Terraform 相比状态锁有什么区别？', 'Terraform backend state lock DynamoDB'), true)
		assert.equal(hasConflictingTechEntity('RabbitMQ 死信队列保留时间怎么配？', 'Kafka order topic retention 7 days'), true)
		assert.equal(hasConflictingTechEntity('What eviction policy is configured on our Redis session nodes?', 'Redis eviction policy volatile-lru'), false)
		assert.equal(hasConflictingTechEntity('How does Nginx keep idle upstream connections alive?', 'Nginx upstream keepalive 65s'), false)
	})

	it('hasUnmatchedConfigKey drops candidates that never mention the explicit config key named in the prompt', () => {
		assert.equal(hasUnmatchedConfigKey('Nginx 的 client_body_timeout 超时时间配了多少秒？', 'Nginx upload body limit 25MB via client_max_body_size'), true)
		assert.equal(hasUnmatchedConfigKey('Nginx 的 client_body_timeout 超时时间配了多少秒？', 'Nginx client_body_timeout 60s'), false)
		assert.equal(hasUnmatchedConfigKey('Kafka max.message.bytes 配了多少？', 'Kafka consumer poll batch 250 records'), true)
		assert.equal(hasUnmatchedConfigKey('Kafka max.message.bytes 配了多少？', 'Kafka max.message.bytes=1048576'), false)
		// Natural hyphenated prose and method calls are not config keys.
		assert.equal(hasUnmatchedConfigKey('How many days of WAL for Postgres point-in-time recovery?', 'WAL archive retention 14 days'), false)
		assert.equal(hasUnmatchedConfigKey('I call client.charge(req) in the wrapper', 'gRPC billing service deadline 3s'), false)
	})

	it('buildProactiveRecall applies both guards end-to-end on stored facts', () => {
		const env = createTempMindEnv('dsh-prec-t6-guards-')
		const store = env.trackHandle(openStore(env.dbPath))
		try {
			const fRedis = store.upsertFact({
				scopeKind: 'project',
				scopeKey: 'proj_a',
				subject: 'Redis',
				predicate: 'eviction policy',
				object: 'volatile-lru with 2GB cap',
				summary: 'Redis · eviction policy：volatile-lru with 2GB cap',
			})
			const fPg = store.upsertFact({
				scopeKind: 'project',
				scopeKey: 'proj_a',
				subject: 'PostgreSQL',
				predicate: 'slow query threshold',
				object: '300ms via log_min_duration_statement',
				summary: 'PostgreSQL · slow query threshold：300ms via log_min_duration_statement',
			})
			store.upsertAuxEmbedding({ refType: 'fact', refId: String(fRedis.id), scopeKind: 'project', scopeKey: 'proj_a', embedding: new Float32Array([1, 0, 0, 0]), ts: Date.now() })
			store.upsertAuxEmbedding({ refType: 'fact', refId: String(fPg.id), scopeKind: 'project', scopeKey: 'proj_a', embedding: new Float32Array([0, 1, 0, 0]), ts: Date.now() })

			// Already stated 300ms -> suppressed
			const r1 = buildProactiveRecall({
				store,
				home: env.home,
				prompt: 'PostgreSQL 慢查询阈值设 300ms 为什么还是全表扫描？',
				scope: { kind: 'project', key: 'proj_a' },
				queryVector: new Float32Array([0, 1, 0, 0]),
			})
			assert.equal(r1.refs.length, 0)

			// Asking Memcached instead of Redis -> suppressed
			const r2 = buildProactiveRecall({
				store,
				home: env.home,
				prompt: 'How do we configure eviction policy in Memcached instead of Redis?',
				scope: { kind: 'project', key: 'proj_a' },
				queryVector: new Float32Array([1, 0, 0, 0]),
			})
			assert.equal(r2.refs.length, 0)

			// Normal query for Redis eviction policy -> still recalled!
			const r3 = buildProactiveRecall({
				store,
				home: env.home,
				prompt: 'What eviction policy is configured on our Redis nodes?',
				scope: { kind: 'project', key: 'proj_a' },
				queryVector: new Float32Array([1, 0, 0, 0]),
			})
			assert.ok(r3.refs.includes('fact:' + fRedis.id))
		} finally {
			env.cleanup()
		}
	})
})
