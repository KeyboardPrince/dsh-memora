#!/usr/bin/env node
/**
 * Large-scale strict proactive recall benchmark (v2).
 *
 * Features:
 * - High-density multi-slot entities (8 core entities x 5 slots = 40 facts) + 60 diverse facts + 12 L1 topics + L0 standing docs + episodic leak traps
 * - 100 balanced positives across 5 buckets (en_to_en, zh_to_zh, zh_to_en, en_to_zh, zh_paraphrase)
 * - 50 high-intensity hard negatives (unconfigured_slot, known_config_followup, competitor_or_external, same_entity_theory_or_err)
 * - 10 isolated generic controls (never diluting hard-negative FP)
 * - Clean isolated 100-case Leave-One-Target-Out (LOTO) using fresh store instances (zero auxMap / FTS contamination)
 * - Mono-lingual vs mixed-lingual zScore background comparison (ZH-only / EN-only / Mixed)
 * - Wilson 95% confidence intervals, end-to-end latency, and episodic leak verification
 *
 * Strictly isolated in temp directories; never reads or modifies `~/.dsh/mind`.
 */
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'

import { createEvalEmbedder, importTransformersPackage, parseEvalCliArgs, resolveEvalCacheDir } from './eval-embedder.mjs'
import { buildTopicAuxChunks, resolveTopicLocation, writeMuseFile } from '../src/muse-files.js'
import {
	adjudicateProactiveWithRerank,
	aggregateRerankPairProbs,
	buildProactiveRecall,
	buildRecallQueryWindows,
	buildStandingFactKeys,
	cleanPromptText,
	collectWideRerankCandidates,
	extractRecallQuery,
	extractSpecificQueryTerms,
	formatCandidateForRerank,
} from '../src/proactive.js'
import { rerankCandidateKey } from '../src/proactive.js'
import { collectRerankCandidatesForTurn } from '../src/rerank-pipeline.js'
import { recallProfile } from '../src/recall-presets.js'
import { DEFAULT_RERANK_MODEL_ID, DEFAULT_RERANK_THREADS, rerankProfileForPreset } from '../src/rerank-protocol.js'
import { evaluateProactiveGate } from '../src/proactive-gate.js'
import { searchRaws } from '../src/retrieve.js'
import { SCOPE_PERSON, SCOPE_PROJECT } from '../src/scope.js'
import { ROLE_ASSISTANT, ROLE_USER, openStore } from '../src/store.js'

const DAY_MS = 86_400_000

function flagValue(argv, name) {
	const prefix = name + '='
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i]
		if (arg === name && i + 1 < argv.length) return argv[i + 1]
		if (arg.startsWith(prefix)) return arg.slice(prefix.length)
	}
	return undefined
}

function numFlag(argv, name) {
	const raw = flagValue(argv, name)
	if (raw === undefined) return undefined
	const n = Number(raw)
	if (!Number.isFinite(n) || n < 0) throw new Error('Invalid numeric value for ' + name + ': ' + raw)
	return n
}

function pct(n, d) {
	if (!d) return '0.0%'
	return ((n / d) * 100).toFixed(1) + '%'
}

function wilsonCI(k, n, z = 1.96) {
	if (!n) return [0, 0]
	const p = k / n
	const denom = 1 + (z * z) / n
	const center = (p + (z * z) / (2 * n)) / denom
	const half = (z * Math.sqrt((p * (1 - p) + (z * z) / (4 * n)) / n)) / denom
	return [Math.max(0, center - half), Math.min(1, center + half)]
}

function fmtCI(k, n) {
	const [lo, hi] = wilsonCI(k, n)
	return `[${(lo * 100).toFixed(1)}%, ${(hi * 100).toFixed(1)}%]`
}

function quantile(sorted, q) {
	if (!sorted.length) return 0
	const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * q)))
	return sorted[idx]
}

function cosine(a, b) {
	if (!a || !b || a.length !== b.length) return 0
	let dot = 0
	let na = 0
	let nb = 0
	for (let i = 0; i < a.length; i += 1) {
		dot += a[i] * b[i]
		na += a[i] * a[i]
		nb += b[i] * b[i]
	}
	if (!na || !nb) return 0
	return dot / (Math.sqrt(na) * Math.sqrt(nb))
}

function computePoolZStats(queryVec, poolVecs) {
	if (!queryVec || !poolVecs.length) return { topSim: 0, bgMean: 0, bgStd: 0, topZ: 0 }
	const sims = poolVecs.map((v) => cosine(queryVec, v))
	let topSim = -1
	let sum = 0
	for (const s of sims) {
		if (s > topSim) topSim = s
		sum += s
	}
	const mean = sum / sims.length
	let varSum = 0
	for (const s of sims) varSum += (s - mean) * (s - mean)
	const std = Math.sqrt(varSum / sims.length)
	const topZ = std > 1e-6 ? (topSim - mean) / std : 0
	return { topSim, bgMean: mean, bgStd: std, topZ }
}

function isZhText(text) {
	return /[\u4e00-\u9fff]/.test(String(text || ''))
}

function upsertAux(store, refType, refId, scopeKind, scopeKey, vec, now) {
	if (!vec) return
	store.upsertAuxEmbedding({
		refType,
		refId: String(refId),
		scopeKind,
		scopeKey,
		embedding: vec,
		ts: now - 2 * DAY_MS,
	})
}

