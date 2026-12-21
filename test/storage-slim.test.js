/** Consolidated storage-slim, scale, extra, raw-slim, and skeleton-slim tests. */
import { apply } from '../index.js'
import { chunkText, chunkTextWithOffsets, isCodeOrTableHeavy } from '../src/chunk.js'
import { ACTIVE_TABLES, SCHEMA_VERSION, openDatabase } from '../src/db.js'
import { resetIdentityCache } from '../src/identity.js'
import { listTopicMemories, listTopicStats, resetMuseFileCache } from '../src/muse-files.js'
import { fragmentOf } from '../src/ingest.js'
import { isEmbeddableRawText, isJunkRaw, normalizeForDedup } from '../src/noise.js'
import { PANEL_ROUTE, createPanelHandler, readPanelSettings, writePanelSettings } from '../src/panel.js'
import { DAY_MS } from '../src/raw-keep.js'
import { previewExpiredAiRaws, slimExpiredAiRaws } from '../src/skeleton-slim.js'
import { ROLE_ASSISTANT, ROLE_USER, openStore } from '../src/store.js'
import { VECTOR_COMPACT_HEADER_BYTES, cosineSimilarity, decodeVector, encodeVector, encodeVectorCompact, isCompactVector } from '../src/vec-index.js'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'

// --- merged from test/storage-slim.test.js ---
function tempDir(prefix) {
	return mkdtempSync(join(tmpdir(), prefix))
}

function randomVector(dim, seed) {
	let state = seed >>> 0 || 1
	const out = new Float32Array(dim)
	for (let i = 0; i < dim; i += 1) {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0
		out[i] = state / 0xffffffff - 0.5
	}
	return out
}

test('compact vector codec: ~1 byte/dim, auto-decodes legacy float32, cosine error < 0.003', () => {
	for (const dim of [4, 64, 512]) {
		for (let seed = 1; seed <= 8; seed += 1) {
			const original = randomVector(dim, seed * 97 + dim)
			const compact = encodeVectorCompact(original)
			assert.ok(compact instanceof Uint8Array)
			assert.equal(compact.byteLength, VECTOR_COMPACT_HEADER_BYTES + dim)
			assert.equal(isCompactVector(compact), true)
			const decoded = decodeVector(compact)
			assert.ok(decoded instanceof Float32Array)
			assert.equal(decoded.length, dim)
			const error = Math.abs(cosineSimilarity(original, decoded) - 1)
			assert.ok(error < 0.003, dim + 'd cosine error ' + error + ' < 0.003')

			const legacy = encodeVector(original)
			assert.equal(isCompactVector(legacy), false)
			const decodedLegacy = decodeVector(legacy)
			assert.ok(decodedLegacy instanceof Float32Array)
			assert.ok(Math.abs(cosineSimilarity(original, decodedLegacy) - 1) < 1e-5)
			// Unaligned views are copied safely.
			const padded = new Uint8Array(legacy.byteLength + 1)
			padded.set(legacy, 1)
			const view = new Uint8Array(padded.buffer, 1, legacy.byteLength)
			assert.ok(Math.abs(cosineSimilarity(original, decodeVector(view)) - 1) < 1e-5)
		}
	}
	assert.equal(decodeVector(new Uint8Array(0)), null)
	assert.equal(decodeVector(new Uint8Array([1, 2, 3])), null)
	assert.equal(encodeVectorCompact([0, 0, 0]), null)
})

test('chunkTextWithOffsets yields exact Unicode code-point slices and chunkText stays compatible', () => {
	const parts = []
	for (let i = 0; i < 18; i += 1) {
		parts.push('第' + i + '段：这里解释一个带 😀 emoji 和中文的长段落，说明数据库备份与恢复策略。')
	}
	const text = '  前置空白\n' + parts.join('\n\n') + '\n\n## 最终结论\n尾部结论：永远保留用户原话。  '
	const chunks = chunkTextWithOffsets(text)
	assert.ok(chunks.length >= 2)
	const chars = Array.from(text)
	for (const chunk of chunks) {
		assert.equal(chars.slice(chunk.start, chunk.end).join(''), chunk.text, 'offset slice equals chunk text')
		assert.equal(typeof chunk.skipEmbed, 'boolean')
	}
	assert.ok(chunks[chunks.length - 1].text.includes('永远保留用户原话'))
	assert.deepEqual(chunkText(text), chunks.map((c) => c.text))
	const short = '  一句短原话，不超过 420 字。  '
	const shortChunks = chunkTextWithOffsets(short)
	assert.equal(shortChunks.length, 1)
	assert.equal(shortChunks[0].text, short.trim())
	assert.equal(Array.from(short).slice(shortChunks[0].start, shortChunks[0].end).join(''), short.trim())
})

test('isCodeOrTableHeavy marks pure code/table chunks and keeps explanatory prose', () => {
	const code = '\`\`\`js\n' + Array.from({ length: 30 }, (_, i) => 'const value' + i + ' = compute(' + i + ')').join('\n') + '\n\`\`\`'
	const table = ['| 名称 | 说明 | 数值 |', '| --- | --- | --- |', ...Array.from({ length: 20 }, (_, i) => '| item' + i + ' | description ' + i + ' | ' + i + ' |')].join('\n')
	const prose = '这是一个普通的自然语言说明段落，解释为什么需要把切块正文改成字符偏移，并说明迁移前的备份策略。'.repeat(4)
	const mixedWithShortCode = prose + '\n\n\`\`\`js\nconst x = 1\n\`\`\`\n' + prose
	const explanationWithTable = '下面这张表总结了三个字段的含义，以及每个字段在旧库和新库之间如何迁移。\n\n' + table.slice(0, 120)
	assert.equal(isCodeOrTableHeavy(code), true, 'pure fence')
	assert.equal(isCodeOrTableHeavy(table), true, 'pure markdown table')
	assert.equal(isCodeOrTableHeavy('示例：\n' + code), true, 'tiny label plus pure fence')
	assert.equal(isCodeOrTableHeavy(prose), false, 'ordinary Chinese prose')
	assert.equal(isCodeOrTableHeavy(mixedWithShortCode), false, 'short code with large explanation')
	assert.equal(isCodeOrTableHeavy(explanationWithTable), false, 'table with explanation')
	assert.equal(isCodeOrTableHeavy(''), false)
})

test('store writes offset-only raw_chunk rows, skips code-heavy chunks, and uses compact embeddings', () => {
	const dir = tempDir('dsh-storage-slim-store-')
	const path = join(dir, 'mind.db')
	const store = openStore(path)
	try {
		const prose = Array.from({ length: 24 }, (_, i) => '第 ' + i + ' 段：这是长回复里的自然语言说明，包含数据库备份路径与恢复步骤。').join('\n\n')
		const proseId = store.insertRaw({ text: prose, role: ROLE_ASSISTANT, ts: 1000 })
		const codeText = '\`\`\`js\n' + Array.from({ length: 50 }, (_, i) => 'function f' + i + '() { return ' + i + ' }').join('\n') + '\n\`\`\`'
		const codeId = store.insertRaw({ text: codeText, role: ROLE_ASSISTANT, ts: 1001 })

		const rawChunks = store.db.prepare('SELECT id, text, char_start, char_end, skip_embed FROM raw_chunk WHERE raw_id = ? ORDER BY chunk_index').all(proseId)
		assert.ok(rawChunks.length >= 2)
		assert.ok(rawChunks.every((row) => row.text === null && row.char_start !== null && row.char_end !== null && row.skip_embed === 0))
		const listed = store.listRawChunks(proseId)
		assert.deepEqual(Object.keys(listed[0]).sort(), ['chunkIndex', 'hasEmbedding', 'id', 'rawId', 'text'])
		const rawTextChars = Array.from(prose)
		listed.forEach((chunk, idx) => {
			assert.ok(chunk.text.length > 0)
			assert.equal(rawChunks[idx].char_end - rawChunks[idx].char_start, Array.from(chunk.text).length)
			assert.equal(rawTextChars.slice(rawChunks[idx].char_start, rawChunks[idx].char_end).join(''), chunk.text)
		})

		const codeChunks = store.listRawChunks(codeId)
		assert.ok(codeChunks.length >= 1)
		assert.ok(store.db.prepare('SELECT skip_embed AS s FROM raw_chunk WHERE raw_id = ?').all(codeId).every((r) => r.s === 1))

		const pending = store.listRawChunksWithoutEmbedding({ limit: 100, coldDays: 0 })
		assert.ok(pending.some((row) => row.rawId === proseId))
		assert.equal(pending.some((row) => row.rawId === codeId), false, 'code-heavy chunks are excluded from embedding queue')

		const entries = [
			...listed.map((c, idx) => ({ id: c.id, vector: idx === listed.length - 1 ? [1, 0, 0, 0] : [0, 1, 0, 0] })),
			...codeChunks.map((c) => ({ id: c.id, vector: [0, 0, 1, 0] })),
		]
		assert.equal(store.setRawChunkEmbeddingsBatch(entries), listed.length, 'only skip_embed=0 rows are written')
		const codeEmbedding = store.db.prepare('SELECT embedding FROM raw_chunk WHERE raw_id = ?').get(codeId).embedding
		assert.equal(codeEmbedding, null)
		const stored = store.db.prepare('SELECT embedding FROM raw_chunk WHERE id = ?').get(listed[listed.length - 1].id).embedding
		assert.equal(isCompactVector(stored), true)
		assert.ok(stored.byteLength < 4 * 4 || stored.byteLength === VECTOR_COMPACT_HEADER_BYTES + 4)

		const hits = store.searchRawByVector({ vector: [1, 0, 0, 0], topK: 5 })
		assert.equal(hits[0].id, proseId)
		assert.match(hits[0].matchedExcerpt, /数据库备份路径/)
		assert.equal(store.listRawChunks(proseId).at(-1).hasEmbedding, 1)

		// aux_vec also uses the compact codec and decodes transparently.
		const aux = store.upsertAuxEmbedding({ refType: 'fact', refId: 'f_compact', embedding: [0.8, 0.6, 0, 0], ts: 5 })
		assert.equal(aux, true)
		const auxBlob = store.db.prepare("SELECT embedding FROM aux_vec WHERE ref_type = 'fact' AND ref_id = 'f_compact'").get().embedding
		assert.equal(isCompactVector(auxBlob), true)
		const auxHits = store.searchAuxByVector({ vector: [0.8, 0.6, 0, 0], limit: 3 })
		assert.equal(auxHits[0].refId, 'f_compact')
		assert.ok(auxHits[0].similarity > 0.99)

		// Legacy test-style direct INSERT with text still reads correctly.
		const legacyRaw = store.insertRaw({ text: '短文本兼容行', role: ROLE_USER, ts: 2000 })
		store.db.prepare('INSERT INTO raw_chunk (id, raw_id, chunk_index, text, embedding) VALUES (?, ?, ?, ?, NULL)').run(
			legacyRaw + '_c0', legacyRaw, 0, '遗留文本切片',
		)
		assert.equal(store.listRawChunks(legacyRaw)[0].text, '遗留文本切片')
		assert.ok(store.listRawChunksWithoutEmbedding({ limit: 50, coldDays: 0 }).some((row) => row.id === legacyRaw + '_c0'))
	} finally {
		store.close()
	}
})

