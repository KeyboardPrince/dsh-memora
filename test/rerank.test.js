import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { createTempMindEnv } from './helpers.js'
import { readPanelSettings, resetPanelSettingsCache, writePanelSettings } from '../src/panel-settings.js'
import {
	adjudicateProactiveWithRerank,
	collectWideRerankCandidates,
	formatCandidateForRerank,
	hasConflictingSubjectEntity,
} from '../src/proactive.js'
import { createReranker } from '../src/rerank.js'
import {
	DEFAULT_RERANK_MODEL_ID,
	RERANK_IDLE,
	RERANK_READY,
	RERANK_UNAVAILABLE,
	rerankProfileForPreset,
	stripTopicMarkdownForRerank,
} from '../src/rerank-protocol.js'
import { openStore } from '../src/store.js'

describe('rerank protocol & dual-channel adjudication', () => {
	it('exposes calibrated three-tier rerank profiles and strips topic Markdown cleanly', () => {
		assert.equal(DEFAULT_RERANK_MODEL_ID, 'asuka812378/bilingual-reranker-small-zh-en-v1')
		const r = rerankProfileForPreset('restrained')
		const b = rerankProfileForPreset('balanced')
		const a = rerankProfileForPreset('active')
		assert.ok(r.rescueTh > b.rescueTh && b.rescueTh > a.rescueTh)
		assert.equal(b.rescueTh, 0.5)
		assert.equal(b.keepTh, 0.5)
		assert.ok(r.strongLexKeepTh > b.strongLexKeepTh && b.strongLexKeepTh > a.strongLexKeepTh)
		assert.equal(b.strongLexKeepTh, 0.12)
		assert.equal(b.peerKeepRatio, 0.65)
		assert.equal(b.topGapAbstain, 0.08)
		assert.equal(b.pureSemanticMinSim, 0.54)
		assert.equal(b.pureSemanticCeil, 0.95)

		const stripped = stripTopicMarkdownForRerank('## 锁库排查\n- `busy_timeout`：**5000ms**\n- synchronous：NORMAL')
		assert.ok(!stripped.includes('##'))
		assert.ok(!stripped.includes('**'))
		assert.ok(!stripped.includes('`'))
		assert.ok(stripped.includes('busy_timeout') && stripped.includes('5000ms'))
	})

	it('adjudicateProactiveWithRerank falls back cleanly when CE scores are null', () => {
		const baseItems = [{ ref: 'fact:1', kind: 'fact', line: '[事实 1] Redis · TTL：900s', finalScore: 0.8 }]
		const out = adjudicateProactiveWithRerank({
			baseItems,
			wideCandidates: [],
			ceProbsByRef: null,
			recallPreset: 'balanced',
		})
		assert.deepEqual(out, baseItems)
	})

	it('adjudicateProactiveWithRerank vetoes low-CE false positives, preserves strong-lexical base hits, and rescues high-CE cross-lingual hits', () => {
		const baseFalse = { ref: 'fact:bad', kind: 'fact', line: '[事实 bad] Nginx · keepalive：65s', specificHits: 1, finalScore: 0.72 }
		const baseStrongLex = { ref: 'fact:lex', kind: 'fact', line: '[事实 lex] SQLite WAL · busy_timeout：5000ms', specificHits: 2, finalScore: 0.85 }
		const wideCrossLang = { ref: 'fact:xl', kind: 'fact', line: '[事实 xl] Redis · eviction：volatile-lru', specificHits: 0, vectorSim: 0.58 }
		const wideWeak = { ref: 'fact:weak', kind: 'fact', line: '[事实 weak] Kafka · retention：7 days', specificHits: 0, vectorSim: 0.52 }

		// Case 1: Base false positive vetoed (0.04 < 0.18 and sh=1), cross-lingual rescued (0.82 >= 0.50)
		const res1 = adjudicateProactiveWithRerank({
			baseItems: [baseFalse],
			wideCandidates: [wideCrossLang, wideWeak],
			ceProbsByRef: new Map([
				['fact:bad', 0.04],
				['fact:xl', 0.82],
				['fact:weak', 0.31],
			]),
			recallPreset: 'balanced',
		})
		assert.deepEqual(res1.map((x) => x.ref), ['fact:xl'])

		// Case 2: Strong lexical base hit (sh=2) exempted at ceProb=0.13 (>= strongLexKeepTh 0.12)
		const res2 = adjudicateProactiveWithRerank({
			baseItems: [baseStrongLex],
			wideCandidates: [],
			ceProbsByRef: new Map([['fact:lex', 0.13]]),
			recallPreset: 'balanced',
		})
		assert.deepEqual(res2.map((x) => x.ref), ['fact:lex'])

		// Case 3: Weak CE below the raised strong-lexical floor is no longer exempted
		const res3 = adjudicateProactiveWithRerank({
			baseItems: [baseStrongLex],
			wideCandidates: [],
			ceProbsByRef: new Map([['fact:lex', 0.09]]),
			recallPreset: 'balanced',
		})
		assert.deepEqual(res3, [])
	})

	it('adjudicateProactiveWithRerank drops low-relative peers and abstains on near-tie uncertain top scores', () => {
		// Same-slot competing peers (same subject and predicate); cross-intent non-competition is tested separately.
		const mk = (ref, specificHits, finalScore) => ({ ref, kind: 'fact', subjectText: 'SharedService', predicateText: 'timeout', fieldText: 'SharedService timeout', line: '[事实] SharedService · timeout：' + ref, specificHits, finalScore })
		// Top 0.84, peer 0.60 retained (>= 0.84*0.65=0.546), weak peer 0.50 dropped.
		const kept = adjudicateProactiveWithRerank({
			baseItems: [mk('fact:top', 2, 0.8), mk('fact:ok', 1, 0.55), mk('fact:low', 1, 0.5)],
			wideCandidates: [],
			ceProbsByRef: new Map([
				['fact:top', 0.84],
				['fact:ok', 0.6],
				['fact:low', 0.5],
			]),
			recallPreset: 'balanced',
		})
		assert.deepEqual(kept.map((x) => x.ref), ['fact:top', 'fact:ok'])

		// Near-tie top scores below decisive confidence (0.55 vs 0.52) abstain entirely.
		const abstained = adjudicateProactiveWithRerank({
			baseItems: [mk('fact:a', 1, 0.6), mk('fact:b', 1, 0.6)],
			wideCandidates: [],
			ceProbsByRef: new Map([
				['fact:a', 0.55],
				['fact:b', 0.52],
			]),
			recallPreset: 'balanced',
		})
		assert.deepEqual(abstained, [])

		// Near-tie but decisively high top scores stay retained.
		const confident = adjudicateProactiveWithRerank({
			baseItems: [mk('fact:a', 1, 0.6), mk('fact:b', 1, 0.6)],
			wideCandidates: [],
			ceProbsByRef: new Map([
				['fact:a', 0.93],
				['fact:b', 0.9],
			]),
			recallPreset: 'balanced',
		})
		assert.deepEqual(confident.map((x) => x.ref), ['fact:a', 'fact:b'])
	})

	it('adjudicateProactiveWithRerank drops candidates whose subject entity conflicts with the prompt entity', () => {
		// Direct guard checks: different named entities conflict; shared, absent, or Chinese-only entities pass.
		assert.equal(hasConflictingSubjectEntity('这个 CSS 布局在手机上错位了', '移动端 SDK · 最低版本：4.2.0'), true)
		assert.equal(hasConflictingSubjectEntity('Stripe webhook worker 的并发消费线程数配了几个？', 'Redis · max client connections：capped at 10000 concurrent sockets'), true)
		assert.equal(hasConflictingSubjectEntity('Stripe webhook worker 的并发消费线程数配了几个？', 'Stripe webhook worker · concurrency：8 threads'), false)
		assert.equal(hasConflictingSubjectEntity('Stripe webhook worker 的并发消费线程数配了几个？', '移动端 SDK · 最低版本：4.2.0'), true)
		assert.equal(hasConflictingSubjectEntity('请给这段代码补充中文注释', 'code-comment-style ## 注释约定 对外 SDK 文档用英文编写'), false)
		assert.equal(hasConflictingSubjectEntity('After how many minutes does an unacknowledged P0 alert escalate?', 'oncall-runbook On-Call Escalation - Primary responder acknowledges P1 pager alerts'), true)

		// Adjudicator drops a conflicting base item even above keepTh, and a conflicting wide rescue above rescueTh.
		const conflictBase = {
			ref: 'fact:base-conflict',
			kind: 'fact',
			line: '[事实 1] Redis · max client connections：capped at 10000 concurrent sockets',
			bestWindow: 'Stripe webhook worker 的并发消费线程数配了几个？',
			specificHits: 1,
			finalScore: 0.9,
		}
		assert.deepEqual(
			adjudicateProactiveWithRerank({ baseItems: [conflictBase], wideCandidates: [], ceProbsByRef: new Map([['fact:base-conflict', 0.85]]), recallPreset: 'balanced' }),
			[],
		)
		const conflictWide = {
			ref: 'fact:wide-conflict',
			kind: 'fact',
			line: '[事实 2] Redis · max client connections：capped at 10000 concurrent sockets',
			bestWindow: 'Stripe webhook worker 的并发消费线程数配了几个？',
			specificHits: 0,
			vectorSim: 0.56,
		}
		assert.deepEqual(
			adjudicateProactiveWithRerank({ baseItems: [], wideCandidates: [conflictWide], ceProbsByRef: new Map([['fact:wide-conflict', 0.68]]), recallPreset: 'balanced' }),
			[],
		)

		// Matching entity or missing bestWindow stays on the normal CE path.
		const matching = { ...conflictWide, ref: 'fact:match', line: '[事实 3] Stripe webhook worker · concurrency：8 threads' }
		const keptMatch = adjudicateProactiveWithRerank({ baseItems: [], wideCandidates: [matching], ceProbsByRef: new Map([['fact:match', 0.68]]), recallPreset: 'balanced' })
		assert.deepEqual(keptMatch.map((x) => x.ref), ['fact:match'])
		const noWindow = { ...conflictBase, ref: 'fact:no-window', bestWindow: undefined }
		const keptNoWindow = adjudicateProactiveWithRerank({ baseItems: [noWindow], wideCandidates: [], ceProbsByRef: new Map([['fact:no-window', 0.85]]), recallPreset: 'balanced' })
		assert.deepEqual(keptNoWindow.map((x) => x.ref), ['fact:no-window'])
	})

	it('adjudicateProactiveWithRerank requires near-certain CE for weak pure-semantic wide rescues', () => {
		const wide = { ref: 'fact:semantic', kind: 'fact', line: '[事实 1] Redis · max client connections：10000', specificHits: 0, vectorSim: 0.50 }
		const run = (prob, patch = {}) => adjudicateProactiveWithRerank({
			baseItems: [],
			wideCandidates: [{ ...wide, ...patch }],
			ceProbsByRef: new Map([['fact:semantic', prob]]),
			recallPreset: 'balanced',
		})
		assert.deepEqual(run(0.70), [], 'weak vector similarity + non-decisive CE is dropped')
		assert.deepEqual(run(0.96).map((x) => x.ref), ['fact:semantic'], 'near-certain CE still rescues')
		assert.deepEqual(run(0.70, { vectorSim: 0.56 }).map((x) => x.ref), ['fact:semantic'], 'adequate vector similarity keeps rescue')
		assert.deepEqual(run(0.70, { specificHits: 1 }).map((x) => x.ref), ['fact:semantic'], 'lexical evidence bypasses the pure-semantic guard')
	})

	it('collectWideRerankCandidates applies Phase 1 guards and formats clean rerankDoc', () => {
		const env = createTempMindEnv('dsh-rerank-wide-')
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
				object: '300ms',
				summary: 'PostgreSQL · slow query threshold：300ms',
			})
			store.upsertAuxEmbedding({ refType: 'fact', refId: String(fRedis.id), scopeKind: 'project', scopeKey: 'proj_a', embedding: new Float32Array([1, 0, 0, 0]), ts: Date.now() })
			store.upsertAuxEmbedding({ refType: 'fact', refId: String(fPg.id), scopeKind: 'project', scopeKey: 'proj_a', embedding: new Float32Array([0, 1, 0, 0]), ts: Date.now() })

			// Cross-lingual query -> picks Redis
			const cands = collectWideRerankCandidates({
				store,
				home: env.home,
				prompt: '会话缓存淘汰策略配了什么？',
				scope: { kind: 'project', key: 'proj_a' },
				queryVector: new Float32Array([1, 0, 0, 0]),
			})
			assert.equal(cands.length, 1)
			assert.equal(cands[0].ref, 'fact:' + fRedis.id)
			assert.ok(formatCandidateForRerank(cands[0]).includes('volatile-lru'))

			// Competitor query (Memcached) -> filtered out by Phase 1 guard
			const blockedComp = collectWideRerankCandidates({
				store,
				home: env.home,
				prompt: 'How do we configure eviction policy in Memcached?',
				scope: { kind: 'project', key: 'proj_a' },
				queryVector: new Float32Array([1, 0, 0, 0]),
			})
			assert.equal(blockedComp.length, 0)

			// Already-stated numeric query (300ms) -> filtered out by Phase 1 guard
			const blockedNum = collectWideRerankCandidates({
				store,
				home: env.home,
				prompt: 'PostgreSQL 慢查询阈值设 300ms 为什么还全表扫描？',
				scope: { kind: 'project', key: 'proj_a' },
				queryVector: new Float32Array([0, 1, 0, 0]),
			})
			assert.equal(blockedNum.length, 0)
		} finally {
			env.cleanup()
		}
	})

	it('createReranker supports lazy spawn, scoring, idle reclamation, and unavailable fallback via worker', async () => {
		const env = createTempMindEnv('dsh-rerank-worker-')
		try {
			const mockWorker = join(env.home, 'mock-rerank-worker.mjs')
			writeFileSync(
				mockWorker,
				[
					"import { createInterface } from 'node:readline'",
					"process.stdout.write(JSON.stringify({ type: 'loading' }) + '\\n')",
					"process.stdout.write(JSON.stringify({ type: 'ready' }) + '\\n')",
					"createInterface({ input: process.stdin }).on('line', (line) => {",
					'  const req = JSON.parse(line)',
					"  const probs = (req.pairs || []).map((p) => (String(p.doc).includes('hit') ? 0.91 : 0.04))",
					"  process.stdout.write(JSON.stringify({ id: req.id, probs }) + '\\n')",
					'})',
				].join('\n'),
				'utf8',
			)
			const rr = createReranker({ workerPath: mockWorker, cacheDir: join(env.home, 'models'), idleTimeoutMs: 120 })
			assert.equal(rr.status().state, RERANK_IDLE)
			const probs = await rr.scorePairs(
				[
					{ query: 'q', doc: 'this is a hit' },
					{ query: 'q', doc: 'unrelated' },
				],
				{ waitMs: 2000 },
			)
			assert.deepEqual(probs, [0.91, 0.04])
			assert.equal(rr.status().state, RERANK_READY)

			// Wait for idle reclamation
			await new Promise((r) => setTimeout(r, 260))
			assert.equal(rr.status().state, RERANK_IDLE)
			rr.close()

			// Unavailable worker degrades gracefully to null
			const badWorker = join(env.home, 'bad-rerank-worker.mjs')
			writeFileSync(badWorker, "process.stdout.write(JSON.stringify({ type: 'unavailable', reason: 'no onnx' }) + '\\n')", 'utf8')
			const rrBad = createReranker({ workerPath: badWorker, cacheDir: join(env.home, 'models') })
			const badRes = await rrBad.scorePairs([{ query: 'q', doc: 'd' }], { waitMs: 1000 })
			assert.equal(badRes, null)
			assert.equal(rrBad.status().state, RERANK_UNAVAILABLE)
			rrBad.close()

			// Crash mid-request must not crash host via unhandled stdin EPIPE
			const crashWorker = join(env.home, 'crash-rerank-worker.mjs')
			writeFileSync(
				crashWorker,
				[
					"import { createInterface } from 'node:readline'",
					"process.stdout.write(JSON.stringify({ type: 'ready' }) + '\\n')",
					"createInterface({ input: process.stdin }).on('line', () => { process.exit(1) })",
				].join('\n'),
				'utf8',
			)
			const rrCrash = createReranker({ workerPath: crashWorker, cacheDir: join(env.home, 'models') })
			const [c1, c2] = await Promise.all([
				rrCrash.scorePairs([{ query: 'q1', doc: 'd1' }], { waitMs: 1000 }),
				rrCrash.scorePairs([{ query: 'q2', doc: 'd2' }], { waitMs: 1000 }),
			])
			assert.equal(c1, null)
			assert.equal(c2, null)
			rrCrash.close()

			// Unavailable cooldown allows recovery after retryCooldownMs
			const flakyFlag = join(env.home, 'flaky-ok.flag')
			const flakyWorker = join(env.home, 'flaky-rerank-worker.mjs')
			writeFileSync(
				flakyWorker,
				[
					"import { existsSync, writeFileSync } from 'node:fs'",
					"import { createInterface } from 'node:readline'",
					`const flag = ${JSON.stringify(flakyFlag)}`,
					'if (!existsSync(flag)) {',
					"  writeFileSync(flag, '1')",
					"  process.stdout.write(JSON.stringify({ type: 'unavailable', reason: '429' }) + '\\n')",
					'} else {',
					"  process.stdout.write(JSON.stringify({ type: 'ready' }) + '\\n')",
					"  createInterface({ input: process.stdin }).on('line', (line) => {",
					'    const req = JSON.parse(line)',
					"    process.stdout.write(JSON.stringify({ id: req.id, probs: [0.88] }) + '\\n')",
					'  })',
					'}',
				].join('\n'),
				'utf8',
			)
			const rrFlaky = createReranker({ workerPath: flakyWorker, cacheDir: join(env.home, 'models'), retryCooldownMs: 60 })
			assert.equal(await rrFlaky.scorePairs([{ query: 'q', doc: 'd' }], { waitMs: 1000 }), null)
			assert.equal(rrFlaky.status().state, RERANK_UNAVAILABLE)
			await new Promise((r) => setTimeout(r, 90))
			assert.deepEqual(await rrFlaky.scorePairs([{ query: 'q', doc: 'd' }], { waitMs: 1500 }), [0.88])
			assert.equal(rrFlaky.status().state, RERANK_READY)
			rrFlaky.close()
		} finally {
			env.cleanup()
		}
	})

	it('panel-settings defaults proactiveRerankEnabled to true and persists updates', () => {
		const env = createTempMindEnv('dsh-rerank-settings-')
		try {
			resetPanelSettingsCache()
			const init = readPanelSettings(env.home)
			assert.equal(init.proactiveRerankEnabled, true)
			const updated = writePanelSettings({ proactiveRerankEnabled: false }, env.home)
			assert.equal(updated.proactiveRerankEnabled, false)
			resetPanelSettingsCache()
			assert.equal(readPanelSettings(env.home).proactiveRerankEnabled, false)
		} finally {
			env.cleanup()
		}
	})
})
