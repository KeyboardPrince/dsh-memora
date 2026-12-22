/**
 * Tests for the embedder: a model in a child process, and what happens when
 * there isn't one.
 *
 * The seam is `createEmbedder({...})` — the host half of the worker protocol —
 * driven against fixture workers instead of the real 23 MB model. Two of the
 * tests run the *real* worker: the one where the package is missing, because
 * that path is the whole degradation story, and it has to be the code that
 * actually ships that reports it.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { EMBED_TEXT_CHARS, createEmbedder, idleTimeoutFromEnv } from '../src/embed.js'
import { normalizeEmbeddingText } from '../src/embed-protocol.js'
import { DEFAULT_IDLE_TIMEOUT_MS, JsonLineWorker } from '../src/embed.js'
import { useTemporaryDir } from './helpers.js'

/** Where the fixture workers and the real one live. */
const fixture = (name) => fileURLToPath(new URL('./fixtures/' + name, import.meta.url))
const REAL_WORKER = fileURLToPath(new URL('../src/embed-worker.js', import.meta.url))

test('vectors come back from a worker process, and an empty batch asks for nothing', async (t) => {
	const embedder = createEmbedder({
		workerPath: fixture('embed-stub.js'),
		env: { SOUL_EMBED_STUB_MAP: JSON.stringify({ 我讨厌啰嗦: [1, 0] }) },
	})
	t.after(() => embedder.close())
	assert.equal(embedder.status().state, 'idle', 'nothing is spawned until a vector is wanted')

	const vectors = await embedder.embed(['我讨厌啰嗦', '别的话'], { waitMs: 10_000 })
	assert.equal(vectors.length, 2)
	assert.deepEqual(Array.from(vectors[0]), [1, 0])
	assert.deepEqual(Array.from(vectors[1]), [3, 0])
	assert.equal(embedder.status().state, 'ready')
	assert.deepEqual(await embedder.embed([]), [], 'nothing to embed is not a failure')

	embedder.close()
	assert.equal(embedder.status().state, 'closed')
	assert.equal(await embedder.embed(['关闭之后'], { waitMs: 100 }), null)
})

test('a text is truncated before the model is asked for it', async (t) => {
	const embedder = createEmbedder({ workerPath: fixture('embed-stub.js') })
	t.after(() => embedder.close())
	const [vector] = await embedder.embed(['甲'.repeat(EMBED_TEXT_CHARS + 500)], { waitMs: 10_000 })
	assert.equal(vector[0], EMBED_TEXT_CHARS)
})

test('bge Chinese embeddings lowercase ASCII identifiers without touching other models', () => {
	assert.equal(
		normalizeEmbeddingText('SQLITE_BUSY src/Panel.js TypeError', 'Xenova/bge-small-zh-v1.5'),
		'sqlite_busy src/panel.js typeerror',
	)
	assert.equal(normalizeEmbeddingText('中文 UPPER', 'Xenova/bge-small-zh-v1.5'), '中文 upper')
	assert.equal(normalizeEmbeddingText('SQLITE_BUSY', 'Xenova/bge-small-en-v1.5'), 'SQLITE_BUSY')
	assert.equal(normalizeEmbeddingText(null, 'Xenova/bge-small-zh-v1.5'), null)
})

test('vectors come back position for position, blank texts included', async (t) => {
	const embedder = createEmbedder({ workerPath: fixture('embed-stub.js') })
	t.after(() => embedder.close())
	// A row whose text is all whitespace sits between two real ones. Filtering it
	// here would hand the first fragment's vector to the third row — fragments
	// wearing each other's vectors, which reads as a bad model rather than a bad
	// zip, so the contract is "one vector per text that went in".
	const vectors = await embedder.embed(['甲', '   ', '丙丙'], { waitMs: 10_000 })
	assert.equal(vectors.length, 3)
	assert.equal(vectors[0][0], 1)
	assert.equal(vectors[1][0], 3)
	assert.equal(vectors[2][0], 2)
})

