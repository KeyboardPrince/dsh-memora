#!/usr/bin/env node
/** Read-only structural replay harness comparing graph retrieval modes on a temp DB copy. */

import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { pathToFileURL } from 'node:url'

import { searchRaws } from '../src/retrieve.js'
import { openStore } from '../src/store.js'

function copySqliteSnapshot(sourcePath, targetDir) {
	const targetDb = join(targetDir, 'replay.db')
	copyFileSync(sourcePath, targetDb)
	for (const suffix of ['-wal', '-shm']) {
		const sidecar = sourcePath + suffix
		if (existsSync(sidecar)) copyFileSync(sidecar, targetDb + suffix)
	}
	return targetDb
}

function percentile(values, p) {
	if (!values.length) return 0
	const sorted = [...values].sort((a, b) => a - b)
	const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
	return Number(sorted[idx].toFixed(3))
}

function avg(values) {
	if (!values.length) return 0
	return Number((values.reduce((acc, v) => acc + v, 0) / values.length).toFixed(4))
}

/** Build structural replay queries from actual `mem_node` / `mem_mention` data. */
export function buildStructuralGraphQueries({ store, limit = 50 } = {}) {
	const totalLimit = Number.isInteger(limit) && limit > 0 ? limit : 50
	const singleCap = Math.max(1, Math.round(totalLimit * 0.4))
	const sharedCap = Math.max(1, Math.round(totalLimit * 0.4))
	const hubCap = Math.max(1, totalLimit - singleCap - sharedCap)

	const nodes = store.db
		.prepare(
			`SELECT n.id, n.scope_key AS scopeKey, n.norm_name AS normName, n.display_name AS displayName,
				n.kind, COUNT(m.ref_id) AS actualCount
			FROM mem_node n
			JOIN mem_mention m ON m.node_id = n.id
			GROUP BY n.id
			HAVING actualCount >= 1
			ORDER BY actualCount DESC, n.id ASC`,
		)
		.all()
		.map((r) => ({
			id: Number(r.id),
			scopeKey: r.scopeKey,
			normName: r.normName,
			displayName: r.displayName,
			kind: r.kind,
			actualCount: Number(r.actualCount),
		}))

	const rawMentionsByNode = new Map()
	const allRawRows = store.db
		.prepare(
			`SELECT m.node_id AS nodeId, m.ref_id AS refId
			FROM mem_mention m
			JOIN raw r ON r.id = m.ref_id
			WHERE m.ref_type = 'raw' AND r.deleted_at IS NULL AND r.retired_at IS NULL`,
		)
		.all()
	for (const row of allRawRows) {
		const id = Number(row.nodeId)
		let set = rawMentionsByNode.get(id)
		if (!set) {
			set = new Set()
			rawMentionsByNode.set(id, set)
		}
		set.add(row.refId)
	}

	const queries = []
	const seenQuery = new Set()
	const pushQuery = (entry) => {
		if (!entry.expectedRawIds.length) return false
		const key = `${entry.bucket}\0${entry.query.toLowerCase()}`
		if (seenQuery.has(key)) return false
		seenQuery.add(key)
		queries.push(entry)
		return true
	}

	// 1. singleEntity
	const singleCandidates = nodes.filter((n) => (rawMentionsByNode.get(n.id)?.size ?? 0) >= 1)
	const singleStep = Math.max(1, Math.floor(singleCandidates.length / Math.max(1, singleCap)))
	for (let i = 0; i < singleCandidates.length && queries.length < singleCap; i += singleStep) {
		const node = singleCandidates[i]
		const expectedRawIds = [...(rawMentionsByNode.get(node.id) ?? [])]
		pushQuery({
			query: node.displayName,
			expectedRawIds,
			bucket: 'singleEntity',
			scopeKey: node.scopeKey,
		})
	}

	// 2. sharedRef (non-hub pairs sharing >= 1 live raw)
	const sortedByCount = [...singleCandidates].sort((a, b) => a.actualCount - b.actualCount)
	const hubCutoff = Math.max(
		1,
		singleCandidates.length > 5 ? singleCandidates[Math.floor(singleCandidates.length * 0.1)].actualCount : Infinity,
	)
	const nonHubs = sortedByCount.filter((n) => n.actualCount < hubCutoff || singleCandidates.length <= 5)
	let sharedCount = 0
	for (let i = 0; i < nonHubs.length && sharedCount < sharedCap; i += 1) {
		const a = nonHubs[i]
		const aRaws = rawMentionsByNode.get(a.id) ?? new Set()
		for (let j = i + 1; j < nonHubs.length && sharedCount < sharedCap; j += 1) {
			const b = nonHubs[j]
			if (a.scopeKey !== b.scopeKey) continue
			const bRaws = rawMentionsByNode.get(b.id) ?? new Set()
			const shared = [...aRaws].filter((id) => bRaws.has(id))
			if (shared.length === 0) continue
			if (
				pushQuery({
					query: `${a.displayName} ${b.displayName}`,
					expectedRawIds: shared,
					bucket: 'sharedRef',
					scopeKey: a.scopeKey,
				})
			) {
				sharedCount += 1
			}
		}
	}

	// 3. hubStress (one hub + one medium entity; expected refs from medium entity excluding hub-only noise)
	const hubs = singleCandidates.slice(0, Math.min(5, singleCandidates.length))
	const mediums = singleCandidates.filter((n) => !hubs.some((h) => h.id === n.id) && n.actualCount >= 2)
	let hubCount = 0
	for (const hub of hubs) {
		if (hubCount >= hubCap) break
		const hubRaws = rawMentionsByNode.get(hub.id) ?? new Set()
		for (const med of mediums) {
			if (hubCount >= hubCap) break
			if (med.scopeKey !== hub.scopeKey) continue
			const medRaws = rawMentionsByNode.get(med.id) ?? new Set()
			const medOnly = [...medRaws].filter((id) => !hubRaws.has(id))
			const expected = medOnly.length > 0 ? medOnly : [...medRaws]
			if (
				pushQuery({
					query: `${hub.displayName} ${med.displayName}`,
					expectedRawIds: expected,
					bucket: 'hubStress',
					scopeKey: med.scopeKey,
				})
			) {
				hubCount += 1
			}
		}
	}

	// 4. exactSymbol (additive bucket: error/symbol/file entities for top-3 exact regression checks)
	const exactCap = Math.max(1, Math.round(totalLimit * 0.2))
	const exactCandidates = singleCandidates.filter(
		(n) =>
			(n.kind === 'error' || n.kind === 'symbol' || n.kind === 'file') &&
			(rawMentionsByNode.get(n.id)?.size ?? 0) >= 1,
	)
	const exactStep = Math.max(1, Math.floor(exactCandidates.length / Math.max(1, exactCap)))
	let exactCount = 0
	for (let i = 0; i < exactCandidates.length && exactCount < exactCap; i += exactStep) {
		const node = exactCandidates[i]
		const expectedRawIds = [...(rawMentionsByNode.get(node.id) ?? [])]
		if (
			pushQuery({
				query: node.displayName,
				expectedRawIds,
				bucket: 'exactSymbol',
				scopeKey: node.scopeKey,
			})
		) {
			exactCount += 1
		}
	}

	return queries
}

