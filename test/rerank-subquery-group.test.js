import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
	adjudicateProactiveWithRerank,
	buildRerankScoringPlan,
	buildLegacySubQuestionQueries,
	buildRerankQueryVariants,
	buildSubQuestionQueries,
	groupRerankPairProbsByQuery,
	hasConflictingSubjectEntity,
	hasUnsupportedValueConfirmation,
	isFactAlreadyStatedInPrompt,
	suppressFactCoveredTopics,
} from '../src/proactive.js'

describe('sub-question round-robin, grouped adjudication and fact-topic overlap guard', () => {
	it('buildSubQuestionQueries ignores narrative background clauses and splits question marks', () => {
		const prompt = '刚把本地的依赖包升级了一下，编译通过了，先把手头这个配置核对完。Veylonis 路由重试几次？Quorvanta 金丝雀初始权重多少？Lumexa 同步窗口多长？'
		const qs = buildSubQuestionQueries(prompt)
		assert.equal(qs.length, 3)
		assert.ok(qs.every((q) => q.endsWith('？')))
		assert.ok(!qs.some((q) => q.includes('核对完')))
		assert.deepEqual(buildSubQuestionQueries('Veylonis 路由重试几次？'), ['Veylonis 路由重试几次？'])
	})

	it('buildSubQuestionQueries conservatively splits conjunctive 分别 asks but not tiny bare words', () => {
		const conj = buildSubQuestionQueries('Ruvanthel 的 timeoutSeconds 和 Brelviora 的 retryLimit 分别设置成多少？')
		assert.equal(conj.length, 2)
		assert.ok(conj[0].includes('Ruvanthel') && conj[0].includes('timeoutSeconds'))
		assert.ok(conj[1].includes('Brelviora') && conj[1].includes('retryLimit'))
		assert.equal(buildSubQuestionQueries('超时和重试分别是多少？').length, 1)
	})

	it('scoring plan round-robin covers every candidate and every sub-question within maxPairs', () => {
		const win = 'AlphaSvc 超时多少秒？BetaSvc 重试几次？GammaSvc 阈值是多少？'
		const topics = ['超时', '重试', '阈值']
		const baseItems = Array.from({ length: 15 }, (_, i) => ({ ref: 'fact:c' + i, kind: 'fact', line: topics[i % 3] + ' 配置项 ' + i, bestWindow: win, finalScore: 1 - i * 0.01 }))
		const plan = buildRerankScoringPlan({ baseItems, wideCandidates: [], maxPairs: 24, fallbackQuery: win })
		assert.equal(plan.length, 24)
		assert.equal(new Set(plan.map((p) => p.key)).size, 15, 'round 0 must cover all 15 candidates once')
		assert.ok(new Set(plan.map((p) => p.query)).size >= 3)
		const legacy = buildRerankScoringPlan({ baseItems, wideCandidates: [], maxPairs: 24, fallbackQuery: win, legacyVariantMajorOrder: true })
		assert.equal(new Set(legacy.map((p) => p.query)).size, 2, 'legacy variant-major starves the 3rd variant at N=15')
	})

	it('groupRerankPairProbsByQuery max-pools per (query, key) and adjudicates per group', () => {
		const q1 = 'Veylonis 支付路由重试几次？', q2 = 'Quorvanta 金丝雀初始权重多少？'
		const grouped = groupRerankPairProbsByQuery([{ key: 'a', query: q1 }, { key: 'a', query: q1 }, { key: 'b', query: q2 }], [0.8, 0.95, 0.6])
		assert.equal(grouped.get(q1).get('a'), 0.95)
		assert.equal(grouped.get(q2).get('b'), 0.6)
		const a = { ref: 'a', kind: 'fact', subjectText: 'Veylonis', predicateText: '支付路由重试次数', fieldText: 'Veylonis 支付路由重试次数', line: '[事实] Veylonis · 支付路由重试次数：5', specificHits: 2, finalScore: 0.9 }
		const b = { ref: 'b', kind: 'fact', subjectText: 'Quorvanta', predicateText: '金丝雀初始权重', fieldText: 'Quorvanta 金丝雀初始权重', line: '[事实] Quorvanta · 金丝雀初始权重：15%', specificHits: 2, finalScore: 0.8 }
		const globalOut = adjudicateProactiveWithRerank({ baseItems: [a, b], wideCandidates: [], ceProbsByRef: new Map([['a', 0.95], ['b', 0.6]]), recallPreset: 'balanced' })
		assert.deepEqual(globalOut.map((x) => x.ref), ['a'], 'global peerKeepRatio suppresses b at 0.6 < 0.95*0.65')
		const groupOut = adjudicateProactiveWithRerank({ baseItems: [a, b], wideCandidates: [], ceProbsByRef: new Map([['a', 0.95], ['b', 0.6]]), ceProbsByQuery: grouped, recallPreset: 'balanced', prompt: q1 + q2 })
		assert.deepEqual(groupOut.map((x) => x.ref).sort(), ['a', 'b'])
	})

	it('grouped adjudication still enforces value-confirmation guard with full prompt text', () => {
		const q1 = 'Vastrelune 回执超时是不是 60 秒？', q2 = 'Quorvanta 金丝雀初始权重多少？'
		const a = { ref: 'fact:guard-a', kind: 'fact', subjectText: 'Vastrelune', predicateText: '回执超时', objectText: '20 秒', line: '[事实] Vastrelune · 回执超时：20 秒', rerankDoc: 'Vastrelune · 回执超时：20 秒', specificHits: 2, finalScore: 0.9 }
		const b = { ref: 'fact:guard-b', kind: 'fact', subjectText: 'Quorvanta', predicateText: '金丝雀初始权重', objectText: '15%', line: '[事实] Quorvanta · 金丝雀初始权重：15%', rerankDoc: 'Quorvanta · 金丝雀初始权重：15%', specificHits: 2, finalScore: 0.8 }
		const full = q1 + ' ' + q2
		const grouped = new Map([[q1, new Map([['fact:guard-a', 0.95]])], [q2, new Map([['fact:guard-b', 0.88]])]])
		const out = adjudicateProactiveWithRerank({ baseItems: [a, b], wideCandidates: [], ceProbsByRef: new Map([['fact:guard-a', 0.95], ['fact:guard-b', 0.88]]), ceProbsByQuery: grouped, recallPreset: 'balanced', prompt: full })
		assert.deepEqual(out.map((x) => x.ref), ['fact:guard-b'])
	})

	it('grouped adjudication enforces subject-entity guard with full prompt text when sub-question omits brand', () => {
		const q1 = 'Vastrelune 回执超时是多少？', q2 = '金丝雀初始权重是多少？'
		const full = q1 + ' ' + q2
		const wrong = { ref: 'fact:ent-wrong', kind: 'fact', subjectText: 'Quorantum', predicateText: '金丝雀初始权重', objectText: '15%', line: '[事实] Quorantum · 金丝雀初始权重：15%', rerankDoc: 'Quorantum · 金丝雀初始权重：15%', specificHits: 2, finalScore: 0.9 }
		const right = { ref: 'fact:ent-right', kind: 'fact', subjectText: 'Vastrelune', predicateText: '回执超时', objectText: '30 秒', line: '[事实] Vastrelune · 回执超时：30 秒', rerankDoc: 'Vastrelune · 回执超时：30 秒', specificHits: 2, finalScore: 0.85 }
		const wrongDoc = wrong.rerankDoc
		assert.equal(hasConflictingSubjectEntity(full, wrongDoc), true)
		assert.equal(hasConflictingSubjectEntity(q2, wrongDoc), false)
		const grouped = new Map([
			[q1, new Map([[wrong.ref, 0.95], [right.ref, 0.93]])],
			[q2, new Map([[wrong.ref, 0.96], [right.ref, 0.92]])],
		])
		const out = adjudicateProactiveWithRerank({ baseItems: [wrong, right], wideCandidates: [], ceProbsByRef: new Map([[wrong.ref, 0.96], [right.ref, 0.93]]), ceProbsByQuery: grouped, recallPreset: 'balanced', prompt: full })
		assert.ok(!out.some((x) => x.ref === wrong.ref), 'wrong-brand candidate must be filtered by full-prompt entity guard in q2 group')
		assert.ok(out.some((x) => x.ref === right.ref), 'right-brand candidate remains selected')
	})

	it('suppressFactCoveredTopics removes duplicate topic values only for matching fact slots and value asks', () => {
		const fact = { ref: 'fact:f1', kind: 'fact', subjectText: 'Ruvanthel 节点缓存', predicateText: '最大内存配额', objectText: '1024 MiB', line: '[事实] Ruvanthel 节点缓存 · 最大内存配额：1024 MiB', ceProb: 0.9, finalScore: 0.9 }
		const dupTopic = { ref: 'topic:t1', kind: 'topic', topic: 'ruvanthel-cache', fieldText: 'ruvanthel-cache 内存配额与淘汰策略', line: '[专题:ruvanthel-cache > 内存配额与淘汰策略] 单节点缓存的最大内存配额固定为 1024 MiB，不包含进程代码段。', ceProb: 0.92, finalScore: 0.92 }
		const otherValueTopic = { ...dupTopic, ref: 'topic:t2', line: '[专题:ruvanthel-cache] 单节点缓存的最大内存配额默认是 512 MiB。' }
		assert.deepEqual(suppressFactCoveredTopics([dupTopic, fact], 'Ruvanthel 节点缓存内存配额上限是多少？').map((x) => x.ref), ['fact:f1'])
		assert.deepEqual(suppressFactCoveredTopics([otherValueTopic, fact], 'Ruvanthel 节点缓存内存配额上限是多少？').map((x) => x.ref).sort(), ['fact:f1', 'topic:t2'])
		assert.deepEqual(suppressFactCoveredTopics([dupTopic, fact], '怎么配置 Ruvanthel 节点缓存的内存配额？给我配置步骤').map((x) => x.ref).length, 2)
	})
	it('legacyVariantMajorOrder restores exact legacy variants and variant-major order (no baseline leak)', () => {
		const win = 'Ruvanthel 的 timeoutSeconds 和 Brelviora 的 retryLimit 分别设置成多少？另外 Zyrqenox 阈值是多少？'
		const baseItems = Array.from({ length: 6 }, (_, i) => ({ ref: 'fact:b' + i, kind: 'fact', line: '候选 ' + i, bestWindow: win, finalScore: 1 - i * 0.05 }))
		const plan = buildRerankScoringPlan({ baseItems, wideCandidates: [], maxPairs: 24, fallbackQuery: win, legacyVariantMajorOrder: true })
		const legacyVars = buildRerankQueryVariants(win)
		const expectedQueries = []
		for (let v = 0; v < legacyVars.length; v += 1) for (let i = 0; i < 6; i += 1) expectedQueries.push(legacyVars[v])
		assert.deepEqual(plan.map((p) => p.query), expectedQueries.slice(0, 24))
	})
	it('buildSubQuestionQueries returns clean question clauses without background narrative or stitched multi-mark windows', () => {
		const longBg = '今天白天一直在处理客户工单和复盘文档，过程中提到了几个缓存节点和若干配置细节，大家讨论了很久还没有定论。'
		const oneQ = longBg + 'Vemralune 同步重试的最大退避时间是多少秒？'
		const qs = buildSubQuestionQueries(oneQ)
		assert.deepEqual(qs, ['Vemralune 同步重试的最大退避时间是多少秒？'])
		const bgWithJi = '最近几个缓存节点一到晚高峰就报响应时间抖动，运维同事上去看了下慢查询日志。'
		const mixed = bgWithJi + 'Ruvanthel 缓存大 Key 拆分的体积阈值是多少？'
		assert.deepEqual(buildSubQuestionQueries(mixed), ['Ruvanthel 缓存大 Key 拆分的体积阈值是多少？'])
		const two = buildSubQuestionQueries('背景说明讲了很久关于参数的事。' + 'Alpha 超时是多少？' + 'Beta 重试几次？')
		assert.equal(two.length, 2)
		assert.ok(two.every((q) => q.endsWith('？') && !q.includes('背景说明')))
	})

	it('buildRerankScoringPlan shares canonical subQuestions across all candidates and legacySubQuestionGrouping restores per-item bestWindow variants', () => {
		const winA = 'Alpha 的 timeoutSeconds 是多少？'
		const winB = 'Beta 的 retryLimit 是多少？'
		const baseItems = [
			{ ref: 'fact:a', kind: 'fact', line: 'Alpha timeoutSeconds 30', bestWindow: winA, finalScore: 1 },
			{ ref: 'fact:b', kind: 'fact', line: 'Beta retryLimit 5', bestWindow: winB, finalScore: 0.9 },
		]
		const can = buildRerankScoringPlan({ baseItems, wideCandidates: [], maxPairs: 24, fallbackQuery: winA + winB })
		const canQs = new Set(can.map((r) => r.query))
		assert.equal(canQs.size, 2)
		const aRows = can.filter((r) => r.ref === 'fact:a'), bRows = can.filter((r) => r.ref === 'fact:b')
		assert.deepEqual(new Set(aRows.map((r) => r.query)), canQs)
		assert.deepEqual(new Set(bRows.map((r) => r.query)), canQs)
		const leg = buildRerankScoringPlan({ baseItems, wideCandidates: [], maxPairs: 24, fallbackQuery: winA + winB, legacySubQuestionGrouping: true })
		assert.ok(leg.filter((r) => r.ref === 'fact:a').every((r) => r.query === winA))
		assert.ok(leg.filter((r) => r.ref === 'fact:b').every((r) => r.query === winB))
		assert.deepEqual(buildLegacySubQuestionQueries('最近几个缓存节点抖动。阈值多少？'), buildLegacySubQuestionQueries('最近几个缓存节点抖动。阈值多少？'))
	})

	it('multi-group wide rescue admits matching wide candidates at 0.35 inside groups while disableMultiWideRescue restores rescueTh', () => {
		const q1 = 'Alpha 超时是多少？', q2 = 'Beta 间隔是多少？'
		const win = q1 + q2
		const baseItems = [{ ref: 'fact:a1', kind: 'fact', line: 'Alpha · 超时：30 秒', haystack: 'Alpha 超时 30 秒', bestWindow: win, finalScore: 1, specificHits: 2 }]
		const wideCandidates = [{ ref: 'fact:b2', kind: 'fact', line: 'Beta · 同步间隔：10 分钟', haystack: 'Beta 间隔 同步 10 分钟', vectorSim: 0.7, bestWindow: win, specificHits: 2 }]
		const pairEntries = [
			{ key: 'fact:a1', ref: 'fact:a1', query: q1, doc: 'Alpha · 超时：30 秒' },
			{ key: 'fact:b2', ref: 'fact:b2', query: q2, doc: 'Beta · 同步间隔：10 分钟' },
		]
		const pairProbs = [0.9, 0.38]
		const on = adjudicateProactiveWithRerank({ baseItems, wideCandidates, pairEntries, pairProbs, recallPreset: 'balanced', prompt: win })
		assert.ok(on.some((x) => x.ref === 'fact:a1') && on.some((x) => x.ref === 'fact:b2'), '0.38 wide candidate rescued in group q2')
		const off = adjudicateProactiveWithRerank({ baseItems, wideCandidates, pairEntries, pairProbs, recallPreset: 'balanced', prompt: win, disableMultiWideRescue: true })
		assert.ok(off.some((x) => x.ref === 'fact:a1') && !off.some((x) => x.ref === 'fact:b2'), 'disableMultiWideRescue restores 0.50 rescueTh')
	})

	it('hasConflictingSubjectEntity legacyEntityAlias switch restores pre-alias behavior', () => {
		const doc = 'PostgreSQL · read replica pool limit：35 active connections'
		const q = 'How many concurrent connections can each worker pod hold against the Postgres replica?'
		assert.equal(hasConflictingSubjectEntity(q, doc, { legacyEntityAlias: true }), true)
		assert.equal(hasConflictingSubjectEntity(q, doc), false)
	})
	it('adjudicateProactiveWithRerank derives ceProbsByRef from pairEntries/pairProbs instead of returning raw baseItems', () => {
		const baseItems = [{ ref: 'fact:x', kind: 'fact', line: 'Alpha · timeout：30 秒', bestWindow: 'Alpha timeout 是多少？', finalScore: 1 }]
		const pairEntries = [{ key: 'fact:x', ref: 'fact:x', query: 'Alpha timeout 是多少？', doc: 'Alpha · timeout：30 秒' }]
		const outLow = adjudicateProactiveWithRerank({ baseItems, wideCandidates: [], pairEntries, pairProbs: [0.02], recallPreset: 'balanced', prompt: 'Alpha timeout 是多少？' })
		assert.deepEqual(outLow, [], 'CE=0.02 must not fall through to raw baseItems')
		const outHigh = adjudicateProactiveWithRerank({ baseItems, wideCandidates: [], pairEntries, pairProbs: [0.93], recallPreset: 'balanced', prompt: 'Alpha timeout 是多少？' })
		assert.equal(outHigh.length, 1)
	})

	it('hasConflictingSubjectEntity normalizes Postgres/PostgreSQL alias without weakening other brand conflicts', () => {
		const doc = 'PostgreSQL · read replica pool limit：35 active connections'
		assert.equal(hasConflictingSubjectEntity('How many concurrent connections can each worker pod hold against the Postgres replica?', doc), false)
		assert.equal(hasConflictingSubjectEntity('Redis maxclients 连接数上限是多少？', doc), true)
	})

	it('isFactAlreadyStatedInPrompt exempts immediate value-confirmation questions by default but keeps troubleshooting filtered', () => {
		assert.equal(isFactAlreadyStatedInPrompt('用户操作日志的留存期是 180 天吗？', '180 天'), false)
		assert.equal(isFactAlreadyStatedInPrompt('我记得留存期是 180 天，对吗？', '180 天'), false)
		assert.equal(isFactAlreadyStatedInPrompt('Is user log retention 180 days?', '180 days'), false)
		assert.equal(isFactAlreadyStatedInPrompt('Nginx 上传体限制 25MB，前端传大文件还是 413，应该怎么改分片上传？', '25MB via client_max_body_size'), true)
		assert.equal(isFactAlreadyStatedInPrompt('Kafka 的 ISR 收缩到 1 时 acks=all 还能保证不丢消息吗？', 'acks=all with idempotence'), true)
		assert.equal(isFactAlreadyStatedInPrompt('用户操作日志的留存期是 180 天吗？', '180 天', { disableConfirmQuestionExempt: true }), true)
	})
	it('default value guard checks 吗 and English Is questions, strict unit families, and legacyValueGuardRules restores old rules', () => {
		const doc = 'Zyrqenox 同步超时 · 默认：180 秒'
		assert.equal(hasUnsupportedValueConfirmation('Zyrqenox 同步超时是 90 秒吗？', doc, { kind: 'fact', objectText: '180 秒' }), true)
		assert.equal(hasUnsupportedValueConfirmation('Zyrqenox 同步超时是 180 秒吗？', doc, { kind: 'fact', objectText: '180 秒' }), false)
		assert.equal(hasUnsupportedValueConfirmation('Zyrqenox 同步超时是 90 秒吗？', doc, { kind: 'fact', objectText: '180 秒' }, { legacyValueGuardRules: true }), false)
		const enDoc = 'User log retention · TTL：180 days'
		assert.equal(hasUnsupportedValueConfirmation('Is user log retention 90 days?', enDoc, { kind: 'fact', objectText: '180 days' }), true)
		assert.equal(hasUnsupportedValueConfirmation('Is user log retention 180 days?', enDoc, { kind: 'fact', objectText: '180 days' }), false)
		const rateDoc = 'Plenqorix 发送速率上限 · 速率上限：2000 QPS'
		assert.equal(hasUnsupportedValueConfirmation('Plenqorix 发送速率上限应该是 2000 台吧？', rateDoc, { kind: 'fact', objectText: '2000 QPS' }), true)
	})

	it('default entity unit filter blocks cross-brand false pass via MiB while disableEntityUnitFilter restores bridge', () => {
		const q = 'Zyrqenox 元数据缓存的最大内存占用上限是多少 MiB？我想算一下节点内存预算。'
		const doc = 'Ruvanthel 节点缓存 · 最大内存配额：1024 MiB'
		assert.equal(hasConflictingSubjectEntity(q, doc), true)
		assert.equal(hasConflictingSubjectEntity(q, doc, { disableEntityUnitFilter: true }), false)
	})

	it('default topic redundancy checks rerankDoc/rawText body while legacyTopicDedupRules keeps snippet-only behavior', () => {
		const fact = { ref: 'fact:f1', kind: 'fact', subjectText: 'BraxCorp', predicateText: '心跳间隔秒数', objectText: '45 秒', line: '[事实 f1] BraxCorp · 心跳间隔秒数：45 秒' }
		const topic = { ref: 'topic:workspace:brax-manual', kind: 'topic', topic: 'brax-manual', line: '[专题:brax-manual > 心跳] 心跳间隔配置说明正文片段', sectionHeading: '心跳间隔秒数说明', haystack: 'brax-manual BraxCorp 心跳间隔秒数', rerankDoc: 'brax-manual 心跳间隔秒数 默认心跳间隔秒数为 45 秒，超时自动重连。' }
		const prompt = 'BraxCorp 的心跳间隔秒数是多少？'
		const on = suppressFactCoveredTopics([fact, topic], prompt, {})
		assert.equal(on.length, 1)
		assert.equal(on[0].ref, 'fact:f1')
		const leg = suppressFactCoveredTopics([fact, topic], prompt, { legacyTopicDedupRules: true })
		assert.equal(leg.length, 2, 'snippet lacks 45 秒 so legacy rule keeps topic')
	})
})
