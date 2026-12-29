/** Separate child process that runs the local bilingual Cross-Encoder reranker. */

import { createInterface } from 'node:readline'

import {
	DEFAULT_RERANK_DTYPE,
	DEFAULT_RERANK_MAX_LEN,
	DEFAULT_RERANK_MODEL_ID,
	DEFAULT_RERANK_THREADS,
	RERANK_CACHE_ENV,
	RERANK_DTYPE_ENV,
	RERANK_LOADING,
	RERANK_LOCAL_ONLY_ENV,
	RERANK_MIRROR_ENV,
	RERANK_MODEL_ENV,
	RERANK_PACKAGE_ENV,
	RERANK_READY,
	RERANK_THREADS_ENV,
	RERANK_UNAVAILABLE,
	describeRerankError,
} from './rerank-protocol.js'

const PACKAGE = process.env[RERANK_PACKAGE_ENV] || '@huggingface/transformers'
const MODEL = process.env[RERANK_MODEL_ENV] || DEFAULT_RERANK_MODEL_ID
const MIRROR = process.env[RERANK_MIRROR_ENV] || 'https://hf-mirror.com'
const DTYPE = process.env[RERANK_DTYPE_ENV] || DEFAULT_RERANK_DTYPE
const CACHE_DIR = process.env[RERANK_CACHE_ENV] || ''
const LOCAL_ONLY = process.env[RERANK_LOCAL_ONLY_ENV] === '1'
const THREADS = Math.max(1, Math.min(8, Number(process.env[RERANK_THREADS_ENV] || DEFAULT_RERANK_THREADS) || DEFAULT_RERANK_THREADS))

function send(message) {
	process.stdout.write(JSON.stringify(message) + '\n')
}

function sigmoid(x) {
	if (!Number.isFinite(x)) return 0
	if (x >= 0) {
		const z = Math.exp(-x)
		return 1 / (1 + z)
	}
	const z = Math.exp(x)
	return z / (1 + z)
}

send({ type: RERANK_LOADING })

let tokenizer = null
let model = null

const OFFICIAL_HF_HOST = 'https://huggingface.co/'

async function loadModelWithHost(tf, host) {
	tf.env.remoteHost = host.endsWith('/') ? host : host + '/'
	const localOpts = LOCAL_ONLY ? { local_files_only: true } : undefined
	const tok = await tf.AutoTokenizer.from_pretrained(MODEL, localOpts)
	const mod = await tf.AutoModelForSequenceClassification.from_pretrained(MODEL, {
		dtype: DTYPE,
		...(localOpts || {}),
		session_options: { intraOpNumThreads: THREADS, interOpNumThreads: 1 },
	})
	return { tok, mod }
}

try {
	const tf = await import(PACKAGE)
	if (CACHE_DIR !== '') {
		tf.env.cacheDir = CACHE_DIR
		tf.env.useFSCache = true
		if (LOCAL_ONLY) {
			tf.env.localModelPath = CACHE_DIR
			tf.env.allowRemoteModels = false
			tf.env.allowLocalModels = true
		}
	}
	// Never use `pipeline('text-classification')` for num_labels=1: Transformers.js applies
	// single-element softmax and always returns score=1. Always read raw `out.logits` + sigmoid.
	try {
		const loaded = await loadModelWithHost(tf, MIRROR)
		tokenizer = loaded.tok
		model = loaded.mod
	} catch (firstErr) {
		const normalizedMirror = MIRROR.endsWith('/') ? MIRROR : MIRROR + '/'
		if (LOCAL_ONLY || normalizedMirror === OFFICIAL_HF_HOST) throw firstErr
		const loaded = await loadModelWithHost(tf, OFFICIAL_HF_HOST)
		tokenizer = loaded.tok
		model = loaded.mod
	}
	send({ type: RERANK_READY })
} catch (error) {
	send({ type: RERANK_UNAVAILABLE, reason: describeRerankError(error) })
}

const queue = []
let draining = false

async function handle(request) {
	const id = request?.id
	if (id === undefined || tokenizer === null || model === null) return
	const pairs = Array.isArray(request.pairs) ? request.pairs : []
	if (pairs.length === 0) {
		send({ id, probs: [] })
		return
	}
	try {
		const queries = pairs.map((p) => String(p?.query ?? ''))
		const docs = pairs.map((p) => String(p?.doc ?? ''))
		// Dynamic padding (`padding: true`) is 10-20x faster on CPU than fixed max_length padding.
		const inputs = await tokenizer(queries, {
			text_pair: docs,
			padding: true,
			truncation: true,
			max_length: DEFAULT_RERANK_MAX_LEN,
		})
		const out = await model({
			input_ids: inputs.input_ids,
			attention_mask: inputs.attention_mask,
		})
		const data = out?.logits?.data
		const probs = []
		for (let i = 0; i < pairs.length; i += 1) {
			probs.push(sigmoid(Number(data?.[i] ?? -20)))
		}
		send({ id, probs })
	} catch (error) {
		send({ id, error: describeRerankError(error) })
	}
}

const cancelledIds = new Set()

async function drain() {
	if (draining) return
	draining = true
	try {
		while (queue.length > 0) {
			const req = queue.shift()
			if (cancelledIds.has(req.id)) {
				cancelledIds.delete(req.id)
				continue
			}
			await handle(req)
		}
	} finally {
		draining = false
	}
}

createInterface({ input: process.stdin }).on('line', (line) => {
	let request
	try {
		request = JSON.parse(line)
	} catch {
		return
	}
	if (request?.id === undefined) return
	if (request.type === 'cancel') {
		for (let i = queue.length - 1; i >= 0; i -= 1) {
			if (queue[i]?.id === request.id) queue.splice(i, 1)
		}
		cancelledIds.add(request.id)
		if (cancelledIds.size > 64) {
			const first = cancelledIds.values().next().value
			cancelledIds.delete(first)
		}
		return
	}
	// Keep only the latest foreground rerank batch if backlogged; notify dropped request immediately.
	if (queue.length >= 2) {
		const dropped = queue.shift()
		if (dropped?.id !== undefined) send({ id: dropped.id, error: 'superseded' })
	}
	queue.push(request)
	void drain()
})
