/** Bi-temporal structured fact ledger (`mem_fact`). */

import { randomBytes } from 'node:crypto'

import { ALL_SCOPE, PERSON_SCOPE_KEY, SCOPE_ALL, SCOPE_PERSON, SCOPE_PROJECT } from './scope.js'
import { buildSegmentedQuery, tokenizeForIndex } from './tokenize.js'
function mintFactId() {
	return 'f_' + randomBytes(6).toString('hex')
}

const EXPLICIT_ABS_DATE_RE = /\b20\d{2}[-/.]\d{1,2}(?:[-/.]\d{1,2})?\b|20\d{2}年\d{1,2}月/

function pad2(n) {
	return n < 10 ? '0' + n : String(n)
}

function fmtLocalYmd(d) {
	return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate())
}

function fmtLocalYm(d) {
	return d.getFullYear() + '-' + pad2(d.getMonth() + 1)
}

function weekRangeOf(baseDate, weekOffset) {
	const d = new Date(baseDate.getFullYear(), baseDate.getMonth(), baseDate.getDate())
	const day = d.getDay()
	const diffToMonday = day === 0 ? -6 : 1 - day
	d.setDate(d.getDate() + diffToMonday + weekOffset * 7)
	const start = fmtLocalYmd(d)
	d.setDate(d.getDate() + 6)
	const end = fmtLocalYmd(d)
	return start + '..' + end
}

/**
 * Derive a deterministic sidecar absolute date anchor for unambiguous relative
 * time words using ONLY the record's real source timestamp (`refTs`).
 * Returns `null` when the text already contains an explicit absolute date or
 * when no high-confidence relative time cue is present.
 */
export function extractRelativeDateAnchor(text, refTs) {
	if (typeof text !== 'string' || text.trim() === '' || !Number.isFinite(refTs) || refTs <= 0) return null
	if (EXPLICIT_ABS_DATE_RE.test(text)) return null
	const base = new Date(refTs)
	if (Number.isNaN(base.getTime())) return null

	const shiftDay = (delta) => {
		const d = new Date(base.getFullYear(), base.getMonth(), base.getDate() + delta)
		return fmtLocalYmd(d)
	}
	const shiftMonth = (delta) => {
		const d = new Date(base.getFullYear(), base.getMonth() + delta, 1)
		return fmtLocalYm(d)
	}

	if (text.includes('前天')) return shiftDay(-2)
	if (text.includes('昨天') || /\byesterday\b/i.test(text)) return shiftDay(-1)
	if (text.includes('今天') || /\btoday\b/i.test(text)) return shiftDay(0)
	if (text.includes('后天')) return shiftDay(2)
	if (text.includes('明天') || /\btomorrow\b/i.test(text)) return shiftDay(1)
	if (text.includes('上周') || /\blast\s+week\b/i.test(text)) return weekRangeOf(base, -1)
	if (text.includes('本周') || /\bthis\s+week\b/i.test(text)) return weekRangeOf(base, 0)
	if (text.includes('下周') || /\bnext\s+week\b/i.test(text)) return weekRangeOf(base, 1)
	if (text.includes('上月') || text.includes('上个月') || /\blast\s+month\b/i.test(text)) return shiftMonth(-1)
	if (text.includes('本月') || text.includes('这个月') || /\bthis\s+month\b/i.test(text)) return shiftMonth(0)
	if (text.includes('下月') || text.includes('下个月') || /\bnext\s+month\b/i.test(text)) return shiftMonth(1)
	return null
}

/** SQLite's `lower()` folds ASCII only, so an in-memory key must fold exactly as much. */
function asciiLower(value) {
	return String(value ?? '').replace(/[A-Z]/g, (char) => char.toLowerCase())
}


function inclusiveFactScope(scope, includePerson = false) {
	if (scope === undefined || scope === null) {
		return { sql: ' AND scope_kind = ? AND scope_key = ?', args: [SCOPE_PERSON, PERSON_SCOPE_KEY] }
	}
	if (scope.kind === SCOPE_ALL) return { sql: '', args: [] }
	if (scope.kind === SCOPE_PROJECT) {
		if (includePerson) {
			return {
				sql: ' AND ((scope_kind = ? AND scope_key = ?) OR scope_kind = ?)',
				args: [SCOPE_PROJECT, scope.key, SCOPE_PERSON],
			}
		}
		return { sql: ' AND scope_kind = ? AND scope_key = ?', args: [SCOPE_PROJECT, scope.key] }
	}
	if (scope.kind === SCOPE_PERSON) {
		return { sql: ' AND scope_kind = ? AND scope_key = ?', args: [SCOPE_PERSON, PERSON_SCOPE_KEY] }
	}
	return { sql: ' AND scope_kind = ? AND scope_key = ?', args: [SCOPE_PERSON, PERSON_SCOPE_KEY] }
}


/**
 * Create bi-temporal fact methods attached to one opened store.
 */
