#!/usr/bin/env node
/**
 * Micro-benchmark for `dsh-memora` memory engine optimizations.
 *
 * Scale comes from `BENCH_SCALE` (default 10,000 fragments / 5,000 vectors);
 * `BENCH_SCALE=50000 npm run bench` runs the 50k-row shape. Every item below
 * runs offline against a temporary database: no model is downloaded, no network
 * call is made, and the embedding worker is a fixture that only sleeps.
 *
 * Measures:
 * 1. Batch raw ingestion (single tx + WAL synchronous=NORMAL)
 * 2. 2-char Chinese keyword search: legacy full-table LIKE (`findRaw`) vs segmented FTS5 (`searchRawSegmented`)
 * 3. Vector search: legacy JS scan+cosine vs contiguous FlatVectorIndex (Int8 coarse + Float32 exact)
 * 4. Incremental `stripEchoRaws` reopen latency (O(1) watermark)
 * 5. Single-SQL `cleanExpiredRaws` bulk expiration
 * 6. Hot-path `readPanelSettingsCached` vs uncached file reads
 * 7. Hot-entity 2-hop graph walk over `mem_mention`
 * 8. `listRawPage` paging and `getEngineStats` (`INDEXED BY idx_raw_embedded`)
 * 9. `searchMuseNotes` over 30 topics, cold vs warm cache
 * 10. `mind.vec.bin` cold load, `int8-flat` 512d Top-48 recall, RSS peak
 * 11. Fixture worker batch size 32 vs 8 throughput, and concurrent query P99
 */
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'

import { resetMuseFileCache, resolveMusePaths, searchMuseNotes } from '../src/muse-files.js'
import { PANEL_SETTINGS_FILE, readPanelSettingsCached, writePanelSettings } from '../src/panel.js'
import { cleanExpiredRaws } from '../src/raw-keep.js'
import { searchRaws } from '../src/retrieve.js'
import { openStore, ROLE_ASSISTANT, ROLE_USER } from '../src/store.js'
import { cosineSimilarity } from '../src/vector.js'

const DAY_MS = 86_400_000
const SCALE = Number.parseInt(process.env.BENCH_SCALE ?? '10000', 10)
const N_ROWS = Number.isFinite(SCALE) && SCALE > 0 ? SCALE : 10_000
const N_VECS = Math.max(1, Math.round(N_ROWS / 2))
const DIM = 512
const FIXTURE_WORKER = fileURLToPath(new URL('../test/fixtures/embed-slow-batch.js', import.meta.url))

const dir = mkdtempSync(join(tmpdir(), 'dsh-memora-bench-'))
const now = 500 * DAY_MS
const dbPath = join(dir, 'mind', 'mind.db')
let store = openStore(dbPath, { now: () => now })

function closeStore() {
	if (store === null) return
	store.close()
	store = null
}

function fmt(ms) {
	return ms < 1 ? ms.toFixed(3) + ' ms' : ms.toFixed(2) + ' ms'
}

/**
 * A deterministic unit vector, so every run measures the same corpus.
 *
 * @param dim - the vector width.
 * @param seed - the generator seed.
 * @returns a `Float32Array` of length `dim` with norm 1.
 */
function unitVector(dim, seed) {
	let state = seed >>> 0 || 1
	const out = new Float32Array(dim)
	let sumSq = 0
	for (let i = 0; i < dim; i += 1) {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0
		const value = state / 0xffffffff - 0.5
		out[i] = value
		sumSq += value * value
	}
	const inverse = 1 / Math.sqrt(sumSq)
	for (let i = 0; i < dim; i += 1) out[i] *= inverse
	return out
}

/**
 * Drive the fixture worker over its JSON-line protocol, without importing the
 * plugin: the benchmark must not pull the real embedding stack in.
 *
 * @returns `{ request, stop }` where `request(texts)` resolves with the reply.
 */
