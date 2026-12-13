/**
 * Tests for the performance architecture: the latencies and the invariants the
 * optimization is supposed to buy, pinned so a later change cannot quietly
 * give them back.
 *
 * Every test here runs offline and never touches a real `mind.db`: the model
 * is a fixture worker and the databases are `:memory:` or a temporary
 * directory.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import {
	EMBED_CLOSED,
	EMBED_IDLE,
	EMBED_LOADING,
	EMBED_PACKAGE_ENV,
	EMBED_READY,
	EMBED_UNAVAILABLE,
} from '../src/embed-protocol.js'
import { createEmbedder } from '../src/embed.js'
import { JsonLineWorker } from '../src/json-line-worker.js'

const fixture = (name) => fileURLToPath(new URL('./fixtures/' + name, import.meta.url))
const REAL_WORKER = fileURLToPath(new URL('../src/embed-worker.js', import.meta.url))
const SLOW_BATCH = fixture('embed-slow-batch.js')

// ---- Task 1: request-level timeout and dual-priority worker queue ----

test('embed() enforces waitMs as end-to-end request timeout when worker is already ready', async (t) => {
	const embedder = createEmbedder({ workerPath: SLOW_BATCH })
	t.after(() => embedder.close())

	const warm = await embedder.embed(['预热'], { mode: 'query', waitMs: 5_000 })
	assert.equal(warm?.length, 1, 'the fixture worker is ready before the timing starts')

	// A background batch occupies the worker for a quarter of a second.
	const batch = embedder.embed(['甲', '乙', '丙'], { mode: 'passage', waitMs: 5_000 })
	const started = Date.now()
	const vectors = await embedder.embed(['问题'], { mode: 'query', waitMs: 50 })
	const elapsed = Date.now() - started

	assert.equal(vectors, null, 'a busy worker cannot answer inside the wait budget')
	assert.ok(elapsed < 150, 'the budget bounds the call itself, took ' + elapsed + 'ms')
	assert.equal((await batch)?.length, 3, 'the batch behind it still completes')

	// The abandoned request answers later; that stale line must not disturb the
	// next one, and the worker must not be restarted over it.
	const after = await embedder.embed(['之后'], { mode: 'query', waitMs: 5_000 })
	assert.equal(after?.length, 1, 'the late answer of the abandoned request does not poison the next one')
	assert.equal(embedder.status().state, EMBED_READY)
})

test('embed() enforces minRequestMs floor when awaitReady consumes most of waitMs', async (t) => {
	// The child reports ready 75 ms from now, so almost all of a 100 ms budget is
	// gone by the time the request is sent; without a floor the remaining few
	// milliseconds would time the request out before it was ever answered.
	const embedder = createEmbedder({
		workerPath: SLOW_BATCH,
		env: { EMBED_FIXTURE_READY_AT: String(Date.now() + 75) },
	})
	t.after(() => embedder.close())

	const vectors = await embedder.embed(['问题'], { mode: 'query', waitMs: 100, minRequestMs: 40 })
	assert.equal(vectors?.length, 1, 'the request budget is floored, not spent on waiting for readiness')
})

test('embed-worker prioritizes mode=query ahead of queued passage batches', async (t) => {
	const worker = new JsonLineWorker({
		workerPath: REAL_WORKER,
		env: { ...process.env, [EMBED_PACKAGE_ENV]: pathToFileURL(SLOW_BATCH).href },
		protocol: {
			idle: EMBED_IDLE,
			loading: EMBED_LOADING,
			ready: EMBED_READY,
			unavailable: EMBED_UNAVAILABLE,
			closed: EMBED_CLOSED,
		},
		responseKey: 'vectors',
		processName: 'embedding',
		requestTimeoutMs: 20_000,
		coldBackoffMs: 0,
		idleTimeoutMs: 0,
	})
	t.after(() => worker.close())

	worker.start()
	assert.equal(await worker.awaitReady(10_000), true, 'the real worker loads the fixture as its model')

	const order = []
	const issue = (label, payload) =>
		worker.request(payload, 20_000).then((vectors) => {
			order.push(label)
			return vectors
		})

	// Three slow batches queue up first; the query arrives behind all of them.
	const batches = [
		issue('p1', { texts: ['甲', '乙'] }),
		issue('p2', { texts: ['丙', '丁'] }),
		issue('p3', { texts: ['戊', '己'] }),
	]
	const query = issue('q', { texts: ['问题'], mode: 'query' })
	await Promise.all([...batches, query])

	assert.deepEqual(
		order.slice(0, 2),
		['p1', 'q'],
		'a foreground query jumps the queued passage batches, got order ' + order.join(','),
	)
})
