/** 30-day skeleton slimming for AI long replies. */

import { DAY_MS } from './raw-keep.js'
import { effectiveActivityTs } from './retrieve.js'

/** Default window in days before an unreferenced AI long reply may be unloaded. */
export const DEFAULT_SKELETON_DAYS = 30

/** Default minimum text length (Unicode code points) for AI replies to qualify. */
export const DEFAULT_SKELETON_MIN_CHARS = 420

/** Collect raw ids referenced by any existing fact (active or historical) or undeleted tool digest. */
export function collectCitedRawIds(db) {
	const cited = new Set()
	if (!db || typeof db.prepare !== 'function') return cited
	const sql = `
		SELECT DISTINCT j.value AS rawId
		FROM mem_fact mf,
			json_each(CASE WHEN json_valid(mf.source_raw_ids) AND json_type(mf.source_raw_ids) = 'array' THEN mf.source_raw_ids ELSE '[]' END) j
		WHERE mf.source_raw_ids IS NOT NULL AND mf.source_raw_ids != '' AND mf.source_raw_ids != '[]' AND j.value IS NOT NULL
		UNION
		SELECT DISTINCT j.value AS rawId
		FROM tool_digest td,
			json_each(CASE WHEN json_valid(td.source_raw_ids) AND json_type(td.source_raw_ids) = 'array' THEN td.source_raw_ids ELSE '[]' END) j
		WHERE td.deleted_at IS NULL AND td.source_raw_ids IS NOT NULL AND td.source_raw_ids != '' AND td.source_raw_ids != '[]' AND j.value IS NOT NULL
	`
	try {
		for (const row of db.prepare(sql).all()) {
			if (typeof row.rawId === 'string' && row.rawId !== '') cited.add(row.rawId)
		}
	} catch {
		// Older/mocked schemas may lack mem_fact or tool_digest; nothing is cited.
	}
	return cited
}

/** Slim expired AI long replies into the recycle bin (or preview without writes). */
export function slimExpiredAiRaws(store, options = {}) {
	const rawDays = options.days
	const days = Number.isFinite(rawDays) && rawDays >= 1 ? Math.floor(rawDays) : DEFAULT_SKELETON_DAYS
	const rawMinChars = options.minChars
	const minChars = Number.isFinite(rawMinChars) && rawMinChars >= 0 ? Math.floor(rawMinChars) : DEFAULT_SKELETON_MIN_CHARS
	const nowMs = Number.isFinite(options.now) ? options.now : Date.now()
	const dryRun = options.dryRun === true || options.preview === true
	const hard = options.hard === true
	const at = new Date(nowMs).toISOString()
	const db = store?.db
	if (!db || typeof db.prepare !== 'function') {
		throw new TypeError('slimExpiredAiRaws requires an open store with a database handle')
	}

	const cited = collectCitedRawIds(db)
	let liveTotal = 0
	let keptUser = 0
	let keptCited = 0
	let keptFresh = 0
	let shortKept = 0
	const candidates = []

	if (dryRun) {
		let statement
		try {
			statement = db.prepare(
				'SELECT id, role, ts, last_used_at AS lastUsedAt, length(text) AS textLength FROM raw WHERE deleted_at IS NULL AND retired_at IS NULL',
			)
		} catch {
			statement = db.prepare('SELECT id, role, ts, last_used_at AS lastUsedAt, length(text) AS textLength FROM raw WHERE deleted_at IS NULL')
		}
		for (const row of statement.iterate()) {
			liveTotal += 1
			if (row.role !== 'assistant') {
				keptUser += 1
				continue
			}
			if (cited.has(row.id)) {
				keptCited += 1
				continue
			}
			const expired = Number.isFinite(row.ts) && nowMs - effectiveActivityTs(row.ts, row.lastUsedAt) >= days * DAY_MS
			if (!expired) {
				keptFresh += 1
				continue
			}
			if (!(Number(row.textLength) >= minChars)) {
				shortKept += 1
				continue
			}
			candidates.push(row.id)
		}
	} else {
		// Push role and expiry cutoff into SQL so large DBs use indexes instead of scanning every live row in JS.
		const cutoff = nowMs - days * DAY_MS
		let statement
		try {
			statement = db.prepare(
				"SELECT id, ts, last_used_at AS lastUsedAt, length(text) AS textLength FROM raw WHERE deleted_at IS NULL AND retired_at IS NULL AND role = 'assistant' AND ts IS NOT NULL AND ts <= ? AND (last_used_at IS NULL OR last_used_at <= ?)",
			)
		} catch {
			statement = db.prepare(
				"SELECT id, ts, last_used_at AS lastUsedAt, length(text) AS textLength FROM raw WHERE deleted_at IS NULL AND role = 'assistant' AND ts IS NOT NULL AND ts <= ? AND (last_used_at IS NULL OR last_used_at <= ?)",
			)
		}
		for (const row of statement.iterate(cutoff, cutoff)) {
			if (cited.has(row.id)) {
				keptCited += 1
				continue
			}
			if (!(Number.isFinite(row.ts) && nowMs - effectiveActivityTs(row.ts, row.lastUsedAt) >= days * DAY_MS)) {
				continue
			}
			if (!(Number(row.textLength) >= minChars)) {
				shortKept += 1
				continue
			}
			candidates.push(row.id)
		}
	}

	const counts = {
		liveTotal,
		expiredAssistantLong: candidates.length,
		unloaded: 0,
		keptUser,
		keptCited,
		keptFresh,
		shortKept,
	}
	const mode = dryRun ? 'preview' : hard ? 'slim-hard' : 'slim'
	if (dryRun) {
		return {
			mode,
			days,
			at,
			counts,
			unloadedIds: [],
			wouldUnload: candidates.length,
			candidateIds: candidates,
		}
	}

	let unloadedIds = []
	let chunksRemoved = 0
	if (candidates.length > 0) {
		if (typeof store.unloadRawsForSlim === 'function') {
			const result = store.unloadRawsForSlim(candidates, { at: nowMs, hard })
			unloadedIds = Array.isArray(result?.unloadedIds) ? result.unloadedIds : []
			chunksRemoved = Number(result?.chunksRemoved ?? 0)
		} else {
			for (const id of candidates) {
				if (store.softDeleteRaw(id, nowMs)) {
					unloadedIds.push(id)
					try {
						chunksRemoved += Number(db.prepare('DELETE FROM raw_chunk WHERE raw_id = ?').run(id).changes ?? 0)
					} catch {
						// Best-effort on mocked stores.
					}
				}
			}
		}
	}
	counts.unloaded = unloadedIds.length
	return {
		mode,
		days,
		at,
		counts,
		unloadedIds,
		chunksRemoved,
	}
}

/** Preview helper: identical report to `slimExpiredAiRaws` with no writes. */
export function previewExpiredAiRaws(store, options = {}) {
	return slimExpiredAiRaws(store, { ...options, dryRun: true })
}

export default slimExpiredAiRaws
