/**
 * Safe, explicit cleanup of retired legacy tables.
 *
 * Old dsh-memora versions left tables behind that the current code no longer
 * reads or writes. Opening the database deliberately keeps them untouched; a
 * user-initiated cleanup backs up the whole database first (VACUUM INTO beside
 * the file), then drops only tables that exist in this file and are known to
 * be retired, followed by VACUUM + PRAGMA optimize.
 *
 * @module @local/dsh-memora/legacy-tables
 */

import { existsSync, statSync } from 'node:fs'

import { atomicProduce } from './atomic-write.js'
import { ACTIVE_TABLES } from './db.js'

const LEGACY_ROOTS = [
	'memory',
	'memory_fts',
	'memory_merge',
	'narrative',
	'project_note',
	'repair',
	'retrieval_trace',
	'scope_change',
	'raw_track',
	'raw_track_event',
	'extract_cache',
	'extraction_state',
	'injection',
	'note_section',
	'note_section_fts',
	'raw_fts',
	'mem_edge',
]

const FTS_SHADOW_SUFFIXES = ['_data', '_idx', '_content', '_docsize', '_config']

const activeSet = new Set(ACTIVE_TABLES)

/**
 * Every retired legacy table name (including FTS5 shadow tables) that is not
 * part of the current active schema. Presence in one database is decided
 * dynamically from sqlite_master at cleanup time.
 */
export const RETIRED_LEGACY_TABLES = Object.freeze(
	[...new Set(LEGACY_ROOTS.flatMap((root) => [root, ...FTS_SHADOW_SUFFIXES.map((suffix) => root + suffix)]))]
		.filter((name) => !activeSet.has(name))
		.sort(),
)

const retiredSet = new Set(RETIRED_LEGACY_TABLES)

function quoteIdent(name) {
	return '"' + String(name).replaceAll('"', '""') + '"'
}

function databaseBytes(db) {
	try {
		const pageCount = Number(db.prepare('PRAGMA page_count').get()?.page_count ?? 0)
		const pageSize = Number(db.prepare('PRAGMA page_size').get()?.page_size ?? 0)
		return Math.max(0, pageCount * pageSize)
	} catch {
		return 0
	}
}

const WAL_COMPACT_THRESHOLD_BYTES = 64 * 1024

function safeFileSize(path) {
	try {
		return existsSync(path) ? statSync(path).size : 0
	} catch {
		return 0
	}
}

function databaseFileBytes(db, dbPath) {
	if (typeof dbPath === 'string' && dbPath !== '' && dbPath !== ':memory:') {
		const main = safeFileSize(dbPath)
		const wal = safeFileSize(dbPath + '-wal')
		if (main > 0 || wal > 0) return main + wal
	}
	return databaseBytes(db)
}

function freelistInfo(db) {
	try {
		const freelistCount = Math.max(0, Number(db.prepare('PRAGMA freelist_count').get()?.freelist_count ?? 0))
		const pageSize = Math.max(0, Number(db.prepare('PRAGMA page_size').get()?.page_size ?? 0))
		return { freelistCount, pageSize, freelistBytes: freelistCount * pageSize }
	} catch {
		return { freelistCount: 0, pageSize: 0, freelistBytes: 0 }
	}
}

function estimateTableBytes(db, tables) {
	if (tables.length === 0) return 0
	try {
		const related = db
			.prepare(
				`SELECT name FROM sqlite_master
				WHERE type IN ('table', 'index')
				AND (name IN (SELECT value FROM json_each(?)) OR tbl_name IN (SELECT value FROM json_each(?)))`,
			)
			.all(JSON.stringify(tables), JSON.stringify(tables))
			.map((row) => row.name)
		if (related.length === 0) return 0
		const statement = 'SELECT COALESCE(SUM(pgsize), 0) AS bytes FROM dbstat WHERE name IN (SELECT value FROM json_each(?))'
		const row = db.prepare(statement).get(JSON.stringify(related))
		return Math.max(0, Number(row?.bytes ?? 0))
	} catch {
		// Some SQLite builds omit the dbstat virtual table; the caller still
		// gets the real measured size after VACUUM when it is not a dry run.
		return 0
	}
}

/**
 * Create the `cleanupLegacyTables` method bound to one open database/store.
 *
 * @param context - `{ db, prepare, dbPath, now, inTransaction }`.
 * @returns `{ cleanupLegacyTables(options?) }`.
 */
