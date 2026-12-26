/** The embedding worker: a separate process that turns text into vectors. */

import { createInterface } from 'node:readline'

import {
	DEFAULT_EMBED_PROFILE_KEY,
	EMBED_CACHE_ENV,
	EMBED_DTYPE_ENV,
	EMBED_LOADING,
	EMBED_MODEL_ENV,
	EMBED_MIRROR_ENV,
	EMBED_PACKAGE_ENV,
	EMBED_PROFILE_ENV,
	EMBED_READY,
	EMBED_UNAVAILABLE,
	describeError,
	normalizeEmbeddingText,
	resolveEmbedProfile,
} from './embed-protocol.js'

/** The package that actually runs the model. */
const PACKAGE = process.env[EMBED_PACKAGE_ENV] || '@huggingface/transformers'

/** Active embedding model profile driven by env override or built-in bilingual default. */
const PROFILE = resolveEmbedProfile(process.env[EMBED_MODEL_ENV] || process.env[EMBED_PROFILE_ENV] || DEFAULT_EMBED_PROFILE_KEY)
const MODEL = PROFILE.modelId

/** Where the weights come from when they are not cached yet. */
const MIRROR = process.env[EMBED_MIRROR_ENV] || 'https://hf-mirror.com'

/** Quantised weights: 23 MB instead of 90, and a few milliseconds per sentence. */
const DTYPE = process.env[EMBED_DTYPE_ENV] || 'q8'

/** Where the downloaded weights are kept, when the host says where. */
const CACHE_DIR = process.env[EMBED_CACHE_ENV] || ''

/** Profile-driven pooling and asymmetric retrieval instruction prefixes. */
const POOLING = PROFILE.pooling || 'cls'
const QUERY_PREFIX = PROFILE.queryPrefix || ''
const PASSAGE_PREFIX = PROFILE.passagePrefix || ''

/** Write one protocol message. */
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

/** Answer one request. */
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
	const normalizedTexts = texts.map((text) => normalizeEmbeddingText(text, MODEL))
	const prefix = request.mode === 'query' ? QUERY_PREFIX : PASSAGE_PREFIX
	const inputs = prefix !== ''
		? normalizedTexts.map((text) => (typeof text === 'string' && text.trim() !== '' ? prefix + text : text))
		: normalizedTexts
	try {
		const output = await extractor(inputs, { pooling: POOLING, normalize: true })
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

/** Requests waiting for the model: foreground queries first, everything else behind them. */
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

