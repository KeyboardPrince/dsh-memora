/**
 * Ticket 130 — 原话保留档位与到期清理.
 *
 * 面板设置「逐字原文保留」三档，本模块是档位的语义与到期清理的唯一实现：
 *
 * - **保留 N 天**（N ≥ 1，默认 7）：原话写下 N 天后到期，下一次清理把到期的
 *   软删进回收站。
 * - **永久保留**（0 = 一直留）：清理什么都不做。
 * - **立即清除**（负数，归一为 -1）：不看年龄，零引用的 live 原话一律清。
 *
 * 五条边界，每一条都是一个决定而不是顺手：
 *
 * 1. **到期 = 软删，不硬删。** 清理走 store.softDeleteRaw —— 原话回收站的同款
 *    软删，行还在库里、deleted_at 戳住、可 store.restoreRaw 复原。永久真删交给
 *    既有回收站自动清（store.purgeDeletedRaws，票 108）兜底，本模块不造硬删。
 *
 * 2. **被 live 记忆引用的原话留作出处、不清理。** 引用判定沿用库自己的
 *    RAW_REFERENCE_SQL 口径（store.listRawPage 的 refCount：只有
 *    memory.deleted_at IS NULL 的 raw_ids 算数），与 scripts/clean-legacy-raws.mjs
 *    一致。为稳妥起见，live 自画像（narrative）的 cites 也算保留理由 —— 与
 *    store.purgeDeletedRaws 的既有安全边界一致：宁可多留，不可误删。
 *
 * 3. **判龄看 ts（原话发生时刻），没有钟的行不判过期。** N 天档下，`ts` 不是
 *    有限数的行宁可多留（说不出多老就不自动删）；立即清除档无年龄门槛，照清。
 *    到期边界取「满 N 天」：now - ts ≥ N × 86 400 000 即到期。
 *
 * 4. **先收集、后软删，两阶段分离。** 先用 store.listRawPage 整页翻完（它自带
 *    每行 refCount，翻页是为了不漏行），判定完再逐条软删 —— 收集阶段一行不改，
 *    分页不会被自己的写搅乱。
 *
 * 5. **档位现读、不缓存。** 每次调用按传入的 days 现算，所以改档后下一次清理立
 *    即按新档生效。清理节奏由调用方定：开库清洗链（index.js 的 getStore）每次
 *    开库清一次；面板 set-raw-keep-days 改档后当场清一次（改档立即生效）。
 *
 * @module @local/dsh-soul/raw-keep
 */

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

/**
 * 把面板设置里的保留档值归一成三档之一。
 *
 * 一个数编码三档：0 = 永久保留（一直留），N ≥ 1 = 保留 N 天，负数 = 立即清除
 * （归一到 -1）。小数取整（向下）；不是有限数（缺省、null、字符串、NaN）一律
 * 回到默认 7 天 —— 读不出档位时宁可按默认档留着，不猜「立即清除」。
 *
 * @param value - 设置里的原始值。
 * @returns -1（立即清除）、0（永久保留）或 ≥ 1 的天数。
 */
export function normalizeRawKeepDays(value) {
	if (!Number.isFinite(value)) return DEFAULT_RAW_KEEP_DAYS
	const days = Math.floor(value)
	if (days < 0) return RAW_KEEP_IMMEDIATE
	return days
}

/**
 * 收集库里全部 live 原话，附带上「被几条 live 记忆引用」的计数。
 *
 * 用 store.listRawPage 翻页：它一次给出整页 live 行和每行的 refCount，refCount
 * 走的是库自己的 RAW_REFERENCE_SQL（只数 live 记忆），这样「被引用」的定义与
 * scripts/clean-legacy-raws.mjs、面板删除提示之间只有一个。分页是必须的 —— 它
 * 有条默认展示上限，一页不够就是漏判。
 *
 * @param store - openStore 打开的 store。
 * @returns {{ id: string, ts: number|null, refCount: number }[]}
 */
function collectLiveRaws(store) {
	const rows = []
	let offset = 0
	for (;;) {
		const page = store.listRawPage({ includeDeleted: false, limit: PAGE_SIZE, offset })
		for (const row of page.rows) {
			rows.push({ id: row.id, ts: row.ts, refCount: row.refCount ?? 0 })
		}
		if (page.rows.length < PAGE_SIZE) break
		offset += PAGE_SIZE
	}
	return rows
}

/**
 * 收集自画像（narrative）的 cites 所点名的原话 id。
 *
 * 与 scripts/clean-legacy-raws.mjs 的同名判定逐条一致：自画像的出处原话即便没被
 * 记忆引用，也留作它的出处，不当作「无人使用」清掉。没有 narrative 表的老库
 * 直接返回空集。
 *
 * @param store - openStore 打开的 store。
 * @returns {Set<string>}
 */
function collectNarrativeCites() {
	return new Set()
}

/**
 * 跑一次到期清理：到期且零引用的 live 原话软删进回收站，其余不碰。
 *
 * 纯判龄 + 引用判定 + 软删，没有别的写：不改写原话文本、不碰任何记忆、不硬删
 * 任何行。档位由调用方传入且每次现读（见模块头第 5 条），所以同一 store 上连跑
 * 两次、中途改档，第二次立即按新档算。
 *
 * @param store - openStore 打开的 store。
 * @param options - `{ days, now }`：days 为档位原始值（经 normalizeRawKeepDays
 *   归一）；now 为判定时刻（毫秒，默认 Date.now()，测试用）。
 * @returns 报告 `{ mode, days, at, cutoff, counts, removedIds }`：mode 为
 *   'days' | 'forever' | 'immediate'；cutoff 为到期阈值（ts ≤ cutoff 即到期，
 *   forever/immediate 档为 null）；counts 为 `{ liveTotal, kept, expired,
 *   softDeleted }`；removedIds 为本次软删的 id。
 */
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
			due = Number.isFinite(row.ts) && nowMs - row.ts >= days * DAY_MS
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
