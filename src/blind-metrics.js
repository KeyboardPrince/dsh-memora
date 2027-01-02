/** Pure metrics, target-memory cluster partitioning, and paired cluster bootstrap for blind eval. */

function makeLcg(seed) {
  let state = (seed % 2147483646) + 1
  return () => {
    state = (state * 48271) % 2147483647
    return (state - 1) / 2147483646
  }
}

export function computeMetrics(posIdx, negIdx, posRecords, negRecords) {
  let tp = 0, exp = 0, del = 0, allHit = 0, anyHit = 0
  let mCases = 0, mExp = 0, mDel = 0, mTp = 0, mAllHit = 0
  for (const idx of posIdx) {
    const r = posRecords[idx]
    if (!r) continue
    tp += r.tp
    exp += r.expectedSlots
    del += r.deliveredSlots
    if (r.allHit) allHit += 1
    if (r.anyHit) anyHit += 1
    if (r.isMulti) {
      mCases += 1
      mExp += r.expectedSlots
      mDel += r.deliveredSlots
      mTp += r.tp
      if (r.allHit) mAllHit += 1
    }
  }
  let negInj = 0, negSlots = 0
  for (const idx of negIdx) {
    const r = negRecords[idx]
    if (!r) continue
    negSlots += r.deliveredSlots
    if (r.deliveredSlots > 0) negInj += 1
  }
  const precision = del > 0 ? tp / del : 0
  const recall = exp > 0 ? tp / exp : 0
  const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0
  const mPrec = mDel > 0 ? mTp / mDel : 0
  const mRec = mExp > 0 ? mTp / mExp : 0
  const mF1 = mPrec + mRec > 0 ? (2 * mPrec * mRec) / (mPrec + mRec) : 0
  return {
    positiveCases: posIdx.length,
    expectedSlots: exp,
    deliveredSlots: del,
    tp,
    slotPrecision: precision,
    slotRecall: recall,
    f1,
    anyHitRate: posIdx.length ? anyHit / posIdx.length : 0,
    caseCoverageAllHit: posIdx.length ? allHit / posIdx.length : 0,
    multiSlot: {
      cases: mCases, expectedSlots: mExp, deliveredSlots: mDel, tp: mTp,
      slotRecall: mRec, slotPrecision: mPrec, f1: mF1,
      allHitRate: mCases ? mAllHit / mCases : 0,
    },
    negativeCases: negIdx.length,
    negativeInjectedCases: negInj,
    negativeSlots: negSlots,
    negativeInsertionRate: negIdx.length ? negInj / negIdx.length : 0,
  }
}

export function roundMetrics(m) {
  const r4 = (x) => Math.round(x * 10000) / 10000
  const copy = JSON.parse(JSON.stringify(m))
  for (const k of ["slotPrecision", "slotRecall", "f1", "anyHitRate", "caseCoverageAllHit", "negativeInsertionRate"]) {
    if (typeof copy[k] === "number") copy[k] = r4(copy[k])
  }
  for (const k of ["slotRecall", "slotPrecision", "f1", "allHitRate"]) copy.multiSlot[k] = r4(copy.multiSlot[k])
  return copy
}

/** Connected components of co-occurring expected target labels (non-overlapping case clusters). */
export function buildPositiveClusters(posRecords) {
  const parent = new Map()
  const find = (x) => {
    if (!parent.has(x)) parent.set(x, x)
    let r = x
    while (parent.get(r) !== r) r = parent.get(r)
    return r
  }
  for (const r of posRecords) {
    const labels = r.expectedLabels || []
    if (!labels.length) continue
    for (const l of labels) find(l)
    for (let i = 1; i < labels.length; i += 1) {
      const a = find(labels[0])
      const b = find(labels[i])
      if (a !== b) parent.set(b, a)
    }
  }
  const groups = new Map()
  posRecords.forEach((r, idx) => {
    const labels = r.expectedLabels || []
    if (!labels.length) return
    const root = find(labels[0])
    if (!groups.has(root)) groups.set(root, [])
    groups.get(root).push(idx)
  })
  return [...groups.values()]
}

/** Generate shared resample index sets so all group comparisons are paired on identical draws. */
export function buildResampleIndexSets(posCount, negCount, clusters, reps = 5000, seed = 20270101) {
  const rand = makeLcg(seed)
  const out = []
  for (let b = 0; b < reps; b += 1) {
    const posIdx = []
    for (let k = 0; k < clusters.length; k += 1) {
      const c = clusters[Math.floor(rand() * clusters.length)]
      for (const idx of c) posIdx.push(idx)
    }
    const negIdx = []
    for (let k = 0; k < negCount; k += 1) negIdx.push(Math.floor(rand() * negCount))
    out.push({ posIdx: posIdx.length ? posIdx : Array.from({ length: posCount }, (_, i) => i), negIdx })
  }
  return out
}

function quantile(sorted, q) {
  const i = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * q)))
  return Math.round(sorted[i] * 10000) / 10000
}

const CI_FIELDS = ["slotRecall", "slotPrecision", "f1", "multiRecall", "negativeInsertionRate"]

function metricValue(m, field) {
  if (field === "multiRecall") return m.multiSlot.slotRecall
  return m[field]
}

export function bootstrapCi(samples, field) {
  const vals = samples.map((m) => metricValue(m, field)).sort((a, b) => a - b)
  return [quantile(vals, 0.025), quantile(vals, 0.975)]
}

export function pairedDeltaCi(samplesA, samplesB, field) {
  const vals = samplesA.map((a, i) => metricValue(a, field) - metricValue(samplesB[i], field)).sort((x, y) => x - y)
  return [quantile(vals, 0.025), quantile(vals, 0.975)]
}

export function summarizeGroup(posRecords, negRecords, resamples) {
  const posAll = posRecords.map((_, i) => i)
  const negAll = negRecords.map((_, i) => i)
  const point = roundMetrics(computeMetrics(posAll, negAll, posRecords, negRecords))
  const boot = resamples.map((s) => computeMetrics(s.posIdx, s.negIdx, posRecords, negRecords))
  const ci = {}
  for (const f of CI_FIELDS) ci[f] = bootstrapCi(boot, f)
  return { point, ci, boot, posAll, negAll }
}

export { CI_FIELDS }