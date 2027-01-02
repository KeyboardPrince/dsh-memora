/**
 * Legacy candidate-pair/adjudication structure comparator using current rerankProfileForPreset
 * thresholds (kept for frozen baseline comparability; not byte-exact pre-optimization code).
 * Never imported by production code and not included in package.json "files".
 */
import {
	buildProactiveRecall,
	cleanPromptText,
	collectWideRerankCandidates,
	deduplicateSemanticItems,
	extractRecallQuery,
	rerankCandidateKey,
	hasConflictingSubjectEntity,
} from '../../src/proactive.js'
import { recallProfile } from '../../src/recall-presets.js'
import { rerankProfileForPreset, stripTopicMarkdownForRerank } from '../../src/rerank-protocol.js'

function legacyDoc(item) {
	if (item.kind === 'topic') {
		const raw = [item.topic || '', item.rawText || item.line || ''].filter(Boolean).join(' ')
		return stripTopicMarkdownForRerank(raw)
	}
	const line = String(item.line ?? '').replace(/^\[事实\s+[^\]]+\]\s*/, '').trim()
	return line || String(item.haystack ?? '').slice(0, 220)
}

// Legacy adjudication flow using current rerankProfileForPreset thresholds for frozen baseline comparison.
function legacyAdjudicate({ baseItems, wideCandidates, ceProbsByRef, recallPreset }) {
	const profile = recallProfile(recallPreset)
	const rProf = rerankProfileForPreset(recallPreset)
	const maxClues = profile.maxClues
	const maxChars = profile.maxChars
	const baseRefSet = new Set(baseItems.map((it) => it.ref))
	const retainedA = []
	let topACe = 0
	for (const item of baseItems) {
		const prob = ceProbsByRef.get(item.ref)
		if (!Number.isFinite(prob)) { retainedA.push(item); continue }
		if (hasConflictingEntity(item)) continue
		const strongLexExempt = (item.specificHits ?? 0) >= 2 && prob >= rProf.strongLexKeepTh
		if (prob >= rProf.keepTh || strongLexExempt) {
			if (prob > topACe) topACe = prob
			retainedA.push({ ...item, ceProb: prob, rerankConfirmed: true, evidenceScore: Math.max(item.evidenceScore ?? 0, prob), finalScore: Math.max(item.finalScore ?? 0, prob) })
		}
	}
	const rescuedB = []
	for (const cand of wideCandidates) {
		if (!cand || !cand.ref || baseRefSet.has(cand.ref)) continue
		const prob = ceProbsByRef.get(cand.ref)
		if (!Number.isFinite(prob) || prob < rProf.rescueTh) continue
		if (hasConflictingEntity(cand)) continue
		if ((cand.specificHits ?? 0) === 0 && Number.isFinite(rProf.pureSemanticMinSim) && Number.isFinite(rProf.pureSemanticCeil) && Number.isFinite(cand.vectorSim) && cand.vectorSim < rProf.pureSemanticMinSim && prob < rProf.pureSemanticCeil) continue
		if (retainedA.length > 0 && topACe > 0 && prob < topACe * rProf.rescueMultiRatio) continue
		rescuedB.push({ ...cand, ceProb: prob, evidenceScore: prob, finalScore: prob, reasonKind: 'rerank' })
	}
	rescuedB.sort((a, b) => (b.ceProb ?? 0) - (a.ceProb ?? 0) || (b.vectorSim ?? 0) - (a.vectorSim ?? 0))
	const filteredB = []
	if (rescuedB.length > 0) {
		const bestB = rescuedB[0].ceProb ?? 0
		for (let i = 0; i < rescuedB.length; i += 1) if (i === 0 || (rescuedB[i].ceProb ?? 0) >= bestB * rProf.rescueMultiRatio) filteredB.push(rescuedB[i])
	}
	const combined = [...retainedA, ...filteredB]
	let topCe = 0, secondCe = 0, finiteCeCount = 0
	for (const it of combined) {
		const prob = Number(it.ceProb)
		if (!Number.isFinite(prob)) continue
		finiteCeCount += 1
		if (prob > topCe) { secondCe = topCe; topCe = prob } else if (prob > secondCe) secondCe = prob
	}
	let selected = combined
	if (finiteCeCount >= 2 && topCe < 0.9 && topCe - secondCe + 1e-9 < rProf.topGapAbstain) selected = []
	else if (rProf.peerKeepRatio > 0 && topCe > 0) selected = combined.filter((it) => !Number.isFinite(Number(it.ceProb)) || Number(it.ceProb) >= topCe * rProf.peerKeepRatio)
	const merged = deduplicateSemanticItems(selected)
	if (merged.length === 0) return []
	merged.sort((a, b) => (b.finalScore ?? 0) - (a.finalScore ?? 0) || (b.ts ?? 0) - (a.ts ?? 0))
	const kept = []
	let usedChars = 0
	for (let i = 0; i < merged.length; i += 1) {
		if (kept.length >= maxClues) break
		const len = Array.from('- ' + merged[i].line).length + 1
		if (kept.length > 0 && usedChars + len > maxChars) break
		kept.push(merged[i]); usedChars += len
	}
	return kept
}


