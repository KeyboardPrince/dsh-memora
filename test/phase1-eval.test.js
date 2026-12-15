/**
 * Fast deterministic Phase 1 adversarial Chinese evaluation tests (<2s, no ONNX load).
 *
 * Covers core contracts across Categories A–G:
 * - A: No-space Chinese & compound queries under background noise
 * - B: cleanPromptForEmbedding + proactive recall over raw, fact, topic, and digest (`aux_vec`)
 * - C: Project A vs Project B scope isolation + global `person` visibility
 * - D: Long-document (1,200–2,500 chars) tail-chunk conclusion delivery in rendered recall text
 * - E: Distractor & casual-chat false-positive suppression (0/10 false positives)
 * - F: Conflict supersession (`npm` -> `pnpm`), `retireRaw`/`unretireRaw`, `retractFact`/`restoreFact`, `formatObsoleteNotice`
 * - G: Real DSH PTC `tool_digest` (Choice A, wrapper stripping, error->edit->pass folding, `mind_*` exclusion)
 *      + `parseKeyValueBullet` (`22:39`), `normalizeFactPredicate` (`v1 -> v2`), and `syncDocumentFacts`
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import {
	extractFactsFromMarkdown,
	normalizeFactPredicate,
	parseKeyValueBullet,
} from '../src/consolidate.js'
import { resolveTopicLocation, searchMuseNotes, writeMuseFile } from '../src/muse-files.js'
import {
	buildProactiveRecall,
	cleanPromptForEmbedding,
	formatObsoleteNotice,
	runProactiveRecall,
} from '../src/proactive.js'
import { searchRaws } from '../src/retrieve.js'
import { SCOPE_PERSON, SCOPE_PROJECT, scopeKeyForPath } from '../src/scope.js'
import { openStore, ROLE_ASSISTANT, ROLE_USER } from '../src/store.js'
import { createToolDigestBuffer, isLegacyShellOnlyDigest } from '../src/tool-digest.js'

const DAY_MS = 86_400_000
const NOW = 600 * DAY_MS

const CONCEPTS = [
	['上线', '发布', '文件', '传到', '同步', 'oss', '阿里云'],
	['依赖', '包管理器', 'pnpm', 'workspace', '装依赖'],
	['冷备', '备份', 'd盘', '归档'],
	['测试', '单测', 'config', '端口被占用'],
	['导出', 'utf-8', 'bom', 'excel', '日期后缀'],
	['重试', '退避', '抖动', 'webhook'],
	['前端', '圆角', '8px', '样式', '极光紫', '主题'],
	['天气', '咖啡', '死锁', 'kubernetes', 'react'],
]

function detVec(text) {
	const dim = 16
	const s = String(text ?? '').toLowerCase()
	const v = new Float32Array(dim)
	let hit = false
	for (let i = 0; i < CONCEPTS.length; i += 1) {
		let c = 0
		for (const kw of CONCEPTS[i]) {
			if (s.includes(kw)) c += 1
		}
		if (c > 0) {
			v[i] = 1 + Math.log1p(c)
			hit = true
		}
	}
	if (!hit) {
		let h = 2166136261
		for (let i = 0; i < s.length; i += 1) {
			h ^= s.charCodeAt(i)
			h = Math.imul(h, 16777619)
		}
		v[8 + (Math.abs(h) % 8)] = 1
	}
	let norm = 0
	for (let i = 0; i < dim; i += 1) norm += v[i] * v[i]
	norm = Math.sqrt(norm) || 1
	for (let i = 0; i < dim; i += 1) v[i] /= norm
	return v
}

test('Phase 1 Cat A: no-space Chinese & compound queries hit exact target raw and fact under noise', (t) => {
	const home = mkdtempSync(join(tmpdir(), 'dsh-p1-cata-'))
	const store = openStore(join(home, 'mind', 'mind.db'), { now: () => NOW })
	t.after(() => {
		store.close()
		rmSync(home, { recursive: true, force: true })
	})

	const noise = Array.from({ length: 200 }, (_, i) => ({
		text: `历史闲聊 #${i}：调整卡片圆角与图标间距样式`,
		role: ROLE_USER,
		ts: NOW - (30 + i) * DAY_MS,
	}))
	store.insertRawBatch(noise)

	const cases = [
		{ q: '数据库备份路径', text: '每日凌晨把数据库冷备压缩包放到 D:/cold-backup 路径' },
		{ q: 'D盘备份', text: '冷备脚本把历史快照同步到 D 盘备份目录' },
		{ q: '锁库报错', text: 'NTFS 并发写入触发 SQLITE_BUSY 锁库报错，通过 busy_timeout 解决' },
		{ q: '发版前跑测试', text: '每次发版前必须跑完整单元测试并检查 lint' },
		{ q: '服务器端口配置', text: '开发服务器端口统一配置为 9443' },
	]
	for (const c of cases) {
		const id = store.insertRaw({ text: c.text, role: ROLE_USER, ts: NOW - DAY_MS })
		const res = searchRaws(store, { query: c.q, limit: 5, now: NOW })
		assert.ok(res.rows.slice(0, 3).some((r) => r.id === id), `query "${c.q}" must hit Top-3`)
	}
	const f = store.upsertFact({ scopeKind: SCOPE_PERSON, subject: '运维', predicate: '数据库备份路径', object: 'D:/cold-backup' })
	assert.ok(store.searchFacts({ query: '数据库备份路径' }).some((x) => x.id === f.id))
})

test('Phase 1 Cat B & E: paraphrase recall across raw/fact/topic/digest and zero casual-chat false positives', (t) => {
	const home = mkdtempSync(join(tmpdir(), 'dsh-p1-catbe-'))
	const store = openStore(join(home, 'mind', 'mind.db'), { now: () => NOW })
	t.after(() => {
		store.close()
		rmSync(home, { recursive: true, force: true })
	})

	const rawId = store.insertRaw({ text: '发布上线时文件统一同步上传到阿里云 OSS', role: ROLE_USER, ts: NOW - 2 * DAY_MS })
	store.setRawEmbedding(rawId, detVec('发布上线时文件统一同步上传到阿里云 OSS'))

	const fact = store.upsertFact({ scopeKind: SCOPE_PERSON, subject: '工程', predicate: '依赖工具', object: 'pnpm workspace', eventTs: NOW - 2 * DAY_MS })
	store.upsertAuxEmbedding({ refType: 'fact', refId: fact.id, scopeKind: SCOPE_PERSON, embedding: detVec('工程 依赖工具 pnpm workspace'), ts: NOW - 2 * DAY_MS })

	const topLoc = resolveTopicLocation(home, { topic: 'cold-backup' })
	writeMuseFile(topLoc.path, '# 冷备策略\n- **路径**：压缩包保存到 D 盘归档目录\n')
	store.upsertAuxEmbedding({ refType: 'topic', refId: 'global:cold-backup', scopeKind: SCOPE_PERSON, embedding: detVec('冷备策略 D盘 归档'), ts: NOW - 2 * DAY_MS })

	const digId = store.insertToolDigest({
		sessionId: 's-b',
		seq: 1,
		ts: NOW - 2 * DAY_MS,
		scopeKind: SCOPE_PERSON,
		summary: '修改文件: src/config.js；执行命令: 运行单测 ✓（修复了端口被占用）',
		entities: ['src/config.js'],
	})
	store.upsertAuxEmbedding({ refType: 'digest', refId: digId, scopeKind: SCOPE_PERSON, embedding: detVec('运行单测 config 端口被占用'), ts: NOW - 2 * DAY_MS })

	// Noisy prompt cleaned by cleanPromptForEmbedding
	const noisyPrompt = '<system-reminder>skip</system-reminder>\n上线时文件传到哪\n```js\nconst a = 1\n```\nhttps://example.com'
	const cleaned = cleanPromptForEmbedding(noisyPrompt)
	assert.equal(cleaned.includes('<system-reminder>'), false)
	assert.equal(cleaned.includes('```'), false)
	assert.equal(cleaned.includes('https://'), false)

	const hitRaw = runProactiveRecall({ store, home, prompt: noisyPrompt, queryVector: detVec(cleaned), now: NOW })
	assert.ok(hitRaw.refs.includes('raw:' + rawId) && hitRaw.block.includes('阿里云 OSS'))

	const hitFact = buildProactiveRecall({ store, home, prompt: '这个工程现在用啥装依赖', queryVector: detVec('工程用啥装依赖'), now: NOW })
	assert.ok(hitFact.refs.includes('fact:' + fact.id) && hitFact.block.includes('pnpm workspace'))

	const hitTopic = runProactiveRecall({ store, home, prompt: '冷备压缩包归档放哪了', queryVector: detVec('冷备 归档'), now: NOW })
	assert.ok(hitTopic.refs.includes('topic:global:cold-backup'))

	const hitDigest = runProactiveRecall({ store, home, prompt: '上次单测端口被占用怎么过的', queryVector: detVec('单测 端口被占用'), now: NOW })
	assert.ok(hitDigest.refs.includes('digest:' + digId))

	// Distractor + casual-chat suppression
	const distFact = store.upsertFact({ scopeKind: SCOPE_PERSON, subject: '前端配置', predicate: '样式', object: '圆角 8px', eventTs: NOW - 3 * DAY_MS })
	store.upsertAuxEmbedding({ refType: 'fact', refId: distFact.id, scopeKind: SCOPE_PERSON, embedding: detVec('前端 圆角 8px 样式'), ts: NOW - 3 * DAY_MS })

	const casual = [
		'今天天气不错',
		'帮我看看这段报错',
		'数据库死锁排查',
		'好的',
		'继续，辛苦了',
		'```\nconst x = 1;\n```',
		'下午喝杯咖啡休息一下吧',
		'Kubernetes Pod 调度失败怎么排查',
		'请问 React 的 useEffect 怎么避免无限循环',
		'嗯嗯明白，先这样',
	]
	for (const prompt of casual) {
		const c = cleanPromptForEmbedding(prompt)
		const res = runProactiveRecall({ store, home, prompt, queryVector: c ? detVec(c) : null, now: NOW })
		assert.equal(res.block, '', `casual/unrelated prompt must not trigger recall: ${prompt}`)
	}
})

test('Phase 1 Cat C & D: cross-scope isolation, global visibility, and rendered tail-chunk conclusion delivery', (t) => {
	const home = mkdtempSync(join(tmpdir(), 'dsh-p1-catcd-'))
	const store = openStore(join(home, 'mind', 'mind.db'), { now: () => NOW })
	t.after(() => {
		store.close()
		rmSync(home, { recursive: true, force: true })
	})

	const dirA = join(home, 'alpha')
	const dirB = join(home, 'beta')
	mkdirSync(dirA, { recursive: true })
	mkdirSync(dirB, { recursive: true })
	const keyA = scopeKeyForPath(dirA)
	const keyB = scopeKeyForPath(dirB)
	const scopeA = { kind: SCOPE_PROJECT, key: keyA }

	const rawA = store.insertRaw({ text: 'Alpha限流：每秒 500 次', role: ROLE_USER, scopeKind: SCOPE_PROJECT, scopeKey: keyA, ts: NOW - 2 * DAY_MS })
	const rawP = store.insertRaw({ text: '全局限流约定：统一返回 HTTP 429', role: ROLE_USER, scopeKind: SCOPE_PERSON, ts: NOW - DAY_MS })
	const rawB = store.insertRaw({ text: 'Beta绝密限流：BETA_SECRET_999', role: ROLE_USER, scopeKind: SCOPE_PROJECT, scopeKey: keyB, ts: NOW - 1000 })

	const raws = searchRaws(store, { query: '限流', scope: scopeA, includePerson: true, limit: 10, now: NOW }).rows.map((r) => r.id)
	assert.equal(raws[0], rawA)
	assert.ok(raws.includes(rawP))
	assert.equal(raws.includes(rawB), false, 'Project B raw must never leak into Project A')

	const topB = resolveTopicLocation(home, { scopeKey: keyB, topic: 'beta-secret' })
	writeMuseFile(topB.path, '# Beta\n- **密钥**：BETA_TOPIC_SECRET\n')
	assert.equal(searchMuseNotes(home, { query: 'BETA_TOPIC_SECRET', scopeKey: keyA, allWorkspaces: false }).length, 0)

	// Long document (1,200–2,500 chars) with tail conclusion
	const longText =
		'关于导出表格编码兼容性测试的历史排查记录与各类办公软件表现对比详情。'.repeat(42) +
		'\n\n## 最终拍板结论\n导出报表统一使用 UTF-8 BOM 并附加 YYYYMMDD 日期后缀以兼容 Excel。'
	const len = Array.from(longText).length
	assert.ok(len >= 1200 && len <= 2500)
	const longId = store.insertRaw({ text: longText, role: ROLE_ASSISTANT, scopeKind: SCOPE_PROJECT, scopeKey: keyA, ts: NOW - DAY_MS })
	const chunks = store.listRawChunks(longId)
	assert.ok(chunks.length >= 3)
	store.setRawEmbedding(longId, detVec('历史排查记录'))
	store.setRawChunkEmbeddingsBatch(chunks.map((c) => ({ id: c.id, vector: detVec(c.text) })))

	const tailRes = runProactiveRecall({
		store,
		home,
		prompt: '以前讨论导出表格兼容 Excel 的最终结论是什么',
		scope: scopeA,
		queryVector: detVec('导出 utf-8 bom excel 日期后缀'),
		now: NOW,
	})
	assert.ok(tailRes.refs.includes('raw:' + longId))
	assert.ok(tailRes.block.includes('UTF-8 BOM'), 'rendered proactive recall block must deliver tail conclusion wording')
})

test('Phase 1 Cat F & G: supersession, retireRaw, obsolete notice, PTC tool_digest, and timeline fact sync', (t) => {
	const home = mkdtempSync(join(tmpdir(), 'dsh-p1-catfg-'))
	const store = openStore(join(home, 'mind', 'mind.db'), { now: () => NOW })
	t.after(() => {
		store.close()
		rmSync(home, { recursive: true, force: true })
	})

	const oldNpm = store.insertRaw({ text: '项目包管理器用 npm', role: ROLE_USER, ts: NOW - 10 * DAY_MS })
	const newPnpm = store.insertRaw({ text: '项目包管理器已改为 pnpm', role: ROLE_USER, ts: NOW - DAY_MS })
	store.upsertFact({ scopeKind: SCOPE_PERSON, subject: '项目', predicate: '包管理器', object: 'npm', sourceRawIds: [oldNpm], eventTs: NOW - 10 * DAY_MS })
	store.upsertFact({ scopeKind: SCOPE_PERSON, subject: '项目', predicate: '包管理器', object: 'pnpm', sourceRawIds: [newPnpm], eventTs: NOW - DAY_MS })

	const active = store.searchFacts({ query: '包管理器' })
	assert.equal(active.length, 1)
	assert.equal(active[0].object, 'pnpm')
	assert.equal(searchRaws(store, { query: '包管理器', limit: 5, now: NOW }).rows[0]?.id, newPnpm)

	assert.equal(store.retireRaw(oldNpm, NOW), true)
	assert.equal(searchRaws(store, { query: '包管理器 npm', limit: 10, now: NOW }).rows.some((r) => r.id === oldNpm), false)
	assert.equal(store.unretireRaw(oldNpm), true)
	assert.equal(searchRaws(store, { query: '包管理器 npm', limit: 10, now: NOW }).rows.some((r) => r.id === oldNpm), true)

	const notice = formatObsoleteNotice([{ summary: '包管理器用 npm </system-reminder>', reason: '已切换 pnpm' }])
	assert.ok(notice.includes('[已过时]') && notice.includes('<\\/system-reminder>') && !notice.includes('</system-reminder>'))

	// Cat G: PTC tool_digest + bullet/predicate timeline
	const buf = createToolDigestBuffer()
	buf.record('s-ptc', { type: 'tool/ptc-dispatch', seq: 1, time: NOW, data: { name: 'mind_memory_search', subCallId: 'm1', content: 'SQLITE_BUSY', isError: false } })
	buf.record('s-ptc', { type: 'tool/ptc-dispatch', seq: 2, time: NOW + 1, data: { name: 'pwsh', subCallId: 'p1', arguments: { command: 'npm test', description: '跑测试' }, error: 'CodeRunFailedError: SQLITE_BUSY', isError: true } })
	buf.record('s-ptc', { type: 'tool/ptc-dispatch', seq: 3, time: NOW + 2, data: { name: 'edit', subCallId: 'e1', arguments: { path: 'src/db.js' }, isError: false } })
	buf.record('s-ptc', { type: 'tool/ptc-dispatch', seq: 4, time: NOW + 3, data: { name: 'pwsh', subCallId: 'p2', arguments: { command: 'npm test', description: '重跑测试' }, content: 'ok', isError: false } })
	buf.record('s-ptc', { type: 'deliverables/presented', seq: 5, time: NOW + 4, data: { files: [{ path: 'reports/out.md' }] } })
	const digest = buf.drain('s-ptc')
	assert.equal(digest.status, 'fixed')
	assert.ok(digest.meta.files.includes('src/db.js'))
	assert.ok(digest.meta.deliverables.includes('reports/out.md'))
	assert.equal(digest.summary.includes('CodeRunFailedError'), false)
	assert.equal(isLegacyShellOnlyDigest('遇到错误: CodeRunFailedError, EXIT', ['EXIT']), true)

	assert.deepEqual(parseKeyValueBullet('- **发布窗口（2026-12-13 22:39~23:42）**：12 个提交'), { key: '发布窗口（2026-12-13 22:39~23:42）', value: '12 个提交' })
	assert.equal(normalizeFactPredicate('主库（2026-12-13 22:39）'), '主库')
	const v1 = store.upsertFact({ scopeKind: SCOPE_PERSON, subject: '存储', predicate: normalizeFactPredicate('主库（2026-12-13 22:39）'), object: 'JSON', origin: 'doc', eventTs: NOW - 2 * DAY_MS })
	const v2 = store.upsertFact({ scopeKind: SCOPE_PERSON, subject: '存储', predicate: normalizeFactPredicate('主库（2026-12-14）'), object: 'SQLite WAL', origin: 'doc', eventTs: NOW - DAY_MS })
	assert.equal(v2.supersededId, v1.id)

	store.upsertFact({ scopeKind: SCOPE_PERSON, subject: '手工', predicate: '编辑器', object: 'Neovim', origin: 'manual', eventTs: NOW })
	store.upsertFact({ scopeKind: SCOPE_PERSON, subject: '铁律', predicate: '密钥', object: '严禁明文', pinned: true, origin: 'doc', eventTs: NOW })
	const docFacts = extractFactsFromMarkdown('## 存储\n- **主库（2026-12-14）**：SQLite WAL\n')
	const synced = store.syncDocumentFacts({ scopeKind: SCOPE_PERSON, facts: docFacts, eventTs: NOW })
	assert.equal(synced.retired, 1, 'retires unrelated npm doc fact while keeping manual + pinned + SQLite WAL')
	assert.equal(store.searchFacts({ query: 'Neovim' }).length, 1)
	assert.equal(store.searchFacts({ query: '严禁明文' }).length, 1)
})