export function createGraphMethods({ prepare, now, inTransaction, assertNoSecret, tierFilter, onDeleteFactIds = null }) {
	// Detect schema v6 `mem_fact.origin` column once so both pre-merge v5 and v6 work seamlessly.
	const factTableCols = new Set(
		prepare('PRAGMA table_info(mem_fact)')
			.all()
			.map((col) => col.name),
	)
	const hasOriginCol = factTableCols.has('origin')
	const DEFAULT_COALESCE_WINDOW_MS = 10 * 60 * 1000
	const FACT_REVISION_KEY = 'mem_fact_revision'

	function bumpFactRevision() {
		const row = prepare('SELECT value FROM meta WHERE key = ?').get(FACT_REVISION_KEY)
		let next = 1n
		try {
			next = BigInt(String(row?.value ?? '0')) + 1n
		} catch {
			next = 1n
		}
		if (row === undefined) {
			prepare('INSERT INTO meta (key, value, updated_at) VALUES (?, ?, ?)').run(
				FACT_REVISION_KEY,
				String(next),
				now(),
			)
		} else {
			prepare('UPDATE meta SET value = ?, updated_at = ? WHERE key = ?').run(
				String(next),
				now(),
				FACT_REVISION_KEY,
			)
		}
	}

	function getFactRevision() {
		prepare('SELECT 1 FROM mem_fact LIMIT 1').get()
		return String(
			prepare('SELECT value FROM meta WHERE key = ?').get(FACT_REVISION_KEY)?.value ?? '0',
		)
	}

	/** Insert or evolve a bi-temporal structured fact (`mem_fact`). */
	function upsertFact(input) {
		const subject = typeof input?.subject === 'string' ? input.subject.trim() : ''
		const predicate = typeof input?.predicate === 'string' ? input.predicate.trim() : ''
		const object = typeof input?.object === 'string' ? input.object.trim() : ''
		if (subject === '' || predicate === '' || object === '') {
			throw new TypeError('upsertFact requires non-empty subject, predicate, and object')
		}
		const summary =
			typeof input.summary === 'string' && input.summary.trim() !== ''
				? input.summary.trim()
				: `${subject} · ${predicate}：${object}`
		assertNoSecret(summary)

		const scopeKind = input.scopeKind === SCOPE_PROJECT ? SCOPE_PROJECT : SCOPE_PERSON
		const scopeKey = scopeKind === SCOPE_PROJECT ? String(input.scopeKey ?? '') : PERSON_SCOPE_KEY
		const eventTs = Number.isFinite(input.eventTs) ? input.eventTs : now()
		const sourceRawIds = Array.isArray(input.sourceRawIds) ? input.sourceRawIds.filter((s) => typeof s === 'string' && s !== '') : []
		const confidence = Number.isFinite(input.confidence) ? input.confidence : 0.9
		const pinned = input.pinned === true || input.pinned === 1 ? 1 : 0
		const origin = typeof input.origin === 'string' && input.origin.trim() !== '' ? input.origin.trim() : 'doc'
		const coalesceWindowMs =
			input.forceVersion === true
				? 0
				: Number.isFinite(input.coalesceWindowMs)
					? Math.max(0, input.coalesceWindowMs)
					: input.coalesce === true
						? DEFAULT_COALESCE_WINDOW_MS
						: 0

		return inTransaction(() => {
			const existing = prepare(
				'SELECT rowid, id, object, summary, event_ts AS eventTs, valid_from AS validFrom, source_raw_ids AS sourceRawIds, confidence, pinned' +
					(hasOriginCol ? ', origin' : '') +
					' FROM mem_fact' +
					' WHERE scope_kind = ? AND scope_key = ? AND lower(subject) = lower(?) AND lower(predicate) = lower(?) AND valid_to IS NULL' +
					' ORDER BY valid_from DESC LIMIT 1',
			).get(scopeKind, scopeKey, subject, predicate)

			const mergeSources = (prevJson) => {
				let merged = sourceRawIds
				try {
					const prev = JSON.parse(prevJson ?? '[]')
					if (Array.isArray(prev)) merged = [...new Set([...prev, ...sourceRawIds])]
				} catch {
					// Keep new sources.
				}
				return merged
			}

			if (existing && existing.object.trim().toLowerCase() === object.toLowerCase()) {
				const mergedSources = mergeSources(existing.sourceRawIds)
				const nextConfidence = Math.max(Number(existing.confidence ?? 0), confidence)
				const nextPinned = Math.max(Number(existing.pinned ?? 0), pinned)
				const sourcesChanged = JSON.stringify(mergedSources) !== String(existing.sourceRawIds ?? '[]')
				const changed =
					sourcesChanged ||
					nextConfidence !== Number(existing.confidence ?? 0) ||
					nextPinned !== Number(existing.pinned ?? 0)
				if (changed) {
					prepare('UPDATE mem_fact SET source_raw_ids = ?, confidence = ?, pinned = ? WHERE id = ?').run(
						JSON.stringify(mergedSources),
						nextConfidence,
						nextPinned,
						existing.id,
					)
					bumpFactRevision()
				}
				return { id: existing.id, supersededId: null, unchanged: true, coalesced: false }
			}

			if (
				existing &&
				coalesceWindowMs > 0 &&
				Math.abs(eventTs - Number(existing.eventTs ?? existing.validFrom ?? 0)) <= coalesceWindowMs
			) {
				const mergedSources = mergeSources(existing.sourceRawIds)
				const nextOriginSql = hasOriginCol
					? ", origin = CASE WHEN origin = 'manual' THEN 'manual' ELSE ? END"
					: ''
				const nextOriginArgs = hasOriginCol ? [origin] : []
				prepare(
					'UPDATE mem_fact SET object = ?, summary = ?, event_ts = MAX(event_ts, ?), source_raw_ids = ?, confidence = MAX(confidence, ?), pinned = MAX(pinned, ?)' +
						nextOriginSql +
						' WHERE id = ?',
				).run(object, summary, eventTs, JSON.stringify(mergedSources), confidence, pinned, ...nextOriginArgs, existing.id)

				const rowid = Number(existing.rowid)
				prepare('DELETE FROM mem_fact_fts WHERE rowid = ?').run(rowid)
				const tokens = tokenizeForIndex(`${subject} ${predicate} ${object} ${summary}`)
				if (tokens !== '') {
					prepare('INSERT INTO mem_fact_fts (rowid, tokens) VALUES (?, ?)').run(rowid, tokens)
				}
				bumpFactRevision()
				return { id: existing.id, supersededId: null, unchanged: false, coalesced: true }
			}

			let supersededId = null
			if (existing) {
				supersededId = existing.id
				prepare('UPDATE mem_fact SET valid_to = ? WHERE id = ? AND valid_to IS NULL').run(eventTs, existing.id)
			}

			const id = input.id ?? mintFactId()
			const info = hasOriginCol
				? prepare(
						`INSERT INTO mem_fact (
							id, scope_kind, scope_key, subject, predicate, object, summary,
							event_ts, valid_from, valid_to, supersedes_id, source_raw_ids,
							confidence, pinned, origin, hit_count, last_hit_at
						) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, 0, NULL)`,
					).run(
						id,
						scopeKind,
						scopeKey,
						subject,
						predicate,
						object,
						summary,
						eventTs,
						eventTs,
						supersededId,
						JSON.stringify(sourceRawIds),
						confidence,
						pinned,
						origin,
					)
				: prepare(
						`INSERT INTO mem_fact (
							id, scope_kind, scope_key, subject, predicate, object, summary,
							event_ts, valid_from, valid_to, supersedes_id, source_raw_ids,
							confidence, pinned, hit_count, last_hit_at
						) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, 0, NULL)`,
					).run(
						id,
						scopeKind,
						scopeKey,
						subject,
						predicate,
						object,
						summary,
						eventTs,
						eventTs,
						supersededId,
						JSON.stringify(sourceRawIds),
						confidence,
						pinned,
					)

			const tokens = tokenizeForIndex(`${subject} ${predicate} ${object} ${summary}`)
			if (tokens !== '') {
				prepare('INSERT INTO mem_fact_fts (rowid, tokens) VALUES (?, ?)').run(Number(info.lastInsertRowid), tokens)
			}


			bumpFactRevision()
			return { id, supersededId, unchanged: false, coalesced: false }
		})
	}

	function decodeFact(row) {
		let sourceRawIds = []
		try {
			const p = JSON.parse(row.sourceRawIds ?? '[]')
			if (Array.isArray(p)) sourceRawIds = p
		} catch {
			sourceRawIds = []
		}
		const anchorTs = Number.isFinite(row.eventTs) && row.eventTs > 0 ? row.eventTs : row.validFrom
		const dateAnchor = extractRelativeDateAnchor(row.summary || row.object, anchorTs)
		return {
			id: row.id,
			scopeKind: row.scopeKind,
			scopeKey: row.scopeKey,
			subject: row.subject,
			predicate: row.predicate,
			object: row.object,
			summary: row.summary,
			eventTs: row.eventTs,
			validFrom: row.validFrom,
			validTo: row.validTo ?? null,
			active: row.validTo === null || row.validTo === undefined,
			supersedesId: row.supersedesId ?? null,
			sourceRawIds,
			confidence: row.confidence,
			pinned: row.pinned === 1,
			origin: typeof row.origin === 'string' && row.origin !== '' ? row.origin : 'doc',
			bm25Score: Number.isFinite(row.score) ? Math.max(0, Number(row.score)) : null,
			...(dateAnchor ? { dateAnchor } : {}),
		}
	}

	const FACT_COLS =
		'mf.id, mf.scope_kind AS scopeKind, mf.scope_key AS scopeKey, mf.subject, mf.predicate, mf.object, mf.summary, mf.event_ts AS eventTs, mf.valid_from AS validFrom, mf.valid_to AS validTo, mf.supersedes_id AS supersedesId, mf.source_raw_ids AS sourceRawIds, mf.confidence, mf.pinned' +
		(hasOriginCol ? ', mf.origin' : '')

	/**
	 * Retract (mark superseded) an active fact by setting `valid_to = ts ?? now()`.
	 */
	function retractFact(id, ts) {
		if (typeof id !== 'string' || id === '') return null
		const stamp = Number.isFinite(ts) ? ts : now()
		const info = prepare('UPDATE mem_fact SET valid_to = ? WHERE id = ? AND valid_to IS NULL').run(stamp, id)
		if (Number(info.changes ?? 0) === 0) return null
		bumpFactRevision()
		const row = prepare('SELECT ' + FACT_COLS + ' FROM mem_fact mf WHERE mf.id = ?').get(id)
		return row ? decodeFact(row) : null
	}

	/** Restore a superseded fact (`valid_to = NULL`) if no other active row conflicts on `(scope_kind, scope_key, lower(subject), lower(predicate))`. */
	function restoreFact(id) {
		if (typeof id !== 'string' || id === '') return null
		return inTransaction(() => {
			const row = prepare('SELECT ' + FACT_COLS + ' FROM mem_fact mf WHERE mf.id = ?').get(id)
			if (!row) return null
			if (row.validTo === null || row.validTo === undefined) return decodeFact(row)
			const conflict = prepare(
				'SELECT id FROM mem_fact WHERE scope_kind = ? AND scope_key = ? AND lower(subject) = lower(?) AND lower(predicate) = lower(?) AND valid_to IS NULL AND id != ? LIMIT 1',
			).get(row.scopeKind, row.scopeKey, row.subject, row.predicate, id)
			if (conflict) return null
			prepare('UPDATE mem_fact SET valid_to = NULL WHERE id = ? AND valid_to IS NOT NULL').run(id)
			bumpFactRevision()
			const restored = prepare('SELECT ' + FACT_COLS + ' FROM mem_fact mf WHERE mf.id = ?').get(id)
			return restored ? decodeFact(restored) : null
		})
	}

	/** Atomically synchronize a document's current extracted facts into `mem_fact`. */
	function syncDocumentFacts(options = {}) {
		const scopeKind = options.scopeKind === SCOPE_PROJECT ? SCOPE_PROJECT : SCOPE_PERSON
		const scopeKey = scopeKind === SCOPE_PROJECT ? String(options.scopeKey ?? '') : PERSON_SCOPE_KEY
		const eventTs = Number.isFinite(options.eventTs) ? options.eventTs : now()
		const coalesceWindowMs = Number.isFinite(options.coalesceWindowMs)
			? Math.max(0, options.coalesceWindowMs)
			: DEFAULT_COALESCE_WINDOW_MS
		const sourceRawIds = Array.isArray(options.sourceRawIds)
			? options.sourceRawIds.filter((s) => typeof s === 'string' && s !== '')
			: []

		const deduped = new Map()
		if (Array.isArray(options.facts)) {
			for (const item of options.facts) {
				const subject = typeof item?.subject === 'string' ? item.subject.trim() : ''
				const predicate = typeof item?.predicate === 'string' ? item.predicate.trim() : ''
				const object = typeof item?.object === 'string' ? item.object.trim() : ''
				if (subject === '' || predicate === '' || object === '') continue
				const key = `${asciiLower(subject)}\0${asciiLower(predicate)}`
				deduped.set(key, {
					subject,
					predicate,
					object,
					summary: typeof item?.summary === 'string' ? item.summary.trim() : undefined,
					pinned: item?.pinned === true || item?.pinned === 1,
				})
			}
		}

		const subjectFilter =
			Array.isArray(options.subjects) && options.subjects.length > 0
				? new Set(options.subjects.map((s) => asciiLower(String(s ?? '').trim())).filter(Boolean))
				: null

		return inTransaction(() => {
			let upserted = 0
			let unchanged = 0
			let coalesced = 0
			let retired = 0
			const ids = []
			const idByKey = Object.create(null)

			for (const [key, fact] of deduped.entries()) {
				const res = upsertFact({
					scopeKind,
					scopeKey,
					subject: fact.subject,
					predicate: fact.predicate,
					object: fact.object,
					summary: fact.summary,
					pinned: fact.pinned,
					origin: 'doc',
					sourceRawIds,
					eventTs,
					coalesceWindowMs,
				})
				ids.push(res.id)
				idByKey[key] = res.id
				if (res.unchanged) unchanged += 1
				else if (res.coalesced) coalesced += 1
				else upserted += 1
			}

			const activeRows = prepare(
				'SELECT id, subject, predicate, pinned' +
					(hasOriginCol ? ', origin' : '') +
					' FROM mem_fact WHERE scope_kind = ? AND scope_key = ? AND valid_to IS NULL',
			).all(scopeKind, scopeKey)

			const retireStmt = prepare('UPDATE mem_fact SET valid_to = ? WHERE id = ? AND valid_to IS NULL')
			for (const row of activeRows) {
				if (row.pinned === 1) continue
				if (hasOriginCol && row.origin === 'manual') continue
				if (subjectFilter !== null && !subjectFilter.has(asciiLower(row.subject))) continue
				const key = `${asciiLower(row.subject)}\0${asciiLower(row.predicate)}`
				if (!deduped.has(key)) {
					const info = retireStmt.run(eventTs, row.id)
					retired += Number(info.changes ?? 0)
				}
			}

			if (retired > 0) bumpFactRevision()
			return { upserted, unchanged, coalesced, retired, ids, idByKey }
		})
	}

	/** Search bi-temporal facts. */
	function searchFacts(options = {}) {
		const parsed = buildSegmentedQuery(options.query)
		if (parsed === null) return []
		const includePerson = options.includePerson === true
		const tier = inclusiveFactScope(options.scope, includePerson)
		const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : 6

		let timeSql = ''
		const timeArgs = []
		if (Number.isFinite(options.atTs)) {
			timeSql = ' AND mf.valid_from <= ? AND (mf.valid_to IS NULL OR mf.valid_to > ?)'
			timeArgs.push(options.atTs, options.atTs)
		} else if (options.includeHistory !== true) {
			timeSql = ' AND mf.valid_to IS NULL'
		}

		const projectRankSql =
			includePerson && options.scope?.kind === SCOPE_PROJECT
				? " (CASE WHEN mf.scope_kind = 'project' THEN 0 ELSE 1 END) ASC,"
				: ''

		const sql =
			'SELECT ' +
			FACT_COLS +
			', -bm25(mem_fact_fts) AS score' +
			' FROM mem_fact_fts JOIN mem_fact mf ON mf.rowid = mem_fact_fts.rowid' +
			' WHERE mem_fact_fts MATCH ?' +
			tier.sql.replaceAll('scope_', 'mf.scope_') +
			timeSql +
			' ORDER BY mf.pinned DESC,' +
			projectRankSql +
			' score DESC, mf.valid_from DESC LIMIT ?'

		const andHits = prepare(sql).all(parsed.andMatch, ...tier.args, ...timeArgs, limit).map(decodeFact)
		if (parsed.orMatch === null || andHits.length >= limit) return andHits
		const seen = new Set(andHits.map((r) => r.id))
		const orHits = prepare(sql).all(parsed.orMatch, ...tier.args, ...timeArgs, limit).map(decodeFact)
		for (const row of orHits) {
			if (seen.has(row.id)) continue
			seen.add(row.id)
			andHits.push(row)
			if (andHits.length >= limit) break
		}
		return andHits
	}

	/**
	 * Retrieve the complete chronological evolution chain for one `(subject, predicate)`.
	 */
	function getFactHistory(options = {}) {
		const subject = typeof options.subject === 'string' ? options.subject.trim() : ''
		if (subject === '') return []
		const predicate = typeof options.predicate === 'string' ? options.predicate.trim() : ''
		const tier = tierFilter(options.scope)
		const args = [subject]
		let predSql = ''
		if (predicate !== '') {
			predSql = ' AND lower(mf.predicate) = lower(?)'
			args.push(predicate)
		}
		const sql =
			'SELECT ' +
			FACT_COLS +
			' FROM mem_fact mf WHERE lower(mf.subject) = lower(?)' +
			predSql +
			tier.sql.replaceAll('scope_', 'mf.scope_') +
			' ORDER BY mf.valid_from ASC, mf.rowid ASC'
		return prepare(sql).all(...args, ...tier.args).map(decodeFact)
	}

	/** Paginate or search bi-temporal facts for the workbench Timeline view. */
	function listFacts(options = {}) {
		const query = typeof options.query === 'string' ? options.query.trim() : ''
		const status = options.status === 'superseded' || options.status === 'all' ? options.status : 'active'
		const grouped = options.grouped === true && status === 'all'
		const tier = tierFilter(options.scope)
		const tierSql = tier.sql.replaceAll('scope_', 'mf.scope_')
		const limit = Number.isInteger(options.limit) && options.limit > 0 ? Math.min(options.limit, 200) : 50
		const offset = Number.isInteger(options.offset) && options.offset >= 0 ? options.offset : 0

		const countRow = prepare(
			'SELECT ' +
				'SUM(CASE WHEN mf.valid_to IS NULL THEN 1 ELSE 0 END) AS activeCount, ' +
				'SUM(CASE WHEN mf.valid_to IS NOT NULL THEN 1 ELSE 0 END) AS supersededCount, ' +
				'COUNT(*) AS allCount ' +
				'FROM mem_fact mf WHERE 1=1' +
				tierSql,
		).get(...tier.args)
		const counts = {
			active: Number(countRow?.activeCount ?? 0),
			superseded: Number(countRow?.supersededCount ?? 0),
			all: Number(countRow?.allCount ?? 0),
		}

		const attachVersionCounts = (rows) => {
			if (rows.length === 0) return rows
			const rawSubjects = [...new Set(rows.map((row) => String(row.subject ?? '')))]
			const counted = prepare(
				'SELECT scope_kind AS scopeKind, scope_key AS scopeKey, lower(subject) AS subj, lower(predicate) AS pred, COUNT(*) AS c' +
					' FROM mem_fact WHERE lower(subject) IN (SELECT lower(value) FROM json_each(?))' +
					' GROUP BY scope_kind, scope_key, lower(subject), lower(predicate)',
			).all(JSON.stringify(rawSubjects))
			const versionMap = new Map()
			for (const row of counted) {
				versionMap.set(`${row.scopeKind}\0${row.scopeKey}\0${row.subj}\0${row.pred}`, Number(row.c ?? 1))
			}
			return rows.map((row) => ({
				...row,
				versionCount:
					versionMap.get(`${row.scopeKind}\0${row.scopeKey}\0${asciiLower(row.subject)}\0${asciiLower(row.predicate)}`) ?? 1,
			}))
		}

		const groupFactRows = (rows) => {
			const bestByTopic = new Map()
			for (const row of rows) {
				const key = `${row.scopeKind}\0${row.scopeKey}\0${asciiLower(row.subject)}\0${asciiLower(row.predicate)}`
				const prev = bestByTopic.get(key)
				if (prev === undefined) {
					bestByTopic.set(key, row)
					continue
				}
				if (!prev.active && row.active) {
					bestByTopic.set(key, row)
				} else if (prev.active === row.active && Number(row.validFrom ?? 0) > Number(prev.validFrom ?? 0)) {
					bestByTopic.set(key, row)
				}
			}
			return [...bestByTopic.values()]
		}

		if (query !== '') {
			const pool = Math.min(Math.max(offset + limit, 80), 400)
			const matched = searchFacts({
				query,
				scope: options.scope ?? ALL_SCOPE,
				includeHistory: status !== 'active',
				limit: pool,
			})
			let filtered =
				status === 'superseded'
					? matched.filter((r) => !r.active)
					: status === 'active'
						? matched.filter((r) => r.active)
						: matched
			if (grouped) filtered = groupFactRows(filtered)
			return {
				rows: attachVersionCounts(filtered.slice(offset, offset + limit)),
				total: filtered.length,
				counts,
			}
		}

		if (grouped) {
			const groupedTotalRow = prepare(
				'SELECT COUNT(*) AS c FROM (SELECT 1 FROM mem_fact mf WHERE 1=1' +
					tierSql +
					' GROUP BY mf.scope_kind, mf.scope_key, lower(mf.subject), lower(mf.predicate))',
			).get(...tier.args)
			const total = Number(groupedTotalRow?.c ?? 0)
			const groupedSql =
				'SELECT id, scopeKind, scopeKey, subject, predicate, object, summary, eventTs, validFrom, validTo, supersedesId, sourceRawIds, confidence, pinned' +
				(hasOriginCol ? ', origin' : '') +
				' FROM (SELECT ' +
				FACT_COLS +
				', mf.rowid AS _rowid, ROW_NUMBER() OVER (' +
				'PARTITION BY mf.scope_kind, mf.scope_key, lower(mf.subject), lower(mf.predicate) ' +
				'ORDER BY (CASE WHEN mf.valid_to IS NULL THEN 0 ELSE 1 END) ASC, mf.valid_from DESC, mf.rowid DESC' +
				') AS _rn FROM mem_fact mf WHERE 1=1' +
				tierSql +
				') WHERE _rn = 1 ORDER BY pinned DESC, validFrom DESC, _rowid DESC LIMIT ? OFFSET ?'
			const rows = prepare(groupedSql)
				.all(...tier.args, limit, offset)
				.map(decodeFact)
			return { rows: attachVersionCounts(rows), total, counts }
		}

		const statusSql =
			status === 'active'
				? ' AND mf.valid_to IS NULL'
				: status === 'superseded'
					? ' AND mf.valid_to IS NOT NULL'
					: ''
		const rows = prepare(
			'SELECT ' +
				FACT_COLS +
				' FROM mem_fact mf WHERE 1=1' +
				tierSql +
				statusSql +
				' ORDER BY mf.pinned DESC, mf.valid_from DESC, mf.rowid DESC LIMIT ? OFFSET ?',
		)
			.all(...tier.args, limit, offset)
			.map(decodeFact)
		const total = status === 'active' ? counts.active : status === 'superseded' ? counts.superseded : counts.all
		return { rows: attachVersionCounts(rows), total, counts }
	}

	/** Exact, snapshot-friendly Timeline page. */
	function listFactsTimeline(options = {}) {
		const query = typeof options.query === 'string' ? options.query.trim() : ''
		const status = options.status === 'superseded' || options.status === 'all' ? options.status : 'active'
		const grouped = options.grouped === true && status === 'all'
		const tier = tierFilter(options.scope)
		const limit = Number.isInteger(options.limit) && options.limit > 0 ? Math.min(options.limit, 200) : 50
		const offset = Number.isInteger(options.offset) && options.offset >= 0 ? options.offset : 0
		const month =
			typeof options.month === 'string' && /^\d{4}-(?:0[1-9]|1[0-2])$/.test(options.month)
				? options.month
				: null
		const since = Number.isFinite(options.since) ? Number(options.since) : null
		const until = Number.isFinite(options.until) ? Number(options.until) : null
		const onlyChanged = options.onlyChanged === true
		const cursor = options.cursor && typeof options.cursor === 'object' ? options.cursor : null
		const parsed = query !== '' ? buildSegmentedQuery(query) : null
		if (query !== '' && parsed === null) {
			return {
				rows: [],
				total: 0,
				counts: { active: 0, superseded: 0, all: 0 },
				months: [],
				hasMore: false,
				nextCursor: null,
			}
		}

		const ctes = [
			`fact_versions AS (
				SELECT mf.id, mf.scope_kind, mf.scope_key, mf.subject, mf.predicate,
					mf.object, mf.valid_from, mf.rowid AS _versionRowid,
					CASE WHEN mf.object = LAG(mf.object) OVER (
						PARTITION BY mf.scope_kind, mf.scope_key, lower(mf.subject), lower(mf.predicate)
						ORDER BY mf.valid_from ASC, mf.rowid ASC
					) THEN 0 ELSE 1 END AS _change
				FROM mem_fact mf
			)`,
			`effective_versions AS (
				SELECT fv.id, fv.scope_kind, fv.scope_key, fv.subject, fv.predicate,
					fv.object, fv.valid_from, fv._versionRowid,
					SUM(fv._change) OVER (
						PARTITION BY fv.scope_kind, fv.scope_key, lower(fv.subject), lower(fv.predicate)
						ORDER BY fv.valid_from ASC, fv._versionRowid ASC
					) AS effectiveVersion
				FROM fact_versions fv
			)`,
		]
		const queryArgs = []
		if (query !== '') {
			ctes.push(
				`and_hits AS (
					SELECT mf.id AS id, -bm25(mem_fact_fts) AS score
					FROM mem_fact_fts JOIN mem_fact mf ON mf.rowid = mem_fact_fts.rowid
					WHERE mem_fact_fts MATCH ?
				)`,
			)
			queryArgs.push(parsed.andMatch)
			if (parsed.quorumMatch !== null) {
				ctes.push(
					`quorum_hits AS (
						SELECT mf.id AS id, -bm25(mem_fact_fts) AS score
						FROM mem_fact_fts JOIN mem_fact mf ON mf.rowid = mem_fact_fts.rowid
						WHERE mem_fact_fts MATCH ?
							AND NOT EXISTS (SELECT 1 FROM and_hits a WHERE a.id = mf.id)
					)`,
				)
				queryArgs.push(parsed.quorumMatch)
			}
			if (parsed.orMatch !== null) {
				const noQuorum = parsed.quorumMatch !== null
					? ' AND NOT EXISTS (SELECT 1 FROM quorum_hits q WHERE q.id = mf.id)'
					: ''
				ctes.push(
					`or_hits AS (
						SELECT mf.id AS id, -bm25(mem_fact_fts) AS score
						FROM mem_fact_fts JOIN mem_fact mf ON mf.rowid = mem_fact_fts.rowid
						WHERE mem_fact_fts MATCH ?
							AND NOT EXISTS (SELECT 1 FROM and_hits a WHERE a.id = mf.id)
							${noQuorum}
					)`,
				)
				queryArgs.push(parsed.orMatch)
			}
			const branches = [`SELECT id, score, 0 AS tier FROM and_hits`]
			if (parsed.quorumMatch !== null) branches.push(`SELECT id, score, 1 AS tier FROM quorum_hits`)
			if (parsed.orMatch !== null) branches.push(`SELECT id, score, 2 AS tier FROM or_hits`)
			ctes.push(`matched AS (${branches.join(' UNION ALL ')})`)
		} else {
			ctes.push('matched AS (SELECT id, 0.0 AS score, 0 AS tier FROM mem_fact)')
		}

		const scopeSql = tier.sql.replaceAll('scope_', 'mf.scope_')
		const changedSql = onlyChanged ? ' AND ev.effectiveVersion > 1' : ''
		ctes.push(
			`candidates AS (
				SELECT ${FACT_COLS}, mf.rowid AS _rowid,
					ev.effectiveVersion AS versionCount,
					matched.score AS _score, matched.tier AS _tier,
					CASE WHEN mf.valid_to IS NULL THEN 1 ELSE 0 END AS _activeFlag
				FROM matched
				JOIN mem_fact mf ON mf.id = matched.id
				JOIN effective_versions ev ON ev.id = mf.id
				WHERE 1 = 1${scopeSql}${changedSql}
			)`,
		)
		const statusSql =
			status === 'active'
				? ' AND _activeFlag = 1'
				: status === 'superseded'
					? ' AND _activeFlag = 0'
					: ''
		ctes.push(
			`status_filtered AS (SELECT * FROM candidates WHERE 1 = 1${statusSql})`,
			`ranked AS (
				SELECT *,
					ROW_NUMBER() OVER (
						PARTITION BY scopeKind, scopeKey, lower(subject), lower(predicate)
						ORDER BY _activeFlag DESC, validFrom DESC, _rowid DESC
					) AS _rn
				FROM status_filtered
			)`,
			`filtered_no_month AS (SELECT * FROM ranked WHERE 1 = 1${grouped ? ' AND _rn = 1' : ''})`,
		)

		const baseSql = 'WITH ' + ctes.join(',\n')
		const baseArgs = [...queryArgs, ...tier.args]
		const monthSql = (alias) =>
			`strftime('%Y-%m', ${alias}.validFrom / 1000.0, 'unixepoch', 'localtime')`
		let timeClause = ''
		const timeArgs = []
		if (month !== null) {
			timeClause += ` AND ${monthSql('c')} = ?`
			timeArgs.push(month)
		}
		if (since !== null) {
			timeClause += ' AND c.validFrom >= ?'
			timeArgs.push(since)
		}
		if (until !== null) {
			timeClause += ' AND c.validFrom <= ?'
			timeArgs.push(until)
		}

		let cursorSql = ''
		const cursorArgs = []
		if (cursor !== null) {
			const p = cursor.pinned === true || cursor.pinned === 1 ? 1 : 0
			const validFrom = Number(cursor.validFrom)
			const id = typeof cursor.id === 'string' ? cursor.id : ''
			if (!Number.isFinite(validFrom) || id === '') return listFactsTimeline({ ...options, cursor: null, offset: 0 })
			if (query === '') {
				cursorSql =
					' AND (c.pinned < ? OR (c.pinned = ? AND (c.validFrom < ? OR (c.validFrom = ? AND c.id < ?))))'
				cursorArgs.push(p, p, validFrom, validFrom, id)
			} else {
				const score = Number(cursor.score)
				const tierValue = Number.isInteger(cursor.tier) ? cursor.tier : 0
				if (!Number.isFinite(score)) return listFactsTimeline({ ...options, cursor: null, offset: 0 })
				cursorSql =
					' AND (c.pinned < ? OR (c.pinned = ? AND (c._tier > ? OR (c._tier = ? AND (c._score < ? OR (c._score = ? AND (c.validFrom < ? OR (c.validFrom = ? AND c.id < ?))))))))'
				cursorArgs.push(p, p, tierValue, tierValue, score, score, validFrom, validFrom, id)
			}
		}

		const orderSql =
			'c.pinned DESC,' +
			(query !== '' ? ' c._tier ASC, c._score DESC,' : '') +
			' c.validFrom DESC, c.id DESC'
		const pageArgs = [...baseArgs, ...timeArgs, ...cursorArgs, limit + 1]
		const offsetSql = cursor === null && offset > 0 ? ' OFFSET ?' : ''
		if (offsetSql !== '') pageArgs.push(offset)
		const raw = prepare(
			baseSql +
				' SELECT c.* FROM filtered_no_month c' +
				' WHERE 1 = 1' +
				timeClause +
				cursorSql +
				' ORDER BY ' +
				orderSql +
				' LIMIT ?' +
				offsetSql,
		).all(...pageArgs)
		const hasMore = raw.length > limit
		const pageRaw = raw.slice(0, limit)
		const total = Number(
			prepare(
				baseSql +
					' SELECT COUNT(*) AS total FROM filtered_no_month c WHERE 1 = 1' +
					timeClause,
			).get(...baseArgs, ...timeArgs)?.total ?? 0,
		)
		const rows = pageRaw.map((row) => ({
			...decodeFact(row),
			versionCount: Math.max(1, Number(row.versionCount) || 1),
		}))

		const countRow = prepare(
			baseSql +
				` SELECT COALESCE(SUM(c._activeFlag), 0) AS activeCount,
					COALESCE(SUM(CASE WHEN c._activeFlag = 0 THEN 1 ELSE 0 END), 0) AS supersededCount,
					COUNT(*) AS allCount FROM candidates c WHERE 1 = 1` +
				timeClause,
		).get(...baseArgs, ...timeArgs)
		const months = prepare(
			baseSql +
				` SELECT DISTINCT ${monthSql('c')} AS month
					FROM filtered_no_month c
					WHERE c.validFrom IS NOT NULL AND ${monthSql('c')} IS NOT NULL
					ORDER BY month DESC`,
		)
			.all(...baseArgs)
			.map((row) => row.month)
			.filter((value) => typeof value === 'string' && value !== '')

		const cursorRow = hasMore ? pageRaw[pageRaw.length - 1] : null
		return {
			rows,
			total,
			counts: {
				active: Number(countRow?.activeCount ?? 0),
				superseded: Number(countRow?.supersededCount ?? 0),
				all: Number(countRow?.allCount ?? 0),
			},
			months,
			hasMore,
			nextCursor: cursorRow
				? {
						pinned: Number(cursorRow.pinned) === 1,
						tier: Number(cursorRow._tier) || 0,
						score: Number(cursorRow._score) || 0,
						validFrom: Number(cursorRow.validFrom),
						id: cursorRow.id,
					}
				: null,
		}
	}

	/**
	 * Toggle `pinned` on a bi-temporal fact row.
	 */
	function pinFact(id, pinned) {
		if (typeof id !== 'string' || id === '') return null
		const flag = pinned === true || pinned === 1 ? 1 : 0
		const info = prepare('UPDATE mem_fact SET pinned = ? WHERE id = ?').run(flag, id)
		if (Number(info.changes ?? 0) === 0) return null
		bumpFactRevision()
		const row = prepare('SELECT ' + FACT_COLS + ' FROM mem_fact mf WHERE mf.id = ?').get(id)
		return row ? decodeFact(row) : null
	}

	/**
	 * Fast summary counts for the fact ledger.
	 */
	function getGraphSummary() {
		const f = prepare(
			'SELECT SUM(CASE WHEN valid_to IS NULL THEN 1 ELSE 0 END) AS activeFacts, SUM(CASE WHEN valid_to IS NOT NULL THEN 1 ELSE 0 END) AS supersededFacts, COUNT(*) AS totalFacts FROM mem_fact',
		).get()
		return {
			activeFacts: Number(f?.activeFacts ?? 0),
			supersededFacts: Number(f?.supersededFacts ?? 0),
			totalFacts: Number(f?.totalFacts ?? 0),
		}
	}
	/** Compact superseded fact history while keeping active and pinned rows intact. */
	function pruneHistoricalFacts({ maxPerKey = 5, maxAgeMs = 90 * 86_400_000, now: nowMs = now() } = {}) {
		const keepPerKey = Number.isFinite(maxPerKey) ? Math.max(0, Math.floor(maxPerKey)) : 5
		const maxAge = Number.isFinite(maxAgeMs) ? Math.max(0, maxAgeMs) : 90 * 86_400_000
		const stamp = Number.isFinite(nowMs) ? nowMs : now()
		const cutoff = stamp - maxAge
		const { removed, deletedIds } = inTransaction(() => {
			const rows = prepare(
				'SELECT rowid, id, scope_kind AS scopeKind, scope_key AS scopeKey, subject, predicate, object, valid_to AS validTo FROM mem_fact WHERE valid_to IS NOT NULL AND pinned = 0 ORDER BY valid_from DESC, rowid DESC',
			).all()
			const groups = new Map()
			const doomed = []
			for (const row of rows) {
				const key = [row.scopeKind, row.scopeKey, asciiLower(row.subject), asciiLower(row.predicate)].join('\0')
				let group = groups.get(key)
				if (group === undefined) {
					group = { objects: new Set(), kept: 0 }
					groups.set(key, group)
				}
				if (group.objects.has(row.object)) {
					doomed.push(row)
					continue
				}
				if (group.kept >= keepPerKey || Number(row.validTo) < cutoff) {
					doomed.push(row)
					continue
				}
				group.objects.add(row.object)
				group.kept += 1
			}
			if (doomed.length === 0) return { removed: 0, deletedIds: [] }
			const deleteFts = prepare('DELETE FROM mem_fact_fts WHERE rowid = ?')
			const deleteFact = prepare('DELETE FROM mem_fact WHERE rowid = ?')
			let count = 0
			const ids = []
			for (const row of doomed) {
				deleteFts.run(row.rowid)
				const info = deleteFact.run(row.rowid)
				if (Number(info.changes ?? 0) > 0) {
					count += Number(info.changes ?? 0)
					ids.push(row.id)
				}
			}
			if (count > 0) {
				bumpFactRevision()
			}
			return { removed: count, deletedIds: ids }
		})
		if (deletedIds.length > 0 && typeof onDeleteFactIds === 'function') {
			try { onDeleteFactIds(deletedIds) } catch {}
		}
		return { removed }
	}
	function getFact(id) {
		if (typeof id !== 'string' || id.trim() === '') return null
		const row = prepare('SELECT ' + FACT_COLS + ' FROM mem_fact mf WHERE mf.id = ?').get(id.trim())
		return row ? decodeFact(row) : null
	}
	return {
		upsertFact,
		retractFact,
		restoreFact,
		syncDocumentFacts,
		searchFacts,
		getFact,
		getFactHistory,
		listFacts,
		listFactsTimeline,
		pinFact,
		getFactRevision,
		getGraphSummary,
		pruneHistoricalFacts,
	}
}

export default createGraphMethods
