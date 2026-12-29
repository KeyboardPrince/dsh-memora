/** Lazy-spawned, idle-reclaimed supervisor for the local Cross-Encoder reranker worker. */

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

import { resolveMindDir } from './identity.js'
import {
	DEFAULT_RERANK_COLD_WAIT_MS,
	DEFAULT_RERANK_DTYPE,
	DEFAULT_RERANK_IDLE_MS,
	DEFAULT_RERANK_MODEL_ID,
	DEFAULT_RERANK_THREADS,
	DEFAULT_RERANK_WARM_WAIT_MS,
	RERANK_CACHE_ENV,
	RERANK_DTYPE_ENV,
	RERANK_IDLE,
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

const WORKER_SCRIPT = fileURLToPath(new URL('./rerank-worker.js', import.meta.url))
const DEFAULT_MIRROR = 'https://hf-mirror.com'

export function createReranker(options = {}) {
	const modelId =
		(typeof options.model === 'string' && options.model.trim() !== '' && options.model.trim()) ||
		process.env[RERANK_MODEL_ENV] ||
		DEFAULT_RERANK_MODEL_ID
	const cacheDir =
		typeof options.cacheDir === 'string' && options.cacheDir.trim() !== ''
			? options.cacheDir.trim()
			: process.env[RERANK_CACHE_ENV] || join(resolveMindDir(), 'models')
	const mirror =
		typeof options.mirror === 'string' && options.mirror.trim() !== ''
			? options.mirror.trim()
			: process.env[RERANK_MIRROR_ENV] || DEFAULT_MIRROR
	const dtype = typeof options.dtype === 'string' && options.dtype.trim() !== '' ? options.dtype.trim() : DEFAULT_RERANK_DTYPE
	const threads = Number.isInteger(options.threads) && options.threads > 0 ? options.threads : DEFAULT_RERANK_THREADS
	const idleTimeoutMs = Number.isFinite(options.idleTimeoutMs) && options.idleTimeoutMs >= 0 ? options.idleTimeoutMs : DEFAULT_RERANK_IDLE_MS
	const retryCooldownMs = Number.isFinite(options.retryCooldownMs) && options.retryCooldownMs >= 0 ? options.retryCooldownMs : 5 * 60 * 1000
	const localOnly = options.localOnly === true || process.env[RERANK_LOCAL_ONLY_ENV] === '1'
	const workerPath = typeof options.workerPath === 'string' && options.workerPath !== '' ? options.workerPath : WORKER_SCRIPT
	const logger = options.logger ?? null

	let state = RERANK_IDLE
	let reason = ''
	let unavailableAt = 0
	let child = null
	let rl = null
	let idleTimer = null
	let closed = false
	let nextId = 1
	let readyWaiters = []
	const pending = new Map()

	function clearIdleTimer() {
		if (idleTimer !== null) {
			clearTimeout(idleTimer)
			idleTimer = null
		}
	}

	function syncChildRef() {
		if (child === null) return
		if (pending.size > 0 || readyWaiters.length > 0) {
			if (typeof child.ref === 'function') child.ref()
		} else if (typeof child.unref === 'function') {
			child.unref()
		}
	}

	function bumpIdleTimer() {
		clearIdleTimer()
		syncChildRef()
		if (closed || child === null || idleTimeoutMs <= 0) return
		idleTimer = setTimeout(() => {
			idleTimer = null
			if (pending.size === 0 && child !== null) {
				teardownChild(RERANK_IDLE, '')
			}
		}, idleTimeoutMs)
		if (typeof idleTimer.unref === 'function') idleTimer.unref()
	}

	function settleReadyWaiters(ok) {
		const list = readyWaiters
		readyWaiters = []
		for (const fn of list) fn(ok)
	}

	function failAllPending() {
		for (const entry of pending.values()) {
			clearTimeout(entry.timer)
			entry.cleanup?.()
			entry.resolve(null)
		}
		pending.clear()
	}

	function teardownChild(nextState, nextReason) {
		clearIdleTimer()
		if (rl !== null) {
			try {
				rl.close()
			} catch {
				// Ignore close error.
			}
			rl = null
		}
		if (child !== null) {
			const proc = child
			child = null
			try {
				proc.stdin?.end()
			} catch {
				// Ignore stdin end error.
			}
			try {
				proc.kill()
			} catch {
				// Ignore kill error.
			}
		}
		state = nextState
		reason = nextReason || ''
		unavailableAt = nextState === RERANK_UNAVAILABLE ? Date.now() : 0
		failAllPending()
		settleReadyWaiters(false)
	}

	function hasLocalModelFiles() {
		const parts = modelId.split('/').filter(Boolean)
		if (parts.length === 0) return false
		return existsSync(join(cacheDir, ...parts, 'onnx', 'model_quantized.onnx'))
	}

	function ensureStarted() {
		if (closed) return false
		if (state === RERANK_UNAVAILABLE) {
			if (retryCooldownMs <= 0 || Date.now() - unavailableAt < retryCooldownMs) return false
			state = RERANK_IDLE
			reason = ''
			unavailableAt = 0
		}
		if (child !== null) return true
		state = RERANK_LOADING
		reason = ''
		const env = {
			...process.env,
			[RERANK_MODEL_ENV]: modelId,
			[RERANK_CACHE_ENV]: cacheDir,
			[RERANK_MIRROR_ENV]: mirror,
			[RERANK_DTYPE_ENV]: dtype,
			[RERANK_THREADS_ENV]: String(threads),
			...(localOnly ? { [RERANK_LOCAL_ONLY_ENV]: '1' } : {}),
			...(typeof options.packageName === 'string' && options.packageName !== ''
				? { [RERANK_PACKAGE_ENV]: options.packageName }
				: {}),
		}
		try {
			const proc = spawn(process.execPath, [workerPath], {
				stdio: ['pipe', 'pipe', 'pipe'],
				env,
				windowsHide: true,
			})
			child = proc
			syncChildRef()
			proc.stdin?.on('error', () => {})
			proc.stdout?.on('error', () => {})
			proc.stderr?.on('error', () => {})
			proc.stderr?.resume()
			rl = createInterface({ input: proc.stdout })
			rl.on('line', (line) => {
				let msg
				try {
					msg = JSON.parse(line)
				} catch {
					return
				}
				if (msg?.type === RERANK_LOADING) {
					state = RERANK_LOADING
					return
				}
				if (msg?.type === RERANK_READY) {
					state = RERANK_READY
					reason = ''
					settleReadyWaiters(true)
					bumpIdleTimer()
					return
				}
				if (msg?.type === RERANK_UNAVAILABLE) {
					const errReason = typeof msg.reason === 'string' ? msg.reason : 'reranker unavailable'
					logger?.warn?.('[dsh-memora] reranker unavailable: ' + errReason)
					teardownChild(RERANK_UNAVAILABLE, errReason)
					return
				}
				if (msg?.id !== undefined && pending.has(msg.id)) {
					const entry = pending.get(msg.id)
					pending.delete(msg.id)
					clearTimeout(entry.timer)
					entry.cleanup?.()
					bumpIdleTimer()
					if (Array.isArray(msg.probs)) entry.resolve(msg.probs)
					else entry.resolve(null)
				}
			})
			proc.on('close', () => {
				if (child === proc) {
					const nextState = state === RERANK_UNAVAILABLE ? RERANK_UNAVAILABLE : RERANK_IDLE
					teardownChild(nextState, reason)
				}
			})
			proc.on('error', (err) => {
				if (child === proc) {
					teardownChild(RERANK_UNAVAILABLE, describeRerankError(err))
				}
			})
			return true
		} catch (err) {
			teardownChild(RERANK_UNAVAILABLE, describeRerankError(err))
			return false
		}
	}

	function waitForReady(waitMs, signal = null) {
		if (signal?.aborted) return Promise.resolve(false)
		if (state === RERANK_READY) return Promise.resolve(true)
		if (state === RERANK_UNAVAILABLE || closed || waitMs <= 0) return Promise.resolve(false)
		return new Promise((resolve) => {
			let settled = false
			let onAbort = null
			const finish = (ok) => {
				if (settled) return
				settled = true
				clearTimeout(timer)
				readyWaiters = readyWaiters.filter((fn) => fn !== onReady)
				if (signal && onAbort) {
					try { signal.removeEventListener('abort', onAbort) } catch {}
					onAbort = null
				}
				syncChildRef()
				resolve(ok)
			}
			const timer = setTimeout(() => finish(false), waitMs)
			const onReady = (ok) => finish(ok)
			onAbort = signal ? () => finish(false) : null
			if (signal && onAbort) {
				try { signal.addEventListener('abort', onAbort, { once: true }) } catch {}
			}
			readyWaiters.push(onReady)
			syncChildRef()
		})
	}

	/**
	 * Score a batch of `{ query, doc }` pairs, returning an array of probabilities in [0, 1],
	 * or `null` on timeout / unavailable / downloading / abort so the caller seamlessly falls back.
	 */
	async function scorePairs(pairs, opts = {}) {
		const signal = opts?.signal ?? null
		if (closed || signal?.aborted || !Array.isArray(pairs) || pairs.length === 0) return null
		const wasIdle = child === null || state !== RERANK_READY
		const cachedOnDisk = hasLocalModelFiles()
		if (!ensureStarted()) return null

		// Cold wake-up when weights are already cached on disk (~400ms) gets a larger budget;
		// first-ever remote download falls back immediately while downloading in background.
		const defaultWait = wasIdle
			? (cachedOnDisk ? DEFAULT_RERANK_COLD_WAIT_MS : DEFAULT_RERANK_WARM_WAIT_MS)
			: DEFAULT_RERANK_WARM_WAIT_MS
		const waitMs = Number.isFinite(opts.waitMs) && opts.waitMs > 0 ? opts.waitMs : defaultWait
		const deadline = Date.now() + waitMs

		if (state !== RERANK_READY) {
			const ready = await waitForReady(Math.max(0, deadline - Date.now()), signal)
			if (!ready || child === null || signal?.aborted) return null
		}
		const remaining = deadline - Date.now()
		if (remaining <= 5 || child === null || signal?.aborted) return null

		const id = nextId
		nextId += 1
		return new Promise((resolve) => {
			let settled = false
			let onAbort = null
			const cleanup = () => {
				if (signal && onAbort) {
					try { signal.removeEventListener('abort', onAbort) } catch {}
					onAbort = null
				}
			}
			const finish = (value) => {
				if (settled) return
				settled = true
				cleanup()
				syncChildRef()
				resolve(value)
			}
			const sendCancel = () => {
				if (child && !child.killed && child.stdin && !child.stdin.destroyed) {
					try {
						child.stdin.write(JSON.stringify({ type: 'cancel', id }) + '\n')
					} catch {
						// Ignore write failure on dying worker.
					}
				}
			}
			const timer = setTimeout(() => {
				pending.delete(id)
				sendCancel()
				finish(null)
			}, remaining)
			onAbort = signal
				? () => {
						clearTimeout(timer)
						pending.delete(id)
						sendCancel()
						finish(null)
					}
				: null
			if (signal && onAbort) {
				try { signal.addEventListener('abort', onAbort, { once: true }) } catch {}
			}
			pending.set(id, { resolve: finish, timer, cleanup })
			syncChildRef()
			try {
				child.stdin.write(JSON.stringify({ id, pairs }) + '\n')
			} catch {
				clearTimeout(timer)
				pending.delete(id)
				finish(null)
			}
		})
	}

	function warmup() {
		if (closed || state === RERANK_UNAVAILABLE) return
		ensureStarted()
	}

	function status() {
		return {
			state,
			modelId,
			cached: hasLocalModelFiles(),
			...(reason !== '' ? { reason } : {}),
		}
	}

	function close() {
		closed = true
		teardownChild(RERANK_IDLE, '')
	}

	return { scorePairs, warmup, status, close }
}
