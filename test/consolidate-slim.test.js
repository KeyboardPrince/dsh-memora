import { PROTECTED_LABELS, consolidateMemory, consolidateMemoryWithSemantic, deduplicateMarkdown, extractFactsFromMarkdown, normalizeFactPredicate, parseKeyValueBullet } from '../src/consolidate.js'
import { GLOBAL_MEMORY_PROMPT_MAX_CHARS, listTopicMemories, listTopicNames, readMuseFile, resetMuseFileCache, resolveMusePaths, resolveWorkspaceMemoryLocation, writeMuseFile } from '../src/muse-files.js'
import { PANEL_ROUTE, createPanelHandler } from '../src/panel.js'
import { searchRaws } from '../src/retrieve.js'
import { SCOPE_PROJECT } from '../src/scope.js'
import { createConsolidateSnapshot, inspectConsolidateSnapshot, listConsolidateSnapshots, undoConsolidation } from '../src/slim-snapshots.js'
import { ROLE_ASSISTANT, ROLE_USER, openStore } from '../src/store.js'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

/**
 * Phase 2 consolidation engine redline tests:
 * protected labels, pinned/indented block immunity, duplicate/conflict radar,
 * selectedIds, semantic vectors, incremental cold/hot sharding, topic self-dedupe,
 * dryRun zero-write, snapshot undo, and fact sync.
 */

const DAY_MS = 86_400_000
const WORDS = ['缓存', '路由', '队列', '索引', '日志', '监控', '打包', '部署', '测试', '认证', '网关', '调度', '存储', '备份', '迁移', '限流', '熔断', '告警', '追踪', '审计', '鉴权', '加密', '分片', '复制', '回滚', '灰度', '压测', '快照', '巡检', '归档']

function pad2(n) {
	return String(n).padStart(2, '0')
}

function longBullet(i, date, tokens = 46) {
	const parts = []
	for (let k = 0; k < tokens; k += 1) {
		parts.push(WORDS[(i * 7 + k * 5) % WORDS.length] + (i * 37 + k * 11))
	}
	const dateTail = date ? '（' + date + '）' : ''
	return '- **' + WORDS[i % WORDS.length] + '_条目_' + i + dateTail + '**：' + parts.join(' ') + ' 参数配置与演练记录说明_' + i
}

function withHome(fn) {
	const home = mkdtempSync(join(tmpdir(), 'dsh-consolidate-slim-'))
	const store = openStore(join(home, 'mind', 'mind.db'))
	return Promise.resolve()
		.then(() => fn({ home, store }))
		.finally(() => {
			try { store.close() } catch { /* ignore */ }
			resetMuseFileCache()
			rmSync(home, { recursive: true, force: true })
		})
}

test('protected labels never auto-delete, including multiple attention/pitfall entries; ordinary same-key duplicates still dedupe', () => {
	assert.ok(PROTECTED_LABELS.includes('注意'))
	assert.ok(PROTECTED_LABELS.includes('避坑'))
	const md = [
		'# 全体记忆',
		'',
		'## 跨项目记忆',
		'- 注意：备份前必须先停服务',
		'- 注意：不要直接删除 WAL 文件',
		'- 注意事项：升级前先做只读副本',
		'- 避坑：Windows 下 npm 要用 npm.cmd',
		'- 避坑：路径包含空格必须加引号',
		'- 踩坑：不要把凭据写进提交',
		'- **原则**：宁可多问一句也不猜',
		'- 待办：给索引补回归测试',
		'- 建议：长文档按条拆分',
		'- 提醒：周五晚上别做大迁移',
		'- 风险：删表前核对备份',
		'- 禁止：禁止 force push 主分支',
		'- 约定：提交信息用中文',
		'- **避坑记录**：迁移前先快照',
		'- **数据库**：SQLite 本地库',
		'- **数据库**：SQLite 本地库',
		'',
	].join('\n')
	const dedup = deduplicateMarkdown(md)
	assert.equal(dedup.retired.length, 1, 'only the ordinary duplicate is retired')
	assert.match(dedup.retired[0].oldLine, /数据库/)
	assert.equal((dedup.content.match(/- 注意：/g) ?? []).length, 2)
	assert.equal((dedup.content.match(/避坑/g) ?? []).length, 3)
	assert.match(dedup.content, /禁止 force push 主分支/)
	assert.match(dedup.content, /待办：给索引补回归测试/)
	assert.ok(dedup.protectedEntries.length >= 13)
	assert.ok(dedup.protectedEntries.every((e) => e.protected === true))
	assert.equal(dedup.protectedSkipped, dedup.protectedEntries.length)
})

test('same-key versions/digits are conflicts, and protected labels without a colon still guard their blocks', () => {
	const md = [
		'# 全体记忆',
		'',
		'## 技术栈',
		'- **样式方案**：Tailwind CSS v3',
		'- **样式方案**：Tailwind CSS v4',
		'- **监听端口**：服务监听 8080 端口',
		'- **监听端口**：服务监听 8081 端口',
		'- 注意事项 没有冒号的保护条目也要保留',
		'- 注意事项 没有冒号的保护条目也要保留',
		'',
	].join('\n')
	const dedup = deduplicateMarkdown(md)
	assert.equal(dedup.retired.length, 0)
	const conflicts = dedup.items.filter((i) => i.kind === 'conflict')
	assert.equal(conflicts.length, 2)
	assert.ok(conflicts.every((i) => i.defaultSelected === false))
	assert.equal((dedup.content.match(/Tailwind CSS v[34]/g) ?? []).length, 2)
	assert.equal((dedup.content.match(/监听 808[01] 端口/g) ?? []).length, 2)
	assert.equal((dedup.content.match(/没有冒号的保护条目/g) ?? []).length, 2)
	assert.ok(dedup.protectedEntries.some((e) => e.line.includes('注意事项 没有冒号')))
})

test('pinned bullets and blocks with a pin anywhere (including child lines) are immune to dedupe', () => {
	const md = [
		'# 全体记忆',
		'',
		'## 关于你',
		'- **数据库**：PostgreSQL',
		'- **数据库**：PostgreSQL [pin]',
		'- 重要约定：先备份再改库 📌',
		'- 重要约定：先备份再改库',
		'- 整块首行：带子项的置顶块',
		'  - [pin] 子项里出现置顶标记也算整块置顶',
		'  - 子项二',
		'- 整块首行：带子项的置顶块',
		'  - 子项二',
		'',
	].join('\n')
	const dedup = deduplicateMarkdown(md)
	assert.equal(dedup.retired.length, 0)
	assert.equal((dedup.content.match(/PostgreSQL/g) ?? []).length, 2)
	assert.equal((dedup.content.match(/重要约定：先备份再改库/g) ?? []).length, 2)
	assert.equal((dedup.content.match(/整块首行：带子项的置顶块/g) ?? []).length, 2)
	assert.match(dedup.content, /子项里出现置顶标记/)
	assert.match(dedup.content, /子项二/)
})

