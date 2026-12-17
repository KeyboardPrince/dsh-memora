/**
 * One-click undo snapshots for memory consolidation.
 *
 * Before consolidation writes a single byte, it records the exact pre-image of
 * every file it is about to create or modify (global/workspace MEMORY.md and
 * topic shards) under `$DSH_HOME/mind/snapshots/consolidate-*.json`.
 * Snapshots are written atomically and can be restored verbatim via
 * `undoConsolidation`, bypassing secret screening only for the already-existing
 * pre-image content so a later rule change never blocks an honest restore.
 *
 * @module dsh-memora/slim-snapshots
 */

import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'

import { atomicWriteFileStrict } from './atomic-write.js'
import { resetMuseFileCache, resolveMusePaths, writeMuseFile } from './muse-files.js'

const SNAPSHOT_DIR_NAME = 'snapshots'
const SNAPSHOT_FILE_RE = /^consolidate-(\d{1,20})-([a-z0-9]{4,32})\.json$/i
const SNAPSHOT_ID_RE = /^consolidate-\d{1,20}-[a-z0-9]{4,32}$/i
const DEFAULT_LIST_LIMIT = 20

function snapshotsDirFor(home) {
	return join(resolveMusePaths(home).root, SNAPSHOT_DIR_NAME)
}

function isWithin(parent, candidate) {
	return candidate === parent || candidate.startsWith(parent + sep)
}

/**
 * Create one atomic snapshot storing the original pre-image of every file that
 * the current consolidation pass is about to modify or create.
 *
 * @param home - harness home override.
 * @param files - array of `{ path, existed, content }` pre-images.
 * @param meta - optional extra metadata persisted alongside the pre-images.
 * @returns `{ snapshotId, path, createdAt, createdAtMs, count }`.
 */
export function createConsolidateSnapshot(home, files, meta = null) {
	if (!Array.isArray(files)) throw new TypeError('snapshot files must be an array')
	const snapshotsDir = snapshotsDirFor(home)
	mkdirSync(snapshotsDir, { recursive: true })
	const createdAtMs = Date.now()
	const snapshotId = 'consolidate-' + createdAtMs + '-' + randomBytes(4).toString('hex')
	const seen = new Set()
	const entries = []
	for (const file of files) {
		if (!file || typeof file.path !== 'string' || file.path.trim() === '') continue
		const resolvedPath = resolve(file.path)
		if (seen.has(resolvedPath)) continue
		seen.add(resolvedPath)
		entries.push({
			path: resolvedPath,
			existed: file.existed === true,
			content: typeof file.content === 'string' ? file.content : '',
		})
	}
	const payload = {
		version: 1,
		snapshotId,
		createdAt: new Date(createdAtMs).toISOString(),
		createdAtMs,
		files: entries,
	}
	if (meta && typeof meta === 'object') payload.meta = meta
	const snapshotPath = join(snapshotsDir, snapshotId + '.json')
	atomicWriteFileStrict(snapshotPath, JSON.stringify(payload, null, 2) + '\n', 'utf8')
	return { snapshotId, path: snapshotPath, createdAt: payload.createdAt, createdAtMs, count: entries.length }
}

/**
 * Restore every pre-image in a consolidation snapshot verbatim.
 *
 * Existing files are written back with secret screening disabled (the content
 * was already on disk before consolidation), while files that did not exist
 * before the consolidation (newly created topic shards) are removed.
 *
 * @param input - `{ home, snapshotId }`.
 * @returns `{ ok: true, restored, removed, snapshotId }` or `{ ok: false, error }`.
 */
