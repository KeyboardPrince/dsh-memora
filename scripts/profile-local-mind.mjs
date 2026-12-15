#!/usr/bin/env node
/**
 * Read-only diagnostic of the real local `mind.db`.
 *
 * The file is never opened where it lives. `mind.db` and whatever `-wal` /
 * `-shm` siblings exist are copied into a temporary directory first, and the
 * copy is opened `readOnly` and queried with plain `SELECT`. That keeps the
 * profile honest about two things: it takes no write lock on the live database
 * (a plugin process may be writing to it right now), and it cannot migrate,
 * checkpoint or otherwise alter what it is measuring.
 *
 * Every number printed is a count, a size or a duration. No fragment text, no
 * fact text, no entity name and no path is printed: the report is safe to paste
 * into an issue.
 */
import { copyFileSync, existsSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { performance } from 'node:perf_hooks'

import { SCHEMA_VERSION, resolveSoulDbPath } from '../src/db.js'
import { resolveSoulHome } from '../src/identity.js'
import { searchMuseNotes } from '../src/muse-files.js'

const CHUNK_TRIGGER_CHARS = 420

function fmtBytes(bytes) {
	if (bytes < 1024) return bytes + ' B'
	if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB'
	return (bytes / 1024 / 1024).toFixed(2) + ' MB'
}

function fmtMs(ms) {
	return ms < 1 ? ms.toFixed(3) + ' ms' : ms.toFixed(2) + ' ms'
}

function sizeOf(path) {
	try {
		return existsSync(path) ? statSync(path).size : 0
	} catch {
		return 0
	}
}

const source = resolveSoulDbPath()
if (!existsSync(source)) {
	console.error('no local mind.db found; nothing to profile')
	process.exit(1)
}

const scratch = mkdtempSync(join(tmpdir(), 'dsh-memora-profile-'))
const copyPath = join(scratch, 'mind.db')
let db = null

try {
	copyFileSync(source, copyPath)
	for (const suffix of ['-wal', '-shm']) {
		const sibling = source + suffix
		if (existsSync(sibling)) copyFileSync(sibling, copyPath + suffix)
	}

	console.log('=== dsh-memora 本机只读诊断 (副本 + readOnly, 零写锁) ===\n')
	console.log(`[文件] db=${fmtBytes(sizeOf(copyPath))} wal=${fmtBytes(sizeOf(copyPath + '-wal'))} shm=${fmtBytes(sizeOf(copyPath + '-shm'))}`)

	db = new DatabaseSync(copyPath, { readOnly: true })
	const userVersion = Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0)
	console.log(`[schema] 副本 user_version=${userVersion} (当前代码 SCHEMA_VERSION=${SCHEMA_VERSION}, ${userVersion === SCHEMA_VERSION ? '已对齐' : '落后, 下次开库会升级'})`)
	const count = (sql, ...args) => {
		try {
			return Number(db.prepare(sql).get(...args)?.n ?? 0)
		} catch {
			return 0
		}
	}

	// Object sizes, when this SQLite build ships the dbstat virtual table.
	let sizes = []
	try {
		sizes = db
			.prepare('SELECT name, SUM(pgsize) AS bytes FROM dbstat GROUP BY name ORDER BY bytes DESC LIMIT 10')
			.all()
			.map((row) => ({ name: row.name, bytes: Number(row.bytes) }))
	} catch {
		sizes = []
	}
	if (sizes.length > 0) {
		const total = sizes.reduce((sum, row) => sum + row.bytes, 0)
		console.log('\n[体积 Top-10 对象]')
		for (const row of sizes) {
			console.log(`  ${row.name.padEnd(32)} ${fmtBytes(row.bytes).padStart(10)}  ${((row.bytes / total) * 100).toFixed(1)}%`)
		}
	} else {
		console.log('\n[体积 Top-10 对象] dbstat 不可用，跳过')
	}

	const raws = count('SELECT COUNT(*) AS n FROM raw')
	const liveRaws = count('SELECT COUNT(*) AS n FROM raw WHERE deleted_at IS NULL')
	const embeddedRaws = count('SELECT COUNT(*) AS n FROM raw WHERE embedding IS NOT NULL AND deleted_at IS NULL')
	const longRaws = count('SELECT COUNT(*) AS n FROM raw WHERE deleted_at IS NULL AND length(text) > ?', CHUNK_TRIGGER_CHARS)
	const chunks = count('SELECT COUNT(*) AS n FROM raw_chunk')
	const embeddedChunks = count('SELECT COUNT(*) AS n FROM raw_chunk WHERE embedding IS NOT NULL')
	const digests = count('SELECT COUNT(*) AS n FROM tool_digest')
	const nodes = count('SELECT COUNT(*) AS n FROM mem_node')
	const mentions = count('SELECT COUNT(*) AS n FROM mem_mention')
	const facts = count('SELECT COUNT(*) AS n FROM mem_fact')

	console.log('\n[行数]')
	console.log(`  raw=${raws} (live=${liveRaws}, 已嵌向量=${embeddedRaws})`)
	console.log(`  raw_chunk=${chunks} (已嵌向量=${embeddedChunks})`)
	console.log(`  向量槽总数=${embeddedRaws + embeddedChunks}`)
	console.log(`  tool_digest=${digests}  mem_fact=${facts}  mem_node=${nodes}  mem_mention=${mentions}`)
	console.log(`  >${CHUNK_TRIGGER_CHARS} 字长原话=${longRaws} (${liveRaws === 0 ? '0.0' : ((longRaws / liveRaws) * 100).toFixed(1)}%)`)

	// Degrees only: the top entities are named nowhere in this report.
	let degrees = []
	try {
		degrees = db.prepare('SELECT degree FROM mem_node ORDER BY degree DESC LIMIT 5').all().map((row) => Number(row.degree))
	} catch {
		degrees = []
	}
	console.log(`  实体度数 Top-5 (纯数值)=[${degrees.join(', ')}]`)

	// The two counters the panel shows, measured on the copy. A copy of a database
	// that predates the partial index cannot answer `INDEXED BY`, so the fallback
	// is named in the output rather than reported as a real zero.
	const hasPartialIndex = Number(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'index' AND name = 'idx_raw_embedded'").get()?.n ?? 0) > 0
	const tStats0 = performance.now()
	const rawsSnapshot = count('SELECT COUNT(*) AS n FROM raw WHERE deleted_at IS NULL')
	const embeddedSnapshot = hasPartialIndex
		? count('SELECT COUNT(*) AS n FROM raw INDEXED BY idx_raw_embedded WHERE embedding IS NOT NULL AND deleted_at IS NULL')
		: count('SELECT COUNT(*) AS n FROM raw WHERE embedding IS NOT NULL AND deleted_at IS NULL')
	const tStats = performance.now() - tStats0
	console.log(
		`\n[getEngineStats 同快照] raws=${rawsSnapshot} embeddedRaws=${embeddedSnapshot} (${fmtMs(tStats)}, ${hasPartialIndex ? 'INDEXED BY idx_raw_embedded' : '无 idx_raw_embedded, 退回全表计数'})`,
	)

	const home = resolveSoulHome()
	const queries = ['架构', '备份 路径', '性能', '数据库 索引']
	const tCold0 = performance.now()
	const coldHits = searchMuseNotes(home, { query: queries[0], limit: 4 }).length
	const tCold = performance.now() - tCold0
	let warmTotal = 0
	let warmHits = 0
	for (const query of queries) {
		const t0 = performance.now()
		warmHits += searchMuseNotes(home, { query, limit: 4 }).length
		warmTotal += performance.now() - t0
	}
	console.log(`[searchMuseNotes] 冷=${fmtMs(tCold)} (命中 ${coldHits}) | 热均=${fmtMs(warmTotal / queries.length)} (共命中 ${warmHits})`)
	console.log(`[内存] rss=${fmtBytes(process.memoryUsage().rss)}`)
} finally {
	if (db !== null) {
		try {
			db.close()
		} catch {
			// The copy is thrown away anyway.
		}
	}
	rmSync(scratch, { recursive: true, force: true })
}
