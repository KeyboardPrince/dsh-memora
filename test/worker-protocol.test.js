import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { EMBED_CLOSED, EMBED_IDLE, EMBED_LOADING, EMBED_READY, EMBED_UNAVAILABLE } from '../src/embed-protocol.js'
import { JsonLineWorker } from '../src/json-line-worker.js'

const worker = fileURLToPath(new URL('../src/embed-worker.js', import.meta.url))
const poison = fileURLToPath(new URL('./fixtures/embed-poison.js', import.meta.url))

test('embed worker reports model failures without crashing', async (t) => {
	const child = spawn(process.execPath, [worker], {
		env: { ...process.env, SOUL_EMBED_PACKAGE: 'dsh-mind-no-such-model-package' },
		stdio: ['ignore', 'pipe', 'ignore'],
		windowsHide: true,
	})
	t.after(() => child.kill())
	child.stdout.setEncoding('utf8')
	let output = ''
	child.stdout.on('data', (chunk) => { output += chunk })
	await once(child, 'exit')
	const messages = output.trim().split('\n').map((line) => JSON.parse(line))
	assert.equal(messages[0].type, 'loading')
	assert.equal(messages[1].type, 'unavailable')
	assert.match(messages[1].reason, /dsh-mind-no-such-model-package/)
})
test('a worker that crashes on every request runs out of restarts and becomes unavailable', async (t) => {
	const reasons = []
	const client = new JsonLineWorker({
		workerPath: poison,
		env: { ...process.env },
		protocol: {
			idle: EMBED_IDLE,
			loading: EMBED_LOADING,
			ready: EMBED_READY,
			unavailable: EMBED_UNAVAILABLE,
			closed: EMBED_CLOSED,
		},
		responseKey: 'vectors',
		processName: 'poison worker',
		requestTimeoutMs: 2_000,
		coldBackoffMs: 0,
		idleTimeoutMs: 0,
		maxRestarts: 2,
		onUnavailable: (why) => reasons.push(why),
	})
	t.after(() => client.close())

	for (let attempt = 1; attempt <= 3; attempt += 1) {
		client.start()
		assert.equal(await client.awaitReady(5_000), true, 'attempt ' + attempt + ' reaches ready')
		assert.equal(await client.request({ texts: ['poison'] }, 2_000), null, 'a crashing worker answers nothing')
	}

	assert.equal(client.status().state, EMBED_UNAVAILABLE, 'the third crash exhausts the restart budget')
	assert.equal(reasons.length, 1)
})

