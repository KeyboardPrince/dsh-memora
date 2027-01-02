#!/usr/bin/env node
/**
 * Holdout confirmation runner (single primary Cross-Encoder) with three comparable arms:
 *   prod_new      - current production (shared collector + adjudicator + active prompt/precision guards).
 *   prev_prod     - immediately preceding production: structural improvements kept, but legacy hypothetical gate
 *                   and no value-confirmation premise guard (legacyHypotheticalGate / disableValueConfirmationGuard).
 *   legacy_struct - legacy pair/adjudication comparator using legacy-rerank-baseline.mjs and current rerank threshold profile.
 * Primary comparison is prod_new minus (protocol.primaryBaseline || --baseline || prev_prod).
 * prevProdProfile: 'pre-guards' (round-3 baseline, default) or 'pre-round4-struct' (round-3 confirmed prod vs round-4 struct).
 * Verifies fixture SHA-256 against pre-registered protocol JSON BEFORE any model load or network access.
 */
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { createEvalEmbedder, importTransformersPackage, resolveEvalCacheDir } from './eval-embedder.mjs'
import { legacyAdjudicate, collectLegacyShapes } from './lib/legacy-rerank-baseline.mjs'
import { buildTopicAuxChunks, resolveTopicLocation, writeMuseFile } from '../src/muse-files.js'
import { CI_FIELDS, bootstrapCi, buildPositiveClusters, buildResampleIndexSets, computeMetrics, pairedDeltaCi, roundMetrics, summarizeGroup } from '../src/blind-metrics.js'
import { adjudicateProactiveWithRerank, aggregateRerankPairProbs, buildRecallQueryWindows, buildStandingFactKeys } from '../src/proactive.js'
import { collectProactiveRerankCandidates, collectRerankCandidatesForTurn } from '../src/rerank-pipeline.js'
import { DEFAULT_RERANK_MODEL_ID, DEFAULT_RERANK_THREADS } from '../src/rerank-protocol.js'
import { SCOPE_PROJECT } from '../src/scope.js'
import { ROLE_USER, openStore } from '../src/store.js'

const DAY_MS = 86_400_000
const FIXED_NOW = 1_760_000_000_000
const BOOTSTRAP_REPS = 5000
const BOOTSTRAP_SEED = 20270102

export const GROUP_IDS = {
	prodNew: 'prod_new',
	prevProd: 'prev_prod',
	legacyStruct: 'legacy_struct',
}

const GROUP_DESCRIPTIONS = {
	[GROUP_IDS.prodNew]: '当前生产：单主精排 + 结构优化 + 收窄后的假设类门控 + 数值确认前提护栏',
	[GROUP_IDS.prevProd]: '上一轮生产对照臂（具体行为由 prevProdProfile 指定：pre-guards 或 pre-round4-struct）',
	[GROUP_IDS.legacyStruct]: '更早旧结构：base 预截断、maxPairs=8、整窗口 query、全局平局弃权',
}

function flagValue(argv, name) {
	const prefix = name + '='
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i]
		if (arg === name && i + 1 < argv.length) return argv[i + 1]
		if (arg.startsWith(prefix)) return arg.slice(prefix.length)
	}
	return undefined
}

export function parseHoldoutCliArgs(argv = process.argv.slice(2)) {
	return {
		fixture: flagValue(argv, '--fixture'),
		protocol: flagValue(argv, '--protocol'),
		out: flagValue(argv, '--out') || 'holdout-recall-report.json',
		rawOut: flagValue(argv, '--raw-out') || 'holdout-recall-raw.json',
		cacheDir: flagValue(argv, '--cache-dir'),
		profileSelector: flagValue(argv, '--profile-selector') || flagValue(argv, '--profile'),
		offline: argv.includes('--offline'),
		preset: flagValue(argv, '--preset') || 'balanced',
		baseline: flagValue(argv, '--baseline'),
		prevProdProfile: flagValue(argv, '--prev-prod-profile'),
	}
}

