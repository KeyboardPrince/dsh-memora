import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
	adjudicateProactiveWithRerank,
	areCompetingCandidates,
	aggregateRerankPairProbs,
	buildRerankQueryVariants,
	buildRerankScoringPlan,
	collectWideRerankCandidates,
	focusRerankSnippet,
	packProactiveItems,
	rerankCandidateKey,
} from '../src/proactive.js'
import { collectProactiveRerankCandidates } from '../src/rerank-pipeline.js'
import { DEFAULT_RERANK_WARM_WAIT_MS, rerankProfileForPreset } from '../src/rerank-protocol.js'
import { buildTopicAuxChunks, resolveTopicLocation, writeMuseFile } from '../src/muse-files.js'
import { openStore } from '../src/store.js'
import { createTempMindEnv } from './helpers.js'

describe('rerank structural pool & competing-cluster adjudication', () => {
	it('raises scoring pool size and warm wait budget consistently across presets', () => {
		assert.equal(rerankProfileForPreset('balanced').maxPairs, 24)
		assert.equal(rerankProfileForPreset('active').maxPairs, 24)
		assert.equal(rerankProfileForPreset('restrained').maxPairs, 16)
		assert.ok(DEFAULT_RERANK_WARM_WAIT_MS >= 300)
	})

	it('buildRerankScoringPlan interleaves base and wide without starving wide behind long base lists', () => {
		const baseItems = Array.from({ length: 10 }, (_, i) => ({ ref: 'fact:b' + i, kind: 'fact', line: 'base ' + i, finalScore: 1 - i * 0.01 }))
		const wideCandidates = Array.from({ length: 10 }, (_, i) => ({ ref: 'fact:w' + i, kind: 'fact', line: 'wide ' + i, vectorSim: 0.9 - i * 0.01 }))
		const plan = buildRerankScoringPlan({ baseItems, wideCandidates, maxPairs: 8, fallbackQuery: '单通道超时配置是多少？' })
		assert.equal(plan.length, 8)
		assert.deepEqual(plan.map((p) => p.key), ['fact:b0', 'fact:w0', 'fact:b1', 'fact:w1', 'fact:b2', 'fact:w2', 'fact:b3', 'fact:w3'])
		assert.ok(plan.every((p) => typeof p.query === 'string' && typeof p.doc === 'string'))
	})

	it('keeps distinct-intent candidates with close CE scores instead of global topGap abstention', () => {
		const a = { ref: 'fact:retry', kind: 'fact', subjectText: 'Orvellex', predicateText: '单通道重试次数', fieldText: 'Orvellex 单通道重试次数', line: '[事实] Orvellex · 单通道重试次数：5', specificHits: 2, bestWindow: 'Orvellex 单通道重试几次？', finalScore: 0.9 }
		const b = { ref: 'fact:weight', kind: 'fact', subjectText: 'Klyndorix', predicateText: '金丝雀权重', fieldText: 'Klyndorix 金丝雀权重', line: '[事实] Klyndorix · 金丝雀权重：15%', specificHits: 2, bestWindow: 'Klyndorix 金丝雀权重多少？', finalScore: 0.8 }
		const out = adjudicateProactiveWithRerank({ baseItems: [a, b], wideCandidates: [], ceProbsByRef: new Map([['fact:retry', 0.7], ['fact:weight', 0.68]]), recallPreset: 'balanced' })
		assert.deepEqual(out.map((x) => x.ref).sort(), ['fact:retry', 'fact:weight'])
	})

	it('abstains only the ambiguous competing cluster and keeps unrelated confident slots', () => {
		const mk = (ref, subj, pred) => ({ ref, kind: 'fact', subjectText: subj, predicateText: pred, fieldText: subj + ' ' + pred, line: `[事实] ${subj} · ${pred}：值`, specificHits: 1, finalScore: 0.8 })
		const baseItems = [mk('fact:a1', 'AlphaSvc', '连接超时时间'), mk('fact:a2', 'AlphaSvc', '连接超时阈值'), mk('fact:c1', 'BetaSvc', '磁盘保留天数')]
		const out = adjudicateProactiveWithRerank({ baseItems, wideCandidates: [], ceProbsByRef: new Map([['fact:a1', 0.55], ['fact:a2', 0.52], ['fact:c1', 0.62]]), recallPreset: 'balanced' })
		assert.deepEqual(out.map((x) => x.ref), ['fact:c1'])
	})

	it('applies global peerKeepRatio floor while keeping moderate cross-intent peers above it', () => {
		const top = { ref: 'fact:top', kind: 'fact', subjectText: 'AlphaSvc', predicateText: '最大重试次数', fieldText: 'AlphaSvc 最大重试次数', line: '[事实] AlphaSvc · 最大重试次数：5', specificHits: 2, finalScore: 0.9 }
		const peer = { ref: 'fact:peer', kind: 'fact', subjectText: 'AlphaSvc', predicateText: '最大重试阈值', fieldText: 'AlphaSvc 最大重试阈值', line: '[事实] AlphaSvc · 最大重试阈值：6', specificHits: 1, finalScore: 0.6 }
		const other = { ref: 'fact:other', kind: 'fact', subjectText: 'GammaSvc', predicateText: '日志保留周期', fieldText: 'GammaSvc 日志保留周期', line: '[事实] GammaSvc · 日志保留周期：14d', specificHits: 1, finalScore: 0.6 }
		const out = adjudicateProactiveWithRerank({ baseItems: [top, peer, other], wideCandidates: [], ceProbsByRef: new Map([['fact:top', 0.88], ['fact:peer', 0.4], ['fact:other', 0.62]]), recallPreset: 'balanced' })
		assert.deepEqual(out.map((x) => x.ref).sort(), ['fact:other', 'fact:top'])
	})
	it('same subject with disjoint predicates does not compete unless predicate terms overlap', () => {
		const a = { kind: 'fact', subjectText: 'Veylonis', predicateText: '支付路由重试次数' }
		const b = { kind: 'fact', subjectText: 'Veylonis', predicateText: '金丝雀初始权重' }
		const c = { kind: 'fact', subjectText: 'Veylonis', predicateText: '路由重试退避次数' }
		assert.equal(areCompetingCandidates(a, b), false)
		assert.equal(areCompetingCandidates(a, c), true)
	})

	it('never auto-keeps unscored candidates when CE ran, and lets wide chunks score independently', () => {
		const base = [{ ref: 'topic:workspace:t', kind: 'topic', line: '[专题:t] A', finalScore: 0.8 }]
		assert.deepEqual(adjudicateProactiveWithRerank({ baseItems: base, wideCandidates: [], ceProbsByRef: new Map(), recallPreset: 'balanced' }), [])
		const baseUnscoredWithFact = [{ ref: 'fact:u', kind: 'fact', line: 'u', finalScore: 0.9 }]
		assert.deepEqual(adjudicateProactiveWithRerank({ baseItems: baseUnscoredWithFact, wideCandidates: [], ceProbsByRef: new Map([['fact:other', 0.9]]), recallPreset: 'balanced' }), [])

		const wideChunk = { ref: 'topic:workspace:t', rerankKey: 'aux:ws:t#s1', kind: 'topic', line: '[专题:t] B', specificHits: 1, vectorSim: 0.7, finalScore: 0.5 }
		// Base failed CE (0.2), wide chunk has its own rerankKey score (0.86): rescued and canonical ref returned once.
		const out = adjudicateProactiveWithRerank({ baseItems: base, wideCandidates: [wideChunk], ceProbsByRef: new Map([['topic:workspace:t', 0.2], ['aux:ws:t#s1', 0.86]]), recallPreset: 'balanced' })
		assert.deepEqual(out.map((x) => x.ref), ['topic:workspace:t'])
		assert.equal(out[0].line, '[专题:t] B')

		// A second unscored chunk must not inherit base prob via canonical ref fallback.
		const unscoredChunk = { ref: 'topic:workspace:t', rerankKey: 'aux:ws:t#s2', kind: 'topic', line: '[专题:t] C', specificHits: 1, vectorSim: 0.7 }
		const out2 = adjudicateProactiveWithRerank({ baseItems: [], wideCandidates: [unscoredChunk], ceProbsByRef: new Map([['topic:workspace:t', 0.95]]), recallPreset: 'balanced' })
		assert.deepEqual(out2, [])
	})

	it('deduplicates multiple passing topic chunks of the same ref to highest CE chunk', () => {
		const c1 = { ref: 'topic:workspace:t', rerankKey: 'aux:ws:t#s0', kind: 'topic', line: '[专题:t] 小节0', specificHits: 1, vectorSim: 0.8 }
		const c2 = { ref: 'topic:workspace:t', rerankKey: 'aux:ws:t#s1', kind: 'topic', line: '[专题:t] 小节1', specificHits: 1, vectorSim: 0.7 }
		const out = adjudicateProactiveWithRerank({ baseItems: [], wideCandidates: [c1, c2], ceProbsByRef: new Map([['aux:ws:t#s0', 0.78], ['aux:ws:t#s1', 0.91]]), recallPreset: 'balanced' })
		assert.deepEqual(out.map((x) => x.line), ['[专题:t] 小节1'])
	})

	it('packProactiveItems skips an over-long item to fit a later shorter item within maxChars', () => {
		const items = [
			{ ref: 'a', line: 'x'.repeat(190), finalScore: 0.95 },
			{ ref: 'b', line: 'y'.repeat(190), finalScore: 0.94 },
			{ ref: 'c', line: 'z'.repeat(60), finalScore: 0.93 },
		]
		const out = packProactiveItems(items, { maxClues: 2, maxChars: 280 })
		assert.deepEqual(out.map((x) => x.ref), ['a', 'c'])
	})

	it('buildRerankQueryVariants splits short two-question prompts and aggregateRerankPairProbs max-pools per key', () => {
		const v = buildRerankQueryVariants('Veylonis 支付路由重试几次？另外 Quorvanta 金丝雀初始权重多少？')
		assert.equal(v.length, 2)
		assert.ok(!v.some((q) => q.includes('另外')))
		assert.equal(buildRerankQueryVariants('Veylonis 支付路由重试几次？').length, 1)
		const m = aggregateRerankPairProbs([{ key: 'a' }, { key: 'a' }, { key: 'b' }], [0.9, 0.2, 0.7])
		assert.equal(m.get('a'), 0.9)
		assert.equal(m.get('b'), 0.7)
	})
	it('focusRerankSnippet centers a long body excerpt on the parameter anchor instead of head truncation', () => {
		const filler = '普通运维排查背景说明与无关过程记录。'.repeat(30)
		const body = filler + '核心参数 deadLetterThreshold=17，maxInFlight=64。'
		const snip = focusRerankSnippet(body, ['deadLetterThreshold'], 220)
		assert.ok(snip.includes('deadLetterThreshold=17'))
		assert.ok(Array.from(snip).length <= 221)
	})

	it('collectWideRerankCandidates emits multiple section chunks of the same topic under distinct rerankKeys', () => {
		const env = createTempMindEnv('dsh-rerank-multi-topic-')
		const store = env.trackHandle(openStore(env.dbPath))
		try {
			const scope = { kind: 'project', key: 'proj_a' }
			const sec2Filler = '路由降级与熔断旁路说明文字，用于拉长本小节正文。'.repeat(18)
			const content = '# 支付与网关配置\n\n## 支付路由\n支付路由单通道重试次数为 5 次。\n\n## 死信队列阈值\n' + sec2Filler + '参数 deadLetterThreshold=17。\n\n## 监控告警\n告警接收组为 ops。\n'
			const loc = resolveTopicLocation(env.home, { scopeKey: 'proj_a', topic: 'pay-gateway' })
			writeMuseFile(loc.path, content)
			const chunks = buildTopicAuxChunks({ topic: 'pay-gateway', content, scopeKind: 'project', scopeKey: 'proj_a' })
			const retryChunk = chunks.find((c) => c.heading === '支付路由')
			const dlqChunk = chunks.filter((c) => c.heading === '死信队列阈值').pop()
			assert.ok(retryChunk && dlqChunk)
			store.upsertAuxEmbedding({ refType: 'topic', refId: retryChunk.refId, scopeKind: 'project', scopeKey: 'proj_a', embedding: new Float32Array([1, 0, 0, 0]), ts: Date.now() })
			store.upsertAuxEmbedding({ refType: 'topic', refId: dlqChunk.refId, scopeKind: 'project', scopeKey: 'proj_a', embedding: new Float32Array([0.99, 0.01, 0, 0]), ts: Date.now() })
			const cands = collectWideRerankCandidates({
				store,
				home: env.home,
				prompt: '支付路由重试几次？死信队列阈值 deadLetterThreshold 配多少？',
				gateText: '支付路由重试几次？死信队列阈值 deadLetterThreshold 配多少？',
				scope,
				queryVector: new Float32Array([1, 0, 0, 0]),
				limit: 6,
			})
			const topicCands = cands.filter((c) => c.topic === 'pay-gateway')
			assert.ok(topicCands.length >= 2, 'expected multiple topic chunks, got ' + topicCands.length)
			assert.ok(new Set(topicCands.map((c) => c.rerankKey)).size === topicCands.length)
			assert.ok(topicCands.every((c) => c.ref === 'topic:workspace:pay-gateway'))
			assert.ok(topicCands.some((c) => c.rerankDoc.includes('deadLetterThreshold')))
		} finally {
			env.cleanup()
		}
	})

	it('collectProactiveRerankCandidates keeps cross-window base pool unsliced by maxClues before CE', () => {
		const subjects = ['AlphaSvc', 'BetaSvc', 'GammaSvc', 'DeltaSvc', 'EpsilonSvc']
		const rows = subjects.map((s, i) => ({ id: i + 1, scopeKind: 'project', subject: s, predicate: 'timeout seconds', object: String(10 + i), summary: s + ' timeout seconds: ' + (10 + i), validFrom: 1760000000000 }))
		const store = {
			db: { prepare: () => ({ get: (id) => rows.find((r) => r.id === Number(id)) }) },
			searchFacts: () => [],
			searchAuxByVector: ({ vector }) => {
				const idx = Array.from(vector).findIndex((v) => v > 0.5)
				if (idx < 0) return []
				return [{ refType: 'fact', refId: String(idx + 1), similarity: 0.9, zScore: 3, corpusSize: 100, ts: 1760000000000 }]
			},
		}
		const windows = subjects.map((s) => s + ' timeout seconds how much is configured currently?')
		const windowVectors = subjects.map((_, i) => { const v = new Float32Array(8); v[i] = 1; return v })
		const snap = collectProactiveRerankCandidates({ store, prompt: windows.join(' '), windows, windowVectors, scope: { kind: 'project', key: 'p1' }, recallPreset: 'balanced' })
		assert.equal(snap.baseItems.length, 5, 'base pool should keep all 5 cross-window facts for CE instead of slicing to maxClues=3')
		assert.ok(snap.pairEntries.length >= 5)
		const plannedKeys = new Set(snap.pairEntries.map((p) => p.key))
		assert.equal(plannedKeys.size, snap.baseItems.length)
		for (const b of snap.baseItems) assert.ok(plannedKeys.has(b.ref), 'every cross-window base fact is scored before CE')
	})
})