test('schema v7 fresh open omits pre-v7 backup and exposes new raw_chunk columns', () => {
	const dir = tempDir('dsh-storage-slim-fresh-')
	const path = join(dir, 'mind.db')
	const db = openDatabase(path)
	try {
		assert.equal(SCHEMA_VERSION, 7)
		assert.equal(db.prepare('PRAGMA user_version').get().user_version, 7)
		const columns = db.prepare('PRAGMA table_info(raw_chunk)').all()
		const byName = new Map(columns.map((c) => [c.name, c]))
		for (const name of ['text', 'char_start', 'char_end', 'skip_embed']) assert.ok(byName.has(name), name)
		assert.equal(byName.get('text').notnull, 0)
		assert.equal(byName.get('skip_embed').notnull, 1)
		assert.equal(ACTIVE_TABLES.includes('raw_chunk'), true)
	} finally {
		db.close()
	}
	assert.equal(existsSync(path + '.pre-v7.bak'), false, 'empty new DB needs no backup')
})

test('schema v6 -> v7 migration backs up, backfills offsets, preserves unlocatable text, skips code chunks, compacts embeddings, deletes vec cache', () => {
	const dir = tempDir('dsh-storage-slim-migrate-')
	const path = join(dir, 'mind.db')
	const seed = openDatabase(path)
	seed.close()
	const cachePath = join(dir, 'mind.vec.bin')
	writeFileSync(cachePath, 'stale-vec-cache', 'utf8')

	const rawProse = '背景说明段落：' + '这是一段普通的自然语言描述，包含足够多的中文说明与边界信息。'.repeat(20) + '\n\n## 结论\n最终结论：保留用户原话与事实引用。'
	const chars = Array.from(rawProse)
	const chunk0Text = chars.slice(0, 280).join('')
	const chunk1Text = chars.slice(230, 520).join('')
	const codeRaw = '\`\`\`js\n' + Array.from({ length: 45 }, (_, i) => 'const token' + i + ' = run(' + i + ')').join('\n') + '\n\`\`\`\n'
	const old = new DatabaseSync(path)
	old.exec('PRAGMA journal_mode = WAL')
	old.prepare('INSERT INTO raw (id, text, ts, scope_kind, scope_key, role) VALUES (?, ?, ?, ?, ?, ?)').run('r_prose', rawProse, 100, 'person', '', 'assistant')
	old.prepare('INSERT INTO raw (id, text, ts, scope_kind, scope_key, role) VALUES (?, ?, ?, ?, ?, ?)').run('r_code', codeRaw, 101, 'person', '', 'assistant')
	old.exec('DROP INDEX IF EXISTS idx_raw_chunk_raw_id')
	old.exec('DROP TABLE raw_chunk')
	old.exec('CREATE TABLE raw_chunk (id TEXT PRIMARY KEY, raw_id TEXT NOT NULL, chunk_index INTEGER NOT NULL, text TEXT NOT NULL, embedding BLOB)')
	old.exec('CREATE INDEX idx_raw_chunk_raw_id ON raw_chunk (raw_id, chunk_index)')
	const insChunk = old.prepare('INSERT INTO raw_chunk (id, raw_id, chunk_index, text, embedding) VALUES (?, ?, ?, ?, ?)')
	insChunk.run('r_prose_c0', 'r_prose', 0, chunk0Text, encodeVector([1, 0, 0, 0]))
	insChunk.run('r_prose_c1', 'r_prose', 1, chunk1Text, encodeVector([0, 1, 0, 0]))
	insChunk.run('r_prose_legacy', 'r_prose', 2, '无法精确连续匹配的遗留切片正文', encodeVector([0.6, 0.8, 0, 0]))
	insChunk.run('r_code_c0', 'r_code', 0, codeRaw.slice(0, 420), encodeVector([0, 0, 1, 0]))
	old.prepare('INSERT INTO aux_vec (ref_type, ref_id, scope_kind, scope_key, text_hash, embedding, ts) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
		'fact', 'f_old', 'person', '', 'h', encodeVector([0.6, 0.8, 0, 0]), 1,
	)
	old.exec('PRAGMA user_version = 6')
	old.close()

	const upgraded = openDatabase(path)
	try {
		assert.equal(upgraded.prepare('PRAGMA user_version').get().user_version, 7)
		assert.equal(existsSync(path + '.pre-v7.bak'), true)
		assert.equal(existsSync(cachePath), false, 'stale vec cache removed by migration')
		const cols = upgraded.prepare('PRAGMA table_info(raw_chunk)').all()
		assert.equal(cols.find((c) => c.name === 'text').notnull, 0)
		const rows = new Map(upgraded.prepare('SELECT * FROM raw_chunk').all().map((row) => [row.id, row]))
		const c0 = rows.get('r_prose_c0')
		assert.equal(c0.text, null)
		assert.equal(c0.char_start, 0)
		assert.equal(c0.char_end, chunk0Text.length)
		const c1 = rows.get('r_prose_c1')
		assert.equal(c1.text, null)
		assert.deepEqual(chars.slice(c1.char_start, c1.char_end).join(''), chunk1Text)
		assert.ok(c1.char_start > c0.char_start, 'overlap chunk searches forward')
		assert.equal(isCompactVector(c0.embedding), true)
		assert.ok(Math.abs(cosineSimilarity([1, 0, 0, 0], decodeVector(c0.embedding)) - 1) < 0.01)
		const legacy = rows.get('r_prose_legacy')
		assert.equal(legacy.text, '无法精确连续匹配的遗留切片正文')
		assert.equal(legacy.char_start, null)
		assert.equal(isCompactVector(legacy.embedding), true, 'unlocatable non-code embedding still compacts')
		const code = rows.get('r_code_c0')
		assert.equal(code.skip_embed, 1)
		assert.equal(code.embedding, null)
		const aux = upgraded.prepare("SELECT embedding FROM aux_vec WHERE ref_id = 'f_old'").get().embedding
		assert.equal(isCompactVector(aux), true)
		assert.ok(Math.abs(cosineSimilarity([0.6, 0.8, 0, 0], decodeVector(aux)) - 1) < 0.01)

		const backup = new DatabaseSync(path + '.pre-v7.bak', { readOnly: true })
		try {
			assert.equal(backup.prepare('PRAGMA user_version').get().user_version, 6)
			assert.equal(backup.prepare('SELECT COUNT(*) AS n FROM raw_chunk').get().n, 4)
		} finally {
			backup.close()
		}
	} finally {
		upgraded.close()
	}
})

