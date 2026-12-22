import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { runRawTimelineEval } from '../scripts/eval-raw-timeline.mjs'
import { matchesExactQuery, mergeContextWindows, parseRawSearchQuery, searchRaws } from '../src/retrieve.js'
import { SCOPE_PROJECT } from '../src/scope.js'
import { openStore } from '../src/store.js'

const DAY_MS = 86_400_000

function withTempStore(nowMs, fn) {
	const dir = mkdtempSync(join(tmpdir(), 'dsh-memora-p0-'))
	const store = openStore(join(dir, 'test.sqlite'), { now: () => nowMs })
	try {
		return fn(store)
	} finally {
		store.close()
		rmSync(dir, { recursive: true, force: true })
	}
}

function vecWithCosine(cosVal, dim = 16, axis = 0) {
	const v = new Float32Array(dim)
	const c = Math.max(-1, Math.min(1, cosVal))
	const s = Math.sqrt(Math.max(0, 1 - c * c))
	v[axis] = c
	v[(axis + 1) % dim] = s
	return v
}

test('raw-timeline eval fixture covers all 5 P0 buckets with scripted-vector determinism', async () => {
	const fixture = JSON.parse(readFileSync(new URL('./fixtures/raw-timeline-eval.json', import.meta.url), 'utf8'))
	for (const bucket of ['coldVsHotDual', 'coldVsHotVecOnly', 'codeAndErrors', 'cjkPhrasesAndExclusions', 'timeBoundsAndAsOf']) {
		assert.ok(Array.isArray(fixture.cases[bucket]) && fixture.cases[bucket].length >= 4, `bucket ${bucket} needs >= 4 cases`)
	}
	const hasUntilOverflow = fixture.cases.timeBoundsAndAsOf.some((c) => Number(c.extraNewerDistractors || 0) >= 30)
	assert.equal(hasUntilOverflow, true, 'timeBoundsAndAsOf must include an until overflow case with >= 30 newer distractors')

	const report = await runRawTimelineEval({ requireOnnx: false })
	assert.equal(report.status, 'ok')
	assert.equal(report.model, 'scripted-basis-v1')
	assert.equal(typeof report.buckets.coldVsHotDual.defaultAutoTop1Rate, 'number')
	assert.equal(typeof report.buckets.coldVsHotVecOnly.explicitHybridTop1Rate, 'number')
	assert.equal(typeof report.buckets.codeAndErrors.exactTop1Rate, 'number')
})

test('until pre-filtering prevents crowding on both searchRawByVector and searchRawByVectorMulti', () => {
	const nowMs = Date.UTC(2026, 11, 22, 12, 0, 0)
	const cutoff = nowMs - 10 * DAY_MS
	const scope = { kind: SCOPE_PROJECT, key: 'repo-until' }
	withTempStore(nowMs, (store) => {
		const targetId = store.insertRaw({
			scopeKind: scope.kind,
			scopeKey: scope.key,
			role: 'user',
			text: 'Target message before cutoff window with architectural decision.',
			sessionId: 'sess-a',
			seq: 1,
			ts: cutoff - 10_000,
		})
		store.setRawEmbedding(targetId, vecWithCosine(0.85, 16, 0))

		for (let i = 1; i <= 30; i += 1) {
			const id = store.insertRaw({
				scopeKind: scope.kind,
				scopeKey: scope.key,
				role: 'user',
				text: `Newer hot distractor ${i} recorded after cutoff timestamp.`,
				sessionId: 'sess-b',
				seq: i,
				ts: cutoff + i * 1000,
			})
			store.setRawEmbedding(id, vecWithCosine(0.98, 16, 0))
		}

		const qVec = vecWithCosine(1.0, 16, 0)
		const qVec2 = vecWithCosine(1.0, 16, 4)

		const singleHits = store.searchRawByVector({ vector: qVec, scope, includePerson: false, until: cutoff, topK: 8 })
		assert.equal(singleHits.length, 1)
		assert.equal(singleHits[0].id, targetId)
		assert.ok(singleHits.every((r) => r.ts <= cutoff))

		const multiHits = store.searchRawByVectorMulti({ vectors: [qVec, qVec2], scope, includePerson: false, until: cutoff, topK: 8 })
		assert.equal(multiHits.length, 1)
		assert.equal(multiHits[0].id, targetId)
		assert.ok(multiHits.every((r) => r.ts <= cutoff))
	})
})