function stableSigmoid(x) { return x >= 0 ? 1 / (1 + Math.exp(-x)) : Math.exp(x) / (1 + Math.exp(x)) }

export async function loadReranker({ modelId, cacheDir, offline }) {
  const tf = await importTransformersPackage()
  if (!tf) throw new Error('@huggingface/transformers is required for holdout reranking')
  tf.env.cacheDir = resolveEvalCacheDir({ cacheDir })
  tf.env.allowRemoteModels = !offline
  tf.env.useFSCache = true
  if (offline) tf.env.allowLocalModels = true
  const localOpts = offline ? { local_files_only: true } : {}
  const tokenizer = await tf.AutoTokenizer.from_pretrained(modelId, localOpts)
  const model = await tf.AutoModelForSequenceClassification.from_pretrained(modelId, {
    dtype: 'q8',
    ...localOpts,
    session_options: { intraOpNumThreads: DEFAULT_RERANK_THREADS, interOpNumThreads: 1 },
  })
  async function scorePairs(pairs) {
    const all = []
    for (let start = 0; start < pairs.length; start += 32) {
      const slice = pairs.slice(start, start + 32)
      const inputs = await tokenizer(slice.map((p) => p.query), { text_pair: slice.map((p) => p.doc), padding: true, truncation: true, max_length: 192 })
      const out = await model({ input_ids: inputs.input_ids, attention_mask: inputs.attention_mask, ...(inputs.token_type_ids ? { token_type_ids: inputs.token_type_ids } : {}) })
      const data = out.logits.data
      for (let i = 0; i < slice.length; i += 1) all.push(stableSigmoid(Number(data[i])))
    }
    return all
  }
  return { modelId, scorePairs }
}

function pairKeyOf(p) {
  return (p.key || p.ref) + '|' + p.query + '|' + p.doc
}

/** Return CE probabilities aligned 1:1 with pairEntries, using a shared query|doc cache across arms. */
async function scoreAligned(reranker, pairCache, pairEntries) {
  const pending = []
  const queued = new Set()
  for (const p of pairEntries) {
    const k = pairKeyOf(p)
    if (pairCache.has(k) || queued.has(k)) continue
    queued.add(k)
    pending.push({ k, pair: { query: p.query, doc: p.doc } })
  }
  if (pending.length > 0) {
    const probs = await reranker.scorePairs(pending.map((x) => x.pair))
    if (!Array.isArray(probs) || probs.length !== pending.length) throw new Error('Unexpected reranker result length')
    for (let i = 0; i < pending.length; i += 1) pairCache.set(pending[i].k, probs[i])
  }
  return pairEntries.map((p) => pairCache.get(pairKeyOf(p)))
}

function round4(n) { return Math.round(n * 10000) / 10000 }
function metricPoint(point, field) { return field === 'multiRecall' ? point.multiSlot.slotRecall : point[field] }

function deltaInterpretation(field, pointDelta, ci95) {
  let text = '差异不稳定（配对 95% CI 跨 0）'
  if (field === 'negativeInsertionRate') {
    text = ci95[0] > 0 ? '误插入增加（区间全正）' : ci95[1] < 0 ? '误插入减少（区间全负）' : '误插入变化不显著'
  } else {
    text = ci95[0] > 0 ? '改善稳定（95% CI 全正）' : ci95[1] < 0 ? '恶化稳定（95% CI 全负）' : '变化尚不显著（95% CI 跨 0）'
  }
  return (pointDelta > 0 ? '点差为正 ' : pointDelta < 0 ? '点差为负 ' : '点差为 0 ') + text
}

function tagsOf(c) {
  if (Array.isArray(c.tags)) return c.tags.map((t) => String(t))
  if (typeof c.tag === 'string' && c.tag) return [c.tag]
  if (typeof c.bucket === 'string' && c.bucket) return [c.bucket]
  return []
}

