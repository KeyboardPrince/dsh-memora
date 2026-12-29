import { spawn } from 'node:child_process'
import { describeError } from './embed-protocol.js'

// --- json-line worker supervisor ---
/** The host side of a JSON-lines model worker. */



export const DEFAULT_IDLE_TIMEOUT_MS = 15 * 60 * 1000
export const DEFAULT_MAX_RESTARTS = 2

export class JsonLineWorker {
	constructor(options) {
		this.workerPath = options.workerPath
		this.env = options.env
		this.protocol = options.protocol
		this.responseKey = options.responseKey
		this.decodeResponse = typeof options.decodeResponse === 'function' ? options.decodeResponse : null
		this.processName = options.processName
		this.requestTimeoutMs = options.requestTimeoutMs
		this.coldBackoffMs = options.coldBackoffMs
		this.idleTimeoutMs = Number.isFinite(options.idleTimeoutMs) ? Math.max(0, options.idleTimeoutMs) : DEFAULT_IDLE_TIMEOUT_MS
		this.maxRestarts = Number.isFinite(options.maxRestarts) ? Math.max(0, options.maxRestarts) : DEFAULT_MAX_RESTARTS
		this.onReady = options.onReady
		this.onUnavailable = options.onUnavailable
		this.state = options.protocol.idle
		this.reason = null
		this.child = null
		this.stdout = ''
		this.stderr = ''
		this.nextId = 1
		this.waiting = []
		this.inFlight = new Map()
		this.lastTimeoutAt = 0
		this.wasReady = false
		this.restarts = 0
		this.idleTimer = null
	}

	clearIdleTimer() {
		if (this.idleTimer !== null) {
			clearTimeout(this.idleTimer)
			this.idleTimer = null
		}
	}

	scheduleIdleUnload() {
		this.clearIdleTimer()
		if (!(this.idleTimeoutMs > 0)) return
		if (this.state !== this.protocol.ready || this.inFlight.size > 0) return
		this.idleTimer = setTimeout(() => {
			this.idleTimer = null
			if (this.state !== this.protocol.ready || this.inFlight.size > 0) return
			this.state = this.protocol.idle
			this.wasReady = false
			this.stdout = ''
			this.stderr = ''
			this.stopChild()
		}, this.idleTimeoutMs)
		this.idleTimer.unref?.()
	}

	/** Move to unavailable and release every caller. */
	fail(why) {
		this.clearIdleTimer()
		if (this.state === this.protocol.closed) return
		const first = this.state !== this.protocol.unavailable
		this.state = this.protocol.unavailable
		this.reason = why
		for (const waiter of this.waiting.splice(0)) waiter(false)
		for (const entry of this.inFlight.values()) {
			clearTimeout(entry.timer)
			entry.cleanup?.()
			entry.settle(null)
		}
		this.inFlight = new Map()
		if (first) this.onUnavailable?.(why)
	}

	/** Kill the child without changing the public state. */
	stopChild() {
		const running = this.child
		this.child = null
		if (running === null) return
		try {
			running.kill()
		} catch {
			// Already gone; nothing to report.
		}
	}

	/** Read one JSON protocol line. */
	onMessage(line) {
		// Closed is terminal: a stale line must not revive state or fire a callback.
		if (this.state === this.protocol.closed) return
		if (line.trim() === '') return
		let message
		try {
			message = JSON.parse(line)
		} catch {
			return
		}
		if (message.type === this.protocol.ready) {
			this.state = this.protocol.ready
			this.wasReady = true
			for (const waiter of this.waiting.splice(0)) waiter(true)
			this.scheduleIdleUnload()
			this.onReady?.()
			return
		}
		if (message.type === this.protocol.unavailable) {
			this.fail(typeof message.reason === 'string' ? message.reason : 'the worker reported no model')
			this.stopChild()
			return
		}
		if (message.type === this.protocol.loading) return
		const entry = this.inFlight.get(message.id)
		if (entry === undefined) return
		this.inFlight.delete(message.id)
		clearTimeout(entry.timer)
		entry.cleanup?.()
		this.scheduleIdleUnload()
		const decoded = this.decodeResponse
			? this.decodeResponse(message)
			: Array.isArray(message[this.responseKey])
				? message[this.responseKey]
				: null
		// A decoded answer proves the worker is healthy again; a bare `ready` does
		// not, or a worker that dies on every request would restart forever.
		if (decoded !== null) {
			this.restarts = 0
		}
		entry.settle(decoded)
	}

