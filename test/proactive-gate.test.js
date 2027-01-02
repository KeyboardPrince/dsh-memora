import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { evaluateProactiveGate } from '../src/proactive-gate.js'

const goodReport = () => ({
	positives: {
		total: 300,
		proactiveHit: 260,
		episodicLeakCount: 0,
		byBucket: { zh_to_en: { proactiveHit: 18, total: 20 }, en_to_zh: { proactiveHit: 18, total: 20 } },
	},
	hardNegatives: { total: 150, injected: 3, injectionRate: 0.02, forbidden: 0 },
	genericControls: { total: 50, injected: 0 },
	cognitiveTraps: { total: 50, injected: 0, forbidden: 0 },
	loto: { total: 300, falseInjected: 15, falseInjectionRate: 0.05 },
	unified: { micro: { precision: 0.96, recall: 0.8667, f1: 0.912 } },
})

describe('proactive benchmark gate evaluation', () => {
	it('passes healthy report under strict target overrides and fails each missing guardrail', () => {
		const strict = { enableRerank: true, skipLoto: false, minRecall: 0.85, minPrecision: 0.95, minF1: 0.89, maxCognitiveTrapFp: 0, maxHardNegForbidden: 0 }
		assert.equal(evaluateProactiveGate(goodReport(), strict).passed, true)

		const lowP = goodReport()
		lowP.unified.micro.precision = 0.90
		assert.ok(evaluateProactiveGate(lowP, strict).failures.some((f) => f.startsWith('microPrecision=')))

		const lowF1 = goodReport()
		lowF1.unified.micro.f1 = 0.86
		assert.ok(evaluateProactiveGate(lowF1, strict).failures.some((f) => f.startsWith('microF1=')))

		const ctBad = goodReport()
		ctBad.cognitiveTraps.injected = 1
		assert.ok(evaluateProactiveGate(ctBad, strict).failures.some((f) => f.startsWith('cognitiveTrapsFP=')))

		const forbBad = goodReport()
		forbBad.hardNegatives.forbidden = 2
		assert.ok(evaluateProactiveGate(forbBad, strict).failures.some((f) => f.startsWith('hardNegForbidden=')))

		const lotoBad = goodReport()
		lotoBad.loto.falseInjectionRate = 0.20
		assert.equal(evaluateProactiveGate(lotoBad, strict).passed, false)
		assert.equal(evaluateProactiveGate(lotoBad, { ...strict, skipLoto: true }).passed, true)
	})

	it('fails cross-lingual recall in rerank mode when cross-lingual buckets are empty', () => {
		const report = goodReport()
		report.positives.byBucket = { zh_to_en: { proactiveHit: 0, total: 0 }, en_to_zh: { proactiveHit: 0, total: 0 } }
		const res = evaluateProactiveGate(report, { enableRerank: true })
		assert.equal(res.passed, false)
		assert.ok(res.failures.some((f) => f.startsWith('crossLingualRecall=')))
	})

	it('fails closed with unifiedMicro=missing when minPrecision or minF1 is set without unified micro', () => {
		const report = goodReport()
		delete report.unified
		const resP = evaluateProactiveGate(report, { minPrecision: 0.95 })
		assert.equal(resP.passed, false)
		assert.ok(resP.failures.some((f) => f.startsWith('unifiedMicro=missing')))
		const resF = evaluateProactiveGate(report, { minF1: 0.89 })
		assert.equal(resF.passed, false)
		assert.ok(resF.failures.some((f) => f.startsWith('unifiedMicro=missing')))
	})

	it('uses finite unified micro recall for minRecall and falls back to case ratio without unified', () => {
		const microLow = goodReport()
		microLow.unified.micro.recall = 0.80
		const fail = evaluateProactiveGate(microLow, { minRecall: 0.85 })
		assert.equal(fail.passed, false)
		assert.ok(fail.failures.some((f) => f.startsWith('proactiveRecall=')))
		assert.equal(evaluateProactiveGate(microLow, { minRecall: 0.79 }).passed, true)

		const noUnified = goodReport()
		delete noUnified.unified
		assert.equal(evaluateProactiveGate(noUnified, { minRecall: 0.85 }).passed, true)
	})
})