test('a model package that is not installed is a reason, not a crash', async (t) => {
	const reasons = []
	const embedder = createEmbedder({
		workerPath: REAL_WORKER,
		packageName: 'dsh-soul-no-such-embedding-package',
		onUnavailable: (why) => reasons.push(why),
	})
	t.after(() => embedder.close())

	assert.equal(await embedder.embed(['一句话'], { waitMs: 30_000 }), null)
	assert.equal(embedder.status().state, 'unavailable')
	assert.match(embedder.status().reason, /dsh-soul-no-such-embedding-package/)
	assert.equal(reasons.length, 1, 'the reason is reported once, not once per attempt')

	// And it stays off: a second attempt is skipped rather than retried, so the
	// keyword leg answers immediately instead of waiting for the same failure.
	const started = Date.now()
	assert.equal(await embedder.embed(['再来一次'], { waitMs: 30_000 }), null)
	assert.equal(reasons.length, 1)
	assert.ok(Date.now() - started < 1000)
})

test('a worker that dies takes the pending batch with it', async (t) => {
	const reasons = []
	const embedder = createEmbedder({
		workerPath: fixture('embed-crash.js'),
		onUnavailable: (why) => reasons.push(why),
	})
	t.after(() => embedder.close())
	assert.equal(await embedder.embed(['一句话'], { waitMs: 10_000 }), null)
	assert.equal(embedder.status().state, 'unavailable')
	assert.equal(reasons.length, 1)
	assert.match(embedder.status().reason, /exited|code 3/)
})

test('a wait that timed out is not paid twice', async (t) => {
	// The child never reports ready, like a first run still downloading.
	const embedder = createEmbedder({ workerPath: fixture('embed-silent.js') })
	t.after(() => embedder.close())

	assert.equal(await embedder.embed(['一句话'], { waitMs: 200 }), null)
	assert.equal(embedder.status().state, 'loading', 'a slow model is not a broken one')

	const started = Date.now()
	assert.equal(await embedder.embed(['一句话'], { waitMs: 5_000 }), null)
	assert.ok(Date.now() - started < 1_000, 'the second attempt does not wait again while the model loads')
})

test('an idle worker unloads back to idle and transparently respawns on the next call', async (t) => {
	const embedder = createEmbedder({
		workerPath: fixture('embed-stub.js'),
		idleTimeoutMs: 60,
	})
	t.after(() => embedder.close())
	const first = await embedder.embed(['你好'], { waitMs: 10_000 })
	assert.equal(first.length, 1)
	assert.equal(embedder.status().state, 'ready')

	await new Promise((resolve) => setTimeout(resolve, 180))
	assert.equal(embedder.status().state, 'idle', 'idle timer unloads worker back to idle')

	const second = await embedder.embed(['世界'], { waitMs: 10_000 })
	assert.equal(second.length, 1)
	assert.equal(embedder.status().state, 'ready', 'next call respawns and succeeds')
})

test('a worker that crashes after reaching ready recovers on the next call', async (t) => {
	const dir = useTemporaryDir('dsh-soul-worker-recover-')
	const crashAfterReady = join(dir, 'crash-after-ready.mjs')
	writeFileSync(
		crashAfterReady,
		`import { createInterface } from 'node:readline'
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
send({ type: 'loading' })
send({ type: 'ready' })
createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', (line) => {
	const req = JSON.parse(line)
	if (req.texts?.[0] === '__crash__') process.exit(1)
	send({ id: req.id, vectors: req.texts.map((x) => [x.length, 0]) })
})
`,
		'utf8',
	)
	const embedder = createEmbedder({
		workerPath: crashAfterReady,
		maxRestarts: 2,
	})
	t.after(() => embedder.close())
	const first = await embedder.embed(['第一句'], { waitMs: 10_000 })
	assert.equal(first.length, 1)
	assert.equal(embedder.status().state, 'ready')

	// Mid-session crash returns null for the in-flight batch, and resets state to idle (recoverable).
	assert.equal(await embedder.embed(['__crash__'], { waitMs: 10_000 }), null)
	assert.equal(embedder.status().state, 'idle')

	// Next call transparently respawns the worker and succeeds.
	const recovered = await embedder.embed(['恢复了'], { waitMs: 10_000 })
	assert.equal(recovered.length, 1)
	assert.equal(recovered[0][0], 3)
	assert.equal(embedder.status().state, 'ready')
})

