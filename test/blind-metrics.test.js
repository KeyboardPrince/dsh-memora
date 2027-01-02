import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  buildPositiveClusters,
  buildResampleIndexSets,
  computeMetrics,
  pairedDeltaCi,
  roundMetrics,
} from '../src/blind-metrics.js'

function approx(actual, expected, eps = 1e-9) {
  assert.ok(Math.abs(actual - expected) < eps, `expected ${actual} to be close to ${expected}`)
}

describe('blind-metrics pure metrics', () => {
  it('computes P/R/F1, multi-slot recall and allHit rates on hand-checked counts', () => {
    const posRecords = [
      {
        tp: 1, expectedSlots: 1, deliveredSlots: 1,
        allHit: true, anyHit: true, isMulti: false, expectedLabels: ['L1'],
      },
      {
        tp: 1, expectedSlots: 2, deliveredSlots: 2,
        allHit: false, anyHit: true, isMulti: true, expectedLabels: ['L2', 'L3'],
      },
      {
        tp: 0, expectedSlots: 2, deliveredSlots: 0,
        allHit: false, anyHit: false, isMulti: true, expectedLabels: ['L4', 'L5'],
      },
    ]
    const negRecords = [{ deliveredSlots: 1 }, { deliveredSlots: 0 }]

    const m = computeMetrics([0, 1, 2], [0, 1], posRecords, negRecords)
    assert.equal(m.positiveCases, 3)
    assert.equal(m.expectedSlots, 5)
    assert.equal(m.deliveredSlots, 3)
    assert.equal(m.tp, 2)
    approx(m.slotPrecision, 2 / 3)
    approx(m.slotRecall, 2 / 5)
    approx(m.f1, 0.5)
    approx(m.anyHitRate, 2 / 3)
    approx(m.caseCoverageAllHit, 1 / 3)

    assert.equal(m.multiSlot.cases, 2)
    assert.equal(m.multiSlot.expectedSlots, 4)
    assert.equal(m.multiSlot.deliveredSlots, 2)
    assert.equal(m.multiSlot.tp, 1)
    approx(m.multiSlot.slotRecall, 1 / 4)
    approx(m.multiSlot.slotPrecision, 1 / 2)
    approx(m.multiSlot.f1, 1 / 3)
    approx(m.multiSlot.allHitRate, 0)

    assert.equal(m.negativeCases, 2)
    assert.equal(m.negativeInjectedCases, 1)
    assert.equal(m.negativeSlots, 1)
    approx(m.negativeInsertionRate, 0.5)

    const rounded = roundMetrics(m)
    assert.equal(rounded.slotPrecision, 0.6667)
    assert.equal(rounded.slotRecall, 0.4)
    assert.equal(rounded.f1, 0.5)
    assert.equal(rounded.multiSlot.slotRecall, 0.25)
    assert.equal(rounded.multiSlot.f1, 0.3333)
  })

  it('merges positives sharing expected labels into connected components', () => {
    const posRecords = [
      { expectedLabels: ['alpha'] },
      { expectedLabels: ['beta', 'gamma'] },
      { expectedLabels: ['gamma', 'delta'] },
      { expectedLabels: ['omega'] },
    ]
    const clusters = buildPositiveClusters(posRecords)
    assert.equal(clusters.length, 3)
    const clusterOf = (idx) => clusters.find((c) => c.includes(idx))
    assert.deepEqual([...clusterOf(0)].sort(), [0])
    assert.deepEqual([...clusterOf(1)].sort(), [1, 2])
    assert.deepEqual([...clusterOf(2)].sort(), [1, 2])
    assert.deepEqual([...clusterOf(3)].sort(), [3])
  })

  it('generates identical bootstrap resample index sets for the same seed', () => {
    const clusters = [[0], [1, 2], [3]]
    const a = buildResampleIndexSets(4, 3, clusters, 200, 20270101)
    const b = buildResampleIndexSets(4, 3, clusters, 200, 20270101)
    const c = buildResampleIndexSets(4, 3, clusters, 200, 999)
    assert.equal(a.length, 200)
    assert.deepEqual(a, b)
    assert.notDeepEqual(a, c)
    for (const s of a) {
      assert.ok(s.posIdx.length >= 3)
      assert.equal(s.negIdx.length, 3)
      for (const i of s.posIdx) assert.ok(i >= 0 && i < 4)
      for (const i of s.negIdx) assert.ok(i >= 0 && i < 3)
    }
  })

  it('pairedDeltaCi lower bound is positive when B is constantly better than A', () => {
    // pairedDeltaCi(samplesA, samplesB) computes samplesA - samplesB.
    const better = Array.from({ length: 200 }, () => ({
      f1: 0.8,
      slotRecall: 0.9,
      multiSlot: { slotRecall: 0.85 },
    }))
    const worse = Array.from({ length: 200 }, () => ({
      f1: 0.4,
      slotRecall: 0.5,
      multiSlot: { slotRecall: 0.4 },
    }))
    for (const field of ['f1', 'slotRecall', 'multiRecall']) {
      const ci = pairedDeltaCi(better, worse, field)
      assert.ok(ci[0] > 0, `${field} CI lower bound should be > 0, got ${ci}`)
      assert.ok(ci[0] <= ci[1])
    }
    const sameCi = pairedDeltaCi(better, better, 'f1')
    assert.deepEqual(sameCi, [0, 0])
  })
})
