/** Pure proactive benchmark gate evaluation shared by text and --json CLI output modes. */

function pct(n, d) {
	if (!d) return '0.0%'
	return ((n / d) * 100).toFixed(1) + '%'
}

/**
 * Evaluate proactive benchmark gates without side effects.
 * Default thresholds preserve the legacy `verify:proactive-bench` bars; optional overrides
 * (minPrecision, minF1, maxCognitiveTrapFp, maxHardNegForbidden) add stricter checks.
 */
export function evaluateProactiveGate(report, options = {}) {
	const enableRerank = Boolean(options.enableRerank)
	const skipLoto = Boolean(options.skipLoto)
	const failures = []

	const maxEpisodicLeak = options.maxEpisodicLeak ?? 0
	const episodicLeak = Number(report.positives?.episodicLeakCount ?? report.episodicLeakCount ?? 0)
	if (episodicLeak > maxEpisodicLeak) failures.push(`episodicLeak=${episodicLeak} (must be <= ${maxEpisodicLeak})`)

	const gcTotal = Number(report.genericControls?.total ?? 0)
	const gcInjected = Number(report.genericControls?.injected ?? 0)
	const maxGenericFp = options.maxGenericFp ?? 0
	if (gcInjected > maxGenericFp) failures.push(`genericControlsFP=${gcInjected}/${gcTotal} (must be <= ${maxGenericFp})`)

	const ctForbidden = Number(report.cognitiveTraps?.forbidden ?? 0)
	const ctInjected = Number(report.cognitiveTraps?.injected ?? 0)
	const ctTotal = Number(report.cognitiveTraps?.total ?? 0)
	if (ctForbidden > 0) failures.push(`cognitiveTrapsForbidden=${ctForbidden} (must be 0)`)
	if (options.maxCognitiveTrapFp !== undefined && options.maxCognitiveTrapFp !== null) {
		const ctRate = ctTotal > 0 ? ctInjected / ctTotal : 0
		if (ctRate > options.maxCognitiveTrapFp) {
			failures.push(`cognitiveTrapsFP=${pct(ctInjected, ctTotal)} (> ${(options.maxCognitiveTrapFp * 100).toFixed(1)}%)`)
		}
	}

	const posTotal = Number(report.positives?.total ?? 0)
	const posHit = Number(report.positives?.proactiveHit ?? 0)
	const caseRecall = posTotal > 0 ? posHit / posTotal : 0
	const unifiedMicro = report.unified?.micro && typeof report.unified.micro === 'object' ? report.unified.micro : null
	const recall = unifiedMicro && unifiedMicro.recall !== undefined && unifiedMicro.recall !== null && Number.isFinite(Number(unifiedMicro.recall)) ? Number(unifiedMicro.recall) : caseRecall
	const minRecall = options.minRecall ?? (enableRerank ? 0.78 : 0.50)
	if (recall < minRecall) failures.push(`proactiveRecall=${pct(posHit, posTotal)} (< ${(minRecall * 100).toFixed(1)}%)`)

	const byBucket = report.positives?.byBucket || {}
	const xlPos = (byBucket.zh_to_en?.proactiveHit || 0) + (byBucket.en_to_zh?.proactiveHit || 0)
	const xlTot = (byBucket.zh_to_en?.total || 0) + (byBucket.en_to_zh?.total || 0)
	const minXl = options.minCrossLingualRecall ?? (enableRerank ? 0.60 : 0)
	const xlRate = xlTot > 0 ? xlPos / xlTot : 0
	if (minXl > 0 && xlRate < minXl) {
		failures.push(`crossLingualRecall=${pct(xlPos, xlTot)} (< ${(minXl * 100).toFixed(1)}%)`)
	}

	const hnTotal = Number(report.hardNegatives?.total ?? 0)
	const hnInjected = Number(report.hardNegatives?.injected ?? 0)
	const hnRate = Number.isFinite(report.hardNegatives?.injectionRate) ? report.hardNegatives.injectionRate : (hnTotal > 0 ? hnInjected / hnTotal : 0)
	const maxFp = options.maxHardNegFp ?? (enableRerank ? 0.10 : 0.18)
	if (hnRate > maxFp) failures.push(`hardNegFP=${(hnRate * 100).toFixed(1)}% (> ${(maxFp * 100).toFixed(0)}%)`)

	const hnForbidden = Number(report.hardNegatives?.forbidden ?? 0)
	if (options.maxHardNegForbidden !== undefined && options.maxHardNegForbidden !== null && hnForbidden > options.maxHardNegForbidden) {
		failures.push(`hardNegForbidden=${hnForbidden} (> ${options.maxHardNegForbidden})`)
	}

	if (unifiedMicro) {
		const micro = unifiedMicro
		if (options.minPrecision !== undefined && options.minPrecision !== null && micro.precision < options.minPrecision) {
			failures.push(`microPrecision=${(micro.precision * 100).toFixed(2)}% (< ${(options.minPrecision * 100).toFixed(2)}%)`)
		}
		if (options.minF1 !== undefined && options.minF1 !== null && micro.f1 < options.minF1) {
			failures.push(`microF1=${Number(micro.f1).toFixed(3)} (< ${Number(options.minF1).toFixed(3)})`)
		}
	} else if ((options.minPrecision !== undefined && options.minPrecision !== null) || (options.minF1 !== undefined && options.minF1 !== null)) {
		failures.push('unifiedMicro=missing')
	}

	if (!skipLoto) {
		const lotoTotal = Number(report.loto?.total ?? 0)
		const lotoRate = Number(report.loto?.falseInjectionRate ?? 0)
		const maxLoto = options.maxLotoFp ?? (enableRerank ? 0.12 : 0.18)
		if (lotoTotal > 0 && lotoRate > maxLoto) failures.push(`lotoFP=${pct(report.loto.falseInjected, lotoTotal)} (> ${(maxLoto * 100).toFixed(0)}%)`)
	}

	return { enabled: true, passed: failures.length === 0, failures }
}
