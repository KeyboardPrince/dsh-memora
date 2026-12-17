/**
 * A stand-in for the embedding worker, for the tests that need vectors now.
 *
 * It speaks the real protocol — `loading`, `ready`, then one reply per request —
 * and it produces vectors that are obviously not from a model: a mapped text
 * gets the vector the test asked for, anything else gets its own length in the
 * first slot. That is enough to tell one text from another and to see whether
 * the host truncated a text before sending it, without a 23 MB download in a
 * unit test.
 *
 * The map arrives through `SOUL_EMBED_STUB_MAP`, a JSON object of text to
 * vector, so a test can decide which two sentences are "about the same thing".
 */
import { createInterface } from 'node:readline'

const mapped = JSON.parse(process.env.SOUL_EMBED_STUB_MAP ?? '{}')

process.stdout.write(JSON.stringify({ type: 'loading' }) + '\n')
setImmediate(() => process.stdout.write(JSON.stringify({ type: 'ready' }) + '\n'))

createInterface({ input: process.stdin }).on('line', (line) => {
	const request = JSON.parse(line)
	if (request?.type === 'cancel') return
	const vectors = request.texts.map((text) => mapped[text] ?? [String(text).length, 0])
	process.stdout.write(JSON.stringify({ id: request.id, vectors }) + '\n')
})
