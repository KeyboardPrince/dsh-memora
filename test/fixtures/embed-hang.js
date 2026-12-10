import { createInterface } from 'node:readline'

process.stdout.write(JSON.stringify({ type: 'ready' }) + '\n')
createInterface({ input: process.stdin }).on('line', () => {})