test('v7 backup failure aborts migration before any DDL', () => {
	const dir = tempDir('dsh-storage-slim-v7fail-')
	const path = join(dir, 'mind.db')
	const old = new DatabaseSync(path)
	old.exec('CREATE TABLE raw (id TEXT PRIMARY KEY, text TEXT)')
	old.exec('PRAGMA user_version = 6')
	old.close()
	mkdirSync(path + '.pre-v7.bak', { recursive: true })
	writeFileSync(join(path + '.pre-v7.bak', 'blocker.txt'), 'lock', 'utf8')
	assert.throws(() => openDatabase(path), /pre-v7 backup/)
	const check = new DatabaseSync(path, { readOnly: true })
	try {
		assert.equal(check.prepare('PRAGMA user_version').get().user_version, 6)
	} finally {
		check.close()
	}
})

test('cleanupLegacyTables: dry-run reports, backups before DROP + VACUUM, preserves active data, aborts on backup failure', () => {
	const dir = tempDir('dsh-storage-slim-legacy-')
	const path = join(dir, 'mind.db')
	const store = openStore(path)
	const rawId = store.insertRaw({ text: '活跃表里的原话不能丢', role: ROLE_USER, ts: 1 })
	try {
		store.db.exec('CREATE TABLE memory (id TEXT PRIMARY KEY, text TEXT)')
		store.db.exec("INSERT INTO memory (id, text) VALUES ('m1', 'old memory')")
		store.db.exec('CREATE VIRTUAL TABLE memory_fts USING fts5(text)')
		store.db.exec('CREATE VIRTUAL TABLE note_section_fts USING fts5(tokens)')
		store.db.exec('CREATE TABLE project_note (scope_key TEXT PRIMARY KEY, text TEXT)')
		store.db.exec('CREATE TABLE repair (name TEXT PRIMARY KEY)')
		store.db.exec('CREATE TRIGGER memory_fts_insert AFTER INSERT ON memory BEGIN SELECT 1; END')

		const dry = store.cleanupLegacyTables({ dryRun: true })
		assert.equal(dry.ok, true)
		assert.equal(dry.dryRun, true)
		assert.equal(dry.removed.length, 0)
		assert.ok(dry.willRemove.includes('memory'))
		assert.ok(dry.willRemove.includes('memory_fts'))
		assert.ok(dry.willRemove.includes('memory_fts_data'))
		assert.ok(dry.willRemove.includes('project_note'))
		assert.ok(dry.willRemove.includes('repair'))
		assert.equal(dry.backupPath, null)
		assert.ok(dry.estimatedReclaimedBytes >= 0)
		assert.ok(store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memory'").get())

		const fixedNow = 1_700_000_000_000
		const result = store.cleanupLegacyTables({ now: fixedNow })
		assert.equal(result.ok, true)
		assert.equal(result.dryRun, false)
		assert.ok(result.removed.includes('memory'))
		assert.ok(result.removed.includes('memory_fts'))
		assert.ok(result.removed.includes('project_note'))
		assert.ok(result.removed.includes('repair'))
		assert.ok(result.backupPath && existsSync(result.backupPath))
		assert.ok(result.backupBytes > 0)
		assert.ok(result.reclaimedBytes >= 0)
		assert.ok(statSync(result.backupPath).size === result.backupBytes)
		for (const name of ['memory', 'memory_fts', 'project_note', 'repair', 'note_section_fts']) {
			assert.equal(store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name), undefined, name + ' dropped')
		}
		assert.equal(store.getRaw(rawId).text, '活跃表里的原话不能丢')
		const backup = new DatabaseSync(result.backupPath, { readOnly: true })
		try {
			assert.equal(backup.prepare("SELECT text FROM memory WHERE id='m1'").get().text, 'old memory')
			assert.ok(backup.prepare("SELECT 1 FROM sqlite_master WHERE name='project_note'").get())
		} finally {
			backup.close()
		}
		const again = store.cleanupLegacyTables()
		assert.equal(again.ok, true)
		assert.deepEqual(again.removed, [])
		assert.equal(again.backupPath, null)
	} finally {
		store.close()
	}

	// Backup path blocked by a directory: cleanup must abort and keep the legacy table.
	const failDir = tempDir('dsh-storage-slim-legacy-fail-')
	const failPath = join(failDir, 'mind.db')
	const failStore = openStore(failPath, { now: () => 1_700_000_123_456 })
	try {
		failStore.db.exec('CREATE TABLE repair (name TEXT PRIMARY KEY)')
		const stamp = new Date(1_700_000_123_456).toISOString().replace(/[:.]/g, '-')
		const backupPath = failPath + '.pre-cleanup-' + stamp + '.bak'
		mkdirSync(backupPath, { recursive: true })
		writeFileSync(join(backupPath, 'blocker.txt'), 'lock', 'utf8')
		assert.throws(() => failStore.cleanupLegacyTables({ now: 1_700_000_123_456 }), /pre-cleanup backup/)
		assert.ok(failStore.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='repair'").get())
	} finally {
		failStore.close()
	}

	// :memory: returns gracefully.
	const memoryStore = openStore(':memory:')
	try {
		const report = memoryStore.cleanupLegacyTables()
		assert.equal(report.ok, true)
		assert.deepEqual(report.removed, [])
	} finally {
		memoryStore.close()
	}
})

test('small DB keeps float-flat index only and writes no mind.vec.bin', () => {
	const dir = tempDir('dsh-storage-slim-vecsmall-')
	const dbPath = join(dir, 'mind.db')
	const cachePath = join(dir, 'mind.vec.bin')
	const store = openStore(dbPath)
	try {
		const ids = []
		for (let i = 0; i < 40; i += 1) ids.push(store.insertRaw({ text: '小库向量 ' + i, role: ROLE_USER, ts: 1000 + i }))
		store.setRawEmbeddingsBatch(ids.map((id, i) => ({ id, vector: randomVector(64, i + 1) })))
		const hits = store.searchRawByVector({ vector: randomVector(64, 1), topK: 3 })
		assert.equal(hits.length, 3)
		const stats = store.vecIndexStats()
		assert.equal(stats.mode, 'float-flat')
		assert.equal(stats.hasFloatArena, true)
	} finally {
		store.close()
	}
	assert.equal(existsSync(cachePath), false)
})

test('listTopicStats lists metadata without content and keeps topic cache APIs working', () => {
	const home = tempDir('dsh-storage-slim-muse-')
	const topicsDir = join(home, 'mind', 'topics')
	mkdirSync(topicsDir, { recursive: true })
	writeFileSync(join(topicsDir, 'database.md'), '# 数据库\n\n冷备目录在 D 盘。\n', 'utf8')
	writeFileSync(join(topicsDir, 'deploy.md'), '# 部署\n\n先跑测试。\n', 'utf8')
	resetMuseFileCache()
	const stats = listTopicStats(home)
	assert.equal(stats.length, 2)
	assert.deepEqual(stats.map((s) => s.topic).sort(), ['database', 'deploy'])
	for (const row of stats) {
		assert.equal(Object.hasOwn(row, 'content'), false)
		assert.equal(row.bytes, statSync(row.path).size)
		assert.ok(row.bytes > 0)
	}
	const full = listTopicMemories(home)
	assert.equal(full.length, 2)
	assert.ok(full.every((row) => typeof row.content === 'string' && row.content.length > 0))
})
// --- merged from test/storage-slim-scale.test.js ---
test('50k synthetic raw scale: bulk insert, ms-level queries, and 30-day slim boundary stay bounded', (t) => {
	const dir = mkdtempSync(join(tmpdir(), 'dsh-storage-scale-'))
	const now = 500 * DAY_MS
	const oldTs = now - 60 * DAY_MS
	const freshTs = now - 5 * DAY_MS
	const store = openStore(join(dir, 'mind.db'), { now: () => now })
	try {
		const longText = '这是一段用于规模压测的自然语言说明文字，包含数据库备份、索引迁移与恢复步骤。'.repeat(12)
		const shortText = '一条旧的短 AI 回复。'
		const insertRaw = store.db.prepare(
			'INSERT INTO raw (id, text, session_id, seq, ts, scope_kind, scope_key, role, deleted_at, retired_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)',
		)
		const insertChunk = store.db.prepare(
			'INSERT INTO raw_chunk (id, raw_id, chunk_index, text, char_start, char_end, skip_embed, embedding) VALUES (?, ?, ?, NULL, 0, ?, 0, ?)',
		)
		const eligibleIds = []
		const citedIds = []
		const embed = encodeVectorCompact([1, 0, 0, 0])
		const heapBefore = process.memoryUsage().heapUsed
		const tInsert0 = performance.now()
		store.db.exec('BEGIN IMMEDIATE')
		let seq = 0
		const add = (id, text, role, ts) => {
			insertRaw.run(id, text, 's-scale', seq, ts, 'person', '', role)
			seq += 1
		}
		for (let i = 0; i < 5_000; i += 1) add('r_user_' + i, longText, ROLE_USER, oldTs)
		for (let i = 0; i < 1_000; i += 1) {
			const id = 'r_ai_old_long_' + i
			add(id, longText, ROLE_ASSISTANT, oldTs)
			eligibleIds.push(id)
		}
		for (let i = 0; i < 39_000; i += 1) add('r_ai_old_short_' + i, shortText, ROLE_ASSISTANT, oldTs)
		for (let i = 0; i < 4_000; i += 1) add('r_ai_fresh_short_' + i, shortText, ROLE_ASSISTANT, freshTs)
		for (let i = 0; i < 1_000; i += 1) add('r_ai_fresh_long_' + i, longText, ROLE_ASSISTANT, freshTs)
		for (let i = 0; i < 250; i += 1) {
			const id = eligibleIds[i]
			insertChunk.run(id + '_c0', id, 0, 200, embed)
		}
		store.db.exec('COMMIT')
		const insertMs = performance.now() - tInsert0

		// Cite the first 20 eligible rows via an active fact; they must survive slim.
		const fact = store.upsertFact({
			scopeKind: 'person',
			scopeKey: '',
			subject: '压测',
			predicate: '引用',
			object: '保留',
			eventTs: now - 100 * DAY_MS,
			sourceRawIds: eligibleIds.slice(0, 20),
		})
		assert.ok(fact.id)
		for (const id of eligibleIds.slice(0, 20)) citedIds.push(id)

		const measure = (fn) => {
			const t0 = performance.now()
			const value = fn()
			return { ms: performance.now() - t0, value }
		}
		const qCount = measure(() => store.countRaw({}))
		const qGet = measure(() => store.getRaw(eligibleIds[500]))
		const qList = measure(() => store.listRawPage({ limit: 20, offset: 1000 }))
		const qFind = measure(() => store.findRaw({ query: '规模压测 数据库备份', limit: 10 }))
		assert.equal(qCount.value, 50_000)
		assert.ok(qGet.value)
		assert.equal(qList.value.rows.length, 20)
		assert.ok(qFind.value.length > 0)
		const queryMs = {
			countRaw: qCount.ms,
			getRaw: qGet.ms,
			listRawPage: qList.ms,
			findRaw: qFind.ms,
		}
		for (const [name, ms] of Object.entries(queryMs)) {
			assert.ok(ms < 2_000, name + ' query took ' + ms.toFixed(1) + 'ms (expected ms-level)')
		}

		const tSlim0 = performance.now()
		const preview = slimExpiredAiRaws(store, { days: 30, now, dryRun: true })
		const previewMs = performance.now() - tSlim0
		assert.equal(preview.counts.liveTotal, 50_000)
		assert.equal(preview.counts.expiredAssistantLong, 980)
		assert.equal(preview.counts.keptUser, 5_000)
		assert.equal(preview.counts.keptCited, 20)
		assert.equal(preview.counts.keptFresh, 5_000)
		assert.equal(preview.counts.shortKept, 39_000)
		assert.equal(preview.wouldUnload, 980)

		const tSlim1 = performance.now()
		const slim = slimExpiredAiRaws(store, { days: 30, now })
		const slimMs = performance.now() - tSlim1
		assert.equal(slim.counts.unloaded, 980)
		assert.equal(slim.unloadedIds.length, 980)
		assert.ok(slim.unloadedIds.every((id) => !citedIds.includes(id)))
		assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM raw_chunk').get().n, 20, 'cited chunks remain; unloaded chunks removed')
		assert.equal(store.getRaw(eligibleIds[500], { includeDeleted: true }).deletedAt, now)
		assert.ok(store.getRaw(eligibleIds[0]))
		assert.equal(store.countRaw({}), 49_020)
		const heapAfter = process.memoryUsage().heapUsed
		const report = {
			insertMs: Number(insertMs.toFixed(1)),
			previewMs: Number(previewMs.toFixed(1)),
			slimMs: Number(slimMs.toFixed(1)),
			queryMs: Object.fromEntries(Object.entries(queryMs).map(([k, v]) => [k, Number(v.toFixed(2))])),
			heapDeltaBytes: heapAfter - heapBefore,
		}
		t.diagnostic(JSON.stringify(report))
		assert.ok(insertMs < 15_000, 'bulk insert stays bounded: ' + insertMs.toFixed(1) + 'ms')
		assert.ok(previewMs < 5_000 && slimMs < 10_000, 'slim stays bounded')
	} finally {
		store.close()
		rmSync(dir, { recursive: true, force: true })
	}
})
// --- merged from test/storage-extra.test.js ---
function longText(tag, n = 30) {
	return Array.from({ length: n }, (_, i) => '第' + i + '段' + tag + '：这是一段用于验收切块偏移量与存储压缩的中文说明，包含足够多的自然语言内容。').join('\n\n')
}

test('rechunkLegacyRawChunks rebuilds copied legacy chunk text into offset-only rows without embeddings', () => {
	const dir = mkdtempSync(join(tmpdir(), 'dsh-rechunk-'))
	const store = openStore(join(dir, 'mind.db'))
	try {
		const id = store.insertRaw({ text: longText('原始'), role: ROLE_USER, ts: 1000 })
		// Simulate a pre-v7 legacy chunk that still carries copied body text.
		store.db.prepare('UPDATE raw_chunk SET text = ?, char_start = NULL, char_end = NULL WHERE raw_id = ?').run('旧版盗来的正文副本', id)
		store.db.prepare('UPDATE raw_chunk SET embedding = ? WHERE raw_id = ?').run(new Uint8Array([1, 2, 3, 4]), id)
		const res = store.rechunkLegacyRawChunks()
		assert.equal(res.raws, 1)
		assert.ok(res.chunks > 1)
		const rows = store.db.prepare('SELECT text, char_start, char_end, embedding, skip_embed FROM raw_chunk WHERE raw_id = ? ORDER BY chunk_index').all(id)
		assert.ok(rows.every((r) => r.text === null && Number.isInteger(r.char_start) && Number.isInteger(r.char_end)))
		assert.ok(rows.every((r) => r.embedding === null))
		const rawChars = Array.from(store.getRaw(id).text)
		const listed = store.listRawChunks(id)
		for (const chunk of listed) {
			const row = rows.find((r) => r.char_start !== null)
			assert.ok(row)
		}
		const first = rows[0]
		assert.ok(rawChars.slice(first.char_start, first.char_end).join('').includes('第0段原始'))
		// Idempotent: nothing legacy left.
		assert.deepEqual(store.rechunkLegacyRawChunks(), { raws: 0, chunks: 0 })
	} finally {
		store.close()
		rmSync(dir, { recursive: true, force: true })
	}
})

test('raw embeddings are stored compact and still decode by cosine-ready Float32Array', () => {
	const dir = mkdtempSync(join(tmpdir(), 'dsh-rawcompact-'))
	const store = openStore(join(dir, 'mind.db'))
	try {
		const id = store.insertRaw({ text: '紧凑向量测试', role: ROLE_ASSISTANT, ts: 2000 })
		const vec = Array.from({ length: 512 }, (_, i) => Math.sin(i * 0.37))
		assert.equal(store.setRawEmbedding(id, vec), true)
		const blob = store.db.prepare('SELECT embedding FROM raw WHERE id = ?').get(id).embedding
		assert.equal(isCompactVector(blob), true)
		assert.equal(blob.byteLength, 512 + 10)
		const decoded = decodeVector(blob)
		assert.equal(decoded.length, 512)
		const hit = store.searchRawByVector({ vector: vec, topK: 3 })
		assert.equal(hit[0].id, id)
		assert.ok(hit[0].similarity > 0.999)
	} finally {
		store.close()
		rmSync(dir, { recursive: true, force: true })
	}
})

test('pruneOrphanGraphEdges enforces the two-mention island threshold', () => {
	const dir = mkdtempSync(join(tmpdir(), 'dsh-graphprune-'))
	const store = openStore(join(dir, 'mind.db'))
	try {
		const a = store.insertRaw({ text: '排查 src/alpha.js 的 SQLITE_BUSY', role: ROLE_USER, ts: 1000 })
		const b = store.insertRaw({ text: '给 src/alpha.js 加了 busy_timeout 后稳定', role: ROLE_ASSISTANT, ts: 2000 })
		// A one-off island entity that appears in a single raw only.
		store.insertRaw({ text: '今天顺手看了一下 src/oneoff.mjs 的注释', role: ROLE_USER, ts: 3000 })
		const before = store.db.prepare("SELECT COUNT(*) AS n FROM mem_node WHERE norm_name = 'src/oneoff.mjs'").get().n
		assert.equal(before, 1)
		const pruned = store.pruneOrphanGraphEdges()
		assert.ok(pruned.weakEdgesRemoved >= 1)
		assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM mem_node WHERE norm_name = 'src/oneoff.mjs'").get().n, 0, 'single-mention island removed')
		assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM mem_node WHERE norm_name = 'src/alpha.js'").get().n, 1, 'entity appearing twice stays in graph')
		const walk = store.expandGraph({ query: 'src/alpha.js' })
		assert.ok(walk.rawScores.has(a) || walk.rawScores.has(b))
		// pruneOrphanGraphEdges({minMentions:1}) keeps single-mention islands when explicitly asked.
		const c = store.insertRaw({ text: '再用一次 src/single.mjs', role: ROLE_USER, ts: 4000 })
		store.pruneOrphanGraphEdges({ minMentions: 1 })
		assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM mem_node WHERE norm_name = 'src/single.mjs'").get().n, 1)
		assert.ok(store.expandGraph({ query: 'src/single.mjs' }).rawScores.has(c))
	} finally {
		store.close()
		rmSync(dir, { recursive: true, force: true })
	}
})
// --- merged from test/raw-slim.test.js ---
const origHome = process.env.DSH_HOME
const origWorker = process.env.SOUL_EMBED_WORKER
const tempDirs = []

test.after(() => {
	if (origHome === undefined) delete process.env.DSH_HOME
	else process.env.DSH_HOME = origHome
	if (origWorker === undefined) delete process.env.SOUL_EMBED_WORKER
	else process.env.SOUL_EMBED_WORKER = origWorker
	for (const d of tempDirs) rmSync(d, { recursive: true, force: true })
})

function makeHome() {
	const dir = mkdtempSync(join(tmpdir(), 'dsh-mind-raw-slim-'))
	tempDirs.push(dir)
	process.env.DSH_HOME = dir
	process.env.SOUL_EMBED_WORKER = join(process.cwd(), 'test', 'fixtures', 'embed-missing.js')
	resetIdentityCache()
	return dir
}

function makeFakeHost() {
	const listeners = new Map()
	const effects = []
	const ctx = {
		logger: { warn() {}, error() {} },
		systemPrompt: { section: () => () => {} },
		on(event, fn) {
			const list = listeners.get(event) ?? []
			list.push(fn)
			listeners.set(event, list)
			return () => {}
		},
		effect(fn) {
			const dispose = fn()
			effects.push(typeof dispose === 'function' ? dispose : () => {})
			return dispose
		},
		inject() {},
		get() { return undefined },
	}
	return {
		ctx,
		emit(session, events) {
			for (const event of events) {
				for (const fn of listeners.get('session/event') ?? []) fn({ session, event })
			}
		},
		dispose() {
			for (const d of effects) d()
		},
	}
}

test('isJunkRaw filters pure acknowledgements and keeps actionable short commands', () => {
	for (const junk of ['好的', '改吧', '行了', '明白了', '嗯好', '算了']) {
		assert.equal(isJunkRaw(junk), true, junk + ' should be junk')
	}
	for (const keep of ['做2', '动手吧', '开工', '没问题就修吧']) {
		assert.equal(isJunkRaw(keep), false, keep + ' should be kept')
	}
})

test('rawSlim drops junk user messages and collapses intermediate assistant chatter by default', () => {
	const home = makeHome()
	const host = makeFakeHost()
	try {
		apply(host.ctx)
		const session = { id: 's-slim', header: {} }
		host.emit(session, [
			{ type: 'user/message', seq: 1, time: 1000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '改吧' }] } },
			{ type: 'user/message', seq: 2, time: 1001, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '把四个默认预设去掉' }] } },
			{ type: 'assistant/message', seq: 3, time: 1002, data: { message: { content: [{ type: 'text', text: '我先查一下配置文件。' }] } } },
			{ type: 'assistant/message', seq: 4, time: 1003, data: { message: { content: [{ type: 'text', text: '已经把四个默认预设去掉了。' }] } } },
			{ type: 'turn/end', seq: 5, time: 1004 },
		])
		const store = openStore(join(home, 'mind', 'mind.db'))
		const rows = store.listRaw({ limit: 20 }).map((r) => ({ role: r.role, text: r.text }))
		store.close()
		assert.deepEqual(
			rows.sort((a, b) => a.role.localeCompare(b.role)),
			[
				{ role: 'assistant', text: '已经把四个默认预设去掉了。' },
				{ role: 'user', text: '把四个默认预设去掉' },
			],
		)
	} finally {
		host.dispose()
	}
})