test('indented sub-lists are an indivisible block: dedupe retires or keeps the whole block', () => {
	const md = [
		'# 全员记忆',
		'',
		'## 架构',
		'- **数据库**：SQLite',
		'  - 旧块独有子项A',
		'    - 旧块独有三级子项',
		'- 普通独立条目',
		'- **数据库**：SQLite',
		'  - 新块附带子项',
		'',
	].join('\n')
	const dedup = deduplicateMarkdown(md)
	assert.equal(dedup.retired.length, 1)
	assert.match(dedup.retired[0].oldBlock, /旧块独有子项A/)
	assert.match(dedup.retired[0].oldBlock, /旧块独有三级子项/)
	assert.equal(dedup.content.includes('旧块独有子项A'), false)
	assert.equal(dedup.content.includes('旧块独有三级子项'), false)
	assert.match(dedup.content, /新块附带子项/)
	assert.match(dedup.content, /普通独立条目/)
	assert.equal(dedup.content.includes('  - 旧块'), false)
})

test('autoSafeOnly keeps differently-keyed structured facts even when their values are identical', async () => {
	await withHome(async ({ home }) => {
		const paths = resolveMusePaths(home)
		const original = [
			'# 全体记忆',
			'',
			'## 跨项目规则',
			'- **生产环境缓存**：redis://10.0.0.8:6379/0',
			'- **预发环境缓存**：redis://10.0.0.8:6379/0',
			'',
		].join('\n')
		writeMuseFile(paths.globalMemory, original)

		const report = consolidateMemory({ home, dryRun: false, autoSafeOnly: true, now: 1_700_000_000_000 })
		assert.equal(report.deduplicated, 0)
		const after = readMuseFile(paths.globalMemory).content
		assert.match(after, /生产环境缓存/)
		assert.match(after, /预发环境缓存/)
		assert.equal((after.match(/redis:\/\/10\.0\.0\.8:6379\/0/g) ?? []).length, 2)
	})
})

test('consolidateMemory and extractFactsFromMarkdown treat fenced code blocks as opaque', async () => {
	await withHome(async ({ home, store }) => {
		const paths = resolveMusePaths(home)
		const backtickFence = [
			'```bash',
			'## 假标题',
			'- npm run build',
			'- npm run build',
			'- **port**：3000',
			'- 示例状态（2020-01-01）：不应被归档',
			'```',
		].join('\n')
		const tildeFence = [
			'~~~text',
			'## 另一个假标题',
			'- **secret_port**：9999',
			'~~~~',
		].join('\n')
		const original = [
			'# 全体记忆',
			'',
			'## 当前高层状态',
			'- 近期状态（2026-12-20）：保留',
			backtickFence,
			tildeFence,
			'',
		].join('\n')
		writeMuseFile(paths.globalMemory, original)

		const factsBefore = extractFactsFromMarkdown(original, '全局偏好')
		assert.equal(factsBefore.some((f) => f.predicate === 'port' || f.predicate === 'secret_port'), false)
		assert.equal(factsBefore.some((f) => f.subject === '假标题' || f.subject === '另一个假标题'), false)

		const report = consolidateMemory({
			home,
			store,
			dryRun: false,
			autoSafeOnly: true,
			archiveStaleDays: 30,
			now: Date.parse('2026-12-22T00:00:00Z'),
		})
		assert.equal(report.deduplicated, 0)
		assert.equal(report.archivedStaleCount, 0)
		const after = readMuseFile(paths.globalMemory).content
		assert.ok(after.includes(backtickFence), 'backtick fence content stays byte-for-byte identical')
		assert.ok(after.includes(tildeFence), 'tilde fence content stays byte-for-byte identical')
		const factsAfter = extractFactsFromMarkdown(after, '全局偏好')
		assert.equal(factsAfter.some((f) => f.predicate === 'port' || f.predicate === 'secret_port'), false)
		assert.equal(factsAfter.some((f) => f.subject === '假标题' || f.subject === '另一个假标题'), false)
		assert.deepEqual(listTopicMemories(home), [])
	})
})

test('radar: obvious duplicates are green/defaultSelected, conflicts are yellow/defaultSelected false and not auto-deleted', async () => {
	await withHome(async ({ home }) => {
		const paths = resolveMusePaths(home)
		const original = [
			'# 全体记忆',
			'',
			'## 关于你',
			'- **数据库**：PostgreSQL 16 主库',
			'- **数据库**：PostgreSQL 16 主库',
			'- **缓存**：Redis 本地缓存',
			'- **缓存**：Memcached 分布式缓存',
			'',
		].join('\n')
		writeMuseFile(paths.globalMemory, original)

		const report = consolidateMemory({ home, dryRun: true, now: 1_700_000_000_000 })
		assert.equal(report.dryRun, true)
		assert.equal(report.snapshotId, null)
		assert.equal(report.deduplicated, 1)
		assert.equal(report.items.length, 2)
		assert.deepEqual(report.radar, report.items)
		assert.equal(report.conflicts.length, 1)
		const dup = report.items.find((i) => i.kind === 'duplicate')
		const conflict = report.items.find((i) => i.kind === 'conflict')
		assert.ok(dup)
		assert.ok(conflict)
		assert.equal(dup.defaultSelected, true)
		assert.equal(conflict.defaultSelected, false)
		assert.equal(conflict.section, '关于你')
		assert.equal(conflict.scope, 'global')
		assert.equal(conflict.scopeKey, '')
		assert.equal(conflict.label, 'MEMORY.md')
		assert.match(conflict.oldLine, /Redis/)
		assert.match(conflict.keptLine, /Memcached/)
		assert.match(conflict.oldBlock, /Redis/)
		assert.match(conflict.keptBlock, /Memcached/)
		assert.ok(conflict.similarity >= 0 && conflict.similarity <= 1)
		assert.ok(typeof dup.id === 'string' && dup.id.length > 0)
		assert.equal(typeof dup.group, 'string')
		assert.equal(report.retiredPreview.length, 1)
		assert.match(report.retiredPreview[0].oldLine, /PostgreSQL/)
		assert.equal(readMuseFile(paths.globalMemory).content, original, 'dryRun never writes')
		assert.equal(existsSync(join(paths.root, 'snapshots')), false, 'dryRun creates no snapshot')
		assert.deepEqual(listTopicMemories(home), [], 'dryRun creates no topic')

		const applied = consolidateMemory({ home, dryRun: false, now: 1_700_000_000_000 })
		assert.equal(applied.deduplicated, 1)
		assert.equal(typeof applied.snapshotId, 'string')
		const after = readMuseFile(paths.globalMemory).content
		assert.equal((after.match(/PostgreSQL 16 主库/g) ?? []).length, 1)
		assert.match(after, /Redis 本地缓存/)
		assert.match(after, /Memcached 分布式缓存/)
		assert.equal(after.includes('Redis 本地缓存\n- **缓存**：Memcached') || after.includes('Redis'), true)
	})
})

