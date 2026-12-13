/**
 * The vector leg's model, run in a child process and asked for vectors.
 *
 * Six facts shape this file.
 *
 * 1. The model runs in a *separate process*. `@huggingface/transformers` pulls
 *    in an ONNX runtime, and this plugin is loaded into the process that
 *    assembles prompts: a native module that fails to load there, a first run
 *    that downloads 23 MB, or an ONNX session holding tensors would all land on
 *    the host's own process. Here they land on a child the host can kill.
 *    `embed-worker.js` is the other half; `embed-protocol.js` is what they say.
 *
 * 2. Nothing is required, so everything can be missing. The package is an
 *    optional dependency; a machine without it, without the weights, or
 *    without the network gets `unavailable` and a reason — never an exception
 *    on the path that assembles the prompt. The retrieval pipeline degrades to
 *    its keyword leg, which is a working plugin with half its recall (§7.3).
 *
 * 3. This is asynchronous and the retrieval it feeds is not. Prompt contexts
 *    resolve synchronously (`node:sqlite` is a synchronous binding and the
 *    callback cannot await), so a query is embedded *before* assembly and
 *    parked in the session buffer, and the vector leg finds a vector already
 *    there or finds nothing. That is why {@link embed} takes a `waitMs`: the
 *    assembly is willing to wait a bounded moment for the model, and never
 *    longer.
 *
 * 4. A wait that timed out is not repeated immediately. The child keeps
 *    loading on its own after the assembly has moved on, so paying the same
 *    two seconds again on the next step would buy nothing but latency. After
 *    one timeout the leg is skipped until the child reports ready.
 *
 * 5. Vectors come back parallel to the texts that went in, position for
 *    position, unusable entries included. The caller pairs a vector with its
 *    row by index, and a filter on this side would silently shift every pair
 *    after the first — a bug that shows up as fragments wearing each other's
 *    vectors, which looks like a bad model rather than a bad zip.
 *
 * 6. Text is truncated before it is sent. `bge-small-zh-v1.5` reads 512
 *    tokens, so a 5597-character essay would be tokenised in full and then cut
 *    anyway — the truncation here is about not paying for the part that will
 *    be thrown away.
 *
 * @module @local/dsh-soul/embed
 */

import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { JsonLineWorker } from './json-line-worker.js'

import { resolveSoulDir } from './db.js'
import {
	EMBED_CACHE_ENV,
	EMBED_CLOSED,
	EMBED_IDLE,
	EMBED_LOADING,
	EMBED_PACKAGE_ENV,
	EMBED_READY,
	EMBED_UNAVAILABLE,
} from './embed-protocol.js'

/**
 * How much of one fragment is embedded.
 *
 * The model reads 512 tokens and truncates the rest, so anything past this is
 * paid for in tokenisation and thrown away. Generous for the head of a
 * fragment — which is where the subject is — and cheap for an essay.
 */
export const EMBED_TEXT_CHARS = 2000

/** How long an assembly will wait for the model before using keywords alone. */
export const DEFAULT_EMBED_WAIT_MS = 2000

/** How long one batch may take before it is abandoned. */
export const EMBED_REQUEST_TIMEOUT_MS = 60000

/**
 * The least a request may be given once the model is ready.
 *
 * `waitMs` covers readiness *and* the answer. On a cold start the readiness
 * wait can eat nearly all of it, and handing the request the leftover two
 * milliseconds would time out a model that was going to answer in ten.
 */
const MIN_QUERY_REQUEST_MS = 40

/** How long a timed-out wait suppresses the next one. */
export const COLD_BACKOFF_MS = 30000

/** The worker that runs the model; a bare path so a test can substitute one. */
const DEFAULT_WORKER_PATH = fileURLToPath(new URL('./embed-worker.js', import.meta.url))

const QUERY_VECTOR_CACHE_MAX = 256

function decodeEmbedResponse(message) {
	if (
		typeof message?.vectorsB64 === 'string' &&
		Number.isInteger(message.dim) &&
		message.dim > 0 &&
		Number.isInteger(message.count) &&
		message.count >= 0
	) {
		const buf = Buffer.from(message.vectorsB64, 'base64')
		const expectedBytes = message.count * message.dim * 4
		if (buf.byteLength !== expectedBytes) return null
		// Copy into an aligned ArrayBuffer so Float32Array views are always 4-byte aligned.
		const aligned = new Uint8Array(expectedBytes)
		aligned.set(buf)
		const all = new Float32Array(aligned.buffer)
		const out = new Array(message.count)
		for (let i = 0; i < message.count; i += 1) {
			out[i] = all.subarray(i * message.dim, (i + 1) * message.dim)
		}
		return out
	}
	if (Array.isArray(message?.vectors)) {
		return message.vectors.map((vector) => (vector instanceof Float32Array ? vector : Float32Array.from(vector)))
	}
	return null
}

/**
 * The idle-unload timeout an environment string asks for.
 *
 * An unset or blank value must not read as `0` (`Number('')` is `0`), which
 * would silently disable idle unload; `NaN` makes the worker keep its default.
 *
 * @param raw - the raw `SOUL_WORKER_IDLE_MS` value.
 * @returns the timeout in ms, or `NaN` when the value says nothing.
 */
