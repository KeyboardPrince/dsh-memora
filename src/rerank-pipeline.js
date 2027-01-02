import {
	buildProactiveRecall,
	buildRecallQueryWindows,
	buildSubQuestionQueries,
	buildRerankScoringPlan,
	buildLegacySubQuestionQueries,
	cleanPromptText,
	collectWideRerankCandidates,
	deduplicateSemanticItems,
	extractRecallQuery,
	rerankCandidateKey,
} from './proactive.js'
import { rerankProfileForPreset } from './rerank-protocol.js'

/**
 * Shared production-aligned multi-window candidate collection and CE scoring plan.
 * Used by index.js and evaluation scripts so scoring pool vs output budget never drift.
 * Note: does NOT slice baseItems to maxClues before CE; maxClues/maxChars apply only at final output.
 *
 * For multi-question windows, callers may pass precomputed `subQueryVectors` (Map of sub-question text ->
 * query embedding vector). Wide retrieval then runs per sub-question vector as well as per window vector,
 * with gateText kept as the full window so all Phase-1 gates and guards behave identically.
 * `legacyWideCollection: true` restores the pre-round-4 per-window limit=5 pool (baseline only).
 */
export function collectProactiveRerankCandidates(options = {}) {
  const prompt = typeof options.prompt === 'string' ? options.prompt : ''
  const windows = Array.isArray(options.windows) ? options.windows : buildRecallQueryWindows(prompt)
  const windowVectors = Array.isArray(options.windowVectors) ? options.windowVectors : []
  const recallPreset = options.recallPreset
  const standingFactKeys = options.standingFactKeys ?? null
  const buffer = options.buffer ?? null
  const sessionId = typeof options.sessionId === 'string' ? options.sessionId : ''
  const turnId = typeof options.turnId === 'string' ? options.turnId : ''
  const mutedRefs = Array.isArray(options.mutedRefs) ? options.mutedRefs : undefined
  const disableNewGuards = options.disableNewGuards === true
  const legacyHypotheticalGate = options.legacyHypotheticalGate === true
  const legacyWideCollection = options.legacyWideCollection === true
  const subQueryVectors = options.subQueryVectors instanceof Map ? options.subQueryVectors : null
  const canonicalSubQs = Array.isArray(options.subQuestions) && options.subQuestions.length > 0 ? options.subQuestions : buildSubQuestionQueries(prompt, 3)
  const keywordCache = options.keywordCache instanceof Map ? options.keywordCache : new Map()

  const commonRecall = (w, i) => {
    const cleanedW = cleanPromptText(w) || w
    const wQuery = extractRecallQuery(w)
    const recalled = buildProactiveRecall({
      store: options.store ?? null,
      home: options.home,
      prompt,
      gateText: w,
      scope: options.scope,
      queryVector: windowVectors[i] ?? null,
      preExtractedQuery: wQuery,
      keywordQuery: wQuery,
      keywordCache,
      standingFactKeys,
      buffer,
      sessionId,
      turnId,
      markRefs: false,
      recallPreset,
      mutedRefs,
      disableNewGuards,
      legacyHypotheticalGate,
      disableConfirmQuestionExempt: options.disableConfirmQuestionExempt === true,
      ...(options.now !== undefined ? { now: options.now } : {}),
    })
    return { items: recalled.items, cleanedW }
  }

  const wideForWindow = (w, i, limit, vectorOverride) => {
    const vec = vectorOverride !== undefined ? vectorOverride : windowVectors[i]
    if (vec === null || vec === undefined) return []
    return collectWideRerankCandidates({
      store: options.store ?? null,
      home: options.home,
      prompt,
      gateText: w,
      scope: options.scope,
      queryVector: vec,
      standingFactKeys,
      buffer,
      sessionId,
      turnId,
      recallPreset,
      mutedRefs,
      limit,
      disableNewGuards,
      legacyHypotheticalGate,
      disableConfirmQuestionExempt: options.disableConfirmQuestionExempt === true,
      ...(options.now !== undefined ? { now: options.now } : {}),
    })
  }

  const wideLimit = legacyWideCollection ? 5 : 8
  const collectWideAcrossWindows = (winList) => {
    const wideByKey = new Map()
    const putWide = (cand) => {
      const key = rerankCandidateKey(cand)
      if (!key) return
      const prev = wideByKey.get(key)
      if (!prev || (cand.vectorSim ?? 0) > (prev.vectorSim ?? 0)) wideByKey.set(key, cand)
    }
    for (let i = 0; i < winList.length; i += 1) {
      const w = winList[i]
      for (const cand of wideForWindow(w, i, wideLimit)) putWide(cand)
      if (!legacyWideCollection) {
        const cleanedW = cleanPromptText(w) || w
        const subQs = options.legacySubQuestionGrouping === true ? buildLegacySubQuestionQueries(w, 3) : canonicalSubQs
        for (const sq of subQs) {
          if (sq === cleanedW || (cleanPromptText(sq) || sq) === cleanedW) continue
          const sqVec = subQueryVectors ? subQueryVectors.get(sq) : null
          if (sqVec === null || sqVec === undefined) continue
          for (const cand of wideForWindow(w, i, wideLimit, sqVec)) putWide(cand)
        }
      }
    }
    return [...wideByKey.values()]
  }

  let baseItems = []
  let wideCandidates = []
  if (windows.length <= 1) {
    const w0 = windows[0] || prompt
    const r0 = commonRecall(w0, 0)
    baseItems = r0.items.map((it) => ({ ...it, bestWindow: r0.cleanedW }))
    if (legacyWideCollection) {
      wideCandidates = wideForWindow(w0, 0, 5)
    } else {
      wideCandidates = collectWideAcrossWindows([w0])
        .sort((a, b) => (b.vectorSim ?? 0) - (a.vectorSim ?? 0) || rerankCandidateKey(a).localeCompare(rerankCandidateKey(b)))
    }
  } else {
    const baseByRef = new Map()
    for (let i = 0; i < windows.length; i += 1) {
      const w = windows[i]
      const { items, cleanedW } = commonRecall(w, i)
      for (const item of items) {
        const key = item.ref || item.kind + ':' + (item.id ?? item.line)
        const prev = baseByRef.get(key)
        if (!prev || (item.finalScore ?? 0) > (prev.finalScore ?? 0)) {
          baseByRef.set(key, { ...item, bestWindow: cleanedW })
        }
      }
    }
    baseItems = deduplicateSemanticItems([...baseByRef.values()])
      .sort((a, b) => (b.finalScore ?? 0) - (a.finalScore ?? 0) || (b.ts ?? 0) - (a.ts ?? 0))
    wideCandidates = collectWideAcrossWindows(windows)
      .sort((a, b) => (b.vectorSim ?? 0) - (a.vectorSim ?? 0) || rerankCandidateKey(a).localeCompare(rerankCandidateKey(b)))
  }

  const rProf = rerankProfileForPreset(recallPreset)
  const fallbackQuery = cleanPromptText(windows[0] || prompt) || prompt
  const pairEntries = buildRerankScoringPlan({
    baseItems,
    wideCandidates,
    maxPairs: options.maxPairs ?? rProf.maxPairs,
    fallbackQuery,
    subQuestions: canonicalSubQs,
    legacySubQuestionGrouping: options.legacySubQuestionGrouping === true,
    legacyVariantMajorOrder: options.legacyVariantMajorOrder === true,
  })
  return { baseItems, wideCandidates, pairEntries }
}