export async function main(argv = process.argv.slice(2)) {
  const cli = parseHoldoutCliArgs(argv)
  if (!cli.fixture) throw new Error('Missing required --fixture <path>')
  if (!cli.protocol) throw new Error('Missing required --protocol <path>')

  // Hash verification BEFORE any model load or network access.
  const fixturePath = resolve(cli.fixture)
  const protocolPath = resolve(cli.protocol)
  const protocolRef = (() => { const rel = relative(process.cwd(), protocolPath).replace(/\\/g, '/'); return rel.startsWith('..') || isAbsolute(rel) ? basename(protocolPath) : rel })()
  const fixtureBytes = readFileSync(fixturePath)
  const fixtureSha256 = createHash('sha256').update(fixtureBytes).digest('hex')
  const protocol = JSON.parse(readFileSync(protocolPath, 'utf8'))
  if (!protocol || typeof protocol.fixtureSha256 !== 'string' || fixtureSha256 !== protocol.fixtureSha256) {
    throw new Error('Fixture SHA-256 mismatch: actual=' + fixtureSha256 + ' expected=' + String(protocol && protocol.fixtureSha256))
  }
  const fixture = JSON.parse(fixtureBytes.toString('utf8'))
  const preset = cli.preset || 'balanced'
  const corpus = fixture.corpus || {}
  const now = FIXED_NOW
  const gScope = corpus.scope || { kind: SCOPE_PROJECT, key: 'blind_eval_scope' }
  const standingFactKeys = buildStandingFactKeys((corpus.standingDocs || []).map((d) => d.markdown || '').join('\n'))

  const embedder = await createEvalEmbedder({ requireRealModel: true, profileSelector: cli.profileSelector, cacheDir: cli.cacheDir, offline: cli.offline })
  const primaryReranker = await loadReranker({ modelId: DEFAULT_RERANK_MODEL_ID, cacheDir: cli.cacheDir, offline: cli.offline })
  const home = mkdtempSync(join(tmpdir(), 'dsh-memora-holdout-home-'))
  let store = null
  try {
    store = openStore(join(home, 'mind', 'mind.db'), { now: () => now })
    const labelToRef = new Map()

    for (const f of corpus.facts || []) {
      const isProj = f.scope !== 'person'
      const scopeKind = isProj ? 'project' : 'person'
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
      const scopeKind = isProj ? 'project' : 'person'
      const scopeKey = isProj ? gScope.key : ''
      for (const chunk of buildTopicAuxChunks({ topic: t.topic, content: t.content, scopeKind, scopeKey, updatedAt: now })) {
        const vec = await embedder.embedPassage(chunk.embedText)
        store.upsertAuxEmbedding({ refType: 'topic', refId: chunk.refId, scopeKind, scopeKey, embedding: vec, ts: chunk.ts ?? now })
      }
      labelToRef.set(t.label, 'topic:' + (isProj ? 'workspace' : 'global') + ':' + t.topic)
    }

    for (const r of corpus.raws || []) {
      const isProj = r.scope !== 'person'
      const rawId = store.insertRaw({ text: r.text, role: r.role === 'assistant' ? 'assistant' : ROLE_USER, scopeKind: isProj ? 'project' : 'person', scopeKey: isProj ? gScope.key : '', ts: now - 2 * DAY_MS })
      store.setRawEmbedding(rawId, await embedder.embedPassage(r.text))
    }

    const toCase = (c, i, kind) => ({
      id: String(c.id ?? kind + '-' + (i + 1)), kind, prompt: String(c.prompt ?? ''),
      tags: tagsOf(c), expectedLabels: Array.isArray(c.expectedLabels) ? c.expectedLabels.slice() : [],
      forbiddenLabels: Array.isArray(c.forbiddenLabels) ? c.forbiddenLabels.slice() : [],
    })
    const posCases = (fixture.positives || []).map((c, i) => toCase(c, i, 'positive'))
    const hardNegCases = (fixture.hardNegatives || []).map((c, i) => toCase(c, i, 'hard_negative'))
    const genericNegCases = (fixture.genericControls || []).map((c, i) => toCase(c, i, 'generic_control'))
    const trapNegCases = (fixture.cognitiveTraps || []).map((c, i) => toCase(c, i, 'cognitive_trap'))
    const cases = [...posCases, ...hardNegCases, ...genericNegCases, ...trapNegCases]

    for (const c of cases) {
      for (const label of [...c.expectedLabels, ...c.forbiddenLabels]) {
        if (!labelToRef.has(label)) throw new Error('Case ' + c.id + ' references unknown corpus label: ' + label)
      }
      c.expectedRefs = [...new Set(c.expectedLabels.map((l) => labelToRef.get(l)))]
      c.forbiddenRefs = [...new Set(c.forbiddenLabels.map((l) => labelToRef.get(l)))]
      if (c.kind === 'positive' && c.expectedRefs.length !== c.expectedLabels.length) {
        throw new Error('Case ' + c.id + ' expectedLabels mapped to duplicate/missing refs')
      }
    }

    const pairCache = new Map()
    const itemsByGroup = Object.fromEntries(Object.values(GROUP_IDS).map((g) => [g, []]))
    const rawCases = []

    for (const c of cases) {
      const rw = buildRecallQueryWindows(c.prompt)
      const windows = rw.length > 0 ? rw : [c.prompt]
      const qVecs = []
      for (const w of windows) qVecs.push(await embedder.embedQuery(w))

      const prevProdProfile = protocol.prevProdProfile || cli.prevProdProfile || 'pre-guards'
      if (prevProdProfile !== 'pre-guards' && prevProdProfile !== 'pre-round4-struct' && prevProdProfile !== 'pre-round5-struct') throw new Error('Unsupported prevProdProfile: ' + prevProdProfile)
      if (prevProdProfile === 'pre-round4-struct') {
        GROUP_DESCRIPTIONS[GROUP_IDS.prevProd] = '上一轮生产（第三轮确认后）：新门控+数值护栏保留，仅关闭本轮子问题宽检索/轮转/分组裁决/同槽去重'
      } else if (prevProdProfile === 'pre-round5-struct') {
        GROUP_DESCRIPTIONS[GROUP_IDS.prevProd] = '上一轮生产（第四轮确认后）：子问题宽检索/轮转/分组裁决/同槽去重保留，关闭本轮规范子问题统一、多分组宽豁免、求确认豁免与别名修正'
      }
      const prodSnap = await collectRerankCandidatesForTurn({ store, home, prompt: c.prompt, windows, windowVectors: qVecs, scope: gScope, standingFactKeys, recallPreset: preset, now, embedBatch: async (texts) => Promise.all(texts.map((t) => embedder.embedQuery(t))) })
      const prevSnap = prevProdProfile === 'pre-round5-struct'
        ? await collectRerankCandidatesForTurn({ store, home, prompt: c.prompt, windows, windowVectors: qVecs, scope: gScope, standingFactKeys, recallPreset: preset, now, disableConfirmQuestionExempt: true, legacySubQuestionGrouping: true, embedBatch: async (texts) => Promise.all(texts.map((t) => embedder.embedQuery(t))) })
        : prevProdProfile === 'pre-round4-struct'
          ? collectProactiveRerankCandidates({ store, home, prompt: c.prompt, windows, windowVectors: qVecs, scope: gScope, standingFactKeys, recallPreset: preset, now, disableConfirmQuestionExempt: true, legacyWideCollection: true, legacyVariantMajorOrder: true })
          : collectProactiveRerankCandidates({ store, home, prompt: c.prompt, windows, windowVectors: qVecs, scope: gScope, standingFactKeys, recallPreset: preset, disableConfirmQuestionExempt: true, legacyHypotheticalGate: true, legacyWideCollection: true, legacyVariantMajorOrder: true, now })
      const ls = collectLegacyShapes({ store, home, prompt: c.prompt, windows, windowVectors: qVecs, scope: gScope, standingFactKeys, preset, now })

      const prodProbs = await scoreAligned(primaryReranker, pairCache, prodSnap.pairEntries)
      const prevProbs = await scoreAligned(primaryReranker, pairCache, prevSnap.pairEntries)
      const legProbs = await scoreAligned(primaryReranker, pairCache, ls.legacyPairs)

      const prodCeMap = aggregateRerankPairProbs(prodSnap.pairEntries, prodProbs)
      const prevCeMap = aggregateRerankPairProbs(prevSnap.pairEntries, prevProbs)
      const legCeMap = new Map(ls.legacyPairs.map((p, i) => [p.ref, legProbs[i]]))

      itemsByGroup[GROUP_IDS.prodNew].push(adjudicateProactiveWithRerank({ baseItems: prodSnap.baseItems, wideCandidates: prodSnap.wideCandidates, ceProbsByRef: prodCeMap, pairEntries: prodSnap.pairEntries, pairProbs: prodProbs, recallPreset: preset, prompt: c.prompt }))
      itemsByGroup[GROUP_IDS.prevProd].push(prevProdProfile === 'pre-round5-struct'
        ? adjudicateProactiveWithRerank({ baseItems: prevSnap.baseItems, wideCandidates: prevSnap.wideCandidates, ceProbsByRef: prevCeMap, pairEntries: prevSnap.pairEntries, pairProbs: prevProbs, recallPreset: preset, prompt: c.prompt, disableConfirmQuestionExempt: true, disableMultiWideRescue: true, legacyEntityAlias: true, disableEntityUnitFilter: true, legacyValueGuardRules: true, legacyTopicDedupRules: true })
        : prevProdProfile === 'pre-round4-struct'
          ? adjudicateProactiveWithRerank({ baseItems: prevSnap.baseItems, wideCandidates: prevSnap.wideCandidates, ceProbsByRef: prevCeMap, recallPreset: preset, prompt: c.prompt, disableConfirmQuestionExempt: true, disableMultiWideRescue: true, legacyEntityAlias: true, disableEntityUnitFilter: true, legacyValueGuardRules: true, legacyTopicDedupRules: true, disableFactTopicDedup: true })
          : adjudicateProactiveWithRerank({ baseItems: prevSnap.baseItems, wideCandidates: prevSnap.wideCandidates, ceProbsByRef: prevCeMap, recallPreset: preset, prompt: c.prompt, disableConfirmQuestionExempt: true, disableMultiWideRescue: true, legacyEntityAlias: true, disableEntityUnitFilter: true, legacyValueGuardRules: true, legacyTopicDedupRules: true, disableValueConfirmationGuard: true, disableFactTopicDedup: true }))
      itemsByGroup[GROUP_IDS.legacyStruct].push(legacyAdjudicate({ baseItems: ls.baseLegacy, wideCandidates: ls.wideLegacy, ceProbsByRef: legCeMap, recallPreset: preset }))
    }

    for (let i = 0; i < cases.length; i += 1) {
      const c = cases[i]
      const rawEntry = { id: c.id, kind: c.kind, tags: c.tags, expectedLabels: c.expectedLabels, expectedRefs: c.expectedRefs, forbiddenLabels: c.forbiddenLabels, forbiddenRefs: c.forbiddenRefs, groups: {} }
      for (const gid of Object.values(GROUP_IDS)) {
        const items = itemsByGroup[gid][i]
        const refs = items.map((it) => it && it.ref).filter(Boolean)
        const uniqueDelivered = [...new Set(refs)]
        const tp = uniqueDelivered.filter((r) => c.expectedRefs.includes(r)).length
        rawEntry.groups[gid] = { refs, deliveredSlots: uniqueDelivered.length, tp, expectedSlots: c.kind === 'positive' ? c.expectedRefs.length : 0, allHit: c.kind === 'positive' ? tp === c.expectedRefs.length : null, forbiddenHits: uniqueDelivered.filter((r) => c.forbiddenRefs.includes(r)) }
      }
      rawCases.push(rawEntry)
    }

    const posRecordsByGroup = {}, negRecordsByGroup = {}
    for (const gid of Object.values(GROUP_IDS)) {
      posRecordsByGroup[gid] = posCases.map((c, i) => {
        const d = rawCases[posCases.indexOf(c)].groups[gid]
        return { tp: d.tp, expectedSlots: c.expectedRefs.length, deliveredSlots: d.deliveredSlots, allHit: d.allHit, anyHit: d.tp > 0, isMulti: c.expectedLabels.length >= 2, expectedLabels: c.expectedLabels }
      })
      const negList = [...hardNegCases, ...genericNegCases, ...trapNegCases]
      negRecordsByGroup[gid] = negList.map((c) => { const idx = cases.indexOf(c); return { deliveredSlots: rawCases[idx].groups[gid].deliveredSlots } })
    }

    const posAllIdx = posCases.map((_, i) => i)
    const negAllIdx = [...hardNegCases, ...genericNegCases, ...trapNegCases].map((_, i) => i)
    const clusters = buildPositiveClusters(posRecordsByGroup[GROUP_IDS.prodNew])
    const resamples = buildResampleIndexSets(posAllIdx.length, negAllIdx.length, clusters, BOOTSTRAP_REPS, BOOTSTRAP_SEED)
    const boots = {}, summaries = {}
    for (const gid of Object.values(GROUP_IDS)) {
      const s = summarizeGroup(posRecordsByGroup[gid], negRecordsByGroup[gid], resamples)
      boots[gid] = s.boot
      summaries[gid] = { point: s.point, ci: { ...s.ci, caseCoverageAllHit: bootstrapCi(s.boot, 'caseCoverageAllHit') } }
    }

    const makeComp = (otherId, label) => {
      const comp = { label, metrics: {} }
      for (const field of [...CI_FIELDS, 'caseCoverageAllHit']) {
        const delta = round4(metricPoint(summaries[GROUP_IDS.prodNew].point, field) - metricPoint(summaries[otherId].point, field))
        const ci95 = pairedDeltaCi(boots[GROUP_IDS.prodNew], boots[otherId], field)
        comp.metrics[field] = { pointDelta: delta, ci95, interpretation: deltaInterpretation(field, delta, ci95) }
      }
      return comp
    }
    const baselineId = protocol.primaryBaseline || cli.baseline || 'prev_prod'
    if (baselineId !== 'prev_prod' && baselineId !== 'legacy_struct') throw new Error('Unsupported baseline: ' + baselineId)
    const primaryKey = 'prod_new_vs_' + baselineId
    const comp = makeComp(GROUP_IDS[baselineId === 'prev_prod' ? 'prevProd' : 'legacyStruct'], 'prod_new 相对 ' + baselineId + '（同题配对）')
    const compVsLegacy = makeComp(GROUP_IDS.legacyStruct, 'prod_new 相对 legacy_struct（同题配对）')

    // Pre-registered confirmation summary (does not change any thresholds or code).
    const mF1 = comp.metrics.f1, mR = comp.metrics.slotRecall
    const confirmation = {
      primaryMetric: 'f1 paired delta CI',
      f1DeltaPositiveStable: mF1.ci95[0] > 0,
      recallDeltaPositiveStable: mR.ci95[0] > 0,
      multiFullHitDeltaPoint: comp.metrics.caseCoverageAllHit.pointDelta,
      newProdSlotRecall: summaries[GROUP_IDS.prodNew].point.slotRecall,
      newProdPrecision: summaries[GROUP_IDS.prodNew].point.slotPrecision,
      newProdF1: summaries[GROUP_IDS.prodNew].point.f1,
      newProdNegativeInsertionRate: summaries[GROUP_IDS.prodNew].point.negativeInsertionRate,
      negativeInsertionDelta: comp.metrics.negativeInsertionRate,
    }

    const allTags = [...new Set(cases.flatMap((c) => c.tags))].sort()
    const tagMetrics = {}
    for (const tag of allTags) {
      const pSub = posCases.map((c, i) => (c.tags.includes(tag) ? i : -1)).filter((i) => i >= 0)
      const nSub = [...hardNegCases, ...genericNegCases, ...trapNegCases].map((c, i) => (c.tags.includes(tag) ? i : -1)).filter((i) => i >= 0)
      tagMetrics[tag] = { positiveCount: pSub.length, negativeCount: nSub.length, groups: {}, pairedVsPrevProd: null }
      for (const gid of Object.values(GROUP_IDS)) tagMetrics[tag].groups[gid] = roundMetrics(computeMetrics(pSub, nSub, posRecordsByGroup[gid], negRecordsByGroup[gid]))
      const pSet = new Set(pSub), nSet = new Set(nSub)
      const subResamples = resamples.map((r) => ({ posIdx: r.posIdx.filter((i) => pSet.has(i)), negIdx: r.negIdx.filter((i) => nSet.has(i)) }))
      const subBoot = {}
      for (const gid of Object.values(GROUP_IDS)) subBoot[gid] = subResamples.map((r) => computeMetrics(r.posIdx, r.negIdx, posRecordsByGroup[gid], negRecordsByGroup[gid]))
      const pairedBlock = (otherId) => {
        const out = {}
        for (const field of ['slotRecall', 'slotPrecision', 'f1', 'negativeInsertionRate']) {
          const a = tagMetrics[tag].groups[GROUP_IDS.prodNew][field]
          const b = tagMetrics[tag].groups[otherId][field]
          out[field] = { pointDelta: round4(a - b), ci95: pairedDeltaCi(subBoot[GROUP_IDS.prodNew], subBoot[otherId], field) }
        }
        return out
      }
      tagMetrics[tag].pairedVsPrevProd = pairedBlock(GROUP_IDS.prevProd)
      tagMetrics[tag].pairedVsLegacyStruct = pairedBlock(GROUP_IDS.legacyStruct)
    }

    confirmation.regexInternalTag = tagMetrics.regex_sensitive_internal || null
    confirmation.wrongValueTag = tagMetrics.wrong_value_confirmation || null
    confirmation.unconfiguredValueTag = tagMetrics.unconfigured_value_confirmation || null

    const report = {
      generatedAt: new Date().toISOString(),
      fixtureSha256,
      protocolPath: protocolRef,
      preregisteredPrimaryComparison: protocol.primaryComparison || ('prod_new - ' + baselineId),
      baselineId,
      prevProdProfile: protocol.prevProdProfile || cli.prevProdProfile || 'pre-guards',
      models: { embedModelId: embedder.modelId || embedder.label || null, primaryReranker: DEFAULT_RERANK_MODEL_ID },
      preset,
      counts: {
        positives: posCases.length,
        multiSlotPositives: posCases.filter((c) => c.expectedLabels.length >= 2).length,
        hardNegatives: hardNegCases.length, genericControls: genericNegCases.length, cognitiveTraps: trapNegCases.length, totalCases: cases.length,
        distinctExpectedLabels: new Set(posCases.flatMap((c) => c.expectedLabels)).size, positiveClusters: clusters.length,
      },
      groups: summaries,
      comparisons: { [primaryKey]: comp, prod_new_vs_legacy_struct: compVsLegacy },
      confirmation,
      tagMetrics,
    }

    mkdirSync(dirname(resolve(cli.out)), { recursive: true })
    mkdirSync(dirname(resolve(cli.rawOut)), { recursive: true })
    writeFileSync(resolve(cli.out), JSON.stringify(report, null, 2) + '\n', 'utf8')
    writeFileSync(resolve(cli.rawOut), JSON.stringify(rawCases, null, 2) + '\n', 'utf8')
    return report
  } finally {
    if (store) { try { store.close() } catch { /* ignore */ } }
    rmSync(home, { recursive: true, force: true })
  }
}

const isDirectRun = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url
if (isDirectRun) {
  main().catch((err) => { console.error(err && err.stack ? err.stack : String(err)); process.exitCode = 1 })
}