test('sessionId pushdown filters lexical & digest queries and skips global vector arena', () => {
	const nowMs = Date.UTC(2026, 11, 22, 12, 0, 0)
	const cutoff = nowMs - 5 * DAY_MS
	const scope = { kind: SCOPE_PROJECT, key: 'repo-sess' }
	withTempStore(nowMs, (store) => {
		const idA = store.insertRaw({
			scopeKind: scope.kind,
			scopeKey: scope.key,
			role: 'user',
			text: 'Session alpha mentioned ECONNRESET_TIMEOUT during retry.',
			sessionId: 'sess-alpha',
			seq: 1,
			ts: cutoff - 1000,
		})
		const idB = store.insertRaw({
			scopeKind: scope.kind,
			scopeKey: scope.key,
			role: 'user',
			text: 'Session beta mentioned ECONNRESET_TIMEOUT during retry.',
			sessionId: 'sess-beta',
			seq: 1,
			ts: cutoff - 1000,
		})
		const idALate = store.insertRaw({
			scopeKind: scope.kind,
			scopeKey: scope.key,
			role: 'user',
			text: 'Session alpha late ECONNRESET_TIMEOUT after cutoff.',
			sessionId: 'sess-alpha',
			seq: 2,
			ts: cutoff + 5000,
		})
		store.setRawEmbedding(idA, vecWithCosine(0.95, 16, 0))
		store.setRawEmbedding(idB, vecWithCosine(0.95, 16, 0))
		store.setRawEmbedding(idALate, vecWithCosine(0.95, 16, 0))

		const seg = store.searchRawSegmented({ query: 'ECONNRESET_TIMEOUT', scope, includePerson: false, sessionId: 'sess-alpha', until: cutoff })
		assert.deepEqual(seg.andHits.map((r) => r.id), [idA])

		const likeHits = store.findRaw({ query: 'ECONNRESET_TIMEOUT', scope, includePerson: false, sessionId: 'sess-alpha', until: cutoff })
		assert.deepEqual(likeHits.map((r) => r.id), [idA])

		const vecSingle = store.searchRawByVector({ vector: vecWithCosine(1.0, 16, 0), scope, includePerson: false, sessionId: 'sess-alpha' })
		assert.deepEqual(vecSingle, [])

		const vecMulti = store.searchRawByVectorMulti({ vectors: [vecWithCosine(1.0, 16, 0), vecWithCosine(1.0, 16, 2)], scope, includePerson: false, sessionId: 'sess-alpha' })
		assert.deepEqual(vecMulti, [])

		store.insertToolDigest({
			scopeKind: scope.kind,
			scopeKey: scope.key,
			sessionId: 'sess-alpha',
			ts: cutoff - 1000,
			summary: 'Fixed ECONNRESET_TIMEOUT in alpha worker',
			files: ['src/worker.js'],
			commands: ['npm test'],
		})
		store.insertToolDigest({
			scopeKind: scope.kind,
			scopeKey: scope.key,
			sessionId: 'sess-beta',
			ts: cutoff - 1000,
			summary: 'Fixed ECONNRESET_TIMEOUT in beta worker',
			files: ['src/worker.js'],
			commands: ['npm test'],
		})
		store.insertToolDigest({
			scopeKind: scope.kind,
			scopeKey: scope.key,
			sessionId: 'sess-alpha',
			ts: cutoff + 5000,
			summary: 'Late ECONNRESET_TIMEOUT in alpha worker',
			files: ['src/worker.js'],
			commands: ['npm test'],
		})
		const digests = store.searchToolDigests({ query: 'ECONNRESET_TIMEOUT', scope, includePerson: false, sessionId: 'sess-alpha', until: cutoff })
		assert.equal(digests.length, 1)
		assert.equal(digests[0].sessionId, 'sess-alpha')
		assert.ok(digests[0].ts <= cutoff)
	})
})

