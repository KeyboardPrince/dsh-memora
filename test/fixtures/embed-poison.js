/**
 * A worker that reports ready and then dies on the first request it receives.
 *
 * It proves the restart budget is not refunded by a bare `ready`: a worker that
 * crashes on every request has to run out of restarts and become unavailable
 * instead of respawning forever.
 */
import { createInterface } from 'node:readline'

process.stdout.write(JSON.stringify({ type: 'loading' }) + '\n')
process.stdout.write(JSON.stringify({ type: 'ready' }) + '\n')

createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', () => {
	process.exit(1)
})
