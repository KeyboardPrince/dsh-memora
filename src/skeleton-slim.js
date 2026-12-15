/**
 * 30-day skeleton slimming for AI long replies.
 *
 * Within the window everything is preserved. After it:
 * - never touch non-assistant rows (user words are permanent);
 * - never touch raws cited by an active `mem_fact.source_raw_ids` or by an
 *   undeleted `tool_digest.source_raw_ids` (and never touch digests themselves);
 * - only unload expired, unreferenced assistant replies whose text length is at
 *   least `minChars` (default 420): soft-delete them into the recycle bin and
 *   clear their `raw_chunk` rows, vector slots and graph mentions.
 *
 * Unlike `cleanExpiredRaws` (the explicit raw-keep tier), this is role-aware
 * and citation-aware. Preview with `dryRun: true` writes nothing.
 *
 * @module @local/dsh-memora/skeleton-slim
 */

import { DAY_MS } from './raw-keep.js'

/** Default window in days before an unreferenced AI long reply may be unloaded. */
export const DEFAULT_SKELETON_DAYS = 30

/** Default minimum text length (Unicode code points) for AI replies to qualify. */
export const DEFAULT_SKELETON_MIN_CHARS = 420

/**
 * Collect raw ids referenced by active facts or undeleted tool digests.
 *
 * @param db - open SQLite handle.
 * @returns Set of referenced raw ids.
 */
export function collectCitedRawIds(db) {
	const cited = new Set()
	if (!db || typeof db.prepare !== 'function') return cited
	const sql = `
		SELECT DISTINCT j.value AS rawId
		FROM mem_fact mf,
			json_each(CASE WHEN json_valid(mf.source_raw_ids) AND json_type(mf.source_raw_ids) = 'array' THEN mf.source_raw_ids ELSE '[]' END) j
		WHERE mf.valid_to IS NULL AND mf.source_raw_ids IS NOT NULL AND mf.source_raw_ids != '' AND mf.source_raw_ids != '[]' AND j.value IS NOT NULL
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

/**
 * Slim expired AI long replies into the recycle bin (or preview without writes).
 *
 * @param store - openStore handle.
 * @param options - `{ days = 30, now, minChars = 420, hard = false, dryRun = false }`.
 * @returns `{ mode, days, at, counts: { liveTotal, expiredAssistantLong,
 *   unloaded, keptUser, keptCited, keptFresh, shortKept }, unloadedIds, ... }`.
 */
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

	let statement
	try {
		statement = db.prepare(
			'SELECT id, role, ts, length(text) AS textLength FROM raw WHERE deleted_at IS NULL AND retired_at IS NULL',
		)
	} catch {
		statement = db.prepare('SELECT id, role, ts, length(text) AS textLength FROM raw WHERE deleted_at IS NULL')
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
		const expired = Number.isFinite(row.ts) && nowMs - row.ts >= days * DAY_MS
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
	let mentionsRemoved = 0
	if (candidates.length > 0) {
		if (typeof store.unloadRawsForSlim === 'function') {
			const result = store.unloadRawsForSlim(candidates, { at: nowMs, hard })
			unloadedIds = Array.isArray(result?.unloadedIds) ? result.unloadedIds : []
			chunksRemoved = Number(result?.chunksRemoved ?? 0)
			mentionsRemoved = Number(result?.mentionsRemoved ?? 0)
		} else {
			for (const id of candidates) {
				if (store.softDeleteRaw(id, nowMs)) {
					unloadedIds.push(id)
					try {
						chunksRemoved += Number(db.prepare('DELETE FROM raw_chunk WHERE raw_id = ?').run(id).changes ?? 0)
						mentionsRemoved += Number(
							db.prepare("DELETE FROM mem_mention WHERE ref_type = 'raw' AND ref_id = ?").run(id).changes ?? 0,
						)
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
		mentionsRemoved,
	}
}

/**
 * Preview helper: identical report to `slimExpiredAiRaws` with no writes.
 *
 * @param store - openStore handle.
 * @param options - `{ days?, now?, minChars? }`.
 * @returns preview report.
 */
export function previewExpiredAiRaws(store, options = {}) {
	return slimExpiredAiRaws(store, { ...options, dryRun: true })
}

export default slimExpiredAiRaws
