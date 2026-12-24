#!/usr/bin/env node
/**
 * Read-only local `mind.db` compatibility smoke checker & qualitative error-case audit dumper.
 *
 * Notice: Local single-machine stats produced by this script are strictly for
 * legacy-schema compatibility smoke checks and qualitative bug discovery.
 * They MUST NOT be used to calibrate or freeze global heuristic thresholds.
 *
 * Usage:
 *   node scripts/profile-tool-digest.mjs [--db <path>]
 */

import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

function parseArgs(argv) {
	let dbPath = join(homedir(), '.dsh', 'mind', 'mind.db')
	for (let i = 2; i < argv.length; i += 1) {
		const arg = argv[i]
		if (arg === '--db' && argv[i + 1]) {
			dbPath = resolve(argv[i + 1])
			i += 1
		}
	}
	return { dbPath }
}

function tryParseJsonArray(raw) {
	if (raw === null || raw === undefined || raw === '') return { ok: true, value: [] }
	if (typeof raw !== 'string') return { ok: false, error: 'not_string' }
	try {
		const parsed = JSON.parse(raw)
		if (!Array.isArray(parsed)) return { ok: false, error: 'not_array' }
		return { ok: true, value: parsed }
	} catch (error) {
		return { ok: false, error: String(error?.message ?? error) }
	}
}

function tryParseJsonObject(raw) {
	if (raw === null || raw === undefined || raw === '') return { ok: true, value: null }
	if (typeof raw !== 'string') return { ok: false, error: 'not_string' }
	try {
		const parsed = JSON.parse(raw)
		if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
			return { ok: false, error: 'not_object' }
		}
		return { ok: true, value: parsed }
	} catch (error) {
		return { ok: false, error: String(error?.message ?? error) }
	}
}

function shortHash(value) {
	if (typeof value !== 'string' || value === '') return ''
	if (value.length <= 12) return value
	return value.slice(0, 8) + '...' + value.slice(-4)
}

function main() {
	const { dbPath } = parseArgs(process.argv)
	if (!existsSync(dbPath)) {
		console.log(
			JSON.stringify(
				{
					notice:
						'Local single-machine stats are for legacy-schema compatibility and qualitative bug discovery ONLY; do NOT use them to calibrate or freeze global thresholds.',
					dbPath,
					exists: false,
					decodeErrors: 0,
					rowCounts: { total: 0, live: 0, sessions: 0, error: 0, fixed: 0, ok: 0 },
					legacyNullMetaCount: 0,
					errorRowsAudit: [],
				},
				null,
				2,
			),
		)
		return
	}

	const db = new DatabaseSync(dbPath, { readOnly: true })
	try {
		const userVersion = Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0)
		const columns = db
			.prepare('PRAGMA table_info(tool_digest)')
			.all()
			.map((col) => col.name)
		const colSet = new Set(columns)

		const selectCols = [
			'id',
			'session_id AS sessionId',
			'seq',
			'ts',
			'scope_kind AS scopeKind',
			'scope_key AS scopeKey',
			'summary',
			'entities',
			colSet.has('task_hint') ? 'task_hint AS taskHint' : 'NULL AS taskHint',
			colSet.has('source_raw_ids') ? 'source_raw_ids AS sourceRawIds' : 'NULL AS sourceRawIds',
			colSet.has('status') ? 'status' : 'NULL AS status',
			colSet.has('meta_json') ? 'meta_json AS metaJson' : 'NULL AS metaJson',
			colSet.has('deleted_at') ? 'deleted_at AS deletedAt' : 'NULL AS deletedAt',
			colSet.has('retired_at') ? 'retired_at AS retiredAt' : 'NULL AS retiredAt',
			colSet.has('episode_id') ? 'episode_id AS episodeId' : 'NULL AS episodeId',
			colSet.has('superseded_by') ? 'superseded_by AS supersededBy' : 'NULL AS supersededBy',
			colSet.has('git_branch') ? 'git_branch AS gitBranch' : 'NULL AS gitBranch',
			colSet.has('git_head') ? 'git_head AS gitHead' : 'NULL AS gitHead',
		]

		const rows = db
			.prepare(`SELECT ${selectCols.join(', ')} FROM tool_digest ORDER BY ts ASC, seq ASC`)
			.all()

		let decodeErrors = 0
		const decodeErrorDetails = []
		let legacyNullMetaCount = 0
		let liveCount = 0
		let errorCount = 0
		let fixedCount = 0
		let okCount = 0
		const sessions = new Set()
		const errorRowsAudit = []

		for (const row of rows) {
			const entRes = tryParseJsonArray(row.entities)
			const rawIdsRes = tryParseJsonArray(row.sourceRawIds)
			const metaRes = tryParseJsonObject(row.metaJson)

			if (!entRes.ok || !rawIdsRes.ok || !metaRes.ok) {
				decodeErrors += 1
				decodeErrorDetails.push({
					id: row.id,
					entitiesError: entRes.ok ? null : entRes.error,
					sourceRawIdsError: rawIdsRes.ok ? null : rawIdsRes.error,
					metaJsonError: metaRes.ok ? null : metaRes.error,
				})
			}

			if (row.metaJson === null || row.metaJson === undefined) legacyNullMetaCount += 1
			const isLive = row.deletedAt === null && row.retiredAt === null
			if (isLive) {
				liveCount += 1
				if (row.sessionId) sessions.add(row.sessionId)
				if (row.status === 'error') errorCount += 1
				else if (row.status === 'fixed') fixedCount += 1
				else if (row.status === 'ok') okCount += 1
			}

			if (row.status === 'error') {
				errorRowsAudit.push({
					id: row.id,
					sessionId: shortHash(row.sessionId),
					ts: row.ts,
					taskHint: typeof row.taskHint === 'string' ? row.taskHint.slice(0, 80) : null,
					entities: entRes.ok ? entRes.value.filter((e) => typeof e === 'string').slice(0, 8) : [],
					sourceRawIds: rawIdsRes.ok ? rawIdsRes.value.filter((e) => typeof e === 'string') : [],
					live: isLive,
				})
			}
		}

		const report = {
			notice:
				'Local single-machine stats are for legacy-schema compatibility and qualitative bug discovery ONLY; do NOT use them to calibrate or freeze global thresholds.',
			dbPath,
			exists: true,
			schemaVersion: userVersion,
			columns,
			decodeErrors,
			decodeErrorDetails,
			rowCounts: {
				total: rows.length,
				live: liveCount,
				sessions: sessions.size,
				error: errorCount,
				fixed: fixedCount,
				ok: okCount,
			},
			legacyNullMetaCount,
			errorRowsAudit,
		}

		console.log(JSON.stringify(report, null, 2))
		if (decodeErrors > 0) process.exitCode = 1
	} finally {
		db.close()
	}
}

main()