function scoreCase(hits, expectedIds, kRecall = 5, kMrr = 10) {
	const expected = new Set(expectedIds)
	const topRecall = hits.slice(0, kRecall)
	let recallHits = 0
	for (const id of expected) {
		if (topRecall.includes(id)) recallHits += 1
	}
	const recall = expected.size > 0 ? recallHits / expected.size : 0
	let mrr = 0
	const topMrr = hits.slice(0, kMrr)
	for (let i = 0; i < topMrr.length; i += 1) {
		if (expected.has(topMrr[i])) {
			mrr = 1 / (i + 1)
			break
		}
	}
	return { recall, mrr }
}

/** Run structural replay across `graphModes` on an isolated temporary copy of `dbPath`. */
export function runGraphReplay({ dbPath, queries, graphModes = ['off', 'legacy'], limit = 5 } = {}) {
	const targetPath = resolve(dbPath || join(homedir(), '.dsh', 'mind', 'mind.db'))
	if (!existsSync(targetPath)) {
		throw new Error(`Database file not found: ${targetPath}`)
	}

	const tempDir = mkdtempSync(join(tmpdir(), 'memora-eval-graph-'))
	let store = null
	try {
		const snapshotPath = copySqliteSnapshot(targetPath, tempDir)
		store = openStore(snapshotPath)
		const caseList = Array.isArray(queries) ? queries : buildStructuralGraphQueries({ store, limit: 50 })

		const rawTotal = Number(
			store.db.prepare('SELECT COUNT(*) AS c FROM raw WHERE deleted_at IS NULL AND retired_at IS NULL').get()?.c ?? 0,
		)
		const rawCovered = Number(
			store.db
				.prepare(
					"SELECT COUNT(DISTINCT r.id) AS c FROM raw r JOIN mem_mention m ON m.ref_type = 'raw' AND m.ref_id = r.id WHERE r.deleted_at IS NULL AND r.retired_at IS NULL",
				)
				.get()?.c ?? 0,
		)
		const graphCoverage = rawTotal > 0 ? Number((rawCovered / rawTotal).toFixed(4)) : 0

		const modeResults = {}
		const rows = []
		const recallByModeAndIdx = {}
		const hitsByMode = {}

		for (const mode of graphModes) {
			const recalls = []
			const mrrs = []
			const latencies = []
			recallByModeAndIdx[mode] = []
			hitsByMode[mode] = []
			const bucketAcc = {}

			for (const q of caseList) {
				const t0 = performance.now()
				const scope = q.scopeKey
					? { kind: 'project', key: q.scopeKey }
					: { kind: 'person', key: '' }
				const res = searchRaws(store, {
					query: q.query,
					mode: 'hybrid',
					graphMode: mode,
					scope,
					includeMatchKind: true,
					limit: Math.max(limit, 10),
				})
				const elapsed = performance.now() - t0
				const hitIds = res.rows.map((r) => r.id)
				const { recall, mrr } = scoreCase(hitIds, q.expectedRawIds, limit, 10)
				recalls.push(recall)
				mrrs.push(mrr)
				latencies.push(elapsed)
				recallByModeAndIdx[mode].push(recall)
				hitsByMode[mode].push(hitIds.slice(0, limit))

				if (!bucketAcc[q.bucket]) bucketAcc[q.bucket] = { count: 0, recalls: [], mrrs: [], top3Hits: [], latencies: [] }
				bucketAcc[q.bucket].count += 1
				bucketAcc[q.bucket].recalls.push(recall)
				bucketAcc[q.bucket].mrrs.push(mrr)
				const expectedSet = new Set(q.expectedRawIds)
				bucketAcc[q.bucket].top3Hits.push(hitIds.slice(0, 3).some((id) => expectedSet.has(id)) ? 1 : 0)
				bucketAcc[q.bucket].latencies.push(elapsed)

				rows.push({
					mode,
					bucket: q.bucket,
					query: q.query,
					recallAt5: Number(recall.toFixed(4)),
					mrrAt10: Number(mrr.toFixed(4)),
					latencyMs: Number(elapsed.toFixed(3)),
					hitIds: hitIds.slice(0, limit),
				})
			}

			const buckets = {}
			for (const [bName, b] of Object.entries(bucketAcc)) {
				buckets[bName] = {
					count: b.count,
					recallAt5: avg(b.recalls),
					mrrAt10: avg(b.mrrs),
					top3HitRate: avg(b.top3Hits),
					p50Ms: percentile(b.latencies, 50),
					p95Ms: percentile(b.latencies, 95),
				}
			}

			modeResults[mode] = {
				cases: caseList.length,
				recallAt5: avg(recalls),
				mrrAt10: avg(mrrs),
				graphUniqueHits: 0,
				p50Ms: percentile(latencies, 50),
				p95Ms: percentile(latencies, 95),
				buckets,
			}
		}

		// Compute singleEntity regressions against 'off' (or first baseline mode).
		const baselineMode = graphModes.includes('off') ? 'off' : graphModes[0]
		const regressions = {}
		for (const mode of graphModes) {
			if (mode === baselineMode) {
				regressions[mode] = 0
				continue
			}
			let reg = 0
			for (let i = 0; i < caseList.length; i += 1) {
				if (caseList[i].bucket === 'singleEntity' && recallByModeAndIdx[mode][i] < recallByModeAndIdx[baselineMode][i]) {
					reg += 1
				}
			}
			regressions[mode] = reg
		}
		for (const mode of graphModes) {
			modeResults[mode].singleHopRegressions = regressions[mode]
		}
		for (const mode of graphModes) {
			const baseHits = hitsByMode[baselineMode]
			let graphUniqueHits = 0
			for (let i = 0; i < caseList.length; i += 1) {
				const baselineSet = new Set(baseHits[i])
				for (const id of hitsByMode[mode][i]) {
					if (!baselineSet.has(id) && caseList[i].expectedRawIds.includes(id)) graphUniqueHits += 1
				}
			}
			modeResults[mode].graphUniqueHits = graphUniqueHits
		}

		const bucketCounts = {}
		for (const q of caseList) bucketCounts[q.bucket] = (bucketCounts[q.bucket] ?? 0) + 1

		return {
			dbPath: targetPath,
			graphCoverage,
			buckets: bucketCounts,
			modes: modeResults,
			rows,
		}
	} finally {
		if (store) {
			try {
				store.close()
			} catch {}
		}
		rmSync(tempDir, { recursive: true, force: true })
	}
}

