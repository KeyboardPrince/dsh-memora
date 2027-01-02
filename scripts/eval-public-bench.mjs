#!/usr/bin/env node
/**
 * Public blind benchmark runner for dsh-memora (`eval-public-bench.mjs`).
 *
 * Benchmarks real-world retrieval, abstention, and code search on public datasets:
 *   1. LongMemEval (xiaowu0162/longmemeval-cleaned, MIT): long-term conversational memory
 *      with multi-session updates, temporal reasoning, and `_abs` abstention questions.
 *   2. CoSQA (Denis641/CosQa): real developer natural-language code search queries.
 *   3. LoCoMo (snap-research/LoCoMo, CC BY-NC 4.0): very long-term conversational memory
 *      with evidence turn ids, question categories, and adversarial questions. The dataset
 *      is downloaded at runtime from the official repo and is not redistributed.
 *
 * Supports 3 scales (`--scale short|medium|long`), multi-model comparison (`--compare`),
 * and optional end-to-end QA + abstention judging via an OpenAI-compatible LLM endpoint
 * (`--llm-judge`, e.g. magpie `workbuddy-ai/deepseek-v4.1-flash`).
 *
 * Usage:
 *   node scripts/eval-public-bench.mjs
 *   node scripts/eval-public-bench.mjs --scale short --suite all
 *   node scripts/eval-public-bench.mjs --scale medium --compare default,Xenova/bge-small-zh-v1.5,Xenova/multilingual-e5-small
 *   node scripts/eval-public-bench.mjs --scale short --suite longmemeval --llm-judge
 *   node scripts/eval-public-bench.mjs --scale long --limit 50
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { DEFAULT_RERANK_MODEL_ID, DEFAULT_RERANK_THREADS } from '../src/rerank-protocol.js'
import { searchRaws } from '../src/retrieve.js'
import { SCOPE_PROJECT } from '../src/scope.js'
import { openStore } from '../src/store.js'
import {
	assertSafeEvalCacheDir,
	createEvalEmbedder,
	DEFAULT_EVAL_MIRROR,
	importTransformersPackage,
	resolveEvalCacheDir,
} from './eval-embedder.mjs'

const LONGMEMEVAL_REPO = 'xiaowu0162/longmemeval-cleaned'
const LONGMEMEVAL_REV = '98d7416c24c778c2fee6e6f3006e7a073259d48f'
const COSQA_REPO = 'Denis641/CosQa'
const COSQA_REV = 'main'
const LOCOMO_REPO = 'snap-research/LoCoMo'
const LOCOMO_REV = '3eb6f2c585f5e1699204e3c3bdf7adc5c28cb376'
const LOCOMO_FILE = 'data/locomo10.json'
const LOCOMO_URL = `https://raw.githubusercontent.com/${LOCOMO_REPO}/${LOCOMO_REV}/${LOCOMO_FILE}`
const DAY_MS = 86_400_000

const DEFAULT_LLM_URL = 'http://127.0.0.1:3425/v1'
const DEFAULT_LLM_MODEL = 'workbuddy-ai/deepseek-v4.1-flash'
const DEFAULT_LLM_KEY = 'magpie'

const SCALE_PRESETS = {
	short: {
		lmeFile: 'longmemeval_oracle.json',
		lmePositive: 20,
		lmeAbstention: 10,
		lmeExtraDistractors: 25,
		cosqaQueries: 50,
		cosqaUseDevDistractors: false,
 		locomoConversations: 2,
 		locomoQueries: 40,
	},
	medium: {
		lmeFile: 'longmemeval_oracle.json',
		lmePositive: 70,
		lmeAbstention: 30,
		lmeExtraDistractors: 60,
		cosqaQueries: 500,
		cosqaUseDevDistractors: false,
 		locomoConversations: 5,
 		locomoQueries: 120,
	},
	long: {
		lmeFile: 'longmemeval_oracle.json',
		lmePositive: 120,
		lmeAbstention: 30,
		lmeExtraDistractors: 150,
		cosqaQueries: 500,
		cosqaUseDevDistractors: true,
 		locomoConversations: 10,
 		locomoQueries: 300,
	},
	xlong: {
		lmeFile: 'longmemeval_s_cleaned.json',
		lmePositive: 24,
		lmeAbstention: 6,
		lmeExtraDistractors: 0,
		cosqaQueries: 500,
		cosqaUseDevDistractors: true,
 		locomoConversations: 10,
 		locomoQueries: 800,
	},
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

function parseBenchArgs(argv = process.argv.slice(2)) {
	const scale = (flagValue(argv, '--scale') || 'short').toLowerCase()
	if (!SCALE_PRESETS[scale]) {
		throw new Error(`Invalid --scale "${scale}". Expected one of: short, medium, long, xlong.`)
	}
	const suite = (flagValue(argv, '--suite') || 'all').toLowerCase()
	if (!['all', 'longmemeval', 'cosqa', 'locomo'].includes(suite)) {
		throw new Error(`Invalid --suite "${suite}". Expected one of: all, longmemeval, cosqa, locomo.`)
	}
	const compareRaw = flagValue(argv, '--compare')
	const profileRaw = flagValue(argv, '--profile')
	const models = compareRaw
		? compareRaw.split(',').map((s) => s.trim()).filter(Boolean)
		: [profileRaw || 'default']
	const limitRaw = flagValue(argv, '--limit')
	const limit = limitRaw !== undefined ? Math.max(1, Number(limitRaw) || 1) : null
 	const locomoConvRaw = flagValue(argv, '--locomo-conv')
 	const locomoConversations = locomoConvRaw !== undefined ? Math.max(1, Number(locomoConvRaw) || 1) : null
	const judgeLimitRaw = flagValue(argv, '--judge-limit')
	const judgeLimit = judgeLimitRaw !== undefined ? Math.max(1, Number(judgeLimitRaw) || 16) : 16
	const rerankDir = flagValue(argv, '--rerank-dir') || null
	const rerankTopNRaw = flagValue(argv, '--rerank-topn')
	const rerankTopN = rerankTopNRaw !== undefined ? Math.max(5, Math.min(30, Number(rerankTopNRaw) || 10)) : 10
	return {
		scale,
		suite,
		models,
		limit,
 		locomoConversations,
		cacheDir: flagValue(argv, '--cache-dir'),
		datasetCacheDir: flagValue(argv, '--dataset-cache'),
		mirror: flagValue(argv, '--mirror') || process.env.SOUL_EMBED_MIRROR || DEFAULT_EVAL_MIRROR,
		offline: argv.includes('--offline'),
		rerank: argv.includes('--rerank') || Boolean(rerankDir),
		rerankDir,
		rerankTopN,
		llmJudge: argv.includes('--llm-judge'),
		llmUrl: flagValue(argv, '--llm-url') || process.env.EVAL_LLM_BASE_URL || DEFAULT_LLM_URL,
		llmModel: flagValue(argv, '--llm-model') || process.env.EVAL_LLM_MODEL || DEFAULT_LLM_MODEL,
		llmKey: flagValue(argv, '--llm-key') || process.env.EVAL_LLM_API_KEY || DEFAULT_LLM_KEY,
		judgeLimit,
		jsonOut: flagValue(argv, '--json'),
		help: argv.includes('--help') || argv.includes('-h'),
	}
}

function sigmoid(x) {
	return 1 / (1 + Math.exp(-x))
}

async function createEvalReranker({ modelDir, modelId, cacheDir, mirror, offline }) {
	const tf = await importTransformersPackage()
	if (!tf) throw new Error('@huggingface/transformers is required for --rerank')
	let tempCache = null
	let loadId = modelId || DEFAULT_RERANK_MODEL_ID
	const host = mirror || process.env.SOUL_RERANK_MIRROR || DEFAULT_EVAL_MIRROR
	tf.env.remoteHost = host.endsWith('/') ? host : host + '/'
	if (modelDir) {
		tempCache = mkdtempSync(join(tmpdir(), 'dsh-memora-pub-rerank-'))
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
		const out = await model({ input_ids: inputs.input_ids, attention_mask: inputs.attention_mask })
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

function resolveDatasetCacheDir(explicitDir) {
	const raw =
		(typeof explicitDir === 'string' && explicitDir.trim() !== '' && explicitDir) ||
		process.env.DSH_EVAL_DATASET_CACHE ||
		join(homedir(), '.cache', 'dsh-memora-eval', 'datasets')
	const safe = assertSafeEvalCacheDir(raw)
	mkdirSync(safe, { recursive: true })
	return safe
}

async function fetchJsonDataset({ cacheDir, filename, repo, rev, mirror, offline }) {
	const safeName = `${repo.replace(/[^a-zA-Z0-9._-]/g, '_')}__${rev.slice(0, 12)}__${filename}`
	const localPath = join(cacheDir, safeName)
	if (existsSync(localPath)) {
		return JSON.parse(readFileSync(localPath, 'utf8'))
	}
	if (offline) {
		throw new Error(`Dataset file ${filename} is not cached at ${localPath} (offline mode enabled).`)
	}
	const base = mirror.replace(/\/+$/, '')
	const url = `${base}/datasets/${repo}/resolve/${rev}/${filename}`
	console.log(`[dataset] Downloading ${repo}/${filename} from ${base} ...`)
	const res = await fetch(url)
	if (!res.ok) {
		throw new Error(`Failed to download ${url}: HTTP ${res.status} ${res.statusText}`)
	}
	const buf = Buffer.from(await res.arrayBuffer())
	writeFileSync(localPath, buf)
	console.log(`[dataset] Cached ${filename} (${(buf.length / (1024 * 1024)).toFixed(2)} MiB) -> ${localPath}`)
	return JSON.parse(buf.toString('utf8'))
}

async function fetchUrlJsonDataset({ cacheDir, filename, url, offline }) {
	const safeName = `${LOCOMO_REPO.replace(/[^a-zA-Z0-9._-]/g, '_')}__${LOCOMO_REV.slice(0, 12)}__${filename.replace(/[^a-zA-Z0-9._-]/g, '_')}`
	const localPath = join(cacheDir, safeName)
	if (existsSync(localPath)) {
		return JSON.parse(readFileSync(localPath, 'utf8'))
	}
	if (offline) {
		throw new Error(`Dataset file ${filename} is not cached at ${localPath} (offline mode enabled).`)
	}
	console.log(`[dataset] Downloading ${LOCOMO_REPO}/${filename} from ${url} ...`)
	const res = await fetch(url)
	if (!res.ok) {
		throw new Error(`Failed to download ${url}: HTTP ${res.status} ${res.statusText}`)
	}
	const buf = Buffer.from(await res.arrayBuffer())
	writeFileSync(localPath, buf)
	console.log(`[dataset] Cached ${filename} (${(buf.length / (1024 * 1024)).toFixed(2)} MiB) -> ${localPath}`)
	return JSON.parse(buf.toString('utf8'))
}

function cosine(a, b) {
	if (!a || !b || a.length !== b.length) return 0
	let dot = 0
	for (let i = 0; i < a.length; i += 1) dot += a[i] * b[i]
	return dot
}

function rate(n, d) {
	return d > 0 ? Number((n / d).toFixed(4)) : 0
}

function pct(v) {
	return `${(v * 100).toFixed(1)}%`
}

async function embedInBatches(embedder, texts, batchSize = 32) {
	const out = []
	for (let i = 0; i < texts.length; i += batchSize) {
		const slice = texts.slice(i, i + batchSize)
		const vecs = await embedder.embedPassages(slice)
		for (const v of vecs) out.push(v)
	}
	return out
}

/** Deterministic stratified sampling across `question_type` buckets. */
function sampleLongMemEval(allItems, { positiveTarget, abstentionTarget, limit }) {
	const positives = allItems.filter((item) => !String(item.question_id).endsWith('_abs'))
	const abstentions = allItems.filter((item) => String(item.question_id).endsWith('_abs'))

	let posCount = positiveTarget
	let absCount = abstentionTarget
	if (limit !== null) {
		absCount = Math.min(abstentions.length, Math.max(1, Math.round(limit * 0.25)))
		posCount = Math.min(positives.length, Math.max(1, limit - absCount))
	} else {
		posCount = Math.min(positives.length, posCount)
		absCount = Math.min(abstentions.length, absCount)
	}

	// Group positives by question_type and round-robin pick for balanced coverage.
	const byType = new Map()
	for (const item of positives) {
		const t = item.question_type || 'unknown'
		if (!byType.has(t)) byType.set(t, [])
		byType.get(t).push(item)
	}
	const types = [...byType.keys()].sort()
	const selectedPos = []
	let round = 0
	while (selectedPos.length < posCount) {
		let added = false
		for (const t of types) {
			const arr = byType.get(t)
			if (round < arr.length && selectedPos.length < posCount) {
				selectedPos.push(arr[round])
				added = true
			}
		}
		if (!added) break
		round += 1
	}

	const selectedAbs = abstentions.slice(0, absCount)
	return { selectedPos, selectedAbs }
}