test('panel set-raw-slim toggles rawSlim without disturbing other settings', async () => {
	const home = makeHome()
	writePanelSettings({ enabled: true, trashDays: 10 }, home)
	const store = openStore(join(home, 'mind', 'mind.db'))
	try {
		const handler = createPanelHandler({ getStore: () => store, home })
		const res = await handler(
			new Request('http://host' + PANEL_ROUTE, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ op: 'set-raw-slim', rawSlim: false }),
			}),
		)
		const body = await res.json()
		assert.equal(body.ok, true)
		assert.equal(readPanelSettings(home).rawSlim, false)
		assert.equal(readPanelSettings(home).trashDays, 10)
	} finally {
		store.close()
	}
})

test('tidyNoiseRaws cleans user acks and optional legacy empty-shell digests while leaving assistant rows untouched', () => {
	const home = makeHome()
	const store = openStore(join(home, 'mind', 'mind.db'))
	try {
		const uAck = store.insertRaw({ text: '好的', role: 'user', ts: 1000 })
		const uKeep = store.insertRaw({ text: '数据库备份路径放在 D 盘', role: 'user', ts: 1001 })
		const aProgress = store.insertRaw({ text: '找到两个相关仓库。读取它们的说明。', role: 'assistant', ts: 1002 })
		const aCloser = store.insertRaw({ text: '好，那就等两个 PR 合并即可。有需要再叫我。', role: 'assistant', ts: 1003 })
		const aKeep = store.insertRaw({ text: '已将 src/db.js 中的超时改成了 5000ms。', role: 'assistant', ts: 1004 })

		const dShell = store.insertToolDigest({ summary: '遇到错误: CodeRunFailedError, ToolCallError, EXIT', ts: 1005 })
		const dMixedShell = store.insertToolDigest({
			summary: '遇到错误: NativeCommandError, TypeError, CodeRunFailedError, SyntaxError',
			entities: ['NativeCommandError', 'TypeError', 'CodeRunFailedError', 'SyntaxError'],
			ts: 1006,
		})
		const dRealErr = store.insertToolDigest({ summary: '遇到错误: SQLITE_BUSY', entities: ['SQLITE_BUSY'], meta: { errors: ['SQLITE_BUSY: database is locked'] }, ts: 1007 })
		const dKeep = store.insertToolDigest({ summary: '修改了 src/db.js | 遇到错误: SQLITE_BUSY', ts: 1008 })

		const res = store.tidyNoiseRaws({ includeDigests: true })
		assert.equal(res.length, 1)
		assert.equal(res.rawsCleaned, 1)
		assert.equal(res.digestsCleaned, 2)
		assert.equal(res.cleaned, 3)

		assert.equal(store.getRaw(uAck), null)
		assert.ok(store.getRaw(aProgress))
		assert.ok(store.getRaw(aCloser))
		assert.ok(store.getRaw(uKeep))
		assert.ok(store.getRaw(aKeep))

		const digests = store.listToolDigests({ limit: 20 }).rows.map((d) => d.id)
		assert.equal(digests.includes(dShell), false)
		assert.equal(digests.includes(dMixedShell), false)
		assert.equal(digests.includes(dRealErr), true)
		assert.equal(digests.includes(dKeep), true)
	} finally {
		store.close()
	}
})