test('getRawVectorStatus accurately classifies chunk-embedded, recent-missing, unembeddable, and coldEligibleNoVector rows', () => {
	const nowMs = Date.UTC(2026, 11, 22, 12, 0, 0)
	const scope = { kind: SCOPE_PROJECT, key: 'repo-vec-status' }
	withTempStore(nowMs, (store) => {
		const longText = 'Detailed architecture walkthrough '.repeat(60)
		const chunkedId = store.insertRaw({
			scopeKind: scope.kind,
			scopeKey: scope.key,
			role: 'assistant',
			text: longText,
			sessionId: 'sess-v',
			seq: 1,
			ts: nowMs - 25 * DAY_MS,
		})
		const chunks = store.listRawChunks(chunkedId)
		assert.ok(chunks.length > 0, 'long reply must produce chunks')
		store.setRawChunkEmbeddingsBatch([{ id: chunks[0].id, vector: vecWithCosine(1.0, 16, 0) }])
		store.touchRawUsage([chunkedId], { now: nowMs })

		const recentMissingId = store.insertRaw({
			scopeKind: scope.kind,
			scopeKey: scope.key,
			role: 'user',
			text: 'Recent embeddable message whose embedding has not completed yet.',
			sessionId: 'sess-v',
			seq: 2,
			ts: nowMs - 2 * DAY_MS,
		})

		const shortUnembeddableId = store.insertRaw({
			scopeKind: scope.kind,
			scopeKey: scope.key,
			role: 'user',
			text: 'short ok',
			sessionId: 'sess-v',
			seq: 3,
			ts: nowMs - 25 * DAY_MS,
		})

		const coldUnloadedId = store.insertRaw({
			scopeKind: scope.kind,
			scopeKey: scope.key,
			role: 'user',
			text: 'Older embeddable message whose vector was unloaded after 14 cold days.',
			sessionId: 'sess-v',
			seq: 4,
			ts: nowMs - 25 * DAY_MS,
		})
		store.setRawEmbedding(coldUnloadedId, vecWithCosine(1.0, 16, 1))
		store.unloadColdRawVectors({ coldDays: 14, now: nowMs })

		const statusMap = store.getRawVectorStatus([chunkedId, recentMissingId, shortUnembeddableId, coldUnloadedId], { now: nowMs })
		assert.deepEqual(statusMap.get(chunkedId), { hasAnyVector: true, embeddable: true, coldEligibleNoVector: false })
		assert.deepEqual(statusMap.get(recentMissingId), { hasAnyVector: false, embeddable: true, coldEligibleNoVector: false })
		assert.deepEqual(statusMap.get(shortUnembeddableId), { hasAnyVector: false, embeddable: false, coldEligibleNoVector: false })
		assert.deepEqual(statusMap.get(coldUnloadedId), { hasAnyVector: false, embeddable: true, coldEligibleNoVector: true })
	})
})

test('parseRawSearchQuery and matchesExactQuery handle phrases, exclusions, code symbols, and short CJK', () => {
	const parsed = parseRawSearchQuery('"exact phrase" alpha beta -gamma')
	assert.equal(parsed.ok, true)
	assert.deepEqual(parsed.quotedPhrases, ['exact phrase'])
	assert.deepEqual(parsed.positiveTerms, ['alpha', 'beta'])
	assert.deepEqual(parsed.excludedTerms, ['gamma'])
	assert.equal(parsed.hasExactSyntax, true)
	assert.equal('ftsAndMatch' in parsed, false)
	assert.equal(matchesExactQuery('This has an EXACT PHRASE with alpha and beta.', parsed), true)
	assert.equal(matchesExactQuery('This has exact phrase with alpha and beta plus gamma.', parsed), false)
	assert.equal(matchesExactQuery('This has exact phrase and alpha only.', parsed), false)

	const exclOnly = parseRawSearchQuery('-staging')
	assert.equal(exclOnly.ok, false)
	assert.equal(exclOnly.code, 'invalid_query')

	const hyphenated = parseRawSearchQuery('raw-slim')
	assert.equal(hyphenated.ok, true)
	assert.deepEqual(hyphenated.positiveTerms, ['raw-slim'])
	assert.deepEqual(hyphenated.excludedTerms, [])

	assert.equal(parseRawSearchQuery('ECONNRESET_TIMEOUT').hasExactSyntax, true)
	assert.equal(parseRawSearchQuery('src/store-raw.js:719').hasExactSyntax, true)
	assert.equal(parseRawSearchQuery('备份').ok, true)
	assert.equal(parseRawSearchQuery('锁').ok, true)
})