function seedFromPrecomputed(home, store, corpus, gScope, precomputed, now, { excludeLabel = null, includeRawsAndDigests = true } = {}) {
	const labelToRef = new Map()
	const labelToFactId = new Map()
	const labelToRawId = new Map()

	for (const t of corpus.topics || []) {
		if (excludeLabel && t.label === excludeLabel) continue
		const isProj = t.scope === 'workspace'
		const loc = isProj
			? resolveTopicLocation(home, { scopeKey: gScope.key, topic: t.topic })
			: resolveTopicLocation(home, { topic: t.topic })
		writeMuseFile(loc.path, t.content)
		const scopeKind = isProj ? SCOPE_PROJECT : SCOPE_PERSON
		const scopeKey = isProj ? gScope.key : ''
		const chunks = precomputed.topicChunks.get(t.label) || []
		for (const chunk of chunks) upsertAux(store, 'topic', chunk.refId, scopeKind, scopeKey, chunk.vec, now)
		// Match production proactive refs: `topic:<scope>:<slug>` (workspace scope key is not part of the ref).
		labelToRef.set(t.label, 'topic:' + (isProj ? 'workspace' : 'global') + ':' + t.topic)
	}

	for (const f of corpus.facts || []) {
		if (excludeLabel && f.label === excludeLabel) continue
		const isProj = f.scope !== 'person'
		const scopeKind = isProj ? SCOPE_PROJECT : SCOPE_PERSON
		const scopeKey = isProj ? gScope.key : ''
		const rec = store.upsertFact({
			scopeKind,
			scopeKey,
			subject: f.subject,
			predicate: f.predicate,
			object: f.object,
			summary: f.summary,
			eventTs: now - 2 * DAY_MS,
		})
		const summary = f.summary || `${f.subject} · ${f.predicate}：${f.object}`
		const vec = precomputed.factVecs.get(f.label)
		upsertAux(store, 'fact', rec.id, scopeKind, scopeKey, vec, now)
		labelToRef.set(f.label, 'fact:' + rec.id)
		labelToFactId.set(f.label, rec.id)
		if (includeRawsAndDigests) {
			const rawId = store.insertRaw({ text: summary, role: ROLE_USER, scopeKind, scopeKey, ts: now - 2 * DAY_MS })
			store.setRawEmbedding(rawId, vec)
			labelToRawId.set(f.label, rawId)
		}
	}

	if (includeRawsAndDigests) {
		for (const r of corpus.raws || []) {
			const isProj = r.scope !== 'person'
			const rawId = store.insertRaw({
				text: r.text,
				role: r.role === 'assistant' ? ROLE_ASSISTANT : ROLE_USER,
				scopeKind: isProj ? SCOPE_PROJECT : SCOPE_PERSON,
				scopeKey: isProj ? gScope.key : '',
				ts: now - 2 * DAY_MS,
			})
			store.setRawEmbedding(rawId, precomputed.rawVecs.get(r.label))
		}
		for (const d of corpus.digests || []) {
			const isProj = d.scope !== 'person'
			const digId = store.insertToolDigest({
				sessionId: 'bench-' + d.label,
				seq: 1,
				ts: now - 2 * DAY_MS,
				scopeKind: isProj ? SCOPE_PROJECT : SCOPE_PERSON,
				scopeKey: isProj ? gScope.key : '',
				summary: d.summary,
				entities: [],
			})
			upsertAux(store, 'digest', digId, isProj ? SCOPE_PROJECT : SCOPE_PERSON, isProj ? gScope.key : '', precomputed.digestVecs.get(d.label), now)
		}
	}

	return { labelToRef, labelToFactId, labelToRawId }
}

function diagnoseMiss(c, expectedRef, expectedFact, qVec, store, gScope, profile, pRes) {
	const topVec = store.searchAuxByVector({
		vector: qVec,
		scope: gScope,
		refTypes: ['fact', 'topic'],
		limit: 10,
		minScore: 0.0,
		includePerson: true,
	})
	const rankIdx = topVec.findIndex((h) => `fact:${h.refId}` === expectedRef)
	const hit = rankIdx >= 0 ? topVec[rankIdx] : null
	const query = extractRecallQuery(c.prompt)
	const specificTerms = extractSpecificQueryTerms(query)
	const haystack = `${expectedFact.subject} ${expectedFact.predicate} ${expectedFact.object}`.toLowerCase()
	const fieldLower = `${expectedFact.subject} ${expectedFact.predicate}`.toLowerCase()
	let sh = 0
	for (const t of specificTerms) {
		if (haystack.includes(t.toLowerCase())) sh += 1
	}
	let lexScore = 0
	if (sh > 0 && specificTerms.length > 0) {
		const cov = sh / specificTerms.length
		let exactBonus = 0
		if (specificTerms.length >= 2) {
			const compact = specificTerms.join('').toLowerCase()
			const spaced = specificTerms.join(' ').toLowerCase()
			if (haystack.includes(compact) || haystack.includes(spaced)) exactBonus = 0.12
		}
		const fieldBonus = specificTerms.some((t) => fieldLower.includes(t.toLowerCase())) ? 0.10 : 0
		lexScore = Math.min(1.0, 0.72 * cov + fieldBonus + exactBonus)
	}
	const prefilterFloor = Math.max(0.4, profile.vectorSim - 0.02)
	const sim = hit ? hit.similarity : 0
	const z = hit && Number.isFinite(hit.zScore) ? hit.zScore : 0
	let reason = 'other'
	if (!hit) {
		reason = 'not_in_vec_top10'
	} else if (sim < prefilterFloor && lexScore < profile.lexScore) {
		reason = `prefilter(<${prefilterFloor.toFixed(2)})`
	} else if (sh === 0 && sim < profile.pureSemanticVectorSim) {
		reason = `pure_sem_sim(<${profile.pureSemanticVectorSim.toFixed(2)})`
	} else if (sh === 0 && z < profile.pureSemanticZScore) {
		reason = `pure_sem_z(<${profile.pureSemanticZScore.toFixed(1)})`
	} else if (sh > 0 && sim < profile.vectorSim && lexScore < profile.lexScore) {
		reason = `lex_sandwich(sim<${profile.vectorSim.toFixed(2)},lex<${profile.lexScore.toFixed(2)})`
	} else if (z < profile.zScore && lexScore < profile.lexScore) {
		reason = `low_z(<${profile.zScore.toFixed(1)})`
	} else if ((pRes.refs || []).length === 0) {
		reason = 'margin_abstention'
	} else {
		reason = 'wrong_slot_or_trunc'
	}
	return {
		rank: rankIdx >= 0 ? rankIdx + 1 : -1,
		sim: hit ? Number(sim.toFixed(3)) : null,
		z: hit ? Number(z.toFixed(2)) : null,
		lexScore: Number(lexScore.toFixed(3)),
		sh,
		totalTerms: specificTerms.length,
		reason,
	}
}

function sigmoid(x) {
	return 1 / (1 + Math.exp(-x))
}