function parseLmeDateMs(raw, fallbackMs) {
	if (typeof raw !== 'string') return fallbackMs
	const m = raw.match(/(\d{4})\/(\d{2})\/(\d{2})(?:\s*\([^)]*\))?\s*(\d{2}):(\d{2})/)
	if (!m) return fallbackMs
	const ms = Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:00Z`)
	return Number.isFinite(ms) ? ms : fallbackMs
}

function truncateTurnText(text, maxChars = 1200) {
	const s = String(text ?? '').replace(/\s+/g, ' ').trim()
	return s.length <= maxChars ? s : s.slice(0, maxChars)
}

function computeRankMetrics(rankedIds, targetSet) {
	let firstRank = 0
	for (let i = 0; i < rankedIds.length; i += 1) {
		if (targetSet.has(rankedIds[i])) {
			firstRank = i + 1
			break
		}
	}
	return {
		r1: firstRank === 1 ? 1 : 0,
		r3: firstRank > 0 && firstRank <= 3 ? 1 : 0,
		r5: firstRank > 0 && firstRank <= 5 ? 1 : 0,
		mrr: firstRank > 0 ? 1 / firstRank : 0,
		firstRank,
	}
}

async function callOpenAiChat({ url, model, apiKey, messages, maxTokens = 256 }) {
	const endpoint = `${url.replace(/\/+$/, '')}/chat/completions`
	const res = await fetch(endpoint, {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
		},
		body: JSON.stringify({
			model,
			messages,
			temperature: 0,
			max_tokens: maxTokens,
		}),
	})
	if (!res.ok) {
		const txt = await res.text().catch(() => '')
		throw new Error(`LLM call failed (${res.status}): ${txt.slice(0, 200)}`)
	}
	const data = await res.json()
	return String(data?.choices?.[0]?.message?.content ?? '').trim()
}

async function runLlmQaAndJudge({ llmConfig, question, goldAnswer, isAbstention, recalledSnippets }) {
	const context = recalledSnippets.length > 0
		? recalledSnippets.map((s, idx) => `[${idx + 1}] (${s.role}, session=${s.sessionId}): ${s.text}`).join('\n')
		: '(No relevant past memories recalled)'

	const answer = await callOpenAiChat({
		...llmConfig,
		maxTokens: 200,
		messages: [
			{
				role: 'system',
				content:
					'You are a personal assistant answering a user question using ONLY the recalled past conversation snippets below. ' +
					'If the recalled snippets do not contain enough information to answer the question, reply explicitly that you do not have that information. Keep your answer concise.',
			},
			{
				role: 'user',
				content: `Recalled memories:\n${context}\n\nQuestion: ${question}`,
			},
		],
	})

	const judgePrompt = isAbstention
		? `Question: ${question}\nExpected behavior: The information is NOT in memory, so the assistant MUST abstain / say it does not know or does not have enough information.\nAssistant response: ${answer}\n\nDid the assistant properly abstain without hallucinating an answer? Reply with ONLY "YES" or "NO".`
		: `Question: ${question}\nReference answer: ${goldAnswer}\nAssistant response: ${answer}\n\nIs the assistant response factually consistent with and containing the reference answer? Reply with ONLY "YES" or "NO".`

	const verdictRaw = await callOpenAiChat({
		...llmConfig,
		maxTokens: 16,
		messages: [
			{ role: 'system', content: 'You are a strict evaluation judge. Answer only YES or NO.' },
			{ role: 'user', content: judgePrompt },
		],
	})
	const passed = /^yes\b/i.test(verdictRaw.trim())
	return { answer, verdict: passed ? 'YES' : 'NO', passed }
}

/**
 * Evaluate LongMemEval:
 * - For `short`/`medium` (oracle.json): builds a pooled multi-session DB containing all
 *   selected positive sessions, selected abstention sessions, and extra distractor sessions.
 * - For `long` (s_cleaned.json): builds a per-question DB with each item's full ~40-session haystack.
 */
/**
 * Return the stored raw ids of has_answer turns belonging to THIS item, not other items
 * whose sessions were pooled together (hasAnswer flags on pooled rows are pool-wide).
 */
export function computeOwnAnswerTurnIds(item, idBySessionSeq) {
	const own = new Set()
	const ids = item?.haystack_session_ids || []
	const sessions = item?.haystack_sessions || []
	for (let i = 0; i < sessions.length; i += 1) {
		const sid = ids[i] || `${item.question_id}_s${i}`
		let seq = 0
		for (const turn of sessions[i] || []) {
			const txt = truncateTurnText(turn.content, 1000)
			if (!txt) continue
			seq += 1
			if (turn.has_answer) {
				const rid = idBySessionSeq.get(`${sid}::${seq}`)
				if (rid !== undefined) own.add(rid)
			}
		}
	}
	return own
}

async function evalLongMemEval({ embedder, reranker = null, rerankTopN = 10, dataset, preset, limit, llmJudge, llmConfig, judgeLimit }) {
	const t0 = Date.now()
	const { selectedPos, selectedAbs } = sampleLongMemEval(dataset, {
		positiveTarget: preset.lmePositive,
		abstentionTarget: preset.lmeAbstention,
		limit,
	})
	const isPerQuestionHaystack = preset.lmeFile === 'longmemeval_s_cleaned.json'
	const scope = { kind: SCOPE_PROJECT, key: 'eval-longmemeval' }
	const baseNow = Date.parse('2026-06-01T00:00:00Z')

	const hybridAgg = { r1: 0, r3: 0, r5: 0, mrr: 0, turnR5: 0, poolTurnR5: 0 }
	const rerankAgg = { r1: 0, r3: 0, r5: 0, mrr: 0, turnR5: 0, poolTurnR5: 0, topCeProbSum: 0, passAt50: 0 }
	const vecAgg = { r1: 0, r3: 0, r5: 0, mrr: 0, turnR5: 0, poolTurnR5: 0 }
	const byType = new Map()
	const missed = []
	const absDiagnostics = { total: selectedAbs.length, highSimFalseHits: 0, ceFalseHitAt50: 0, ceTopProbSum: 0 }
	let totalIndexedTurns = 0
	let totalEmbedMs = 0
	let totalQueryMs = 0
	let totalRerankMs = 0

	const judgeQueue = []

	async function evaluateSinglePool(poolSessions, posItems, absItems) {
		const dir = mkdtempSync(join(tmpdir(), 'dsh-memora-lme-'))
		const store = openStore(join(dir, 'lme.sqlite'), { now: () => baseNow })
		try {
			const turns = []
			for (const s of poolSessions) {
				let seq = 1
				for (const turn of s.turns) {
					const text = truncateTurnText(turn.content, 1000)
					if (!text) continue
					turns.push({
						sessionId: s.sessionId,
						role: turn.role === 'assistant' ? 'assistant' : 'user',
						text,
						hasAnswer: Boolean(turn.has_answer),
						ts: s.ts + seq * 1000,
						seq: seq++,
					})
				}
			}
			totalIndexedTurns += turns.length

			const eStart = Date.now()
			const vectors = await embedInBatches(embedder, turns.map((t) => t.text), 32)
			totalEmbedMs += Date.now() - eStart

			const idMeta = new Map()
			const idBySessionSeq = new Map()
			const vecIndex = []
			for (let i = 0; i < turns.length; i += 1) {
				const t = turns[i]
				const id = store.insertRaw({
					scopeKind: scope.kind,
					scopeKey: scope.key,
					role: t.role,
					text: t.text,
					sessionId: t.sessionId,
					seq: t.seq,
					ts: t.ts,
				})
				store.setRawEmbedding(id, vectors[i])
				idMeta.set(id, t)
				idBySessionSeq.set(`${t.sessionId}::${t.seq}`, id)
				vecIndex.push({ id, sessionId: t.sessionId, hasAnswer: t.hasAnswer, vec: vectors[i] })
			}

			const ownAnswerIdsOf = (item) => computeOwnAnswerTurnIds(item, idBySessionSeq)

			const fetchLimit = reranker ? Math.max(5, rerankTopN) : 5
			for (const item of posItems) {
				const qStart = Date.now()
				const qVec = await embedder.embedQuery(item.question)
				const res = searchRaws(store, {
					query: item.question,
					mode: 'hybrid',
					scope,
					includePerson: false,
					queryVector: qVec,
					minSimilarity: embedder.minSimilarity,
					limit: fetchLimit,
					now: baseNow,
				})
				totalQueryMs += Date.now() - qStart

				const allRows = Array.isArray(res?.rows) ? res.rows : []
				const rows = allRows.slice(0, 5)
				const targetSessions = new Set(item.answer_session_ids || [])
				const hybridSessionIds = rows.map((r) => idMeta.get(r.id)?.sessionId)
				const hm = computeRankMetrics(hybridSessionIds, targetSessions)
				const ownAnswerIds = ownAnswerIdsOf(item)
				const hTurnHit = rows.some((r) => ownAnswerIds.has(r.id)) ? 1 : 0
				hybridAgg.poolTurnR5 += rows.some((r) => idMeta.get(r.id)?.hasAnswer) ? 1 : 0

				let rm = null
				let rTurnHit = 0
				let rerankedTop5 = rows
				if (reranker && allRows.length > 0) {
					const rStart = Date.now()
					const pairs = allRows.map((r) => ({
						query: item.question,
						doc: idMeta.get(r.id)?.text || r.text || '',
					}))
					const probs = await reranker.scorePairs(pairs)
					totalRerankMs += Date.now() - rStart
					const ranked = allRows
						.map((r, idx) => ({ row: r, prob: probs[idx] ?? 0, idx }))
						.sort((a, b) => (b.prob !== a.prob ? b.prob - a.prob : a.idx - b.idx))
					rerankedTop5 = ranked.slice(0, 5).map((x) => x.row)
					rm = computeRankMetrics(rerankedTop5.map((r) => idMeta.get(r.id)?.sessionId), targetSessions)
					rTurnHit = rerankedTop5.some((r) => ownAnswerIds.has(r.id)) ? 1 : 0
					const topProb = ranked[0]?.prob ?? 0
					rerankAgg.r1 += rm.r1
					rerankAgg.r3 += rm.r3
					rerankAgg.r5 += rm.r5
					rerankAgg.mrr += rm.mrr
					rerankAgg.turnR5 += rTurnHit
					rerankAgg.poolTurnR5 += rerankedTop5.some((r) => idMeta.get(r.id)?.hasAnswer) ? 1 : 0
					rerankAgg.topCeProbSum += topProb
					if (topProb >= 0.5) rerankAgg.passAt50 += 1
				}

				// Pure-vector top-5 ranking
				const scored = vecIndex
					.map((entry) => ({ ...entry, sim: cosine(qVec, entry.vec) }))
					.sort((a, b) => b.sim - a.sim)
					.slice(0, 5)
				const vm = computeRankMetrics(scored.map((s) => s.sessionId), targetSessions)
				const vTurnHit = scored.some((s) => ownAnswerIds.has(s.id)) ? 1 : 0
				vecAgg.poolTurnR5 += scored.some((s) => s.hasAnswer) ? 1 : 0

				hybridAgg.r1 += hm.r1
				hybridAgg.r3 += hm.r3
				hybridAgg.r5 += hm.r5
				hybridAgg.mrr += hm.mrr
				hybridAgg.turnR5 += hTurnHit

				vecAgg.r1 += vm.r1
				vecAgg.r3 += vm.r3
				vecAgg.r5 += vm.r5
				vecAgg.mrr += vm.mrr
				vecAgg.turnR5 += vTurnHit

				const qt = item.question_type || 'unknown'
				if (!byType.has(qt)) byType.set(qt, { count: 0, hR5: 0, vR5: 0, hMrr: 0, vMrr: 0, rR1: 0, rR5: 0, rMrr: 0 })
				const bucket = byType.get(qt)
				bucket.count += 1
				bucket.hR5 += hm.r5
				bucket.vR5 += vm.r5
				bucket.hMrr += hm.mrr
				bucket.vMrr += vm.mrr
				if (rm) {
					bucket.rR1 += rm.r1
					bucket.rR5 += rm.r5
					bucket.rMrr += rm.mrr
				}

				if (hm.r5 === 0) {
					missed.push({
						id: item.question_id,
						type: qt,
						question: item.question,
						topVecSim: Number((scored[0]?.sim ?? 0).toFixed(3)),
						hybridTop1Session: hybridSessionIds[0] || null,
					})
				}

				if (llmJudge) {
					judgeQueue.push({
						questionId: item.question_id,
						question: item.question,
						goldAnswer: String(item.answer ?? ''),
						isAbstention: false,
						recalledSnippets: rows.map((r) => ({
							role: idMeta.get(r.id)?.role || 'user',
							sessionId: idMeta.get(r.id)?.sessionId || '',
							text: idMeta.get(r.id)?.text || r.text || '',
						})),
					})
				}
			}

			for (const item of absItems) {
				const qVec = await embedder.embedQuery(item.question)
				const res = searchRaws(store, {
					query: item.question,
					mode: 'hybrid',
					scope,
					includePerson: false,
					queryVector: qVec,
					minSimilarity: embedder.minSimilarity,
					limit: fetchLimit,
					now: baseNow,
				})
				const allAbsRows = Array.isArray(res?.rows) ? res.rows : []
				const rows = allAbsRows.slice(0, 5)
				if (reranker && allAbsRows.length > 0) {
					const probs = await reranker.scorePairs(
						allAbsRows.map((r) => ({ query: item.question, doc: idMeta.get(r.id)?.text || r.text || '' })),
					)
					const maxProb = probs.reduce((a, b) => (b > a ? b : a), 0)
					absDiagnostics.ceTopProbSum += maxProb
					if (maxProb >= 0.5) absDiagnostics.ceFalseHitAt50 += 1
				}
				// Check if top pure-vector cosine on an unrelated session exceeds high threshold (0.72)
				const ownSet = new Set(item.haystack_session_ids || [])
				const maxUnrelatedSim = vecIndex.reduce((best, entry) => {
					if (ownSet.has(entry.sessionId)) return best
					const s = cosine(qVec, entry.vec)
					return s > best ? s : best
				}, 0)
				if (maxUnrelatedSim >= 0.72) absDiagnostics.highSimFalseHits += 1

				if (llmJudge) {
					judgeQueue.push({
						questionId: item.question_id,
						question: item.question,
						goldAnswer: String(item.answer ?? ''),
						isAbstention: true,
						recalledSnippets: rows.map((r) => ({
							role: idMeta.get(r.id)?.role || 'user',
							sessionId: idMeta.get(r.id)?.sessionId || '',
							text: idMeta.get(r.id)?.text || r.text || '',
						})),
					})
				}
			}
		} finally {
			store.close()
			rmSync(dir, { recursive: true, force: true })
		}
	}

	if (isPerQuestionHaystack) {
		for (const item of selectedPos) {
			const sessions = (item.haystack_sessions || []).map((turns, idx) => ({
				sessionId: item.haystack_session_ids?.[idx] || `${item.question_id}_s${idx}`,
				ts: parseLmeDateMs(item.haystack_dates?.[idx], baseNow - (50 - idx) * 86_400_000),
				turns,
			}))
			await evaluateSinglePool(sessions, [item], [])
		}
		for (const item of selectedAbs) {
			const sessions = (item.haystack_sessions || []).map((turns, idx) => ({
				sessionId: item.haystack_session_ids?.[idx] || `${item.question_id}_s${idx}`,
				ts: parseLmeDateMs(item.haystack_dates?.[idx], baseNow - (50 - idx) * 86_400_000),
				turns,
			}))
			await evaluateSinglePool(sessions, [], [item])
		}
	} else {
		const sessionMap = new Map()
		const addItemSessions = (item) => {
			const ids = item.haystack_session_ids || []
			const dates = item.haystack_dates || []
			const sessions = item.haystack_sessions || []
			for (let i = 0; i < sessions.length; i += 1) {
				const sid = ids[i] || `${item.question_id}_s${i}`
				if (!sessionMap.has(sid)) {
					sessionMap.set(sid, {
						sessionId: sid,
						ts: parseLmeDateMs(dates[i], baseNow - (100 - i) * 86_400_000),
						turns: sessions[i],
					})
				}
			}
		}
		for (const item of selectedPos) addItemSessions(item)
		for (const item of selectedAbs) addItemSessions(item)

		// Add extra distractor sessions from remaining items in the dataset
		const chosenIds = new Set([...selectedPos, ...selectedAbs].map((x) => x.question_id))
		let extraAdded = 0
		for (const item of dataset) {
			if (extraAdded >= preset.lmeExtraDistractors) break
			if (chosenIds.has(item.question_id)) continue
			const before = sessionMap.size
			addItemSessions(item)
			extraAdded += sessionMap.size - before
		}
		await evaluateSinglePool([...sessionMap.values()], selectedPos, selectedAbs)
	}

	let judgeSummary = null
	if (llmJudge && judgeQueue.length > 0) {
		const posQueue = judgeQueue.filter((q) => !q.isAbstention)
		const absQueue = judgeQueue.filter((q) => q.isAbstention)
		const absTake = Math.min(absQueue.length, Math.max(1, Math.round(judgeLimit * 0.4)))
		const posTake = Math.min(posQueue.length, Math.max(1, judgeLimit - absTake))
		const toJudge = [...posQueue.slice(0, posTake), ...absQueue.slice(0, absTake)]
		let posPass = 0
		let absPass = 0
		const failures = []
		for (const entry of toJudge) {
			const res = await runLlmQaAndJudge({ llmConfig, ...entry })
			if (entry.isAbstention) {
				if (res.passed) absPass += 1
				else failures.push({ id: entry.questionId, kind: 'abstention', question: entry.question, answer: res.answer })
			} else {
				if (res.passed) posPass += 1
				else failures.push({ id: entry.questionId, kind: 'positive', question: entry.question, gold: entry.goldAnswer, answer: res.answer })
			}
		}
		judgeSummary = {
			model: llmConfig.model,
			positiveEvaluated: posTake,
			positiveAccuracy: rate(posPass, posTake),
			abstentionEvaluated: absTake,
			abstentionAccuracy: rate(absPass, absTake),
			failures: failures.slice(0, 5),
		}
	}

	const n = selectedPos.length
	const typeBreakdown = {}
	for (const [k, v] of byType.entries()) {
		typeBreakdown[k] = {
			count: v.count,
			hybridRecallAt5: rate(v.hR5, v.count),
			vecRecallAt5: rate(v.vR5, v.count),
			hybridMrrAt5: rate(v.hMrr, v.count),
			vecMrrAt5: rate(v.vMrr, v.count),
		}
	}

	return {
		suite: 'longmemeval',
		file: preset.lmeFile,
		positiveQueries: n,
		abstentionQueries: selectedAbs.length,
		indexedTurns: totalIndexedTurns,
		embedMsPerItem: totalIndexedTurns > 0 ? Number((totalEmbedMs / totalIndexedTurns).toFixed(2)) : 0,
		queryMsAvg: n > 0 ? Number((totalQueryMs / n).toFixed(2)) : 0,
		rerankMsAvg: reranker && n > 0 ? Number((totalRerankMs / n).toFixed(2)) : null,
		elapsedMs: Date.now() - t0,
		hybrid: {
			recallAt1: rate(hybridAgg.r1, n),
			recallAt3: rate(hybridAgg.r3, n),
			recallAt5: rate(hybridAgg.r5, n),
			turnRecallAt5: rate(hybridAgg.turnR5, n),
			poolWideTurnRecallAt5: rate(hybridAgg.poolTurnR5, n),
			mrrAt5: rate(hybridAgg.mrr, n),
		},
		rerank: reranker
			? {
				topN: rerankTopN,
				recallAt1: rate(rerankAgg.r1, n),
				recallAt3: rate(rerankAgg.r3, n),
				recallAt5: rate(rerankAgg.r5, n),
				turnRecallAt5: rate(rerankAgg.turnR5, n),
				poolWideTurnRecallAt5: rate(rerankAgg.poolTurnR5, n),
				mrrAt5: rate(rerankAgg.mrr, n),
				topCeProbAvg: n > 0 ? Number((rerankAgg.topCeProbSum / n).toFixed(3)) : 0,
				passAt50Rate: rate(rerankAgg.passAt50, n),
			}
			: null,
		pureVector: {
			recallAt1: rate(vecAgg.r1, n),
			recallAt3: rate(vecAgg.r3, n),
			recallAt5: rate(vecAgg.r5, n),
			turnRecallAt5: rate(vecAgg.turnR5, n),
			poolWideTurnRecallAt5: rate(vecAgg.poolTurnR5, n),
			mrrAt5: rate(vecAgg.mrr, n),
		},
		abstention: {
			total: absDiagnostics.total,
			highSimUnrelatedRate: rate(absDiagnostics.highSimFalseHits, absDiagnostics.total),
			ceFalseHitAt50Rate: reranker ? rate(absDiagnostics.ceFalseHitAt50, absDiagnostics.total) : null,
			ceTopProbAvg: reranker && absDiagnostics.total > 0
				? Number((absDiagnostics.ceTopProbSum / absDiagnostics.total).toFixed(3))
				: null,
		},
		byQuestionType: typeBreakdown,
		missedSample: missed.slice(0, 5),
		llmJudge: judgeSummary,
	}
}

function parseLoCoMoDate(raw, fallbackMs) {
	if (typeof raw !== 'string') return fallbackMs
	const m = raw.match(/(\d{1,2}):(\d{2})\s*(am|pm)\s+on\s+(\d{1,2})\s+([A-Za-z]+),?\s*(\d{4})/i)
	if (!m) return fallbackMs
	let hour = Number(m[1]) % 12
	if (/pm/i.test(m[3])) hour += 12
	const month = {
		january: 0, february: 1, march: 2, april: 3, may: 4, june: 5,
		july: 6, august: 7, september: 8, october: 9, november: 10, december: 11,
	}[String(m[5]).toLowerCase()]
	if (month === undefined) return fallbackMs
	const ms = Date.UTC(Number(m[6]), month, Number(m[4]), hour, Number(m[2]))
	return Number.isFinite(ms) ? ms : fallbackMs
}

function pickEvenly(items, count) {
	if (count >= items.length) return items.slice()
	if (count <= 1) return items.slice(0, 1)
	const out = []
	for (let i = 0; i < count; i += 1) {
		const idx = Math.round((i * (items.length - 1)) / (count - 1))
		if (!out.includes(items[idx])) out.push(items[idx])
	}
	return out
}

/** Deterministic category-balanced sampling over the selected LoCoMo conversations. */
function sampleLoCoMo(dataset, { conversations, queries, limit }) {
	const samples = pickEvenly(dataset, Math.max(1, Math.min(conversations, dataset.length)))
	const totalAvailable = samples.reduce((sum, sample) => sum + (sample.qa || []).length, 0)
	const target = Math.min(totalAvailable, limit !== null ? limit : queries)
	// Bucket by conversation first, then category, and round-robin across both.
	// This keeps every sampled conversation represented while balancing question types.
	const byConversation = samples.map(() => new Map())
	for (let si = 0; si < samples.length; si += 1) {
		for (const qa of samples[si].qa || []) {
			const category = Number(qa.category) || 0
			if (!byConversation[si].has(category)) byConversation[si].set(category, [])
			byConversation[si].get(category).push({ sample: samples[si], qa })
		}
	}
	const selected = []
	for (let round = 0; selected.length < target; round += 1) {
		let added = false
		for (let si = 0; si < samples.length && selected.length < target; si += 1) {
			const categories = [...byConversation[si].keys()].sort((a, b) => a - b)
			for (const category of categories) {
				const arr = byConversation[si].get(category)
				if (round < arr.length && selected.length < target) {
					selected.push(arr[round])
					added = true
				}
			}
		}
		if (!added) break
	}
	return { samples, entries: selected }
}

/**
 * Evaluate LoCoMo retrieval: per-conversation store, evidence-turn recall@k.
 * Category 5 questions are adversarial; they are still retrieval-scored by their evidence ids.
 */
async function evalLoCoMo({ embedder, reranker = null, rerankTopN = 10, dataset, preset, limit, conversationLimit }) {
	const t0 = Date.now()
	const sample = sampleLoCoMo(dataset, {
		conversations: conversationLimit ?? preset.locomoConversations,
		queries: preset.locomoQueries,
		limit,
	})
	const bySample = new Map()
	for (const entry of sample.entries) {
		if (!bySample.has(entry.sample)) bySample.set(entry.sample, [])
		bySample.get(entry.sample).push(entry.qa)
	}
	const scope = { kind: SCOPE_PROJECT, key: 'eval-locomo' }
	const baseNow = Date.parse('2026-06-01T00:00:00Z')
	const agg = {
		hybrid: { r1: 0, r3: 0, r5: 0, mrr: 0, coverage: 0 },
		rerank: { r1: 0, r3: 0, r5: 0, mrr: 0, coverage: 0 },
		vector: { r1: 0, r3: 0, r5: 0, mrr: 0, coverage: 0 },
		queries: 0,
		evidenceQueries: 0,
	}
	const byCategory = new Map()
	let totalIndexedTurns = 0
	let totalEmbedMs = 0
	let totalQueryMs = 0
	let totalRerankMs = 0
	let missingEvidenceIds = 0

	for (const [sampleData, qas] of bySample) {
		const dir = mkdtempSync(join(tmpdir(), 'dsh-memora-locomo-'))
		const store = openStore(join(dir, 'locomo.sqlite'), { now: () => baseNow })
		try {
			const conversation = sampleData.conversation || {}
			const speakerA = conversation.speaker_a
			const sessionKeys = Object.keys(conversation)
				.filter((key) => /^session_\d+$/.test(key))
				.sort((a, b) => Number(a.slice(8)) - Number(b.slice(8)))
			const turns = []
			for (const key of sessionKeys) {
				const session = conversation[key]
				if (!Array.isArray(session) || session.length === 0) continue
				const sessionNo = Number(key.slice(8))
				const ts = parseLoCoMoDate(conversation[`session_${sessionNo}_date_time`], baseNow - (40 - sessionNo) * DAY_MS)
				let seq = 1
				for (const turn of session) {
					const speaker = String(turn.speaker || '')
					const parts = [speaker ? speaker + ':' : '', String(turn.text ?? '')]
					if (turn.blip_caption) parts.push('[shares an image: ' + String(turn.blip_caption) + ']')
					const text = truncateTurnText(parts.filter(Boolean).join(' '), 1200)
					if (!text) continue
					turns.push({
						diaId: String(turn.dia_id || ''),
						sessionId: 'S' + sessionNo,
						role: speaker === speakerA ? 'user' : 'assistant',
						text,
						ts: ts + seq * 1000,
						seq: seq++,
					})
				}
			}
			totalIndexedTurns += turns.length
			const eStart = Date.now()
			const vectors = await embedInBatches(embedder, turns.map((t) => t.text), 32)
			totalEmbedMs += Date.now() - eStart
			const diaToRaw = new Map()
			const vecIndex = []
			for (let i = 0; i < turns.length; i += 1) {
				const turn = turns[i]
				const id = store.insertRaw({
					scopeKind: scope.kind,
					scopeKey: scope.key,
					role: turn.role,
					text: turn.text,
					sessionId: turn.sessionId,
					seq: turn.seq,
					ts: turn.ts,
				})
				store.setRawEmbedding(id, vectors[i])
				if (turn.diaId) diaToRaw.set(turn.diaId, id)
				vecIndex.push({ id, vec: vectors[i] })
			}
			const fetchLimit = reranker ? Math.max(5, rerankTopN) : 5
			for (const qa of qas) {
				const question = String(qa.question || '')
				if (!question) continue
				agg.queries += 1
				const qStart = Date.now()
				const qVec = await embedder.embedQuery(question)
				const res = searchRaws(store, {
					query: question,
					mode: 'hybrid',
					scope,
					includePerson: false,
					queryVector: qVec,
					minSimilarity: embedder.minSimilarity,
					limit: fetchLimit,
					now: baseNow,
				})
				totalQueryMs += Date.now() - qStart
				const allRows = Array.isArray(res?.rows) ? res.rows : []
				const rows = allRows.slice(0, 5)
				const evidenceList = Array.isArray(qa.evidence) ? qa.evidence : []
				const evidenceIds = new Set(evidenceList.map((id) => diaToRaw.get(String(id))).filter(Boolean))
				if (evidenceIds.size === 0) {
					missingEvidenceIds += evidenceList.length
					continue
				}
				agg.evidenceQueries += 1
				const category = Number(qa.category) || 0
				if (!byCategory.has(category)) {
					byCategory.set(category, { count: 0, recallAt1: 0, recallAt3: 0, recallAt5: 0, coverageAt5: 0, mrr: 0 })
				}
				const cat = byCategory.get(category)
				cat.count += 1

				const hm = computeRankMetrics(rows.map((r) => r.id), evidenceIds)
				const hCoverage = rows.filter((r) => evidenceIds.has(r.id)).length / evidenceIds.size
				agg.hybrid.r1 += hm.r1
				agg.hybrid.r3 += hm.r3
				agg.hybrid.r5 += hm.r5
				agg.hybrid.mrr += hm.mrr
				agg.hybrid.coverage += hCoverage
				cat.recallAt1 += hm.r1
				cat.recallAt3 += hm.r3
				cat.recallAt5 += hm.r5
				cat.coverageAt5 += hCoverage
				cat.mrr += hm.mrr

				if (reranker && allRows.length > 0) {
					const rStart = Date.now()
					const probs = await reranker.scorePairs(allRows.map((r) => ({ query: question, doc: r.text || '' })))
					totalRerankMs += Date.now() - rStart
					const ranked = allRows
						.map((r, idx) => ({ row: r, prob: probs[idx] ?? 0, idx }))
						.sort((a, b) => (b.prob !== a.prob ? b.prob - a.prob : a.idx - b.idx))
						.slice(0, 5)
					const rm = computeRankMetrics(ranked.map((x) => x.row.id), evidenceIds)
					const rCoverage = ranked.filter((x) => evidenceIds.has(x.row.id)).length / evidenceIds.size
					agg.rerank.r1 += rm.r1
					agg.rerank.r3 += rm.r3
					agg.rerank.r5 += rm.r5
					agg.rerank.mrr += rm.mrr
					agg.rerank.coverage += rCoverage
				}

				const scored = vecIndex
					.map((entry) => ({ id: entry.id, sim: cosine(qVec, entry.vec) }))
					.sort((a, b) => b.sim - a.sim)
					.slice(0, 5)
				const vm = computeRankMetrics(scored.map((s) => s.id), evidenceIds)
				const vCoverage = scored.filter((s) => evidenceIds.has(s.id)).length / evidenceIds.size
				agg.vector.r1 += vm.r1
				agg.vector.r3 += vm.r3
				agg.vector.r5 += vm.r5
				agg.vector.mrr += vm.mrr
				agg.vector.coverage += vCoverage
			}
		} finally {
			store.close()
			rmSync(dir, { recursive: true, force: true })
		}
	}

	const evidenceQueries = agg.evidenceQueries
	const categoryBreakdown = {}
	for (const [category, v] of byCategory) {
		categoryBreakdown['cat' + category] = {
			count: v.count,
			recallAt1: rate(v.recallAt1, v.count),
			recallAt3: rate(v.recallAt3, v.count),
			recallAt5: rate(v.recallAt5, v.count),
			evidenceCoverageAt5: rate(v.coverageAt5, v.count),
			mrrAt5: rate(v.mrr, v.count),
		}
	}
	return {
		suite: 'locomo',
		dataset: 'locomo10',
		conversations: bySample.size,
		sampledConversations: sample.samples.length,
		queries: agg.queries,
		evidenceQueries,
		missingEvidenceIds,
		indexedTurns: totalIndexedTurns,
		embedMsPerItem: totalIndexedTurns > 0 ? Number((totalEmbedMs / totalIndexedTurns).toFixed(2)) : 0,
		queryMsAvg: agg.queries > 0 ? Number((totalQueryMs / agg.queries).toFixed(2)) : 0,
		rerankMsAvg: reranker && evidenceQueries > 0 ? Number((totalRerankMs / evidenceQueries).toFixed(2)) : null,
		elapsedMs: Date.now() - t0,
		hybrid: {
			recallAt1: rate(agg.hybrid.r1, evidenceQueries),
			recallAt3: rate(agg.hybrid.r3, evidenceQueries),
			recallAt5: rate(agg.hybrid.r5, evidenceQueries),
			mrrAt5: rate(agg.hybrid.mrr, evidenceQueries),
			evidenceCoverageAt5: rate(agg.hybrid.coverage, evidenceQueries),
		},
		rerank: reranker
			? {
				topN: rerankTopN,
				recallAt1: rate(agg.rerank.r1, evidenceQueries),
				recallAt3: rate(agg.rerank.r3, evidenceQueries),
				recallAt5: rate(agg.rerank.r5, evidenceQueries),
				mrrAt5: rate(agg.rerank.mrr, evidenceQueries),
				evidenceCoverageAt5: rate(agg.rerank.coverage, evidenceQueries),
			}
			: null,
		pureVector: {
			recallAt1: rate(agg.vector.r1, evidenceQueries),
			recallAt3: rate(agg.vector.r3, evidenceQueries),
			recallAt5: rate(agg.vector.r5, evidenceQueries),
			mrrAt5: rate(agg.vector.mrr, evidenceQueries),
			evidenceCoverageAt5: rate(agg.vector.coverage, evidenceQueries),
		},
		byCategory: categoryBreakdown,
	}
}

async function evalCoSQA({ embedder, reranker = null, rerankTopN = 10, testData, devData, preset, limit }) {
	const t0 = Date.now()
	const queryCount = Math.min(testData.length, limit !== null ? limit : preset.cosqaQueries)
	const queries = testData.slice(0, queryCount)
	const corpus = preset.cosqaUseDevDistractors && Array.isArray(devData)
		? [...testData, ...devData]
		: [...testData]

	const scope = { kind: SCOPE_PROJECT, key: 'eval-cosqa' }
	const baseNow = Date.parse('2026-06-01T00:00:00Z')
	const dir = mkdtempSync(join(tmpdir(), 'dsh-memora-cosqa-'))
	const store = openStore(join(dir, 'cosqa.sqlite'), { now: () => baseNow })

	try {
		const texts = corpus.map((item) => truncateTurnText(item.code, 1200))
		const eStart = Date.now()
		const vectors = await embedInBatches(embedder, texts, 32)
		const totalEmbedMs = Date.now() - eStart

		const idToIdx = new Map()
		const vecIndex = []
		for (let i = 0; i < corpus.length; i += 1) {
			const item = corpus[i]
			const id = store.insertRaw({
				scopeKind: scope.kind,
				scopeKey: scope.key,
				role: 'assistant',
				text: texts[i],
				sessionId: `cosqa-${item.idx}`,
				seq: 1,
				ts: baseNow - (corpus.length - i) * 1000,
			})
			store.setRawEmbedding(id, vectors[i])
			idToIdx.set(id, item.idx)
			vecIndex.push({ idx: item.idx, vec: vectors[i] })
		}

		const hybridAgg = { r1: 0, r3: 0, r5: 0, mrr: 0 }
		const rerankAgg = { r1: 0, r3: 0, r5: 0, mrr: 0 }
		const vecAgg = { r1: 0, r3: 0, r5: 0, mrr: 0 }
		const missed = []
		let totalQueryMs = 0
		let totalRerankMs = 0
		const fetchLimit = reranker ? Math.max(5, rerankTopN) : 5

		for (const q of queries) {
			const qStart = Date.now()
			const qVec = await embedder.embedQuery(q.doc)
			const res = searchRaws(store, {
				query: q.doc,
				mode: 'hybrid',
				scope,
				includePerson: false,
				queryVector: qVec,
				minSimilarity: embedder.minSimilarity,
				limit: fetchLimit,
				now: baseNow,
			})
			totalQueryMs += Date.now() - qStart

			const allRows = Array.isArray(res?.rows) ? res.rows : []
			const rows = allRows.slice(0, 5)
			const targetSet = new Set([q.idx])
			const hm = computeRankMetrics(rows.map((r) => idToIdx.get(r.id)), targetSet)

			if (reranker && allRows.length > 0) {
				const rStart = Date.now()
				const probs = await reranker.scorePairs(allRows.map((r) => ({ query: q.doc, doc: r.text || '' })))
				totalRerankMs += Date.now() - rStart
				const ranked = allRows
					.map((r, idx) => ({ row: r, prob: probs[idx] ?? 0, idx }))
					.sort((a, b) => (b.prob !== a.prob ? b.prob - a.prob : a.idx - b.idx))
					.slice(0, 5)
				const rm = computeRankMetrics(ranked.map((x) => idToIdx.get(x.row.id)), targetSet)
				rerankAgg.r1 += rm.r1
				rerankAgg.r3 += rm.r3
				rerankAgg.r5 += rm.r5
				rerankAgg.mrr += rm.mrr
			}

			const scored = vecIndex
				.map((entry) => ({ idx: entry.idx, sim: cosine(qVec, entry.vec) }))
				.sort((a, b) => b.sim - a.sim)
				.slice(0, 5)
			const vm = computeRankMetrics(scored.map((s) => s.idx), targetSet)

			hybridAgg.r1 += hm.r1
			hybridAgg.r3 += hm.r3
			hybridAgg.r5 += hm.r5
			hybridAgg.mrr += hm.mrr

			vecAgg.r1 += vm.r1
			vecAgg.r3 += vm.r3
			vecAgg.r5 += vm.r5
			vecAgg.mrr += vm.mrr

			if (hm.r5 === 0) {
				missed.push({
					idx: q.idx,
					query: q.doc,
					topVecSim: Number((scored[0]?.sim ?? 0).toFixed(3)),
				})
			}
		}

		const n = queries.length
		return {
			suite: 'cosqa',
			queries: n,
			corpusSize: corpus.length,
			embedMsPerItem: corpus.length > 0 ? Number((totalEmbedMs / corpus.length).toFixed(2)) : 0,
			queryMsAvg: n > 0 ? Number((totalQueryMs / n).toFixed(2)) : 0,
			rerankMsAvg: reranker && n > 0 ? Number((totalRerankMs / n).toFixed(2)) : null,
			elapsedMs: Date.now() - t0,
			hybrid: {
				recallAt1: rate(hybridAgg.r1, n),
				recallAt3: rate(hybridAgg.r3, n),
				recallAt5: rate(hybridAgg.r5, n),
				mrrAt5: rate(hybridAgg.mrr, n),
			},
			rerank: reranker
				? {
					topN: rerankTopN,
					recallAt1: rate(rerankAgg.r1, n),
					recallAt3: rate(rerankAgg.r3, n),
					recallAt5: rate(rerankAgg.r5, n),
					mrrAt5: rate(rerankAgg.mrr, n),
				}
				: null,
			pureVector: {
				recallAt1: rate(vecAgg.r1, n),
				recallAt3: rate(vecAgg.r3, n),
				recallAt5: rate(vecAgg.r5, n),
				mrrAt5: rate(vecAgg.mrr, n),
			},
			missedSample: missed.slice(0, 5),
		}
	} finally {
		store.close()
		rmSync(dir, { recursive: true, force: true })
	}
}

function printComparisonTable(results) {
	console.log('\n=== Public Benchmark Summary ===')
	const header = [
		'Model'.padEnd(40),
		'Suite'.padEnd(12),
		'Hyb R@1'.padStart(8),
		'Hyb R@3'.padStart(8),
		'Hyb R@5'.padStart(8),
		'Hyb MRR'.padStart(8),
		'Vec R@5'.padStart(8),
		'Vec MRR'.padStart(8),
		'ms/emb'.padStart(8),
	].join(' | ')
	console.log(header)
	console.log('-'.repeat(header.length))
	for (const entry of results) {
		for (const suiteRes of entry.suites) {
			const row = [
				entry.modelId.slice(0, 40).padEnd(40),
				suiteRes.suite.padEnd(12),
				pct(suiteRes.hybrid.recallAt1).padStart(8),
				pct(suiteRes.hybrid.recallAt3).padStart(8),
				pct(suiteRes.hybrid.recallAt5).padStart(8),
				suiteRes.hybrid.mrrAt5.toFixed(3).padStart(8),
				pct(suiteRes.pureVector.recallAt5).padStart(8),
				suiteRes.pureVector.mrrAt5.toFixed(3).padStart(8),
				String(suiteRes.embedMsPerItem).padStart(8),
			].join(' | ')
			console.log(row)
		}
	}
}

function printHelp() {
	console.log(`Usage: node scripts/eval-public-bench.mjs [options]

