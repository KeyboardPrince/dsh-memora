/**
 * The embedding worker: a separate process that turns text into vectors.
 *
 * Four facts shape this file.
 *
 * 1. It runs apart from the plugin on purpose. `@huggingface/transformers` loads
 *    an ONNX runtime and a tokenizer, and none of that belongs in the process
 *    that also assembles prompts: a native module that fails to load, a first
 *    run that downloads 23 MB, or a session that simply never needs a vector
 *    should cost the host nothing. Here they cost this process, which the host
 *    starts when it wants a vector and kills when it does not. `embed.js` is the
 *    other half of the conversation; `embed-protocol.js` is what they say.
 *
 * 2. Every failure is a message, not a crash. The package may be absent — it is
 *    an optional dependency — the weights may be unreachable, the load may
 *    throw. Each of those is reported as `unavailable` with the reason, because
 *    the host has to be able to tell the user *why* the vector leg is off; a
 *    worker that died silently would leave the plugin answering with half its
 *    retrieval and no way to know.
 *
 * 3. What model to run is decided here, from the environment. The host passes
 *    the choices through rather than naming them twice: a model named in two
 *    files is a model that will one day be two models, and the defaults below
 *    are the spec's verified pair (§12) — the mirror because a direct connection
 *    to huggingface.co stalls on this network, `q8` because 23 MB beats 90 for a
 *    sentence embedding.
 *
 * 4. Requests are answered one at a time. A turn's fragments and the next
 *    query can arrive together, and two ONNX sessions running at once on the
 *    same tensors cost more memory than either alone; the queue keeps the
 *    replies deterministic in order, and it lets a `query` — which a user is
 *    waiting on — go ahead of the background `passage` batches.
 *
 * @module @local/dsh-soul/embed-worker
 */

import { createInterface } from 'node:readline'

import {
	EMBED_CACHE_ENV,
	EMBED_DTYPE_ENV,
	EMBED_LOADING,
	EMBED_MODEL_ENV,
	EMBED_MIRROR_ENV,
	EMBED_PACKAGE_ENV,
	EMBED_READY,
	EMBED_UNAVAILABLE,
	describeError,
} from './embed-protocol.js'

/** The package that actually runs the model. */
const PACKAGE = process.env[EMBED_PACKAGE_ENV] || '@huggingface/transformers'

/** The model §12 verified: 512 dimensions, Chinese-first, 23.3 MB quantised. */
const MODEL = process.env[EMBED_MODEL_ENV] || 'Xenova/bge-small-zh-v1.5'

/** Where the weights come from when they are not cached yet. */
const MIRROR = process.env[EMBED_MIRROR_ENV] || 'https://hf-mirror.com'

/** Quantised weights: 23 MB instead of 90, and a few milliseconds per sentence. */
const DTYPE = process.env[EMBED_DTYPE_ENV] || 'q8'

/** Where the downloaded weights are kept, when the host says where. */
const CACHE_DIR = process.env[EMBED_CACHE_ENV] || ''

/**
 * Asymmetric retrieval query instruction prefixes for BGE models.
 * BAAI's `bge-*-zh-v1.5` expects queries (not passages) to carry this prefix;
 * omitting it drops semantic recall by 15%–30% on short queries.
 */
const QUERY_PREFIX = /bge-.*-zh/i.test(MODEL)
	? '为这个句子生成表示以用于检索相关文章：'
	: /bge-.*-en/i.test(MODEL)
		? 'Represent this sentence for searching relevant passages: '
		: ''

/**
 * Write one protocol message.
 *
 * @param message - the message.
 */
function send(message) {
	process.stdout.write(JSON.stringify(message) + '\n')
}

send({ type: EMBED_LOADING })

let extractor = null
try {
	// Imported dynamically, not statically: a package that is not installed has
	// to be a message to the host rather than a syntax error at startup.
	const { env, pipeline } = await import(PACKAGE)
	env.remoteHost = MIRROR.endsWith('/') ? MIRROR : MIRROR + '/'
	if (CACHE_DIR !== '') {
		env.cacheDir = CACHE_DIR
		env.useFSCache = true
	}
	extractor = await pipeline('feature-extraction', MODEL, { dtype: DTYPE })
	send({ type: EMBED_READY })
} catch (error) {
	send({ type: EMBED_UNAVAILABLE, reason: describeError(error) })
	// Deliberately not `process.exit()`: that can truncate the line just written.
	// The host kills this process the moment it reads `unavailable`.
}

/**
 * Answer one request.
 *
 * @param line - one JSON request.
 */
async function handle(line) {
	let request
	try {
		request = JSON.parse(line)
	} catch {
		return
	}
	const id = request?.id
	if (id === undefined || extractor === null) return
	if (cancelledIds.has(id)) {
		cancelledIds.delete(id)
		return
	}
	inFlightIds.add(id)
	const texts = Array.isArray(request.texts) ? request.texts : []
	const isQuery = request.mode === 'query' && QUERY_PREFIX !== ''
	const inputs = isQuery
		? texts.map((text) => (typeof text === 'string' && text.trim() !== '' ? QUERY_PREFIX + text : text))
		: texts
	try {
		const output = await extractor(inputs, { pooling: 'cls', normalize: true })
		if (cancelledIds.has(id)) return
		const width = output.dims[output.dims.length - 1]
		const expected = texts.length * width
		const floats =
			output.data instanceof Float32Array && output.data.length === expected
				? output.data
				: Float32Array.from(output.data.slice(0, expected))
		const vectorsB64 = Buffer.from(floats.buffer, floats.byteOffset, floats.byteLength).toString('base64')
		send({ id, vectorsB64, dim: width, count: texts.length })
	} catch (error) {
		if (!cancelledIds.has(id)) send({ id, error: describeError(error) })
	} finally {
		inFlightIds.delete(id)
		cancelledIds.delete(id)
	}
}

const inFlightIds = new Set()
const cancelledIds = new Set()

/**
 * Requests waiting for the model: foreground queries first, everything else
 * behind them.
 *
 * A background batch can take a quarter of a second a slice, and a user who
 * types while the backfill runs should not wait for all of it. Routing here is
 * on `mode` alone — a model without a query prefix still gets its queries
 * answered first.
 */
const highQueue = []
const lowQueue = []
let draining = false

function requestIdOf(line) {
	try {
		const id = JSON.parse(line)?.id
		return typeof id === 'number' || typeof id === 'string' ? id : undefined
	} catch {
		return undefined
	}
}

function dropQueued(id) {
	for (const queue of [highQueue, lowQueue]) {
		for (let i = queue.length - 1; i >= 0; i -= 1) {
			if (requestIdOf(queue[i]) === id) queue.splice(i, 1)
		}
	}
}

/** Answer queued requests one at a time, highest priority first. */
async function drain() {
	if (draining) return
	draining = true
	try {
		for (;;) {
			const line = highQueue.shift() ?? lowQueue.shift()
			if (line === undefined) break
			await handle(line)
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
	if (request?.type === 'cancel') {
		const id = request.id
		if (typeof id === 'number' || typeof id === 'string') {
			if (inFlightIds.has(id)) cancelledIds.add(id)
			else dropQueued(id)
		}
		return
	}
	if (request?.mode === 'query') highQueue.push(line)
	else lowQueue.push(line)
	void drain()
})