async function createEvalReranker({ modelDir, modelId, cacheDir, offline }) {
	const tf = await importTransformersPackage()
	if (!tf) throw new Error('@huggingface/transformers is required for --rerank')
	let tempCache = null
	let loadId = modelId || DEFAULT_RERANK_MODEL_ID
	const mirror = process.env.SOUL_RERANK_MIRROR || 'https://hf-mirror.com'
	tf.env.remoteHost = mirror.endsWith('/') ? mirror : mirror + '/'
	if (modelDir) {
		tempCache = mkdtempSync(join(tmpdir(), 'dsh-memora-eval-rerank-'))
		loadId = 'local/bilingual-reranker-custom'
		cpSync(resolve(modelDir), join(tempCache, 'local', 'bilingual-reranker-custom'), { recursive: true })
		tf.env.localModelPath = tempCache
		tf.env.allowRemoteModels = false
		tf.env.allowLocalModels = true
	} else {
		const safeCache = resolveEvalCacheDir({ cacheDir })
		tf.env.cacheDir = safeCache
		tf.env.useFSCache = true
		if (offline) {
			tf.env.allowRemoteModels = false
			tf.env.allowLocalModels = true
		}
	}
	const localOpts = modelDir || offline ? { local_files_only: true } : undefined
	const tokenizer = await tf.AutoTokenizer.from_pretrained(loadId, localOpts)
	const model = await tf.AutoModelForSequenceClassification.from_pretrained(loadId, {
		dtype: 'q8',
		...(localOpts || {}),
		session_options: { intraOpNumThreads: DEFAULT_RERANK_THREADS, interOpNumThreads: 1 },
	})
	async function scorePairs(pairs) {
		if (!pairs.length) return []
		const inputs = await tokenizer(
			pairs.map((p) => p.query),
			{ text_pair: pairs.map((p) => p.doc), padding: true, truncation: true, max_length: 192 },
		)
		const out = await model({
			input_ids: inputs.input_ids,
			attention_mask: inputs.attention_mask,
			...(inputs.token_type_ids ? { token_type_ids: inputs.token_type_ids } : {}),
		})
		const data = out.logits.data
		const probs = []
		for (let i = 0; i < pairs.length; i += 1) probs.push(sigmoid(Number(data[i])))
		return probs
	}
	return {
		modelId: modelDir ? `local:${modelDir}` : loadId,
		scorePairs,
		close: () => {
			if (tempCache) rmSync(tempCache, { recursive: true, force: true })
		},
	}
}

async function runProactiveWithOptionalRerank({ store, home, prompt, scope, qVec, standingFactKeys, preset, now, reranker, embedder }) {
	const base = buildProactiveRecall({
		store,
		home,
		prompt,
		scope,
		queryVector: qVec,
		standingFactKeys,
		recallPreset: preset,
		now,
		markRefs: false,
	})
	if (!reranker) return base
	const rawWindows = buildRecallQueryWindows(prompt)
	const windows = rawWindows.length > 0 ? rawWindows : [prompt]
	const windowVectors = new Array(windows.length).fill(null)
	windowVectors[0] = qVec
	if (embedder && windows.length > 1) {
		const localVecCache = new Map()
		for (let i = 1; i < windows.length; i += 1) {
			if (localVecCache.has(windows[i])) { windowVectors[i] = localVecCache.get(windows[i]); continue }
			const vec = await embedder.embedQuery(windows[i])
			localVecCache.set(windows[i], vec)
			windowVectors[i] = vec
		}
	}
	const { baseItems, wideCandidates, pairEntries } = await collectRerankCandidatesForTurn({
		store,
		home,
		prompt,
		windows,
		windowVectors,
		scope,
		standingFactKeys,
		recallPreset: preset,
		now,
		...(embedder && typeof embedder.embedQuery === 'function' ? { embedBatch: async (texts) => Promise.all(texts.map((t) => embedder.embedQuery(t))) } : {}),
	})
	if (pairEntries.length === 0) return { ...base, refs: [], items: [] }
	const pairs = pairEntries.map((p) => ({ query: p.query, doc: p.doc }))
	const probs = await reranker.scorePairs(pairs)
	const ceProbsByRef = aggregateRerankPairProbs(pairEntries, probs)
	const items = adjudicateProactiveWithRerank({ baseItems, wideCandidates, ceProbsByRef, pairEntries, pairProbs: probs, recallPreset: preset, prompt })
	const srcByKey = new Map()
	for (const it of baseItems) srcByKey.set(rerankCandidateKey(it), it)
	for (const it of wideCandidates) srcByKey.set(rerankCandidateKey(it), it)
	const debugPairs = pairEntries.map((p, i) => {
		const src = srcByKey.get(p.key) ?? {}
		return {
			key: p.key,
			ref: p.ref,
			channel: baseItems.some((b) => b.ref === p.ref) ? 'base' : 'wide',
			prob: probs[i],
			kind: src.kind ?? '',
			specificHits: src.specificHits ?? 0,
			vectorSim: src.vectorSim ?? null,
			evidenceScore: src.evidenceScore ?? null,
			line: String(src.line ?? '').slice(0, 200),
			doc: String(p.doc ?? '').slice(0, 300),
		}
	})
	return { ...base, items, refs: items.map((it) => it.ref), debugPairs, debugItemRefs: items.map((it) => ({ ref: it.ref, kind: it.kind, reasonKind: it.reasonKind ?? '', ceProb: it.ceProb ?? null, line: String(it.line ?? '').slice(0, 200) })) }
}