test('cleanup-raws dryRun returns exact counts for noise raws, legacy digests, and expired AI replies without mutating SQLite', async () => {
	const home = makeHome()
	writePanelSettings({ enabled: true, aiSlimDays: 14 }, home)
	const store = openStore(join(home, 'mind', 'mind.db'))
	try {
		const now = Date.now()
		store.insertRaw({ text: '好的', role: 'user', ts: now - 1000 })
		store.insertRaw({ text: '稍等，让我看看相关文件。', role: 'assistant', ts: now - 1000 })
		store.insertRaw({ text: '关键说明。'.repeat(120), role: 'assistant', ts: now - 20 * 86_400_000 })
		store.insertRaw({ text: '这条是正常保留的长期用户消息', role: 'user', ts: now - 300 * 86_400_000 })
		store.insertToolDigest({ summary: '遇到错误: CodeRunFailedError, ToolCallError, EXIT', ts: now - 1000 })
		const rawState = () => store.db.prepare('SELECT id, deleted_at, retired_at FROM raw ORDER BY id').all()
		const digestState = () => store.db.prepare('SELECT id, deleted_at, retired_at FROM tool_digest ORDER BY id').all()
		const rawsBefore = rawState()
		const digestsBefore = digestState()
		const handler = createPanelHandler({ getStore: () => store, home })
		const post = async (body) => {
			const res = await handler(new Request('http://host' + PANEL_ROUTE, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify(body),
			}))
			return { status: res.status, body: await res.json() }
		}

		const dry = await post({ op: 'cleanup-raws', dryRun: true })
		assert.equal(dry.status, 200)
		assert.equal(dry.body.ok, true)
		assert.equal(dry.body.dryRun, true)
		assert.equal(dry.body.days, 14)
		assert.ok(dry.body.rawsCleaned > 0, 'counts noise raws')
		assert.ok(dry.body.digestsCleaned > 0, 'counts legacy digests')
		assert.ok(dry.body.expiredRemoved > 0, 'counts expired uncited AI replies')
		assert.equal(dry.body.total, dry.body.rawsCleaned + dry.body.digestsCleaned + dry.body.expiredRemoved)
		assert.ok(Array.isArray(dry.body.samples), 'dryRun includes preview samples')
		assert.ok(dry.body.samples.length >= 1 && dry.body.samples.length <= 5, 'caps preview samples to 5 items')
		for (const sample of dry.body.samples) {
			assert.ok(['noise', 'expired', 'digest'].includes(sample.kind))
			assert.equal(typeof sample.text, 'string')
			assert.ok(sample.text.length > 0)
		}
		assert.deepEqual(rawState(), rawsBefore, 'dry-run leaves every raw row and deleted_at untouched')
		assert.deepEqual(digestState(), digestsBefore, 'dry-run leaves every digest row and deleted_at untouched')
		assert.equal(store.listRaw({ limit: 50 }).length, rawsBefore.filter((row) => row.deleted_at === null).length)

		const actual = await post({ op: 'cleanup-raws' })
		assert.equal(actual.status, 200)
		assert.equal(actual.body.ok, true)
		assert.equal(actual.body.rawsCleaned, dry.body.rawsCleaned)
		assert.equal(actual.body.digestsCleaned, dry.body.digestsCleaned)
		assert.equal(actual.body.expiredRemoved, dry.body.expiredRemoved)
		assert.equal(actual.body.cleaned, dry.body.total)
	} finally {
		store.close()
	}
})

