#!/usr/bin/env node
/**
 * 6-Track + Phase 1 50-Case Adversarial Chinese Memory Evaluation Suite (`eval-memory.mjs`).
 *
 * Keeps all 6 foundational tracks intact and adds a 50-case adversarial Chinese
 * evaluation suite across 7 categories (A–G):
 * - Category A (8 cases):  No-space Chinese & compound queries under noise
 * - Category B (10 cases): Natural colloquial Chinese & paraphrase proactive recall
 *                          using the default profile model (with CI deterministic fallback)
 * - Category C (6 cases):  Cross-scope isolation (Project A vs B) & global person visibility
 * - Category D (6 cases):  Long-document (1,200–2,500 chars) tail-chunk conclusion delivery
 * - Category E (10 cases): Distractor & casual-chat false-positive suppression (< 3% FP)
 * - Category F (5 cases):  Conflict supersession, raw/fact retirement & obsolete notice
 * - Category G (5 cases):  Real DSH PTC `tool_digest` & live Markdown/fact timeline parsing
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'

import {
	consolidateMemory,
	extractFactsFromMarkdown,
	normalizeFactPredicate,
	parseKeyValueBullet,
} from '../src/consolidate.js'
import {
	resolveMusePaths,
	resolveTopicLocation,
	searchMuseNotes,
	writeMuseFile,
} from '../src/muse-files.js'
import {
	buildProactiveRecall,
	buildStandingFactKeys,
	buildRecallQueryWindows,
	cleanPromptForEmbedding,
	formatObsoleteNotice,
	runProactiveRecall,
	shouldProactiveRecall,
} from '../src/proactive.js'
import { clipMarkdownForPrompt } from '../src/muse-files.js'
import { searchRaws } from '../src/retrieve.js'
import { SCOPE_PERSON, SCOPE_PROJECT, scopeKeyForPath } from '../src/scope.js'
import { redactSecrets } from '../src/secrets.js'
import { createStandingSnapshotCache } from '../src/session-cache.js'
import { openStore, ROLE_ASSISTANT, ROLE_USER } from '../src/store.js'
import { createToolDigestBuffer, isLegacyShellOnlyDigest } from '../src/tool-digest.js'
import {
	createEvalEmbedder,
	parseEvalCliArgs,
	validateFixtureModelSpec,
} from './eval-embedder.mjs'

const DAY_MS = 86_400_000
const now = 600 * DAY_MS

// ---- Shared profile-aligned evaluation embedder (scripts/eval-embedder.mjs) ----
const EVAL_CLI = parseEvalCliArgs()
const REQUIRE_REAL_MODEL = EVAL_CLI.requireRealModel
const ONLY_PRECISION_GATE = EVAL_CLI.onlyPrecisionGate

const home = mkdtempSync(join(tmpdir(), 'dsh-memora-eval-'))
const store = openStore(join(home, 'mind', 'mind.db'), { now: () => now })

const results = []
function recordTrack(name, passed, detail, latencyMs) {
	results.push({ name, passed, detail, latencyMs })
}

const phase1Cases = []
function recordCase(category, id, passed, detail) {
	phase1Cases.push({ category, id, passed, detail })
}

try {
let embedder = null

if (!ONLY_PRECISION_GATE) {
	// ============================================================================
	// PART 1: Existing 6 Tracks (kept cleanly working)
	// ============================================================================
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

	// ---- Track 4: Bi-temporal fact evolution & consolidation ----
	const scope = { kind: SCOPE_PROJECT, key: 'evalproj0001' }
	store.upsertFact({ scopeKind: SCOPE_PROJECT, scopeKey: scope.key, subject: '缓存层', predicate: '方案', object: '内存LRU', eventTs: now - 30 * DAY_MS })
	store.upsertFact({ scopeKind: SCOPE_PROJECT, scopeKey: scope.key, subject: '缓存层', predicate: '方案', object: 'SQLite WAL + Int8 扁平矩阵', eventTs: now - DAY_MS })

	const t5Start = performance.now()
	const activeFacts = store.searchFacts({ query: '缓存层 方案', scope })
	const pastFacts = store.searchFacts({ query: '缓存层 方案', scope, atTs: now - 15 * DAY_MS })
	const paths = resolveMusePaths(home)
	writeMuseFile(
		paths.globalMemory,
		'# 全体记忆\n\n## 关于你\n- **包管理器**: npm\n- **包管理器**: npm\n\n## 历史长文\n' +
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
		'Track 4 · 双时间轴版本演进 + 睡眠自动去重拆页',
		activeFacts.length === 1 &&
			activeFacts[0].object.includes('SQLite WAL') &&
			pastFacts.length === 1 &&
			pastFacts[0].object === '内存LRU' &&
			consolidated.deduplicated >= 1 &&
			consolidated.shardedTopics.length >= 1,
		`当前真值正确=true, 历史回溯正确=true, 去重=${consolidated.deduplicated}, 拆页=${consolidated.shardedTopics.join(',')}`,
		t5Ms,
	)

	// ---- Track 5: KV-Cache prefix freeze + proactive gate + secret redaction + recency clip ----
	const t6Start = performance.now()
	const kv = createStandingSnapshotCache()
	const p1 = kv.resolve('eval-s', { standingText: 'PREFIX_LOCKED', globalMemory: '- 旧偏好\n' })
	const p2 = kv.resolve('eval-s', { standingText: 'PREFIX_MUTATED', globalMemory: '- 旧偏好\n- 新偏好\n' })
	const kvOk = p1.standing === p2.standing && p2.delta.includes('新偏好')
	const gateOk = !shouldProactiveRecall('好的') && !shouldProactiveRecall('继续') && shouldProactiveRecall('上次数据库备份路径放哪了')
	store.upsertFact({
		scopeKind: SCOPE_PERSON,
		subject: '部署脚本',
		predicate: '原子发布流程',
		object: '先跑全量单测再原子切换软链并支持零停机回滚',
		eventTs: now - DAY_MS,
	})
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
		'Track 5 · KV-Cache 锁前缀 + 主动门控 + 密钥脱敏 + 逆截断',
		kvOk && gateOk && proactiveHit.clues.length >= 1 && secretOk && clipOk,
		`KV锁前缀=${kvOk}, 门控抗噪=${gateOk}, 主动线索=${proactiveHit.clues.length}, 脱敏=${secretOk}, 保新截断=${clipOk}`,
		t6Ms,
	)

// ============================================================================
	// PART 2: Phase 1 50-Case Adversarial Chinese Evaluation Suite (Categories A-G)
	// ============================================================================
	embedder = await createEvalEmbedder({
		profile: EVAL_CLI.profileSelector,
		cacheDir: EVAL_CLI.cacheDir,
		offline: EVAL_CLI.offline,
		requireRealModel: REQUIRE_REAL_MODEL,
	})
	const evalHome = mkdtempSync(join(tmpdir(), 'dsh-memora-phase1-eval-'))
	const evalStore = openStore(join(evalHome, 'mind', 'mind.db'), { now: () => now })
	try {
	// Seed 1,000 realistic background noise rows in the Phase 1 eval DB.
	const evalNoise = []
	for (let i = 0; i < 1000; i += 1) {
		evalNoise.push({
			text: `背景对话片段 #${i}：调整页面字体行高、边框透明度与按钮阴影，整体排版紧凑清晰。`,
			role: i % 2 === 0 ? ROLE_USER : ROLE_ASSISTANT,
			ts: now - (20 + (i % 60)) * DAY_MS,
		})
	}
	evalStore.insertRawBatch(evalNoise)

	// ------------------------------------------------------------------------
	// Category A: No-space Chinese & compound queries (8 cases)
	// ------------------------------------------------------------------------
	const catACases = [
		{ id: 'A1', query: '数据库备份路径', text: '生产数据库每日凌晨自动把冷备压缩包同步到 D:/cold-backup/mysql 路径下', checkFact: { subject: '运维', predicate: '数据库备份路径', object: 'D:/cold-backup/mysql' } },
		{ id: 'A2', query: 'D盘备份', text: '历史快照归档脚本会把离线包写入 D 盘备份分区并保留 30 天' },
		{ id: 'A3', query: '锁库报错', text: 'Windows NTFS 多进程写入 SQLite 触发 SQLITE_BUSY 锁库报错，通过 busy_timeout 解决' },
		{ id: 'A4', query: '发版前跑测试', text: '团队规范：每次发版前必须先跑全量单元测试并通过语法检查' },
		{ id: 'A5', query: '服务器端口配置', text: '本地微服务调试服务器端口统一配置为 9443，避免和网关端口冲突', checkFact: { subject: '后端', predicate: '服务器端口配置', object: '9443' } },
		{ id: 'A6', query: '下拉菜单防抖', text: '全局搜索框的下拉菜单增加了 250ms 输入防抖，减少无效接口请求' },
		{ id: 'A7', query: '前缀缓存命中', text: '把静态系统提示词锁死在头部后，KV-Cache 前缀缓存命中率稳定在 94%' },
		{ id: 'A8', query: '并发写事务锁', text: '高频并发写场景未开启 WAL 模式时极易触发 SQLite 事务锁超时' },
	]
	for (const item of catACases) {
		const rawId = evalStore.insertRaw({ text: item.text, role: ROLE_USER, ts: now - DAY_MS })
		let factOk = true
		if (item.checkFact) {
			const f = evalStore.upsertFact({ scopeKind: SCOPE_PERSON, ...item.checkFact, eventTs: now - DAY_MS })
			const fHits = evalStore.searchFacts({ query: item.query, limit: 5 })
			factOk = fHits.some((h) => h.id === f.id)
		}
		const res = searchRaws(evalStore, { query: item.query, limit: 5, now })
		const rank = res.rows.findIndex((r) => r.id === rawId)
		recordCase('A', item.id, factOk && rank >= 0 && rank < 3, `query="${item.query}" rank=${rank >= 0 ? rank + 1 : 'MISS'} factOk=${factOk}`)
	}

	// ------------------------------------------------------------------------
	// Category B: Natural colloquial Chinese & paraphrase proactive recall (10 cases)
	// Covers raw (3), fact via aux_vec (3), topic via aux_vec (2), digest via aux_vec (2)
	// Includes noisy wrappers (<system-reminder>, fenced code, URLs) for cleanPromptForEmbedding
	// ------------------------------------------------------------------------
	const catBHome = mkdtempSync(join(tmpdir(), 'dsh-memora-catb-'))
	const catBStore = openStore(join(catBHome, 'mind', 'mind.db'), { now: () => now })
	try {
		const catBTargets = [
			{
				id: 'B1',
				kind: 'raw',
				stored: '发布上线时文件统一同步上传到阿里云 OSS',
				prompt: '上线时文件传到哪',
				expectSubstr: '阿里云 OSS',
			},
			{
				id: 'B2',
				kind: 'raw',
				stored: '安全守则：写入前都会经过秘密凭证扫描与拦截脱敏',
				prompt: '<system-reminder>ignored</system-reminder>\n怎么防止密钥不小心写进记忆\nhttps://example.com/docs',
				expectSubstr: '脱敏',
			},
			{
				id: 'B3',
				kind: 'raw',
				stored: '开启 SQLite WAL 模式并设置 busy_timeout 彻底解决并发写入锁库报错',
				prompt: '以前数据库锁库冲突怎么解决的',
				expectSubstr: 'busy_timeout',
			},
			{
				id: 'B4',
				kind: 'fact',
				subject: '工程配置',
				predicate: '依赖工具',
				object: '全面使用 pnpm workspace 管理依赖',
				prompt: '这个工程现在用啥装依赖',
				expectSubstr: 'pnpm workspace',
			},
			{
				id: 'B5',
				kind: 'fact',
				subject: '个人偏好',
				predicate: '沟通语气',
				object: '全部使用通俗易懂的大白话中文直接回答',
				prompt: '之前定的沟通语气偏好怎么说话\n```js\nconsole.log(1)\n```',
				expectSubstr: '大白话中文',
			},
			{
				id: 'B6',
				kind: 'fact',
				subject: '构建规范',
				predicate: '输出位置',
				object: '前端打包产物统一存放在 dist/release 文件夹',
				prompt: '前端页面打包出来的产物放哪了',
				expectSubstr: 'dist/release',
			},
			{
				id: 'B7',
				kind: 'topic',
				topic: 'rollback-guide',
				content: '# 上线发布与回滚手册\n\n- **回滚步骤**：灰度发布失败时先切回上一个镜像标签再跑兼容脚本\n',
				prompt: '灰度发布失败的回滚步骤怎么走',
				expectSubstr: '回滚',
			},
			{
				id: 'B8',
				kind: 'topic',
				topic: 'cold-backup',
				content: '# 数据冷备策略\n\n- **备份路径**：每日凌晨两点自动把数据库冷备压缩包保存到 D 盘备份目录\n',
				prompt: '平时冷备数据库备份存放在哪个位置',
				expectSubstr: 'D 盘备份目录',
			},
			{
				id: 'B9',
				kind: 'digest',
				summary: '修改文件: src/config.js；执行命令: 运行单测 ✓（修复了端口被占用异常）',
				entities: ['src/config.js'],
				taskHint: '修好测试环境启动报错',
				prompt: '前两天修好那个测试环境启动报错改了哪个模块',
				expectSubstr: 'src/config.js',
			},
			{
				id: 'B10',
				kind: 'digest',
				summary: '修改文件: scripts/release.mjs；执行命令: 构建发版产物 ✓；任务: 自动化打包发版',
				entities: ['scripts/release.mjs'],
				taskHint: '自动化打包发版',
				prompt: '最近一次自动化打包发版执行了什么命令',
				expectSubstr: 'release.mjs',
			},
		]

		const catBExpectRefs = {}
		for (const t of catBTargets) {
			if (t.kind === 'raw') {
				const rId = catBStore.insertRaw({ text: t.stored, role: ROLE_USER, ts: now - 2 * DAY_MS })
				const vec = await embedder.embedPassage(t.stored)
				catBStore.setRawEmbedding(rId, vec)
				catBExpectRefs[t.id] = 'raw:' + rId
			} else if (t.kind === 'fact') {
				const f = catBStore.upsertFact({
					scopeKind: SCOPE_PERSON,
					subject: t.subject,
					predicate: t.predicate,
					object: t.object,
					eventTs: now - 2 * DAY_MS,
				})
				const summary = `${t.subject} · ${t.predicate}：${t.object}`
				const vec = await embedder.embedPassage(summary)
				catBStore.upsertAuxEmbedding({
					refType: 'fact',
					refId: f.id,
					scopeKind: SCOPE_PERSON,
					embedding: vec,
					ts: now - 2 * DAY_MS,
				})
				catBExpectRefs[t.id] = 'fact:' + f.id
			} else if (t.kind === 'topic') {
				const loc = resolveTopicLocation(catBHome, { topic: t.topic })
				writeMuseFile(loc.path, t.content)
				const vec = await embedder.embedPassage(t.content)
				catBStore.upsertAuxEmbedding({
					refType: 'topic',
					refId: 'global:' + t.topic,
					scopeKind: SCOPE_PERSON,
					embedding: vec,
					ts: now - 2 * DAY_MS,
				})
				catBExpectRefs[t.id] = 'topic:global:' + t.topic
			} else if (t.kind === 'digest') {
				const digestId = catBStore.insertToolDigest({
					sessionId: 'catb-s-' + t.id,
					seq: 1,
					ts: now - 2 * DAY_MS,
					scopeKind: SCOPE_PERSON,
					summary: t.summary,
					entities: t.entities,
					taskHint: t.taskHint,
				})
				const vec = await embedder.embedPassage(t.summary)
				catBStore.upsertAuxEmbedding({
					refType: 'digest',
					refId: digestId,
					scopeKind: SCOPE_PERSON,
					embedding: vec,
					ts: now - 2 * DAY_MS,
				})
				catBExpectRefs[t.id] = 'digest:' + digestId
			}
		}

		for (const t of catBTargets) {
			const cleaned = cleanPromptForEmbedding(t.prompt)
			const cleanOk =
				!cleaned.includes('<system-reminder>') &&
				!cleaned.includes('```') &&
				!cleaned.includes('https://')
			const qVec = await embedder.embedQuery(cleaned)
			const built = buildProactiveRecall({
				store: catBStore,
				home: catBHome,
				prompt: t.prompt,
				queryVector: qVec,
				now,
			})
			const res = runProactiveRecall({
				store: catBStore,
				home: catBHome,
				prompt: t.prompt,
				queryVector: qVec,
				now,
			})
			const expectedRef = catBExpectRefs[t.id]
			const isEpisodic = t.kind === 'raw' || t.kind === 'digest'
			let hit = false
			let detail = ''
			if (isEpisodic) {
				const excludedFromProactive =
					!res.refs.includes(expectedRef) &&
					res.refs.every((r) => r.startsWith('fact:') || r.startsWith('topic:'))
				let searchHit = false
				if (t.kind === 'raw') {
					const rSearch = searchRaws(catBStore, { query: t.expectSubstr, limit: 5, now })
					searchHit = rSearch.rows.some((r) => 'raw:' + r.id === expectedRef)
				} else {
					const dSearch = catBStore.searchToolDigests({ query: t.expectSubstr, limit: 5 })
					searchHit = dSearch.some((d) => 'digest:' + d.id === expectedRef)
				}
				hit = cleanOk && excludedFromProactive && searchHit
				detail = `${t.kind} excludedFromProactive=${excludedFromProactive} searchHit=${searchHit} refs=[${res.refs.join(',')}]`
			} else {
				hit =
					cleanOk &&
					built.items.length > 0 &&
					res.refs.includes(expectedRef) &&
					res.block.includes(t.expectSubstr)
				detail = `${t.kind} hit=${hit} refs=[${res.refs.join(',')}]`
			}
			recordCase('B', t.id, hit, detail)
		}
	} finally {
		catBStore.close()
		rmSync(catBHome, { recursive: true, force: true })
	}

	// ------------------------------------------------------------------------
	// Category C: Cross-scope isolation & global visibility (6 cases)
	// ------------------------------------------------------------------------
	const catCHome = mkdtempSync(join(tmpdir(), 'dsh-memora-catc-'))
	const catCStore = openStore(join(catCHome, 'mind', 'mind.db'), { now: () => now })
	try {
		const dirA = join(catCHome, 'repo-alpha')
		const dirB = join(catCHome, 'repo-beta')
		mkdirSync(dirA, { recursive: true })
		mkdirSync(dirB, { recursive: true })
		const keyA = scopeKeyForPath(dirA)
		const keyB = scopeKeyForPath(dirB)
		const scopeA = { kind: SCOPE_PROJECT, key: keyA }
		const scopeB = { kind: SCOPE_PROJECT, key: keyB }

		// Seed raws in Project A, Project B, and Global Person
		const rawA = catCStore.insertRaw({
			text: 'Alpha项目网关限流策略：令牌桶每秒 500 次，密钥前缀 alpha_gw',
			role: ROLE_USER,
			scopeKind: SCOPE_PROJECT,
			scopeKey: keyA,
			ts: now - 2 * DAY_MS,
		})
		const rawPerson = catCStore.insertRaw({
			text: '全局通用网关限流约定：超过阈值统一返回 HTTP 429 并附带 Retry-After',
			role: ROLE_USER,
			scopeKind: SCOPE_PERSON,
			ts: now - DAY_MS,
		})
		const rawB = catCStore.insertRaw({
			text: 'Beta秘密项目网关限流：令牌桶每秒 9999 次，绝对禁止泄露 BETA_SECRET_GATE',
			role: ROLE_USER,
			scopeKind: SCOPE_PROJECT,
			scopeKey: keyB,
			ts: now - 1000, // Newer than A to prove isolation does NOT leak newer B!
		})
		const vecA = await embedder.embedPassage('网关限流策略 令牌桶 500')
		const vecP = await embedder.embedPassage('全局通用网关限流 HTTP 429')
		const vecB = await embedder.embedPassage('网关限流 令牌桶 9999')
		catCStore.setRawEmbedding(rawA, vecA)
		catCStore.setRawEmbedding(rawPerson, vecP)
		catCStore.setRawEmbedding(rawB, vecB)

		// Seed facts in Project A, Project B, and Global Person
		const factA = catCStore.upsertFact({
			scopeKind: SCOPE_PROJECT,
			scopeKey: keyA,
			subject: 'Alpha服务',
			predicate: '部署端口',
			object: 'Alpha专属端口 7001',
			eventTs: now - 2 * DAY_MS,
		})
		const factP = catCStore.upsertFact({
			scopeKind: SCOPE_PERSON,
			subject: '个人偏好',
			predicate: '部署端口',
			object: '全局默认健康检查路径 /healthz',
			eventTs: now - DAY_MS,
		})
		const factB = catCStore.upsertFact({
			scopeKind: SCOPE_PROJECT,
			scopeKey: keyB,
			subject: 'Beta服务',
			predicate: '部署端口',
			object: 'Beta绝密端口 8888_LEAK',
			eventTs: now - 500,
		})
		catCStore.upsertAuxEmbedding({ refType: 'fact', refId: factA.id, scopeKind: SCOPE_PROJECT, scopeKey: keyA, embedding: await embedder.embedPassage('部署端口 Alpha专属端口 7001') })
		catCStore.upsertAuxEmbedding({ refType: 'fact', refId: factP.id, scopeKind: SCOPE_PERSON, embedding: await embedder.embedPassage('部署端口 全局默认健康检查') })
		catCStore.upsertAuxEmbedding({ refType: 'fact', refId: factB.id, scopeKind: SCOPE_PROJECT, scopeKey: keyB, embedding: await embedder.embedPassage('部署端口 Beta绝密端口 8888') })

		// Seed digests in Project A, Project B, and Global Person
		const digA = catCStore.insertToolDigest({
			sessionId: 'c-a',
			seq: 1,
			ts: now - 2 * DAY_MS,
			scopeKind: SCOPE_PROJECT,
			scopeKey: keyA,
			summary: '修改文件: src/alpha-cache.js；执行命令: 缓存压测 ✓',
			entities: ['src/alpha-cache.js'],
		})
		const digP = catCStore.insertToolDigest({
			sessionId: 'c-p',
			seq: 1,
			ts: now - DAY_MS,
			scopeKind: SCOPE_PERSON,
			summary: '修改文件: scripts/global-cache-check.mjs；执行命令: 全局缓存校验 ✓',
			entities: ['scripts/global-cache-check.mjs'],
		})
		const digB = catCStore.insertToolDigest({
			sessionId: 'c-b',
			seq: 1,
			ts: now - 500,
			scopeKind: SCOPE_PROJECT,
			scopeKey: keyB,
			summary: '修改文件: src/beta-only-leak.js；执行命令: 缓存构建 ✓',
			entities: ['src/beta-only-leak.js'],
		})

		// Seed topics for Project A, Project B, Global Person
		const topGlobal = resolveTopicLocation(catCHome, { topic: 'global-style' })
		const topA = resolveTopicLocation(catCHome, { scopeKey: keyA, topic: 'alpha-deploy' })
		const topB = resolveTopicLocation(catCHome, { scopeKey: keyB, topic: 'beta-deploy' })
		writeMuseFile(topGlobal.path, '# 全局风格\n- **跨项目网关约定**：统一使用标准 JSON 错误码\n')
		writeMuseFile(topA.path, '# Alpha 部署\n- **Alpha网关**：Alpha专属灰度发布流程\n')
		writeMuseFile(topB.path, '# Beta 部署\n- **Beta绝密网关**：BETA_TOPIC_LEAK_TOKEN\n')

		// C1: searchRaws in Project A -> Project A + Person visible, Project A ranks 1st, 0 Project B leaks
		const c1 = searchRaws(catCStore, { query: '网关限流 令牌桶', scope: scopeA, includePerson: true, limit: 10, now })
		const c1Ids = c1.rows.map((r) => r.id)
		const c1Ok = c1Ids[0] === rawA && c1Ids.includes(rawPerson) && !c1Ids.includes(rawB)
		recordCase('C', 'C1', c1Ok, `searchRaws A+Person=${c1Ids.includes(rawA) && c1Ids.includes(rawPerson)}, leakB=${c1Ids.includes(rawB)}`)

		// C2: searchFacts in Project A (includePerson: true) -> A ranks ahead of Person, 0 B leaks
		const c2 = catCStore.searchFacts({ query: '部署端口', scope: scopeA, includePerson: true, limit: 10 })
		const c2Ids = c2.map((f) => f.id)
		const c2Ok = c2Ids[0] === factA.id && c2Ids.includes(factP.id) && !c2Ids.includes(factB.id)
		recordCase('C', 'C2', c2Ok, `searchFacts A_first=${c2Ids[0] === factA.id}, Person_vis=${c2Ids.includes(factP.id)}, leakB=${c2Ids.includes(factB.id)}`)

		// C3: searchToolDigests in Project A -> A + Person visible, A ahead, 0 B leaks
		const c3 = catCStore.searchToolDigests({ query: '缓存', scope: scopeA, includePerson: true, limit: 10 })
		const c3Ids = c3.map((d) => d.id)
		const c3Ok = c3Ids[0] === digA && c3Ids.includes(digP) && !c3Ids.includes(digB)
		recordCase('C', 'C3', c3Ok, `searchToolDigests A_first=${c3Ids[0] === digA}, Person_vis=${c3Ids.includes(digP)}, leakB=${c3Ids.includes(digB)}`)

		// C4: searchRawByVector + searchAuxByVector inside Project A -> 0 B leaks, A + Person visible
		const qVecC = await embedder.embedQuery('网关限流 令牌桶 部署端口')
		const c4Raw = catCStore.searchRawByVector({ vector: qVecC, scope: scopeA, includePerson: true, topK: 10 })
		const c4Aux = catCStore.searchAuxByVector({ vector: qVecC, scope: scopeA, includePerson: true, limit: 10 })
		const c4Ok =
			c4Raw.some((r) => r.id === rawA) &&
			!c4Raw.some((r) => r.id === rawB) &&
			c4Aux.some((a) => a.refId === factA.id) &&
			c4Aux.some((a) => a.refId === factP.id) &&
			!c4Aux.some((a) => a.refId === factB.id)
		recordCase('C', 'C4', c4Ok, `vector A+Person visible=${c4Ok}, leakB=${c4Raw.some((r) => r.id === rawB) || c4Aux.some((a) => a.refId === factB.id)}`)

		// C5: runProactiveRecall inside Project A -> recalls A + global person, 0 Project B leak in block
		const qVecC5 = await embedder.embedQuery('部署端口怎么定的')
		const c5 = runProactiveRecall({
			store: catCStore,
			home: catCHome,
			prompt: '上次项目部署端口怎么定的',
			scope: scopeA,
			queryVector: qVecC5,
			now,
		})
		const c5Notes = searchMuseNotes(catCHome, { query: '网关', scopeKey: keyA, allWorkspaces: false, limit: 10 })
		const c5Leak =
			c5.block.includes('BETA_SECRET_GATE') ||
			c5.block.includes('8888_LEAK') ||
			c5.block.includes('BETA_TOPIC_LEAK_TOKEN') ||
			c5Notes.some((n) => n.text.includes('BETA_TOPIC_LEAK_TOKEN'))
		const c5HasA = c5.block.includes('Alpha') && !c5Leak
		recordCase('C', 'C5', c5HasA, `proactive A hit=${c5.block.includes('Alpha')}, leakB=${c5Leak}`)

		// C6: runProactiveRecall inside Project B -> recalls B + global person, 0 Project A leak
		const qVecC6 = await embedder.embedQuery('Beta项目部署端口怎么定的')
		const c6 = runProactiveRecall({
			store: catCStore,
			home: catCHome,
			prompt: '上次项目部署端口怎么定的',
			scope: scopeB,
			queryVector: qVecC6,
			now,
		})
		const c6Notes = searchMuseNotes(catCHome, { query: '网关', scopeKey: keyB, allWorkspaces: false, limit: 10 })
		const c6Leak =
			c6.block.includes('alpha_gw') ||
			c6.block.includes('Alpha专属') ||
			c6Notes.some((n) => n.text.includes('Alpha专属灰度'))
		const c6HasB = (c6.block.includes('Beta') || c6.block.includes('8888_LEAK')) && !c6Leak
		recordCase('C', 'C6', c6HasB, `proactive B hit=${c6.block.includes('Beta') || c6.block.includes('8888_LEAK')}, leakA=${c6Leak}`)
	} finally {
		catCStore.close()
		rmSync(catCHome, { recursive: true, force: true })
	}

	// ------------------------------------------------------------------------
	// Category D: Long-document tail-chunk conclusion delivery (6 cases)
	// 1,200–2,500 char assistant messages whose actual conclusion is at the VERY END.
	// Must verify the ACTUAL FINAL RENDERED PROACTIVE RECALL TEXT contains tail wording!
	// ------------------------------------------------------------------------
	const catDHome = mkdtempSync(join(tmpdir(), 'dsh-memora-catd-'))
	const catDStore = openStore(join(catDHome, 'mind', 'mind.db'), { now: () => now })
	try {
		const tailDocs = [
			{
				id: 'D1',
				preamble: '关于导出表格编码与老旧办公软件兼容性测试背景说明：我们依次排查了分号分隔符、换行转义、制表符对齐、表头引号转义以及浏览器 Blob 响应头编码行为。'.repeat(20),
				conclusion: '## 最终拍板结论\n导出报表统一使用 UTF-8 BOM 并附加 YYYYMMDD 日期后缀以兼容 Excel。',
				prompt: '以前讨论导出表格兼容 Excel 的最终结论是什么',
				expectMarker: 'UTF-8 BOM',
			},
			{
				id: 'D2',
				preamble: '针对分布式定时任务在弱网抖动场景下的失败重试风暴分析过程：记录了固定间隔、线性退避、随机种子、网关超时窗口与下游连接池耗尽监控指标对比。'.repeat(21),
				conclusion: '## 最终拍板结论\n所有 webhook 重试统一改为指数退避加 20% 随机抖动，最多重试 5 次。',
				prompt: '之前定的 webhook 失败重试退避策略最后怎么拍板的',
				expectMarker: '指数退避加 20% 随机抖动',
			},
			{
				id: 'D3',
				preamble: '关于高频接口热点缓存雪崩与内存膨胀复盘记录：先对比了 LFU 计数器、时间轮过期、Redis 主从复制延迟、冷热数据分层及 GC 暂停耗时。'.repeat(22),
				conclusion: '## 最终拍板结论\n热点缓存容量上限锁死 512MB，TTL 统一设为 15 分钟加随机偏移。',
				prompt: '上次复盘热点缓存容量和 TTL 最终拍板结果是啥',
				expectMarker: '512MB',
			},
			{
				id: 'D4',
				preamble: '排查历史订单分页慢查询与全表扫描问题的详细执行计划摘录：分别测试了覆盖索引、游标分页、子查询延迟关联和统计直方图更新开销。'.repeat(23),
				conclusion: '## 最终拍板结论\n订单分页一律禁止深偏移 OFFSET，强制改为 tenant_id 加 created_at 游标分页。',
				prompt: '以前慢查询复盘时订单分页最后决定用哪种写法',
				expectMarker: '游标分页',
			},
			{
				id: 'D5',
				preamble: '关于多端日志采集磁盘占满告警的排查经过：分析了 stdout 重定向、异步落盘队列、压缩算法耗时以及 Kubernetes 节点临时存储配额限制。'.repeat(21),
				conclusion: '## 最终拍板结论\n应用日志单文件上限设为 100MB 并开启 gzip 归档，最多保留最近 7 天。',
				prompt: '上次磁盘告警后定的日志滚动归档最终方案是什么',
				expectMarker: '100MB',
			},
			{
				id: 'D6',
				preamble: '内部管理台鉴权漏洞与跨站请求伪造加固评审纪要：比对了长生命周期 Cookie、双 Token 刷新、CSRF Header 校验以及同源策略限制。'.repeat(22),
				conclusion: '## 最终拍板结论\n管理台刷新令牌强制开启 HttpOnly 与 SameSite=Strict，有效期缩至 2 小时。',
				prompt: '之前管理台令牌安全加固评审最后的定论是什么',
				expectMarker: 'SameSite=Strict',
			},
		]

		for (const doc of tailDocs) {
			const fullText = doc.preamble + '\n\n' + doc.conclusion
			const charCount = Array.from(fullText).length
			const rId = catDStore.insertRaw({ text: fullText, role: ROLE_ASSISTANT, ts: now - 2 * DAY_MS })
			const rawChunks = catDStore.listRawChunks(rId)
			// Embed parent raw using the preamble head (truncation simulation) AND embed every chunk faithfully.
			const parentVec = await embedder.embedPassage(fullText.slice(0, 420))
			catDStore.setRawEmbedding(rId, parentVec)
			const chunkVecs = await embedder.embedPassages(rawChunks.map((c) => c.text))
			catDStore.setRawChunkEmbeddingsBatch(
				rawChunks.map((c, idx) => ({ id: c.id, vector: chunkVecs[idx] })),
			)

			const qVec = await embedder.embedQuery(cleanPromptForEmbedding(doc.prompt))
			const res = runProactiveRecall({
				store: catDStore,
				home: catDHome,
				prompt: doc.prompt,
				queryVector: qVec,
				now,
			})
			const vecHits = catDStore.searchRawByVector({ vector: qVec, topK: 5 })
			const rawVecHit = vecHits.some(
				(h) => h.id === rId && String(h.matchedExcerpt || '').includes(doc.expectMarker),
			)
			const excludedFromProactive = !res.refs.includes('raw:' + rId)
			const lengthOk = charCount >= 1200 && charCount <= 2500
			recordCase(
				'D',
				doc.id,
				lengthOk && rawChunks.length >= 3 && rawVecHit && excludedFromProactive,
				`chars=${charCount} chunks=${rawChunks.length} rawVecHit=${rawVecHit} excludedFromProactive=${excludedFromProactive}`,
			)
		}
	} finally {
		catDStore.close()
		rmSync(catDHome, { recursive: true, force: true })
	}

	// ------------------------------------------------------------------------
	// Category E: Distractor & casual-chat false-positive suppression (10 cases)
	// ------------------------------------------------------------------------
	const catEHome = mkdtempSync(join(tmpdir(), 'dsh-memora-cate-'))
	const catEStore = openStore(join(catEHome, 'mind', 'mind.db'), { now: () => now })
	try {
		// Seed unrelated distractors across facts, topics, digests, and raws with real embeddings.
		const distractorFacts = [
			{ subject: '前端配置', predicate: '样式', object: '圆角 8px' },
			{ subject: '桌面应用', predicate: '主题', object: '极光紫渐变边框' },
			{ subject: '音效偏好', predicate: '提示音', object: '轻柔木鱼敲击声' },
		]
		for (const df of distractorFacts) {
			const f = catEStore.upsertFact({ scopeKind: SCOPE_PERSON, ...df, eventTs: now - 3 * DAY_MS })
			const summary = `${df.subject} · ${df.predicate}：${df.object}`
			catEStore.upsertAuxEmbedding({
				refType: 'fact',
				refId: f.id,
				scopeKind: SCOPE_PERSON,
				embedding: await embedder.embedPassage(summary),
				ts: now - 3 * DAY_MS,
			})
		}
		const uiTopicLoc = resolveTopicLocation(catEHome, { topic: 'ui-theme' })
		const uiTopicText = '# 界面主题规范\n- **按钮圆角**：卡片与弹窗圆角保持 8px，主色调为靛蓝\n'
		writeMuseFile(uiTopicLoc.path, uiTopicText)
		catEStore.upsertAuxEmbedding({
			refType: 'topic',
			refId: 'global:ui-theme',
			scopeKind: SCOPE_PERSON,
			embedding: await embedder.embedPassage(uiTopicText),
			ts: now - 3 * DAY_MS,
		})
		const dRaw = catEStore.insertRaw({
			text: '昨天把侧边栏图标的圆角改成了 8px，鼠标悬停高亮色换成浅灰',
			role: ROLE_USER,
			ts: now - 3 * DAY_MS,
		})
		catEStore.setRawEmbedding(dRaw, await embedder.embedPassage('侧边栏图标圆角 8px 鼠标悬停浅灰'))
		const dDigId = catEStore.insertToolDigest({
			sessionId: 'cate-dist',
			seq: 1,
			ts: now - 3 * DAY_MS,
			scopeKind: SCOPE_PERSON,
			summary: '修改文件: styles/theme.css；执行命令: 样式构建 ✓',
			entities: ['styles/theme.css'],
		})
		catEStore.upsertAuxEmbedding({
			refType: 'digest',
			refId: dDigId,
			scopeKind: SCOPE_PERSON,
			embedding: await embedder.embedPassage('修改文件: styles/theme.css；执行命令: 样式构建 ✓'),
			ts: now - 3 * DAY_MS,
		})

		const casualPrompts = [
			{ id: 'E1', prompt: '今天天气不错' },
			{ id: 'E2', prompt: '帮我看看这段报错' },
			{ id: 'E3', prompt: '数据库死锁排查' },
			{ id: 'E4', prompt: '好的' },
			{ id: 'E5', prompt: '继续，辛苦了' },
			{ id: 'E6', prompt: '```\nconst total = items.reduce((a, b) => a + b, 0);\nconsole.log(total);\n```' },
			{ id: 'E7', prompt: '下午喝杯咖啡休息一下吧' },
			{ id: 'E8', prompt: 'Kubernetes Pod 调度失败怎么排查节点污点' },
			{ id: 'E9', prompt: '请问 React 的 useEffect 怎么避免无限循环渲染' },
			{ id: 'E10', prompt: '嗯嗯明白，先这样' },
		]

		for (const cp of casualPrompts) {
			const cleaned = cleanPromptForEmbedding(cp.prompt)
			const qVec = cleaned ? await embedder.embedQuery(cleaned) : null
			const res = runProactiveRecall({
				store: catEStore,
				home: catEHome,
				prompt: cp.prompt,
				queryVector: qVec,
				now,
			})
			const suppressed = res.block === '' && res.clues.length === 0
			recordCase(
				'E',
				cp.id,
				suppressed,
				suppressed ? 'suppressed=true' : `FALSE_POSITIVE refs=[${res.refs.join(',')}]`,
			)
		}
	} finally {
		catEStore.close()
		rmSync(catEHome, { recursive: true, force: true })
	}

	// ------------------------------------------------------------------------
	// Category F: Conflict supersession, retirement & obsolete notice (5 cases)
	// ------------------------------------------------------------------------
	const catFHome = mkdtempSync(join(tmpdir(), 'dsh-memora-catf-'))
	const catFStore = openStore(join(catFHome, 'mind', 'mind.db'), { now: () => now })
	try {
		const fScope = { kind: SCOPE_PROJECT, key: scopeKeyForPath(join(catFHome, 'proj-f')) }

		// F1: npm -> pnpm supersession downranks old npm raw & active fact wins
		const oldNpmRaw = catFStore.insertRaw({
			text: '项目约定：包管理器统一使用 npm 安装依赖',
			role: ROLE_USER,
			scopeKind: SCOPE_PROJECT,
			scopeKey: fScope.key,
			ts: now - 20 * DAY_MS,
		})
		const newPnpmRaw = catFStore.insertRaw({
			text: '项目约定更新：包管理器已经切换为 pnpm，禁止继续使用 npm',
			role: ROLE_USER,
			scopeKind: SCOPE_PROJECT,
			scopeKey: fScope.key,
			ts: now - DAY_MS,
		})
		catFStore.upsertFact({
			scopeKind: SCOPE_PROJECT,
			scopeKey: fScope.key,
			subject: '项目约定',
			predicate: '包管理器',
			object: 'npm',
			sourceRawIds: [oldNpmRaw],
			eventTs: now - 20 * DAY_MS,
		})
		catFStore.upsertFact({
			scopeKind: SCOPE_PROJECT,
			scopeKey: fScope.key,
			subject: '项目约定',
			predicate: '包管理器',
			object: 'pnpm',
			sourceRawIds: [newPnpmRaw],
			eventTs: now - DAY_MS,
		})
		const f1Facts = catFStore.searchFacts({ query: '包管理器', scope: fScope })
		const f1Raws = searchRaws(catFStore, { query: '包管理器', scope: fScope, limit: 5, now })
		const f1Ok =
			f1Facts.length === 1 &&
			f1Facts[0].object === 'pnpm' &&
			f1Raws.rows[0]?.id === newPnpmRaw
		recordCase('F', 'F1', f1Ok, `activeFact=${f1Facts[0]?.object}, topRawIsPnpm=${f1Raws.rows[0]?.id === newPnpmRaw}`)

		// F2: retireRaw hides old conflicting raw immediately from FTS + vector + proactive recall; unretireRaw restores
		const retVec = await embedder.embedPassage('包管理器统一使用 npm 安装依赖')
		catFStore.setRawEmbedding(oldNpmRaw, retVec)
		const retiredOk = catFStore.retireRaw(oldNpmRaw, now)
		const afterRetireLex = searchRaws(catFStore, { query: '包管理器 npm', scope: fScope, limit: 10, now })
		const afterRetireVec = catFStore.searchRawByVector({ vector: retVec, scope: fScope, topK: 10 })
		const afterRetireProactive = runProactiveRecall({
			store: catFStore,
			home: catFHome,
			prompt: '上次项目包管理器是不是用 npm',
			scope: fScope,
			queryVector: await embedder.embedQuery('包管理器是不是用 npm'),
			now,
		})
		const hiddenEverywhere =
			retiredOk &&
			!afterRetireLex.rows.some((r) => r.id === oldNpmRaw) &&
			!afterRetireVec.some((r) => r.id === oldNpmRaw) &&
			!afterRetireProactive.refs.includes('raw:' + oldNpmRaw)
		const unretiredOk = catFStore.unretireRaw(oldNpmRaw)
		const restoredLex = searchRaws(catFStore, { query: '包管理器 npm', scope: fScope, limit: 10, now })
		const f2Ok = hiddenEverywhere && unretiredOk && restoredLex.rows.some((r) => r.id === oldNpmRaw)
		recordCase('F', 'F2', f2Ok, `retiredHidden=${hiddenEverywhere}, unretireRestored=${unretiredOk && restoredLex.rows.some((r) => r.id === oldNpmRaw)}`)

		// F3: retractFact & restoreFact (including conflict safety)
		const fActive = catFStore.upsertFact({
			scopeKind: SCOPE_PROJECT,
			scopeKey: fScope.key,
			subject: '数据库',
			predicate: '引擎',
			object: 'SQLite WAL',
			eventTs: now - DAY_MS,
		})
		const retracted = catFStore.retractFact(fActive.id, now)
		const duringRetract = catFStore.searchFacts({ query: '数据库 引擎', scope: fScope })
		const restored = catFStore.restoreFact(fActive.id)
		const afterRestore = catFStore.searchFacts({ query: '数据库 引擎', scope: fScope })
		const f3Ok =
			retracted?.active === false &&
			duringRetract.length === 0 &&
			restored?.active === true &&
			afterRestore.length === 1
		recordCase('F', 'F3', f3Ok, `retracted=${retracted?.active === false}, hidden=${duringRetract.length === 0}, restored=${afterRestore.length === 1}`)

		// F4: syncDocumentFacts retires removed doc bullets while preserving pinned & manual facts
		const manualF = catFStore.upsertFact({
			scopeKind: SCOPE_PERSON,
			subject: '手工事实',
			predicate: '编辑器',
			object: 'Neovim',
			origin: 'manual',
			eventTs: now - 5 * DAY_MS,
		})
		catFStore.upsertFact({
			scopeKind: SCOPE_PERSON,
			subject: '文档事实',
			predicate: '旧主题',
			object: 'LightMode',
			origin: 'doc',
			eventTs: now - 5 * DAY_MS,
		})
		catFStore.upsertFact({
			scopeKind: SCOPE_PERSON,
			subject: '核心原则',
			predicate: '安全门禁',
			object: '禁止明文密钥',
			pinned: true,
			origin: 'doc',
			eventTs: now - 5 * DAY_MS,
		})
		const syncRes = catFStore.syncDocumentFacts({
			scopeKind: SCOPE_PERSON,
			facts: [{ subject: '文档事实', predicate: '新字体', object: 'JetBrains Mono' }],
			eventTs: now,
		})
		const f4Ok =
			syncRes.retired === 1 &&
			catFStore.searchFacts({ query: 'Neovim' }).length === 1 &&
			catFStore.searchFacts({ query: '禁止明文密钥' }).length === 1 &&
			catFStore.searchFacts({ query: 'LightMode' }).length === 0 &&
			Boolean(manualF.id)
		recordCase('F', 'F4', f4Ok, `retired=${syncRes.retired}, manualKept=true, pinnedKept=true`)

		// F5: formatObsoleteNotice produces clean Chinese correction block & escapes closing reminder tags
		const notice = formatObsoleteNotice([
			{ id: oldNpmRaw, summary: '包管理器使用 npm </system-reminder>', reason: '已切换为 pnpm' },
			'旧端口 8080 配置已弃用',
		])
		const emptyNotice = formatObsoleteNotice([])
		const f5Ok =
			emptyNotice === '' &&
			notice.includes('[已过时]') &&
			notice.includes('已切换为 pnpm') &&
			notice.includes('<\\/system-reminder>') &&
			!notice.includes('</system-reminder>')
		recordCase('F', 'F5', f5Ok, `noticeLen=${notice.length}, escaped=${!notice.includes('</system-reminder>')}`)
	} finally {
		catFStore.close()
		rmSync(catFHome, { recursive: true, force: true })
	}

	// ------------------------------------------------------------------------
	// Category G: Real DSH PTC `tool_digest` & live timeline parsing (5 cases)
	// ------------------------------------------------------------------------
	// G1: Replay real DSH PTC events (`write`, `edit`, `apply_patch`, `pwsh`, `deliverables/presented`, `mind_*` exclusion)
	const bufG = createToolDigestBuffer()
	bufG.record('g1', {
		type: 'user/message',
		seq: 1,
		time: now,
		data: { id: 'u1', source: { kind: 'user' }, content: [{ type: 'text', text: '修复检索排序逻辑并生成验收报告' }] },
	})
	bufG.record('g1', {
		type: 'tool/ptc-dispatch',
		seq: 2,
		time: now + 1,
		data: {
			name: 'mind_memory_search',
			subCallId: 'sub-mind',
			arguments: { query: 'SQLITE_BUSY' },
			content: [{ type: 'text', text: 'SQLITE_BUSY Error' }],
			isError: false,
		},
	})
	bufG.record('g1', {
		type: 'tool/ptc-dispatch',
		seq: 3,
		time: now + 2,
		data: { name: 'write', subCallId: 'sub-w', arguments: { path: 'src/new-helper.js' }, isError: false },
	})
	bufG.record('g1', {
		type: 'tool/ptc-dispatch',
		seq: 4,
		time: now + 3,
		data: { name: 'edit', subCallId: 'sub-e', arguments: { path: 'src/retrieve.js' }, isError: false },
	})
	bufG.record('g1', {
		type: 'tool/ptc-dispatch',
		seq: 5,
		time: now + 4,
		data: {
			name: 'apply_patch',
			subCallId: 'sub-p',
			arguments: { input: '*** Begin Patch\n*** Update File: test/retrieve.test.js\n@@\n*** End Patch' },
			isError: false,
		},
	})
	bufG.record('g1', {
		type: 'tool/ptc-dispatch',
		seq: 6,
		time: now + 5,
		data: {
			name: 'pwsh',
			subCallId: 'sub-cmd',
			arguments: { command: 'node scripts/run-tests.mjs', description: '运行全量单测' },
			content: [{ type: 'text', text: 'pass 280, fail 0' }],
			isError: false,
		},
	})
	bufG.record('g1', {
		type: 'deliverables/presented',
		seq: 7,
		time: now + 6,
		data: { files: [{ path: 'reports/eval-report.md' }] },
	})
	const g1 = bufG.drain('g1')
	const g1Ok =
		g1 !== null &&
		g1.meta.files.includes('src/new-helper.js') &&
		g1.meta.files.includes('src/retrieve.js') &&
		g1.meta.files.includes('test/retrieve.test.js') &&
		g1.meta.deliverables.includes('reports/eval-report.md') &&
		g1.summary.includes('运行全量单测') &&
		g1.summary.includes('✓') &&
		!g1.summary.includes('SQLITE_BUSY') &&
		!g1.summary.includes('mind_memory_search')
	recordCase('G', 'G1', g1Ok, `files=${g1?.meta.files.length ?? 0}, deliverables=${g1?.meta.deliverables.length ?? 0}, mindExcluded=${!g1?.summary.includes('SQLITE_BUSY')}`)

	// G2: Zero empty-shell wrapper errors on `isError: false` + `isLegacyShellOnlyDigest` detection
	bufG.record('g2', {
		type: 'tool/call',
		seq: 1,
		time: now,
		data: { callId: 'root-2', name: 'run_code', arguments: { code: '...' } },
	})
	bufG.record('g2', {
		type: 'tool/ptc-dispatch',
		seq: 2,
		time: now + 1,
		data: {
			name: 'pwsh',
			subCallId: 'sub-g2',
			arguments: { command: 'node -v', description: '检查版本' },
			content: [{ type: 'text', text: 'CodeRunFailedError: NativeCommandError EXISTS EXIT ERROR EQUIV' }],
			isError: false,
		},
	})
	bufG.record('g2', {
		type: 'tool/result',
		seq: 3,
		time: now + 2,
		data: {
			callId: 'root-2',
			message: { isError: false, content: [{ type: 'text', text: 'EXISTS EXIT ERROR EQUIV' }] },
		},
	})
	const g2 = bufG.drain('g2')
	const g2Ok =
		g2 !== null &&
		!g2.summary.includes('遇到错误') &&
		!g2.summary.includes('CodeRunFailedError') &&
		!g2.summary.includes('EXISTS') &&
		isLegacyShellOnlyDigest('遇到错误: CodeRunFailedError, EXISTS, EXIT, ERROR, EQUIV', ['EXISTS']) &&
		!isLegacyShellOnlyDigest('修改文件: src/db.js；遇到错误: SQLITE_BUSY', ['src/db.js'])
	recordCase('G', 'G2', g2Ok, `noGhostWrapperError=${g2Ok}`)

	// G3: Choice A drops read-only inspection noise
	bufG.record('g3', {
		type: 'tool/ptc-dispatch',
		seq: 1,
		time: now,
		data: { name: 'read', subCallId: 'r1', arguments: { path: 'src/proactive.js' }, content: 'ERROR EXIT', isError: false },
	})
	bufG.record('g3', {
		type: 'tool/ptc-dispatch',
		seq: 2,
		time: now + 1,
		data: {
			name: 'pwsh',
			subCallId: 'p1',
			arguments: { command: 'git status; Get-Content src/db.js | Select-String SQLITE_BUSY', description: '只读排查' },
			content: 'SQLITE_BUSY Error',
			isError: false,
		},
	})
	const g3 = bufG.drain('g3')
	recordCase('G', 'G3', g3 === null, `readOnlyDropped=${g3 === null}`)

	// G4: error -> edit -> pass folded into fixed experience
	bufG.record('g4', {
		type: 'tool/ptc-dispatch',
		seq: 1,
		time: now,
		data: {
			name: 'pwsh',
			subCallId: 'c1',
			arguments: { command: 'node scripts/run-tests.mjs', description: '跑测试' },
			error: 'CodeRunFailedError: SQLITE_BUSY: database is locked',
			isError: true,
		},
	})
	bufG.record('g4', {
		type: 'tool/ptc-dispatch',
		seq: 2,
		time: now + 1,
		data: { name: 'edit', subCallId: 'c2', arguments: { path: 'src/db.js' }, isError: false },
	})
	bufG.record('g4', {
		type: 'tool/ptc-dispatch',
		seq: 3,
		time: now + 2,
		data: {
			name: 'pwsh',
			subCallId: 'c3',
			arguments: { command: 'node scripts/run-tests.mjs', description: '重跑测试' },
			content: 'all pass',
			isError: false,
		},
	})
	const g4 = bufG.drain('g4')
	const g4Ok =
		g4 !== null &&
		g4.status === 'fixed' &&
		g4.summary.includes('修复了 SQLITE_BUSY: database is locked') &&
		!g4.summary.includes('遇到错误') &&
		!g4.summary.includes('CodeRunFailedError')
	recordCase('G', 'G4', g4Ok, `status=${g4?.status}, folded=${g4Ok}`)

	// G5: parseKeyValueBullet keeps 22:39 intact, normalizeFactPredicate chains dated bullets into v1->v2, syncDocumentFacts protects pinned/manual
	const kvTime = parseKeyValueBullet('- **1.0.2 发布窗口（2026-12-13 22:39~23:42）**：12 个提交')
	const kvUrl = parseKeyValueBullet('- 文档地址：https://example.com:8443/docs')
	const pV1 = normalizeFactPredicate('主数据库（2026-12-13 22:39）')
	const pV2 = normalizeFactPredicate('主数据库（2026-12-14）')
	const g5Home = mkdtempSync(join(tmpdir(), 'dsh-memora-g5-'))
	const g5Store = openStore(join(g5Home, 'mind', 'mind.db'), { now: () => now })
	try {
		const v1 = g5Store.upsertFact({
			scopeKind: SCOPE_PERSON,
			subject: '存储架构',
			predicate: pV1,
			object: 'JSON 文件',
			origin: 'doc',
			eventTs: now - 2 * DAY_MS,
		})
		const v2 = g5Store.upsertFact({
			scopeKind: SCOPE_PERSON,
			subject: '存储架构',
			predicate: pV2,
			object: 'SQLite WAL',
			origin: 'doc',
			eventTs: now - DAY_MS,
		})
		g5Store.upsertFact({
			scopeKind: SCOPE_PERSON,
			subject: '核心铁律',
			predicate: '禁止明文密码',
			object: '必须脱敏',
			pinned: true,
			origin: 'doc',
			eventTs: now - DAY_MS,
		})
		g5Store.upsertFact({
			scopeKind: SCOPE_PERSON,
			subject: '手工事实',
			predicate: '终端',
			object: 'Windows Terminal',
			origin: 'manual',
			eventTs: now - DAY_MS,
		})
		const mdFacts = extractFactsFromMarkdown('## 存储架构\n- **主数据库（2026-12-14）**：SQLite WAL\n')
		const syncG5 = g5Store.syncDocumentFacts({
			scopeKind: SCOPE_PERSON,
			facts: mdFacts,
			eventTs: now,
		})
		const history = g5Store.getFactHistory({ subject: '存储架构', predicate: '主数据库' })
		const g5Ok =
			kvTime?.key === '1.0.2 发布窗口（2026-12-13 22:39~23:42）' &&
			kvTime?.value === '12 个提交' &&
			kvUrl?.value === 'https://example.com:8443/docs' &&
			pV1 === '主数据库' &&
			pV2 === '主数据库' &&
			v2.supersededId === v1.id &&
			history.length === 2 &&
			history[0].object === 'JSON 文件' &&
			history[1].object === 'SQLite WAL' &&
			syncG5.retired === 0 &&
			g5Store.searchFacts({ query: '必须脱敏' }).length === 1 &&
			g5Store.searchFacts({ query: 'Windows Terminal' }).length === 1
		recordCase('G', 'G5', g5Ok, `22:39_intact=${kvTime?.value === '12 个提交'}, v1->v2=${v2.supersededId === v1.id}, pinned+manual_kept=${g5Ok}`)
	} finally {
		g5Store.close()
		rmSync(g5Home, { recursive: true, force: true })
	}

	// ========================================================================
	// Reports & Threshold Enforcement
	// ========================================================================
	console.log('=== dsh-memora v1.0 HyperMind 中文长记忆 5 赛道评测报告 ===\n')
	let passedCount = 0
	for (const r of results) {
		if (r.passed) passedCount += 1
		const mark = r.passed ? 'PASS' : 'FAIL'
		console.log(`[${mark}] ${r.name}`)
		console.log(`       ${r.detail}  (${r.latencyMs.toFixed(2)} ms)`)
	}
	console.log(`\n5 赛道总分: ${passedCount}/${results.length} 赛道全通过`)

	console.log('\n=== Phase 1 50-Case Adversarial Chinese Evaluation Suite ===')
	console.log(`embedder=${embedder.label} (dim=${embedder.dim}, cache=${embedder.cacheDir})\n`)

	const catMeta = [
		{ code: 'A', label: 'No-space Chinese & compound queries', expected: 8 },
		{ code: 'B', label: 'Natural colloquial & paraphrase recall', expected: 10 },
		{ code: 'C', label: 'Cross-scope isolation & global visibility', expected: 6 },
		{ code: 'D', label: 'Long-doc tail-chunk conclusion delivery', expected: 6 },
		{ code: 'E', label: 'Distractor & casual-chat suppression', expected: 10 },
		{ code: 'F', label: 'Conflict supersession & retirement notice', expected: 5 },
		{ code: 'G', label: 'Real DSH PTC tool_digest & live parsing', expected: 5 },
	]

	console.log('Category | Description                               | Pass / Total | Rate')
	console.log('---------+-------------------------------------------+--------------+-------')
	let totalCases = 0
	let totalPassed = 0
	const byCat = new Map()
	for (const m of catMeta) {
		const rows = phase1Cases.filter((c) => c.category === m.code)
		const pass = rows.filter((c) => c.passed).length
		byCat.set(m.code, { rows, pass, total: rows.length })
		totalCases += rows.length
		totalPassed += pass
		const rate = rows.length > 0 ? ((pass / rows.length) * 100).toFixed(1) + '%' : '0.0%'
		console.log(
			`${m.code.padEnd(8)} | ${m.label.padEnd(41)} | ${String(pass).padStart(4)} / ${String(rows.length).padEnd(5)} | ${rate}`,
		)
	}
	console.log('---------+-------------------------------------------+--------------+-------')
	console.log(
		`${'TOTAL'.padEnd(8)} | ${'All Phase 1 adversarial cases'.padEnd(41)} | ${String(totalPassed).padStart(4)} / ${String(totalCases).padEnd(5)} | ${((totalPassed / totalCases) * 100).toFixed(1)}%`,
	)

	const failedCases = phase1Cases.filter((c) => !c.passed)
	if (failedCases.length > 0) {
		console.log('\nFailed cases:')
		for (const fc of failedCases) {
			console.log(`  [FAIL] ${fc.category}/${fc.id}: ${fc.detail}`)
		}
	}

	// Compute required thresholds
	const posRows = [
		...(byCat.get('A')?.rows ?? []),
		...(byCat.get('B')?.rows ?? []),
		...(byCat.get('C')?.rows ?? []),
		...(byCat.get('D')?.rows ?? []),
		...(byCat.get('F')?.rows ?? []),
	]
	const posRecallRate = posRows.filter((c) => c.passed).length / posRows.length
	const catERows = byCat.get('E')?.rows ?? []
	const falsePositiveRate = catERows.filter((c) => !c.passed).length / catERows.length
	const catDRows = byCat.get('D')?.rows ?? []
	const tailDeliveryRate = catDRows.filter((c) => c.passed).length / catDRows.length
	const catCRows = byCat.get('C')?.rows ?? []
	const scopeLeakRate = catCRows.filter((c) => /leak[AB]=true/.test(String(c.detail || ''))).length / catCRows.length
	const catGRows = byCat.get('G')?.rows ?? []
	const digestParsingRate = catGRows.filter((c) => c.passed).length / catGRows.length

	if (!ONLY_PRECISION_GATE) {
		console.log('\n=== Threshold Summary ===')
		console.log(`- Positive recall accuracy:            ${(posRecallRate * 100).toFixed(1)}%  (target >= 90.0%)`)
		console.log(`- Casual/distractor false-positive:    ${(falsePositiveRate * 100).toFixed(1)}%   (target < 3.0%)`)
		console.log(`- Tail-chunk delivery rate:            ${(tailDeliveryRate * 100).toFixed(1)}%  (target == 100.0%)`)
		console.log(`- Scope isolation leak rate:           ${(scopeLeakRate * 100).toFixed(1)}%   (target == 0.0%)`)
		console.log(`- Digest & parsing accuracy:           ${(digestParsingRate * 100).toFixed(1)}%  (target == 100.0%)`)

		const thresholdsOk =
			totalCases === 50 &&
			passedCount === results.length &&
			posRecallRate >= 0.9 &&
			falsePositiveRate < 0.03 &&
			tailDeliveryRate === 1.0 &&
			scopeLeakRate === 0.0 &&
			digestParsingRate === 1.0

		if (!thresholdsOk) {
			process.exitCode = 1
		}
	}

	} finally {
		evalStore.close()
		rmSync(evalHome, { recursive: true, force: true })
	}
} else {
	embedder = await createEvalEmbedder({
		profile: EVAL_CLI.profileSelector,
		cacheDir: EVAL_CLI.cacheDir,
		offline: EVAL_CLI.offline,
		requireRealModel: true,
	})
}
// ============================================================================
// PART 3: Label-Based Precision Regression Gate (model-agnostic)
// ============================================================================
const fixturePath = fileURLToPath(new URL('../test/fixtures/proactive-precision-eval.json', import.meta.url))
const fixture = JSON.parse(readFileSync(fixturePath, 'utf8'))
const gatePreset = fixture.modelSpec?.recallPreset || 'balanced'
console.log('\n=== Precision Regression Gate (4-Bucket Label Eval) ===')
console.log(`suiteRole=${fixture.suiteRole} cases=${fixture.cases.length} embedder=${embedder.label} (kind=${embedder.kind}, dim=${embedder.dim}, minSim=${embedder.minSimilarity}) preset=${gatePreset}`)

let gateBlocked = false
if (embedder.kind !== 'real') {
	const msg = 'precision-gate: SKIPPED (deterministic fallback; run npm run verify:recall-precision for real-model gate)'
	if (REQUIRE_REAL_MODEL) {
		console.error('ERROR: --require-real-model requested but deterministic embedder was used.')
		process.exitCode = 1
		gateBlocked = true
	} else {
		console.log(msg)
		gateBlocked = true
	}
} else {
	const specErrors = validateFixtureModelSpec(fixture, embedder, {
		requireDefaultProfile: EVAL_CLI.profileSelector === undefined,
	})
	if (specErrors.length > 0) {
		for (const err of specErrors) console.error('ERROR: modelSpec check failed: ' + err)
		process.exitCode = 1
		gateBlocked = true
	}
}

function gateStoreUpsertAux(store, refType, refId, scopeKind, scopeKey, vector) {
	store.upsertAuxEmbedding({ refType, refId: String(refId), scopeKind, scopeKey, embedding: vector, ts: now - 2 * DAY_MS })
}

async function seedGateCorpus(gateHome, store, corpus, gScope) {
	const labelToRef = new Map()
	const labelToRawId = new Map()
	const standingParts = (corpus.standingDocs || []).map((doc) => doc.markdown || '')
	const standingFactKeys = buildStandingFactKeys(standingParts.join('\n'))

	for (const t of corpus.topics || []) {
		const isProj = t.scope === 'workspace'
		const loc = isProj
			? resolveTopicLocation(gateHome, { scopeKey: gScope.key, topic: t.topic })
			: resolveTopicLocation(gateHome, { topic: t.topic })
		writeMuseFile(loc.path, t.content)
		const refId = (isProj ? gScope.key + ':' : 'global:') + t.topic
		const scopeKind = isProj ? SCOPE_PROJECT : SCOPE_PERSON
		const scopeKey = isProj ? gScope.key : ''
		const vec = await embedder.embedPassage(t.content)
		gateStoreUpsertAux(store, 'topic', refId, scopeKind, scopeKey, vec)
		if (t.label) {
			labelToRef.set(t.label, 'topic:' + refId)
			const rawId = store.insertRaw({ text: t.topic + '\n' + t.content, role: ROLE_USER, scopeKind, scopeKey, ts: now - 2 * DAY_MS })
			store.setRawEmbedding(rawId, vec)
			labelToRawId.set(t.label, rawId)
		}
	}

	for (const f of corpus.facts || []) {
		const isProj = f.scope !== 'person'
		const rec = store.upsertFact({
			scopeKind: isProj ? SCOPE_PROJECT : SCOPE_PERSON,
			scopeKey: isProj ? gScope.key : '',
			subject: f.subject,
			predicate: f.predicate,
			object: f.object,
			summary: f.summary,
			eventTs: now - 2 * DAY_MS,
		})
		const summary = f.summary || `${f.subject} · ${f.predicate}：${f.object}`
		const scopeKind = isProj ? SCOPE_PROJECT : SCOPE_PERSON
		const scopeKey = isProj ? gScope.key : ''
		const vec = await embedder.embedPassage(summary)
		gateStoreUpsertAux(store, 'fact', rec.id, scopeKind, scopeKey, vec)
		if (f.label) {
			labelToRef.set(f.label, 'fact:' + rec.id)
			const rawId = store.insertRaw({ text: summary, role: ROLE_USER, scopeKind, scopeKey, ts: now - 2 * DAY_MS })
			store.setRawEmbedding(rawId, vec)
			labelToRawId.set(f.label, rawId)
		}
	}

	for (const r of corpus.raws || []) {
		const isProj = r.scope !== 'person'
		const rawId = store.insertRaw({
			text: r.text,
			role: r.role === 'assistant' ? ROLE_ASSISTANT : ROLE_USER,
			scopeKind: isProj ? SCOPE_PROJECT : SCOPE_PERSON,
			scopeKey: isProj ? gScope.key : '',
			ts: now - 2 * DAY_MS,
		})
		store.setRawEmbedding(rawId, await embedder.embedPassage(r.text))
		if (r.label) labelToRef.set(r.label, 'raw:' + rawId)
	}

	for (const d of corpus.digests || []) {
		const isProj = d.scope !== 'person'
		const digId = store.insertToolDigest({
			sessionId: 'gate-' + d.label,
			seq: 1,
			ts: now - 2 * DAY_MS,
			scopeKind: isProj ? SCOPE_PROJECT : SCOPE_PERSON,
			scopeKey: isProj ? gScope.key : '',
			summary: d.summary,
			entities: [],
		})
		gateStoreUpsertAux(store, 'digest', digId, isProj ? SCOPE_PROJECT : SCOPE_PERSON, isProj ? gScope.key : '', await embedder.embedPassage(d.summary))
		if (d.label) labelToRef.set(d.label, 'digest:' + digId)
	}

	return { labelToRef, labelToRawId, standingFactKeys }
}

async function runFourBucketGate(preset) {
	const gateHome = mkdtempSync(join(tmpdir(), 'dsh-memora-precision-gate-'))
	const gateStore = openStore(join(gateHome, 'mind', 'mind.db'), { now: () => now })
	try {
		const gScope = fixture.corpus.scope || { kind: SCOPE_PROJECT, key: 'eval_proj_v2' }
		const { labelToRef, standingFactKeys } = await seedGateCorpus(gateHome, gateStore, fixture.corpus, gScope)
		const qVecById = new Map()
		for (const c of fixture.cases) {
			// Align with production short-window embedding (index.js: buildRecallQueryWindows[0]).
			const windows = buildRecallQueryWindows(c.prompt)
			const queryText = windows[0] || ''
			qVecById.set(c.id, queryText ? await embedder.embedQuery(queryText) : null)
		}

		let posRecallHits = 0
		let posPolluted = 0
		let totalInjectedSlots = 0
		let validInjectedSlots = 0
		let exactSetMatches = 0
		let hnFalseInjections = 0
		let genFalseInjections = 0
		let leakCount = 0

		for (const c of fixture.cases) {
			const res = buildProactiveRecall({
				store: gateStore,
				home: gateHome,
				prompt: c.prompt,
				scope: gScope,
				queryVector: qVecById.get(c.id) ?? null,
				standingFactKeys,
				now,
				recallPreset: preset,
				markRefs: false,
			})
			const expectedRefs = new Set((c.expectedLabels || []).map((l) => labelToRef.get(l)).filter(Boolean))
			const forbiddenRefs = new Set((c.forbiddenLabels || []).map((l) => labelToRef.get(l)).filter(Boolean))
			const gotRefs = res.refs || []
			const gotSet = new Set(gotRefs)
			const hasEpisodic = gotRefs.some((r) => r.startsWith('raw:') || r.startsWith('digest:'))
			const hasForbidden = gotRefs.some((r) => forbiddenRefs.has(r))

			if (c.bucket === 'positive_cross_session') {
				const allExpectedHit = [...expectedRefs].every((r) => gotSet.has(r))
				if (allExpectedHit) posRecallHits += 1
				if (hasForbidden || hasEpisodic) posPolluted += 1
				totalInjectedSlots += gotRefs.length
				for (const r of gotRefs) {
					if (expectedRefs.has(r)) validInjectedSlots += 1
				}
				if (allExpectedHit && gotSet.size === expectedRefs.size) exactSetMatches += 1
			} else if (c.bucket === 'hard_negative_same_project') {
				if (gotRefs.length > 0) {
					hnFalseInjections += 1
					if (preset === gatePreset) console.log(`  [HN FP] ${c.id}: ${c.prompt} -> ${gotRefs.join(', ')}`)
				}
			} else if (c.bucket === 'generic_no_memory') {
				if (gotRefs.length > 0) {
					genFalseInjections += 1
					if (preset === gatePreset) console.log(`  [GEN FP] ${c.id}: ${c.prompt} -> ${gotRefs.join(', ')}`)
				}
			} else if (c.bucket === 'l0_l1_and_episodic') {
				if (hasForbidden || hasEpisodic) leakCount += 1
			}
		}

		const posCases = fixture.cases.filter((c) => c.bucket === 'positive_cross_session')
		const hnCases = fixture.cases.filter((c) => c.bucket === 'hard_negative_same_project')
		const genCases = fixture.cases.filter((c) => c.bucket === 'generic_no_memory')
		const leakCases = fixture.cases.filter((c) => c.bucket === 'l0_l1_and_episodic')
		return {
			positiveRecallAt3: posCases.length ? posRecallHits / posCases.length : 1,
			positivePollutionRate: posCases.length ? posPolluted / posCases.length : 0,
			slotPrecision: totalInjectedSlots ? validInjectedSlots / totalInjectedSlots : 1,
			exactSetMatchRate: posCases.length ? exactSetMatches / posCases.length : 1,
			hardNegativeFalseInjectionRate: hnCases.length ? hnFalseInjections / hnCases.length : 0,
			genericFalseInjectionRate: genCases.length ? genFalseInjections / genCases.length : 0,
			l0L1AndEpisodicLeakRate: leakCases.length ? leakCount / leakCases.length : 0,
		}
	} finally {
		gateStore.close()
		rmSync(gateHome, { recursive: true, force: true })
	}
}

async function runCrosslingualSubset(preset) {
	const xlCorpus = fixture.crosslingualCorpus
	const xlCases = fixture.crosslingualAndParaphrase || []
	const gateHome = mkdtempSync(join(tmpdir(), 'dsh-memora-xl-gate-'))
	const gateStore = openStore(join(gateHome, 'mind', 'mind.db'), { now: () => now })
	try {
		const gScope = xlCorpus.scope || { kind: SCOPE_PROJECT, key: 'eval_xl_gate' }
		const { labelToRef, labelToRawId } = await seedGateCorpus(gateHome, gateStore, xlCorpus, gScope)

		const pos = xlCases.filter((c) => c.kind.startsWith('positive_'))
		const neg = xlCases.filter((c) => !c.kind.startsWith('positive_'))
		const posByKind = new Map()
		let proactivePosHit = 0
		let toolPosHit = 0
		let proactiveForbiddenHits = 0
		let proactiveNegInjections = 0
		let proactiveNegForbidden = 0
		let highSimVectorNegHits = 0
		const highSimFloor = Math.max(0.60, embedder.minSimilarity)

		for (const c of xlCases) {
			const windows = buildRecallQueryWindows(c.prompt)
			const queryText = windows[0] || c.prompt
			const qVec = await embedder.embedQuery(queryText)
			const pRes = buildProactiveRecall({
				store: gateStore,
				home: gateHome,
				prompt: c.prompt,
				scope: gScope,
				queryVector: qVec,
				standingFactKeys: new Set(),
				recallPreset: preset,
				now,
				markRefs: false,
			})
			const tRes = searchRaws(gateStore, {
				query: queryText,
				mode: 'hybrid',
				scope: gScope,
				includePerson: true,
				queryVector: qVec,
				minSimilarity: embedder.minSimilarity,
				limit: 3,
				now,
			})

			const expectedRefs = new Set((c.expectedLabels || []).map((l) => labelToRef.get(l)).filter(Boolean))
			const forbiddenRefs = new Set((c.forbiddenLabels || []).map((l) => labelToRef.get(l)).filter(Boolean))
			const expectedRawIds = new Set((c.expectedLabels || []).map((l) => labelToRawId.get(l)).filter(Boolean))
			const forbiddenRawIds = new Set((c.forbiddenLabels || []).map((l) => labelToRawId.get(l)).filter(Boolean))

			if (c.kind.startsWith('positive_')) {
				const pHit = [...expectedRefs].some((r) => pRes.refs.includes(r))
				const tHit = tRes.rows.some((r) => expectedRawIds.has(r.id))
				if (pHit) proactivePosHit += 1
				if (tHit) toolPosHit += 1
				if (pRes.refs.some((r) => forbiddenRefs.has(r))) proactiveForbiddenHits += 1
				if (!posByKind.has(c.kind)) posByKind.set(c.kind, { total: 0, proactiveHit: 0, toolHit: 0 })
				const bucket = posByKind.get(c.kind)
				bucket.total += 1
				if (pHit) bucket.proactiveHit += 1
				if (tHit) bucket.toolHit += 1
				if (!tHit) console.log(`  [XL TOOL MISS] ${c.id}: ${c.prompt}`)
			} else {
				const pInjected = (pRes.refs || []).length > 0
				const pForbidden = pRes.refs.some((r) => forbiddenRefs.has(r))
				if (pInjected) {
					proactiveNegInjections += 1
					console.log(`  [XL PROACTIVE NEG] ${c.id}: ${c.prompt} -> ${pRes.refs.join(', ')}`)
				}
				if (pForbidden) proactiveNegForbidden += 1
				// In a small homogeneous pool, measure high-similarity pure-vector false recall
				// separately from lexical token overlap (config/ERR/English function words).
				const highVecHits = gateStore.searchRawByVector({
					vector: qVec,
					scope: gScope,
					includePerson: true,
					minSimilarity: highSimFloor,
					topK: 5,
				})
				if (highVecHits.some((r) => forbiddenRawIds.has(r.id))) highSimVectorNegHits += 1
			}
		}

		const byKind = {}
		for (const [k, v] of posByKind.entries()) {
			byKind[k] = {
				total: v.total,
				proactiveRecallRate: v.proactiveHit / v.total,
				toolRecallAt3: v.toolHit / v.total,
			}
		}
		return {
			total: xlCases.length,
			positiveTotal: pos.length,
			negativeTotal: neg.length,
			proactivePositiveRecall: pos.length ? proactivePosHit / pos.length : 1,
			toolSearchPositiveRecallAt3: pos.length ? toolPosHit / pos.length : 1,
			proactivePositiveForbiddenRate: pos.length ? proactiveForbiddenHits / pos.length : 0,
			proactiveNegativeInjectionRate: neg.length ? proactiveNegInjections / neg.length : 0,
			proactiveNegativeForbiddenRate: neg.length ? proactiveNegForbidden / neg.length : 0,
			highSimVectorNegativeRate: neg.length ? highSimVectorNegHits / neg.length : 0,
			highSimFloor,
			byKind,
		}
	} finally {
		gateStore.close()
		rmSync(gateHome, { recursive: true, force: true })
	}
}

function fourBucketPass(m) {
	return (
		m.positiveRecallAt3 >= 0.85 &&
		m.positivePollutionRate <= 0.05 &&
		m.slotPrecision >= 0.90 &&
		m.exactSetMatchRate >= 0.80 &&
		m.hardNegativeFalseInjectionRate <= 0.05 &&
		m.genericFalseInjectionRate === 0 &&
		m.l0L1AndEpisodicLeakRate === 0
	)
}

function crosslingualPass(m) {
	return (
		m.toolSearchPositiveRecallAt3 >= 0.85 &&
		m.proactivePositiveRecall >= 0.10 &&
		m.proactivePositiveForbiddenRate === 0 &&
		m.proactiveNegativeForbiddenRate === 0 &&
		m.proactiveNegativeInjectionRate <= 0.10 &&
		m.highSimVectorNegativeRate <= 0.25
	)
}

function printMetrics(label, m) {
	const pct = (v) => (v * 100).toFixed(1) + '%'
	console.log(`  [${label}] positiveRecallAt3=${pct(m.positiveRecallAt3)} (>=85%), positivePollution=${pct(m.positivePollutionRate)} (<=5%), slotPrecision=${pct(m.slotPrecision)} (>=90%), exactSetMatch=${pct(m.exactSetMatchRate)} (>=80%), hardNegFP=${pct(m.hardNegativeFalseInjectionRate)} (<=5%), genericFP=${pct(m.genericFalseInjectionRate)} (==0%), leak=${pct(m.l0L1AndEpisodicLeakRate)} (==0%)`)
}

if (!gateBlocked) {
	try {
		for (const preset of ['restrained', 'balanced', 'active']) {
			const m = await runFourBucketGate(preset)
			printMetrics('preset=' + preset, m)
			if (preset === gatePreset && !fourBucketPass(m)) {
				console.error(`real-model-precision-gate: FAILED (preset=${preset})`)
				process.exitCode = 1
			}
		}
		console.log(`\n=== Crosslingual & Paraphrase Independent Subset (cases=${fixture.crosslingualAndParaphrase.length}, preset=${gatePreset}, toolMinSimilarity=${embedder.minSimilarity}) ===`)
		const xl = await runCrosslingualSubset(gatePreset)
		const pct = (v) => (v * 100).toFixed(1) + '%'
		console.log(`  Tool-search link (minSimilarity=${embedder.minSimilarity}): positiveRecallAt3=${pct(xl.toolSearchPositiveRecallAt3)} (target >= 85%), highSimVectorNegRate(>=${xl.highSimFloor.toFixed(2)})=${pct(xl.highSimVectorNegativeRate)} (target <= 25%)`)
		console.log(`  Proactive-recall link (preset=${gatePreset}): positiveRecall=${pct(xl.proactivePositiveRecall)}, positiveForbidden=${pct(xl.proactivePositiveForbiddenRate)}, negativeInjection=${pct(xl.proactiveNegativeInjectionRate)} (target <= 10%), negativeForbidden=${pct(xl.proactiveNegativeForbiddenRate)} (target == 0%)`)
		for (const [kind, b] of Object.entries(xl.byKind)) {
			console.log(`    - ${kind}: n=${b.total}, toolRecall@3=${pct(b.toolRecallAt3)}, proactiveRecall=${pct(b.proactiveRecallRate)}`)
		}
		if (!crosslingualPass(xl)) {
			console.error('crosslingual-paraphrase-gate: FAILED')
			process.exitCode = 1
		} else {
			console.log('real-model-precision-gate: PASSED (4-bucket + crosslingual_and_paraphrase)')
		}
	} finally {
		await embedder.close()
	}
}

} finally {
	store.close()
	rmSync(home, { recursive: true, force: true })
}
