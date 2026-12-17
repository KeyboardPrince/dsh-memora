import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { buildProactiveRecall, extractRecallQuery } from '../src/proactive.js'
import { openStore, ROLE_USER } from '../src/store.js'

test('multi-vector raw search keeps the winning vector for excerpt selection', () => {
	const home = mkdtempSync(join(tmpdir(), 'dsh-memora-excerpt-'))
	const store = openStore(join(home, 'mind', 'mind.db'))
	try {
		const intro = '苹果香蕉是这次要讨论的关键词，但这一段只是背景说明。'.repeat(40)
		const tail = '最终确认：水果和蔬菜的采购节奏由周五改成周一，避免库存积压。'
		const id = store.insertRaw({
			text: intro + '\n\n## 结论\n' + tail,
			role: ROLE_USER,
			ts: 1000,
		})
		const chunks = store.listRawChunks(id)
		assert.ok(chunks.length >= 2, 'the long raw was chunked')
		const tailIndex = chunks.length - 1
		store.setRawChunkEmbeddingsBatch(
			chunks.map((chunk, index) => ({
				id: chunk.id,
				vector: index === tailIndex ? [1, 0, 0, 0] : [0, 1, 0, 0],
			})),
		)

		const query = '苹果 香蕉 怎么处理'
		const queryVector = [1, 0, 0, 0]
		const single = store.searchRawByVector({ vector: queryVector, topK: 3 }).find((row) => row.id === id)
		const multi = store
			.searchRawByVectorMulti({
				vectors: [queryVector, [0, 0, 1, 0]],
				topK: 3,
				query,
			})
			.find((row) => row.id === id)

		assert.ok(single, 'the single-vector search returned the raw')
		assert.ok(multi, 'the multi-vector search returned the raw')
		assert.equal(single.matchedChunkIdx, tailIndex, 'single-vector search picks the vector-matched tail')
		assert.equal(multi.matchedChunkIdx, tailIndex, 'multi-vector search keeps the winning tail chunk')
		assert.match(multi.matchedExcerpt, /最终确认/, 'the displayed excerpt contains the real conclusion')
	} finally {
		store.close()
		rmSync(home, { recursive: true, force: true })
	}
})

test('a neutral statement in a long window still reaches keyword fallback recall', () => {
	const home = mkdtempSync(join(tmpdir(), 'dsh-memora-neutral-'))
	const store = openStore(join(home, 'mind', 'mind.db'))
	try {
		const memory = '火星仓库的发布门禁由双人评审完成。'
		const id = store.insertRaw({ text: memory, role: ROLE_USER, ts: 1000 })
		const filler = '今天的项目进展记录如下，我们检查了界面样式和列表滚动，整体没有大问题。'
		const ask = '火星仓库的发布门禁由双人评审完成。'
		const window = filler.repeat(2) + ask + filler.repeat(2)
		const recalled = buildProactiveRecall({
			store,
			home,
			prompt: window,
			gateText: window,
			queryVector: null,
			preExtractedQuery: extractRecallQuery(window),
			now: 1000,
		})
		assert.ok(recalled.refs.includes('raw:' + id), 'keyword fallback finds the neutral statement')
	} finally {
		store.close()
		rmSync(home, { recursive: true, force: true })
	}
})
