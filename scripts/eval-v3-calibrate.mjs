#!/usr/bin/env node
/**
 * Local model calibration & proactive threshold diagnostic tool.
 *
 * Usage:
 *   # Run baseline on currently cached default v1 model:
 *   node scripts/eval-v3-calibrate.mjs --offline
 *
 *   # Run on an unzipped local ONNX export directory (e.g. ep2 from Kaggle zip):
 *   node scripts/eval-v3-calibrate.mjs --model-dir C:\path\to\ep2
 *
 * Strictly isolated to temporary directories; never reads or modifies `~/.dsh/mind`.
 */
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { resolveTopicLocation, writeMuseFile } from '../src/muse-files.js'
import { buildProactiveRecall, buildRecallQueryWindows, buildStandingFactKeys } from '../src/proactive.js'
import { SCOPE_PERSON, SCOPE_PROJECT } from '../src/scope.js'
import { openStore, ROLE_ASSISTANT, ROLE_USER } from '../src/store.js'
import { createEvalEmbedder } from './eval-embedder.mjs'

const DAY_MS = 86_400_000
const NOW = 600 * DAY_MS

function flagValue(argv, name) {
	const prefix = name + '='
	for (let i = 0; i < argv.length; i += 1) {
		if (argv[i] === name && i + 1 < argv.length) return argv[i + 1]
		if (argv[i].startsWith(prefix)) return argv[i].slice(prefix.length)
	}
	return undefined
}

function sha256File(p) {
	return createHash('sha256').update(readFileSync(p)).digest('hex')
}

async function seedCorpus(gateHome, store, corpus, gScope, embedder) {
	const labelToRef = new Map()
	const standingParts = (corpus.standingDocs || []).map((doc) => doc.markdown || '')
	const standingFactKeys = buildStandingFactKeys(standingParts.join('\n'))

	for (const t of corpus.topics || []) {
		const isProj = t.scope === 'workspace'
		const loc = isProj
			? resolveTopicLocation(gateHome, { scopeKey: gScope.key, topic: t.topic })
			: resolveTopicLocation(gateHome, { topic: t.topic })
		writeMuseFile(loc.path, t.content)
		const refId = (isProj ? gScope.key + ':' : 'global:') + t.topic
		const scopeKind = isProj ? SCOPE_PROJECT : SCOPE_PERSON
		const scopeKey = isProj ? gScope.key : ''
		const vec = await embedder.embedPassage(t.content)
		store.upsertAuxEmbedding({ refType: 'topic', refId, scopeKind, scopeKey, embedding: vec, ts: NOW - 2 * DAY_MS })
		if (t.label) labelToRef.set(t.label, 'topic:' + refId)
	}

	for (const f of corpus.facts || []) {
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
			eventTs: NOW - 2 * DAY_MS,
		})
		const summary = f.summary || `${f.subject} · ${f.predicate}：${f.object}`
		const vec = await embedder.embedPassage(summary)
		store.upsertAuxEmbedding({ refType: 'fact', refId: String(rec.id), scopeKind, scopeKey, embedding: vec, ts: NOW - 2 * DAY_MS })
		if (f.label) labelToRef.set(f.label, 'fact:' + rec.id)
	}

	for (const r of corpus.raws || []) {
		const isProj = r.scope !== 'person'
		const rawId = store.insertRaw({
			text: r.text,
			role: r.role === 'assistant' ? ROLE_ASSISTANT : ROLE_USER,
			scopeKind: isProj ? SCOPE_PROJECT : SCOPE_PERSON,
			scopeKey: isProj ? gScope.key : '',
			ts: NOW - 2 * DAY_MS,
		})
		store.setRawEmbedding(rawId, await embedder.embedPassage(r.text))
		if (r.label) labelToRef.set(r.label, 'raw:' + rawId)
	}

	for (const d of corpus.digests || []) {
		const isProj = d.scope !== 'person'
		const scopeKind = isProj ? SCOPE_PROJECT : SCOPE_PERSON
		const scopeKey = isProj ? gScope.key : ''
		const digId = store.insertToolDigest({
			sessionId: 'cal-' + d.label,
			seq: 1,
			ts: NOW - 2 * DAY_MS,
			scopeKind,
			scopeKey,
			summary: d.summary,
			entities: [],
		})
		const vec = await embedder.embedPassage(d.summary)
		store.upsertAuxEmbedding({ refType: 'digest', refId: String(digId), scopeKind, scopeKey, embedding: vec, ts: NOW - 2 * DAY_MS })
		if (d.label) labelToRef.set(d.label, 'digest:' + digId)
	}

	return { labelToRef, standingFactKeys }
}