// ---- Shared JSON-line worker contract (P2-2) ----
//
// Embed and rerank use the same child-process lifecycle. Drive both public
// handles through one contract suite so close semantics cannot drift apart.

const CONTRACTS = [
	{
		name: 'embed',
		factory: 'createEmbedder',
		module: new URL('../src/embed.js', import.meta.url).href,
		open: (workerPath) => createEmbedder({ workerPath }),
		request: (client, text, waitMs) => client.embed([text], { waitMs }),
		pendingCall: "embed(['一句话'], { waitMs: 30_000 })",
		afterCloseCall: "embed(['关闭之后'], { waitMs: 100 })",
	},
]

/** Run a snippet in its own process; a live timer or child would keep it open. */
function runScript(script, ms) {
	return new Promise((resolve) => {
		const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
			env: {
				...process.env,
				SCRIPT_WORKER: fixture('embed-hang.js'),
			},
			stdio: ['ignore', 'pipe', 'pipe'],
			windowsHide: true,
		})
		let stdout = ''
		let stderr = ''
		child.stdout.setEncoding('utf8')
		child.stdout.on('data', (chunk) => {
			stdout += chunk
		})
		child.stderr.setEncoding('utf8')
		child.stderr.on('data', (chunk) => {
			stderr += chunk
		})
		const timer = setTimeout(() => {
			child.kill()
			resolve({ code: null, stdout, stderr: stderr + '\n[killed after ' + ms + 'ms: the process would not end]' })
		}, ms)
		child.on('close', (code) => {
			clearTimeout(timer)
			resolve({ code, stdout, stderr })
		})
	})
}

/** Report every observable part of closing with one request in flight. */
const scenarioScript = (contract) => `
const { ${contract.factory} } = await import('${contract.module}')
const client = ${contract.factory}({ workerPath: process.env.SCRIPT_WORKER })
client.warm()
for (let attempt = 0; attempt < 150 && client.status().state !== 'ready'; attempt += 1) {
	await new Promise((resolve) => setTimeout(resolve, 20))
}
const report = { ready: client.status().state }
if (report.ready === 'ready') {
	const pending = client.${contract.pendingCall}
	await new Promise((resolve) => setTimeout(resolve, 50))
	try {
		client.close()
	} catch (error) {
		report.closeThrew = String(error && error.message)
	}
	try {
		client.close()
	} catch (error) {
		report.repeatCloseThrew = String(error && error.message)
	}
	report.state = client.status().state
	const raced = await Promise.race([
		pending.then((value) => ({ value }), (error) => ({ threw: String(error) })),
		new Promise((resolve) => setTimeout(() => resolve({ timedOut: true }), 2_000)),
	])
	report.pending = raced.timedOut ? 'timedOut' : 'threw' in raced ? raced.threw : raced.value
	report.afterClose = await client.${contract.afterCloseCall}
}
process.stdout.write(JSON.stringify(report) + '\\n', () => process.exit(0))
`

async function runScenario(contract) {
	const { code, stdout, stderr } = await runScript(scenarioScript(contract), 15_000)
	assert.equal(code, 0, 'the scenario snippet must run to its report; stderr: ' + stderr)
	return JSON.parse(stdout.trim().split('\n').pop())
}