test('selectedIds retires only checked candidate ids; empty selection retires nothing; conflicts only when explicitly selected', async () => {
	const doc = [
		'# 全体记忆',
		'',
		'## 偏好',
		'- **重复项**：alpha 记录',
		'- **重复项**：alpha 记录',
		'- **另一项**：beta 记录',
		'- **另一项**：beta 记录',
		'- **风格**：旧值直接说',
		'- **风格**：新值分点说',
		'',
	].join('\n')

	await withHome(async ({ home }) => {
		const paths = resolveMusePaths(home)
		writeMuseFile(paths.globalMemory, doc)
		const preview = consolidateMemory({ home, dryRun: true, now: 1_700_000_000_000 })
		assert.equal(preview.items.length, 3)
		const duplicateOther = preview.items.find((i) => i.kind === 'duplicate' && i.oldLine.includes('另一项'))
		const conflict = preview.items.find((i) => i.kind === 'conflict')
		assert.ok(duplicateOther)
		assert.ok(conflict)
		const applied = consolidateMemory({
			home,
			dryRun: false,
			now: 1_700_000_000_000,
			selectedIds: [duplicateOther.id, conflict.id],
		})
		assert.equal(applied.deduplicated, 2)
		const after = readMuseFile(paths.globalMemory).content
		assert.equal((after.match(/alpha 记录/g) ?? []).length, 2, 'unselected duplicate stays')
		assert.equal((after.match(/beta 记录/g) ?? []).length, 1, 'selected duplicate retired')
		assert.equal(after.includes('旧值直接说'), false, 'selected conflict retired')
		assert.match(after, /新值分点说/)
	})

	await withHome(async ({ home }) => {
		const paths = resolveMusePaths(home)
		writeMuseFile(paths.globalMemory, doc)
		const applied = consolidateMemory({ home, dryRun: false, now: 1_700_000_000_000, selectedIds: [] })
		assert.equal(applied.deduplicated, 0)
		assert.equal(readMuseFile(paths.globalMemory).content.trimEnd(), doc.trimEnd())
	})
})

test('semantic radar uses injected local vectors in one batch per scope: paraphrase duplicates and conflicts; fallback works', async () => {
	await withHome(async ({ home }) => {
		const paths = resolveMusePaths(home)
		const lineA = '- 出行习惯：周五晚上坐高铁回家'
		const lineB = '- 通勤安排：每个礼拜五傍晚乘动车回老家'
		const lineC = '- **缓存**：Redis 本地内存缓存'
		const lineD = '- **缓存**：Memcached 分布式缓存'
		const doc = ['# 全体记忆', '', '## 关于你', lineA, lineB, lineC, lineD, ''].join('\n')
		writeMuseFile(paths.globalMemory, doc)

		// Without vectors the paraphrase pair is not a literal duplicate.
		const syncPreview = consolidateMemory({ home, dryRun: true, now: 1_700_000_000_000 })
		assert.equal(syncPreview.items.some((i) => i.oldLine === lineA), false)

		const calls = []
		const vectorMap = new Map([
			[lineA, [1, 0, 0]],
			[lineB, [0.95, 0.05, 0]],
			[lineC, [0, 1, 0]],
			[lineD, [0, 0, 1]],
		])
		const embedPassages = async (texts) => {
			calls.push(texts)
			return texts.map((t) => vectorMap.get(t) ?? [0, 1, 0])
		}
		const semanticPreview = await consolidateMemoryWithSemantic({
			home,
			dryRun: true,
			now: 1_700_000_000_000,
			embedPassages,
		})
		assert.equal(calls.length, 1, 'one batched embedding call for the global scope')
		assert.equal(calls[0].length, 4)
		const semanticDup = semanticPreview.items.find((i) => i.kind === 'duplicate' && i.oldLine === lineA)
		const semanticConflict = semanticPreview.items.find((i) => i.kind === 'conflict' && i.oldLine === lineC)
		assert.ok(semanticDup, 'paraphrase found as semantic duplicate')
		assert.equal(semanticDup.defaultSelected, true)
		assert.ok(semanticDup.similarity >= 0.86)
		assert.ok(semanticConflict, 'same-key different object with low cosine is conflict')
		assert.equal(semanticConflict.defaultSelected, false)
		assert.equal(readMuseFile(paths.globalMemory).content, doc)

		const applied = await consolidateMemoryWithSemantic({
			home,
			dryRun: false,
			now: 1_700_000_000_000,
			embedPassages,
		})
		assert.equal(applied.deduplicated, 1)
		const after = readMuseFile(paths.globalMemory).content
		assert.equal(after.includes(lineA), false, 'paraphrased old entry retired by semantic duplicate')
		assert.match(after, /通勤安排：每个礼拜五傍晚乘动车回老家/)
		assert.match(after, /Redis 本地内存缓存/)
		assert.match(after, /Memcached 分布式缓存/)
	})

	await withHome(async ({ home }) => {
		const paths = resolveMusePaths(home)
		const doc = [
			'# 全体记忆',
			'',
			'## 关于你',
			'- **默认测试框架**：node --test 本地执行',
			'- **默认测试框架**：node --test 本地执行',
			'- 出行习惯：周五晚上坐高铁回家',
			'- 通勤安排：每个礼拜五傍晚乘动车回老家',
			'',
		].join('\n')
		writeMuseFile(paths.globalMemory, doc)
		const fallback = await consolidateMemoryWithSemantic({
			home,
			dryRun: true,
			now: 1_700_000_000_000,
			embedPassages: async () => {
				throw new Error('local model unavailable')
			},
		})
		assert.equal(fallback.deduplicated, 1, 'throws fallback to heuristic duplicate')
		const lineA = '- 出行习惯：周五晚上坐高铁回家'
		const lineB = '- 通勤安排：每个礼拜五傍晚乘动车回老家'
		const precomputed = new Map([
			[lineA, [3, 4, 0]],
			[lineB, [3, 4, 0]],
		])
		const syncSemantic = consolidateMemory({
			home,
			dryRun: true,
			now: 1_700_000_000_000,
			semanticVectors: precomputed,
		})
		assert.ok(syncSemantic.items.some((i) => i.kind === 'duplicate' && i.oldLine === lineA))
		// Positional vector arrays are accepted too.
		const positional = consolidateMemory({
			home,
			dryRun: true,
			now: 1_700_000_000_000,
			semanticVectors: [[0, 1, 0], [1, 0, 0], [1, 0, 0]],
		})
		assert.ok(positional.items.some((i) => i.kind === 'duplicate' && i.oldLine === lineA))
	})
})