export function idleTimeoutFromEnv(raw) {
	const trimmed = typeof raw === 'string' ? raw.trim() : ''
	return trimmed === '' ? Number.NaN : Number(trimmed)
}
/**
 * Open the embedder.
 *
 * Nothing is started here: the child is spawned on the first {@link embed} or
 * {@link warm}, because a plugin that loads without ever needing a vector
 * should cost nothing — the same reason the database opens on first use.
 *
 * @param options - `workerPath` (a test substitutes a worker of its own),
 *   `packageName` (a test points the real worker at a package that is not
 *   installed), `cacheDir` (where the weights go), `env` (extra environment
 *   for the child), and the two callbacks `onReady` and `onUnavailable`.
 * @returns the embedder handle.
 */
export function createEmbedder(options = {}) {
	const childEnv = { ...process.env, ...options.env }
	// Only what the host was told, and only when it was told: the model, the
	// mirror and the weight format are the worker's defaults, so that setting
	// `SOUL_EMBED_MODEL` in the environment actually changes the model instead of
	// being overwritten by a second copy of the same decision.
	if (options.packageName !== undefined) childEnv[EMBED_PACKAGE_ENV] = options.packageName
	childEnv[EMBED_CACHE_ENV] = options.cacheDir ?? join(resolveSoulDir(), 'models')

	const queryCache = new Map()
	const getCachedQuery = (key) => {
		const hit = queryCache.get(key)
		if (hit === undefined) return null
		queryCache.delete(key)
		queryCache.set(key, hit)
		return hit
	}
	const setCachedQuery = (key, vec) => {
		queryCache.delete(key)
		queryCache.set(key, vec)
		while (queryCache.size > QUERY_VECTOR_CACHE_MAX) {
			const oldest = queryCache.keys().next().value
			if (oldest === undefined) break
			queryCache.delete(oldest)
		}
	}

	const envIdle = idleTimeoutFromEnv(process.env.SOUL_WORKER_IDLE_MS)
	const worker = new JsonLineWorker({
		workerPath: options.workerPath ?? DEFAULT_WORKER_PATH,
		env: childEnv,
		protocol: {
			idle: EMBED_IDLE,
			loading: EMBED_LOADING,
			ready: EMBED_READY,
			unavailable: EMBED_UNAVAILABLE,
			closed: EMBED_CLOSED,
		},
		responseKey: 'vectors',
		decodeResponse: decodeEmbedResponse,
		processName: 'embedding',
		requestTimeoutMs: EMBED_REQUEST_TIMEOUT_MS,
		coldBackoffMs: COLD_BACKOFF_MS,
		idleTimeoutMs: options.idleTimeoutMs ?? (Number.isFinite(envIdle) ? envIdle : undefined),
		maxRestarts: options.maxRestarts,
		onReady: options.onReady,
		onUnavailable: options.onUnavailable,
	})

	return {
		/**
		 * Embed a batch of texts, one vector each, position for position.
		 *
		 * @param texts - the texts.
		 * @param embedOptions - `{ waitMs?: number, mode?: 'query' | 'passage',
		 *   requestTimeoutMs?: number, minRequestMs?: number }`. `waitMs` is the
		 *   whole budget: what readiness leaves of it is what the request gets,
		 *   floored by `minRequestMs`.
		 * @returns the vectors, or null when no vector could be had.
		 */
		async embed(texts, embedOptions = {}) {
			const t0 = Date.now()
			const list = (Array.isArray(texts) ? texts : []).map((text) =>
				(typeof text === 'string' ? text : '').slice(0, EMBED_TEXT_CHARS),
			)
			if (list.length === 0) return []
			const mode = embedOptions.mode === 'query' ? 'query' : 'passage'
			if (mode === 'query' && list.length === 1 && worker.status().state !== EMBED_CLOSED) {
				const cached = getCachedQuery(list[0])
				if (cached !== null) return [cached]
			}
			worker.start()
			if (!(await worker.awaitReady(embedOptions.waitMs ?? DEFAULT_EMBED_WAIT_MS))) return null
			const waitMs = embedOptions.waitMs
			let timeoutMs = EMBED_REQUEST_TIMEOUT_MS
			if (typeof embedOptions.requestTimeoutMs === 'number' && embedOptions.requestTimeoutMs > 0) {
				timeoutMs = embedOptions.requestTimeoutMs
			} else if (typeof waitMs === 'number' && waitMs > 0) {
				const floor = Math.min(waitMs, embedOptions.minRequestMs ?? MIN_QUERY_REQUEST_MS)
				timeoutMs = Math.max(floor, waitMs - (Date.now() - t0))
			}
			const payload = mode === 'query' ? { texts: list, mode: 'query' } : { texts: list }
			const vectors = await worker.request(payload, timeoutMs)
			if (vectors === null) return null
			if (mode === 'query' && list.length === 1 && vectors[0]) {
				setCachedQuery(list[0], vectors[0])
			}
			return vectors
		},
		/**
		 * Start loading the model, without waiting for it.
		 *
		 * `embed` starts it too, so this exists for the one caller that wants the
		 * load under way without a vector to ask for yet: `/memory` asks what the
		 * vector leg is, and "nobody has asked me for a vector yet" is not an
		 * answer a user can act on.
		 */
		warm() {
			worker.start()
		},
		/** What the vector leg currently is. */
		status() {
			return worker.status()
		},
		/** Stop the child, if there is one. */
		close() {
			queryCache.clear()
			worker.close()
		},
	}
}

export default createEmbedder
