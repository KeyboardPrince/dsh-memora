#!/usr/bin/env node
/**
 * Two-split independent L0/L1 blind evaluation runner (`eval-l0-blind.mjs`).
 *
 * Evaluates standing-only (L0), proactive-only (L1 with standingFactKeys dedup),
 * and combined hit rates separately on `paraphrased` vs `lexical` splits, plus
 * `negativeFalseInjectionRate` and deterministic earliest-stage miss attribution.
 *
 * Usage:
 *   node scripts/eval-l0-blind.mjs
 *   node scripts/eval-l0-blind.mjs --require-onnx
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { syncDocumentLedger } from '../src/maintenance.js'
import {
	listTopicEntries,
	renderMuseMemoryStanding,
	resolveMusePaths,
	resolveTopicLocation,
	resolveWorkspaceMemoryLocation,
	writeMuseFile,
} from '../src/muse-files.js'
import { buildProactiveRecall, buildStandingFactKeys } from '../src/proactive.js'
import { SCOPE_PERSON, SCOPE_PROJECT } from '../src/scope.js'
import { openStore } from '../src/store.js'

const BGE_QUERY_PREFIX = '为这个句子生成表示以用于检索相关文章：'
const REQUIRE_ONNX = process.argv.includes('--require-onnx')
const FIXTURE_PATH = resolve(dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', 'test', 'fixtures', 'l0-blind-eval.json')

async function importTransformersPackage() {
	try {
		return await import('@huggingface/transformers')
	} catch {
		try {
			const commonDir = execFileSync('git', ['rev-parse', '--git-common-dir'], { encoding: 'utf8' }).trim()
			if (commonDir) {
				const repoRoot = dirname(resolve(commonDir))
				const candidate = join(repoRoot, 'node_modules', '@huggingface', 'transformers', 'dist', 'transformers.node.mjs')
				if (existsSync(candidate)) {
					return await import(pathToFileURL(candidate).href)
				}
			}
		} catch {
			// Ignore git lookup failure on non-git environments.
		}
		return null
	}
}

async function createOnnxEmbedder() {
	const cacheDir = join(homedir(), '.dsh', 'mind', 'models')
	const onnxPath = join(cacheDir, 'Xenova', 'bge-small-zh-v1.5', 'onnx', 'model_quantized.onnx')
	if (!existsSync(onnxPath)) return null
	const tf = await importTransformersPackage()
	if (!tf || typeof tf.pipeline !== 'function') return null
	try {
		tf.env.allowRemoteModels = false
		tf.env.localModelPath = cacheDir
		tf.env.cacheDir = cacheDir
		tf.env.useFSCache = true
		const extractor = await tf.pipeline('feature-extraction', 'Xenova/bge-small-zh-v1.5', {
			dtype: 'q8',
			local_files_only: true,
		})
		const embed = async (texts, mode = 'passage') => {
			if (!Array.isArray(texts) || texts.length === 0) return []
			const inputs = mode === 'query'
				? texts.map((t) => BGE_QUERY_PREFIX + String(t ?? ''))
				: texts.map((t) => String(t ?? ''))
			const out = await extractor(inputs, { pooling: 'cls', normalize: true })
			const dim = out.dims[out.dims.length - 1]
			const res = []
			for (let i = 0; i < texts.length; i += 1) {
				res.push(Float32Array.from(out.data.subarray(i * dim, (i + 1) * dim)))
			}
			return res
		}
		return {
			label: 'real-bge-small-zh-v1.5',
			embedPassage: async (text) => (await embed([text], 'passage'))[0],
			embedQuery: async (text) => (await embed([text], 'query'))[0],
		}
	} catch {
		return null
	}
}

function containsAll(haystack, needles = []) {
	if (!Array.isArray(needles) || needles.length === 0) return false
	const lower = String(haystack ?? '').toLowerCase()
	return needles.every((n) => lower.includes(String(n).toLowerCase()))
}

function containsAny(haystack, needles = []) {
	if (!Array.isArray(needles) || needles.length === 0) return false
	const lower = String(haystack ?? '').toLowerCase()
	return needles.some((n) => lower.includes(String(n).toLowerCase()))
}

function rate(hits, total) {
	return total > 0 ? Number((hits / total).toFixed(4)) : 0
}

async function main() {
	const embedder = await createOnnxEmbedder()
	if (!embedder) {
		const payload = {
			status: 'skipped_no_onnx',
			reason: 'Local Xenova/bge-small-zh-v1.5 ONNX model is unavailable.',
		}
		console.log(JSON.stringify(payload, null, 2))
		if (REQUIRE_ONNX) process.exit(1)
		return
	}

	const fixture = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8'))
	const now = Date.now()
	const home = mkdtempSync(join(tmpdir(), 'dsh-memora-l0-blind-'))
	const paths = resolveMusePaths(home)
	mkdirSync(paths.root, { recursive: true })
	const store = openStore(join(paths.root, 'mind.db'), { now: () => now })

	try {
		const { standingDocs, cases } = fixture
		// Seed global memory & topics
		writeMuseFile(paths.globalMemory, standingDocs.globalMemory || '')
		const globalTopicEntries = []
		for (const [topic, content] of Object.entries(standingDocs.globalTopics || {})) {
			const loc = resolveTopicLocation(home, { topic })
			writeMuseFile(loc.path, content)
			globalTopicEntries.push({ topic, content, refId: 'global:' + topic })
		}

		// Seed workspace memories & topics
		const wsByFixtureKey = new Map()
		for (const [fixtureKey, ws] of Object.entries(standingDocs.workspaces || {})) {
			const repoDir = join(home, 'repos', ws.name || fixtureKey)
			mkdirSync(repoDir, { recursive: true })
			const wsLoc = resolveWorkspaceMemoryLocation(home, { projectRoot: repoDir })
			mkdirSync(dirname(wsLoc.path), { recursive: true })
			writeFileSync(wsLoc.path, ws.memory || '', 'utf8')
			const topicEntries = []
			for (const [topic, content] of Object.entries(ws.topics || {})) {
				const tLoc = resolveTopicLocation(home, { scopeKey: wsLoc.scopeKey, topic })
				writeMuseFile(tLoc.path, content)
				topicEntries.push({ topic, content, refId: wsLoc.scopeKey + ':' + topic })
			}
			wsByFixtureKey.set(fixtureKey, {
				repoDir,
				scopeKey: wsLoc.scopeKey,
				name: ws.name || fixtureKey,
				memory: ws.memory || '',
				topics: topicEntries,
			})
		}

		// Sync document ledger into SQLite mem_fact
		syncDocumentLedger({ home, store, now })

		// Embed all active mem_fact rows
		const activeFacts = store.db
			.prepare('SELECT id, scope_kind AS scopeKind, scope_key AS scopeKey, subject, predicate, object FROM mem_fact WHERE valid_to IS NULL')
			.all()
		for (const f of activeFacts) {
			const summary = `${f.subject} · ${f.predicate}：${f.object}`
			const vec = await embedder.embedPassage(summary)
			store.upsertAuxEmbedding({
				refType: 'fact',
				refId: f.id,
				scopeKind: f.scopeKind,
				scopeKey: f.scopeKey ?? '',
				embedding: vec,
				ts: now,
			})
		}

		// Embed all topic files
		for (const t of globalTopicEntries) {
			const vec = await embedder.embedPassage(t.content)
			store.upsertAuxEmbedding({
				refType: 'topic',
				refId: t.refId,
				scopeKind: SCOPE_PERSON,
				scopeKey: '',
				embedding: vec,
				ts: now,
			})
		}
		for (const ws of wsByFixtureKey.values()) {
			for (const t of ws.topics) {
				const vec = await embedder.embedPassage(t.content)
				store.upsertAuxEmbedding({
					refType: 'topic',
					refId: t.refId,
					scopeKind: SCOPE_PROJECT,
					scopeKey: ws.scopeKey,
					embedding: vec,
					ts: now,
				})
			}
		}

		// Helper to check if expected substrings exist in SQLite active mem_fact or topics for the case scope
		const activeFactsByScope = (scope, wsInfo) =>
			activeFacts.filter((f) =>
				scope === 'project'
					? f.scopeKind === SCOPE_PERSON || (f.scopeKind === SCOPE_PROJECT && f.scopeKey === wsInfo.scopeKey)
					: f.scopeKind === SCOPE_PERSON,
			)

		const topicsTextForScope = (scope, wsInfo) => {
			const parts = globalTopicEntries.map((t) => `${t.topic}\n${t.content}`)
			if (scope === 'project' && wsInfo) {
				parts.push(...wsInfo.topics.map((t) => `${t.topic}\n${t.content}`))
			}
			return parts.join('\n')
		}

		const splits = {
			paraphrased: { total: 0, standingHits: 0, proactiveHits: 0, combinedHits: 0, misses: [] },
			lexical: { total: 0, standingHits: 0, proactiveHits: 0, combinedHits: 0, misses: [] },
			negative: { total: 0, falseInjections: 0, details: [] },
		}
		const missStageCounts = {
			ingestion_gap: 0,
			retrieval_gap: 0,
			gated_or_budget_drop: 0,
		}

		for (const c of cases) {
			const wsInfo = c.workspaceKey ? wsByFixtureKey.get(c.workspaceKey) : null
			const scopeObj = c.scope === 'project' && wsInfo
				? { kind: SCOPE_PROJECT, key: wsInfo.scopeKey, label: wsInfo.name }
				: { kind: SCOPE_PERSON }

			const globalTopicsMeta = listTopicEntries(home)
			const wsTopicsMeta = wsInfo ? listTopicEntries(home, { scopeKey: wsInfo.scopeKey }) : []
			const standingText = renderMuseMemoryStanding({
				globalMemory: standingDocs.globalMemory || '',
				workspaceMemory: c.scope === 'project' && wsInfo ? wsInfo.memory : '',
				workspaceName: c.scope === 'project' && wsInfo ? wsInfo.name : '',
				globalTopics: globalTopicsMeta,
				workspaceTopics: c.scope === 'project' && wsInfo ? wsTopicsMeta : [],
			})

			const standingRawForKeys = c.scope === 'project' && wsInfo
				? `${standingDocs.globalMemory || ''}\n${wsInfo.memory || ''}`
				: (standingDocs.globalMemory || '')
			const standingFactKeys = buildStandingFactKeys(standingRawForKeys)
			const queryVector = await embedder.embedQuery(c.query)

			const proactiveRes = buildProactiveRecall({
				home,
				store,
				prompt: c.query,
				queryVector,
				scope: scopeObj,
				standingFactKeys,
				includeDebugCandidates: true,
				markRefs: false,
				now,
			})
			const proactiveText = proactiveRes.block || ''
			const combinedText = `${standingText}\n${proactiveText}`

			if (c.split === 'negative') {
				splits.negative.total += 1
				const hasItem = Array.isArray(proactiveRes.items) && proactiveRes.items.length > 0
				const hasForbidden = containsAny(proactiveText, c.forbiddenSubstrings || [])
				if (hasItem || hasForbidden) {
					splits.negative.falseInjections += 1
					splits.negative.details.push({
						id: c.id,
						query: c.query,
						refs: proactiveRes.refs,
						hasForbidden,
					})
				}
				continue
			}

			const bucket = splits[c.split]
			if (!bucket) continue
			bucket.total += 1

			const standingHit = containsAll(standingText, c.expectedFactSubstrings)
			const proactiveHit = containsAll(proactiveText, c.expectedFactSubstrings)
			const combinedHit = containsAll(combinedText, c.expectedFactSubstrings)
			if (standingHit) bucket.standingHits += 1
			if (proactiveHit) bucket.proactiveHits += 1
			if (combinedHit) bucket.combinedHits += 1

			if (!combinedHit) {
				const scopedFactText = activeFactsByScope(c.scope, wsInfo)
					.map((f) => `${f.subject} ${f.predicate} ${f.object}`)
					.join('\n')
				const scopedTopicText = topicsTextForScope(c.scope, wsInfo)
				const inLedgerOrStanding = containsAll(`${standingText}\n${scopedFactText}\n${scopedTopicText}`, c.expectedFactSubstrings)
				const debugText = (proactiveRes.debugCandidates || []).map((d) => d.text).join('\n')
				const inDebugCandidates = containsAll(debugText, c.expectedFactSubstrings)

				let stage = 'gated_or_budget_drop'
				if (!inLedgerOrStanding) stage = 'ingestion_gap'
				else if (!inDebugCandidates) stage = 'retrieval_gap'
				missStageCounts[stage] += 1
				bucket.misses.push({
					id: c.id,
					scope: c.scope,
					query: c.query,
					stage,
					expected: c.expectedFactSubstrings,
					debugCandidateCount: (proactiveRes.debugCandidates || []).length,
				})
			}
		}

		const report = {
			status: 'ok',
			model: embedder.label,
			fixtureVersion: fixture.version,
			splits: {
				paraphrased: {
					total: splits.paraphrased.total,
					standingOnlyHitRate: rate(splits.paraphrased.standingHits, splits.paraphrased.total),
					proactiveOnlyHitRate: rate(splits.paraphrased.proactiveHits, splits.paraphrased.total),
					combinedHitRate: rate(splits.paraphrased.combinedHits, splits.paraphrased.total),
					misses: splits.paraphrased.misses,
				},
				lexical: {
					total: splits.lexical.total,
					standingOnlyHitRate: rate(splits.lexical.standingHits, splits.lexical.total),
					proactiveOnlyHitRate: rate(splits.lexical.proactiveHits, splits.lexical.total),
					combinedHitRate: rate(splits.lexical.combinedHits, splits.lexical.total),
					misses: splits.lexical.misses,
				},
				negative: {
					total: splits.negative.total,
					falseInjections: splits.negative.falseInjections,
					negativeFalseInjectionRate: rate(splits.negative.falseInjections, splits.negative.total),
					details: splits.negative.details,
				},
			},
			missStageCounts,
		}
		console.log(JSON.stringify(report, null, 2))
	} finally {
		store.close()
		rmSync(home, { recursive: true, force: true })
	}
}

main().catch((err) => {
	console.error(err)
	process.exit(1)
})
