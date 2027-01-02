#!/usr/bin/env node
/**
 * Development-set (550) grouped cross-validation for rerank structural optimization.
 * Arms:
 *   legacy   - pre-optimization retrieval/adjudication structure (base pre-cut maxClues, wide collapsed by ref,
 *              maxPairs=8, unfocused window query, global topGap/peer guards, unscored-base auto-keep).
 *   pool_pkg1 - package 1 only on legacy wide/query/doc: unsliced base pool, interleaved maxPairs=14 pool,
 *              competing-cluster adjudication, no unscored auto-keep.
 *   full_pkg12 - packages 1+2 via shared production collector/adjudicator (multi-chunk wide, focused query/doc).
 * Grouping: cases sharing expectedLabels OR forbiddenLabels are unioned into the same group so related
 * paraphrases/negatives never cross train/test folds. CE pair scores are computed once per unique (query, doc).
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { createEvalEmbedder, importTransformersPackage, resolveEvalCacheDir } from './eval-embedder.mjs'
import { buildTopicAuxChunks, resolveTopicLocation, writeMuseFile } from '../src/muse-files.js'
import {
	adjudicateProactiveWithRerank,
	aggregateRerankPairProbs,
	buildProactiveRecall,
	buildRecallQueryWindows,
	buildStandingFactKeys,
	cleanPromptText,
	collectWideRerankCandidates,
	hasConflictingSubjectEntity,
	deduplicateSemanticItems,
	rerankCandidateKey,
} from '../src/proactive.js'
import { collectRerankCandidatesForTurn } from '../src/rerank-pipeline.js'
import { legacyAdjudicate, collectLegacyShapes } from './lib/legacy-rerank-baseline.mjs'
import { recallProfile } from '../src/recall-presets.js'
import { DEFAULT_RERANK_MODEL_ID, DEFAULT_RERANK_THREADS, rerankProfileForPreset, stripTopicMarkdownForRerank } from '../src/rerank-protocol.js'
import { SCOPE_PERSON, SCOPE_PROJECT } from '../src/scope.js'
import { ROLE_USER, openStore } from '../src/store.js'
import {
	buildPositiveClusters,
	buildResampleIndexSets,
	computeMetrics,
	pairedDeltaCi,
	roundMetrics,
	summarizeGroup,
} from '../src/blind-metrics.js'

const DAY_MS = 24 * 60 * 60 * 1000
const ARMS = ['legacy', 'full_pkg12']

function argVal(argv, name, fallback = null) {
	for (let i = 0; i < argv.length; i += 1) {
		if (argv[i] === name && i + 1 < argv.length) return argv[i + 1]
		if (argv[i].startsWith(name + '=')) return argv[i].slice(name.length + 1)
	}
	return fallback
}

function sigmoid(x) { return 1 / (1 + Math.exp(-x)) }

async function createBatchReranker({ cacheDir, offline, batchSize }) {
	const tf = await importTransformersPackage()
	if (!tf) throw new Error('@huggingface/transformers required')
	const safeCache = resolveEvalCacheDir({ cacheDir })
	tf.env.cacheDir = safeCache
	tf.env.useFSCache = true
	if (offline) { tf.env.allowRemoteModels = false; tf.env.allowLocalModels = true }
	const localOpts = offline ? { local_files_only: true } : undefined
	const tokenizer = await tf.AutoTokenizer.from_pretrained(DEFAULT_RERANK_MODEL_ID, localOpts)
	const model = await tf.AutoModelForSequenceClassification.from_pretrained(DEFAULT_RERANK_MODEL_ID, {
		dtype: 'q8',
		...(localOpts || {}),
		session_options: { intraOpNumThreads: DEFAULT_RERANK_THREADS, interOpNumThreads: 1 },
	})
	return {
		modelId: DEFAULT_RERANK_MODEL_ID,
		async scoreBatch(pairs) {
			if (!pairs.length) return []
			const inputs = await tokenizer(pairs.map((p) => p.query), { text_pair: pairs.map((p) => p.doc), padding: true, truncation: true, max_length: 192 })
			const out = await model({ input_ids: inputs.input_ids, attention_mask: inputs.attention_mask, ...(inputs.token_type_ids ? { token_type_ids: inputs.token_type_ids } : {}) })
			const data = out.logits.data
			const probs = []
			for (let i = 0; i < pairs.length; i += 1) probs.push(sigmoid(Number(data[i])))
			return probs
		},
		batchSize,
	}
}

function buildPosNegRecords(cases, itemsByCaseIdx) {
	const posRecords = [], negRecords = []
	const posIdxOfCase = new Map(), negIdxOfCase = new Map()
	const negByKind = { hard_negative: { n: 0, inj: 0, forb: 0 }, generic_control: { n: 0, inj: 0, forb: 0 }, cognitive_trap: { n: 0, inj: 0, forb: 0 } }
	cases.forEach((c, i) => {
		const items = itemsByCaseIdx[i] || []
		const refs = [...new Set(items.map((it) => it.ref).filter(Boolean))]
		const expSet = new Set(c.expectedRefs)
		const tp = refs.filter((r) => expSet.has(r)).length
		if (c.kind === 'positive') {
			posIdxOfCase.set(i, posRecords.length)
			posRecords.push({ tp, expectedSlots: c.expectedRefs.length, deliveredSlots: refs.length, allHit: tp === c.expectedRefs.length && c.expectedRefs.length > 0, anyHit: tp > 0, isMulti: c.expectedRefs.length >= 2, expectedLabels: c.expectedLabels })
		} else {
			negIdxOfCase.set(i, negRecords.length)
			const forb = refs.filter((r) => c.forbiddenRefs.includes(r)).length
			negRecords.push({ deliveredSlots: refs.length })
			const nk = negByKind[c.kind]
			if (nk) { nk.n += 1; if (refs.length > 0) nk.inj += 1; if (forb > 0) nk.forb += 1 }
		}
	})
	return { posRecords, negRecords, posIdxOfCase, negIdxOfCase, negByKind }
}

function metricsForCaseIndices(cases, recBundle, caseIndices) {
	const posIdx = [], negIdx = []
	for (const ci of caseIndices) {
		if (recBundle.posIdxOfCase.has(ci)) posIdx.push(recBundle.posIdxOfCase.get(ci))
		if (recBundle.negIdxOfCase.has(ci)) negIdx.push(recBundle.negIdxOfCase.get(ci))
	}
	return computeMetrics(posIdx, negIdx, recBundle.posRecords, recBundle.negRecords)
}

export async function main() {
	const argv = process.argv.slice(2)
	const fixturePath = argVal(argv, '--fixture', 'test/fixtures/proactive-unified-bench.json')
	const outPath = argVal(argv, '--out', 'docs/proactive-structural-cv.json')
	const cacheDir = argVal(argv, '--cache-dir', undefined)
	const offline = argv.includes('--offline')
	const preset = argVal(argv, '--preset', 'balanced')
	const K = Number(argVal(argv, '--folds', '5'))
	const reps = Number(argVal(argv, '--reps', '3000'))
	const batchSize = Number(argVal(argv, '--batch-size', '32'))
	const tStart = performance.now()
	const fixture = JSON.parse(readFileSync(fixturePath, 'utf8'))
	const corpus = fixture.corpus || {}
	const now = 1_740_000_000_000
	const gScope = corpus.scope || { kind: SCOPE_PROJECT, key: 'eval_proj_v2' }
	const standingText = (corpus.standingDocs || []).map((d) => d.markdown || '').join('\n')
	const standingFactKeys = buildStandingFactKeys(standingText)

	const embedder = await createEvalEmbedder({ requireRealModel: true, cacheDir, offline })
	const home = mkdtempSync(join(tmpdir(), 'dsh-dev-cv-home-'))
	let store = null
	try {
		store = openStore(join(home, 'mind', 'mind.db'), { now: () => now })
		const labelToRef = new Map()
		for (const f of corpus.facts || []) {
			const isProj = f.scope !== 'person'
			const scopeKind = isProj ? SCOPE_PROJECT : SCOPE_PERSON
			const scopeKey = isProj ? gScope.key : ''
			const summary = f.summary || (f.subject + ' · ' + f.predicate + '：' + f.object)
			const vec = await embedder.embedPassage(summary)
			const rec = store.upsertFact({ scopeKind, scopeKey, subject: f.subject, predicate: f.predicate, object: f.object, summary, eventTs: now - 2 * DAY_MS })
			store.upsertAuxEmbedding({ refType: 'fact', refId: String(rec.id), scopeKind, scopeKey, embedding: vec, ts: now - 2 * DAY_MS })
			const rawId = store.insertRaw({ text: summary, role: ROLE_USER, scopeKind, scopeKey, ts: now - 2 * DAY_MS })
			store.setRawEmbedding(rawId, vec)
			labelToRef.set(f.label, 'fact:' + rec.id)
		}
		for (const t of corpus.topics || []) {
			const isProj = t.scope === 'workspace'
			const loc = isProj ? resolveTopicLocation(home, { scopeKey: gScope.key, topic: t.topic }) : resolveTopicLocation(home, { topic: t.topic })
			writeMuseFile(loc.path, t.content)
			const scopeKind = isProj ? SCOPE_PROJECT : SCOPE_PERSON
			const scopeKey = isProj ? gScope.key : ''
			const chunks = buildTopicAuxChunks({ topic: t.topic, content: t.content, scopeKind, scopeKey, updatedAt: now })
			for (const chunk of chunks) {
				const vec = await embedder.embedPassage(chunk.embedText)
				store.upsertAuxEmbedding({ refType: 'topic', refId: chunk.refId, scopeKind, scopeKey, embedding: vec, ts: chunk.ts ?? now })
			}
			labelToRef.set(t.label, 'topic:' + (isProj ? 'workspace' : 'global') + ':' + t.topic)
		}
		for (const r of corpus.raws || []) {
			const isProj = r.scope !== 'person'
			const scopeKind = isProj ? SCOPE_PROJECT : SCOPE_PERSON
			const scopeKey = isProj ? gScope.key : ''
			const rawId = store.insertRaw({ text: r.text, role: r.role === 'assistant' ? 'assistant' : ROLE_USER, scopeKind, scopeKey, ts: now - 2 * DAY_MS })
			store.setRawEmbedding(rawId, await embedder.embedPassage(r.text))
		}
		for (const d of corpus.digests || []) {
			const isProj = d.scope !== 'person'
			const scopeKind = isProj ? SCOPE_PROJECT : SCOPE_PERSON
			const scopeKey = isProj ? gScope.key : ''
			const digId = store.insertToolDigest({ sessionId: 'cv-' + d.label, seq: 1, ts: now - 2 * DAY_MS, scopeKind, scopeKey, summary: d.summary, entities: [] })
			store.upsertAuxEmbedding({ refType: 'digest', refId: String(digId), scopeKind, scopeKey, embedding: await embedder.embedPassage(d.summary), ts: now - 2 * DAY_MS })
		}

		const toCase = (c, kind) => ({
			id: String(c.id), kind, prompt: c.prompt, track: c.track || '', bucket: c.bucket || '',
			expectedLabels: (c.expectedLabels || []).slice(), forbiddenLabels: (c.forbiddenLabels || []).slice(),
			expectedRefs: [...new Set((c.expectedLabels || []).map((l) => labelToRef.get(l)).filter(Boolean))],
			forbiddenRefs: [...new Set((c.forbiddenLabels || []).map((l) => labelToRef.get(l)).filter(Boolean))],
		})
		const cases = [
			...(fixture.positives || []).map((c) => toCase(c, 'positive')),
			...(fixture.hardNegatives || []).map((c) => toCase(c, 'hard_negative')),
			...(fixture.genericControls || []).map((c) => toCase(c, 'generic_control')),
			...(fixture.cognitiveTraps || []).map((c) => toCase(c, 'cognitive_trap')),
		]

		// Synthetic dev-only multi-intent composition: pair dev positives i with i+150 (disjoint target labels).
		const posCasesOnly = cases.filter((c) => c.kind === 'positive')
		const multiCases = Array.from({ length: Math.floor(posCasesOnly.length / 2) }, (_, i) => {
			const a = posCasesOnly[i], b = posCasesOnly[i + Math.floor(posCasesOnly.length / 2)]
			return { id: 'syn_multi_' + i, kind: 'positive', prompt: a.prompt + '；另外，' + b.prompt, expectedLabels: [...a.expectedLabels, ...b.expectedLabels], forbiddenLabels: [], expectedRefs: [...new Set([...a.expectedRefs, ...b.expectedRefs])], forbiddenRefs: [] }
		})

		const pairTexts = new Map()
		const pairTextList = []
		const registerPairs = (entries) => entries.map((e) => {
			const pk = e.query + '||' + e.doc
			let pi = pairTexts.get(pk)
			if (pi === undefined) { pi = pairTextList.length; pairTexts.set(pk, pi); pairTextList.push({ query: e.query, doc: e.doc }) }
			return { key: e.key, ref: e.ref, query: e.query, pairIdx: pi }
		})

		const armRefs = { legacy: [], full_pkg12: [] }
		const armPairMaps = { legacy: [], full_pkg12: [] }
		const armBaseWide = { legacy: [], full_pkg12: [] }
		const vecCache = new Map()
		const collectOne = async (c) => {
			const rw = buildRecallQueryWindows(c.prompt)
			const windows = rw.length > 0 ? rw : [c.prompt]
			const windowVectors = []
			for (const w of windows) {
				if (!vecCache.has(w)) vecCache.set(w, await embedder.embedQuery(w))
				windowVectors.push(vecCache.get(w))
			}
			const ls = collectLegacyShapes({ store, home, prompt: c.prompt, windows, windowVectors, scope: gScope, standingFactKeys, preset, now })
			const fs = await collectRerankCandidatesForTurn({ store, home, prompt: c.prompt, windows, windowVectors, scope: gScope, standingFactKeys, recallPreset: preset, now, embedBatch: async (texts) => Promise.all(texts.map((t) => embedder.embedQuery(t))) })
			return {
				legacy: { rows: registerPairs(ls.legacyPairs), baseItems: ls.baseLegacy, wideCandidates: ls.wideLegacy },
				full_pkg12: { rows: registerPairs(fs.pairEntries), baseItems: fs.baseItems, wideCandidates: fs.wideCandidates },
			}
		}
		console.log('Collecting candidates and pairs for ' + cases.length + ' cases...')
		for (let ci = 0; ci < cases.length; ci += 1) {
			const one = await collectOne(cases[ci])
			for (const arm of ARMS) {
				armPairMaps[arm].push(one[arm].rows)
				armBaseWide[arm].push({ baseItems: one[arm].baseItems, wideCandidates: one[arm].wideCandidates })
			}
			if ((ci + 1) % 100 === 0) console.log('  cases ' + (ci + 1) + '/' + cases.length + ', unique pairs=' + pairTextList.length)
		}
		const multiSnaps = []
		for (const mc of multiCases) multiSnaps.push(await collectOne(mc))

		const reranker = await createBatchReranker({ cacheDir, offline, batchSize })
		const pairProbs = new Array(pairTextList.length)
		const totalBatches = Math.ceil(pairTextList.length / batchSize)
		for (let b = 0; b < totalBatches; b += 1) {
			const slice = pairTextList.slice(b * batchSize, (b + 1) * batchSize)
			const probs = await reranker.scoreBatch(slice)
			for (let i = 0; i < probs.length; i += 1) pairProbs[b * batchSize + i] = probs[i]
			if ((b + 1) % 25 === 0 || b === totalBatches - 1) console.log('  CE batches ' + (b + 1) + '/' + totalBatches + ', elapsed=' + Math.round((performance.now() - tStart) / 1000) + 's')
		}

		for (const arm of ARMS) {
			for (let ci = 0; ci < cases.length; ci += 1) {
				const map = new Map()
				if (arm === 'legacy') { for (const e of armPairMaps[arm][ci]) map.set(e.ref, pairProbs[e.pairIdx]) }
				else { for (const [k, v] of aggregateRerankPairProbs(armPairMaps[arm][ci], armPairMaps[arm][ci].map((e) => pairProbs[e.pairIdx]))) map.set(k, v) }
				const bw = armBaseWide[arm][ci]
				let items
				if (arm === 'legacy') items = legacyAdjudicate({ baseItems: bw.baseItems, wideCandidates: bw.wideCandidates, ceProbsByRef: map, recallPreset: preset })
				else items = adjudicateProactiveWithRerank({ baseItems: bw.baseItems, wideCandidates: bw.wideCandidates, ceProbsByRef: map, pairEntries: armPairMaps[arm][ci], pairProbs: armPairMaps[arm][ci].map((e) => pairProbs[e.pairIdx]), recallPreset: preset, prompt: cases[ci].prompt })
				armRefs[arm].push(items)
			}
		}

		const recs = Object.fromEntries(ARMS.map((arm) => [arm, buildPosNegRecords(cases, armRefs[arm])]))
		const posClusters = buildPositiveClusters(recs.legacy.posRecords)
		const resamples = buildResampleIndexSets(recs.legacy.posRecords.length, recs.legacy.negRecords.length, posClusters, reps, 20270102)
		const summaries = {}
		const cleanSum = (s) => ({ point: s.point, ci: s.ci })
		for (const arm of ARMS) summaries[arm] = cleanSum(summarizeGroup(recs[arm].posRecords, recs[arm].negRecords, resamples))
		const comparisons = {}
		const fields = ['slotRecall', 'slotPrecision', 'f1', 'negativeInsertionRate']
		for (const arm of ['full_pkg12']) {
			const a = summarizeGroup(recs[arm].posRecords, recs[arm].negRecords, resamples).boot
			const b = summarizeGroup(recs.legacy.posRecords, recs.legacy.negRecords, resamples).boot
			const entry = { pointDelta: {}, ci95: {} }
			const pa = summaries[arm].point, pb = summaries.legacy.point
			const pMap = { slotRecall: 'slotRecall', slotPrecision: 'slotPrecision', f1: 'f1', negativeInsertionRate: 'negativeInsertionRate' }
			for (const f of fields) {
				const d = Math.round((pa[pMap[f]] - pb[pMap[f]]) * 10000) / 10000
				entry.pointDelta[f] = d
				entry.ci95[f] = pairedDeltaCi(a, b, f)
			}
			comparisons[arm + '_minus_legacy'] = entry
		}

		// Grouped 5-fold CV by connected components of shared expected/forbidden labels.
		const parent = cases.map((_, i) => i)
		const find = (i) => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i] } return i }
		const labelFirstCase = new Map()
		for (let i = 0; i < cases.length; i += 1) {
			for (const lab of [...cases[i].expectedLabels.map((x) => 'e:' + x), ...cases[i].forbiddenLabels.map((x) => 'f:' + x)]) {
				if (!labelFirstCase.has(lab)) labelFirstCase.set(lab, i)
				const a = find(i), b = find(labelFirstCase.get(lab))
				if (a !== b) parent[b] = a
			}
		}
		const groupsMap = new Map()
		for (let i = 0; i < cases.length; i += 1) { const r = find(i); if (!groupsMap.has(r)) groupsMap.set(r, []); groupsMap.get(r).push(i) }
		const components = [...groupsMap.values()].sort((a, b) => b.length - a.length || a[0] - b[0])
		const foldLists = Array.from({ length: K }, () => [])
		for (const comp of components) {
			let bestF = 0
			for (let f = 1; f < K; f += 1) if (foldLists[f].length < foldLists[bestF].length) bestF = f
			foldLists[bestF].push(...comp)
		}
		const oofChosen = new Array(cases.length).fill(null)
		const foldReport = []
		for (let f = 0; f < K; f += 1) {
			const testIdx = foldLists[f].slice().sort((a, b) => a - b)
			const testSet = new Set(testIdx)
			const trainIdx = cases.map((_, i) => i).filter((i) => !testSet.has(i))
			const scores = {}
			for (const arm of ARMS) {
				const m = metricsForCaseIndices(cases, recs[arm], trainIdx)
				scores[arm] = { f1: m.f1, slotRecall: m.slotRecall, slotPrecision: m.slotPrecision, negativeInsertionRate: m.negativeInsertionRate }
			}
			const ranked = ARMS.slice().sort((a, b) => scores[b].f1 - scores[a].f1 || scores[a].negativeInsertionRate - scores[b].negativeInsertionRate)
			const chosen = ranked[0]
			for (const ci of testIdx) oofChosen[ci] = chosen
			const heldOut = {}
			for (const arm of ARMS) heldOut[arm] = roundMetrics(metricsForCaseIndices(cases, recs[arm], testIdx))
			foldReport.push({ fold: f, cases: testIdx.length, groups: components.filter((g) => testSet.has(g[0])).length, trainSelected: chosen, trainScores: scores, heldOut })
		}
		const oofPosRecords = [], oofNegRecords = []
		const oofPosCaseIdx = new Map(), oofNegCaseIdx = new Map()
		cases.forEach((c, i) => {
			const chosen = oofChosen[i]
			const r = recs[chosen]
			if (c.kind === 'positive') { oofPosCaseIdx.set(i, oofPosRecords.length); oofPosRecords.push(r.posRecords[r.posIdxOfCase.get(i)]) }
			else { oofNegCaseIdx.set(i, oofNegRecords.length); oofNegRecords.push(r.negRecords[r.negIdxOfCase.get(i)]) }
		})
		const oofAllCaseIdx = cases.map((_, i) => i)
		const oofPosIdx = oofAllCaseIdx.filter((i) => oofPosCaseIdx.has(i)).map((i) => oofPosCaseIdx.get(i))
		const oofNegIdx = oofAllCaseIdx.filter((i) => oofNegCaseIdx.has(i)).map((i) => oofNegCaseIdx.get(i))
		const cvSelectedOof = roundMetrics(computeMetrics(oofPosIdx, oofNegIdx, oofPosRecords, oofNegRecords))

		const multiRecs = Object.fromEntries(ARMS.map((arm) => [arm, buildPosNegRecords(multiCases, armRefsMulti(multiCases, multiSnaps, arm))]))
		const multiClusters = buildPositiveClusters(multiRecs.legacy.posRecords)
		const multiResamples = buildResampleIndexSets(multiRecs.legacy.posRecords.length, multiRecs.legacy.negRecords.length, multiClusters, reps, 20270103)
		const multiSummaries = Object.fromEntries(ARMS.map((arm) => [arm, cleanSum(summarizeGroup(multiRecs[arm].posRecords, multiRecs[arm].negRecords, multiResamples))]))
		const mA = summarizeGroup(multiRecs.full_pkg12.posRecords, multiRecs.full_pkg12.negRecords, multiResamples).boot
		const mB = summarizeGroup(multiRecs.legacy.posRecords, multiRecs.legacy.negRecords, multiResamples).boot
		const mP = multiSummaries.full_pkg12.point, mL = multiSummaries.legacy.point
		const syntheticDevMulti = {
			cases: multiCases.length, expectedSlots: multiCases.reduce((s, c) => s + c.expectedRefs.length, 0),
			note: 'Dev-only synthetic concatenation of disjoint dev positive pairs; used for mechanism diagnosis, not independent blind proof.',
			arms: multiSummaries,
			comparisonFullMinusLegacy: {
				pointDelta: { slotRecall: Math.round((mP.slotRecall - mL.slotRecall) * 10000) / 10000, slotPrecision: Math.round((mP.slotPrecision - mL.slotPrecision) * 10000) / 10000, f1: Math.round((mP.f1 - mL.f1) * 10000) / 10000, caseCoverageAllHit: Math.round((mP.caseCoverageAllHit - mL.caseCoverageAllHit) * 10000) / 10000 },
				ci95: { slotRecall: pairedDeltaCi(mA, mB, 'slotRecall'), f1: pairedDeltaCi(mA, mB, 'f1') },
			},
		}

		const negBreakdown = {}
		for (const arm of ARMS) negBreakdown[arm] = recs[arm].negByKind
		function armRefsMulti(mCases, snaps, arm) {
			return snaps.map((sn, i) => {
				const map = new Map()
				if (arm === 'legacy') { for (const e of sn[arm].rows) map.set(e.ref, pairProbs[e.pairIdx]) }
				else { for (const [k, v] of aggregateRerankPairProbs(sn[arm].rows, sn[arm].rows.map((e) => pairProbs[e.pairIdx]))) map.set(k, v) }
				if (arm === 'legacy') return legacyAdjudicate({ baseItems: sn[arm].baseItems, wideCandidates: sn[arm].wideCandidates, ceProbsByRef: map, recallPreset: preset })
				return adjudicateProactiveWithRerank({ baseItems: sn[arm].baseItems, wideCandidates: sn[arm].wideCandidates, ceProbsByRef: map, pairEntries: sn[arm].rows, pairProbs: sn[arm].rows.map((e) => pairProbs[e.pairIdx]), recallPreset: preset, prompt: mCases[i].prompt })
			})
		}
		const report = {
			fixture: fixturePath,
			preset,
			modelId: reranker.modelId,
			uniquePairsScored: pairTextList.length,
			caseCounts: { total: cases.length, positives: recs.legacy.posRecords.length, negatives: recs.legacy.negRecords.length },
			note: 'Dev-set sample-internal cross-validation grouped by shared expected/forbidden target labels (not blind proof).',
			arms: summaries,
			comparisons,
			negBreakdown,
			syntheticDevMulti,
			groupedCv: { folds: K, groupCount: components.length, foldReport, cvSelectedOof, oofArmCounts: Object.fromEntries(ARMS.map((a) => [a, oofChosen.filter((x) => x === a).length])) },
		}
		writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n', 'utf8')
		console.log(JSON.stringify({ arms: Object.fromEntries(ARMS.map((a) => [a, summaries[a].point])), comparisons, cvSelectedOof, oofArmCounts: report.groupedCv.oofArmCounts, negBreakdown }, null, 1))
		console.log('Wrote ' + resolve(outPath) + ' in ' + Math.round((performance.now() - tStart) / 1000) + 's')
	} finally {
		if (store) store.close()
		rmSync(home, { recursive: true, force: true })
	}
}

if (process.argv[1] && resolve(process.argv[1]).endsWith('eval-dev-grouped-cv.mjs')) {
  main().catch((err) => { console.error(err); process.exit(1) })
}
