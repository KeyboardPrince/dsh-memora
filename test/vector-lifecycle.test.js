import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { buildModelFingerprint } from '../src/embed-protocol.js'
import { buildTopicAuxChunks } from '../src/muse-files.js'
import { openStore } from '../src/store.js'
import { createVectorLifecycle } from '../src/vector-lifecycle.js'

const sha1 = (text) => createHash('sha1').update(String(text ?? '')).digest('hex').slice(0, 16)

function vectorForText(text) {
	let h = 2166136261
	for (const ch of String(text)) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0
	return [((h % 97) + 3) / 100, (((h >>> 7) % 89) + 5) / 100, (((h >>> 15) % 83) + 7) / 100, (((h >>> 23) % 79) + 11) / 100]
}

function createFakeEmbedder(modelId = 'fake-model-a', key = 'fake-key-a') {
	let profile = { modelId, key, minSimilarity: 0.4 }
	let callCount = 0
	let hook = null
	return {
		embedder: {
			embed: async (texts, opts) => {
				callCount += 1
				if (hook) {
					const custom = hook(texts, opts)
					if (custom !== undefined) return custom
				}
				return texts.map(vectorForText)
			},
			status: () => ({ state: 'ready', modelId: profile.modelId }),
			profile: () => profile,
		},
		setModel(nextModelId, nextKey = 'fake-key-b') { profile = { modelId: nextModelId, key: nextKey, minSimilarity: 0.4 } },
		setHook(fn) { hook = fn },
		callCount: () => callCount,
	}
}

function writeGlobalTopic(home, slug, content) {
	const dir = join(home, 'mind', 'topics')
	mkdirSync(dir, { recursive: true })
	writeFileSync(join(dir, slug + '.md'), content, 'utf8')
}

function seedCorpus(store, home) {
	const nowMs = Date.now()
	const shortText = '短原话种子记录，用于向量回填与迁移完整性校验。' + '补充上下文内容。'.repeat(8)
	const shortRawId = store.insertRaw({ text: shortText, role: 'user', sessionId: 's-vl', seq: 1, ts: nowMs - 1000 })
	const longText = '开头背景段落'.repeat(45) + '中间关键决策段落'.repeat(40) + '尾部结论标记VL_TAIL'
	const longRawId = store.insertRaw({ text: longText, role: 'assistant', sessionId: 's-vl', seq: 2, ts: nowMs })
	const fact = store.upsertFact({
		scopeKind: 'project',
		scopeKey: 'abcdef123456',
		subject: '缓存',
		predicate: '策略',
		object: 'LRU',
		summary: '缓存淘汰策略采用 LRU',
		eventTs: nowMs,
		validFrom: nowMs,
	})
	const digestId = store.insertToolDigest({ summary: '修复了连接池耗尽问题', taskHint: '线上排障', ts: nowMs })
	const topicContent = '# 专题说明\n\n## 背景\n\n第一条背景说明。\n\n## 结论\n\n最终结论是统一使用 staging 迁移。'
	writeGlobalTopic(home, 'vector-policy', topicContent)
	return { shortRawId, longRawId, shortText, fact, digestId, topicContent }
}

function makeHarness(t, extraDeps = {}) {
	const dir = mkdtempSync(join(tmpdir(), 'dsh-vl-test-'))
	const home = join(dir, 'home')
	const store = openStore(join(dir, 'mind.db'))
	const fake = createFakeEmbedder()
	const warnings = []
	let currentStore = store
	const lifecycle = createVectorLifecycle({
		getStore: () => currentStore,
		embedder: fake.embedder,
		resolveHome: () => home,
		logger: { warn: (m) => warnings.push(String(m)) },
		...extraDeps,
	})
	t.after(() => {
		lifecycle.dispose()
		try { store.close() } catch {}
		rmSync(dir, { recursive: true, force: true })
	})
	return { store, home, fake, warnings, lifecycle, setStore: (s) => { currentStore = s } }
}

