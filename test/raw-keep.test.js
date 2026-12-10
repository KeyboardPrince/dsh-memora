import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
	cleanExpiredRaws,
	DEFAULT_RAW_KEEP_DAYS,
	normalizeRawKeepDays,
	RAW_KEEP_FOREVER,
	RAW_KEEP_IMMEDIATE,
} from '../src/raw-keep.js'
import { openStore, ROLE_USER } from '../src/store.js'

const DAY_MS = 86_400_000

test('normalizeRawKeepDays normalizes positive, zero, negative, and invalid values', () => {
	assert.equal(normalizeRawKeepDays(undefined), DEFAULT_RAW_KEEP_DAYS)
	assert.equal(normalizeRawKeepDays(0), RAW_KEEP_FOREVER)
	assert.equal(normalizeRawKeepDays(-5), RAW_KEEP_IMMEDIATE)
	assert.equal(normalizeRawKeepDays(14.9), 14)
})

test('cleanExpiredRaws soft-deletes expired raws by day tier, skips forever, and clears all on immediate', () => {
	const dir = mkdtempSync(join(tmpdir(), 'dsh-mind-raw-keep-'))
	const now = 100 * DAY_MS
	const store = openStore(join(dir, 'mind.db'), { now: () => now })
	try {
		const oldId = store.insertRaw({ text: '十天前的原话', role: ROLE_USER, ts: now - 10 * DAY_MS })
		const freshId = store.insertRaw({ text: '今天刚说的原话', role: ROLE_USER, ts: now - DAY_MS })

		assert.equal(cleanExpiredRaws(store, { days: RAW_KEEP_FOREVER, now }).counts.softDeleted, 0)
		assert.ok(store.getRaw(oldId))

		const dayClean = cleanExpiredRaws(store, { days: 7, now })
		assert.equal(dayClean.counts.softDeleted, 1)
		assert.equal(store.getRaw(oldId), null)
		assert.ok(store.getRaw(oldId, { includeDeleted: true }))
		assert.ok(store.getRaw(freshId))

		const immClean = cleanExpiredRaws(store, { days: RAW_KEEP_IMMEDIATE, now })
		assert.equal(immClean.counts.softDeleted, 1)
		assert.equal(store.getRaw(freshId), null)
	} finally {
		store.close()
		rmSync(dir, { recursive: true, force: true })
	}
})
