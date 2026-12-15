import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { ACTIVE_TABLES, SCHEMA_VERSION, openDatabase } from '../src/db.js'
import { openStore, ROLE_ASSISTANT, ROLE_USER } from '../src/store.js'
import { chunkText, chunkTextWithOffsets, isCodeOrTableHeavy } from '../src/chunk.js'
import { encodeVector, encodeVectorCompact, decodeVector, isCompactVector, VECTOR_COMPACT_HEADER_BYTES } from '../src/vector-codec.js'
import { cosineSimilarity } from '../src/vector.js'
import { listTopicMemories, listTopicStats, resetMuseFileCache } from '../src/muse-files.js'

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

		const pending = store.listRawChunksWithoutEmbedding({ limit: 100 })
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
		assert.ok(store.listRawChunksWithoutEmbedding({ limit: 50 }).some((row) => row.id === legacyRaw + '_c0'))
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
