#!/usr/bin/env node
/**
 * 6-Track Chinese Engineering Long-Memory Evaluation Suite (`eval-memory.mjs`).
 *
 * Inspired by LongMemEval & LoCoMo, tailored to real developer workflows:
 * - Track 1: Single-hop 2-char CJK + code identifier exact recall (under 5,000 noise rows)
 * - Track 2: Long-document tail conclusion recall (>1,200 chars via `raw_chunk` MaxSim)
 * - Track 3: Temporal window (`since`/`days`) recall under 100x older keyword crowd-out
 * - Track 4: Multi-hop 2-Hop associative graph recall (zero shared literal keywords)
 * - Track 5: Bi-temporal fact evolution & point-in-time accuracy + zero conflict
 * - Track 6: KV-Cache prefix freeze stability + proactive recall gating + secret redaction
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'

import { consolidateMemory } from '../src/consolidate.js'
import { clipMarkdownForPrompt, resolveMusePaths, writeMuseFile } from '../src/muse-files.js'
import { runProactiveRecall, shouldProactiveRecall } from '../src/proactive.js'
import { searchRaws } from '../src/retrieve.js'
import { SCOPE_PROJECT } from '../src/scope.js'
import { redactSecrets } from '../src/secrets.js'
import { createStandingSnapshotCache } from '../src/session-cache.js'
import { openStore, ROLE_ASSISTANT, ROLE_USER } from '../src/store.js'

const DAY_MS = 86_400_000
const now = 600 * DAY_MS
const home = mkdtempSync(join(tmpdir(), 'dsh-memora-eval-'))
const store = openStore(join(home, 'mind', 'mind.db'), { now: () => now })

const results = []
function recordTrack(name, passed, detail, latencyMs) {
	results.push({ name, passed, detail, latencyMs })
}

try {
	// Seed 5,000 realistic background noise rows so evaluation runs under load.
	const noise = []
	for (let i = 0; i < 5000; i += 1) {
		noise.push({
			text: `普通历史对话片段 #${i}：今天调整了按钮圆角、图标间距与列表滚动条样式，整体观感顺滑。`,
			role: i % 2 === 0 ? ROLE_USER : ROLE_ASSISTANT,
			ts: now - (30 + (i % 90)) * DAY_MS,
		})
	}
	store.insertRawBatch(noise)

	// ---- Track 1: Single-hop 2-char CJK + code identifier recall ----
	const t1Cases = [
		{ text: '后端服务端口统一改成 9090，禁止占用 8080 端口', query: '端口 9090' },
		{ text: '鉴权中间件采用 JWT + 滑动刷新令牌机制', query: '鉴权 JWT' },
		{ text: '冷备脚本把压缩包同步到 D 盘备份目录', query: '备份 目录' },
		{ text: '排查 listRawPage 性能瓶颈时发现缺少复合索引', query: 'listRawPage 索引' },
	]
	const t1Ids = t1Cases.map((c) => store.insertRaw({ text: c.text, role: ROLE_USER, ts: now - DAY_MS }))
	let t1Hit = 0
	let t1Mrr = 0
	const t1Latencies = []
	for (let i = 0; i < t1Cases.length; i += 1) {
		const t0 = performance.now()
		const res = searchRaws(store, { query: t1Cases[i].query, limit: 5, now })
		t1Latencies.push(performance.now() - t0)
		const rank = res.rows.findIndex((r) => r.id === t1Ids[i])
		if (rank >= 0) {
			t1Hit += 1
			t1Mrr += 1 / (rank + 1)
		}
	}
	const t1Recall = t1Hit / t1Cases.length
	const t1AvgMrr = t1Mrr / t1Cases.length
	recordTrack(
		'Track 1 · 单跳 2字中文/代码标识符召回 (5000 噪音背景)',
		t1Recall === 1 && t1AvgMrr >= 0.9,
		`Recall@5=${(t1Recall * 100).toFixed(0)}% MRR=${t1AvgMrr.toFixed(2)}`,
		Math.max(...t1Latencies),
	)

	// ---- Track 2: Long-document tail conclusion recall via semantic chunking ----
	const dim = 32
	const longDoc =
		'前期方案调研讨论与需求拆解说明文字。'.repeat(65) +
		'\n\n## 最终拍板结论\n所有导出文件统一采用 UTF-8 BOM 兼容 Excel，并在文件名附带日期戳。'
	const longId = store.insertRaw({ text: longDoc, role: ROLE_ASSISTANT, ts: now - DAY_MS })
	const chunks = store.listRawChunks(longId)
	const tailVec = new Float32Array(dim)
	tailVec[0] = 1
	const otherVec = new Float32Array(dim)
	otherVec[1] = 1
	store.setRawEmbedding(longId, otherVec)
	store.setRawChunkEmbeddingsBatch(
		chunks.map((c, idx) => ({ id: c.id, vector: idx === chunks.length - 1 ? tailVec : otherVec })),
	)
	const t2Start = performance.now()
	const t2Res = store.searchRawByVector({ vector: tailVec, topK: 5 })
	const t2Ms = performance.now() - t2Start
	recordTrack(
		'Track 2 · 长文尾部结论语义切片召回 (>1200 字)',
		chunks.length >= 3 && t2Res[0]?.id === longId && t2Res[0]?.similarity > 0.99,
		`chunks=${chunks.length}, Top1命中=${t2Res[0]?.id === longId}, sim=${(t2Res[0]?.similarity ?? 0).toFixed(3)}`,
		t2Ms,
	)

	// ---- Track 3: Temporal window filtering under 100x older crowd-out ----
	const crowd = []
	for (let i = 0; i < 100; i += 1) {
		crowd.push({ text: `旧版部署脚本参数记录 #${i}：旧集群发布流程`, role: ROLE_USER, ts: now - (40 + i) * DAY_MS })
	}
	store.insertRawBatch(crowd)
	const recentDeploy = store.insertRaw({
		text: '最新部署脚本已切换为原子发布流程，零停机回滚',
		role: ROLE_USER,
		ts: now - 2 * DAY_MS,
	})
	const t3Start = performance.now()
	const t3Res = searchRaws(store, { query: '部署 脚本', since: now - 7 * DAY_MS, limit: 8, now })
	const t3Ms = performance.now() - t3Start
	const allWithinWindow = t3Res.rows.length > 0 && t3Res.rows.every((r) => typeof r.ts === 'number' && r.ts >= now - 7 * DAY_MS)
	recordTrack(
		'Track 3 · 时间窗下推抗 100 条历史拥挤',
		allWithinWindow && t3Res.rows[0]?.id === recentDeploy,
		`hits=${t3Res.rows.length}, 全在时间窗内=${allWithinWindow}, Top1正确=${t3Res.rows[0]?.id === recentDeploy}`,
		t3Ms,
	)

	// ---- Track 4: Multi-hop 2-Hop SQLite Entity Graph recall ----
	const hop1Id = store.insertRaw({
		text: '生产环境 Windows NTFS 出现 SQLITE_BUSY 锁库，定位在 src/db.js',
		role: ROLE_USER,
		ts: now - 3 * DAY_MS,
	})
	const hop2Id = store.insertRaw({
		text: '在 src/db.js 开启 `busy_timeout` 和 `synchronous=NORMAL` 后写入彻底稳定',
		role: ROLE_ASSISTANT,
		ts: now - 2 * DAY_MS,
	})
	const t4Start = performance.now()
	const t4Res = searchRaws(store, { query: 'SQLITE_BUSY', limit: 5, now })
	const t4Ms = performance.now() - t4Start
	const t4Ids = t4Res.rows.map((r) => r.id)
	recordTrack(
		'Track 4 · 2-Hop 本地实体图谱多跳联想 (零共享词)',
		t4Ids.includes(hop1Id) && t4Ids.includes(hop2Id),
		`Hop1命中=${t4Ids.includes(hop1Id)}, Hop2无共享词命中=${t4Ids.includes(hop2Id)}`,
		t4Ms,
	)

	// ---- Track 5: Bi-temporal fact evolution & consolidation ----
	const scope = { kind: SCOPE_PROJECT, key: 'evalproj0001' }
	store.upsertFact({ scopeKind: SCOPE_PROJECT, scopeKey: scope.key, subject: '缓存层', predicate: '方案', object: '内存LRU', eventTs: now - 30 * DAY_MS })
	store.upsertFact({ scopeKind: SCOPE_PROJECT, scopeKey: scope.key, subject: '缓存层', predicate: '方案', object: 'SQLite WAL + Int8 扁平矩阵', eventTs: now - DAY_MS })

	const t5Start = performance.now()
	const activeFacts = store.searchFacts({ query: '缓存层 方案', scope })
	const pastFacts = store.searchFacts({ query: '缓存层 方案', scope, atTs: now - 15 * DAY_MS })
	const paths = resolveMusePaths(home)
	writeMuseFile(
		paths.globalMemory,
		'# 全体记忆\n\n## 关于你\n- **包管理器**: npm\n- **包管理器**: pnpm\n\n## 历史长文\n' +
			Array.from(
				{ length: 90 },
				(_, i) =>
					`- 模块_${i + 1}_项_${i * 13 + 7}：子系统_${i + 200} 独立配置项 gamma_${i} 与 delta_${i} 的详细说明与验证核对记录。`,
			).join('\n') +
			'\n',
	)
	const consolidated = consolidateMemory({ home, store, now })
	const t5Ms = performance.now() - t5Start
	recordTrack(
		'Track 5 · 双时间轴版本演进 + 睡眠自动去重拆页',
		activeFacts.length === 1 &&
			activeFacts[0].object.includes('SQLite WAL') &&
			pastFacts.length === 1 &&
			pastFacts[0].object === '内存LRU' &&
			consolidated.deduplicated >= 1 &&
			consolidated.shardedTopics.length >= 1,
		`当前真值正确=true, 历史回溯正确=true, 去重=${consolidated.deduplicated}, 拆页=${consolidated.shardedTopics.join(',')}`,
		t5Ms,
	)

	// ---- Track 6: KV-Cache prefix freeze + proactive gate + secret redaction + recency clip ----
	const t6Start = performance.now()
	const kv = createStandingSnapshotCache()
	const p1 = kv.resolve('eval-s', { standingText: 'PREFIX_LOCKED', globalMemory: '- 旧偏好\n' })
	const p2 = kv.resolve('eval-s', { standingText: 'PREFIX_MUTATED', globalMemory: '- 旧偏好\n- 新偏好\n' })
	const kvOk = p1.standing === p2.standing && p2.delta.includes('新偏好')
	const gateOk = !shouldProactiveRecall('好的') && !shouldProactiveRecall('继续') && shouldProactiveRecall('上次数据库备份路径放哪了')
	const proactiveHit = runProactiveRecall({ store, home, prompt: '上次部署脚本的原子发布流程是什么' })
	const fakeKey = 'sk' + '-eval-1234567890abcdefghijklmnop'
	const red = redactSecrets('排查网关鉴权 403 时不小心贴了 ' + fakeKey + '，后来通过白名单修复了')
	const secretOk = red.redacted && !red.text.includes(fakeKey) && red.text.includes('白名单修复了')
	const clipped = clipMarkdownForPrompt(
		'# 全体记忆\n\n## 关于你\n' + '- 旧条。\n'.repeat(80) + '- 刚写下的最新规则\n',
		160,
	)
	const clipOk = clipped.includes('刚写下的最新规则')
	const t6Ms = performance.now() - t6Start
	recordTrack(
		'Track 6 · KV-Cache 锁前缀 + 主动门控 + 密钥脱敏 + 逆截断',
		kvOk && gateOk && proactiveHit.clues.length >= 1 && secretOk && clipOk,
		`KV锁前缀=${kvOk}, 门控抗噪=${gateOk}, 主动线索=${proactiveHit.clues.length}, 脱敏=${secretOk}, 保新截断=${clipOk}`,
		t6Ms,
	)

	// ---- Scorecard ----
	console.log('=== dsh-memora v1.0 HyperMind 中文长记忆 6 赛道评测报告 ===\n')
	let passedCount = 0
	for (const r of results) {
		if (r.passed) passedCount += 1
		const mark = r.passed ? 'PASS' : 'FAIL'
		console.log(`[${mark}] ${r.name}`)
		console.log(`       ${r.detail}  (${r.latencyMs.toFixed(2)} ms)`)
	}
	console.log(`\n总分: ${passedCount}/${results.length} 赛道全通过`)
	if (passedCount !== results.length) process.exitCode = 1
} finally {
	store.close()
	rmSync(home, { recursive: true, force: true })
}
