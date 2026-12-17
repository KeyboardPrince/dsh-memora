import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { buildProactiveRecall } from '../src/proactive.js'
import { openStore, ROLE_USER } from '../src/store.js'

test('proactive recall reuses keyword-leg results for the same query', () => {
	const home = mkdtempSync(join(tmpdir(), 'dsh-memora-cache-'))
	const store = openStore(join(home, 'mind', 'mind.db'))
	try {
		store.insertRaw({ text: '火星仓库的发布门禁安排为双人评审。', role: ROLE_USER, ts: 1000 })
		const counts = { facts: 0, digests: 0, segmented: 0 }
		const searchFacts = store.searchFacts
		const searchToolDigests = store.searchToolDigests
		const searchRawSegmented = store.searchRawSegmented
		store.searchFacts = (...args) => {
			counts.facts += 1
			return searchFacts(...args)
		}
		store.searchToolDigests = (...args) => {
			counts.digests += 1
			return searchToolDigests(...args)
		}
		store.searchRawSegmented = (...args) => {
			counts.segmented += 1
			return searchRawSegmented(...args)
		}
		const keywordCache = new Map()
		const options = {
			store,
			home,
			prompt: '火星仓库的发布门禁安排为双人评审。',
			gateText: '火星仓库的发布门禁安排为双人评审。',
			preExtractedQuery: '火星 仓库 发布 门禁',
			queryVector: null,
			keywordCache,
			now: 1000,
		}
		buildProactiveRecall(options)
		buildProactiveRecall(options)
		assert.equal(counts.facts, 1, 'facts are queried once per turn query')
		assert.equal(counts.digests, 1, 'digests are queried once per turn query')
		assert.equal(counts.segmented, 1, 'raw keyword search runs once per turn query')
	} finally {
		store.close()
		rmSync(home, { recursive: true, force: true })
	}
})