/**
 * Async wrapper that precomputes extra sub-question embeddings in one batch (respecting budget) and delegates
 * to the synchronous collectProactiveRerankCandidates. Shared by production index.js and all evaluation scripts
 * so sub-question retrieval never drifts between production and benchmarks.
 */
export async function collectRerankCandidatesForTurn(options = {}) {
  const prompt = typeof options.prompt === 'string' ? options.prompt : ''
  const windows = Array.isArray(options.windows) ? options.windows : buildRecallQueryWindows(prompt)
  const subQueryVectors = new Map(options.subQueryVectors instanceof Map ? options.subQueryVectors : [])
  if (options.legacyWideCollection !== true && typeof options.embedBatch === 'function') {
    const extraSubQs = []
    const seen = new Set()
    if (options.legacySubQuestionGrouping === true) {
      for (const w of windows) {
        const cleanedW = cleanPromptText(w) || w
        for (const sq of buildLegacySubQuestionQueries(w, 3)) {
          if (sq === cleanedW || (cleanPromptText(sq) || sq) === cleanedW || seen.has(sq) || subQueryVectors.has(sq)) continue
          seen.add(sq)
          extraSubQs.push(sq)
        }
      }
    } else {
      const cleanedPrompt = cleanPromptText(prompt) || prompt
      for (const sq of buildSubQuestionQueries(prompt, 3)) {
        if (!sq || sq === cleanedPrompt || (cleanPromptText(sq) || sq) === cleanedPrompt || seen.has(sq) || subQueryVectors.has(sq)) continue
        seen.add(sq)
        extraSubQs.push(sq)
      }
    }
    const budgetMs = options.budgetMs
    const canSpendEmbed = !Number.isFinite(budgetMs) || budgetMs > 180
    if (extraSubQs.length > 0 && canSpendEmbed) {
      const waitMs = Number.isFinite(budgetMs) ? Math.min(Math.max(budgetMs - 120, 40), 180) : 600
      const vecs = await Promise.resolve(options.embedBatch(extraSubQs, { waitMs, mode: 'query' })).catch(() => null)
      if (Array.isArray(vecs)) {
        for (let i = 0; i < extraSubQs.length; i += 1) {
          if (vecs[i] !== null && vecs[i] !== undefined) subQueryVectors.set(extraSubQs[i], vecs[i])
        }
      }
    }
  }
  return collectProactiveRerankCandidates({ ...options, windows, subQueryVectors })
}