/** A close with an in-flight request must let the host process end naturally. */
const closeScript = (contract) => `
const { ${contract.factory} } = await import('${contract.module}')
const client = ${contract.factory}({ workerPath: process.env.SCRIPT_WORKER })
client.warm()
for (let attempt = 0; attempt < 150 && client.status().state !== 'ready'; attempt += 1) {
	await new Promise((resolve) => setTimeout(resolve, 20))
}
if (client.status().state !== 'ready') {
	console.error('the worker never reported ready')
	process.exit(1)
}
void client.${contract.pendingCall}
await new Promise((resolve) => setTimeout(resolve, 50))
client.close()
// No process.exit(): ending on its own is the assertion.
`

for (const contract of CONTRACTS) {
	test(contract.name + ': close() ends a request that is still in flight', async () => {
		const report = await runScenario(contract)
		assert.equal(report.pending, null, 'the in-flight request must end with null after close()')
	})

	test(contract.name + ': close() leaves no timers or worker process behind', async () => {
		const result = await runScript(closeScript(contract), 8_000)
		assert.equal(result.code, 0, 'the host process must end after close(); stderr: ' + result.stderr)
	})

	test(contract.name + ': close() is idempotent, and the state stays closed', async () => {
		const report = await runScenario(contract)
		assert.equal(report.closeThrew, undefined, 'the first close must not throw')
		assert.equal(report.repeatCloseThrew, undefined, 'a repeated close must not throw')
		assert.equal(report.state, 'closed', 'the state stays closed')
		assert.equal(report.afterClose, null, 'a call after close just misses')
	})

	test(contract.name + ': close() also releases a caller waiting for readiness', async () => {
		const client = contract.open(fixture('embed-silent.js'))
		const pending = contract.request(client, '一句话', 30_000)
		client.close()
		assert.equal(await pending, null)
		assert.equal(client.status().state, 'closed')
		client.close()
		assert.equal(client.status().state, 'closed')
	})
}

test('a blank SOUL_WORKER_IDLE_MS keeps the default idle timeout instead of disabling it', () => {
	assert.equal(Number.isFinite(idleTimeoutFromEnv('')), false, 'an empty value says nothing')
	assert.equal(Number.isFinite(idleTimeoutFromEnv('   ')), false, 'a blank value says nothing')
	assert.equal(Number.isFinite(idleTimeoutFromEnv(undefined)), false, 'an unset value says nothing')
	assert.equal(idleTimeoutFromEnv('60000'), 60000)
	assert.equal(idleTimeoutFromEnv('0'), 0, 'an explicit zero still disables idle unload')

	const previous = process.env.SOUL_WORKER_IDLE_MS
	process.env.SOUL_WORKER_IDLE_MS = ''
	try {
		const worker = new JsonLineWorker({
			workerPath: fixture('embed-stub.js'),
			env: { ...process.env },
			protocol: { idle: 'idle', loading: 'loading', ready: 'ready', unavailable: 'unavailable', closed: 'closed' },
			responseKey: 'vectors',
			processName: 'embedding',
			requestTimeoutMs: 1_000,
			coldBackoffMs: 0,
			idleTimeoutMs: idleTimeoutFromEnv(process.env.SOUL_WORKER_IDLE_MS),
		})
		try {
			assert.equal(worker.idleTimeoutMs, DEFAULT_IDLE_TIMEOUT_MS)
		} finally {
			worker.close()
		}
	} finally {
		if (previous === undefined) delete process.env.SOUL_WORKER_IDLE_MS
		else process.env.SOUL_WORKER_IDLE_MS = previous
	}
})

test('embed-worker.js stays isolated from embed.js, db.js, and node:sqlite', async () => {
	const { readFileSync } = await import('node:fs')
	const src = readFileSync(REAL_WORKER, 'utf8')
	assert.doesNotMatch(src, /from\s+['"]\.\/embed\.js['"]/)
	assert.doesNotMatch(src, /from\s+['"]\.\/db\.js['"]/)
	assert.doesNotMatch(src, /from\s+['"]node:sqlite['"]/)
})