export function undoConsolidation(input = {}) {
	const home = input?.home
	const snapshotId = input?.snapshotId
	if (typeof snapshotId !== 'string' || !SNAPSHOT_ID_RE.test(snapshotId)) {
		return { ok: false, error: '无效的快照标识。', code: 'invalid_snapshot_id' }
	}
	const snapshotsDir = resolve(snapshotsDirFor(home))
	const snapshotPath = resolve(snapshotsDir, snapshotId + '.json')
	if (dirname(snapshotPath) !== snapshotsDir || !isWithin(snapshotsDir, snapshotPath)) {
		return { ok: false, error: '无效的快照路径。', code: 'invalid_snapshot_id' }
	}
	if (!existsSync(snapshotPath)) {
		return { ok: false, error: '快照不存在。', code: 'snapshot_not_found' }
	}
	let payload
	try {
		payload = JSON.parse(readFileSync(snapshotPath, 'utf8'))
	} catch {
		return { ok: false, error: '快照文件损坏或无法读取。', code: 'snapshot_corrupt' }
	}
	if (!payload || typeof payload !== 'object' || !Array.isArray(payload.files)) {
		return { ok: false, error: '快照格式无效。', code: 'snapshot_corrupt' }
	}
	const mindRoot = resolve(resolveMusePaths(home).root)
	const entries = []
	for (const raw of payload.files) {
		if (!raw || typeof raw.path !== 'string' || raw.path.trim() === '' || typeof raw.existed !== 'boolean') {
			return { ok: false, error: '快照条目格式无效。', code: 'snapshot_corrupt' }
		}
		if (raw.existed && typeof raw.content !== 'string') {
			return { ok: false, error: '快照条目缺少原始内容。', code: 'snapshot_corrupt' }
		}
		const resolvedPath = resolve(raw.path)
		if (!isWithin(mindRoot, resolvedPath)) {
			return { ok: false, error: '快照包含越界文件路径。', code: 'invalid_snapshot_path' }
		}
		entries.push({
			path: resolvedPath,
			existed: raw.existed,
			content: typeof raw.content === 'string' ? raw.content : '',
		})
	}
	const restored = []
	const removed = []
	try {
		for (const entry of entries) {
			if (entry.existed) {
				const res = writeMuseFile(entry.path, entry.content, { checkSecret: false })
				if (!res.ok) {
					mkdirSync(dirname(entry.path), { recursive: true })
					atomicWriteFileStrict(entry.path, entry.content, 'utf8')
				}
				restored.push(entry.path)
			} else {
				rmSync(entry.path, { force: true })
				removed.push(entry.path)
				restored.push(entry.path)
			}
		}
	} catch (error) {
		resetMuseFileCache()
		return {
			ok: false,
			error: '恢复快照失败：' + String(error?.message ?? error),
			code: 'restore_failed',
			snapshotId,
			restored,
			removed,
		}
	}
	resetMuseFileCache()
	return { ok: true, restored, removed, snapshotId }
}

/**
 * List consolidation undo snapshots. Directory metadata is read for every
 * snapshot, then only the newest `limit` entries are opened for their compact
 * summary metadata.
 *
 * @param home - harness home override.
 * @param options - `{ limit? }`, default 20, newest first.
 * @returns array of `{ snapshotId, createdAt, createdAtMs, size, mtimeMs, path, summary }`.
 */
export function listConsolidateSnapshots(home, options = {}) {
	const rawLimit = Number(options?.limit)
	const limit = Number.isInteger(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 1000) : DEFAULT_LIST_LIMIT
	const snapshotsDir = snapshotsDirFor(home)
	let entries
	try {
		entries = readdirSync(snapshotsDir, { withFileTypes: true })
	} catch {
		return []
	}
	const rows = []
	for (const entry of entries) {
		if (!entry.isFile()) continue
		const match = SNAPSHOT_FILE_RE.exec(entry.name)
		if (!match) continue
		const snapshotId = entry.name.slice(0, -'.json'.length)
		const filePath = join(snapshotsDir, entry.name)
		let info
		try {
			info = statSync(filePath)
		} catch {
			continue
		}
		const parsedTs = Number(match[1])
		const createdAt = Number.isFinite(parsedTs) && parsedTs > 0 ? parsedTs : Math.floor(info.mtimeMs)
		rows.push({
			snapshotId,
			createdAt,
			createdAtMs: createdAt,
			size: info.size,
			mtimeMs: Math.floor(info.mtimeMs),
			path: filePath,
		})
	}
	rows.sort((a, b) => b.createdAt - a.createdAt || b.mtimeMs - a.mtimeMs || a.snapshotId.localeCompare(b.snapshotId))
	const selected = rows.slice(0, limit)
	for (const row of selected) {
		let summary = null
		try {
			const payload = JSON.parse(readFileSync(row.path, 'utf8'))
			const meta = payload && typeof payload.meta === 'object' && payload.meta !== null ? payload.meta : null
			if (meta !== null) {
				summary = {
					kind: typeof meta.kind === 'string' ? meta.kind : '',
					deduplicated: Number(meta.deduplicated) || 0,
					shardedTopics: Array.isArray(meta.shardedTopics) ? meta.shardedTopics.slice(0, 20) : [],
					factsSynced: Number(meta.factsSynced) || 0,
					fileCount: Array.isArray(payload.files) ? payload.files.length : 0,
				}
			}
		} catch {
			summary = null
		}
		row.summary = summary
	}
	return selected
}

export default { createConsolidateSnapshot, undoConsolidation, listConsolidateSnapshots }