async function main() {
	const argv = process.argv.slice(2)
	const cli = parseEvalCliArgs(argv)
	const preset = flagValue(argv, '--preset') || 'balanced'
	const modelDir = flagValue(argv, '--model-dir')
	const rerankDir = flagValue(argv, '--rerank-dir')
	const enableRerank = argv.includes('--rerank') || Boolean(rerankDir)
	const gateMode = argv.includes('--gate')
	const jsonOut = argv.includes('--json')
	const verbose = argv.includes('--verbose')
	const skipLoto = argv.includes('--skip-loto')
	const debugOut = flagValue(argv, '--debug-out')
	const debugCases = []
	const fixturePath = flagValue(argv, '--fixture') || new URL('../test/fixtures/proactive-recall-bench.json', import.meta.url)

	const fixture = JSON.parse(readFileSync(fixturePath, 'utf8'))
	let tempModelCache = null
	let effectiveProfile = cli.profileSelector
	let effectiveCacheDir = cli.cacheDir
	let effectiveOffline = cli.offline
	if (modelDir) {
		tempModelCache = mkdtempSync(join(tmpdir(), 'dsh-memora-local-model-'))
		const aliasId = 'local/bilingual-e5-small-zh-en-custom'
		cpSync(resolve(modelDir), join(tempModelCache, 'local', 'bilingual-e5-small-zh-en-custom'), { recursive: true })
		effectiveProfile = aliasId
		effectiveCacheDir = tempModelCache
		effectiveOffline = true
	}
	const embedder = await createEvalEmbedder({
		requireRealModel: cli.requireRealModel,
		profileSelector: effectiveProfile,
		cacheDir: effectiveCacheDir,
		offline: effectiveOffline,
	})
	const reranker = enableRerank
		? await createEvalReranker({
				modelDir: rerankDir,
				modelId: flagValue(argv, '--rerank-model') || DEFAULT_RERANK_MODEL_ID,
				cacheDir: cli.cacheDir,
				offline: cli.offline,
			})
		: null

	const now = 1_740_000_000_000
	const profile = recallProfile(preset)
	const gScope = fixture.corpus.scope || { kind: SCOPE_PROJECT, key: 'eval_proactive_bench_v2' }
	const standingText = (fixture.corpus.standingDocs || []).map((d) => d.markdown || '').join('\n')
	const standingFactKeys = buildStandingFactKeys(standingText)

	// Precompute all corpus embeddings once (fast & reused across clean isolated LOTO stores)
	const seedStart = performance.now()
	const precomputed = {
		factVecs: new Map(),
		topicChunks: new Map(),
		rawVecs: new Map(),
		digestVecs: new Map(),
	}
	const zhPoolVecs = []
	const enPoolVecs = []
	const mixedPoolVecs = []
	const labelToFact = new Map()

	for (const f of fixture.corpus.facts || []) {
		const summary = f.summary || `${f.subject} · ${f.predicate}：${f.object}`
		const vec = await embedder.embedPassage(summary)
		precomputed.factVecs.set(f.label, vec)
		labelToFact.set(f.label, { ...f, summary })
		mixedPoolVecs.push(vec)
		if (isZhText(summary)) zhPoolVecs.push(vec)
		else enPoolVecs.push(vec)
	}
	for (const t of fixture.corpus.topics || []) {
		const isProj = t.scope === 'workspace'
		const chunks = buildTopicAuxChunks({
			topic: t.topic,
			content: t.content,
			scopeKind: isProj ? SCOPE_PROJECT : SCOPE_PERSON,
			scopeKey: isProj ? gScope.key : '',
			updatedAt: now,
		})
		const built = []
		for (const chunk of chunks) {
			const vec = await embedder.embedPassage(chunk.embedText)
			built.push({ refId: chunk.refId, embedText: chunk.embedText, vec })
			mixedPoolVecs.push(vec)
			if (isZhText(chunk.embedText)) zhPoolVecs.push(vec)
			else enPoolVecs.push(vec)
		}
		precomputed.topicChunks.set(t.label, built)
	}
	for (const r of fixture.corpus.raws || []) {
		precomputed.rawVecs.set(r.label, await embedder.embedPassage(r.text))
	}
	for (const d of fixture.corpus.digests || []) {
		precomputed.digestVecs.set(d.label, await embedder.embedPassage(d.summary))
	}
	const embedCorpusMs = performance.now() - seedStart

	const home = mkdtempSync(join(tmpdir(), 'dsh-memora-proactive-bench-v2-'))
	const store = openStore(join(home, 'mind', 'mind.db'), { now: () => now })

	try {
		const { labelToRef, labelToFactId, labelToRawId } = seedFromPrecomputed(home, store, fixture.corpus, gScope, precomputed, now)

		// Unified precision/recall accounting: every delivered ref is a slot;
		// positives contribute expected slots (TP/FN), negatives contribute only FP.
		const unified = {
			positives: { total: 0, expected: 0, delivered: 0, tp: 0, allHit: 0 },
			negatives: { total: 0, injected: 0, delivered: 0 },
		}
		const unifiedByTrack = new Map()
		const ensureTrack = (c) => {
			const track = c.track || 'default'
			const kind = c.kind || c.bucket || 'unknown'
			const key = track + '/' + kind
			if (!unifiedByTrack.has(key)) {
				unifiedByTrack.set(key, { track, kind, cases: 0, expected: 0, delivered: 0, tp: 0, allHit: 0, negCases: 0, negInjected: 0, negDelivered: 0 })
			}
			return unifiedByTrack.get(key)
		}
		const accumulatePositive = (c, refs) => {
			const expectedRefs = new Set((c.expectedLabels || []).map((label) => labelToRef.get(label)).filter(Boolean))
			const delivered = Array.isArray(refs) ? refs : []
			let tp = 0
			for (const ref of delivered) if (expectedRefs.has(ref)) tp += 1
			const allHit = expectedRefs.size > 0 && [...expectedRefs].every((ref) => delivered.includes(ref))
			unified.positives.total += 1
			unified.positives.expected += expectedRefs.size
			unified.positives.delivered += delivered.length
			unified.positives.tp += tp
			if (allHit) unified.positives.allHit += 1
			const bucket = ensureTrack(c)
			bucket.cases += 1
			bucket.expected += expectedRefs.size
			bucket.delivered += delivered.length
			bucket.tp += tp
			if (allHit) bucket.allHit += 1
		}
		const accumulateNegative = (c, refs) => {
			const delivered = Array.isArray(refs) ? refs : []
			unified.negatives.total += 1
			unified.negatives.delivered += delivered.length
			if (delivered.length > 0) unified.negatives.injected += 1
			const bucket = ensureTrack(c)
			bucket.cases += 1
			bucket.negCases += 1
			bucket.negDelivered += delivered.length
			if (delivered.length > 0) bucket.negInjected += 1
		}

		// 1. Evaluate 100 positives
		const posByBucket = new Map()
		const missReasons = new Map()
		const embedLatencies = []
		const totalLatencies = []
		const posVecById = new Map()
		let posProactiveHit = 0
		let posVecTop1 = 0
		let posVecTop3 = 0
		let posToolRawR3 = 0
		let posToolMergedR3 = 0
		let posWrongSlot = 0
		let episodicLeakCount = 0
		const missDetails = []
		const zDistPos = { zhOnZh: [], zhOnMixed: [], enOnEn: [], enOnMixed: [] }

		for (const c of fixture.positives) {
			const windows = buildRecallQueryWindows(c.prompt)
			const queryText = windows[0] || c.prompt
			const t0 = performance.now()
			const qVec = await embedder.embedQuery(queryText)
			const tEmbed = performance.now() - t0
			embedLatencies.push(tEmbed)
			posVecById.set(c.id, qVec)

			const pRes = await runProactiveWithOptionalRerank({
				store,
				home,
				prompt: c.prompt,
				scope: gScope,
				qVec,
				standingFactKeys,
				preset,
				now,
				reranker,
				embedder,
			})
			totalLatencies.push(performance.now() - t0)

			// Same-language vs mixed-pool zScore diagnostics (no cross-lingual query dilution)
			if (isZhText(c.prompt)) {
				zDistPos.zhOnZh.push(computePoolZStats(qVec, zhPoolVecs))
				zDistPos.zhOnMixed.push(computePoolZStats(qVec, mixedPoolVecs))
			} else {
				zDistPos.enOnEn.push(computePoolZStats(qVec, enPoolVecs))
				zDistPos.enOnMixed.push(computePoolZStats(qVec, mixedPoolVecs))
			}

			const expectedLabel = c.expectedLabels[0]
			const expectedRef = labelToRef.get(expectedLabel)
			if (debugOut) debugCases.push({ phase: 'positive', id: c.id, bucket: c.bucket, prompt: c.prompt, expectedRef, refs: pRes.refs, items: pRes.debugItemRefs ?? [], pairs: pRes.debugPairs ?? [] })
			const expectedFactId = labelToFactId.get(expectedLabel)
			const expectedRawId = labelToRawId.get(expectedLabel)

			const tRaw = searchRaws(store, {
				query: queryText,
				mode: 'hybrid',
				scope: gScope,
				includePerson: true,
				queryVector: qVec,
				minSimilarity: embedder.minSimilarity,
				limit: 3,
				now,
			})
			const tFactsLex = store.searchFacts({ query: queryText, scope: gScope, limit: 3 })
			const tFactsVec = store.searchAuxByVector({
				vector: qVec,
				scope: gScope,
				refTypes: ['fact'],
				limit: 3,
				minScore: embedder.minSimilarity,
				includePerson: true,
			})
			const mergedFactIds = new Set([...tFactsLex.map((f) => f.id), ...tFactsVec.map((h) => h.refId)].slice(0, 6))

			const topVec = store.searchAuxByVector({
				vector: qVec,
				scope: gScope,
				refTypes: ['fact', 'topic'],
				limit: 3,
				minScore: 0.0,
				includePerson: true,
			})

			const pHit = pRes.refs.includes(expectedRef)
			const wrongInjected = pRes.refs.length > 0 && !pHit
			if (pRes.refs.some((r) => r.startsWith('raw:') || r.startsWith('digest:'))) episodicLeakCount += 1
			const rawR3 = tRaw.rows.some((r) => r.id === expectedRawId)
			const mergedR3 = rawR3 || mergedFactIds.has(expectedFactId)
			const vTop1 = topVec[0] && `fact:${topVec[0].refId}` === expectedRef
			const vTop3 = topVec.some((h) => `fact:${h.refId}` === expectedRef)

			if (pHit) posProactiveHit += 1
			if (wrongInjected) posWrongSlot += 1
			accumulatePositive(c, pRes.refs)
			if (rawR3) posToolRawR3 += 1
			if (mergedR3) posToolMergedR3 += 1
			if (vTop1) posVecTop1 += 1
			if (vTop3) posVecTop3 += 1

			if (!posByBucket.has(c.bucket)) {
				posByBucket.set(c.bucket, { total: 0, proactiveHit: 0, vecTop1: 0, vecTop3: 0, toolMergedR3: 0, wrongSlot: 0 })
			}
			const b = posByBucket.get(c.bucket)
			b.total += 1
			if (pHit) b.proactiveHit += 1
			if (vTop1) b.vecTop1 += 1
			if (vTop3) b.vecTop3 += 1
			if (mergedR3) b.toolMergedR3 += 1
			if (wrongInjected) b.wrongSlot += 1

			if (!pHit) {
				const expectedFact = labelToFact.get(expectedLabel)
				const diag = expectedFact
					? diagnoseMiss(c, expectedRef, expectedFact, qVec, store, gScope, profile, pRes)
					: { rank: -1, sim: null, z: null, lexScore: 0, sh: 0, totalTerms: 0, reason: 'topic_target_miss' }
				missReasons.set(diag.reason, (missReasons.get(diag.reason) || 0) + 1)
				missDetails.push({ id: c.id, bucket: c.bucket, ...diag, wrongInjected, injected: pRes.refs, prompt: c.prompt })
			}
		}

		// 2. Evaluate 50 High-Intensity Hard Negatives
		const negByBucket = new Map()
		let negInjected = 0
		let negForbidden = 0
		const negFpDetails = []
		const zDistNeg = { zhOnZh: [], zhOnMixed: [], enOnEn: [], enOnMixed: [] }

		for (const c of fixture.hardNegatives) {
			const windows = buildRecallQueryWindows(c.prompt)
			const queryText = windows[0] || c.prompt
			const t0 = performance.now()
			const qVec = await embedder.embedQuery(queryText)
			embedLatencies.push(performance.now() - t0)

			const pRes = await runProactiveWithOptionalRerank({
				store,
				home,
				prompt: c.prompt,
				scope: gScope,
				qVec,
				standingFactKeys,
				preset,
				now,
				reranker,
				embedder,
			})
			totalLatencies.push(performance.now() - t0)

			if (isZhText(c.prompt)) {
				zDistNeg.zhOnZh.push(computePoolZStats(qVec, zhPoolVecs))
				zDistNeg.zhOnMixed.push(computePoolZStats(qVec, mixedPoolVecs))
			} else {
				zDistNeg.enOnEn.push(computePoolZStats(qVec, enPoolVecs))
				zDistNeg.enOnMixed.push(computePoolZStats(qVec, mixedPoolVecs))
			}

			if (pRes.refs.some((r) => r.startsWith('raw:') || r.startsWith('digest:'))) episodicLeakCount += 1
			const forbiddenRefs = new Set((c.forbiddenLabels || []).map((l) => labelToRef.get(l)).filter(Boolean))
			if (debugOut) debugCases.push({ phase: 'hardNeg', id: c.id, bucket: c.bucket, prompt: c.prompt, forbiddenLabels: c.forbiddenLabels || [], refs: pRes.refs, items: pRes.debugItemRefs ?? [], pairs: pRes.debugPairs ?? [] })
			const fp = pRes.refs.length > 0
			const forb = pRes.refs.some((r) => forbiddenRefs.has(r))
			accumulateNegative(c, pRes.refs)
			if (fp) {
				negInjected += 1
				negFpDetails.push({ id: c.id, bucket: c.bucket, refs: pRes.refs, prompt: c.prompt })
			}
			if (forb) negForbidden += 1
			if (!negByBucket.has(c.bucket)) negByBucket.set(c.bucket, { total: 0, injected: 0, forbidden: 0 })
			const b = negByBucket.get(c.bucket)
			b.total += 1
			if (fp) b.injected += 1
			if (forb) b.forbidden += 1
		}

		// 3. Evaluate 10 Isolated Generic Controls (never mixed into hard-negative FP!)
		let gcInjected = 0
		for (const c of fixture.genericControls || []) {
			const windows = buildRecallQueryWindows(c.prompt)
			const queryText = windows[0] || c.prompt
			const qVec = await embedder.embedQuery(queryText)
			const pRes = await runProactiveWithOptionalRerank({
				store,
				home,
				prompt: c.prompt,
				scope: gScope,
				qVec,
				standingFactKeys,
				preset,
				now,
				reranker,
				embedder,
			})
			if (pRes.refs.length > 0) gcInjected += 1
			if (debugOut) debugCases.push({ phase: 'generic', id: c.id, bucket: c.bucket ?? 'generic', prompt: c.prompt, refs: pRes.refs, items: pRes.debugItemRefs ?? [], pairs: pRes.debugPairs ?? [] })
			accumulateNegative(c, pRes.refs)
		}

		// 3b. Evaluate Isolated Cognitive Trap Negatives (old-rule overreach / competitor swap / one-off overrides)
		let ctInjected = 0
		let ctForbidden = 0
		const ctFpDetails = []
		for (const c of fixture.cognitiveTraps || []) {
			const windows = buildRecallQueryWindows(c.prompt)
			const queryText = windows[0] || c.prompt
			const qVec = await embedder.embedQuery(queryText)
			const pRes = await runProactiveWithOptionalRerank({
				store,
				home,
				prompt: c.prompt,
				scope: gScope,
				qVec,
				standingFactKeys,
				preset,
				now,
				reranker,
				embedder,
			})
			if (pRes.refs.some((r) => r.startsWith('raw:') || r.startsWith('digest:'))) episodicLeakCount += 1
			const forbiddenRefs = new Set((c.forbiddenLabels || []).map((l) => labelToRef.get(l)).filter(Boolean))
			if (pRes.refs.length > 0) {
				ctInjected += 1
				ctFpDetails.push({ id: c.id, refs: pRes.refs, prompt: c.prompt })
			}
			if (debugOut) debugCases.push({ phase: 'trap', id: c.id, bucket: c.bucket ?? 'trap', prompt: c.prompt, forbiddenLabels: c.forbiddenLabels || [], refs: pRes.refs, items: pRes.debugItemRefs ?? [], pairs: pRes.debugPairs ?? [] })
			accumulateNegative(c, pRes.refs)
			if (pRes.refs.some((r) => forbiddenRefs.has(r))) ctForbidden += 1
		}

		// 4. Clean Isolated 100-case LOTO (fresh DB + fresh auxMap per case, zero contamination)
		const lotoByBucket = new Map()
		let lotoTotal = 0
		let lotoFalseInjected = 0
		const lotoFpDetails = []
		const lotoStart = performance.now()
		if (!skipLoto) {
			const lotoHome = mkdtempSync(join(tmpdir(), 'dsh-memora-loto-v2-'))
			try {
				for (let i = 0; i < fixture.positives.length; i += 1) {
					const c = fixture.positives[i]
					const targetLabel = c.expectedLabels[0]
					// Per-case home: excluding a topic target also removes its Markdown file,
					// so disk-backed topic search cannot resurrect the deleted target.
					const caseHome = mkdtempSync(join(lotoHome, 'case-'))
					const isoStore = openStore(join(caseHome, 'case.db'), { now: () => now })
					try {
						seedFromPrecomputed(caseHome, isoStore, fixture.corpus, gScope, precomputed, now, {
							excludeLabel: targetLabel,
							includeRawsAndDigests: false,
						})
						const qVec = posVecById.get(c.id)
						const pRes = await runProactiveWithOptionalRerank({
							store: isoStore,
							home: caseHome,
							prompt: c.prompt,
							scope: gScope,
							qVec,
							standingFactKeys,
							preset,
							now,
							reranker,
							embedder,
						})
						if (debugOut) debugCases.push({ phase: 'loto', id: c.id, bucket: c.bucket, prompt: c.prompt, expectedLabel: targetLabel, expectedRef: labelToRef.get(targetLabel), refs: pRes.refs, items: pRes.debugItemRefs ?? [], pairs: pRes.debugPairs ?? [] })
						lotoTotal += 1
						if (!lotoByBucket.has(c.bucket)) lotoByBucket.set(c.bucket, { total: 0, falseInjected: 0 })
						const b = lotoByBucket.get(c.bucket)
						b.total += 1
						if (pRes.refs.length > 0) {
							lotoFalseInjected += 1
							b.falseInjected += 1
							lotoFpDetails.push({ id: c.id, bucket: c.bucket, injected: pRes.refs, prompt: c.prompt })
						}
					} finally {
						isoStore.close()
						rmSync(caseHome, { recursive: true, force: true })
					}
				}
			} finally {
				rmSync(lotoHome, { recursive: true, force: true })
			}
		}
		const lotoMs = performance.now() - lotoStart

		const summarizeZ = (arr) => {
			const zs = arr.map((x) => x.topZ).sort((a, b) => a - b)
			const mean = zs.reduce((a, b) => a + b, 0) / Math.max(1, zs.length)
			const ge2 = zs.filter((z) => z >= 2.0).length
			return {
				mean: Number(mean.toFixed(2)),
				p50: Number(quantile(zs, 0.5).toFixed(2)),
				p90: Number(quantile(zs, 0.9).toFixed(2)),
				ge2Rate: pct(ge2, zs.length),
			}
		}

		if (debugOut) writeFileSync(debugOut, JSON.stringify(debugCases, null, 1), 'utf8')
		const round4 = (value) => Number(value.toFixed(4))
		const uni = unified
		const uniTp = uni.positives.tp
		const uniFp = (uni.positives.delivered - uniTp) + uni.negatives.delivered
		const uniFn = uni.positives.expected - uniTp
		const uniPrecision = uniTp + uniFp > 0 ? uniTp / (uniTp + uniFp) : 1
		const uniRecall = uni.positives.expected > 0 ? uniTp / uni.positives.expected : 1
		const uniF1 = uniPrecision + uniRecall > 0 ? (2 * uniPrecision * uniRecall) / (uniPrecision + uniRecall) : 0
		const unifiedByTrackReport = {}
		for (const [key, t] of unifiedByTrack.entries()) {
			const positiveCases = t.cases - t.negCases
			const deliveredSlots = t.delivered + t.negDelivered
			const fp = (t.delivered - t.tp) + t.negDelivered
			const fn = t.expected - t.tp
			const precision = t.tp + fp > 0 ? t.tp / (t.tp + fp) : 1
			const recall = t.expected > 0 ? t.tp / t.expected : null
			const f1 = recall !== null && precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : null
			unifiedByTrackReport[key] = {
				track: t.track,
				kind: t.kind,
				cases: t.cases,
				positiveCases,
				negativeCases: t.negCases,
				negativeInjected: t.negInjected,
				expectedSlots: t.expected,
				deliveredSlots,
				tp: t.tp,
				fp,
				fn,
				precision: round4(precision),
				recall: recall === null ? null : round4(recall),
				f1: f1 === null ? null : round4(f1),
				caseCoverage: positiveCases > 0 ? round4(t.allHit / positiveCases) : null,
			}
		}
		const sortedEmbed = embedLatencies.slice().sort((a, b) => a - b)
		const sortedTotal = totalLatencies.slice().sort((a, b) => a - b)
		const report = {
			suiteVersion: fixture.version,
			modelId: embedder.modelId,
			modelKind: embedder.kind,
			preset,
			rerank: {
				enabled: enableRerank,
				modelId: reranker ? reranker.modelId : null,
			},
			corpus: {
				facts: (fixture.corpus.facts || []).length,
				topics: (fixture.corpus.topics || []).length,
				standingFactKeys: standingFactKeys.size,
				embedCorpusMs: Math.round(embedCorpusMs),
			},
			latencyMs: {
				embedP50: Number(quantile(sortedEmbed, 0.5).toFixed(2)),
				embedP95: Number(quantile(sortedEmbed, 0.95).toFixed(2)),
				endToEndP50: Number(quantile(sortedTotal, 0.5).toFixed(2)),
				endToEndP95: Number(quantile(sortedTotal, 0.95).toFixed(2)),
			},
			positives: {
				total: fixture.positives.length,
				proactiveHit: posProactiveHit,
				proactiveRecall: posProactiveHit / fixture.positives.length,
				ci95: fmtCI(posProactiveHit, fixture.positives.length),
				wrongSlot: posWrongSlot,
				vecTop1: posVecTop1 / fixture.positives.length,
				vecTop3: posVecTop3 / fixture.positives.length,
				toolRawR3: posToolRawR3 / fixture.positives.length,
				toolMergedR3: posToolMergedR3 / fixture.positives.length,
				episodicLeakCount,
				byBucket: Object.fromEntries(posByBucket),
				missReasons: Object.fromEntries([...missReasons.entries()].sort((a, b) => b[1] - a[1])),
			},
			hardNegatives: {
				total: fixture.hardNegatives.length,
				injected: negInjected,
				injectionRate: negInjected / fixture.hardNegatives.length,
				ci95: fmtCI(negInjected, fixture.hardNegatives.length),
				forbidden: negForbidden,
				byBucket: Object.fromEntries(negByBucket),
			},
			genericControls: {
				total: (fixture.genericControls || []).length,
				injected: gcInjected,
			},
			cognitiveTraps: {
				total: (fixture.cognitiveTraps || []).length,
				injected: ctInjected,
				forbidden: ctForbidden,
			},
			loto: {
				total: lotoTotal,
				falseInjected: lotoFalseInjected,
				falseInjectionRate: lotoTotal ? lotoFalseInjected / lotoTotal : 0,
				ci95: fmtCI(lotoFalseInjected, lotoTotal),
				elapsedMs: Math.round(lotoMs),
				byBucket: Object.fromEntries(lotoByBucket),
			},
			zScorePoolComparison: {
				positives: {
					zhOnZh: summarizeZ(zDistPos.zhOnZh),
					zhOnMixed: summarizeZ(zDistPos.zhOnMixed),
					enOnEn: summarizeZ(zDistPos.enOnEn),
					enOnMixed: summarizeZ(zDistPos.enOnMixed),
				},
				hardNegatives: {
					zhOnZh: summarizeZ(zDistNeg.zhOnZh),
					zhOnMixed: summarizeZ(zDistNeg.zhOnMixed),
					enOnEn: summarizeZ(zDistNeg.enOnEn),
					enOnMixed: summarizeZ(zDistNeg.enOnMixed),
				},
			},
			unified: {
				cases: uni.positives.total + uni.negatives.total,
				positives: {
					total: uni.positives.total,
					expectedSlots: uni.positives.expected,
					deliveredSlots: uni.positives.delivered,
					tp: uniTp,
					allHit: uni.positives.allHit,
					caseCoverage: uni.positives.total > 0 ? round4(uni.positives.allHit / uni.positives.total) : 0,
				},
				negatives: {
					total: uni.negatives.total,
					injected: uni.negatives.injected,
					deliveredSlots: uni.negatives.delivered,
					falseInsertionRate: uni.negatives.total > 0 ? round4(uni.negatives.injected / uni.negatives.total) : 0,
				},
				micro: {
					tp: uniTp,
					fp: uniFp,
					fn: uniFn,
					precision: round4(uniPrecision),
					recall: round4(uniRecall),
					f1: round4(uniF1),
					caseCoverage: uni.positives.total > 0 ? round4(uni.positives.allHit / uni.positives.total) : 0,
					falseInsertionRate: uni.negatives.total > 0 ? round4(uni.negatives.injected / uni.negatives.total) : 0,
				},
				byTrack: unifiedByTrackReport,
			},
		}

		const gateResult = evaluateProactiveGate(report, {
			enableRerank,
			skipLoto,
			minRecall: numFlag(argv, '--min-recall'),
			minPrecision: numFlag(argv, '--min-precision'),
			minF1: numFlag(argv, '--min-f1'),
			maxCognitiveTrapFp: numFlag(argv, '--max-cognitive-trap-fp'),
			maxHardNegForbidden: numFlag(argv, '--max-hard-neg-forbidden'),
		})
		report.gate = { enabled: gateMode, passed: gateResult.passed, failures: gateResult.failures }

		if (jsonOut) {
			console.log(JSON.stringify(report, null, 2))
			if (gateMode && !gateResult.passed) {
				console.error('\n[GATE FAILED] ' + gateResult.failures.join(' | '))
				process.exitCode = 1
			}
			return
		}

		console.log(`=== Proactive Recall Strict Benchmark v2 (${report.modelId} | preset=${preset}) ===`)
		console.log(
			`Corpus: ${report.corpus.facts} facts + ${report.corpus.topics} topics + ${report.corpus.standingFactKeys} standing keys (embed ${report.corpus.embedCorpusMs}ms)`,
		)
		console.log(
			`Latency: embed p50=${report.latencyMs.embedP50}ms p95=${report.latencyMs.embedP95}ms | end-to-end p50=${report.latencyMs.endToEndP50}ms p95=${report.latencyMs.endToEndP95}ms`,
		)
		console.log('')
		console.log(
			`[1. Positives: ${posProactiveHit}/${fixture.positives.length} = ${pct(posProactiveHit, fixture.positives.length)} CI95 ${report.positives.ci95}]` +
				` | WrongSlot=${posWrongSlot} | Leak=${episodicLeakCount}`,
		)
		console.log(
			`    Retrieval: Vec@1=${pct(posVecTop1, fixture.positives.length)} | Vec@3=${pct(posVecTop3, fixture.positives.length)} | Tool(raw@3)=${pct(posToolRawR3, fixture.positives.length)} | Tool(merged)=${pct(posToolMergedR3, fixture.positives.length)}`,
		)
		for (const [bucket, b] of posByBucket.entries()) {
			console.log(
				`    - ${bucket.padEnd(14)}: proactive=${String(b.proactiveHit).padStart(2)}/${b.total} (${pct(b.proactiveHit, b.total).padStart(5)})` +
					` | vec@1=${pct(b.vecTop1, b.total).padStart(5)} | vec@3=${pct(b.vecTop3, b.total).padStart(5)} | tool=${pct(b.toolMergedR3, b.total).padStart(5)} | wrong=${b.wrongSlot}`,
			)
		}
		console.log('    Miss breakdown:', Object.entries(report.positives.missReasons).map(([k, v]) => `${k}=${v}`).join(', '))
		console.log('')
		console.log(
			`[2. High-Intensity Hard Negatives: ${negInjected}/${fixture.hardNegatives.length} = ${pct(negInjected, fixture.hardNegatives.length)} FP CI95 ${report.hardNegatives.ci95}] (forbidden=${negForbidden})`,
		)
		for (const [bucket, b] of negByBucket.entries()) {
			console.log(`    - ${bucket.padEnd(26)}: ${String(b.injected).padStart(2)}/${b.total} (${pct(b.injected, b.total).padStart(5)})`)
		}
		console.log(`    - generic_controls (isolated): ${gcInjected}/${report.genericControls.total} (${pct(gcInjected, report.genericControls.total)})`)
		if (report.cognitiveTraps.total > 0) {
			console.log(`    - cognitive_traps (isolated) : ${ctInjected}/${report.cognitiveTraps.total} (${pct(ctInjected, report.cognitiveTraps.total)}) (forbidden=${ctForbidden})`)
		}
		console.log('')
		if (!skipLoto) {
			console.log(
				`[3. Clean Isolated LOTO (target deleted): ${lotoFalseInjected}/${lotoTotal} = ${pct(lotoFalseInjected, lotoTotal)} FP CI95 ${report.loto.ci95}] (${report.loto.elapsedMs}ms)`,
			)
			for (const [bucket, b] of lotoByBucket.entries()) {
				console.log(`    - ${bucket.padEnd(14)}: ${String(b.falseInjected).padStart(2)}/${b.total} (${pct(b.falseInjected, b.total).padStart(5)})`)
			}
			console.log('')
		}
		console.log('[4. zScore Same-Language vs Mixed-Pool Diagnostics]')
		for (const group of ['positives', 'hardNegatives']) {
			const g = report.zScorePoolComparison[group]
			console.log(
				`    ${group.padEnd(13)} | ZH->ZH: p50=${g.zhOnZh.p50} (z>=2:${g.zhOnZh.ge2Rate}) vs Mixed: p50=${g.zhOnMixed.p50} (z>=2:${g.zhOnMixed.ge2Rate})` +
					` | EN->EN: p50=${g.enOnEn.p50} (z>=2:${g.enOnEn.ge2Rate}) vs Mixed: p50=${g.enOnMixed.p50} (z>=2:${g.enOnMixed.ge2Rate})`,
			)
		}
		console.log('')
		const u = report.unified
		console.log(
			`[5. Unified micro over ${u.cases} cases] TP=${u.micro.tp} FP=${u.micro.fp} FN=${u.micro.fn} | ` +
				`Precision=${pct(u.micro.tp, u.micro.tp + u.micro.fp)} Recall=${pct(u.micro.tp, u.micro.tp + u.micro.fn)} F1=${u.micro.f1.toFixed(3)} | ` +
				`CaseCoverage=${pct(u.positives.allHit, u.positives.total)} | NegativeInsertion=${pct(u.negatives.injected, u.negatives.total)}`,
		)
		for (const v of Object.values(u.byTrack)) {
			const line = v.expectedSlots > 0
				? `recall=${pct(v.tp, v.expectedSlots)} precision=${pct(v.tp, v.tp + v.fp)}`
				: `insertion=${pct(v.negativeInjected, v.negativeCases)}`
			console.log(`    - ${v.track}/${v.kind} (${v.cases}): ${line}`)
		}

		if (verbose) {
			if (negFpDetails.length) {
				console.log('\n--- Hard Negative False Positives ---')
				for (const d of negFpDetails) console.log(`  ${d.id} [${d.bucket}] -> ${d.refs.join(',')} | ${d.prompt}`)
			}
			if (ctFpDetails.length) {
				console.log('\n--- Cognitive Trap False Positives ---')
				for (const d of ctFpDetails) console.log(`  ${d.id} -> ${d.refs.join(',')} | ${d.prompt}`)
			}
			if (lotoFpDetails.length) {
				console.log('\n--- LOTO False Injections (first 15) ---')
				for (const d of lotoFpDetails.slice(0, 15)) console.log(`  ${d.id} [${d.bucket}] -> ${d.injected.join(',')} | ${d.prompt}`)
			}
			if (missDetails.length) {
				console.log('\n--- Positive Misses (first 15) ---')
				for (const d of missDetails.slice(0, 15)) {
					console.log(`  ${d.id} [${d.bucket}] rank=#${d.rank} sim=${d.sim} z=${d.z} lex=${d.lexScore} sh=${d.sh}/${d.totalTerms} (${d.reason})`)
				}
			}
		}
		if (gateMode) {
			if (!gateResult.passed) {
				console.error('\n[GATE FAILED] ' + gateResult.failures.join(' | '))
				process.exitCode = 1
			} else {
				console.log(`\n[GATE PASSED] rerank=${enableRerank ? reranker.modelId : 'off'} | preset=${preset}`)
			}
		}
	} finally {
		store.close()
		rmSync(home, { recursive: true, force: true })
		if (tempModelCache) rmSync(tempModelCache, { recursive: true, force: true })
		if (reranker) reranker.close()
	}
}

main().catch((err) => {
	console.error(err)
	process.exit(1)
})