test('incremental cold/hot sharding: never locks after 3 consecutive splits; core/pins/protected stay; indented block moves whole', async () => {
	await withHome(async ({ home, store }) => {
		const paths = resolveMusePaths(home)
		const lines = [
			'# 全体记忆',
			'',
			'## 关于你',
			'- 称呼：主人',
			'- [pin] 核心置顶：永远留在主文档',
			'',
			'## 当前状态',
			'- 当前阶段：持续维护中，核心状态章节完全不搬走。',
			'- [pin] 当前状态置顶：也不搬走。',
			'',
			'## 项目明细',
			'- 注意：这条注意事项很长也必须留在主文档，避免把安全提醒搬走。',
			'- 避坑：这条避坑记录同样留在主文档，哪怕篇幅已经严重超出预算也不搬走。',
			'- [pin] 置顶大条目：置顶内容只能留在主文档，绝不能搬去专题分片。',
			'- **归档记录_0（2020-01-01）**：三级缩进整块必须一起搬走。',
			'  - 子项一层：跟着父条目一起',
			'    - 子项二层：绝不拆散',
			'      - 子项三层：整块搬家',
		]
		for (let i = 1; i <= 28; i += 1) {
			const month = pad2(((i - 1) % 12) + 1)
			const day = pad2(((i * 5) % 27) + 1)
			lines.push(longBullet(i, '2024-' + month + '-' + day))
		}
		lines.push('')
		const original = lines.join('\n')
		writeMuseFile(paths.globalMemory, original)

		const dry = consolidateMemory({ home, store, dryRun: true, now: 250 * DAY_MS })
		assert.equal(dry.dryRun, true)
		assert.equal(dry.snapshotId, null)
		assert.ok(dry.moves.length > 0)
		assert.deepEqual(dry.movePreviews, dry.moves)
		assert.ok(dry.shardedTopics.includes('项目明细'))
		assert.ok(dry.moves.every((m) => m.scope === 'global' && m.scopeKey === '' && m.slug === '项目明细' && typeof m.heading === 'string' && Array.isArray(m.lines) && typeof m.chars === 'number'))
		assert.ok(dry.protectedSkipped >= 5)
		assert.equal(readMuseFile(paths.globalMemory).content, original, 'dryRun writes nothing')
		assert.equal(existsSync(join(paths.root, 'topics')), false, 'dryRun creates no topic file')
		assert.equal(listConsolidateSnapshots(home).length, 0, 'dryRun creates no snapshot')
		assert.equal(store.listFacts({ status: 'all' }).rows.length, 0, 'dryRun writes no facts')

		const coreBefore = ['- 称呼：主人', '- [pin] 核心置顶：永远留在主文档', '- 当前阶段：持续维护中，核心状态章节完全不搬走。', '- [pin] 当前状态置顶：也不搬走。']
		const neverMove = [
			'- 注意：这条注意事项很长也必须留在主文档，避免把安全提醒搬走。',
			'- 避坑：这条避坑记录同样留在主文档，哪怕篇幅已经严重超出预算也不搬走。',
			'- [pin] 置顶大条目：置顶内容只能留在主文档，绝不能搬去专题分片。',
		]
		let totalMoved = 0
		for (let round = 1; round <= 3; round += 1) {
			const report = consolidateMemory({ home, store, dryRun: false, now: 250 * DAY_MS + round })
			assert.ok(report.moves.length > 0, 'round ' + round + ' must continue moving cold items, not lock')
			assert.ok(report.moves.some((m) => m.slug === '项目明细'))
			assert.ok(report.shardedTopics.includes('项目明细'))
			assert.ok(typeof report.snapshotId === 'string' && report.snapshotId.length > 0)
			totalMoved += report.moves.length
			const mem = readMuseFile(paths.globalMemory).content
			for (const kept of coreBefore) assert.ok(mem.includes(kept), 'core stays: ' + kept)
			for (const kept of neverMove) assert.ok(mem.includes(kept), 'protected/pin stays: ' + kept)
			assert.equal((mem.match(/详见专题分片：/g) ?? []).length, 1, 'exactly one pointer in the section')
			assert.equal(mem.includes('三级缩进整块必须一起搬走'), false, 'because oldest block moved in round 1')
			const topic = readMuseFile(join(paths.root, 'topics', '项目明细.md')).content
			assert.match(topic, /归档记录_0（2020-01-01）/)
			assert.ok(topic.includes('  - 子项一层：跟着父条目一起'))
			assert.ok(topic.includes('    - 子项二层：绝不拆散'))
			assert.ok(topic.includes('      - 子项三层：整块搬家'))
			assert.match(topic, /^# 项目明细/)
			assert.equal(topic.includes('注意：这条注意事项很长'), false)
			assert.equal(topic.includes('避坑：这条避坑记录同样留在主文档'), false)
			assert.equal(topic.includes('置顶大条目'), false)
		}
		assert.ok(totalMoved >= 3)
		const memFinal = readMuseFile(paths.globalMemory).content
		assert.ok(Array.from(memFinal).length <= GLOBAL_MEMORY_PROMPT_MAX_CHARS, 'shrunk under budget')
		assert.equal((memFinal.match(/详见专题分片：/g) ?? []).length, 1, 'only one pointer even after repeat moves')
		const topicFinal = readMuseFile(join(paths.root, 'topics', '项目明细.md')).content
		const topicBlocks = topicFinal.split(/\r?\n/).filter((l) => /^- /.test(l))
		assert.equal(topicBlocks.length, new Set(topicBlocks).size, 'no duplicate blocks appended to topic')
		// A fourth pass has nothing new to do and must not duplicate the pointer.
		const fourth = consolidateMemory({ home, store, dryRun: false, now: 250 * DAY_MS + 4 })
		assert.equal(fourth.moves.length, 0)
		assert.equal((readMuseFile(paths.globalMemory).content.match(/详见专题分片：/g) ?? []).length, 1)
	})
})

test('topic shard self-dedupes safely (keeps protected labels) and avoids appending identical existing blocks', async () => {
	await withHome(async ({ home }) => {
		const paths = resolveMusePaths(home)
		const existingBlock = '- **已有条目_0（2019-01-01）**：这个块已经存在于专题里，不能重复追加。'
		const existingTopic = [
			'# 运维手册',
			'',
			'- **规范**：旧规则说明',
			'- **规范**：旧规则说明',
			'- 注意：专题里的注意一必须保留',
			'- 注意：专题里的注意二必须保留',
			existingBlock,
			'',
		].join('\n')
		writeMuseFile(join(paths.root, 'topics', '运维手册.md'), existingTopic)
		const lines = ['# 全体记忆', '', '## 关于你', '- 称呼：主人', '', '## 运维手册']
		// ensure the identical existing block is the coldest candidate so it is selected to move
		lines.push('- **已有条目_0（2019-01-01）**：这个块已经存在于专题里，不能重复追加。')
		for (let i = 1; i <= 18; i += 1) {
			lines.push(longBullet(i, '2024-05-' + pad2(((i - 1) % 27) + 1)))
		}
		lines.push('')
		writeMuseFile(paths.globalMemory, lines.join('\n'))
		const preview = consolidateMemory({ home, dryRun: true, now: 1_700_000_000_000 })
		assert.ok(preview.moves.some((m) => m.lines[0].includes('已有条目_0')))
		const applied = consolidateMemory({ home, dryRun: false, now: 1_700_000_000_000 })
		assert.ok(applied.moves.length > 0)
		const topic = readMuseFile(join(paths.root, 'topics', '运维手册.md')).content
		assert.equal(topic.split(existingBlock).length - 1, 1, 'identical existing block not appended twice')
		assert.equal((topic.match(/- \*\*规范\*\*：旧规则说明/g) ?? []).length, 1, 'topic ordinary duplicate deduped')
		assert.equal((topic.match(/- 注意：专题里的注意/g) ?? []).length, 2, 'topic protected labels preserved')
		assert.match(topic, /^# 运维手册/)
	})
})

test('apply snapshots pre-images of every touched file (global, workspace, existing topic, new topic) and undo restores verbatim', async () => {
	await withHome(async ({ home, store }) => {
		const paths = resolveMusePaths(home)
		const wsLoc = resolveWorkspaceMemoryLocation(home, { scopeKey: 'abcd1234ef56' })
		assert.ok(wsLoc)
		const workspaceOriginal = [
			'# 本项目记忆',
			'',
			'## 关于你',
			'- **偏好**：结论先行',
			'- **偏好**：结论先行',
			'',
		].join('\n')
		writeMuseFile(wsLoc.path, workspaceOriginal)

		const existingTopicPath = join(paths.root, 'topics', '旧专题.md')
		const existingTopicOriginal = [
			'# 旧专题',
			'',
			'- **旧设定**：A',
			'- **旧设定**：A',
			'- 注意：旧专题里的注意事项保留',
			'',
		].join('\n')
		writeMuseFile(existingTopicPath, existingTopicOriginal)

		const globalLines = ['# 全体记忆', '', '## 关于你', '- 称呼：主人', '', '## 旧专题']
		for (let i = 0; i < 18; i += 1) {
			globalLines.push(longBullet(i, '2023-' + pad2((i % 12) + 1) + '-10', 36))
		}
		globalLines.push('', '## 新专题')
		for (let i = 20; i < 38; i += 1) {
			globalLines.push(longBullet(i, '2023-' + pad2((i % 12) + 1) + '-10', 36))
		}
		globalLines.push('')
		const globalOriginal = globalLines.join('\n')
		writeMuseFile(paths.globalMemory, globalOriginal)

		const report = consolidateMemory({
			home,
			store,
			dryRun: false,
			now: 1_700_000_000_000,
			scopeKey: 'abcd1234ef56',
		})
		assert.ok(typeof report.snapshotId === 'string')
		assert.ok(report.changedFiles.includes(paths.globalMemory))
		assert.ok(report.changedFiles.includes(wsLoc.path))
		assert.ok(report.changedFiles.includes(existingTopicPath))
		const newTopicPath = join(paths.root, 'topics', '新专题.md')
		assert.ok(report.changedFiles.includes(newTopicPath))
		assert.ok(existsSync(newTopicPath))

		const snapshotPath = join(paths.root, 'snapshots', report.snapshotId + '.json')
		assert.ok(existsSync(snapshotPath))
		const payload = JSON.parse(readFileSync(snapshotPath, 'utf8'))
		const byPath = new Map(payload.files.map((f) => [f.path, f]))
		assert.equal(byPath.get(paths.globalMemory).existed, true)
		assert.equal(byPath.get(paths.globalMemory).content, globalOriginal)
		assert.equal(byPath.get(wsLoc.path).content, workspaceOriginal)
		assert.equal(byPath.get(existingTopicPath).existed, true)
		assert.equal(byPath.get(existingTopicPath).content, existingTopicOriginal)
		assert.equal(byPath.get(newTopicPath).existed, false)
		assert.equal(byPath.get(newTopicPath).content, '')

		const listed = listConsolidateSnapshots(home)
		assert.equal(listed.length, 1)
		assert.equal(listed[0].snapshotId, report.snapshotId)
		assert.ok(listed[0].createdAt > 0)
		assert.equal(listed[0].summary.kind, 'consolidate')
		assert.equal(listed[0].summary.fileCount, payload.files.length)
		assert.equal(typeof listed[0].summary.deduplicated, 'number')
		assert.equal(listConsolidateSnapshots(home, { limit: 1 }).length, 1)

		const undone = undoConsolidation({ home, snapshotId: report.snapshotId })
		assert.equal(undone.ok, true)
		assert.equal(undone.snapshotId, report.snapshotId)
		assert.ok(undone.restored.includes(paths.globalMemory))
		assert.equal(readMuseFile(paths.globalMemory).content, globalOriginal, 'global memory byte-for-byte restored')
		assert.equal(readMuseFile(wsLoc.path).content, workspaceOriginal, 'workspace memory byte-for-byte restored')
		assert.equal(readMuseFile(existingTopicPath).content, existingTopicOriginal, 'existing topic byte-for-byte restored')
		assert.equal(existsSync(newTopicPath), false, 'newly created topic is removed')
		assert.equal(readFileSync(paths.globalMemory, 'utf8'), globalOriginal)

		assert.equal(undoConsolidation({ home, snapshotId: '../evil' }).ok, false)
		assert.equal(undoConsolidation({ home, snapshotId: 'consolidate-1-zz--' }).ok, false)
		assert.equal(undoConsolidation({ home, snapshotId: 'consolidate-123-abcdef12' }).ok, false)
		assert.ok(undoConsolidation({ home, snapshotId: 'consolidate-123-abcdef12' }).error)
	})
})

test('facts still sync on apply: selected conflict versions history, moved topic facts are indexed, dryRun changes nothing', async () => {
	await withHome(async ({ home, store }) => {
		const paths = resolveMusePaths(home)
		const doc = [
			'# 全体记忆',
			'',
			'## 关于你',
			'- **默认测试框架**：Vitest 本地执行',
			'- **默认测试框架**：node --test 本地执行',
			'',
			'## 项目明细',
			longBullet(0, '2020-01-01', 1),
		]
		for (let i = 1; i <= 20; i += 1) {
			doc.push(longBullet(i, '2024-06-' + pad2(((i - 1) % 27) + 1)))
		}
		const original = doc.join('\n')
		writeMuseFile(paths.globalMemory, original)

		const preview = consolidateMemory({ home, store, dryRun: true, now: 1_700_000_000_000 })
		const conflict = preview.items.find((i) => i.kind === 'conflict')
		assert.ok(conflict)
		assert.equal(preview.factsSynced, 0)
		assert.equal(store.listFacts({ status: 'all' }).rows.length, 0, 'dryRun does not write fact table')
		assert.equal(readMuseFile(paths.globalMemory).content, original)

		const applied = consolidateMemory({
			home,
			store,
			dryRun: false,
			now: 1_700_000_000_000,
			selectedIds: [conflict.id],
		})
		assert.ok(applied.deduplicated >= 1)
		assert.ok(applied.factsSynced > 0)
		const history = store.getFactHistory({ subject: '关于你', predicate: '默认测试框架' })
		assert.equal(history.length, 2)
		assert.match(history[0].object, /Vitest/)
		assert.match(history[1].object, /node --test/)
		assert.equal(store.searchFacts({ query: 'node --test' }).length > 0, true)
		// The moved bullet's key-value fact should still be synced from the topic shard.
		assert.ok(applied.moves.length > 0)
		const movedText = applied.moves[0].text
		const kv = parseKeyValueBullet(movedText)
		assert.ok(kv)
		const facts = extractFactsFromMarkdown(movedText)
		assert.ok(facts.length >= 1)
		assert.ok(store.listFacts({ status: 'all' }).rows.length >= 1)
		const topic = readMuseFile(join(paths.root, 'topics', '项目明细.md')).content
		assert.match(topic, /条目_0/)
	})
})

test('inspectConsolidateSnapshot classifies overwrite vs delete files and rejects invalid IDs', async () => {
	await withHome(async ({ home }) => {
		const paths = resolveMusePaths(home)
		writeMuseFile(paths.globalMemory, '# 原版\n')
		const missingTopic = join(paths.root, 'topics', '新建.md')
		const snap = createConsolidateSnapshot(home, [
			{ path: paths.globalMemory, existed: true, content: '# 原版\n' },
			{ path: missingTopic, existed: false, content: '' },
		], { kind: 'consolidate' })
		const info = inspectConsolidateSnapshot(home, snap.snapshotId)
		assert.equal(info.ok, true)
		assert.equal(info.snapshotId, snap.snapshotId)
		assert.equal(info.kind, 'consolidate')
		assert.ok(info.createdAtMs > 0)
		assert.equal(info.files.length, 2)
		const overwrite = info.files.find((file) => file.path === paths.globalMemory)
		assert.equal(overwrite.action, 'overwrite')
		assert.equal(overwrite.existed, true)
		assert.equal(overwrite.relPath, 'MEMORY.md')
		const remove = info.files.find((file) => file.path === missingTopic)
		assert.equal(remove.action, 'delete')
		assert.equal(remove.existed, false)
		assert.equal(remove.relPath, 'topics/新建.md')

		for (const bad of ['../evil', 'consolidate-1-zz--', 'consolidate-123-abcdef12']) {
			const rejected = inspectConsolidateSnapshot(home, bad)
			assert.equal(rejected.ok, false)
			assert.ok(rejected.error)
		}
		assert.equal(existsSync(missingTopic), false, 'inspection never touches disk')
	})
})

test('undoConsolidation creates a pre-undo backup snapshot before overwriting/deleting files', async () => {
	await withHome(async ({ home }) => {
		const paths = resolveMusePaths(home)
		const originalGlobal = '# 原版\n'
		const originalTopic = '# 已有\n\n- 原条目\n'
		writeMuseFile(paths.globalMemory, originalGlobal)
		const existingTopic = join(paths.root, 'topics', '已有.md')
		writeMuseFile(existingTopic, originalTopic)
		const newTopic = join(paths.root, 'topics', '新建.md')
		const original = createConsolidateSnapshot(home, [
			{ path: paths.globalMemory, existed: true, content: originalGlobal },
			{ path: existingTopic, existed: true, content: originalTopic },
			{ path: newTopic, existed: false, content: '' },
		], { kind: 'consolidate' })
		assert.match(original.snapshotId, /^consolidate-/)

		const editedGlobal = '# 改过\n'
		const editedTopic = '# 已有\n\n- 改过的条目\n'
		const createdTopic = '# 新建\n'
		writeMuseFile(paths.globalMemory, editedGlobal)
		writeMuseFile(existingTopic, editedTopic)
		writeMuseFile(newTopic, createdTopic)

		const undone = undoConsolidation({ home, snapshotId: original.snapshotId })
		assert.equal(undone.ok, true)
		assert.equal(typeof undone.backupSnapshotId, 'string')
		assert.notEqual(undone.backupSnapshotId, original.snapshotId)
		assert.equal(readMuseFile(paths.globalMemory).content, originalGlobal)
		assert.equal(readMuseFile(existingTopic).content, originalTopic)
		assert.equal(existsSync(newTopic), false)

		const backupInfo = inspectConsolidateSnapshot(home, undone.backupSnapshotId)
		assert.equal(backupInfo.ok, true)
		assert.equal(backupInfo.kind, 'pre-undo')
		const backupPayload = JSON.parse(readFileSync(join(paths.root, 'snapshots', undone.backupSnapshotId + '.json'), 'utf8'))
		const byPath = new Map(backupPayload.files.map((file) => [file.path, file]))
		assert.equal(byPath.get(paths.globalMemory).content, editedGlobal)
		assert.equal(byPath.get(existingTopic).content, editedTopic)
		assert.equal(byPath.get(newTopic).existed, true)
		assert.equal(byPath.get(newTopic).content, createdTopic)
		const listed = listConsolidateSnapshots(home)
		assert.equal(listed.find((snap) => snap.snapshotId === undone.backupSnapshotId).summary.kind, 'pre-undo')

		const undoneBackup = undoConsolidation({ home, snapshotId: undone.backupSnapshotId })
		assert.equal(undoneBackup.ok, true)
		assert.equal(readMuseFile(paths.globalMemory).content, editedGlobal, 'undoing the auto-backup returns to the post-edit state')
		assert.equal(readMuseFile(existingTopic).content, editedTopic)
		assert.equal(readMuseFile(newTopic).content, createdTopic)
	})
})

test('undoConsolidation rejects invalid snapshotId without creating an orphan backup', async () => {
	await withHome(async ({ home }) => {
		const paths = resolveMusePaths(home)
		const snapshotsDir = join(paths.root, 'snapshots')
		for (const bad of ['../evil', 'consolidate-1-zz--']) {
			const result = undoConsolidation({ home, snapshotId: bad })
			assert.equal(result.ok, false)
		}
		const missing = undoConsolidation({ home, snapshotId: 'consolidate-123-abcdef12' })
		assert.equal(missing.ok, false)
		assert.equal(missing.code, 'snapshot_not_found')
		assert.equal(existsSync(snapshotsDir), false, 'rejected undo writes no backup directory')

		mkdirSync(snapshotsDir, { recursive: true })
		const maliciousId = 'consolidate-123-abcdef12'
		writeFileSync(join(snapshotsDir, maliciousId + '.json'), JSON.stringify({
			version: 1,
			snapshotId: maliciousId,
			files: [{ path: join(home, 'outside.txt'), existed: true, content: '不该写入' }],
		}), 'utf8')
		const outside = undoConsolidation({ home, snapshotId: maliciousId })
		assert.equal(outside.ok, false)
		assert.equal(outside.code, 'invalid_snapshot_path')
		assert.deepEqual(readdirSync(snapshotsDir), [maliciousId + '.json'], 'no orphan pre-undo backup is written for a rejected snapshot')
	})
})

// --- merged from phase3.test.js ---
/**
 * Tests for Phase 3 memory architecture upgrades:
 * - Bi-temporal structured fact versioning (`valid_from` / `valid_to` / `supersedes_id` / point-in-time)
 * - Zero-LLM Sleep-Time Consolidation (deduplication, budget-overflow auto-sharding, fact sync, dry-run)
 * - Workbench API `op: 'consolidate'` integration
 */

test('bi-temporal mem_fact versions evolving decisions, supports point-in-time queries, and keeps audit history', () => {
	const dir = mkdtempSync(join(tmpdir(), 'dsh-phase3-fact-'))
	const store = openStore(join(dir, 'mind.db'))
	try {
		const t1 = 100 * DAY_MS
		const t2 = 130 * DAY_MS
		const scope = { kind: SCOPE_PROJECT, key: 'proj12345678' }

		const v1 = store.upsertFact({
			scopeKind: SCOPE_PROJECT,
			scopeKey: scope.key,
			subject: '存储层',
			predicate: '主数据库',
			object: 'SQLite',
			eventTs: t1,
			sourceRawIds: ['r_1'],
		})
		assert.equal(v1.supersededId, null)
		assert.equal(v1.unchanged, false)

		// Re-upserting identical value is idempotent and merges provenance.
		const same = store.upsertFact({
			scopeKind: SCOPE_PROJECT,
			scopeKey: scope.key,
			subject: '存储层',
			predicate: '主数据库',
			object: 'SQLite',
			eventTs: t1 + 1000,
			sourceRawIds: ['r_2'],
		})
		assert.equal(same.id, v1.id)
		assert.equal(same.unchanged, true)

		// Decision evolves at t2 -> old fact gets valid_to = t2, new fact links supersedes_id = v1.id.
		const v2 = store.upsertFact({
			scopeKind: SCOPE_PROJECT,
			scopeKey: scope.key,
			subject: '存储层',
			predicate: '主数据库',
			object: 'PostgreSQL',
			eventTs: t2,
			sourceRawIds: ['r_3'],
		})
		assert.equal(v2.supersededId, v1.id)
		assert.equal(v2.unchanged, false)

		// Default active search returns ONLY current truth (PostgreSQL), no conflict with retired SQLite.
		const current = store.searchFacts({ query: '主数据库', scope })
		assert.equal(current.length, 1)
		assert.equal(current[0].object, 'PostgreSQL')
		assert.equal(current[0].active, true)

		// Point-in-time query at t1 + 5 days accurately answers what was true back then (SQLite)!
		const past = store.searchFacts({ query: '主数据库', scope, atTs: t1 + 5 * DAY_MS })
		assert.equal(past.length, 1)
		assert.equal(past[0].object, 'SQLite')

		// Full chronological evolution chain is preserved.
		const history = store.getFactHistory({ scope, subject: '存储层', predicate: '主数据库' })
		assert.equal(history.length, 2)
		assert.equal(history[0].object, 'SQLite')
		assert.equal(history[0].validTo, t2)
		assert.equal(history[1].object, 'PostgreSQL')
		assert.equal(history[1].supersedesId, v1.id)
		assert.equal(history[1].validTo, null)
	} finally {
		store.close()
		rmSync(dir, { recursive: true, force: true })
	}
})

test('consolidateMemory deduplicates superseded bullets, auto-shards overflow sections to topics/, and syncs facts', async () => {
	assert.deepEqual(parseKeyValueBullet('- **默认语言**: 中文'), { key: '默认语言', value: '中文' })

	const dedup = deduplicateMarkdown(
		[
			'# 全体记忆',
			'',
			'## 关于你',
			'- **数据库**: SQLite 本地版',
			'- 回答风格：直接先给结论',
			'- **数据库**: PostgreSQL 集群版',
		].join('\n'),
	)
	// Phase 2 safety rule: same-key different-value bullets are conflict
	// candidates shown for manual choice, not auto-deleted.
	assert.equal(dedup.retired.length, 0)
	assert.equal(dedup.items.length, 1)
	assert.equal(dedup.items[0].kind, 'conflict')
	assert.equal(dedup.items[0].defaultSelected, false)
	assert.match(dedup.content, /PostgreSQL 集群版/)
	assert.match(dedup.content, /SQLite 本地版/)

	const home = mkdtempSync(join(tmpdir(), 'dsh-phase3-consolidate-'))
	const store = openStore(join(home, 'mind', 'mind.db'))
	try {
		const paths = resolveMusePaths(home)
		const bigSection = Array.from(
			{ length: 90 },
			(_, i) =>
				`- 模块_${i + 1}_项_${i * 17 + 3}：针对子系统_${i + 100} 配置独立参数 alpha_${i} 与 beta_${i}，记录第 ${i + 1} 轮上线核查清单与回滚步骤说明。`,
		).join('\n')
		const bloated = [
			'# 全体记忆',
			'',
			'## 关于你',
			'- **默认测试框架**: Vitest',
			'- **默认测试框架**: node --test',
			'- **回复风格**: 结论先行',
			'- **回复风格**: 结论先行',
			'',
			'## 架构踩坑大全',
			bigSection,
			'',
		].join('\n')
		assert.ok(Array.from(bloated).length > GLOBAL_MEMORY_PROMPT_MAX_CHARS)
		writeMuseFile(paths.globalMemory, bloated)

		// Dry-run reports changes without modifying files on disk.
		const preview = consolidateMemory({ home, store, dryRun: true, now: 200 * DAY_MS })
		assert.equal(preview.dryRun, true)
		assert.equal(preview.deduplicated, 1)
		assert.ok(preview.conflicts.some((item) => item.kind === 'conflict' && /默认测试框架/.test(item.oldLine)))
		assert.ok(preview.shardedTopics.includes('架构踩坑大全'))
		assert.equal(readMuseFile(paths.globalMemory).content, bloated, 'dryRun never mutates disk')

		// Real run via panel API op: 'consolidate'.
		const handler = createPanelHandler({ getStore: () => store, home })
		const res = await handler(
			new Request('http://host' + PANEL_ROUTE, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ op: 'consolidate' }),
			}),
		)
		const body = await res.json()
		assert.equal(body.ok, true)
		assert.equal(body.report.deduplicated, 1)
		assert.ok(body.report.shardedTopics.includes('架构踩坑大全'))
		assert.ok(body.report.moves.length > 0, 'cold items moved into topic shard')
		assert.ok(body.report.global.charsAfter < preview.global.charsBefore, 'MEMORY.md shrunk incrementally')

		// Verify topic shard was created and MEMORY.md keeps pointer + newest entry.
		assert.ok(listTopicNames(home).includes('架构踩坑大全'))
		const afterMem = readMuseFile(paths.globalMemory).content
		assert.match(afterMem, /详见专题分片：\[topics\/架构踩坑大全\.md\]/)
		assert.match(afterMem, /node --test/)
		assert.match(afterMem, /Vitest/, 'conflicting old value stays unless explicitly selected')
		assert.equal((afterMem.match(/\*\*回复风格\*\*: 结论先行/g) ?? []).length, 1)

		// Both conflicting bullets stay in the document and sync into bi-temporal mem_fact history.
		const factHistory = store.getFactHistory({ subject: '关于你', predicate: '默认测试框架' })
		assert.equal(factHistory.length, 2)
		assert.equal(factHistory[0].object, 'Vitest')
		assert.equal(factHistory[1].object, 'node --test')

		// Activity stream logged the consolidation action.
		const act = store.listActivity({ limit: 5 }).find((a) => a.kind === 'consolidate')
		assert.ok(act !== undefined)
	} finally {
		store.close()
		rmSync(home, { recursive: true, force: true })
	}
})