function pct(n, d) {
	return d > 0 ? `${((n / d) * 100).toFixed(1)}%` : 'n/a'
}

function quantile(arr, q) {
	if (!arr.length) return 0
	const s = [...arr].sort((a, b) => a - b)
	const idx = Math.min(s.length - 1, Math.max(0, Math.floor((s.length - 1) * q)))
	return s[idx]
}

async function main() {
	const argv = process.argv.slice(2)
	const modelDir = flagValue(argv, '--model-dir')
	const offline = argv.includes('--offline') || Boolean(modelDir)
	const fixturePath = fileURLToPath(new URL('../test/fixtures/proactive-precision-eval.json', import.meta.url))
	const fixture = JSON.parse(readFileSync(fixturePath, 'utf8'))

	let tempModelCache = null
	let embedderOpts = { requireRealModel: true, offline }
	let modelLabel = 'default (cached v1)'

	if (modelDir) {
		const srcDir = resolve(modelDir)
		const onnxFile = join(srcDir, 'onnx', 'model_quantized.onnx')
		if (!existsSync(onnxFile)) {
			throw new Error(`Missing ${onnxFile}. Point --model-dir to an unzipped ep1/ep2 folder containing onnx/model_quantized.onnx.`)
		}
		tempModelCache = mkdtempSync(join(tmpdir(), 'dsh-memora-v3-cache-'))
		let hiddenSize = 384
		try {
			const cfg = JSON.parse(readFileSync(join(srcDir, 'config.json'), 'utf8'))
			if (Number.isFinite(cfg?.hidden_size)) hiddenSize = cfg.hidden_size
		} catch {}
		const virtualModelId = hiddenSize >= 768 ? 'local/bilingual-e5-base-v4' : 'local/bilingual-e5-small-zh-en-v3'
		const dstDir = join(tempModelCache, virtualModelId)
		mkdirSync(dstDir, { recursive: true })
		cpSync(srcDir, dstDir, { recursive: true })
		embedderOpts = {
			profile: virtualModelId,
			cacheDir: tempModelCache,
			requireRealModel: true,
			offline: true,
		}
		const sha = sha256File(onnxFile)
		modelLabel = `${srcDir} (sha256=${sha.slice(0, 16)}...)`
		console.log(`[calibrate] Full onnxSha256: ${sha}`)
	}

	const embedder = await createEvalEmbedder(embedderOpts)
	console.log(`[calibrate] Model: ${modelLabel} | dim=${embedder.dim} | pooling=${embedder.profile.pooling}`)

	const workHome = mkdtempSync(join(tmpdir(), 'dsh-memora-cal-work-'))
	let xlStore = null
	let mainStore = null
	try {
		// 1. Cross-lingual + Paraphrase corpus diagnostic breakdown
		const xlHome = join(workHome, 'xl')
		mkdirSync(join(xlHome, 'mind'), { recursive: true })
		xlStore = openStore(join(xlHome, 'mind', 'mind.db'), { now: () => NOW })
		const xlScope = fixture.crosslingualCorpus.scope || { kind: SCOPE_PROJECT, key: 'eval_xl_gate' }
		const { labelToRef: xlRefs } = await seedCorpus(xlHome, xlStore, fixture.crosslingualCorpus, xlScope, embedder)

		const xlCases = fixture.crosslingualAndParaphrase || []
		const posSims = []
		const xlOnlySims = []
		const negMaxSims = []

		console.log('\n=== Cross-Lingual & Paraphrase Candidate Breakdown (balanced) ===')
		console.log('ID               | Kind                    | Hit | TopSim | zScore | Refs | Corpus | ExpSim')
		console.log('-----------------+-------------------------+-----+--------+--------+------+--------+-------')

		for (const c of xlCases) {
			const queryText = buildRecallQueryWindows(c.prompt)[0] || c.prompt
			const qVec = await embedder.embedQuery(queryText)
			const vecHits = xlStore.searchAuxByVector({
				vector: qVec,
				scope: xlScope,
				includePerson: true,
				minSimilarity: 0.1,
				topK: 10,
			})
			const res = buildProactiveRecall({
				store: xlStore,
				home: xlHome,
				prompt: c.prompt,
				scope: xlScope,
				queryVector: qVec,
				standingFactKeys: new Set(),
				recallPreset: 'balanced',
				now: NOW,
				markRefs: false,
			})

			const expectedSet = new Set((c.expectedLabels || []).map((l) => xlRefs.get(l)).filter(Boolean))
			const top = vecHits[0]
			const expHit = vecHits.find((h) => expectedSet.has(`${h.refType}:${h.refId}`))
			const isPos = c.kind.startsWith('positive_')
			const hit = isPos
				? [...expectedSet].some((r) => res.refs.includes(r))
				: res.refs.length > 0

			if (isPos && expHit) {
				posSims.push(expHit.similarity)
				if (c.kind === 'positive_crosslingual') xlOnlySims.push(expHit.similarity)
			}
			if (!isPos && top) {
				negMaxSims.push(top.similarity)
			}

			console.log(
				`${c.id.padEnd(16)} | ${c.kind.padEnd(23)} | ${(hit ? (isPos ? 'YES' : 'ERR') : (isPos ? 'no ' : 'ok ')).padEnd(3)} | ` +
					`${(top ? top.similarity.toFixed(3) : '0.000').padStart(6)} | ` +
					`${(top && Number.isFinite(top.zScore) ? top.zScore.toFixed(2) : '  n/a').padStart(6)} | ` +
					`${String(res.refs.length).padStart(4)} | ` +
					`${String(top?.corpusSize ?? 0).padStart(6)} | ` +
					`${expHit ? expHit.similarity.toFixed(3) : '  -  '}`,
			)
		}

		console.log('\n=== Cosine Distribution Summary (Cross-Lingual Suite) ===')
		console.log(
			`  All Positives (n=${posSims.length}): p10=${quantile(posSims, 0.1).toFixed(3)} p25=${quantile(posSims, 0.25).toFixed(3)} p50=${quantile(posSims, 0.5).toFixed(3)}`,
		)
		console.log(
			`  Cross-Lingual Only (n=${xlOnlySims.length}): p10=${quantile(xlOnlySims, 0.1).toFixed(3)} p25=${quantile(xlOnlySims, 0.25).toFixed(3)} p50=${quantile(xlOnlySims, 0.5).toFixed(3)}`,
		)
		console.log(
			`  Hard Negatives TopSim (n=${negMaxSims.length}): p50=${quantile(negMaxSims, 0.5).toFixed(3)} p90=${quantile(negMaxSims, 0.9).toFixed(3)} max=${quantile(negMaxSims, 1.0).toFixed(3)}`,
		)
		console.log(
			`  Hard Neg >= 0.60 rate: ${pct(negMaxSims.filter((v) => v >= 0.6).length, negMaxSims.length)} (gate <= 25.0%)`,
		)
		xlStore.close()
		xlStore = null

		// 2. Main 43-case precision suite summary
		const mainHome = join(workHome, 'main')
		mkdirSync(join(mainHome, 'mind'), { recursive: true })
		mainStore = openStore(join(mainHome, 'mind', 'mind.db'), { now: () => NOW })
		const mainScope = fixture.corpus.scope || { kind: SCOPE_PROJECT, key: 'eval_proj_v2' }
		const { labelToRef: mainRefs, standingFactKeys } = await seedCorpus(mainHome, mainStore, fixture.corpus, mainScope, embedder)
		let posTotal = 0
		let posHit = 0
		let negTotal = 0
		let negInject = 0
		for (const c of fixture.cases || []) {
			const queryText = buildRecallQueryWindows(c.prompt)[0] || c.prompt
			const qVec = await embedder.embedQuery(queryText)
			const res = buildProactiveRecall({
				store: mainStore,
				home: mainHome,
				prompt: c.prompt,
				scope: mainScope,
				queryVector: qVec,
				standingFactKeys,
				recallPreset: 'balanced',
				now: NOW,
				markRefs: false,
			})
			const expectedSet = new Set((c.expectedLabels || []).map((l) => mainRefs.get(l)).filter(Boolean))
			if (expectedSet.size > 0) {
				posTotal += 1
				if ([...expectedSet].some((r) => res.refs.includes(r))) posHit += 1
			} else {
				negTotal += 1
				if (res.refs.length > 0) negInject += 1
			}
		}
		console.log('\n=== Main 43-Case Precision Suite (balanced) ===')
		console.log(`  Positive Recall: ${posHit}/${posTotal} (${pct(posHit, posTotal)}) | Negative Injection: ${negInject}/${negTotal} (${pct(negInject, negTotal)})`)
		mainStore.close()
		mainStore = null
	} finally {
		try { xlStore?.close() } catch {}
		try { mainStore?.close() } catch {}
		await embedder.close()
		try { rmSync(workHome, { recursive: true, force: true }) } catch {}
		if (tempModelCache) { try { rmSync(tempModelCache, { recursive: true, force: true }) } catch {} }
	}
}

main().catch((err) => {
	console.error('[calibrate] ERROR:', err?.stack || err?.message || String(err))
	process.exit(1)
})
