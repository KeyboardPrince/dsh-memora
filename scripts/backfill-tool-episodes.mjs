#!/usr/bin/env node
/** Dry-run by default; `--apply` backfills legacy tool_digest rows into episode_id groups. */

import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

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

function snapshotDatabase(sourcePath, targetPath) {
	const source = new DatabaseSync(sourcePath, { readOnly: true })
	try {
		const target = targetPath.replaceAll('\\', '/').replaceAll("'", "''")
		source.exec(`VACUUM INTO '${target}'`)
	} finally {
		source.close()
	}
}

function liveRowSignature(store) {
	const rows = store.db
		.prepare(
			'SELECT id, session_id, seq, ts, summary, source_raw_ids FROM tool_digest WHERE deleted_at IS NULL AND retired_at IS NULL ORDER BY id',
		)
		.all()
	return createHash('sha256').update(JSON.stringify(rows)).digest('hex')
}

function summarize(store) {
	const db = store.db
	const live = db.prepare('SELECT COUNT(*) AS c FROM tool_digest WHERE deleted_at IS NULL AND retired_at IS NULL').get().c
	const sessions = db
		.prepare('SELECT COUNT(DISTINCT session_id) AS c FROM tool_digest WHERE deleted_at IS NULL AND retired_at IS NULL')
		.get().c
	const nullEpisode = db
		.prepare(
			'SELECT COUNT(*) AS c FROM tool_digest WHERE deleted_at IS NULL AND retired_at IS NULL AND episode_id IS NULL',
		)
		.get().c
	return {
		schemaVersion: db.prepare('PRAGMA user_version').get().user_version,
		live,
		sessions,
		nullEpisode,
		episodes: store.listToolEpisodes({ limit: 1 }).total,
	}
}

function backfill(store) {
	const sessions = store.db
		.prepare(
			'SELECT DISTINCT session_id FROM tool_digest WHERE deleted_at IS NULL AND retired_at IS NULL AND session_id IS NOT NULL AND session_id != ?',
		)
		.all('')
		.map((row) => row.session_id)
	let updated = 0
	for (const sessionId of sessions) {
		updated += store.recomputeEpisodesForSession(sessionId)
	}
	return { sessions: sessions.length, updated }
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

const report = { mode: apply ? 'APPLY' : 'DRY-RUN', db: resolvedDb, backup: null }
if (apply) {
	const stamp = new Date().toISOString().replace(/[:.]/g, '-')
	const backupPath = `${resolvedDb}.pre-episode-backfill-${stamp}.bak`
	snapshotDatabase(resolvedDb, backupPath)
	report.backup = backupPath
}

const targetPath = apply ? resolvedDb : join(mkdtempSync(join(tmpdir(), 'dsh-memora-episode-backfill-')), 'mind.db')
if (!apply) snapshotDatabase(resolvedDb, targetPath)

const store = openStore(targetPath)
try {
	report.before = summarize(store)
	const beforeSignature = liveRowSignature(store)
	report.result = backfill(store)
	report.after = summarize(store)
	report.turnRowsUnchanged = beforeSignature === liveRowSignature(store)
} finally {
	store.close()
	if (!apply) rmSync(resolve(targetPath, '..'), { recursive: true, force: true })
}

if (json) {
	console.log(JSON.stringify(report, null, 2))
} else {
	console.log(`Mode: ${report.mode}`)
	console.log(`Database: ${report.db}`)
	if (report.backup) console.log(`Backup: ${report.backup}`)
	console.log(`Before: ${JSON.stringify(report.before)}`)
	console.log(`Updated rows: ${report.result.updated} across ${report.result.sessions} sessions`)
	console.log(`After: ${JSON.stringify(report.after)}`)
	console.log(`Turn rows unchanged: ${report.turnRowsUnchanged}`)
	if (!apply) console.log('Re-run with --apply to write the episode backfill.')
}
