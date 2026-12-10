/**
 * One writer in the two-process race test (ticket 147-3).
 *
 * It waits for the go file so both processes start together, then writes the
 * same fact. The store's `BEGIN IMMEDIATE` is what makes the second writer see
 * the first one's row instead of inserting a twin — this script only supplies
 * the common start line; whether the write is atomic is the store's answer.
 */
import { existsSync } from 'node:fs'

import { openStore } from '../../src/store.js'

const [dbPath, text, goPath] = process.argv.slice(2)
const store = openStore(dbPath)
const flag = new Int32Array(new SharedArrayBuffer(4))
while (!existsSync(goPath)) Atomics.wait(flag, 0, 0, 5)
const result = store.remember({ text })
process.stdout.write(JSON.stringify({ created: result.created, id: result.row.id }) + '\n')
store.close()