test('deduplicateMarkdown preserves distinct topic index links', () => {
	const md = [
		'# 全体记忆',
		'',
		'## 专题目录',
		'- [近义专题甲](topics/近义专题甲.md)',
		'- [近义专题乙](topics/近义专题乙.md)',
		'',
	].join('\n')
	const dedup = deduplicateMarkdown(md)
	assert.equal(dedup.items.length, 0)
	assert.equal(dedup.retired.length, 0)
	assert.ok(dedup.content.includes('- [近义专题甲](topics/近义专题甲.md)'))
	assert.ok(dedup.content.includes('- [近义专题乙](topics/近义专题乙.md)'))
})

test('deduplicateMarkdown still deduplicates identical topic index links', () => {
	const md = [
		'# 全体记忆',
		'',
		'## 专题目录',
		'- [近义专题甲](topics/近义专题甲.md)',
		'- [近义专题甲](topics/近义专题甲.md)',
		'',
	].join('\n')
	const dedup = deduplicateMarkdown(md)
	assert.equal(dedup.retired.length, 1)
	assert.equal((dedup.content.match(/- \[近义专题甲\]\(topics\/近义专题甲\.md\)/g) ?? []).length, 1)
})

test('deduplicateMarkdown treats key-value bullets linking distinct topics as unrelated', () => {
	const md = [
		'# 全体记忆',
		'',
		'## 当前状态',
		'- 归档：[topics/a.md](topics/a.md)',
		'- 归档：[topics/b.md](topics/b.md)',
		'',
	].join('\n')
	const dedup = deduplicateMarkdown(md)
	assert.equal(dedup.items.length, 0)
	assert.equal(dedup.retired.length, 0)
	assert.ok(dedup.content.includes('- 归档：[topics/a.md](topics/a.md)'))
	assert.ok(dedup.content.includes('- 归档：[topics/b.md](topics/b.md)'))
})

test('differently-keyed structured facts with high semantic similarity (>=0.86) are never auto-retired as duplicate', async () => {
	await withHome(async ({ home }) => {
		const paths = resolveMusePaths(home)
		const lineA = '- **生产环境缓存**：redis://10.0.0.8:6379/0'
		const lineB = '- **预发环境缓存**：redis://10.0.0.8:6379/0'
		const doc = ['# 全体记忆', '', '## 运行环境', lineA, lineB, ''].join('\n')
		writeMuseFile(paths.globalMemory, doc)

		const embedPassages = async (texts) =>
			texts.map((t) => (t === lineA ? [1, 0, 0] : t === lineB ? [0.98, 0.19, 0] : [0, 1, 0]))

		const applied = await consolidateMemoryWithSemantic({
			home,
			dryRun: false,
			autoSafeOnly: true,
			now: 1_700_000_000_000,
			embedPassages,
		})
		assert.equal(applied.deduplicated, 0)
		assert.equal(applied.items.some((i) => i.kind === 'duplicate'), false)
		const after = readMuseFile(paths.globalMemory).content
		assert.ok(after.includes(lineA), 'prod cache entry must not be auto-retired')
		assert.ok(after.includes(lineB), 'staging cache entry must stay')
	})
})
