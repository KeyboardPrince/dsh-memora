import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
	assertSafeEvalCacheDir,
	createEvalEmbedder,
	parseEvalCliArgs,
	resolveEvalCacheDir,
	validateFixtureModelSpec,
} from '../scripts/eval-embedder.mjs'
import { runRawTimelineEval } from '../scripts/eval-raw-timeline.mjs'
import { resolveEmbedProfile } from '../src/embed-protocol.js'
import { buildProactiveRecall } from '../src/proactive.js'
import { openStore } from '../src/store.js'

test('eval cache directory hard guard rejects anything under DSH_HOME', () => {
	const soulHome = join(tmpdir(), 'fake-dsh-home-for-test')
	assert.throws(() => assertSafeEvalCacheDir(soulHome, soulHome), /Refusing evaluation model cache/)
	assert.throws(
		() => assertSafeEvalCacheDir(join(soulHome, 'mind', 'models'), soulHome),
		/Refusing evaluation model cache/,
	)
	const safe = assertSafeEvalCacheDir(join(soulHome + '-outside', 'models'), soulHome)
	assert.ok(safe.endsWith(join('models')))

	const defaultSoulHome = process.env.DSH_HOME || join(process.env.USERPROFILE || process.env.HOME || '', '.dsh')
	assert.throws(
		() => resolveEvalCacheDir({ cacheDir: join(defaultSoulHome, 'mind', 'models') }, {}),
		/Refusing evaluation model cache/,
	)
})

test('eval CLI parser maps deprecated flags to --require-real-model with warnings', () => {
	const warnings = []
	const parsed = parseEvalCliArgs(['--require-real-bge', '--profile', 'default', '--cache-dir', 'D:\\tmp\\eval-cache', '--offline'], {
		warn: (m) => warnings.push(m),
	})
	assert.equal(parsed.requireRealModel, true)
	assert.equal(parsed.profileSelector, 'default')
	assert.equal(parsed.offline, true)
	assert.equal(warnings.length, 1)

	const onxxAlias = parseEvalCliArgs(['--require-onnx'], { warn: (m) => warnings.push(m) })
	assert.equal(onxxAlias.requireRealModel, true)
	assert.equal(warnings.length, 2)
})

test('fixture modelSpec catches model/prefix/pooling/hash drift', () => {
	const fixture = JSON.parse(readFileSync(new URL('./fixtures/proactive-precision-eval.json', import.meta.url), 'utf8'))
	assert.equal(fixture.cases.length, 43)
	assert.ok(Array.isArray(fixture.crosslingualAndParaphrase))
	assert.ok(fixture.crosslingualAndParaphrase.length >= 15 && fixture.crosslingualAndParaphrase.length <= 20)
	assert.equal(fixture.modelSpec.name, resolveEmbedProfile().modelId)

	const realProfile = resolveEmbedProfile('default')
	const mockReal = {
		kind: 'real',
		modelId: realProfile.modelId,
		profile: realProfile,
		dtype: 'q8',
		onnxSha256: fixture.modelSpec.onnxSha256,
	}
	assert.deepEqual(validateFixtureModelSpec(fixture, mockReal), [])
	assert.notDeepEqual(validateFixtureModelSpec(fixture, { ...mockReal, onnxSha256: '0'.repeat(64) }), [])
	assert.notDeepEqual(validateFixtureModelSpec(fixture, { ...mockReal, modelId: 'Xenova/bge-small-zh-v1.5' }), [])
})

test('deterministic eval embedder exposes profile minSimilarity and never touches real cache', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'eval-emb-deterministic-'))
	try {
		const emb = await createEvalEmbedder({ cacheDir: dir, forceDeterministic: true })
		assert.equal(emb.kind, 'deterministic')
		assert.equal(emb.minSimilarity, resolveEmbedProfile().minSimilarity)
		const v = await emb.embedQuery('hello')
		assert.equal(v.length, emb.dim)
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test('zero-overlap semantic-only candidates require a higher similarity bar to prevent topic-adjacent noise', () => {
	const dir = mkdtempSync(join(tmpdir(), 'proactive-pure-sem-'))
	const now = 1_700_000_000_000
	const store = openStore(join(dir, 'mind.db'), { now: () => now })
	try {
		// Background corpus so corpusSize >= 12 enables zScore gating.
		for (let i = 0; i < 16; i += 1) {
			const bg = store.upsertFact({
				scopeKind: 'project',
				scopeKey: 'p1',
				subject: `背景主题${i}`,
				predicate: '配置',
				object: `值${i}`,
			})
			const vec = new Float32Array(4)
			vec[i % 4] = 1
			store.upsertAuxEmbedding({ refType: 'fact', refId: bg.id, scopeKind: 'project', scopeKey: 'p1', embedding: vec })
		}
		const target = store.upsertFact({
			scopeKind: 'project',
			scopeKey: 'p1',
			subject: 'QUARTERLY_OKR',
			predicate: 'review_cycle',
			object: 'biweekly',
		})
		// Candidate vector with cosine ~0.67 to query [1,0,0,0], orthogonal to background vectors.
		const candVec = new Float32Array([0.67, 0, 0.74, 0])
		store.upsertAuxEmbedding({ refType: 'fact', refId: target.id, scopeKind: 'project', scopeKey: 'p1', embedding: candVec })
		const wrapped = Object.create(store)
		wrapped.searchAuxByVector = () => [
			{ refType: 'fact', refId: target.id, similarity: 0.67, zScore: 2.5, corpusSize: 20 },
		]
		wrapped.searchFacts = () => []
		const res = buildProactiveRecall({
			store: wrapped,
			home: dir,
			prompt: '整理一下当前季度汇报周期怎么安排的',
			scope: { kind: 'project', key: 'p1' },
			queryVector: new Float32Array([1, 0, 0, 0]),
			now,
			markRefs: false,
		})
		assert.equal(res.refs.length, 0, 'specificHits=0 and semSim=0.67 below pureSemanticVectorSim must abstain')
	} finally {
		store.close()
		rmSync(dir, { recursive: true, force: true })
	}
})

test('runRawTimelineEval keeps backward-compatible requireOnnx:false contract', async () => {
	const report = await runRawTimelineEval({ requireOnnx: false })
	assert.equal(report.status, 'ok')
	assert.equal(report.model, 'scripted-basis-v1')
})
