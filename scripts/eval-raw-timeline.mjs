#!/usr/bin/env node
/**
 * Scripted-vector deterministic & real-model evaluation runner (`eval-raw-timeline.mjs`).
 *
 * Evaluates raw-quote retrieval across 5 P0 buckets:
 *   1. coldVsHotDual
 *   2. coldVsHotVecOnly
 *   3. codeAndErrors
 *   4. cjkPhrasesAndExclusions
 *   5. timeBoundsAndAsOf
 *
 * Reports 3 tracks per retrieval bucket:
 *   - defaultAutoTop1Rate (mode omitted)
 *   - explicitHybridTop1Rate (mode: 'hybrid')
 *   - exactTop1Rate (mode: 'exact')
 *
 * Usage:
 *   node scripts/eval-raw-timeline.mjs
 *   node scripts/eval-raw-timeline.mjs --require-real-model
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { searchRaws } from '../src/retrieve.js'
import { SCOPE_PROJECT } from '../src/scope.js'
import { openStore } from '../src/store.js'
import { createEvalEmbedder, parseEvalCliArgs } from './eval-embedder.mjs'

const DAY_MS = 86_400_000
const SCRIPTED_DIM = 16
const FIXTURE_PATH = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'test', 'fixtures', 'raw-timeline-eval.json')

function unitBasisVector(topicIndex, dim = SCRIPTED_DIM) {
	const v = new Float32Array(dim)
	v[((Number(topicIndex) || 0) % dim + dim) % dim] = 1.0
	return v
}

function scriptedCosineVector(topicIndex, targetCosine = 0.96, dim = SCRIPTED_DIM) {
	const idx = ((Number(topicIndex) || 0) % dim + dim) % dim
	const orthIdx = (idx + 1) % dim
	const c = Math.max(-1, Math.min(1, Number(targetCosine) || 0))
	const s = Math.sqrt(Math.max(0, 1 - c * c))
	const v = new Float32Array(dim)
	v[idx] = c
	v[orthIdx] = s
	return v
}

function rate(hits, total) {
	return total > 0 ? Number((hits / total).toFixed(4)) : 0
}

function checkForbidden(rows, forbidden = []) {
	if (!Array.isArray(forbidden) || forbidden.length === 0) return true
	for (const row of rows) {
		const lower = String(row?.text ?? '').toLowerCase()
		for (const bad of forbidden) {
			if (lower.includes(String(bad).toLowerCase())) return false
		}
	}
	return true
}

async function evaluateRetrievalCase(item, { embedder, nowMs }) {
	const dir = mkdtempSync(join(tmpdir(), 'dsh-memora-eval-rt-'))
	const scope = { kind: SCOPE_PROJECT, key: 'eval-repo' }
	const store = openStore(join(dir, 'eval.sqlite'), { now: () => nowMs })
	try {
		const targetTs = nowMs - (Number(item.target.ageDays) || 30) * DAY_MS
		const targetVec = item.target.coldUnloaded
			? null
			: (embedder ? await embedder.embedPassage(item.target.text) : scriptedCosineVector(item.topic, 0.85))
		const targetId = store.insertRaw({
			scopeKind: scope.kind,
			scopeKey: scope.key,
			role: 'user',
			text: item.target.text,
			sessionId: `sess-${item.id}-target`,
			seq: 1,
			ts: targetTs,
		})
		if (targetVec) store.setRawEmbedding(targetId, targetVec)

		let seq = 2
		for (const d of item.distractors || []) {
			const dTs = nowMs - (Number(d.ageDays) || 1) * DAY_MS
			const dVec = embedder
				? await embedder.embedPassage(d.text)
				: scriptedCosineVector(item.topic, d.hotCosine ?? 0.96)
			const dId = store.insertRaw({
				scopeKind: scope.kind,
				scopeKey: scope.key,
				role: 'user',
				text: d.text,
				sessionId: `sess-${item.id}-dist`,
				seq: seq++,
				ts: dTs,
			})
			if (dVec) store.setRawEmbedding(dId, dVec)
		}

		const extraCount = Number(item.extraNewerDistractors) || 0
		const untilTs = Number.isFinite(item.untilOffsetDays) ? nowMs + item.untilOffsetDays * DAY_MS : undefined
		for (let i = 0; i < extraCount; i += 1) {
			const extraText = `Newer update ${i + 1}: ${item.distractors?.[0]?.text ?? item.query}`
			const dVec = embedder
				? await embedder.embedPassage(extraText)
				: scriptedCosineVector(item.topic, 0.98)
			const eId = store.insertRaw({
				scopeKind: scope.kind,
				scopeKey: scope.key,
				role: 'user',
				text: extraText,
				sessionId: `sess-${item.id}-overflow`,
				seq: seq++,
				ts: (untilTs ?? nowMs) + (i + 1) * 60_000,
			})
			if (dVec) store.setRawEmbedding(eId, dVec)
		}

		const queryVector = embedder
			? await embedder.embedQuery(item.query)
			: unitBasisVector(item.topic)

		const runTrack = (mode) => {
			const res = searchRaws(store, {
				query: item.query,
				mode,
				scope,
				includePerson: false,
				until: untilTs,
				queryVector,
				minSimilarity: embedder ? embedder.minSimilarity : undefined,
				limit: 5,
				now: nowMs,
			})
			const rows = Array.isArray(res?.rows) ? res.rows : []
			const top1 = rows[0]?.id === targetId
			const respectsUntil = !Number.isFinite(untilTs) || rows.every((r) => Number(r.ts) <= untilTs)
			const respectsForbidden = checkForbidden(rows, item.forbiddenSubstrings)
			return {
				pass: top1 && respectsUntil && respectsForbidden,
				top1,
				respectsUntil,
				respectsForbidden,
				top1Id: rows[0]?.id ?? null,
				targetId,
			}
		}

		return {
			id: item.id,
			defaultAuto: runTrack(undefined),
			explicitHybrid: runTrack('hybrid'),
			exact: runTrack('exact'),
		}
	} finally {
		store.close()
		rmSync(dir, { recursive: true, force: true })
	}
}

function evaluateAsOfCase(item, { nowMs }) {
	const dir = mkdtempSync(join(tmpdir(), 'dsh-memora-eval-asof-'))
	const scope = { kind: SCOPE_PROJECT, key: 'eval-repo' }
	const store = openStore(join(dir, 'eval.sqlite'), { now: () => nowMs })
	try {
		const oldFrom = nowMs - item.oldValidFromDaysAgo * DAY_MS
		const supersededAt = nowMs - item.supersededDaysAgo * DAY_MS
		const asOfTs = nowMs - item.asOfDaysAgo * DAY_MS

		const oldFact = store.upsertFact({
			scopeKind: scope.kind,
			scopeKey: scope.key,
			subject: item.subject,
			predicate: item.predicate,
			object: item.oldObject,
			summary: item.oldSummary,
			eventTs: oldFrom,
			validFrom: oldFrom,
		})
		const newFact = store.upsertFact({
			scopeKind: scope.kind,
			scopeKey: scope.key,
			subject: item.subject,
			predicate: item.predicate,
			object: item.newObject,
			summary: item.newSummary,
			eventTs: supersededAt,
			validFrom: supersededAt,
		})

		const rows = store.searchFacts({ query: item.query, scope, atTs: asOfTs, limit: 5 })
		const pass = rows.length > 0 && rows[0].id === oldFact.id && !rows.some((r) => r.id === newFact.id)
		return {
			id: item.id,
			defaultAuto: { pass, top1: pass },
			explicitHybrid: { pass, top1: pass },
			exact: { pass, top1: pass },
		}
	} finally {
		store.close()
		rmSync(dir, { recursive: true, force: true })
	}
}

export async function runRawTimelineEval(options = {}) {
	// Backward-compatible signature: runRawTimelineEval({ requireOnnx: false }) is used in unit tests.
	const requireRealModel = options.requireRealModel ?? options.requireOnnx ?? false
	const profile = options.profile
	const cacheDir = options.cacheDir
	const offline = options.offline === true
	const fixture = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8'))
	let embedder = null
	if (requireRealModel) {
		try {
			embedder = await createEvalEmbedder({ profile, cacheDir, offline, requireRealModel: true })
		} catch (error) {
			return {
				status: 'skipped_no_onnx',
				model: null,
				reason: error?.message || String(error),
			}
		}
	}

	const nowMs = Date.UTC(2026, 11, 22, 12, 0, 0)
	const bucketNames = ['coldVsHotDual', 'coldVsHotVecOnly', 'codeAndErrors', 'cjkPhrasesAndExclusions', 'timeBoundsAndAsOf']
	const buckets = {}
	let totalCases = 0
	let totalDefaultHits = 0
	let totalHybridHits = 0
	let totalExactHits = 0

	for (const bucketName of bucketNames) {
		const cases = fixture.cases[bucketName] || []
		const results = []
		for (const item of cases) {
			if (item.kind === 'as_of') {
				results.push(evaluateAsOfCase(item, { nowMs }))
			} else {
				results.push(await evaluateRetrievalCase(item, { embedder, nowMs }))
			}
		}
		const n = results.length
		const defaultHits = results.filter((r) => r.defaultAuto.pass).length
		const hybridHits = results.filter((r) => r.explicitHybrid.pass).length
		const exactHits = results.filter((r) => r.exact.pass).length
		totalCases += n
		totalDefaultHits += defaultHits
		totalHybridHits += hybridHits
		totalExactHits += exactHits
		buckets[bucketName] = {
			total: n,
			defaultAutoTop1Rate: rate(defaultHits, n),
			explicitHybridTop1Rate: rate(hybridHits, n),
			exactTop1Rate: rate(exactHits, n),
			cases: results,
		}
	}

	if (embedder) await embedder.close()

	return {
		status: 'ok',
		model: embedder ? embedder.label : 'scripted-basis-v1',
		buckets,
		summary: {
			totalCases,
			defaultAutoTop1Rate: rate(totalDefaultHits, totalCases),
			explicitHybridTop1Rate: rate(totalHybridHits, totalCases),
			exactTop1Rate: rate(totalExactHits, totalCases),
		},
	}
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
if (isMain) {
	const cli = parseEvalCliArgs()
	const report = await runRawTimelineEval({
		requireRealModel: cli.requireRealModel,
		profile: cli.profileSelector,
		cacheDir: cli.cacheDir,
		offline: cli.offline,
	})
	console.log(JSON.stringify(report, null, 2))
	if (cli.requireRealModel && report.status !== 'ok') process.exit(1)
}