test('maxTs context fence and mergeContextWindows enforce temporal upper bound and 24-row cap', () => {
	const nowMs = Date.UTC(2026, 11, 22, 12, 0, 0)
	const cutoff = nowMs - 5 * DAY_MS
	const scope = { kind: SCOPE_PROJECT, key: 'repo-ctx' }
	withTempStore(nowMs, (store) => {
		const id1 = store.insertRaw({ scopeKind: scope.kind, scopeKey: scope.key, role: 'user', text: 'Turn 1 before cutoff', sessionId: 'sess-ctx', seq: 1, ts: cutoff - 2000 })
		const id2 = store.insertRaw({ scopeKind: scope.kind, scopeKey: scope.key, role: 'assistant', text: 'Turn 2 at cutoff', sessionId: 'sess-ctx', seq: 2, ts: cutoff - 1000 })
		const id3 = store.insertRaw({ scopeKind: scope.kind, scopeKey: scope.key, role: 'user', text: 'Turn 3 AFTER cutoff', sessionId: 'sess-ctx', seq: 3, ts: cutoff + 1000 })

		const neighbors = store.getRawNeighbors('sess-ctx', 2, { maxTs: cutoff })
		assert.equal(neighbors.prev?.id, id1)
		assert.equal(neighbors.next, null)

		const win = store.getRawContextWindow({ sessionId: 'sess-ctx', seq: 2, depthBefore: 2, depthAfter: 2, scope, includePerson: false, maxTs: cutoff })
		assert.deepEqual(win.before.map((r) => r.id), [id1])
		assert.deepEqual(win.after.map((r) => r.id), [])
		assert.ok(!win.after.some((r) => r.id === id3))
		assert.equal(id2.length > 0, true)

		const syntheticWindows = [
			{ sessionId: 's1', rows: Array.from({ length: 18 }, (_, i) => ({ id: `r_${i + 1}`, sessionId: 's1', seq: i + 1 })) },
			{ sessionId: 's1', rows: Array.from({ length: 18 }, (_, i) => ({ id: `r_${i + 10}`, sessionId: 's1', seq: i + 10 })) },
		]
		const merged = mergeContextWindows(syntheticWindows, { maxTotalRows: 24 })
		assert.equal(merged.totalRows, 24)
		assert.equal(merged.truncated, true)
		assert.equal(merged.spans.length, 1)
	})
})

test('omitted mode auto-routes exact syntax while explicit hybrid preserves vector leg', () => {
	const nowMs = Date.UTC(2026, 11, 22, 12, 0, 0)
	const scope = { kind: SCOPE_PROJECT, key: 'repo-mode' }
	withTempStore(nowMs, (store) => {
		const coldId = store.insertRaw({
			scopeKind: scope.kind,
			scopeKey: scope.key,
			role: 'user',
			text: 'Production proxy logged ECONNRESET_TIMEOUT on keepalive socket.',
			sessionId: 'sess-old',
			seq: 1,
			ts: nowMs - 25 * DAY_MS,
		})
		const hotId = store.insertRaw({
			scopeKind: scope.kind,
			scopeKey: scope.key,
			role: 'user',
			text: 'Today we discussed network retries and socket pooling limits.',
			sessionId: 'sess-new',
			seq: 1,
			ts: nowMs - 1 * DAY_MS,
		})
		store.setRawEmbedding(hotId, vecWithCosine(0.98, 16, 0))

		let vecCalls = 0
		const origVec = store.searchRawByVector
		const spiedStore = {
			...store,
			searchRawByVector(opts) {
				vecCalls += 1
				return origVec(opts)
			},
		}

		const qVec = vecWithCosine(1.0, 16, 0)
		const autoRes = searchRaws(spiedStore, { query: 'ECONNRESET_TIMEOUT', scope, includePerson: false, queryVector: qVec, now: nowMs })
		assert.equal(autoRes.effectiveMode, 'exact')
		assert.equal(autoRes.autoRoutedExact, true)
		assert.equal(vecCalls, 0)
		assert.equal(autoRes.rows[0]?.id, coldId)

		const hybridRes = searchRaws(spiedStore, { query: 'ECONNRESET_TIMEOUT', mode: 'hybrid', scope, includePerson: false, queryVector: qVec, now: nowMs })
		assert.equal(hybridRes.effectiveMode, 'hybrid')
		assert.equal(hybridRes.autoRoutedExact, false)
		assert.equal(vecCalls, 1)
	})
})

