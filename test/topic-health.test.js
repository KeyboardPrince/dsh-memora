import test from 'node:test'
import assert from 'node:assert/strict'
import { inspectTopicScope } from '../src/topic-health.js'

const NOW = Date.UTC(2026, 11, 22)
const DAY = 86_400_000

test('inspectTopicScope reports broken links, old unlinked topics, similar names, and bloat', () => {
	const result = inspectTopicScope({
		scope: 'person',
		scopeKey: '',
		label: '全体记忆',
		nowMs: NOW,
		memory: { content: '- [Missing](topics/missing.md)\n- [History](topics/历史状态.md)', updatedAt: NOW },
		topics: [
			{ topic: 'alpha', content: '## Same\n- duplicate\n- duplicate', updatedAt: NOW - 8 * DAY },
			{ topic: '发布规范', content: '## A\n- a\n[Missing](topics/nested-missing.md)', updatedAt: NOW - 8 * DAY },
			{ topic: '发布-规范', content: '## B\n- b', updatedAt: NOW - 8 * DAY },
			{ topic: 'frontend', content: '## 注意事项\n- a', updatedAt: NOW - 8 * DAY },
			{ topic: 'backend', content: '## 注意事项\n- b', updatedAt: NOW - 8 * DAY },
			{ topic: '历史状态', content: '- old'.repeat(2000), updatedAt: NOW - 30 * DAY },
		],
		heat: {},
	})

	assert.equal(result.metrics.brokenTopicLinks, 2)
	assert.equal(
		result.diagnostics.some((item) => item.kind === 'broken_topic_link' && item.detail?.targetSlug === '历史状态'),
		false,
	)
	assert.equal(result.metrics.similarTopics, 1)
	assert.equal(result.metrics.bloatedTopics, 1)
	assert.ok(result.metrics.orphanTopics >= 1)
	assert.ok(result.diagnostics.filter((item) => item.kind === 'broken_topic_link').every((item) => item.id))
	assert.equal(new Set(result.diagnostics.map((item) => item.id)).size, result.diagnostics.length)
	assert.equal(
		result.diagnostics.some((item) => item.kind === 'similar_topic' && item.detail?.topics?.includes('frontend')),
		false,
	)
	assert.equal(result.diagnostics.some((item) => item.detail?.topic === '历史状态'), false)
})

test('inspectTopicScope requires cooldown, no main link, known heat, and absence of heat hits for orphan topics', () => {
	const topic = { topic: 'old', content: '## Notes\n- value', updatedAt: NOW - 8 * DAY }
	const base = {
		scope: 'person',
		scopeKey: '',
		label: '全体记忆',
		nowMs: NOW,
		memory: { content: '', updatedAt: NOW },
		topics: [topic],
		heat: {},
	}

	assert.equal(inspectTopicScope(base).metrics.orphanTopics, 1)
	assert.equal(inspectTopicScope({ ...base, memory: { content: '[Old](topics/old.md)', updatedAt: NOW } }).metrics.orphanTopics, 0)
	assert.equal(
		inspectTopicScope({ ...base, memory: { content: '[Old](topics/old.md#notes)', updatedAt: NOW } }).metrics.orphanTopics,
		0,
	)
	assert.equal(inspectTopicScope({ ...base, heat: { 'person:old': [NOW - 1000] } }).metrics.orphanTopics, 0)
	assert.equal(inspectTopicScope({ ...base, heat: { 'global:old': [NOW - 1000] } }).metrics.orphanTopics, 0)
	assert.equal(inspectTopicScope({ ...base, heat: { ':old': [NOW - 1000] } }).metrics.orphanTopics, 0)
	assert.equal(
		inspectTopicScope({ ...base, scope: 'project', scopeKey: 'abc', heat: { 'abc:old': [NOW - 1000] } }).metrics.orphanTopics,
		0,
	)
	assert.equal(inspectTopicScope({ ...base, heat: null }).metrics.orphanTopics, 0)
	assert.equal(
		inspectTopicScope({ ...base, topics: [{ ...topic, updatedAt: NOW - 6 * DAY }] }).metrics.orphanTopics,
		0,
	)
})

test('inspectTopicScope compares topic link targets and MEMORY links case-insensitively on win32 only', () => {
	const base = {
		scope: 'person',
		scopeKey: '',
		label: '全体记忆',
		nowMs: NOW,
		memory: { content: '- [Deploy](topics/Deploy.md)', updatedAt: NOW },
		topics: [{ topic: 'deploy', content: '## Notes\n- value', updatedAt: NOW - 8 * DAY }],
		heat: {},
	}

	const win = inspectTopicScope({ ...base, platform: 'win32' })
	assert.equal(win.metrics.brokenTopicLinks, 0)
	assert.equal(win.metrics.orphanTopics, 0)

	const linux = inspectTopicScope({ ...base, platform: 'linux' })
	assert.equal(linux.metrics.brokenTopicLinks, 1)
	assert.equal(linux.metrics.orphanTopics, 1)
})

test('inspectTopicScope checks non-archival size and only exact duplicates within one section', () => {
	const large = inspectTopicScope({
		scope: 'person',
		scopeKey: '',
		label: '全体记忆',
		nowMs: NOW,
		memory: { content: '', updatedAt: NOW },
		topics: [{ topic: 'large', content: 'x'.repeat(8001), updatedAt: NOW }],
		heat: null,
	})
	assert.equal(large.metrics.bloatedTopics, 1)
	assert.equal(large.diagnostics[0].kind, 'topic_bloat')
	assert.equal(large.diagnostics[0].detail.maxChars, 8000)

	const split = inspectTopicScope({
		scope: 'person',
		scopeKey: '',
		label: '全体记忆',
		nowMs: NOW,
		memory: { content: '', updatedAt: NOW },
		topics: [{
			topic: 'split',
			content: '## One\n- same\n## Two\n- same\n- 详见专题分片：[x](topics/x.md)\n- 详见专题分片：[x](topics/x.md)',
			updatedAt: NOW,
		}],
		heat: null,
	})
	assert.equal(split.metrics.bloatedTopics, 0)
})

test('inspectTopicScope uses bigram similarity and exact normalized short names without generic-heading noise', () => {
	const result = inspectTopicScope({
		scope: 'person',
		scopeKey: '',
		label: '全体记忆',
		nowMs: NOW,
		memory: { content: '', updatedAt: NOW },
		topics: [
			{ topic: 'deployment', content: '## A\n- one', updatedAt: NOW },
			{ topic: 'deployments', content: '## A\n- two', updatedAt: NOW },
			{ topic: 'ab', content: '## A\n- three', updatedAt: NOW },
			{ topic: 'a_b', content: '## B\n- four', updatedAt: NOW },
			{ topic: 'frontend', content: '## 注意事项\n- five', updatedAt: NOW },
			{ topic: 'backend', content: '## 注意事项\n- six', updatedAt: NOW },
		],
		heat: null,
	})
	assert.equal(result.metrics.similarTopics, 2)
	assert.equal(result.diagnostics.some((item) => item.detail?.topics?.includes('frontend')), false)
})
