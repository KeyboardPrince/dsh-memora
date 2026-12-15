#!/usr/bin/env node
/**
 * Before/after storage comparison on a throwaway copy of a mind.db.
 *
 *   node scripts/storage-compare.mjs [dbPath] [--slim-days=30] [--no-slim]
 *       [--no-cleanup] [--no-vacuum] [--now=<ms>]
 *
 * The source database is never opened: its main file and any -wal/-shm files
 * are copied into a temporary directory first. The working copy is migrated
 * through openStore (schema v6 -> v7), optionally slimmed with the 30-day
 * skeleton rule, and optionally cleaned of retired legacy tables. The script
 * prints one JSON report with before/after bytes, raw_chunk rows/size,
 * embedding bytes, graph nodes/isolated points and operation summaries.
 */
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { resolveSoulDbPath } from '../src/db.js'
import { resolveSoulHome } from '../src/identity.js'
import { openStore } from '../src/store.js'
import { slimExpiredAiRaws } from '../src/skeleton-slim.js'
import { RETIRED_LEGACY_TABLES } from '../src/legacy-tables.js'

function parseArgs(argv) {
	const args = { dbPath: null, slimDays: 30, slim: true, cleanup: true, vacuum: true, now: null }
	for (const raw of argv) {
		if (!raw.startsWith('--')) {
			if (args.dbPath === null) args.dbPath = raw
			continue
		}
		const equal = raw.indexOf('=')
		const key = equal === -1 ? raw.slice(2) : raw.slice(2, equal)
		const value = equal === -1 ? '' : raw.slice(equal + 1)
		if (key === 'slim-days') args.slimDays = Number(value)
		else if (key === 'no-slim') args.slim = false
		else if (key === 'no-cleanup') args.cleanup = false
		else if (key === 'no-vacuum') args.vacuum = false
		else if (key === 'now') args.now = Number(value)
	}
	return args
}

function fileBytes(path) {
	let total = 0
	for (const suffix of ['', '-wal', '-shm']) {
		try {
			if (existsSync(path + suffix)) total += statSync(path + suffix).size
		} catch {
			// Unreadable sibling contributes zero.
		}
	}
	return total
}

function copyDatabase(source, target) {
	copyFileSync(source, target)
	for (const suffix of ['-wal', '-shm']) {
		if (existsSync(source + suffix)) copyFileSync(source + suffix, target + suffix)
	}
}

function safeNumber(db, sql, ...params) {
	try {
		const row = db.prepare(sql).get(...params)
		if (row === undefined || row === null) return 0
		const value = row.value ?? Object.values(row)[0]
		return Number(value ?? 0)
	} catch {
		return 0
	}
}

function tableBytes(db, table) {
	try {
		const row = db
			.prepare(
				`SELECT COALESCE(SUM(pgsize), 0) AS bytes FROM dbstat
				WHERE name IN (
					SELECT name FROM sqlite_master
					WHERE name = ? OR (tbl_name = ? AND type IN ('table', 'index'))
				)`,
			)
			.get(table, table)
		return Number(row?.bytes ?? 0)
	} catch {
		return 0
	}
}

function collectMetrics(dbPath) {
	const db = new DatabaseSync(dbPath, { readOnly: true })
	try {
		const tables = new Set(
			db
				.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
				.all()
				.map((row) => row.name),
		)
		const has = (table) => tables.has(table)
		const legacyPresent = RETIRED_LEGACY_TABLES.filter((name) => tables.has(name))
		const metrics = {
			userVersion: safeNumber(db, 'PRAGMA user_version'),
			fileBytes: fileBytes(dbPath),
			pageBytes: safeNumber(db, 'PRAGMA page_count') * safeNumber(db, 'PRAGMA page_size'),
			tables: tables.size,
			legacyTablesPresent: legacyPresent.length,
			legacyTableNames: legacyPresent,
			raw: {
				total: has('raw') ? safeNumber(db, 'SELECT COUNT(*) AS value FROM raw') : 0,
				live: has('raw') ? safeNumber(db, 'SELECT COUNT(*) AS value FROM raw WHERE deleted_at IS NULL') : 0,
				embeddingBytes: has('raw')
					? safeNumber(db, 'SELECT COALESCE(SUM(length(embedding)), 0) AS value FROM raw WHERE embedding IS NOT NULL')
					: 0,
			},
			rawChunk: {
				rows: has('raw_chunk') ? safeNumber(db, 'SELECT COUNT(*) AS value FROM raw_chunk') : 0,
				textRows: has('raw_chunk') ? safeNumber(db, 'SELECT COUNT(*) AS value FROM raw_chunk WHERE text IS NOT NULL') : 0,
				embeddingRows: has('raw_chunk')
					? safeNumber(db, 'SELECT COUNT(*) AS value FROM raw_chunk WHERE embedding IS NOT NULL')
					: 0,
				embeddingBytes: has('raw_chunk')
					? safeNumber(db, 'SELECT COALESCE(SUM(length(embedding)), 0) AS value FROM raw_chunk WHERE embedding IS NOT NULL')
					: 0,
				tableBytes: has('raw_chunk') ? tableBytes(db, 'raw_chunk') : 0,
			},
			auxVec: {
				rows: has('aux_vec') ? safeNumber(db, 'SELECT COUNT(*) AS value FROM aux_vec') : 0,
				embeddingBytes: has('aux_vec')
					? safeNumber(db, 'SELECT COALESCE(SUM(length(embedding)), 0) AS value FROM aux_vec WHERE embedding IS NOT NULL')
					: 0,
			},
			graph: {
				nodes: has('mem_node') ? safeNumber(db, 'SELECT COUNT(*) AS value FROM mem_node') : 0,
				mentions: has('mem_mention') ? safeNumber(db, 'SELECT COUNT(*) AS value FROM mem_mention') : 0,
				isolatedNodes:
					has('mem_node') && has('mem_mention')
						? safeNumber(
								db,
								'SELECT COUNT(*) AS value FROM mem_node n WHERE NOT EXISTS (SELECT 1 FROM mem_mention m WHERE m.node_id = n.id)',
							)
						: 0,
				degreeLe1Nodes: has('mem_node') ? safeNumber(db, 'SELECT COUNT(*) AS value FROM mem_node WHERE degree <= 1') : 0,
			},
			facts: has('mem_fact') ? safeNumber(db, 'SELECT COUNT(*) AS value FROM mem_fact') : 0,
			digests: has('tool_digest') ? safeNumber(db, 'SELECT COUNT(*) AS value FROM tool_digest') : 0,
		}
		metrics.embeddingBytesTotal =
			metrics.raw.embeddingBytes + metrics.rawChunk.embeddingBytes + metrics.auxVec.embeddingBytes
		return metrics
	} finally {
		db.close()
	}
}

