#!/usr/bin/env node
/** Explicit CLI to inspect (dry-run) or repair (`--apply`) graph dangling mentions and mismatched degrees. */

import { existsSync } from 'node:fs'
import { resolve } from 'node:path'

import { openStore } from '../src/store.js'

function parseArgs(argv) {
	let dbPath = null
	let apply = false
	let json = false
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i]
		if (arg === '--apply') apply = true
		else if (arg === '--json') json = true
		else if (arg === '--db') {
			dbPath = argv[i + 1] ?? null
			i += 1
		} else if (arg.startsWith('--db=')) {
			dbPath = arg.slice('--db='.length)
		}
	}
	return { dbPath, apply, json }
}

const { dbPath, apply, json } = parseArgs(process.argv.slice(2))

if (!dbPath || dbPath.trim() === '') {
	console.error('Error: --db <path> is required. Refusing to target the live database implicitly.')
	process.exit(1)
}

const resolvedDb = resolve(dbPath)
if (!existsSync(resolvedDb)) {
	console.error(`Error: database file not found: ${resolvedDb}`)
	process.exit(1)
}

const store = openStore(resolvedDb)
try {
	const report = store.repairGraph({ apply })
	if (json) {
		console.log(JSON.stringify(report, null, 2))
	} else {
		console.log(`Mode: ${report.applied ? 'APPLY' : 'DRY-RUN'}`)
		console.log(`Database: ${resolvedDb}`)
		console.log(
			`Before: degreeMismatches=${report.before.degreeMismatches}, danglingMentions=${report.before.danglingMentions.total} (raw=${report.before.danglingMentions.raw}, fact=${report.before.danglingMentions.fact}, digest=${report.before.danglingMentions.digest})`,
		)
		console.log(
			`Changes applied: edgesRemoved=${report.changesApplied.edgesRemoved}, weakEdgesRemoved=${report.changesApplied.weakEdgesRemoved}, nodesRemoved=${report.changesApplied.nodesRemoved}, nodesUpdated=${report.changesApplied.nodesUpdated}`,
		)
		console.log(
			`After: degreeMismatches=${report.after.degreeMismatches}, danglingMentions=${report.after.danglingMentions.total} (raw=${report.after.danglingMentions.raw}, fact=${report.after.danglingMentions.fact}, digest=${report.after.danglingMentions.digest})`,
		)
		if (!report.applied) {
			console.log('Re-run with --apply to write repairs.')
		}
	}
} finally {
	store.close()
}
