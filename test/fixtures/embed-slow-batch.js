/**
 * A stand-in for the embedding worker that is slow on purpose.
 *
 * Two shapes of request arrive here: a background `passage` batch of several
 * texts, which takes a quarter of a second, and a foreground `query` of one
 * text, which takes a blink. That gap is what the timeout and the priority
 * tests measure against, so the delays are the whole point of this file.
 *
 * `EMBED_FIXTURE_READY_AT` (epoch ms) holds `ready` back until a moment the
 * test chose, which is the only way to say "the model is ready 90 ms from now"
 * without counting this process's own boot time; `EMBED_FIXTURE_BATCH_MS` and
 * `EMBED_FIXTURE_QUERY_MS` move the two delays.
 *
 * The same file doubles as the *package* the real worker imports, so that the
 * real worker's own queue can be driven without a 23 MB model: imported, it
 * exports the `env` and `pipeline` the worker asks for; spawned, it speaks the
 * worker protocol.
 */
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'

const BATCH_DELAY_MS = Number(process.env.EMBED_FIXTURE_BATCH_MS ?? 250)
const QUERY_DELAY_MS = Number(process.env.EMBED_FIXTURE_QUERY_MS ?? 10)
const READY_AT = Number(process.env.EMBED_FIXTURE_READY_AT ?? 0)

/** Wide enough to tell one text from another, narrow enough to stay cheap. */
const DIM = 4

const delayFor = (texts) => (texts.length > 1 ? BATCH_DELAY_MS : QUERY_DELAY_MS)

function encode(texts) {
	const floats = new Float32Array(texts.length * DIM)
	for (let i = 0; i < texts.length; i += 1) {
		floats[i * DIM] = i + 1
		floats[i * DIM + 1] = String(texts[i]).length
	}
	return Buffer.from(floats.buffer, floats.byteOffset, floats.byteLength).toString('base64')
}

/** The mutable settings object the real worker configures before loading. */
export const env = {}

/**
 * The model half: what the real worker gets when it imports this file as its
 * package. The delay depends on the batch size, so the worker's queue — and
 * nothing else about it — decides how long a request takes.
 *
 * @returns the extractor the worker calls per request.
 */
export async function pipeline() {
	return async (inputs) => {
		const texts = Array.isArray(inputs) ? inputs : [inputs]
		await new Promise((resolve) => setTimeout(resolve, delayFor(texts)))
		const data = new Float32Array(texts.length * DIM)
		for (let i = 0; i < texts.length; i += 1) {
			data[i * DIM] = i + 1
			data[i * DIM + 1] = String(texts[i]).length
		}
		return { dims: [texts.length, DIM], data }
	}
}

const isMain =
	typeof process.argv[1] === 'string' &&
	pathToFileURL(process.argv[1]).href.toLowerCase() === import.meta.url.toLowerCase()

if (isMain) {
	const send = (message) => process.stdout.write(JSON.stringify(message) + '\n')

	send({ type: 'loading' })
	const hold = READY_AT > 0 ? READY_AT - Date.now() : 0
	if (hold > 0) setTimeout(() => send({ type: 'ready' }), hold)
	else send({ type: 'ready' })

	// One request at a time, first in first out: a foreground query that arrives
	// behind a batch waits for it, which is the head-of-line blocking the host
	// side has to bound with its own timeout.
	let queue = Promise.resolve()
	createInterface({ input: process.stdin }).on('line', (line) => {
		queue = queue
			.then(async () => {
				let request
				try {
					request = JSON.parse(line)
				} catch {
					return
				}
				if (request?.type === 'cancel') return
				if (request?.id === undefined) return
				const texts = Array.isArray(request.texts) ? request.texts : []
				await new Promise((resolve) => setTimeout(resolve, delayFor(texts)))
				send({ id: request.id, vectorsB64: encode(texts), dim: DIM, count: texts.length })
			})
			.catch(() => {})
	})
}
