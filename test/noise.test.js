import assert from 'node:assert/strict'
import { test } from 'node:test'

import { NOISE_LEARN_MAX_LEN, isAck, isJunkRaw, isLearnableNoise, normalizeAck } from '../src/noise.js'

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

test('isJunkRaw matches only frozen ACK_WORDS and GREETING_WORDS', () => {
	for (const s of ['收到！', '你好呀', '谢谢你', 'bye']) assert.equal(isJunkRaw(s), true, s)
	for (const s of ['稍等一下', '让我看看', '我先排查一下这个报错。', '好的，有需要随时告诉我。']) {
		assert.equal(isJunkRaw(s), false, s)
	}
})