test('runOnce initial backfill embeds all groups with canonical hashes and second runOnce is a no-op', async (t) => {
	const h = makeHarness(t)
	const seeded = seedCorpus(h.store, h.home)
	const topicChunks = buildTopicAuxChunks({
		topic: 'vector-policy',
		content: seeded.topicContent,
		scopeKind: 'person',
		scopeKey: '',
		updatedAt: 1,
	})
	assert.ok(topicChunks.length >= 1)

	const res = await h.lifecycle.runOnce()
	assert.equal(res.ok, true)
	assert.equal(res.migrated, false)
	assert.equal(h.lifecycle.isRebuilding(), false)

	const st = h.lifecycle.status()
	assert.deepEqual(Object.keys(st).sort(), ['doneCount', 'rebuilding', 'targetFp', 'targetModel', 'targetProfileKey', 'totalCount'].sort())
	assert.equal(st.rebuilding, false)
	assert.equal(st.doneCount, 0)
	assert.equal(st.totalCount, 0)

	const factMeta = h.store.getAuxEmbeddingMeta('fact', seeded.fact.id)
	assert.ok(factMeta && factMeta.textHash === sha1('缓存淘汰策略采用 LRU'))
	const digestMeta = h.store.getAuxEmbeddingMeta('digest', seeded.digestId)
	assert.ok(digestMeta && digestMeta.textHash === sha1('线上排障 · 修复了连接池耗尽问题'))
	for (const chunk of topicChunks) {
		const meta = h.store.getAuxEmbeddingMeta('topic', chunk.refId)
		assert.ok(meta && meta.textHash === sha1(chunk.hashSource), 'topic chunk hash for ' + chunk.refId)
	}
	assert.equal(h.store.listRawWithoutEmbedding({ limit: 10, coldDays: 0 }).length, 0)
	assert.equal(h.store.listRawChunksWithoutEmbedding({ limit: 10, coldDays: 0 }).length, 0)

	const callsAfterFirst = h.fake.callCount()
	const second = await h.lifecycle.runOnce()
	assert.equal(second.ok, true)
	assert.equal(second.indexed, 0)
	assert.equal(h.fake.callCount(), callsAfterFirst, 'unchanged textHashes and embedded raws must not re-embed')
})

test('full staging model migration completes in a single awaited runOnce and swaps vectors atomically', async (t) => {
	const h = makeHarness(t)
	const seeded = seedCorpus(h.store, h.home)
	await h.lifecycle.runOnce()
	const oldFp = h.store.getModelFingerprint()
	assert.ok(oldFp)
	const newFp = buildModelFingerprint({ modelId: 'fake-model-b', key: 'fake-key-b' }, 4)
	h.store.setModelFingerprint('old-model:seeded-fp')
	h.fake.setModel('fake-model-b', 'fake-key-b')

	let commitCalls = 0
	const wrapped = Object.create(h.store, {
		commitVecStaging: {
			value: (fp) => { commitCalls += 1; return h.store.commitVecStaging(fp) },
			enumerable: true,
		},
	})
	h.setStore(wrapped)
	h.lifecycle.resetModelCheck()

	const res = await h.lifecycle.runOnce()
	assert.equal(res.ok, true)
	assert.equal(res.migrated, true)
	assert.equal(commitCalls, 1)
	assert.equal(h.store.getModelFingerprint(), newFp)
	assert.notEqual(h.store.getModelFingerprint(), 'old-model:seeded-fp')
	assert.equal(h.store.countVecStaging(), 0)
	assert.equal(h.store.getEmbedTargetFingerprint(), null)
	assert.equal(h.store.getAuxEmbeddingMeta('fact', seeded.fact.id)?.textHash, sha1('缓存淘汰策略采用 LRU'))
	assert.equal(h.store.getAuxEmbeddingMeta('digest', seeded.digestId)?.textHash, sha1('线上排障 · 修复了连接池耗尽问题'))
	const topicChunks = buildTopicAuxChunks({ topic: 'vector-policy', content: seeded.topicContent, scopeKind: 'person', scopeKey: '', updatedAt: 1 })
	for (const chunk of topicChunks) assert.ok(h.store.getAuxEmbeddingMeta('topic', chunk.refId) !== null, 'topic chunk ' + chunk.refId)
	assert.equal(h.store.listRawWithoutEmbedding({ limit: 10, coldDays: 0 }).length, 0)
	assert.equal(h.store.listRawChunksWithoutEmbedding({ limit: 10, coldDays: 0 }).length, 0)
	assert.equal(h.lifecycle.isRebuilding(), false)
	assert.equal(h.lifecycle.status().rebuilding, false)
})

