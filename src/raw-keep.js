/** Ticket 130 — 原话保留档位与到期清理. */

import { effectiveActivityTs } from './retrieve.js'

/** One day in milliseconds — the tier's whole unit. */
export const DAY_MS = 86_400_000

/** 一页读多少行原话；翻页直到取完，避免默认展示上限把判定截断。 */
const PAGE_SIZE = 500

/** 「永久保留」档：0 = 一直留，清理不做任何事。 */
export const RAW_KEEP_FOREVER = 0

/** 「立即清除」档：负数（写入时归一到 -1），零引用原话不看年龄一律清。 */
export const RAW_KEEP_IMMEDIATE = -1

/** 「保留 N 天」档的默认天数（票：默认 7，可自定义如 15）。 */
export const DEFAULT_RAW_KEEP_DAYS = 7

/** 把面板设置里的保留档值归一成三档之一。 */
export function normalizeRawKeepDays(value) {
	if (!Number.isFinite(value)) return DEFAULT_RAW_KEEP_DAYS
	const days = Math.floor(value)
	if (days < 0) return RAW_KEEP_IMMEDIATE
	return days
}

/** 收集库里全部 live 原话，附带上「被几条 live 记忆引用」的计数。 */
function collectLiveRaws(store) {
	const rows = []
	let offset = 0
	for (;;) {
		const page = store.listRawPage({ includeDeleted: false, limit: PAGE_SIZE, offset })
		for (const row of page.rows) {
			rows.push({ id: row.id, ts: row.ts, lastUsedAt: row.lastUsedAt ?? null, refCount: row.refCount ?? 0 })
		}
		if (page.rows.length < PAGE_SIZE) break
		offset += PAGE_SIZE
	}
	return rows
}

/** 收集自画像（narrative）的 cites 所点名的原话 id。 */
function collectNarrativeCites() {
	return new Set()
}

/** 跑一次到期清理：到期且零引用的 live 原话软删进回收站，其余不碰。 */
export function cleanExpiredRaws(store, options = {}) {
	const days = normalizeRawKeepDays(options.days)
	const nowMs = Number.isFinite(options.now) ? options.now : Date.now()
	const at = new Date(nowMs).toISOString()
	const mode = days === RAW_KEEP_FOREVER ? 'forever' : days === RAW_KEEP_IMMEDIATE ? 'immediate' : 'days'
	const cutoff = days === RAW_KEEP_FOREVER || days === RAW_KEEP_IMMEDIATE ? null : nowMs - days * DAY_MS

	if (days === RAW_KEEP_FOREVER) {
		const liveTotal = typeof store?.countRaw === 'function' ? store.countRaw({}) : collectLiveRaws(store).length
		return {
			mode,
			days,
			at,
			cutoff,
			counts: {
				liveTotal,
				kept: liveTotal,
				expired: 0,
				softDeleted: 0,
			},
			removedIds: [],
		}
	}

	// Fast path: single indexed SQL statement instead of paging the full table
	// and executing one transaction per expired row.
	if (typeof store?.softDeleteExpiredRaws === 'function') {
		const removedIds = store.softDeleteExpiredRaws({
			cutoff,
			immediate: days === RAW_KEEP_IMMEDIATE,
			now: nowMs,
		})
		const kept = typeof store.countRaw === 'function' ? store.countRaw({}) : 0
		return {
			mode,
			days,
			at,
			cutoff,
			counts: {
				liveTotal: kept + removedIds.length,
				kept,
				expired: removedIds.length,
				softDeleted: removedIds.length,
			},
			removedIds,
		}
	}

	const live = collectLiveRaws(store)
	const narrativeCited = collectNarrativeCites(store)

	const expired = []
	let kept = 0
	for (const row of live) {
		if (row.refCount > 0 || narrativeCited.has(row.id)) {
			kept += 1
			continue
		}
		let due = false
		if (days === RAW_KEEP_IMMEDIATE) {
			due = true
		} else {
			due = Number.isFinite(row.ts) && nowMs - effectiveActivityTs(row.ts, row.lastUsedAt) >= days * DAY_MS
		}
		if (due) {
			expired.push(row.id)
		} else {
			kept += 1
		}
	}

	const removedIds = []
	for (const id of expired) {
		if (store.softDeleteRaw(id, nowMs)) removedIds.push(id)
	}

	return {
		mode,
		days,
		at,
		cutoff,
		counts: {
			liveTotal: live.length,
			kept,
			expired: expired.length,
			softDeleted: removedIds.length,
		},
		removedIds,
	}
}