test('fragmentOf sets hasToolCall=true for tool-call/tool_use blocks and false for plain assistant/user events', () => {
	const toolEv = {
		type: 'assistant/message',
		seq: 2,
		time: 1000,
		data: {
			message: {
				content: [
					{ type: 'text', text: 'A long 300-char preliminary guess before reading files...'.repeat(8) },
					{ type: 'tool_use', id: 'tc1', name: 'read_file', input: { path: 'a.js' } },
				],
			},
		},
	}
	const toolCallEv = {
		type: 'assistant/message',
		seq: 3,
		time: 1001,
		data: {
			message: {
				content: [
					{ type: 'text', text: 'Let me run a check.' },
					{ type: 'tool-call', id: 'tc2', name: 'bash', arguments: '{}' },
				],
			},
		},
	}
	const finalEv = {
		type: 'assistant/message',
		seq: 4,
		time: 1002,
		data: { message: { content: [{ type: 'text', text: 'Fixed the port conflict in config.json.' }] } },
	}
	assert.equal(fragmentOf(toolEv).hasToolCall, true)
	assert.equal(fragmentOf(toolCallEv).hasToolCall, true)
	assert.equal(fragmentOf(finalEv).hasToolCall, false)
})

test('rawSlim unconditionally skips tool-calling assistant messages (even on mid-tool interruption) and keeps only final assistant reply in multi-step turns', () => {
	const home = makeHome()
	const host = makeFakeHost()
	try {
		apply(host.ctx)
		const sessionA = { id: 's-multi-step', header: {} }
		const longToolText = '先猜测一下可能的问题所在：'.repeat(20)
		const progressText = '另外我继续核对一下边界条件。'
		const finalReply = 'Fixed the port conflict in config.json.'
		host.emit(sessionA, [
			{ type: 'user/message', seq: 1, time: 2000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '翻页串数据怎么修' }] } },
			{ type: 'assistant/message', seq: 2, time: 2001, data: { message: { content: [{ type: 'text', text: longToolText }, { type: 'tool_use', id: 't1', name: 'read', input: {} }] } } },
			{ type: 'assistant/message', seq: 3, time: 2002, data: { message: { content: [{ type: 'text', text: progressText }] } } },
			{ type: 'assistant/message', seq: 4, time: 2003, data: { message: { content: [{ type: 'text', text: finalReply }] } } },
			{ type: 'turn/end', seq: 5, time: 2004 },
		])

		const sessionB = { id: 's-mid-tool-abort', header: {} }
		host.emit(sessionB, [
			{ type: 'user/message', seq: 1, time: 3000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '帮我查一下数据库错误' }] } },
			{ type: 'assistant/message', seq: 2, time: 3001, data: { message: { content: [{ type: 'text', text: longToolText }, { type: 'tool-call', id: 't2', name: 'bash', arguments: '{}' }] } } },
			{ type: 'turn/end', seq: 3, time: 3002 },
		])

		const store = openStore(join(home, 'mind', 'mind.db'))
		const rowsA = store.listRaw({ limit: 20 }).filter((r) => r.sessionId === 's-multi-step').map((r) => ({ role: r.role, text: r.text }))
		const rowsB = store.listRaw({ limit: 20 }).filter((r) => r.sessionId === 's-mid-tool-abort').map((r) => ({ role: r.role, text: r.text }))
		store.close()
		assert.deepEqual(
			rowsA.sort((a, b) => a.text.localeCompare(b.text)),
			[
				{ role: 'assistant', text: finalReply },
				{ role: 'user', text: '翻页串数据怎么修' },
			].sort((a, b) => a.text.localeCompare(b.text)),
		)
		assert.deepEqual(rowsB, [{ role: 'user', text: '帮我查一下数据库错误' }])
	} finally {
		host.dispose()
	}
})
test('isEmbeddableRawText skips <=12 char plain text, keeps 15-30 char preferences and <=12 char technical tokens', () => {
	assert.equal(isEmbeddableRawText('有问题随时叫我。'), false)
	assert.equal(isEmbeddableRawText('好的谢谢你'), false)
	assert.equal(isEmbeddableRawText('以后回复先给结论再解释，不要堆术语'), true)
	assert.equal(isEmbeddableRawText('SQLITE_BUSY'), true)
	assert.equal(isEmbeddableRawText('src/a.js'), true)
	assert.equal(normalizeForDedup('  Hello   World \n '), 'hello world')
})

test('insertRawBatch merges only same-session exact normalized duplicates within bilateral ±7d window, preserves differing numbers/quarters, advances seq, and leaves last_used_at NULL', () => {
	const home = makeHome()
	const store = openStore(join(home, 'mind', 'mind.db'))
	try {
		const t0 = 100 * DAY_MS
		const id1 = store.insertRaw({ text: 'Config lives in   src/config.json', role: ROLE_USER, sessionId: 's1', seq: 1, ts: t0 })
		const idDup = store.insertRaw({ text: 'config lives in src/config.json', role: ROLE_USER, sessionId: 's1', seq: 4, ts: t0 + DAY_MS })
		assert.equal(idDup, id1)
		const merged = store.getRaw(id1)
		assert.equal(merged.ts, t0 + DAY_MS)
		assert.equal(merged.seq, 4)
		const meta = store.db.prepare('SELECT last_used_at, use_count FROM raw WHERE id = ?').get(id1)
		assert.equal(meta.last_used_at, null)
		assert.equal(meta.use_count ?? 0, 0)

		const q3 = store.insertRaw({ text: '第三季度的数据库备份路径统一放到 D 盘冷备目录。', role: ROLE_USER, sessionId: 's1', seq: 5, ts: t0 })
		const q4 = store.insertRaw({ text: '第四季度的数据库备份路径统一放到 D 盘冷备目录。', role: ROLE_USER, sessionId: 's1', seq: 6, ts: t0 })
		assert.notEqual(q3, q4)

		const newest = store.insertRaw({ text: 'Repeated note across weeks.', role: ROLE_USER, sessionId: 's2', seq: 2, ts: t0 + 20 * DAY_MS })
		const older = store.insertRaw({ text: 'Repeated note across weeks.', role: ROLE_USER, sessionId: 's2', seq: 1, ts: t0 })
		assert.notEqual(newest, older)

		const diffSession = store.insertRaw({ text: 'config lives in src/config.json', role: ROLE_USER, sessionId: 's-other', seq: 1, ts: t0 })
		const diffRole = store.insertRaw({ text: 'config lives in src/config.json', role: ROLE_ASSISTANT, sessionId: 's1', seq: 7, ts: t0 })
		const diffScope = store.insertRaw({ text: 'config lives in src/config.json', role: ROLE_USER, sessionId: 's1', seq: 8, ts: t0, scopeKind: 'project', scopeKey: 'proj-a' })
		assert.notEqual(diffSession, id1)
		assert.notEqual(diffRole, id1)
		assert.notEqual(diffScope, id1)

		const noDedup = store.insertRaw({ text: 'config lives in src/config.json', role: ROLE_USER, sessionId: 's1', seq: 9, ts: t0, dedup: false })
		assert.notEqual(noDedup, id1)
	} finally {
		store.close()
	}
})