function parseArgs(argv) {
	let dbPath = null
	let json = false
	let graphMode = null
	let limit = 5
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i]
		if (arg === '--json') json = true
		else if (arg === '--db') {
			dbPath = argv[i + 1] ?? null
			i += 1
		} else if (arg.startsWith('--db=')) dbPath = arg.slice('--db='.length)
		else if (arg === '--graph-mode') {
			graphMode = argv[i + 1] ?? null
			i += 1
		} else if (arg.startsWith('--graph-mode=')) graphMode = arg.slice('--graph-mode='.length)
		else if (arg === '--limit') {
			limit = Number.parseInt(argv[i + 1] ?? '5', 10) || 5
			i += 1
		}
	}
	return { dbPath, json, graphMode, limit }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href
if (isMain) {
	const { dbPath, json, graphMode, limit } = parseArgs(process.argv.slice(2))
	const graphModes = graphMode
		? graphMode === 'all'
			? ['off', 'legacy']
			: graphMode.split(',').map((m) => m.trim()).filter(Boolean)
		: ['off', 'legacy']
	const result = runGraphReplay({ dbPath, graphModes, limit })
	if (json) {
		console.log(JSON.stringify(result, null, 2))
	} else {
		console.log(`Graph replay (read-only temp copy): ${result.dbPath}`)
		console.log(`Graph raw coverage: ${(result.graphCoverage * 100).toFixed(1)}%`)
		console.log(`Buckets: ${JSON.stringify(result.buckets)}`)
		for (const [mode, stats] of Object.entries(result.modes)) {
			console.log(
				`[${mode}] cases=${stats.cases} Recall@5=${(stats.recallAt5 * 100).toFixed(1)}% MRR@10=${stats.mrrAt10.toFixed(4)} ` +
					`graphUniqueHits=${stats.graphUniqueHits} singleHopRegressions=${stats.singleHopRegressions} ` +
					`p50=${stats.p50Ms}ms p95=${stats.p95Ms}ms`,
			)
		}
	}
}
