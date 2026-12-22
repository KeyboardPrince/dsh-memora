#!/usr/bin/env node
/** Explicit CLI to preview or rebuild the graph index from live raw, fact, and digest rows. */

import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'

import { atomicProduce } from '../src/atomic-write.js'
import { openStore } from '../src/store.js'

function parseArgs(argv) {
	let dbPath = null
	let backupPath = null
	let apply = false
	let json = false
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i]
		if (arg === '--apply') apply = true
		else if (arg === '--json') json = true
		else if (arg === '--db') {
			dbPath = argv[i + 1] ?? null
			i += 1
		} else if (arg.startsWith('--db=')) dbPath = arg.slice('--db='.length)
		else if (arg === '--backup') {
			backupPath = argv[i + 1] ?? null
			i += 1
		} else if (arg.startsWith('--backup=')) backupPath = arg.slice('--backup='.length)
	}
	return { dbPath, backupPath, apply, json }
}

function formatCoverage(coverage) {
	const pct = (value) => `${(Number(value.ratio) * 100).toFixed(1)}% (${value.covered}/${value.total})`
	return `raw=${pct(coverage.raw)}, fact=${pct(coverage.fact)}, digest=${pct(coverage.liveDigest)}`
}

function formatHealth(health) {
	return (
		`nodes=${health.nodes}, mentions=${health.mentions}, degreeMismatches=${health.degreeMismatches}, ` +
		`danglingMentions=${health.danglingMentions.total}, coverage: ${formatCoverage(health.coverage)}`
	)
}

function makePreview(liveStore) {
	const tempDir = mkdtempSync(join(tmpdir(), 'memora-rebuild-preview-'))
	const previewPath = join(tempDir, 'mind.db')
	let previewStore = null
	try {
		const copied = atomicProduce(previewPath, (temporary) => {
			liveStore.db.prepare('VACUUM INTO ?').run(temporary)
		})
		if (!copied) throw new Error('failed to create a consistent preview copy')
		previewStore = openStore(previewPath)
		return previewStore.rebuildGraphIndex({ apply: true })
	} finally {
		previewStore?.close?.()
		rmSync(tempDir, { recursive: true, force: true })
	}
}

function createBackup(liveStore, dbPath, explicitPath) {
	const stamp = new Date().toISOString().replace(/[:.]/g, '-')
	const defaultPath = `${dbPath}.pre-rebuild-${stamp}-${randomBytes(3).toString('hex')}.bak`
	const backupPath = explicitPath ? resolve(explicitPath) : defaultPath
	if (existsSync(backupPath)) {
		throw new Error(`backup path already exists: ${backupPath}`)
	}
	const copied = atomicProduce(backupPath, (temporary) => {
		liveStore.db.prepare('VACUUM INTO ?').run(temporary)
	})
	if (!copied) throw new Error(`failed to create backup: ${backupPath}`)
	return backupPath
}

const { dbPath, backupPath, apply, json } = parseArgs(process.argv.slice(2))

if (!dbPath || dbPath.trim() === '') {
	console.error('Error: --db <path> is required. Refusing to target the live database implicitly.')
	process.exit(1)
}

const resolvedDb = resolve(dbPath)
if (!existsSync(resolvedDb)) {
	console.error(`Error: database file not found: ${resolvedDb}`)
	process.exit(1)
}

const liveStore = openStore(resolvedDb)
try {
	if (!apply) {
		const preview = makePreview(liveStore)
		const report = {
			mode: 'DRY-RUN',
			database: resolvedDb,
			backupPath: null,
			before: preview.before,
			after: preview.after,
			changesApplied: preview.changesApplied,
			topNodes: preview.topNodes,
		}
		if (json) console.log(JSON.stringify(report, null, 2))
		else {
			console.log(`Mode: ${report.mode}`)
			console.log(`Database: ${report.database}`)
			console.log(`Before: ${formatHealth(report.before)}`)
			console.log(`After preview: ${formatHealth(report.after)}`)
			console.log(`Reindexed: raw=${report.changesApplied.rawsIndexed}, fact=${report.changesApplied.factsIndexed}, digest=${report.changesApplied.digestsIndexed}`)
			console.log(`Top nodes: ${report.topNodes.map((node) => `${node.displayName}(${node.degree},${node.kind})`).join(', ')}`)
			console.log('Re-run with --apply to back up the database and write the rebuild.')
		}
	} else {
		const backup = createBackup(liveStore, resolvedDb, backupPath)
		const result = liveStore.rebuildGraphIndex({ apply: true })
		const report = {
			mode: 'APPLY',
			database: resolvedDb,
			backupPath: backup,
			before: result.before,
			after: result.after,
			changesApplied: result.changesApplied,
			topNodes: result.topNodes,
		}
		if (json) console.log(JSON.stringify(report, null, 2))
		else {
			console.log(`Mode: ${report.mode}`)
			console.log(`Database: ${report.database}`)
			console.log(`Backup: ${report.backupPath}`)
			console.log(`Before: ${formatHealth(report.before)}`)
			console.log(`After: ${formatHealth(report.after)}`)
			console.log(`Reindexed: raw=${report.changesApplied.rawsIndexed}, fact=${report.changesApplied.factsIndexed}, digest=${report.changesApplied.digestsIndexed}`)
			console.log(`Top nodes: ${report.topNodes.map((node) => `${node.displayName}(${node.degree},${node.kind})`).join(', ')}`)
		}
	}
} finally {
	liveStore.close()
}
