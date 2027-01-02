import assert from 'node:assert/strict'
import { test } from 'node:test'
import { computeOwnAnswerTurnIds } from '../scripts/eval-public-bench.mjs'

test('computeOwnAnswerTurnIds counts only the current item answers, not pooled other-item answers', () => {
	// Pool contains turns flagged has_answer for item A (ids 101, 102) and item B (ids 203).
	const idBySessionSeq = new Map([
		['s_a::1', 101],
		['s_a::2', 102],
		['s_b::1', 201],
		['s_b::2', 202],
		['s_b::3', 203],
	])
	const itemB = {
		haystack_session_ids: ['s_b'],
		haystack_sessions: [[
			{ role: 'user', content: 'I planted tomatoes.' },
			{ role: 'assistant', content: 'How many?' },
			{ role: 'user', content: 'Five plants.', has_answer: true },
		]],
	}
	const ownB = computeOwnAnswerTurnIds(itemB, idBySessionSeq)
	assert.deepEqual([...ownB], [203])
	// A pooled row with id 101 has hasAnswer=true (for item A), but must not be matched for item B.
	assert.equal(ownB.has(101), false)
	assert.equal(ownB.has(102), false)
})

test('computeOwnAnswerTurnIds aligns seq numbers after skipping empty turns', () => {
	const idBySessionSeq = new Map([['s_x::1', 11], ['s_x::2', 12]])
	const item = {
		haystack_session_ids: ['s_x'],
		haystack_sessions: [[
			{ role: 'user', content: '   ' },
			{ role: 'user', content: 'Actual evidence turn', has_answer: true },
			{ role: 'assistant', content: 'Second non-empty turn' },
		]],
	}
	// Empty first turn is skipped when assigning seq, so evidence turn is seq=1 -> raw id 11.
	assert.deepEqual([...computeOwnAnswerTurnIds(item, idBySessionSeq)], [11])
})

test('computeOwnAnswerTurnIds falls back to question_id_s<i> when haystack_session_ids is missing or short', () => {
	const idBySessionSeq = new Map([
		['q_fb_s0::1', 501],
		['q_fb_s1::1', 502],
		['real-s0::1', 503],
	])
	const noIds = {
		question_id: 'q_fb',
		haystack_sessions: [
			[{ role: 'assistant', content: 'Answer in session 0', has_answer: true }],
			[{ role: 'assistant', content: 'Answer in session 1', has_answer: true }],
		],
	}
	assert.deepEqual([...computeOwnAnswerTurnIds(noIds, idBySessionSeq)].sort(), [501, 502])
	const shortIds = { ...noIds, haystack_session_ids: ['real-s0'] }
	assert.deepEqual([...computeOwnAnswerTurnIds(shortIds, idBySessionSeq)].sort(), [502, 503])
})

test('computeOwnAnswerTurnIds returns all own answer turns across two own sessions', () => {
	const idBySessionSeq = new Map([
		['own-a::1', 11], ['own-a::2', 12], ['own-a::3', 13],
		['own-b::1', 21], ['own-b::2', 22],
		['other::1', 99],
	])
	const item = {
		question_id: 'q_multi',
		haystack_session_ids: ['own-a', 'own-b'],
		haystack_sessions: [
			[
				{ role: 'user', content: 'Evidence A1', has_answer: true },
				{ role: 'assistant', content: 'Filler' },
				{ role: 'user', content: 'Evidence A2', has_answer: true },
			],
			[
				{ role: 'user', content: 'Evidence B1', has_answer: true },
				{ role: 'assistant', content: 'Evidence B2', has_answer: true },
			],
		],
	}
	assert.deepEqual([...computeOwnAnswerTurnIds(item, idBySessionSeq)].sort((a, b) => a - b), [11, 13, 21, 22])
})

test('computeOwnAnswerTurnIds returns empty Set when item has zero has_answer turns despite pooled answers', () => {
	const idBySessionSeq = new Map([['pooled::1', 901], ['q_zero_s0::1', 902]])
	const item = {
		question_id: 'q_zero',
		haystack_session_ids: ['pooled'],
		haystack_sessions: [[
			{ role: 'user', content: 'Question only' },
			{ role: 'assistant', content: 'Irrelevant reply' },
		]],
	}
	const ids = computeOwnAnswerTurnIds(item, idBySessionSeq)
	assert.ok(ids instanceof Set)
	assert.equal(ids.size, 0)
})