test('integrity invariant: source enumeration or embed failures abort before commitVecStaging', async (t) => {
	const sourceMethods = ['listStagingRawTargets', 'listStagingChunkTargets', 'listFactAuxRows', 'listAuxDigestRows']
	for (const methodName of sourceMethods) {
		await t.test('aborts when ' + methodName + ' throws', async (subT) => {
			await runAbortScenario(subT, { kind: 'storeThrow', methodName })
		})
	}
	await t.test('aborts when topic source enumeration throws', async (subT) => {
		await runAbortScenario(subT, { kind: 'topicThrow' })
	})
	await t.test('aborts when staging embed returns null vectors', async (subT) => {
		await runAbortScenario(subT, { kind: 'embedNull' })
	})
	await t.test('aborts when staging embed returns wrong-length array', async (subT) => {
		await runAbortScenario(subT, { kind: 'embedWrongLength' })
	})
	await t.test('aborts when staging embed rejects', async (subT) => {
		await runAbortScenario(subT, { kind: 'embedReject' })
	})
})

async function runAbortScenario(t, scenario) {
	const dir = mkdtempSync(join(tmpdir(), 'dsh-vl-abort-'))
	const home = join(dir, 'home')
	const store = openStore(join(dir, 'mind.db'))
	const fake = createFakeEmbedder()
	const warnings = []
	try {
		const seeded = seedCorpus(store, home)
		const baseLifecycle = createVectorLifecycle({
			getStore: () => store,
			embedder: fake.embedder,
			resolveHome: () => home,
		})
		await baseLifecycle.runOnce()
		baseLifecycle.dispose()
		const oldFp = store.getModelFingerprint()
		assert.ok(oldFp)
		const oldFactHash = store.getAuxEmbeddingMeta('fact', seeded.fact.id)?.textHash
		assert.ok(oldFactHash)
		const topicRefId = buildTopicAuxChunks({ topic: 'vector-policy', content: seeded.topicContent, scopeKind: 'person', scopeKey: '', updatedAt: 1 })[0].refId
		assert.ok(store.getAuxEmbeddingMeta('topic', topicRefId))

		fake.setModel('fake-model-migrated', 'fake-key-new')
		let commitCalls = 0
		const overrides = {
			commitVecStaging: {
				value: (fp) => { commitCalls += 1; return store.commitVecStaging(fp) },
				enumerable: true,
			},
		}
		let topicSource
		let hookSeen = false
		if (scenario.kind === 'storeThrow') {
			overrides[scenario.methodName] = {
				value: () => { throw new Error('injected ' + scenario.methodName + ' failure') },
				enumerable: true,
			}
		} else if (scenario.kind === 'topicThrow') {
			topicSource = {
				listTopicMemories: (h, target) => {
					if (target?.scopeKey) throw new Error('injected workspace topic read failure')
					return []
				},
				listWorkspaceTopicScopes: () => [{ scopeKey: 'abcdef123456' }],
			}
		} else if (scenario.kind === 'embedNull' || scenario.kind === 'embedWrongLength' || scenario.kind === 'embedReject') {
			fake.setHook((texts) => {
				if (texts.length === 1 && texts[0] === 'dsh-memora') return undefined
				hookSeen = true
				if (scenario.kind === 'embedNull') return null
				if (scenario.kind === 'embedWrongLength') return [[1, 2, 3, 4]]
				return Promise.reject(new Error('injected staging embed rejection'))
			})
		}
		const wrapper = Object.create(store, overrides)
		const lifecycle = createVectorLifecycle({
			getStore: () => wrapper,
			embedder: fake.embedder,
			resolveHome: () => home,
			logger: { warn: (m) => warnings.push(String(m)) },
			...(topicSource ? { topicSource } : {}),
		})

		const res = await lifecycle.runOnce()
		assert.equal(res.ok, false, 'migration must report failure')
		if (scenario.kind.startsWith('embed')) assert.equal(hookSeen, true, 'failure hook must have been exercised during staging')
		assert.equal(commitCalls, 0, 'commitVecStaging must NOT be called')
		assert.equal(store.getModelFingerprint(), oldFp, 'model fingerprint in meta must not change on abort')
		assert.equal(store.getAuxEmbeddingMeta('fact', seeded.fact.id)?.textHash, oldFactHash)
		assert.ok(store.getAuxEmbeddingMeta('topic', topicRefId) !== null)
		assert.equal(store.listRawWithoutEmbedding({ limit: 10, coldDays: 0 }).length, 0, 'raw embeddings must not be wiped')
		assert.equal(store.listRawChunksWithoutEmbedding({ limit: 10, coldDays: 0 }).length, 0, 'chunk embeddings must not be wiped')
		assert.equal(lifecycle.isRebuilding(), false)
		assert.equal(lifecycle.status().rebuilding, false)
		assert.ok(warnings.some((w) => w.includes('迁移失败')), 'failure warning logged via logger')
		lifecycle.dispose()
	} finally {
		store.close()
		rmSync(dir, { recursive: true, force: true })
	}
}

