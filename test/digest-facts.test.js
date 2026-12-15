/**
 * Phase 1 unit tests for:
 * - Real DSH PTC `tool/ptc-dispatch` / `deliverables/presented` / `user/message` tool digests
 * - Choice A read-only command filtering, wrapper stripping, error->edit->fix folding, session dedup
 * - `parseKeyValueBullet` timestamp/parenthesis/URL safety & `normalizeFactPredicate` date-tail normalization
 * - `consolidateMemory` `CORE_SECTIONS` (`当前状态`) & `[pin]` protection
 * - `graph.js` 10-min coalescing, `retractFact`/`restoreFact`, `syncDocumentFacts` (pre-v6 & v6 `origin`),
 *   grouped `listFacts`, inclusive `searchFacts`, and clean `getFactRelations`
 * - `muse-tools.js` instant doc -> timeline sync
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import {
	consolidateMemory,
	deduplicateMarkdown,
	extractFactsFromMarkdown,
	normalizeFactPredicate,
	parseKeyValueBullet,
} from '../src/consolidate.js'
import {
	GLOBAL_MEMORY_PROMPT_MAX_CHARS,
	readMuseFile,
	resolveMusePaths,
	writeMuseFile,
} from '../src/muse-files.js'
import {
	museGlobalMemoryTool,
	museTopicWriteTool,
	museWorkspaceMemoryTool,
	syncMuseScopeFacts,
} from '../src/muse-tools.js'
import { SCOPE_PERSON, SCOPE_PROJECT } from '../src/scope.js'
import { openStore } from '../src/store.js'
import { createToolDigestBuffer, isLegacyShellOnlyDigest } from '../src/tool-digest.js'

const MIN_MS = 60_000

test('tool_digest handles real DSH PTC events, apply_patch, deliverables, taskHint, and mind_* filtering', () => {
	const buf = createToolDigestBuffer()
	const session = 's-ptc-1'

	buf.record(session, {
		type: 'user/message',
		seq: 1,
		time: 1000,
		data: {
			id: 'u1',
			source: { kind: 'user' },
			content: [{ type: 'text', text: '修复 tool-digest 对 PTC 事件和 apply_patch 的解析问题并跑全量测试验证一下' }],
		},
	})
	// PTC container call `run_code` should not pollute commands or errors on success.
	buf.record(session, {
		type: 'tool/call',
		seq: 2,
		time: 1001,
		data: { callId: 'root-1', name: 'run_code', arguments: { code: '...' } },
	})
	// mind_* inside PTC must be completely ignored.
	buf.record(session, {
		type: 'tool/ptc-dispatch',
		seq: 3,
		time: 1002,
		data: {
			name: 'mind_memory_search',
			subCallId: 'sub-0',
			arguments: { query: 'SQLITE_BUSY' },
			content: [{ type: 'text', text: 'SQLITE_BUSY Error' }],
			isError: false,
		},
	})
	// apply_patch with Update + Add + Delete + duplicate edit.
	buf.record(session, {
		type: 'tool/ptc-dispatch-start',
		seq: 4,
		time: 1003,
		data: {
			name: 'apply_patch',
			subCallId: 'sub-1',
			arguments: {
				input: [
					'*** Begin Patch',
					'*** Update File: src/tool-digest.js',
					'@@',
					'*** Add File: test/digest-facts.test.js',
					'*** Update File: src/tool-digest.js',
					'*** End Patch',
				].join('\n'),
			},
		},
	})
	buf.record(session, {
		type: 'tool/ptc-dispatch',
		seq: 5,
		time: 1004,
		data: {
			name: 'apply_patch',
			subCallId: 'sub-1',
			content: [{ type: 'text', text: 'Applied patch' }],
			isError: false,
		},
	})
	// Key command with description + pass status.
	buf.record(session, {
		type: 'tool/ptc-dispatch-start',
		seq: 6,
		time: 1005,
		data: {
			name: 'pwsh',
			subCallId: 'sub-2',
			arguments: { command: 'node scripts/run-tests.mjs', description: '运行全量单元测试' },
		},
	})
	buf.record(session, {
		type: 'tool/ptc-dispatch',
		seq: 7,
		time: 1006,
		data: {
			name: 'pwsh',
			subCallId: 'sub-2',
			content: [{ type: 'text', text: 'pass 262, fail 0' }],
			isError: false,
		},
	})
	// Deliverables presented event.
	buf.record(session, {
		type: 'deliverables/presented',
		seq: 8,
		time: 1007,
		data: {
			callId: 'sub-3',
			files: [{ path: 'reports/phase1-summary.md', description: 'Phase 1 summary' }],
		},
	})
	buf.record(session, {
		type: 'tool/result',
		seq: 9,
		time: 1008,
		data: {
			callId: 'root-1',
			message: { isError: false, content: [{ type: 'text', text: 'EXISTS EXIT ERROR EQUIV' }] },
		},
	})

	const drained = buf.drain(session)
	assert.ok(drained !== null)
	assert.ok(Array.from(drained.taskHint).length <= 48)
	assert.equal(drained.status, 'ok')
	assert.match(drained.summary, /src\/tool-digest\.js/)
	assert.match(drained.summary, /test\/digest-facts\.test\.js/)
	assert.match(drained.summary, /reports\/phase1-summary\.md/)
	assert.match(drained.summary, /运行全量单元测试/)
	assert.match(drained.summary, /✓/)
	assert.equal(drained.summary.includes('EXISTS'), false)
	assert.equal(drained.summary.includes('SQLITE_BUSY'), false)
	assert.deepEqual(drained.meta.files, ['src/tool-digest.js', 'test/digest-facts.test.js'])
	assert.deepEqual(drained.meta.deliverables, ['reports/phase1-summary.md'])
})

test('tool_digest Choice A drops read-only inspection turns and never scans isError=false outputs', () => {
	const buf = createToolDigestBuffer()

	// Read-only commands + read/grep tools + misleading words in stdout (isError: false) -> null!
	buf.record('s-ro', {
		type: 'user/message',
		seq: 1,
		time: 1000,
		data: { id: 'u1', source: { kind: 'user' }, content: [{ type: 'text', text: '看一下文件列表和 git 状态' }] },
	})
	buf.record('s-ro', {
		type: 'tool/ptc-dispatch',
		seq: 2,
		time: 1001,
		data: { name: 'read', subCallId: 'r1', arguments: { path: 'src/graph.js' }, content: 'ERROR EXIT EXISTS', isError: false },
	})
	buf.record('s-ro', {
		type: 'tool/ptc-dispatch',
		seq: 3,
		time: 1002,
		data: {
			name: 'pwsh',
			subCallId: 'p1',
			arguments: { command: 'git status; Get-Content src/db.js | Select-String ERROR', description: '检查 git 状态和关键字' },
			content: 'SQLITE_BUSY TypeError CodeRunFailedError EXISTS EXIT ERROR EQUIV',
			isError: false,
		},
	})
	buf.record('s-ro', {
		type: 'tool/ptc-dispatch',
		seq: 4,
		time: 1003,
		data: {
			name: 'bash',
			subCallId: 'p2',
			arguments: { command: 'ls -la && rg foo src/ && git diff --stat' },
			content: 'ok',
			isError: false,
		},
	})
	assert.equal(buf.drain('s-ro'), null, 'Choice A: read-only inspection turn emits no digest')
})

test('tool_digest folds error->edit->pass into fixed experience, discards transient typos, strips wrappers, and deduplicates session', () => {
	const buf = createToolDigestBuffer()
	const s = 's-fold'

	// Transient JsonSchemaError typo that succeeds immediately on retry without an edit -> discarded.
	buf.record(s, {
		type: 'tool/ptc-dispatch',
		seq: 1,
		time: 1000,
		data: {
			name: 'read',
			subCallId: 'c1',
			error: 'JsonSchemaError: missing required parameter path',
			isError: true,
		},
	})
	buf.record(s, {
		type: 'tool/ptc-dispatch',
		seq: 2,
		time: 1001,
		data: {
			name: 'read',
			subCallId: 'c2',
			arguments: { path: 'src/db.js' },
			content: 'ok',
			isError: false,
		},
	})

	// Real test failure -> edit -> passing test retry -> folded as fixed!
	buf.record(s, {
		type: 'tool/ptc-dispatch',
		seq: 3,
		time: 1002,
		data: {
			name: 'pwsh',
			subCallId: 'c3',
			arguments: { command: 'npm test', description: '运行测试' },
			error: 'CodeRunFailedError: NativeCommandError: SQLITE_BUSY: database is locked',
			isError: true,
		},
	})
	buf.record(s, {
		type: 'tool/ptc-dispatch',
		seq: 4,
		time: 1003,
		data: {
			name: 'edit',
			subCallId: 'c4',
			arguments: { path: 'src/db.js' },
			isError: false,
		},
	})
	buf.record(s, {
		type: 'tool/ptc-dispatch',
		seq: 5,
		time: 1004,
		data: {
			name: 'pwsh',
			subCallId: 'c5',
			arguments: { command: 'npm test', description: '重跑测试' },
			content: 'all passed',
			isError: false,
		},
	})

	const digest = buf.drain(s)
	assert.ok(digest !== null)
	assert.equal(digest.status, 'fixed')
	assert.match(digest.summary, /重跑测试.*✓/)
	assert.match(digest.summary, /修复了 SQLITE_BUSY: database is locked/)
	assert.equal(digest.summary.includes('遇到错误'), false, 'resolved error folded, not emitted as ghost error')
	assert.equal(digest.summary.includes('JsonSchemaError'), false, 'transient arg typo discarded')
	assert.equal(digest.summary.includes('CodeRunFailedError'), false, 'wrapper boilerplate stripped')

	// Session dedup: identical consecutive summary in same session is skipped.
	buf.record(s, {
		type: 'tool/ptc-dispatch',
		seq: 6,
		time: 1005,
		data: {
			name: 'pwsh',
			subCallId: 'c3b',
			arguments: { command: 'npm test', description: '运行测试' },
			error: 'SQLITE_BUSY: database is locked',
			isError: true,
		},
	})
	buf.record(s, {
		type: 'tool/ptc-dispatch',
		seq: 7,
		time: 1006,
		data: { name: 'edit', subCallId: 'c4b', arguments: { path: 'src/db.js' }, isError: false },
	})
	buf.record(s, {
		type: 'tool/ptc-dispatch',
		seq: 8,
		time: 1007,
		data: {
			name: 'pwsh',
			subCallId: 'c5b',
			arguments: { command: 'npm test', description: '重跑测试' },
			content: 'all passed',
			isError: false,
		},
	})
	assert.equal(buf.drain(s), null, 'consecutive identical digest in same session is skipped')

	// Pure helper identifies legacy wrapper/false-positive boilerplate digests safely.
	assert.equal(isLegacyShellOnlyDigest('遇到错误: CodeRunFailedError, EXISTS, EXIT, ERROR, EQUIV', ['EXISTS']), true)
	assert.equal(
		isLegacyShellOnlyDigest('遇到错误: NativeCommandError, TypeError, CodeRunFailedError, SyntaxError', [
			'NativeCommandError',
			'TypeError',
			'CodeRunFailedError',
			'SyntaxError',
		]),
		true,
	)
	assert.equal(isLegacyShellOnlyDigest('遇到错误: SQLITE_BUSY', ['SQLITE_BUSY']), false)
	assert.equal(isLegacyShellOnlyDigest('遇到错误: SQLITE_BUSY, ECONNREFUSED, CodeRunFailedError'), false)
	assert.equal(isLegacyShellOnlyDigest('遇到错误: NativeCommandError: database is locked'), false)
	assert.equal(isLegacyShellOnlyDigest('遇到错误: CodeRunFailedError', ['CodeRunFailedError'], '修复锁库'), false)
	assert.equal(isLegacyShellOnlyDigest('修改文件: src/db.js；遇到错误: CodeRunFailedError', ['src/db.js']), false)
})

test('parseKeyValueBullet handles 22:39 timestamps, parentheses, URLs, and normalizeFactPredicate chains dated bullets', () => {
	assert.deepEqual(
		parseKeyValueBullet('- **1.0.2 内容（2026-12-13 22:39~23:42）**：12 个提交'),
		{ key: '1.0.2 内容（2026-12-13 22:39~23:42）', value: '12 个提交' },
	)
	assert.deepEqual(
		parseKeyValueBullet('- 数据库（2026-12-13 14:04:16）：SQLite WAL'),
		{ key: '数据库（2026-12-13 14:04:16）', value: 'SQLite WAL' },
	)
	assert.deepEqual(
		parseKeyValueBullet('- 文档地址：https://example.com:8443/docs'),
		{ key: '文档地址', value: 'https://example.com:8443/docs' },
	)
	assert.equal(parseKeyValueBullet('- https://example.com:8443/docs'), null)
	assert.deepEqual(
		parseKeyValueBullet('- [pin] **主数据库**：PostgreSQL'),
		{ key: '主数据库', value: 'PostgreSQL' },
	)

	assert.equal(normalizeFactPredicate('主数据库（2026-12-14）'), '主数据库')
	assert.equal(normalizeFactPredicate('主数据库 (2026-12-13)'), '主数据库')
	assert.equal(normalizeFactPredicate('1.0.2 内容（2026-12-13 22:39~23:42）'), '1.0.2 内容')

	const facts = extractFactsFromMarkdown(
		[
			'## 存储架构',
			'- **主数据库（2026-12-14）**：SQLite WAL',
			'- [pin] **备份目录**：D:/cold-backup',
		].join('\n'),
	)
	assert.equal(facts.length, 2)
	assert.equal(facts[0].predicate, '主数据库')
	assert.equal(facts[0].object, 'SQLite WAL')
	assert.equal(facts[1].predicate, '备份目录')
	assert.equal(facts[1].pinned, true)
})

test('consolidateMemory never hollows out CORE_SECTIONS (当前状态) and never deletes [pin] bullets', () => {
	const dedup = deduplicateMarkdown(
		[
			'# 全体记忆',
			'',
			'## 关于你',
			'- **数据库**：SQLite [pin]',
			'- **数据库**：PostgreSQL',
		].join('\n'),
	)
	assert.equal(dedup.retired.length, 0, '[pin] bullet must never be deleted by dedup')
	assert.match(dedup.content, /SQLite \[pin\]/)
	assert.match(dedup.content, /PostgreSQL/)

	const home = mkdtempSync(join(tmpdir(), 'dsh-phase1-core-'))
	const store = openStore(join(home, 'mind', 'mind.db'))
	try {
		const paths = resolveMusePaths(home)
		// Oversized global MEMORY.md whose ONLY big section is `当前状态` (a CORE_SECTION).
		const topics = ['认证', '路由', '缓存', '队列', '索引', '日志', '监控', '打包', '部署', '测试']
		const bigCoreBody = Array.from(
			{ length: 70 },
			(_, i) =>
				`- **${topics[i % topics.length]}_${i + 1}_项_${i * 19 + 7}**：独立子系统_${i + 200} 启用参数 alpha_${i} 与 beta_${i * 3}，完成第 ${i + 1} 轮灰度校验与回滚演练记录。`,
		).join('\n')
		const md = ['# 本项目记忆', '', '## 当前状态', bigCoreBody, ''].join('\n')
		assert.ok(Array.from(md).length > GLOBAL_MEMORY_PROMPT_MAX_CHARS)
		writeMuseFile(paths.globalMemory, md)

		const report = consolidateMemory({ home, store, now: 1_700_000_000_000 })
		assert.equal(report.shardedTopics.length, 0, 'CORE_SECTIONS like 当前状态 must never be hollowed out into a shard')
		const after = readMuseFile(paths.globalMemory).content
		assert.match(after, /认证_1_项_7/)
		assert.equal(after.includes('详见专题分片：'), false)
	} finally {
		store.close()
		rmSync(home, { recursive: true, force: true })
	}
})

test('graph.js supports 10-min coalescing, retract/restore, syncDocumentFacts, grouped listFacts, inclusive searchFacts, and clean relations', () => {
	const dir = mkdtempSync(join(tmpdir(), 'dsh-phase1-graph-'))
	const store = openStore(join(dir, 'mind', 'mind.db'))
	try {
		const t0 = 1_700_000_000_000
		const scope = { kind: SCOPE_PROJECT, key: 'proj_alpha_1' }

		// 1. 10-minute coalescing updates active row in-place + updates FTS tokens.
		const a1 = store.upsertFact({
			scopeKind: SCOPE_PROJECT,
			scopeKey: scope.key,
			subject: '构建',
			predicate: '打包器',
			object: 'Webpack',
			eventTs: t0,
			coalesceWindowMs: 10 * MIN_MS,
		})
		const a2 = store.upsertFact({
			scopeKind: SCOPE_PROJECT,
			scopeKey: scope.key,
			subject: '构建',
			predicate: '打包器',
			object: 'Vite',
			eventTs: t0 + 2 * MIN_MS,
			coalesceWindowMs: 10 * MIN_MS,
		})
		assert.equal(a2.id, a1.id, 'edits within 10 min coalesce in-place')
		assert.equal(a2.coalesced, true)
		assert.equal(store.searchFacts({ query: 'Webpack', scope }).length, 0, 'old FTS tokens replaced on coalesce')
		assert.equal(store.searchFacts({ query: 'Vite', scope })[0].id, a1.id)

		// Past 10 minutes -> creates a new version.
		const a3 = store.upsertFact({
			scopeKind: SCOPE_PROJECT,
			scopeKey: scope.key,
			subject: '构建',
			predicate: '打包器',
			object: 'Rspack',
			eventTs: t0 + 15 * MIN_MS,
			coalesceWindowMs: 10 * MIN_MS,
		})
		assert.notEqual(a3.id, a1.id)
		assert.equal(a3.supersededId, a1.id)

		// 2. retractFact & restoreFact (including conflict check).
		const retracted = store.retractFact(a3.id, t0 + 20 * MIN_MS)
		assert.equal(retracted.active, false)
		assert.equal(retracted.validTo, t0 + 20 * MIN_MS)
		const restored = store.restoreFact(a3.id)
		assert.equal(restored.active, true)
		assert.equal(restored.validTo, null)
		// Trying to restore a1 while a3 is active must fail (conflict) -> null.
		assert.equal(store.restoreFact(a1.id), null)

		// 3. grouped listFacts with status === 'all' returns 1 row per topic with accurate versionCount.
		const ungrouped = store.listFacts({ status: 'all', scope })
		assert.equal(ungrouped.rows.length, 2, 'default grouped:false stays backward-compatible')
		const grouped = store.listFacts({ status: 'all', scope, grouped: true })
		assert.equal(grouped.rows.length, 1, 'grouped:true collapses 2 versions into 1 row')
		assert.equal(grouped.total, 1)
		assert.equal(grouped.rows[0].object, 'Rspack')
		assert.equal(grouped.rows[0].versionCount, 2)

		// 4. Inclusive searchFacts surfaces global person facts with project facts ranked ahead.
		store.upsertFact({
			scopeKind: SCOPE_PERSON,
			subject: '偏好',
			predicate: '编码语言',
			object: 'TypeScript 严格模式',
			eventTs: t0 + 30 * MIN_MS,
		})
		store.upsertFact({
			scopeKind: SCOPE_PROJECT,
			scopeKey: scope.key,
			subject: '项目规范',
			predicate: '编码语言',
			object: 'TypeScript ESM 模块',
			eventTs: t0 + 25 * MIN_MS,
		})
		store.upsertFact({
			scopeKind: SCOPE_PROJECT,
			scopeKey: 'other_proj_999',
			subject: '其他项目',
			predicate: '编码语言',
			object: 'TypeScript CJS',
			eventTs: t0 + 40 * MIN_MS,
		})
		const strictProj = store.searchFacts({ query: '编码语言 TypeScript', scope })
		assert.equal(strictProj.length, 1)
		assert.equal(strictProj[0].scopeKind, SCOPE_PROJECT)

		const inclusive = store.searchFacts({ query: '编码语言 TypeScript', scope, includePerson: true })
		assert.equal(inclusive.length, 2, 'project + person returned, other project strictly isolated')
		assert.equal(inclusive[0].scopeKind, SCOPE_PROJECT, 'project fact ranked ahead of person fact')
		assert.equal(inclusive[1].scopeKind, SCOPE_PERSON)

		// 5. syncDocumentFacts retires removed doc facts while protecting pinned facts.
		store.upsertFact({
			scopeKind: SCOPE_PROJECT,
			scopeKey: scope.key,
			subject: '核心铁律',
			predicate: '端口',
			object: '8080',
			pinned: true,
			eventTs: t0,
		})
		const synced = store.syncDocumentFacts({
			scopeKind: SCOPE_PROJECT,
			scopeKey: scope.key,
			facts: [{ subject: '构建', predicate: '打包器', object: 'Rspack' }],
			eventTs: t0 + 50 * MIN_MS,
		})
		assert.equal(synced.retired, 1, 'retired 项目规范·编码语言, kept Rspack and pinned 端口')
		assert.equal(store.searchFacts({ query: '端口 8080', scope }).length, 1, 'pinned fact never retired')
		assert.equal(store.searchFacts({ query: '项目规范 编码语言', scope }).length, 0, 'removed doc fact retired')

		// 6. Clean getFactRelations: normal backtick symbols without error/file are NOT tagged `fixes`.
		const symFact = store.upsertFact({
			scopeKind: SCOPE_PROJECT,
			scopeKey: scope.key,
			subject: '习惯',
			predicate: '工具',
			object: '改用 `vitest_runner` 和 `biome_lint`',
			summary: '习惯 · 工具：改用 `vitest_runner` 和 `biome_lint`',
			eventTs: t0 + 60 * MIN_MS,
		})
		const rels = store.getFactRelations([symFact.id])
		assert.equal(rels.neighbors.some((n) => n.relation === 'fixes'), false, 'normal backtick symbols not tagged fixes')
	} finally {
		store.close()
		rmSync(dir, { recursive: true, force: true })
	}
})

test('graph.js syncDocumentFacts protects origin="manual" when schema v6 origin column exists', () => {
	const dir = mkdtempSync(join(tmpdir(), 'dsh-phase1-v6origin-'))
	const dbPath = join(dir, 'mind', 'mind.db')
	const initStore = openStore(dbPath)
	const hasOrigin = initStore.db
		.prepare('PRAGMA table_info(mem_fact)')
		.all()
		.some((col) => col.name === 'origin')
	if (!hasOrigin) {
		initStore.db.exec("ALTER TABLE mem_fact ADD COLUMN origin TEXT NOT NULL DEFAULT 'doc'")
	}
	initStore.close()

	const store = openStore(dbPath)
	try {
		const t0 = 1_700_000_000_000
		const manual = store.upsertFact({
			scopeKind: SCOPE_PERSON,
			subject: '手工事实',
			predicate: '编辑器',
			object: 'Neovim',
			origin: 'manual',
			eventTs: t0,
		})
		const docFact = store.upsertFact({
			scopeKind: SCOPE_PERSON,
			subject: '文档事实',
			predicate: '主题',
			object: 'Dark',
			origin: 'doc',
			eventTs: t0,
		})
		assert.equal(store.searchFacts({ query: 'Neovim' })[0].origin, 'manual')

		const res = store.syncDocumentFacts({
			scopeKind: SCOPE_PERSON,
			facts: [{ subject: '新文档事实', predicate: '字体', object: 'JetBrains Mono' }],
			eventTs: t0 + 1000,
		})
		assert.equal(res.retired, 1, 'retired only doc-origin fact')
		assert.equal(store.searchFacts({ query: 'Neovim' }).length, 1, 'manual fact protected from doc removal')
		assert.equal(store.searchFacts({ query: 'Dark' }).length, 0, 'removed doc fact retired')
		assert.ok(docFact.id && manual.id)
	} finally {
		store.close()
		rmSync(dir, { recursive: true, force: true })
	}
})

test('muse-tools syncs global, workspace, and topic writes directly into mem_fact and never breaks on sync failure', () => {
	const home = mkdtempSync(join(tmpdir(), 'dsh-phase1-musetools-'))
	const repo = join(home, 'demo-repo')
	mkdirSync(repo, { recursive: true })
	const store = openStore(join(home, 'mind', 'mind.db'))
	try {
		const t0 = 1_700_000_000_000
		const w1 = museGlobalMemoryTool(
			home,
			{ text: '# 全体记忆\n\n## 关于你\n- **默认语言**：中文\n- **包管理器**：pnpm\n' },
			{ store, sourceRawIds: ['r_src1'], eventTs: t0 },
		)
		assert.equal(w1.ok, true)
		assert.equal(store.searchFacts({ query: '包管理器 pnpm' }).length, 1)

		// Topic write preserves MEMORY.md facts and adds topic facts.
		const wTopic = museTopicWriteTool(
			home,
			{},
			{ topic: 'deploy', text: '# 部署规范\n- **发布方式**：蓝绿发布\n' },
			{ store, eventTs: t0 + 1000 },
		)
		assert.equal(wTopic.ok, true)
		assert.equal(store.searchFacts({ query: '包管理器 pnpm' }).length, 1)
		assert.equal(store.searchFacts({ query: '发布方式 蓝绿发布' }).length, 1)

		// Removing a bullet from MEMORY.md retires it from active mem_fact immediately.
		const w2 = museGlobalMemoryTool(
			home,
			{ old_text: '- **包管理器**：pnpm\n', new_text: '' },
			{ store, eventTs: t0 + 2000 },
		)
		assert.equal(w2.ok, true)
		assert.equal(store.searchFacts({ query: '包管理器 pnpm' }).length, 0)
		assert.equal(store.searchFacts({ query: '默认语言 中文' }).length, 1)

		// Workspace write syncs project facts cleanly.
		const ws = museWorkspaceMemoryTool(
			home,
			{ projectRoot: repo },
			{ text: '# 本项目记忆\n\n## 这是什么\n- **运行框架**：Node 22\n' },
			{ store, eventTs: t0 + 3000 },
		)
		assert.equal(ws.ok, true)
		const projScope = { kind: SCOPE_PROJECT, key: ws.scopeKey }
		assert.equal(store.searchFacts({ query: '运行框架 Node', scope: projScope }).length, 1)

		// Faulty store.syncDocumentFacts must never break a doc write.
		const brokenStore = {
			syncDocumentFacts() {
				throw new Error('simulated failure')
			},
		}
		assert.equal(syncMuseScopeFacts({ home, store: brokenStore, scopeKind: SCOPE_PERSON }), null)
		const wSafe = museGlobalMemoryTool(
			home,
			{ append: '- **编辑器**：Cursor', section: '## 关于你' },
			{ store: brokenStore },
		)
		assert.equal(wSafe.ok, true)
	} finally {
		store.close()
		rmSync(home, { recursive: true, force: true })
	}
})
