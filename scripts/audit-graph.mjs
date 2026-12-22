#!/usr/bin/env node
/** Read-only CLI and module for graph health, dangling mentions, coverage, and top hubs. */

import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'

import { computeGraphHealth } from '../src/graph.js'

function copySqliteSnapshot(sourcePath, targetDir) {
	const targetDb = join(targetDir, 'snapshot.db')
	copyFileSync(sourcePath, targetDb)
	for (const suffix of ['-wal', '-shm']) {
		const sidecar = sourcePath + suffix
		if (existsSync(sidecar)) {
			copyFileSync(sidecar, targetDb + suffix)
		}
	}
	return targetDb
}

export function auditGraph({ dbPath } = {}) {
	const targetPath = resolve(dbPath || join(homedir(), '.dsh', 'mind', 'mind.db'))
	if (!existsSync(targetPath)) {
		throw new Error(`Database file not found: ${targetPath}`)
	}

	const tempDir = mkdtempSync(join(tmpdir(), 'memora-audit-graph-'))
	let db = null
	try {
		const snapshotPath = copySqliteSnapshot(targetPath, tempDir)
		db = new DatabaseSync(snapshotPath, { readOnly: true })
		const prepare = (sql) => db.prepare(sql)
		const health = computeGraphHealth(prepare)
		const topHubs = prepare(
			`SELECT n.id, n.scope_key AS scopeKey, n.norm_name AS normName, n.display_name AS displayName,
				n.kind, n.degree AS storedDegree,
				(SELECT COUNT(*) FROM mem_mention m WHERE m.node_id = n.id) AS actualMentions
			FROM mem_node n
			ORDER BY actualMentions DESC, n.degree DESC, n.id ASC
			LIMIT 10`,
		)
			.all()
			.map((row) => ({
				id: Number(row.id),
				scopeKey: row.scopeKey,
				normName: row.normName,
				displayName: row.displayName,
				kind: row.kind,
				storedDegree: Number(row.storedDegree ?? 0),
				actualMentions: Number(row.actualMentions ?? 0),
				degreeDelta: Number(row.storedDegree ?? 0) - Number(row.actualMentions ?? 0),
			}))

		return {
			dbPath: targetPath,
			...health,
			topHubs,
		}
	} finally {
		if (db) {
			try {
				db.close()
			} catch {}
		}
		rmSync(tempDir, { recursive: true, force: true })
	}
}

function parseArgs(argv) {
	let dbPath = null
	let json = false
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i]
		if (arg === '--json') json = true
		else if (arg === '--db') {
			dbPath = argv[i + 1] ?? null
			i += 1
		} else if (arg.startsWith('--db=')) {
			dbPath = arg.slice('--db='.length)
		}
	}
	return { dbPath, json }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href
if (isMain) {
	const { dbPath, json } = parseArgs(process.argv.slice(2))
	const report = auditGraph({ dbPath })
	if (json) {
		console.log(JSON.stringify(report, null, 2))
	} else {
		console.log(`Graph audit (read-only): ${report.dbPath}`)
		console.log(`Nodes: ${report.nodes} | Mentions: ${report.mentions} | Stored degree sum: ${report.storedDegreeSum}`)
		console.log(`Degree mismatches: ${report.degreeMismatches} | Degree delta: ${report.degreeDelta}`)
		console.log(
			`Dangling mentions: ${report.danglingMentions.total} (raw=${report.danglingMentions.raw}, fact=${report.danglingMentions.fact}, digest=${report.danglingMentions.digest})`,
		)
		console.log(
			`Coverage: raw ${report.coverage.raw.covered}/${report.coverage.raw.total} (${(report.coverage.raw.ratio * 100).toFixed(1)}%), ` +
				`fact ${report.coverage.fact.covered}/${report.coverage.fact.total} (${(report.coverage.fact.ratio * 100).toFixed(1)}%), ` +
				`liveDigest ${report.coverage.liveDigest.covered}/${report.coverage.liveDigest.total} (${(report.coverage.liveDigest.ratio * 100).toFixed(1)}%)`,
		)
		console.log(
			`Uncovered raw: noEntity=${report.uncovered.raw.noEntity}, entityButNoMention=${report.uncovered.raw.entityButNoMention}`,
		)
		console.log(
			`Uncovered fact: noEntity=${report.uncovered.fact.noEntity}, entityButNoMention=${report.uncovered.fact.entityButNoMention}`,
		)
		console.log('Top hubs:')
		for (const hub of report.topHubs) {
			console.log(
				`  - ${hub.displayName} [${hub.scopeKey}] actual=${hub.actualMentions} stored=${hub.storedDegree} delta=${hub.degreeDelta}`,
			)
		}
	}
}