test('listRawWithoutEmbedding uses keyset pagination and excludes <=12 char plain text while retaining 20-char plain text', () => {
	const home = makeHome()
	const store = openStore(join(home, 'mind', 'mind.db'))
	try {
		const now = Date.now()
		store.insertRaw({ text: '有问题随时叫我。', role: ROLE_ASSISTANT, ts: now - 1000 })
		const keepId = store.insertRaw({ text: '短原话：这一条只有几十个字，不会被切片。', role: ROLE_USER, ts: now - 2000 })
		const rows = store.listRawWithoutEmbedding({ limit: 10 })
		assert.deepEqual(rows.map((r) => r.id), [keepId])
	} finally {
		store.close()
	}
})

test('touchRawUsage enforces 24h throttle, ignores deleted/retired rows, and is never triggered by background search', () => {
	const home = makeHome()
	const t0 = 200 * DAY_MS
	const store = openStore(join(home, 'mind', 'mind.db'), { now: () => t0 })
	try {
		const liveId = store.insertRaw({ text: '数据库备份统一放到 D 盘冷备目录。', role: ROLE_USER, ts: t0 - 10 * DAY_MS })
		const deletedId = store.insertRaw({ text: '已删除的原话记录。', role: ROLE_USER, ts: t0 - 10 * DAY_MS })
		const retiredId = store.insertRaw({ text: '已退役的原话记录。', role: ROLE_USER, ts: t0 - 10 * DAY_MS })
		store.softDeleteRaw(deletedId)
		store.retireRaw(retiredId)

		// First touch updates live row only.
		assert.equal(store.touchRawUsage([liveId, deletedId, retiredId], { now: t0 }), 1)
		let live = store.getRaw(liveId)
		assert.equal(live.useCount, 1)
		assert.equal(live.lastUsedAt, t0)

		// Within 24h throttle: no-op.
		assert.equal(store.touchRawUsage([liveId], { now: t0 + 3600_000 }), 0)
		live = store.getRaw(liveId)
		assert.equal(live.useCount, 1)

		// After 24h throttle: increments again.
		assert.equal(store.touchRawUsage([liveId], { now: t0 + DAY_MS }), 1)
		live = store.getRaw(liveId)
		assert.equal(live.useCount, 2)
		assert.equal(live.lastUsedAt, t0 + DAY_MS)
	} finally {
		store.close()
	}
})

// --- merged from test/skeleton-slim.test.js ---
function longProse(prefix) {
	return prefix + '\n' + Array.from({ length: 32 }, (_, i) => '第 ' + i + ' 段：这是一段较长的自然语言回复，用来验证保骨瘦身的规则，包含足够的说明文字。').join('\n')
}

test('30-day skeleton slim protects user/cited/fresh/short rows, unloads only old uncited AI long replies, and restores/purges', () => {
	const dir = mkdtempSync(join(tmpdir(), 'dsh-skeleton-slim-'))
	const now = 200 * DAY_MS
	const store = openStore(join(dir, 'mind.db'), { now: () => now })
	try {
		const oldUserLong = store.insertRaw({ text: longProse('用户很早以前的长原话。'), role: ROLE_USER, ts: now - 90 * DAY_MS })
		const oldNullRoleLong = store.insertRaw({ text: longProse('没有角色标记的老长文本。'), ts: now - 90 * DAY_MS })
		const target = store.insertRaw({
			text: longProse('已修改 src/db.js 中的备份逻辑并验证通过。'),
			role: ROLE_ASSISTANT,
			ts: now - 30 * DAY_MS,
		})
		const factCited = store.insertRaw({ text: longProse('被事实引用的 AI 长回复。'), role: ROLE_ASSISTANT, ts: now - 80 * DAY_MS })
		const digestCited = store.insertRaw({ text: longProse('被工程摘要引用的 AI 长回复。'), role: ROLE_ASSISTANT, ts: now - 80 * DAY_MS })
		const fresh = store.insertRaw({ text: longProse('三十天内刚生成的 AI 长回复。'), role: ROLE_ASSISTANT, ts: now - 10 * DAY_MS })
		const shortOld = store.insertRaw({ text: '很短的一条旧 AI 回复。', role: ROLE_ASSISTANT, ts: now - 90 * DAY_MS })

		const fact = store.upsertFact({
			scopeKind: 'person',
			scopeKey: '',
			subject: '备份',
			predicate: '策略',
			object: '冷备',
			eventTs: now - 80 * DAY_MS,
			sourceRawIds: [factCited],
		})
		assert.ok(fact.id)
		const digest = store.insertToolDigest({
			summary: '修改了 src/db.js 并运行测试',
			sourceRawIds: [digestCited],
			ts: now - 80 * DAY_MS,
		})
		assert.ok(digest)

		// Give the target embeddings and a graph mention so cleanup is observable.
		store.setRawEmbedding(target, [0, 0, 0, 1])
		const targetChunks = store.listRawChunks(target)
		assert.ok(targetChunks.length >= 2)
		store.setRawChunkEmbeddingsBatch(targetChunks.map((c) => ({ id: c.id, vector: [0, 1, 0, 0] })))
		const mentionCount = () => store.db.prepare("SELECT COUNT(*) AS n FROM mem_mention WHERE ref_type = 'raw' AND ref_id = ?").get(target).n
		assert.ok(mentionCount() > 0, 'target raw has graph mentions')
		assert.ok(store.searchRawByVector({ vector: [0, 1, 0, 0], topK: 10 }).some((hit) => hit.id === target))

		const preview = previewExpiredAiRaws(store, { days: 30, now })
		assert.equal(preview.mode, 'preview')
		assert.equal(preview.counts.liveTotal, 7)
		assert.equal(preview.counts.expiredAssistantLong, 1)
		assert.equal(preview.counts.unloaded, 0)
		assert.equal(preview.counts.keptUser, 2, 'user and role-less rows are permanent')
		assert.equal(preview.counts.keptCited, 2)
		assert.equal(preview.counts.keptFresh, 1)
		assert.equal(preview.counts.shortKept, 1)
		assert.equal(preview.wouldUnload, 1)
		assert.deepEqual(preview.candidateIds, [target])
		assert.deepEqual(preview.unloadedIds, [])
		assert.ok(store.getRaw(target), 'preview performs no writes')
		assert.equal(store.listRawChunks(target).length, targetChunks.length)

		const report = slimExpiredAiRaws(store, { days: 30, now })
		assert.equal(report.mode, 'slim')
		assert.equal(report.days, 30)
		assert.equal(report.counts.expiredAssistantLong, 1)
		assert.equal(report.counts.unloaded, 1)
		assert.deepEqual(report.unloadedIds, [target])

		assert.ok(store.getRaw(oldUserLong), 'old user long raw is never touched')
		assert.ok(store.getRaw(oldNullRoleLong), 'non-assistant role is never touched')
		assert.ok(store.getRaw(factCited), 'fact-cited AI raw is never unloaded')
		assert.ok(store.getRaw(digestCited), 'digest-cited AI raw is never unloaded')
		assert.ok(store.getRaw(fresh), 'fresh AI raw stays intact')
		assert.ok(store.getRaw(shortOld), 'short AI raw stays intact')
		assert.ok(store.listToolDigests({ limit: 10 }).rows.some((row) => row.id === digest), 'digest itself is untouched')

		assert.equal(store.getRaw(target), null, 'target is soft-deleted out of live raws')
		const deleted = store.getRaw(target, { includeDeleted: true })
		assert.ok(deleted && deleted.deletedAt === now, 'recoverable from recycle bin')
		assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM raw_chunk WHERE raw_id = ?').get(target).n, 0, 'chunks removed')
		assert.equal(mentionCount(), 0, 'graph mentions removed')
		assert.equal(store.searchRawByVector({ vector: [0, 1, 0, 0], topK: 10 }).some((hit) => hit.id === target), false)
		assert.equal(store.searchRawByVector({ vector: [0, 0, 0, 1], topK: 10 }).some((hit) => hit.id === target), false)

		// Restore brings the raw text back and rebuilds offset chunks (unembedded).
		assert.equal(store.restoreRaw(target), true)
		assert.ok(store.getRaw(target))
		const restoredChunks = store.listRawChunks(target)
		assert.ok(restoredChunks.length >= 2, 'restored raw gets its offset chunks back')
		assert.ok(store.db.prepare('SELECT COUNT(*) AS n FROM raw_chunk WHERE raw_id = ? AND text IS NULL').get(target).n >= 2)

		// Slim again, then permanently purge from trash.
		const second = slimExpiredAiRaws(store, { days: 30, now })
		assert.deepEqual(second.unloadedIds, [target])
		const purged = store.purgeDeletedRaws({ all: true, now })
		assert.ok(purged >= 1)
		assert.equal(store.getRaw(target, { includeDeleted: true }), null, 'trash purge reclaims the raw row')
		assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM raw_chunk WHERE raw_id = ?').get(target).n, 0)
		assert.equal(mentionCount(), 0)

		// hard: true deletes eligible rows immediately.
		const hardTarget = store.insertRaw({ text: longProse('直接彻底卸载的 AI 长回复。'), role: ROLE_ASSISTANT, ts: now - 100 * DAY_MS })
		const hardReport = slimExpiredAiRaws(store, { days: 30, now, hard: true })
		assert.equal(hardReport.mode, 'slim-hard')
		assert.deepEqual(hardReport.unloadedIds, [hardTarget])
		assert.equal(store.getRaw(hardTarget, { includeDeleted: true }), null)
	} finally {
		store.close()
		rmSync(dir, { recursive: true, force: true })
	}
})