const args = parseArgs(process.argv.slice(2))
const source = args.dbPath ?? resolveSoulDbPath(resolveSoulHome())
if (!source || source === ':memory:' || !existsSync(source)) {
	console.error(JSON.stringify({ ok: false, error: 'db_not_found', source }))
	process.exit(1)
}

const scratch = mkdtempSync(join(tmpdir(), 'dsh-memora-compare-'))
const beforePath = join(scratch, 'before', 'mind.db')
const workPath = join(scratch, 'work', 'mind.db')
try {
	mkdirSync(join(scratch, 'before'), { recursive: true })
	mkdirSync(join(scratch, 'work'), { recursive: true })
	copyDatabase(source, beforePath)
	copyDatabase(source, workPath)
	const before = collectMetrics(beforePath)

	const nowMs = Number.isFinite(args.now) ? args.now : Date.now()
	const store = openStore(workPath)
	const migration = {
		openedVersion: before.userVersion,
		currentVersion: Number(store.db.prepare('PRAGMA user_version').get()?.user_version ?? 0),
		migrated: false,
		backupPath: existsSync(workPath + '.pre-v7.bak') ? workPath + '.pre-v7.bak' : null,
	}
	migration.migrated = migration.openedVersion !== migration.currentVersion
	const stages = { migration }
	if (typeof store.rechunkLegacyRawChunks === 'function') {
		stages.rechunk = store.rechunkLegacyRawChunks()
	} else {
		stages.rechunk = { skipped: true }
	}
	if (typeof store.pruneOrphanGraphEdges === 'function') {
		stages.graphPrune = store.pruneOrphanGraphEdges()
	} else {
		stages.graphPrune = { skipped: true }
	}
	if (args.slim) {
		stages.slim = slimExpiredAiRaws(store, {
			days: Number.isFinite(args.slimDays) ? args.slimDays : 30,
			now: nowMs,
		})
	} else {
		stages.slim = { skipped: true }
	}
	if (args.cleanup) {
		stages.cleanup = store.cleanupLegacyTables({ now: nowMs })
	} else {
		stages.cleanup = { skipped: true, removed: [] }
	}
	if (args.vacuum) {
		try {
			store.db.exec('VACUUM')
		} catch {
			// Best effort on the temp copy.
		}
	}
	try {
		store.db.exec('PRAGMA optimize')
	} catch {
		// Best-effort.
	}
	try {
		store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
	} catch {
		// Best-effort.
	}
	const stmtCacheBeforeClose = store.stmtCacheSize()
	store.close()
	const after = collectMetrics(workPath)
	const reduction = before.fileBytes > 0 ? 1 - after.fileBytes / before.fileBytes : 0
	console.log(
		JSON.stringify(
			{
				ok: true,
				source,
				copiedOnly: true,
				now: nowMs,
				before,
				after,
				delta: {
					fileBytes: after.fileBytes - before.fileBytes,
					savingsPercent: Number((reduction * 100).toFixed(2)),
					rawChunkRows: after.rawChunk.rows - before.rawChunk.rows,
					rawChunkTableBytes: after.rawChunk.tableBytes - before.rawChunk.tableBytes,
					rawChunkEmbeddingBytes: after.rawChunk.embeddingBytes - before.rawChunk.embeddingBytes,
					embeddingBytesTotal: after.embeddingBytesTotal - before.embeddingBytesTotal,
					nodes: after.graph.nodes - before.graph.nodes,
					isolatedNodes: after.graph.isolatedNodes - before.graph.isolatedNodes,
				},
				stages,
				stmtCacheBeforeClose,
			},
			null,
			2,
		),
	)
} catch (error) {
	console.log(JSON.stringify({ ok: false, error: String(error?.message ?? error), source }, null, 2))
	process.exitCode = 1
} finally {
	rmSync(scratch, { recursive: true, force: true })
}
