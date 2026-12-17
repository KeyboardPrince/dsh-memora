/**
 * The host side of a JSON-lines model worker.
 *
 * Embed and rerank keep their own request and response payloads; this class
 * owns the shared child lifecycle, readiness waits, timeouts, and shutdown.
 *
 * @module @local/dsh-soul/json-line-worker
 */

import { spawn } from 'node:child_process'

import { describeError } from './embed-protocol.js'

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
					entry.settle(null)
				}
				this.inFlight = new Map()
				return
			}
			const how = signal === null || signal === undefined ? 'code ' + code : 'signal ' + signal
			this.fail('the ' + this.processName + ' process exited (' + how + ')' + (this.stderr === '' ? '' : ': ' + this.stderr.trim()))
		})
	}

	/** Wait for readiness, with the existing cold-load backoff. */
	awaitReady(limitMs) {
		if (this.state === this.protocol.ready) return Promise.resolve(true)
		if (this.state === this.protocol.unavailable || this.state === this.protocol.closed) return Promise.resolve(false)
		if (!(limitMs > 0)) return Promise.resolve(false)
		if (Date.now() - this.lastTimeoutAt < this.coldBackoffMs) return Promise.resolve(false)
		return new Promise((resolve) => {
			const timer = setTimeout(() => {
				this.waiting = this.waiting.filter((entry) => entry !== waiter)
				this.lastTimeoutAt = Date.now()
				resolve(false)
			}, limitMs)
			const waiter = (value) => {
				clearTimeout(timer)
				resolve(value)
			}
			this.waiting.push(waiter)
		})
	}

	/** Send one payload with a fresh id and return its response array, or null. */
	request(payload, timeoutMs = this.requestTimeoutMs) {
		return new Promise((resolve) => {
			if (this.child === null || this.state !== this.protocol.ready) {
				resolve(null)
				return
			}
			this.clearIdleTimer()
			const id = this.nextId
			this.nextId += 1
			const timer = setTimeout(() => {
				this.inFlight.delete(id)
				this.cancel(id)
				this.scheduleIdleUnload()
				resolve(null)
			}, timeoutMs)
			this.inFlight.set(id, { timer, settle: resolve })
			try {
				this.child.stdin.write(JSON.stringify({ id, ...payload }) + '\n')
			} catch {
				clearTimeout(timer)
				this.inFlight.delete(id)
				this.scheduleIdleUnload()
				resolve(null)
			}
		})
	}

	/**
	 * Ask the child to discard one request. If the child is idle or already
	 * closed this is a no-op; a request already inside the model cannot be
	 * interrupted, but queued work is dropped before it starts.
	 */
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
			entry.settle(null)
		}
		this.inFlight = new Map()
		this.stopChild()
	}
}

export default JsonLineWorker