test('5-failure backoff clears target fingerprint and stops retrying until resetModelCheck', async (t) => {
	const h = makeHarness(t)
	seedCorpus(h.store, h.home)
	await h.lifecycle.runOnce()
	const oldFp = h.store.getModelFingerprint()
	h.fake.setModel('fake-model-backoff', 'backoff-key')
	let stagingAttempts = 0
	const wrapper = Object.create(h.store, {
		listStagedIds: {
			value: (kind) => { stagingAttempts += 1; return h.store.listStagedIds(kind) },
			enumerable: true,
		},
		listFactAuxRows: {
			value: () => { throw new Error('persistent fact read failure') },
			enumerable: true,
		},
	})
	h.setStore(wrapper)
	h.lifecycle.resetModelCheck()

	for (let i = 0; i < 5; i += 1) {
		const res = await h.lifecycle.runOnce()
		assert.equal(res.ok, false)
		assert.equal(h.lifecycle.isRebuilding(), false)
	}
	assert.equal(stagingAttempts, 25)
	assert.equal(h.store.getEmbedTargetFingerprint(), null)
	assert.equal(h.store.getModelFingerprint(), oldFp)

	const afterBackoff = await h.lifecycle.runOnce()
	assert.equal(afterBackoff.ok, true, 'backfill still runs best-effort after backoff')
	assert.equal(stagingAttempts, 25, 'must not retry staging after 5 failures until resetModelCheck')

	h.lifecycle.resetModelCheck()
	await h.lifecycle.runOnce()
	assert.equal(stagingAttempts, 30)
})

test('pruneOrphanTopics never wipes vectors of unreadable scopes and dispose stops lifecycle', async (t) => {
	const baseTopics = [{ topic: 'keep-global', content: '全局保留内容', updatedAt: 1234 }]
	let unreadable = true
	const topicSource = {
		listTopicMemories: (home, target = {}) => {
			if (target.scopeKey === 'badscope00001' && unreadable) throw new Error('unreadable scope')
			if (target.scopeKey === 'badscope00001') return []
			return target.scopeKey ? [] : baseTopics
		},
		listWorkspaceTopicScopes: () => [{ scopeKey: 'badscope00001' }],
	}
	const h = makeHarness(t, { topicSource })
	const unreadableId = 'ws:badscope00001:existing'
	h.store.upsertAuxEmbedding({ refType: 'topic', refId: unreadableId, scopeKind: 'project', scopeKey: 'badscope00001', textHash: 'h-old', embedding: [1, 2, 3, 4], ts: Date.now() })
	h.store.upsertAuxEmbedding({ refType: 'topic', refId: 'ws:badscope00001:orphan-ok', scopeKind: 'project', scopeKey: 'badscope00001', textHash: 'h-orphan', embedding: [1, 1, 1, 1], ts: Date.now() })

	let prunedCount = h.lifecycle.pruneOrphanTopics()
	assert.ok(prunedCount >= 0)
	assert.ok(h.store.getAuxEmbeddingMeta('topic', unreadableId), 'unreadable scope vectors must survive pruneOrphanTopics')

	unreadable = false
	// Now scope is readable and empty -> its orphans are pruned, proving scope scoping works.
	prunedCount = h.lifecycle.pruneOrphanTopics()
	assert.ok(prunedCount >= 2)
	assert.equal(h.store.getAuxEmbeddingMeta('topic', unreadableId), null)
	assert.ok(h.store.getAuxEmbeddingMeta('topic', 'global:keep-global') === null, 'topic meta not inserted by prune alone')

	h.lifecycle.dispose()
	const callsAtDispose = h.fake.callCount()
	h.lifecycle.schedule()
	const afterDispose = await h.lifecycle.runOnce()
	assert.equal(afterDispose.ok, false)
	assert.equal(h.fake.callCount(), callsAtDispose)
})

test('schedule() coalesces non-blocking background runs and runOnce joins serialized queue', async (t) => {
	const h = makeHarness(t)
	seedCorpus(h.store, h.home)
	h.lifecycle.schedule()
	h.lifecycle.schedule()
	const res = await h.lifecycle.runOnce()
	assert.equal(res.ok, true)
	assert.equal(h.store.listRawWithoutEmbedding({ limit: 10, coldDays: 0 }).length, 0)
	const calls = h.fake.callCount()
	await h.lifecycle.runOnce()
	assert.equal(h.fake.callCount(), calls)
})