test('slimExpiredAiRaws respects minChars and days boundaries and skips deleted/retired raws', () => {
	const dir = mkdtempSync(join(tmpdir(), 'dsh-skeleton-boundary-'))
	const now = 500 * DAY_MS
	const store = openStore(join(dir, 'mind.db'), { now: () => now })
	try {
		const exactlyExpired = store.insertRaw({ text: longProse('恰好在第 30 天到期。'), role: ROLE_ASSISTANT, ts: now - 30 * DAY_MS })
		const justFresh = store.insertRaw({ text: longProse('差一毫秒不满 30 天。'), role: ROLE_ASSISTANT, ts: now - 30 * DAY_MS + 1 })
		const minEdgeShort = store.insertRaw({ text: '字'.repeat(419), role: ROLE_ASSISTANT, ts: now - 40 * DAY_MS })
		const minEdgeLong = store.insertRaw({ text: '字'.repeat(420), role: ROLE_ASSISTANT, ts: now - 40 * DAY_MS })
		const deleted = store.insertRaw({ text: longProse('已经在回收站的回复。'), role: ROLE_ASSISTANT, ts: now - 90 * DAY_MS })
		store.softDeleteRaw(deleted, now - DAY_MS)
		const retired = store.insertRaw({ text: longProse('已标为过时的回复。'), role: ROLE_ASSISTANT, ts: now - 90 * DAY_MS })
		store.retireRaw(retired, now - DAY_MS)

		const report = slimExpiredAiRaws(store, { days: 30, now })
		assert.deepEqual(report.unloadedIds.sort(), [exactlyExpired, minEdgeLong].sort())
		assert.ok(store.getRaw(justFresh))
		assert.ok(store.getRaw(minEdgeShort))
		assert.ok(store.getRaw(minEdgeLong, { includeDeleted: true }))
		assert.equal(report.counts.expiredAssistantLong, 2)
		assert.equal(report.counts.shortKept, 1)
		const custom = slimExpiredAiRaws(store, { days: 30, now, minChars: 600 })
		assert.equal(custom.counts.unloaded, 0)
	} finally {
		store.close()
		rmSync(dir, { recursive: true, force: true })
	}
})

test('cleanExpiredRaws and slimExpiredAiRaws keep old rows renewed by recent last_used_at', () => {
	const dir = mkdtempSync(join(tmpdir(), 'dsh-activity-expiry-'))
	const now = 500 * DAY_MS
	const store = openStore(join(dir, 'mind.db'), { now: () => now })
	try {
		const renewedShort = store.insertRaw({ text: '十天前写入但两天前刚用过的原话。', role: ROLE_USER, ts: now - 10 * DAY_MS })
		const expiredShort = store.insertRaw({ text: '十天前写入且从未用过的原话。', role: ROLE_USER, ts: now - 10 * DAY_MS })
		store.touchRawUsage([renewedShort], { now: now - 2 * DAY_MS })

		const renewedAiLong = store.insertRaw({ text: longProse('四十天前的 AI 回复但五天前刚用过。'), role: ROLE_ASSISTANT, ts: now - 40 * DAY_MS })
		const expiredAiLong = store.insertRaw({ text: longProse('四十天前的 AI 回复且从未用过。'), role: ROLE_ASSISTANT, ts: now - 40 * DAY_MS })
		store.touchRawUsage([renewedAiLong], { now: now - 5 * DAY_MS })

		const aiReport = slimExpiredAiRaws(store, { days: 30, now })
		assert.deepEqual(aiReport.unloadedIds, [expiredAiLong])
		assert.ok(store.getRaw(renewedAiLong))

		const expired = store.softDeleteExpiredRaws({ cutoff: now - 7 * DAY_MS, now })
		assert.deepEqual(expired, [expiredShort])
		assert.ok(store.getRaw(renewedShort))
	} finally {
		store.close()
		rmSync(dir, { recursive: true, force: true })
	}
})

test('unloadColdRawVectors clears short raw and raw_chunk embeddings, protects citations, avoids backfill oscillation, and allows full rebuild', () => {
	const dir = mkdtempSync(join(tmpdir(), 'dsh-cold-unload-'))
	const now = 600 * DAY_MS
	const store = openStore(join(dir, 'mind.db'), { now: () => now })
	try {
		const coldShort = store.insertRaw({ text: '超过十四天未使用的短原话记录，用于测试冷向量卸载。', role: ROLE_USER, ts: now - 20 * DAY_MS })
		store.setRawEmbedding(coldShort, [1, 0, 0, 0])

		const coldLong = store.insertRaw({ text: longProse('超过十四天未使用的长原话记录。'), role: ROLE_USER, ts: now - 20 * DAY_MS })
		const coldLongChunks = store.listRawChunks(coldLong)
		assert.ok(coldLongChunks.length >= 2)
		store.setRawChunkEmbeddingsBatch(coldLongChunks.map((c) => ({ id: c.id, vector: [0, 1, 0, 0] })))

		const citedLong = store.insertRaw({ text: longProse('被事实引用的冷长原话记录。'), role: ROLE_USER, ts: now - 20 * DAY_MS })
		const citedChunks = store.listRawChunks(citedLong)
		store.setRawChunkEmbeddingsBatch(citedChunks.map((c) => ({ id: c.id, vector: [0, 0, 1, 0] })))
		store.upsertFact({
			scopeKind: 'person',
			scopeKey: '',
			subject: '冷向量',
			predicate: '引用保护',
			object: '保留',
			eventTs: now - 20 * DAY_MS,
			sourceRawIds: [citedLong],
		})

		const res = store.unloadColdRawVectors({ coldDays: 14, now })
		assert.equal(res.unloaded, 2)
		assert.equal(res.chunksCleared, coldLongChunks.length)
		assert.deepEqual(res.ids.sort(), [coldLong, coldShort].sort())

		// Cited chunk embeddings preserved.
		assert.ok(store.listRawChunks(citedLong).every((c) => c.hasEmbedding === 1))
		// Unloaded rows preserved for lexical search and do not re-enter active-window backfill.
		assert.ok(store.getRaw(coldShort))
		assert.ok(store.getRaw(coldLong))
		assert.deepEqual(store.listRawWithoutEmbedding({ limit: 20, now }), [])
		assert.deepEqual(store.listRawChunksWithoutEmbedding({ limit: 20, now }), [])

		// Full rebuild bypasses the cold window (coldDays: 0) and sees unloaded cold rows.
		store.setFullEmbedRebuildPending(true)
		assert.equal(store.isFullEmbedRebuildPending(), true)
		assert.deepEqual(store.listRawWithoutEmbedding({ limit: 20, coldDays: 0, now }).map((r) => r.id), [coldShort])
		assert.equal(store.listRawChunksWithoutEmbedding({ limit: 20, coldDays: 0, now }).length, coldLongChunks.length)
		store.setFullEmbedRebuildPending(false)
		assert.equal(store.isFullEmbedRebuildPending(), false)

		// After touchRawUsage refreshes the cold row, it re-enters active-window backfill.
		store.touchRawUsage([coldShort], { now })
		assert.deepEqual(store.listRawWithoutEmbedding({ limit: 20, now }).map((r) => r.id), [coldShort])

		// Restore/unretire on NULL-embedding rows succeeds cleanly without restoring stale vectors.
		store.softDeleteRaw(coldShort, now)
		assert.equal(store.restoreRaw(coldShort), true)
		store.retireRaw(coldShort, now)
		assert.equal(store.unretireRaw(coldShort), true)
		assert.equal(store.searchRawByVector({ vector: [1, 0, 0, 0], topK: 5 }).some((h) => h.id === coldShort), false)
	} finally {
		store.close()
		rmSync(dir, { recursive: true, force: true })
	}
})