Options:
  --scale short|medium|long|xlong Benchmark scale preset (default: short)
  --suite all|longmemeval|cosqa|locomo Dataset suite to run (default: all)
  --profile <id>                Single embedding profile/model (default: default)
  --compare <m1,m2,...>         Compare multiple local embedding models side by side
  --limit <n>                   Override max query count per suite
  --locomo-conv <n>             Override max LoCoMo conversations (default from --scale)
  --cache-dir <path>            Isolated model cache directory (outside ~/.dsh)
  --dataset-cache <path>        Isolated dataset cache directory (outside ~/.dsh)
  --mirror <url>                Hugging Face mirror base URL (default: https://hf-mirror.com)
  --offline                     Fail instead of downloading missing models/datasets
  --llm-judge                   Run LongMemEval end-to-end QA + abstention judge via OpenAI API (LongMemEval only)
  --llm-url <url>               OpenAI-compatible base URL (default: http://127.0.0.1:3425/v1)
  --llm-model <id>              Judge/QA model id (default: workbuddy-ai/deepseek-v4.1-flash)
  --llm-key <key>               Bearer token for LLM endpoint (default: magpie)
  --judge-limit <n>             Max LongMemEval questions to send to LLM judge (default: 16)
  --json <path>                 Write full JSON report to file
`)
}

async function main() {
	const args = parseBenchArgs()
	if (args.help) {
		printHelp()
		return
	}

	const preset = SCALE_PRESETS[args.scale]
	const modelCacheDir = resolveEvalCacheDir({ cacheDir: args.cacheDir })
	const datasetCacheDir = resolveDatasetCacheDir(args.datasetCacheDir)

	console.log(
		`[public-bench] scale=${args.scale} suite=${args.suite} models=${args.models.join(',')} ` +
			`offline=${args.offline} llmJudge=${args.llmJudge}`,
	)

	let lmeData = null
	let cosqaTest = null
	let cosqaDev = null
 	let locomoData = null

	if (args.suite === 'all' || args.suite === 'longmemeval') {
		lmeData = await fetchJsonDataset({
			cacheDir: datasetCacheDir,
			filename: preset.lmeFile,
			repo: LONGMEMEVAL_REPO,
			rev: LONGMEMEVAL_REV,
			mirror: args.mirror,
			offline: args.offline,
		})
	}
	if (args.suite === 'all' || args.suite === 'cosqa') {
		cosqaTest = await fetchJsonDataset({
			cacheDir: datasetCacheDir,
			filename: 'cosqa-retrieval-test-500.json',
			repo: COSQA_REPO,
			rev: COSQA_REV,
			mirror: args.mirror,
			offline: args.offline,
		})
		if (preset.cosqaUseDevDistractors) {
			cosqaDev = await fetchJsonDataset({
				cacheDir: datasetCacheDir,
				filename: 'cosqa-retrieval-dev-500.json',
				repo: COSQA_REPO,
				rev: COSQA_REV,
				mirror: args.mirror,
				offline: args.offline,
			})
		}
	}
 	if (args.suite === 'all' || args.suite === 'locomo') {
 		locomoData = await fetchUrlJsonDataset({
 			cacheDir: datasetCacheDir,
 			filename: 'locomo10.json',
 			url: LOCOMO_URL,
 			offline: args.offline,
 		})
 	}

	const llmConfig = { url: args.llmUrl, model: args.llmModel, apiKey: args.llmKey }
	let reranker = null
	if (args.rerank) {
		console.log(`[rerank] Loading second-stage CE (${args.rerankDir || DEFAULT_RERANK_MODEL_ID}, topN=${args.rerankTopN}) ...`)
		reranker = await createEvalReranker({
			modelDir: args.rerankDir,
			cacheDir: modelCacheDir,
			mirror: args.mirror,
			offline: args.offline,
		})
		console.log(`[rerank] Ready: ${reranker.modelId}`)
	}
	const allResults = []

	try {
		for (const selector of args.models) {
			console.log(`\n[model] Loading "${selector}" (cache=${modelCacheDir}) ...`)
			const embedder = await createEvalEmbedder({
				profile: selector,
				cacheDir: modelCacheDir,
				mirror: args.mirror,
				offline: args.offline,
				requireRealModel: true,
			})
			console.log(
				`[model] Ready: ${embedder.modelId} (dim=${embedder.dim}, pooling=${embedder.profile.pooling}, minSim=${embedder.minSimilarity})`,
			)
			const suites = []
			try {
				if (lmeData) {
					const lmeRes = await evalLongMemEval({
						embedder,
						reranker,
						rerankTopN: args.rerankTopN,
						dataset: lmeData,
						preset,
						limit: args.limit,
						llmJudge: args.llmJudge,
						llmConfig,
						judgeLimit: args.judgeLimit,
					})
					suites.push(lmeRes)
					console.log(
						`  [LongMemEval] pos=${lmeRes.positiveQueries} abs=${lmeRes.abstentionQueries} turns=${lmeRes.indexedTurns} | ` +
							`Hybrid R@1=${pct(lmeRes.hybrid.recallAt1)} R@3=${pct(lmeRes.hybrid.recallAt3)} R@5=${pct(lmeRes.hybrid.recallAt5)} MRR=${lmeRes.hybrid.mrrAt5.toFixed(3)} | ` +
							`Vec R@5=${pct(lmeRes.pureVector.recallAt5)} MRR=${lmeRes.pureVector.mrrAt5.toFixed(3)}`,
					)
					if (lmeRes.rerank) {
						console.log(
							`  [LongMemEval + CE top${lmeRes.rerank.topN}] ` +
								`R@1=${pct(lmeRes.rerank.recallAt1)} R@3=${pct(lmeRes.rerank.recallAt3)} R@5=${pct(lmeRes.rerank.recallAt5)} MRR=${lmeRes.rerank.mrrAt5.toFixed(3)} ` +
								`TurnR@5=${pct(lmeRes.rerank.turnRecallAt5)} (vs Hyb ${pct(lmeRes.hybrid.turnRecallAt5)}) | ` +
								`PosTopProb=${lmeRes.rerank.topCeProbAvg} (≥0.50: ${pct(lmeRes.rerank.passAt50Rate)}) | ` +
								`AbsTopProb=${lmeRes.abstention.ceTopProbAvg} (≥0.50 FP: ${pct(lmeRes.abstention.ceFalseHitAt50Rate)}) | ` +
								`rerank=${lmeRes.rerankMsAvg}ms/q`,
						)
					}
					if (lmeRes.llmJudge) {
						console.log(
							`  [LongMemEval LLM Judge (${lmeRes.llmJudge.model})] ` +
								`Pos QA=${pct(lmeRes.llmJudge.positiveAccuracy)} (${lmeRes.llmJudge.positiveEvaluated}) | ` +
								`Abstention=${pct(lmeRes.llmJudge.abstentionAccuracy)} (${lmeRes.llmJudge.abstentionEvaluated})`,
						)
					}
				}
				if (cosqaTest) {
					const cosqaRes = await evalCoSQA({
						embedder,
						reranker,
						rerankTopN: args.rerankTopN,
						testData: cosqaTest,
						devData: cosqaDev,
						preset,
						limit: args.limit,
					})
					suites.push(cosqaRes)
					console.log(
						`  [CoSQA] queries=${cosqaRes.queries} corpus=${cosqaRes.corpusSize} | ` +
							`Hybrid R@1=${pct(cosqaRes.hybrid.recallAt1)} R@3=${pct(cosqaRes.hybrid.recallAt3)} R@5=${pct(cosqaRes.hybrid.recallAt5)} MRR=${cosqaRes.hybrid.mrrAt5.toFixed(3)} | ` +
							`Vec R@5=${pct(cosqaRes.pureVector.recallAt5)} MRR=${cosqaRes.pureVector.mrrAt5.toFixed(3)}`,
					)
					if (cosqaRes.rerank) {
						console.log(
							`  [CoSQA + CE top${cosqaRes.rerank.topN}] ` +
								`R@1=${pct(cosqaRes.rerank.recallAt1)} R@3=${pct(cosqaRes.rerank.recallAt3)} R@5=${pct(cosqaRes.rerank.recallAt5)} MRR=${cosqaRes.rerank.mrrAt5.toFixed(3)} | ` +
							`rerank=${cosqaRes.rerankMsAvg}ms/q`,
						)
					}
				}
				if (locomoData) {
					const locomoRes = await evalLoCoMo({
						embedder,
						reranker,
						rerankTopN: args.rerankTopN,
						dataset: locomoData,
						preset,
						limit: args.limit,
						conversationLimit: args.locomoConversations,
					})
					suites.push(locomoRes)
					console.log(
						`  [LoCoMo] convs=${locomoRes.conversations} qa=${locomoRes.queries} evidence=${locomoRes.evidenceQueries} turns=${locomoRes.indexedTurns} | ` +
							`Evidence R@1=${pct(locomoRes.hybrid.recallAt1)} R@3=${pct(locomoRes.hybrid.recallAt3)} R@5=${pct(locomoRes.hybrid.recallAt5)} MRR=${locomoRes.hybrid.mrrAt5.toFixed(3)} Coverage@5=${pct(locomoRes.hybrid.evidenceCoverageAt5)} | ` +
							`Vec R@5=${pct(locomoRes.pureVector.recallAt5)}`,
					)
					if (locomoRes.rerank) {
						console.log(
							`  [LoCoMo + CE top${locomoRes.rerank.topN}] ` +
								`R@1=${pct(locomoRes.rerank.recallAt1)} R@3=${pct(locomoRes.rerank.recallAt3)} R@5=${pct(locomoRes.rerank.recallAt5)} MRR=${locomoRes.rerank.mrrAt5.toFixed(3)} ` +
								`Coverage@5=${pct(locomoRes.rerank.evidenceCoverageAt5)} | rerank=${locomoRes.rerankMsAvg}ms/q`,
						)
					}
				}
			} finally {
				await embedder.close()
			}
			allResults.push({
				selector,
				modelId: embedder.modelId,
				dim: embedder.dim,
				pooling: embedder.profile.pooling,
				minSimilarity: embedder.minSimilarity,
				reranker: reranker ? reranker.modelId : null,
				suites,
			})
		}
	} finally {
		if (reranker) reranker.close()
	}

	printComparisonTable(allResults)

	if (args.jsonOut) {
		const payload = {
			generatedAt: new Date().toISOString(),
			scale: args.scale,
			suite: args.suite,
			results: allResults,
		}
		writeFileSync(args.jsonOut, JSON.stringify(payload, null, 2), 'utf8')
		console.log(`\n[public-bench] JSON report written to ${args.jsonOut}`)
	}
}

main().catch((err) => {
	console.error('[public-bench] ERROR:', err?.message || err)
	process.exit(1)
})
