#!/usr/bin/env node
/**
 * Micro-benchmark for `dsh-memora` memory engine optimizations at 10,000-row scale.
 *
 * Measures:
 * 1. Batch raw ingestion (10,000 rows in single tx + WAL synchronous=NORMAL)
 * 2. 2-char Chinese keyword search: legacy full-table LIKE (`findRaw`) vs segmented FTS5 (`searchRawSegmented`)
 * 3. 5,000 x 512-dim vector search: legacy JS scan+cosine vs contiguous FlatVectorIndex (Int8 coarse + Float32 exact)
 * 4. Incremental `stripEchoRaws` reopen latency (O(1) watermark)
 * 5. Single-SQL `cleanExpiredRaws` bulk expiration (5,000 rows)
 * 6. Hot-path `readPanelSettingsCached` vs uncached file reads (10,000 iterations)
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'

import { PANEL_SETTINGS_FILE, readPanelSettingsCached, writePanelSettings } from '../src/panel.js'
import { cleanExpiredRaws } from '../src/raw-keep.js'
import { searchRaws } from '../src/retrieve.js'
import { openStore, ROLE_ASSISTANT, ROLE_USER } from '../src/store.js'
import { cosineSimilarity } from '../src/vector.js'

const DAY_MS = 86_400_000
const N_ROWS = 10_000
const N_VECS = 5_000
const DIM = 512

const dir = mkdtempSync(join(tmpdir(), 'dsh-memora-bench-'))
const now = 500 * DAY_MS
const dbPath = join(dir, 'mind', 'mind.db')
const store = openStore(dbPath, { now: () => now })

function fmt(ms) {
	return ms < 1 ? ms.toFixed(3) + ' ms' : ms.toFixed(2) + ' ms'
}

try {
	console.log(`=== dsh-memora 性能基准测试 (${N_ROWS} 条原话, ${N_VECS} x ${DIM}d 向量) ===\n`)

	// 1. Batch insert 10,000 rows
	const items = []
	for (let i = 0; i < N_ROWS; i += 1) {
		const isTarget = i === 123 || i === 4567 || i === 9998
		const text = isTarget
			? `重要架构决定 #${i}：数据库备份路径统一迁移到 D 盘冷备目录，并启用端口 5432 校验`
			: `日常开发对话片段编号 ${i}：正在排查前端页面样式对齐、按钮间距和状态流刷新逻辑，测试输出正常。`
		items.push({
			text,
			role: i % 2 === 0 ? ROLE_USER : ROLE_ASSISTANT,
			ts: now - (i < N_ROWS / 2 ? 20 : 2) * DAY_MS + i,
			sessionId: 'bench-s-' + (i % 50),
			seq: i,
		})
	}
	const tInsert0 = performance.now()
	const { inserted } = store.insertRawBatch(items)
	const tInsert = performance.now() - tInsert0
	console.log(`[1] 批量写入 ${inserted.length} 条原话 (+ 双 FTS5 索引): ${fmt(tInsert)} (${Math.round((inserted.length / tInsert) * 1000)} rows/s)`)

	// 2. 2-char Chinese search: legacy LIKE vs segmented FTS5
	const queries = ['备份', '端口', '备份 路径', 'D 盘']
	let likeTotal = 0
	let segTotal = 0
	let hybridTotal = 0
	const runs = 20
	for (let r = 0; r < runs; r += 1) {
		const q = queries[r % queries.length]
		let t0 = performance.now()
		store.findRaw({ query: q, limit: 20 })
		likeTotal += performance.now() - t0

		t0 = performance.now()
		store.searchRawSegmented({ query: q, limit: 20 })
		segTotal += performance.now() - t0

		t0 = performance.now()
		searchRaws(store, { query: q, limit: 8, now })
		hybridTotal += performance.now() - t0
	}
	const likeAvg = likeTotal / runs
	const segAvg = segTotal / runs
	const hybridAvg = hybridTotal / runs
	console.log(
		`[2] 10,000 条 2字中文词检索: 旧全表 LIKE=${fmt(likeAvg)} | 新分词 FTS5=${fmt(segAvg)} (${(likeAvg / segAvg).toFixed(1)}x) | 完整混合检索=${fmt(hybridAvg)}`,
	)

	// 3. 5,000 x 512d vector search: legacy decode+cosine vs FlatVectorIndex
	const vecPairs = []
	for (let i = 0; i < N_VECS; i += 1) {
		const v = new Float32Array(DIM)
		if (i === 50) {
			v[0] = 1
		} else {
			v[(i % (DIM - 1)) + 1] = 0.9
			v[(i * 7) % DIM] = 0.4
		}
		vecPairs.push({ id: inserted[i], vector: v })
	}
	const tVecWrite0 = performance.now()
	store.setRawEmbeddingsBatch(vecPairs)
	const tVecWrite = performance.now() - tVecWrite0
	console.log(`[3a] 批量写入 ${N_VECS} 条 ${DIM}d 向量: ${fmt(tVecWrite)}`)

	const queryVec = new Float32Array(DIM)
	queryVec[0] = 1

	// Warm FlatVectorIndex once, then measure steady-state search.
	const tVecCold0 = performance.now()
	const firstHits = store.searchRawByVector({ vector: queryVec, topK: 8 })
	const tVecCold = performance.now() - tVecCold0

	let flatTotal = 0
	for (let r = 0; r < 20; r += 1) {
		const t0 = performance.now()
		store.searchRawByVector({ vector: queryVec, topK: 8 })
		flatTotal += performance.now() - t0
	}
	const flatAvg = flatTotal / 20

	// Legacy brute-force path (listEmbeddedRaw up to 5000 + JS cosineSimilarity).
	let legacyVecTotal = 0
	for (let r = 0; r < 5; r += 1) {
		const t0 = performance.now()
		const all = store.listEmbeddedRaw({ limit: N_VECS })
		const scored = all.map((row) => ({ id: row.id, sim: cosineSimilarity(queryVec, row.vector) }))
		scored.sort((a, b) => b.sim - a.sim)
		legacyVecTotal += performance.now() - t0
	}
	const legacyVecAvg = legacyVecTotal / 5
	console.log(
		`[3b] ${N_VECS}x${DIM}d 全库向量检索 (命中=${firstHits[0]?.id === inserted[50]}): 旧逐行读BLOB+余弦=${fmt(legacyVecAvg)} | 新扁平矩阵=${fmt(flatAvg)} (${(legacyVecAvg / flatAvg).toFixed(1)}x, 首次冷加载=${fmt(tVecCold)})`,
	)

	// 4. Incremental stripEchoRaws reopen latency
	const tEcho1 = performance.now()
	store.stripEchoRaws()
	const echoFirst = performance.now() - tEcho1
	const tEcho2 = performance.now()
	const echoSecondRes = store.stripEchoRaws()
	const echoSecond = performance.now() - tEcho2
	console.log(`[4] stripEchoRaws 10,000 条: 首次建水位线=${fmt(echoFirst)} | 再次开库增量=${fmt(echoSecond)} (扫描 ${echoSecondRes.scanned} 行)`)

	// 5. Single-SQL cleanExpiredRaws (5,000 expired rows)
	const tClean0 = performance.now()
	const cleaned = cleanExpiredRaws(store, { days: 7, now })
	const tClean = performance.now() - tClean0
	console.log(`[5] cleanExpiredRaws 批量软删 ${cleaned.counts.softDeleted} 条过期原话 (单条索引 SQL): ${fmt(tClean)}`)

	// 6. Hot-path settings read (10,000 session events)
	writePanelSettings({ enabled: true, rawSlim: true }, dir)
	const settingsFile = join(dir, 'mind', PANEL_SETTINGS_FILE)
	const tRawRead0 = performance.now()
	for (let i = 0; i < 2000; i += 1) {
		JSON.parse(readFileSync(settingsFile, 'utf8'))
	}
	const rawRead2k = performance.now() - tRawRead0

	const tCachedRead0 = performance.now()
	for (let i = 0; i < 2000; i += 1) {
		readPanelSettingsCached(dir)
	}
	const cachedRead2k = performance.now() - tCachedRead0
	console.log(
		`[6] 2,000 次 session/event 读配置: 旧同步读盘=${fmt(rawRead2k)} | 新内存缓存=${fmt(cachedRead2k)} (${(rawRead2k / cachedRead2k).toFixed(1)}x)`,
	)
} finally {
	store.close()
	rmSync(dir, { recursive: true, force: true })
}