test('searchRawLiteralPage({ exact: true }) filters exact phrase inside SQL CTE before COUNT and cursor pagination', () => {
	const nowMs = Date.UTC(2026, 11, 22, 12, 0, 0)
	const scope = { kind: SCOPE_PROJECT, key: 'repo-sql-exact' }
	withTempStore(nowMs, (store) => {
		const exact1 = store.insertRaw({
			scopeKind: scope.kind,
			scopeKey: scope.key,
			role: 'user',
			text: 'Older hit one contains alpha beta adjacent phrase.',
			sessionId: 'sess-ex',
			seq: 1,
			ts: nowMs - 100 * 60_000,
		})
		for (let i = 1; i <= 60; i += 1) {
			store.insertRaw({
				scopeKind: scope.kind,
				scopeKey: scope.key,
				role: 'user',
				text: `Newer distractor ${i} has alpha followed by filler words and then beta separately.`,
				sessionId: 'sess-dist',
				seq: i,
				ts: nowMs - (60 - i) * 1000,
			})
		}

		const pageSingle = store.searchRawLiteralPage({ query: '"alpha beta"', scope, exact: true, limit: 50 })
		assert.equal(pageSingle.total, 1)
		assert.equal(pageSingle.rows.length, 1)
		assert.equal(pageSingle.rows[0].id, exact1)
		assert.equal(pageSingle.hasMore, false)
		assert.equal(pageSingle.nextCursor, null)

		const exact2 = store.insertRaw({
			scopeKind: scope.kind,
			scopeKey: scope.key,
			role: 'user',
			text: 'Older hit two contains alpha beta adjacent phrase.',
			sessionId: 'sess-ex',
			seq: 2,
			ts: nowMs - 90 * 60_000,
		})
		const exact3 = store.insertRaw({
			scopeKind: scope.kind,
			scopeKey: scope.key,
			role: 'user',
			text: 'Older hit three contains alpha beta adjacent phrase.',
			sessionId: 'sess-ex',
			seq: 3,
			ts: nowMs - 80 * 60_000,
		})

		const p1 = store.searchRawLiteralPage({ query: '"alpha beta"', scope, exact: true, limit: 2 })
		assert.equal(p1.total, 3)
		assert.equal(p1.rows.length, 2)
		assert.equal(p1.hasMore, true)
		assert.ok(p1.nextCursor !== null)

		const p2 = store.searchRawLiteralPage({ query: '"alpha beta"', scope, exact: true, limit: 2, cursor: p1.nextCursor })
		assert.equal(p2.total, 3)
		assert.equal(p2.rows.length, 1)
		assert.equal(p2.hasMore, false)
		const allIds = new Set([...p1.rows.map((r) => r.id), ...p2.rows.map((r) => r.id)])
		assert.deepEqual(allIds, new Set([exact1, exact2, exact3]))
	})
})

test('hybrid cold-lexical floor promotes only coldEligibleNoVector rows and enforces cross-leg exclusions', () => {
	const nowMs = Date.UTC(2026, 11, 22, 12, 0, 0)
	const scope = { kind: SCOPE_PROJECT, key: 'repo-floor' }
	withTempStore(nowMs, (store) => {
		const coldId = store.insertRaw({
			scopeKind: scope.kind,
			scopeKey: scope.key,
			role: 'user',
			text: 'Confirmed quarterly compliance archive retention must remain seven years.',
			sessionId: 'sess-cold',
			seq: 1,
			ts: nowMs - 60 * DAY_MS,
		})
		const hotVecOnlyId = store.insertRaw({
			scopeKind: scope.kind,
			scopeKey: scope.key,
			role: 'user',
			text: 'Reviewed annual storage billing and bucket pricing tiers today.',
			sessionId: 'sess-hot',
			seq: 1,
			ts: nowMs - 1 * DAY_MS,
		})
		store.setRawEmbedding(hotVecOnlyId, vecWithCosine(0.97, 16, 0))

		const res = searchRaws(store, {
			query: 'quarterly compliance archive retention',
			mode: 'hybrid',
			scope,
			includePerson: false,
			queryVector: vecWithCosine(1.0, 16, 0),
			now: nowMs,
		})
		assert.equal(res.effectiveMode, 'hybrid')
		assert.equal(res.rows[0]?.id, coldId)
	})

	// Cross-leg exclusion in explicit hybrid mode
	withTempStore(nowMs, (store) => {
		const prodId = store.insertRaw({
			scopeKind: scope.kind,
			scopeKey: scope.key,
			role: 'user',
			text: 'Final deploy checklist for production cluster passed.',
			sessionId: 'sess-p',
			seq: 1,
			ts: nowMs - 40 * DAY_MS,
		})
		const stagingId = store.insertRaw({
			scopeKind: scope.kind,
			scopeKey: scope.key,
			role: 'user',
			text: 'Triggered deploy to staging cluster with debug flags.',
			sessionId: 'sess-s',
			seq: 1,
			ts: nowMs - 1 * DAY_MS,
		})
		store.setRawEmbedding(stagingId, vecWithCosine(0.99, 16, 2))

		const res = searchRaws(store, {
			query: 'deploy -staging',
			mode: 'hybrid',
			scope,
			includePerson: false,
			queryVector: vecWithCosine(1.0, 16, 2),
			now: nowMs,
		})
		assert.equal(res.rows.some((r) => r.id === stagingId), false)
		assert.equal(res.rows[0]?.id, prodId)
	})
})