export function createLegacyTableCleanup({ db, prepare, dbPath, now, inTransaction }) {
	function existingLegacyTables() {
		return prepare(
			`SELECT name, sql FROM sqlite_master
			WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
			ORDER BY name`,
		)
			.all()
			.filter((row) => retiredSet.has(row.name) && !activeSet.has(row.name))
	}

	/**
	 * Back up and drop retired legacy tables, then compact the file.
	 *
	 * @param options - `{ dryRun?: boolean, now?: number }`.
	 * @returns report `{ ok, removed, willRemove, backupPath, bytesBefore,
	 *   bytesAfter, reclaimedBytes, backupBytes, ... }`.
	 */
	function cleanupLegacyTables(options = {}) {
		const dryRun = options?.dryRun === true || options?.preview === true
		const existing = existingLegacyTables()
		const names = existing.map((row) => row.name)
		const realFile = dbPath !== '' && dbPath !== ':memory:'
		const bytesBefore = databaseFileBytes(db, dbPath)
		const freelist = freelistInfo(db)
		const walBytes = realFile ? safeFileSize(dbPath + '-wal') : 0
		const estimatedReclaimedBytes = estimateTableBytes(db, names)
		const needsCompaction = freelist.freelistBytes > 0 || walBytes >= WAL_COMPACT_THRESHOLD_BYTES
		const reclaimableBytes =
			estimatedReclaimedBytes +
			freelist.freelistBytes +
			(walBytes >= WAL_COMPACT_THRESHOLD_BYTES ? walBytes : 0)
		const baseReport = {
			ok: true,
			dryRun,
			removed: [],
			willRemove: names,
			wouldRemove: names,
			tables: names,
			backupPath: null,
			bytesBefore,
			bytesAfter: bytesBefore,
			reclaimedBytes: 0,
			backupBytes: 0,
			estimatedReclaimedBytes,
			reclaimableBytes,
			freelistCount: freelist.freelistCount,
			freelistBytes: freelist.freelistBytes,
			walBytes,
			compactable: names.length > 0 || needsCompaction,
		}
		if (dryRun) return baseReport
		if (names.length === 0 && !needsCompaction) return baseReport
		if (!realFile) {
			return { ...baseReport, skipped: 'memory', removed: [] }
		}

		if (names.length === 0) {
			// No legacy tables to drop, but the database still has free pages or a
			// large WAL. Compaction is non-destructive, so no backup is needed.
			try {
				db.exec('VACUUM')
			} catch {
				// VACUUM reclaims space but is not required for correctness.
			}
			try {
				db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
			} catch {
				// Best-effort WAL truncation.
			}
			try {
				db.exec('PRAGMA optimize')
			} catch {
				// Best-effort optimizer hint refresh.
			}
			const bytesAfter = databaseFileBytes(db, dbPath)
			return {
				...baseReport,
				dryRun: false,
				bytesAfter,
				reclaimedBytes: Math.max(0, bytesBefore - bytesAfter),
				compacted: true,
				freelistBytesAfter: freelistInfo(db).freelistBytes,
				walBytesAfter: safeFileSize(dbPath + '-wal'),
			}
		}

		const nowMs = Number.isFinite(options?.now) ? options.now : typeof now === 'function' ? now() : Date.now()
		const stamp = new Date(nowMs).toISOString().replace(/[:.]/g, '-')
		const backupPath = dbPath + '.pre-cleanup-' + stamp + '.bak'
		const backedUp = atomicProduce(backupPath, (temporary) => {
			db.prepare('VACUUM INTO ?').run(temporary)
		})
		if (!backedUp) {
			throw new Error('dsh-memora: failed to create pre-cleanup backup; legacy tables were not dropped')
		}

		const nameSet = new Set(names)
		const virtualNames = new Set(
			existing
				.filter((row) => typeof row.sql === 'string' && /^\s*CREATE\s+VIRTUAL\s+TABLE/i.test(row.sql))
				.map((row) => row.name),
		)
		const triggers = prepare(
			`SELECT name, tbl_name AS tblName FROM sqlite_master
			WHERE type = 'trigger' AND name NOT LIKE 'sqlite_%'`,
		)
			.all()
			.filter((row) => {
				if (nameSet.has(row.tblName)) return true
				if (nameSet.has('raw_fts') && row.tblName === 'raw' && /^raw_fts_/i.test(row.name)) return true
				return false
			})
			.map((row) => row.name)

		inTransaction(() => {
			for (const triggerName of triggers) db.exec('DROP TRIGGER IF EXISTS ' + quoteIdent(triggerName))
			// Drop virtual tables first; SQLite removes their FTS shadow tables
			// automatically. Remaining normal tables/shadows use IF EXISTS.
			for (const name of names) {
				if (virtualNames.has(name)) db.exec('DROP TABLE IF EXISTS ' + quoteIdent(name))
			}
			for (const name of names) {
				db.exec('DROP TABLE IF EXISTS ' + quoteIdent(name))
			}
		})
		try {
			db.exec('VACUUM')
		} catch {
			// VACUUM reclaims space but is not required for correctness.
		}
		try {
			db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
		} catch {
			// Best-effort WAL truncation.
		}
		try {
			db.exec('PRAGMA optimize')
		} catch {
			// Best-effort optimizer hint refresh.
		}
		const afterNames = new Set(
			prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`)
				.all()
				.map((row) => row.name),
		)
		const removed = names.filter((name) => !afterNames.has(name))
		const bytesAfter = databaseFileBytes(db, dbPath)
		let backupBytes = 0
		try {
			if (existsSync(backupPath)) backupBytes = statSync(backupPath).size
		} catch {
			backupBytes = 0
		}
		return {
			ok: true,
			dryRun: false,
			removed,
			willRemove: names,
			backupPath,
			bytesBefore,
			bytesAfter,
			reclaimedBytes: Math.max(0, bytesBefore - bytesAfter),
			backupBytes,
			estimatedReclaimedBytes,
			reclaimableBytes,
			freelistBytes: freelist.freelistBytes,
			walBytes,
			freelistBytesAfter: freelistInfo(db).freelistBytes,
			walBytesAfter: safeFileSize(dbPath + '-wal'),
		}
	}

	return { cleanupLegacyTables }
}

export default createLegacyTableCleanup