	/** Start the child, once. */
	start() {
		if (this.child !== null || this.state === this.protocol.closed || this.state === this.protocol.unavailable) return
		this.state = this.protocol.loading
		let spawned
		try {
			spawned = spawn(process.execPath, [this.workerPath], {
				env: this.env,
				stdio: ['pipe', 'pipe', 'pipe'],
				windowsHide: true,
			})
		} catch (error) {
			this.fail('could not start the ' + this.processName + ' process: ' + describeError(error))
			return
		}
		this.child = spawned
		spawned.stdin?.on('error', () => {})
		spawned.stdout?.setEncoding('utf8')
		spawned.stdout?.on('data', (chunk) => {
			if (this.child !== spawned) return
			this.stdout += chunk
			let cut = this.stdout.indexOf('\n')
			while (cut >= 0) {
				this.onMessage(this.stdout.slice(0, cut))
				this.stdout = this.stdout.slice(cut + 1)
				cut = this.stdout.indexOf('\n')
			}
		})
		spawned.stderr?.setEncoding('utf8')
		spawned.stderr?.on('data', (chunk) => {
			if (this.child !== spawned) return
			this.stderr = (this.stderr + chunk).slice(-2000)
		})
		spawned.on('error', (error) => {
			if (this.child !== spawned) return
			this.fail('the ' + this.processName + ' process failed: ' + describeError(error))
		})
		spawned.on('exit', (code, signal) => {
			if (this.child !== spawned) return
			if (this.state === this.protocol.closed || this.state === this.protocol.unavailable) return
			// Only recover if the worker previously reached `ready` (transient runtime crash)
			// and still has restart budget left; startup crashes fail immediately.
			if (this.wasReady && this.restarts < this.maxRestarts) {
				this.clearIdleTimer()
				this.restarts += 1
				this.wasReady = false
				this.child = null
				this.stdout = ''
				this.stderr = ''
				this.state = this.protocol.idle
				for (const waiter of this.waiting.splice(0)) waiter(false)
				for (const entry of this.inFlight.values()) {
					clearTimeout(entry.timer)
					entry.cleanup?.()
					entry.settle(null)
				}
				this.inFlight = new Map()
				return
			}
			const how = signal === null || signal === undefined ? 'code ' + code : 'signal ' + signal
			this.fail('the ' + this.processName + ' process exited (' + how + ')' + (this.stderr === '' ? '' : ': ' + this.stderr.trim()))
		})
	}

	/** Wait for readiness, with the existing cold-load backoff and optional AbortSignal. */
	awaitReady(limitMs, signal = null) {
		if (signal?.aborted) return Promise.resolve(false)
		if (this.state === this.protocol.ready) return Promise.resolve(true)
		if (this.state === this.protocol.unavailable || this.state === this.protocol.closed) return Promise.resolve(false)
		if (!(limitMs > 0)) return Promise.resolve(false)
		if (Date.now() - this.lastTimeoutAt < this.coldBackoffMs) return Promise.resolve(false)
		return new Promise((resolve) => {
			let settled = false
			let onAbort = null
			const finish = (value) => {
				if (settled) return
				settled = true
				clearTimeout(timer)
				this.waiting = this.waiting.filter((entry) => entry !== waiter)
				if (signal && onAbort) {
					try { signal.removeEventListener('abort', onAbort) } catch {}
					onAbort = null
				}
				resolve(value)
			}
			const timer = setTimeout(() => {
				this.lastTimeoutAt = Date.now()
				finish(false)
			}, limitMs)
			const waiter = (value) => finish(value)
			onAbort = signal ? () => finish(false) : null
			if (signal && onAbort) {
				try { signal.addEventListener('abort', onAbort, { once: true }) } catch {}
			}
			this.waiting.push(waiter)
		})
	}

	/** Send one payload with a fresh id and return its response array, or null. */
	request(payload, timeoutMs = this.requestTimeoutMs, signal = null) {
		return new Promise((resolve) => {
			if (signal?.aborted || this.child === null || this.state !== this.protocol.ready) {
				resolve(null)
				return
			}
			this.clearIdleTimer()
			const id = this.nextId
			this.nextId += 1
			let settled = false
			let onAbort = null
			const cleanup = () => {
				if (signal && onAbort) {
					try { signal.removeEventListener('abort', onAbort) } catch {}
					onAbort = null
				}
			}
			const settle = (value) => {
				if (settled) return
				settled = true
				cleanup()
				resolve(value)
			}
			const timer = setTimeout(() => {
				this.inFlight.delete(id)
				this.cancel(id)
				this.scheduleIdleUnload()
				settle(null)
			}, timeoutMs)
			onAbort = signal
				? () => {
						clearTimeout(timer)
						this.inFlight.delete(id)
						this.cancel(id)
						this.scheduleIdleUnload()
						settle(null)
					}
				: null
			if (signal && onAbort) {
				try { signal.addEventListener('abort', onAbort, { once: true }) } catch {}
			}
			this.inFlight.set(id, { timer, settle, cleanup })
			try {
				this.child.stdin.write(JSON.stringify({ id, ...payload }) + '\n')
			} catch {
				clearTimeout(timer)
				this.inFlight.delete(id)
				this.scheduleIdleUnload()
				settle(null)
			}
		})
	}

	/** Ask the child to discard one request. */
	cancel(id) {
		if (this.child === null || this.state !== this.protocol.ready) return false
		try {
			this.child.stdin.write(JSON.stringify({ type: 'cancel', id }) + '\n')
			return true
		} catch {
			return false
		}
	}

	status() {
		return { state: this.state, reason: this.reason }
	}

