/**
 * A worker that never answers: a first run still downloading its weights, or a
 * model load that has hung. The host has to stop waiting for it — on its own
 * schedule, not the child's.
 */
import { createInterface } from 'node:readline'

createInterface({ input: process.stdin }).on('line', () => {})
