/**
 * Tests for Phase 3 memory architecture upgrades:
 * - Deterministic engineering entity extraction & 2-Hop SQLite graph expansion
 * - Multi-hop associative recall bridging disconnected turns with zero shared words
 * - Bi-temporal structured fact versioning (`valid_from` / `valid_to` / `supersedes_id` / point-in-time)
 * - Zero-LLM Sleep-Time Consolidation (deduplication, budget-overflow auto-sharding, fact sync, dry-run)
 * - Workbench API `op: 'consolidate'` integration
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { consolidateMemory, deduplicateMarkdown, parseKeyValueBullet } from '../src/consolidate.js'
import { extractEntities } from '../src/graph.js'
import {
	GLOBAL_MEMORY_PROMPT_MAX_CHARS,
	listTopicNames,
	readMuseFile,
	resolveMusePaths,
	writeMuseFile,
} from '../src/muse-files.js'
import { createPanelHandler, PANEL_ROUTE } from '../src/panel.js'
import { searchRaws } from '../src/retrieve.js'
import { SCOPE_PROJECT } from '../src/scope.js'
import { openStore, ROLE_ASSISTANT, ROLE_USER } from '../src/store.js'

const DAY_MS = 86_400_000

test('extractEntities identifies files, error codes, backtick symbols, tech packages, and topic tags', () => {
	const ents = extractEntities(
		'在 Windows NTFS 上排查 `src/db.js` 出现 SQLITE_BUSY，引入 sqlite-vec 并参考 [专题:database] 与 `busy_timeout`。',
	)
	const norms = new Set(ents.map((e) => e.normName))
	assert.ok(norms.has('src/db.js'))
	assert.ok(norms.has('sqlite_busy'))
	assert.ok(norms.has('sqlite-vec'))
	assert.ok(norms.has('windows'))
	assert.ok(norms.has('ntfs'))
	assert.ok(norms.has('database'))
	assert.ok(norms.has('busy_timeout'))
})

test('2-Hop SQLite entity graph bridges disconnected turns sharing zero literal keywords with the query', () => {
	const dir = mkdtempSync(join(tmpdir(), 'dsh-phase3-graph-'))
	const store = openStore(join(dir, 'mind.db'))
	try {
		// Turn A links SQLITE_BUSY <-> src/db.js
		const turnA = store.insertRaw({
			text: 'Windows NTFS 并发写时触发 SQLITE_BUSY 锁库异常，初步定位在 src/db.js',
			role: ROLE_USER,
			ts: 1000,
		})
		// Turn B links src/db.js <-> busy_timeout (does NOT mention SQLITE_BUSY at all!)
		const turnB = store.insertRaw({
			text: '给 src/db.js 加上 `busy_timeout` 和 `synchronous=NORMAL` 之后并发写入彻底稳住了',
			role: ROLE_ASSISTANT,
			ts: 2000,
		})
		// Unrelated noise
		store.insertRaw({
			text: '中午吃了一碗牛肉面，非常好吃',
			role: ROLE_USER,
			ts: 3000,
		})

		const expanded = store.expandGraph({ query: 'SQLITE_BUSY 怎么稳住的' })
		assert.ok(expanded.seedEntities.some((e) => e.toUpperCase() === 'SQLITE_BUSY'))
		assert.ok(expanded.rawScores.has(turnA), 'Hop 1 reaches Turn A')
		assert.ok(expanded.rawScores.has(turnB), 'Hop 2 bridges via src/db.js to Turn B!')

		// End-to-end hybrid search surfaces BOTH Turn A and Turn B even without vector embeddings.
		const res = searchRaws(store, { query: 'SQLITE_BUSY', limit: 5 })
		const ids = res.rows.map((r) => r.id)
		assert.ok(ids.includes(turnA), 'direct hit Turn A ranked')
		assert.ok(ids.includes(turnB), '2-hop associated fix Turn B surfaced')

		// Purging Turn A cleans orphan graph edges.
		store.softDeleteRaw(turnA)
		store.purgeDeletedRaws({ all: true })
		const pruned = store.pruneOrphanGraphEdges()
		assert.equal(pruned.edgesRemoved, 0, 'purgeDeletedRaws already cleaned deleted raw edges')
	} finally {
		store.close()
		rmSync(dir, { recursive: true, force: true })
	}
})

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