	/** Close is terminal and idempotent; all pending callers settle with null/false. */
	close() {
		this.clearIdleTimer()
		if (this.state === this.protocol.closed) return
		this.state = this.protocol.closed
		for (const waiter of this.waiting.splice(0)) waiter(false)
		for (const entry of this.inFlight.values()) {
			clearTimeout(entry.timer)
			entry.cleanup?.()
			entry.settle(null)
		}
		this.inFlight = new Map()
		this.stopChild()
	}
}


// --- embedder ---
/** The vector leg's model, run in a child process and asked for vectors. */

import { join } from 'node:path'
import { fileURLToPath } from 'node:url'


import { resolveSoulDir } from './db.js'
import {
	DEFAULT_EMBED_PROFILE_KEY,
	EMBED_CACHE_ENV,
	EMBED_CLOSED,
	EMBED_IDLE,
	EMBED_LOADING,
	EMBED_MODEL_ENV,
	EMBED_PACKAGE_ENV,
	EMBED_PROFILE_ENV,
	EMBED_READY,
	EMBED_UNAVAILABLE,
	resolveEmbedProfile,
} from './embed-protocol.js'

/** How much of one fragment is embedded. */
export const EMBED_TEXT_CHARS = 2000

/** How long an assembly will wait for the model before using keywords alone. */
export const DEFAULT_EMBED_WAIT_MS = 2000

/** How long one batch may take before it is abandoned. */
export const EMBED_REQUEST_TIMEOUT_MS = 60000

/** The least a request may be given once the model is ready. */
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

/** The idle-unload timeout an environment string asks for. */
export function idleTimeoutFromEnv(raw) {
	const trimmed = typeof raw === 'string' ? raw.trim() : ''
	return trimmed === '' ? Number.NaN : Number(trimmed)
}
/** Open the embedder. */
export function createEmbedder(options = {}) {
	const baseEnv = { ...process.env, ...options.env }
	if (options.packageName !== undefined) baseEnv[EMBED_PACKAGE_ENV] = options.packageName
	baseEnv[EMBED_CACHE_ENV] = options.cacheDir ?? join(resolveSoulDir(), 'models')

	const initialSelector =
		options.modelId ??
		options.profileKey ??
		baseEnv[EMBED_MODEL_ENV] ??
		baseEnv[EMBED_PROFILE_ENV] ??
		DEFAULT_EMBED_PROFILE_KEY
	let activeProfile = resolveEmbedProfile(initialSelector)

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
	const makeWorker = (profile) => {
		const childEnv = { ...baseEnv }
		childEnv[EMBED_MODEL_ENV] = profile.modelId
		childEnv[EMBED_PROFILE_ENV] = profile.key
		return new JsonLineWorker({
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
	}
	let worker = makeWorker(activeProfile)
	let closed = false

	return {
		/** Embed a batch of texts, one vector each, position for position. */
		async embed(texts, embedOptions = {}) {
			const signal = embedOptions?.signal ?? null
			if (closed || signal?.aborted) return null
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
			const currentWorker = worker
			currentWorker.start()
			if (!(await currentWorker.awaitReady(embedOptions.waitMs ?? DEFAULT_EMBED_WAIT_MS, signal))) return null
			if (signal?.aborted) return null
			const waitMs = embedOptions.waitMs
			let timeoutMs = EMBED_REQUEST_TIMEOUT_MS
			if (typeof embedOptions.requestTimeoutMs === 'number' && embedOptions.requestTimeoutMs > 0) {
				timeoutMs = embedOptions.requestTimeoutMs
			} else if (typeof waitMs === 'number' && waitMs > 0) {
				const floor = Math.min(waitMs, embedOptions.minRequestMs ?? MIN_QUERY_REQUEST_MS)
				timeoutMs = Math.max(floor, waitMs - (Date.now() - t0))
			}
			const payload = mode === 'query' ? { texts: list, mode: 'query' } : { texts: list }
			const vectors = await currentWorker.request(payload, timeoutMs, signal)
			if (vectors === null || currentWorker !== worker) return null
			if (mode === 'query' && list.length === 1 && vectors[0]) {
				setCachedQuery(list[0], vectors[0])
			}
			return vectors
		},
		/** Active model profile descriptor. */
		profile() {
			return activeProfile
		},
		/** Hot-restart the worker with a new model profile key or model id. */
		restartEmbedder(newProfileKey) {
			if (closed) return { restarted: false, profile: activeProfile }
			const nextProfile = resolveEmbedProfile(newProfileKey)
			if (nextProfile.modelId === activeProfile.modelId && nextProfile.key === activeProfile.key) {
				return { restarted: false, profile: activeProfile }
			}
			const previous = worker
			activeProfile = nextProfile
			queryCache.clear()
			worker = makeWorker(activeProfile)
			previous.close()
			worker.start()
			return { restarted: true, profile: activeProfile }
		},
		/** Start loading the model, without waiting for it. */
		warm() {
			if (closed) return
			worker.start()
		},
		/** What the vector leg currently is. */
		status() {
			return { ...worker.status(), profileKey: activeProfile.key, modelId: activeProfile.modelId }
		},
		/** Stop the child, if there is one. */
		close() {
			closed = true
			queryCache.clear()
			worker.close()
		},
	}
}

export default createEmbedder
