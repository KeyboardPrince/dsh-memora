import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openStore, ROLE_USER, ROLE_ASSISTANT } from '../src/store.js'
import { decodeVector, isCompactVector } from '../src/vector-codec.js'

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