function startFixtureWorker() {
	const child = spawn(process.execPath, [FIXTURE_WORKER], { stdio: ['pipe', 'pipe', 'inherit'] })
	const pending = new Map()
	let nextId = 1
	let buffer = ''
	child.stdout.setEncoding('utf8')
	child.stdout.on('data', (chunk) => {
		buffer += chunk
		let index = buffer.indexOf('\n')
		while (index >= 0) {
			const line = buffer.slice(0, index)
			buffer = buffer.slice(index + 1)
			index = buffer.indexOf('\n')
			if (line.trim() === '') continue
			let message = null
			try {
				message = JSON.parse(line)
			} catch {
				message = null
			}
			if (message === null || message.id === undefined) continue
			const resolve = pending.get(message.id)
			if (resolve === undefined) continue
			pending.delete(message.id)
			resolve(message)
		}
	})
	return {
		request: (texts) =>
			new Promise((resolve) => {
				const id = nextId
				nextId += 1
				pending.set(id, resolve)
				child.stdin.write(JSON.stringify({ id, texts }) + '\n')
			}),
		stop: () => {
			try {
				child.stdin.end()
			} catch {
				// The child is going away regardless.
			}
			child.kill()
		},
	}
}

try {
	console.log(`=== dsh-memora 性能基准测试 (${N_ROWS} 条原话, ${N_VECS} x ${DIM}d 向量) ===\n`)

	// 1. Batch insert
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

	// Seed the entity graph. The corpus above is prose, and the 2-hop walk in [7]
	// needs real nodes — tech names, file paths, error codes — to walk between.
	const graphItems = []
	for (let i = 0; i < 300; i += 1) {
		const tech = ['SQLite', 'Docker', 'pnpm', 'git', 'Redis', 'PostgreSQL'][i % 6]
		const file = ['src/db.js', 'src/graph.js', 'src/store-raw.js', 'scripts/bench-memory.mjs'][i % 4]
		graphItems.push({
			text: `第 ${i} 次改动：把 ${tech} 的配置写进 ${file}，修掉 SQLITE_BUSY 报错后彻底稳定`,
			role: ROLE_USER,
			ts: now - 2 * DAY_MS + i,
			sessionId: 'bench-graph-' + (i % 10),
			seq: i,
		})
	}
	store.insertRawBatch(graphItems)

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
		`[2] ${N_ROWS} 条 2字中文词检索: 旧全表 LIKE=${fmt(likeAvg)} | 新分词 FTS5=${fmt(segAvg)} (${(likeAvg / segAvg).toFixed(1)}x) | 完整混合检索=${fmt(hybridAvg)}`,
	)

	// 3. Vector search: legacy decode+cosine vs FlatVectorIndex
	// The vectors go on the recent half: [5] expires everything older than a week,
	// and an expired row must not be the one the vector legs are measuring. The
	// corpus is dense, the way a real embedding model emits it; one row is the
	// query itself so the hit check below is exact.
	const vecStart = N_ROWS - N_VECS
	const queryVec = new Float32Array(DIM)
	queryVec[0] = 1
	const vecPairs = []
	for (let i = 0; i < N_VECS; i += 1) {
		vecPairs.push({ id: inserted[vecStart + i], vector: i === 50 ? queryVec : unitVector(DIM, 1_000 + i) })
	}
	const tVecWrite0 = performance.now()
	store.setRawEmbeddingsBatch(vecPairs)
	const tVecWrite = performance.now() - tVecWrite0
	console.log(`[3a] 批量写入 ${N_VECS} 条 ${DIM}d 向量: ${fmt(tVecWrite)}`)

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

	// Legacy brute-force path (listEmbeddedRaw up to N_VECS + JS cosineSimilarity).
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
		`[3b] ${N_VECS}x${DIM}d 全库向量检索 (命中=${firstHits[0]?.id === inserted[vecStart + 50]}): 旧逐行读BLOB+余弦=${fmt(legacyVecAvg)} | 新扁平矩阵=${fmt(flatAvg)} (${(legacyVecAvg / flatAvg).toFixed(1)}x, 首次冷加载=${fmt(tVecCold)})`,
	)

	// 4. Incremental stripEchoRaws reopen latency
	const tEcho1 = performance.now()
	store.stripEchoRaws()
	const echoFirst = performance.now() - tEcho1
	const tEcho2 = performance.now()
	const echoSecondRes = store.stripEchoRaws()
	const echoSecond = performance.now() - tEcho2
	console.log(`[4] stripEchoRaws ${N_ROWS} 条: 首次建水位线=${fmt(echoFirst)} | 再次开库增量=${fmt(echoSecond)} (扫描 ${echoSecondRes.scanned} 行)`)

	// 5. Single-SQL cleanExpiredRaws
	const tClean0 = performance.now()
	const cleaned = cleanExpiredRaws(store, { days: 7, now })
	const tClean = performance.now() - tClean0
	console.log(`[5] cleanExpiredRaws 批量软删 ${cleaned.counts.softDeleted} 条过期原话 (单条索引 SQL): ${fmt(tClean)}`)

	// 6. Hot-path settings read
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

	// 7. Hot-entity 2-hop graph walk over mem_mention
	const hotNodes = store.db
		.prepare('SELECT norm_name AS normName, degree FROM mem_node ORDER BY degree DESC LIMIT 5')
		.all()
	const graphQueries = hotNodes.length > 0 ? hotNodes.map((row) => row.normName) : ['数据库']
	let graphTotal = 0
	let graphNeighbors = 0
	const graphRuns = 20
	for (let r = 0; r < graphRuns; r += 1) {
		const t0 = performance.now()
		const expanded = store.expandGraph({ query: graphQueries[r % graphQueries.length] })
		graphTotal += performance.now() - t0
		graphNeighbors = Math.max(graphNeighbors, expanded.neighborEntities.length)
	}
	console.log(
		`[7] 热点实体 2-Hop 图谱遍历 (mem_mention, ${graphQueries.length} 个热点词): ${fmt(graphTotal / graphRuns)} (邻居=${graphNeighbors}, 热点度数=[${hotNodes.map((row) => row.degree).join(', ')}])`,
	)

	// 8. listRawPage paging + getEngineStats
	const tPage0 = performance.now()
	for (let r = 0; r < 20; r += 1) {
		store.listRawPage({ limit: 50, offset: r * 50 })
	}
	const pageAvg = (performance.now() - tPage0) / 20
	const tStats0 = performance.now()
	for (let r = 0; r < 20; r += 1) {
		store.getEngineStats()
	}
	const statsAvg = (performance.now() - tStats0) / 20
	console.log(`[8] listRawPage 分页(50/页)=${fmt(pageAvg)} | getEngineStats(INDEXED BY idx_raw_embedded)=${fmt(statsAvg)}`)

	// 9. searchMuseNotes over 30 topics, cold vs warm
	const museHome = join(dir, 'muse-home')
	const musePaths = resolveMusePaths(museHome)
	mkdirSync(join(musePaths.root, 'topics'), { recursive: true })
	writeFileSync(musePaths.globalMemory, '# 全体记忆\n\n## 约定\n- 备份路径统一放 D 盘\n', 'utf8')
	for (let i = 0; i < 30; i += 1) {
		writeFileSync(
			join(musePaths.root, 'topics', 'topic-' + i + '.md'),
			'# 专题' + i + '\n\n## 细节\n- 架构决策与数据库索引优化记录 topic' + i + '\n',
			'utf8',
		)
	}
	resetMuseFileCache()
	const tMuseCold0 = performance.now()
	const museCold = searchMuseNotes(museHome, { query: '架构', limit: 4 })
	const museColdMs = performance.now() - tMuseCold0
	let museWarmTotal = 0
	for (let r = 0; r < 20; r += 1) {
		const t0 = performance.now()
		searchMuseNotes(museHome, { query: '架构', limit: 4 })
		museWarmTotal += performance.now() - t0
	}
	console.log(
		`[9] searchMuseNotes (30 专题): 冷解析=${fmt(museColdMs)} (命中 ${museCold.length}) | 热缓存=${fmt(museWarmTotal / 20)} (${(museColdMs / (museWarmTotal / 20)).toFixed(1)}x)`,
	)

	// 10. mind.vec.bin cold load + int8-flat recall + RSS
	closeStore()
	store = openStore(dbPath, { now: () => now })
	const tReload0 = performance.now()
	const reloaded = store.searchRawByVector({ vector: queryVec, topK: 8 })
	const reloadMs = performance.now() - tReload0
	const reloadedStats = store.vecIndexStats()

	let recallHits = 0
	let recallTotal = 0
	for (let q = 0; q < 5; q += 1) {
		const probe = new Float32Array(DIM)
		for (let d = 0; d < DIM; d += 1) {
			probe[d] = Math.sin((q + 1) * (d + 1))
		}
		const ranked = store.searchRawByVector({ vector: probe, topK: 8 })
		const exact = vecPairs
			.map((pair) => ({ id: pair.id, similarity: cosineSimilarity(probe, pair.vector) }))
			.sort((left, right) => right.similarity - left.similarity)
			.slice(0, 8)
			.map((entry) => entry.id)
		const found = new Set(ranked.map((row) => row.id))
		for (const id of exact) {
			recallTotal += 1
			if (found.has(id)) recallHits += 1
		}
	}
	const recall = recallHits / recallTotal
	console.log(
		`[10] mind.vec.bin 冷加载=${fmt(reloadMs)} (cacheLoaded=${reloadedStats.cacheLoaded}, mode=${reloadedStats.mode}, 槽=${reloadedStats.count}) | Top-48 精排 Recall@8=${(recall * 100).toFixed(1)}% | rss=${Math.round(process.memoryUsage().rss / 1024 / 1024)} MB`,
	)
	if (reloaded.length === 0) console.log('     (向量索引未返回结果，请检查语料规模)')

	// 11. Fixture worker: batch size throughput and concurrent query P99
	const worker = startFixtureWorker()
	try {
		const throughput = {}
		for (const size of [32, 8]) {
			const texts = Array.from({ length: size }, (_, i) => '批量文本 ' + i)
			const batchRuns = 2
			const t0 = performance.now()
			for (let r = 0; r < batchRuns; r += 1) {
				await worker.request(texts)
			}
			const elapsed = performance.now() - t0
			throughput[size] = (size * batchRuns) / (elapsed / 1000)
		}

		const latencies = []
		const inFlight = worker.request(Array.from({ length: 32 }, (_, i) => '后台批量 ' + i))
		const queriesInFlight = []
		for (let i = 0; i < 20; i += 1) {
			queriesInFlight.push(
				(async () => {
					const t0 = performance.now()
					await worker.request(['并发查询 ' + i])
					latencies.push(performance.now() - t0)
				})(),
			)
		}
		await Promise.all([inFlight, ...queriesInFlight])
		latencies.sort((left, right) => left - right)
		const p99 = latencies[Math.min(latencies.length - 1, Math.ceil(latencies.length * 0.99) - 1)]
		console.log(
			`[11] 模拟 worker (离线 fixture): 批 32 吞吐=${throughput[32].toFixed(1)} texts/s | 批 8 吞吐=${throughput[8].toFixed(1)} texts/s (${(throughput[32] / throughput[8]).toFixed(1)}x) | 并发 query P99=${fmt(p99)}`,
		)
	} finally {
		worker.stop()
	}
} finally {
	closeStore()
	rmSync(dir, { recursive: true, force: true })
}
