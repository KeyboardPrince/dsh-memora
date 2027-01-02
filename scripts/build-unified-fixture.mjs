#!/usr/bin/env node
/**
 * Build the unified proactive-memory evaluation fixture (v3) from the three local suites:
 *   - proactive-precision-eval.json (43 coded daily cases + 18-case cross-lingual subset)
 *   - proactive-recall-bench.json (100 positives, 50 hard negatives, 10 generic controls, 6 cognitive traps)
 *
 * One corpus + one labelled case set; outputs to test/fixtures/proactive-unified-bench.json.
 * Deterministic: no timestamps, stable ordering (daily -> crosslingual -> stress).
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { expansionCorpus, expansionDailyGeneric, expansionDailyLeaks, expansionDailyNegatives, expansionDailyPositives, expansionXlNegatives, expansionXlPositives } from './unified-expansion.mjs'
import {
	expansionV2CognitiveTraps,
	expansionV2Corpus,
	expansionV2Generic,
	expansionV2Leaks,
	expansionV2DailyNegatives,
	expansionV2DailyPositives,
	expansionV2StressNegatives,
	expansionV2StressPositives,
	expansionV2XlNegatives,
	expansionV2XlPositives,
} from './unified-expansion-v2.mjs'

const readFixture = (name) => JSON.parse(readFileSync(new URL('../test/fixtures/' + name, import.meta.url), 'utf8'))
const gate = readFixture('proactive-precision-eval.json')
const bench = readFixture('proactive-recall-bench.json')

const tagCorpus = (corpus, source) => {
	const out = {}
	for (const key of ['standingDocs', 'topics', 'facts', 'raws', 'digests']) {
		out[key] = (corpus[key] || []).map((item) => ({ ...item, source }))
	}
	return out
}

const gateCorpus = tagCorpus(gate.corpus, 'gate')
const xlCorpus = tagCorpus(gate.crosslingualCorpus, 'xl')
const benchCorpus = tagCorpus(bench.corpus, 'bench')
const expandCorpus = tagCorpus(expansionCorpus, 'expand')
const expandV2Corpus = tagCorpus(expansionV2Corpus, 'expand2')

const corpus = {
	scope: { kind: 'project', key: 'eval_proj_v2' },
	standingDocs: [{
		scope: 'project',
		markdown: [gate.corpus.standingDocs?.[0]?.markdown || '', bench.corpus.standingDocs?.[0]?.markdown || '']
			.filter(Boolean)
			.join('\n\n'),
	}],
	topics: [...gateCorpus.topics, ...benchCorpus.topics, ...xlCorpus.topics, ...expandCorpus.topics, ...expandV2Corpus.topics],
	facts: [...gateCorpus.facts, ...benchCorpus.facts, ...xlCorpus.facts, ...expandCorpus.facts, ...expandV2Corpus.facts],
	raws: [...gateCorpus.raws, ...benchCorpus.raws],
	digests: [...gateCorpus.digests, ...benchCorpus.digests],
}

const caseMeta = (c, { source, track, kind }) => ({
	...c,
	originKind: c.kind,
	bucket: c.bucket || c.kind,
	source,
	track,
	kind,
})

const positives = [
	...gate.cases.filter((c) => c.bucket === 'positive_cross_session').map((c) => caseMeta(c, { source: 'gate', track: 'daily', kind: 'positive' })),
	...gate.crosslingualAndParaphrase.filter((c) => String(c.kind).startsWith('positive_')).map((c) => caseMeta(c, { source: 'xl', track: 'crosslingual', kind: 'positive' })),
	...expansionDailyPositives.map((c) => caseMeta(c, { source: 'expand', track: 'daily', kind: 'positive' })),
	...expansionXlPositives.map((c) => caseMeta(c, { source: 'expand', track: 'crosslingual', kind: 'positive' })),
	...expansionV2DailyPositives.map((c) => caseMeta(c, { source: 'expand2', track: 'daily', kind: 'positive' })),
	...expansionV2XlPositives.map((c) => caseMeta(c, { source: 'expand2', track: 'crosslingual', kind: 'positive' })),
	...expansionV2StressPositives.map((c) => caseMeta(c, { source: 'expand2', track: 'stress', kind: 'positive' })),
	...bench.positives.map((c) => caseMeta(c, { source: 'bench', track: 'stress', kind: 'positive' })),
]
const hardNegatives = [
	...gate.cases.filter((c) => c.bucket === 'hard_negative_same_project').map((c) => caseMeta(c, { source: 'gate', track: 'daily', kind: 'hard_negative' })),
	...gate.crosslingualAndParaphrase.filter((c) => !String(c.kind).startsWith('positive_')).map((c) => caseMeta(c, { source: 'xl', track: 'crosslingual', kind: 'hard_negative' })),
	...expansionDailyNegatives.map((c) => caseMeta(c, { source: 'expand', track: 'daily', kind: 'hard_negative' })),
	...expansionXlNegatives.map((c) => caseMeta(c, { source: 'expand', track: 'crosslingual', kind: 'hard_negative' })),
	...expansionV2DailyNegatives.map((c) => caseMeta(c, { source: 'expand2', track: 'daily', kind: 'hard_negative' })),
	...expansionV2XlNegatives.map((c) => caseMeta(c, { source: 'expand2', track: 'crosslingual', kind: 'hard_negative' })),
	...expansionV2StressNegatives.map((c) => caseMeta(c, { source: 'expand2', track: 'stress', kind: 'hard_negative' })),
	...bench.hardNegatives.map((c) => caseMeta(c, { source: 'bench', track: 'stress', kind: 'hard_negative' })),
]
const genericControls = [
	...gate.cases.filter((c) => c.bucket === 'generic_no_memory').map((c) => caseMeta(c, { source: 'gate', track: 'daily', kind: 'generic_control' })),
	...expansionDailyGeneric.map((c) => caseMeta(c, { source: 'expand', track: 'daily', kind: 'generic_control' })),
	...expansionV2Generic.map((c) => caseMeta(c, { source: 'expand2', track: 'daily', kind: 'generic_control' })),
	...bench.genericControls.map((c) => caseMeta(c, { source: 'bench', track: 'stress', kind: 'generic_control' })),
]
const cognitiveTraps = [
	...gate.cases.filter((c) => c.bucket === 'l0_l1_and_episodic').map((c) => caseMeta(c, { source: 'gate', track: 'daily', kind: 'leak_trap' })),
	...expansionDailyLeaks.map((c) => caseMeta(c, { source: 'expand', track: 'daily', kind: 'leak_trap' })),
	...expansionV2Leaks.map((c) => caseMeta(c, { source: 'expand2', track: 'daily', kind: 'leak_trap' })),
	...expansionV2CognitiveTraps.map((c) => caseMeta(c, { source: 'expand2', track: 'stress', kind: 'cognitive_trap' })),
	...bench.cognitiveTraps.map((c) => caseMeta(c, { source: 'bench', track: 'stress', kind: 'cognitive_trap' })),
]

const allCases = [...positives, ...hardNegatives, ...genericControls, ...cognitiveTraps]
const ids = new Set()
const prompts = new Set()
for (const c of allCases) {
	if (!c.id || ids.has(c.id)) throw new Error('duplicate or missing case id: ' + c.id)
	ids.add(c.id)
	if (!c.prompt || prompts.has(c.prompt)) throw new Error('duplicate or missing prompt: ' + c.id)
	prompts.add(c.prompt)
}
const labelSet = new Set()
for (const key of ['topics', 'facts', 'raws', 'digests']) {
	for (const item of corpus[key]) {
		if (item.label) labelSet.add(item.label)
	}
}
for (const c of allCases) {
	for (const label of [...(c.expectedLabels || []), ...(c.forbiddenLabels || [])]) {
		if (!labelSet.has(label)) throw new Error('case ' + c.id + ' references unknown label ' + label)
	}
}
const topicNames = new Set()
for (const t of corpus.topics) {
	if (topicNames.has(t.topic)) throw new Error('duplicate topic name: ' + t.topic)
	topicNames.add(t.topic)
}

const fixture = {
	version: 4,
	suiteRole: 'unified-proactive-eval',
	description: 'Unified local memory evaluation: one merged corpus (gate + cross-lingual + stress + authored expansion) and ' + allCases.length + ' distinct labelled cases; LOTO re-runs positives with the target removed.',
	modelSpec: gate.modelSpec,
	sources: {
		gate: 'test/fixtures/proactive-precision-eval.json',
		xl: 'test/fixtures/proactive-precision-eval.json#crosslingualAndParaphrase',
		bench: 'test/fixtures/proactive-recall-bench.json',
		expand: 'scripts/unified-expansion.mjs',
		expand2: 'scripts/unified-expansion-v2.mjs',
	},
	counts: {
		positives: positives.length,
		hardNegatives: hardNegatives.length,
		genericControls: genericControls.length,
		cognitiveTraps: cognitiveTraps.length,
		totalDistinctCases: allCases.length,
	},
	corpus,
	positives,
	hardNegatives,
	genericControls,
	cognitiveTraps,
}

const outPath = new URL('../test/fixtures/proactive-unified-bench.json', import.meta.url)
writeFileSync(outPath, JSON.stringify(fixture, null, 2) + '\n', 'utf8')
console.log('[build-unified-fixture] wrote ' + outPath.pathname)
console.log('[build-unified-fixture] counts=' + JSON.stringify(fixture.counts))
console.log('[build-unified-fixture] corpus=' + JSON.stringify({ topics: corpus.topics.length, facts: corpus.facts.length, raws: corpus.raws.length, digests: corpus.digests.length }))
