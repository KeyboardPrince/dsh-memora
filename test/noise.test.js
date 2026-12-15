import assert from 'node:assert/strict'
import { test } from 'node:test'

import { NOISE_LEARN_MAX_LEN, isAck, isAssistantNoise, isLearnableNoise, normalizeAck } from '../src/noise.js'

test('a pure acknowledgement is recognised after folding punctuation, case and space', () => {
	for (const s of ['行', '行。', ' OK！ ', '嗯…', '好', '继续', '收到']) assert.equal(isAck(s), true, s)
})

test('a short real turn is not an acknowledgement — short is not the rule', () => {
	for (const s of ['做2', '动手吧', '没问题就修吧', '继续做第二档', '好，就这么办']) assert.equal(isAck(s), false, s)
})

test('isLearnableNoise caps length and ignores the empty', () => {
	assert.equal(isLearnableNoise('做2'), true)
	assert.equal(isLearnableNoise(''), false)
	assert.equal(isLearnableNoise('行'.repeat(NOISE_LEARN_MAX_LEN + 1)), false)
})

test('normalizeAck drops punctuation and spaces and lowercases', () => {
	assert.equal(normalizeAck(' O K！ '), 'ok')
	assert.equal(normalizeAck('行。'), '行')
	assert.equal(normalizeAck(''), '')
})

test('isAssistantNoise catches pure progress chatter and courtesy closers without touching substantive replies', () => {
	const noiseSamples = [
		'找到两个相关仓库。读取它们的「收录机制/如何提交」说明。',
		'找到两个相关仓库。读取它们的说明。',
		'好的，我先检查一下相关文件。',
		'正在查看配置...',
		'好，那就等两个 PR 合并即可。有需要再叫我。',
		'好的，有需要随时告诉我。',
		'收到，有其他问题再叫我。',
		'先这样。有事再喊我。',
		'让我先看看这个目录的结构。',
	]
	for (const sample of noiseSamples) {
		assert.equal(isAssistantNoise(sample), true, 'expected noise: ' + sample)
	}

	const keepSamples = [
		'已经把四个默认预设去掉了。',
		'已检查 src/db.js，发现缺少 busy_timeout 配置。',
		'报错原因是 SQLITE_BUSY 并发写锁库。',
		'正在查看：\n```js\nconst x = 1\n```',
		'决定把数据库冷备路径改到 D 盘。',
		'耗时 120ms，共修改 3 行代码。有需要再叫我。',
		'已将备份路径改为 D 盘。有需要随时告诉我。',
		'正在检查相关文件，' + '确认具体参数配置与边界条件并补充说明如下内容'.repeat(3) + '。',
	]
	for (const sample of keepSamples) {
		assert.equal(isAssistantNoise(sample), false, 'must NOT drop substantive reply: ' + sample)
	}
})