function hasConflictingEntity(item) {
  return hasConflictingSubjectEntity(item.bestWindow, legacyDoc(item), { legacyEntityAlias: true, disableEntityUnitFilter: true })
}

function collectLegacyShapes({ store, home, prompt, windows, windowVectors, scope, standingFactKeys, preset, now, disableNewGuards = false }) {
	const profile = recallProfile(preset)
	const rProf = rerankProfileForPreset(preset)
	const w0 = windows[0] || prompt
	const legacyWideMerge = (outArr, list) => {
		const seen = new Set(outArr.map((c) => c.ref))
		for (const c of list) { if (c && c.ref && !seen.has(c.ref)) { seen.add(c.ref); outArr.push(c) } }
	}

	let baseUnsliced = []
	let wideLegacy = []
	if (windows.length <= 1) {
		const rec = buildProactiveRecall({ store, home, prompt, scope, queryVector: windowVectors[0] ?? null, preExtractedQuery: undefined, standingFactKeys, recallPreset: preset, now, markRefs: false, disableNewGuards, legacyHypotheticalGate: true, disableConfirmQuestionExempt: true })
		baseUnsliced = rec.items.map((it) => ({ ...it, bestWindow: cleanPromptText(w0) || w0 }))
		if (windowVectors[0]) legacyWideMerge(wideLegacy, collectWideRerankCandidates({ store, home, prompt, gateText: w0, scope, queryVector: windowVectors[0], standingFactKeys, recallPreset: preset, now, limit: 15, disableNewGuards, legacyHypotheticalGate: true, disableConfirmQuestionExempt: true }).filter((c, i, arr) => arr.findIndex((x) => x.ref === c.ref) === i).slice(0, 5))
	} else {
		const byRef = new Map()
		for (let i = 0; i < windows.length; i += 1) {
			const w = windows[i]
			const wq = extractRecallQuery(w)
			const rec = buildProactiveRecall({ store, home, prompt, gateText: w, scope, queryVector: windowVectors[i] ?? null, preExtractedQuery: wq, keywordQuery: wq, standingFactKeys, recallPreset: preset, now, markRefs: false, disableNewGuards, legacyHypotheticalGate: true, disableConfirmQuestionExempt: true })
			const cw = cleanPromptText(w) || w
			for (const item of rec.items) {
				const prev = byRef.get(item.ref)
				if (!prev || (item.finalScore ?? 0) > (prev.finalScore ?? 0)) byRef.set(item.ref, { ...item, bestWindow: cw })
			}
			if (windowVectors[i]) {
				const wl = collectWideRerankCandidates({ store, home, prompt, gateText: w, scope, queryVector: windowVectors[i], standingFactKeys, recallPreset: preset, now, limit: 15, disableNewGuards, legacyHypotheticalGate: true, disableConfirmQuestionExempt: true })
				const distinct = []
				for (const c of wl) { if (!distinct.some((x) => x.ref === c.ref)) distinct.push(c); if (distinct.length >= 4) break }
				legacyWideMerge(wideLegacy, distinct)
			}
		}
		baseUnsliced = deduplicateSemanticItems([...byRef.values()]).sort((a, b) => (b.finalScore ?? 0) - (a.finalScore ?? 0) || (b.ts ?? 0) - (a.ts ?? 0))
	}

	const baseLegacy = windows.length <= 1 ? baseUnsliced : baseUnsliced.slice(0, profile.maxClues)
	const makeLegacyPairs = (basePool, widePool, maxPairs, interleave) => {
		const bList = [...basePool]
		const wList = [...widePool].sort((a, b) => (b.vectorSim ?? 0) - (a.vectorSim ?? 0))
		const ordered = []
		if (interleave) {
			const n = Math.max(bList.length, wList.length)
			for (let i = 0; i < n; i += 1) { if (i < bList.length) ordered.push(bList[i]); if (i < wList.length) ordered.push(wList[i]) }
		} else ordered.push(...bList, ...wList)
		const entries = []
		const seen = new Set()
		for (const it of ordered) {
			if (!it.ref || seen.has(it.ref)) continue
			seen.add(it.ref)
			entries.push({ key: rerankCandidateKey(it), ref: it.ref, query: it.bestWindow || cleanPromptText(w0) || w0, doc: legacyDoc(it), _src: it })
			if (entries.length >= maxPairs) break
		}
		return entries
	}
	return {
		baseLegacy,
		baseUnsliced,
		wideLegacy,
		legacyPairs: makeLegacyPairs(baseLegacy, wideLegacy, 8, false),
		poolPairs: makeLegacyPairs(baseUnsliced, wideLegacy, rProf.maxPairs, true),
	}
}


export { legacyDoc, legacyAdjudicate, collectLegacyShapes }
