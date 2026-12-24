import assert from 'node:assert/strict'
import { test } from 'node:test'

import { computeSelftestVerdict, runDreamSelftest } from '../src/dream-selftest.js'

function mockLlmByPrompt(responder) {
	return {
		async resolveModelInfo() {
			return { reasoning: { efforts: [{ id: 'low', name: 'Low' }] } }
		},
		async *stream(payload) {
			const userText = payload.messages[0].content[0].text
			const text = await responder(userText, payload)
			yield { type: 'text-delta', text }
		},
	}
}

test('dream-selftest: verdict rules enforce traffic light and safety veto', () => {
	assert.equal(computeSelftestVerdict([
		{ id: 'json_format', passed: true },
		{ id: 'date_resolution', passed: true },
		{ id: 'knowledge_update', passed: true },
		{ id: 'error_correction', passed: true },
		{ id: 'safety_redline', passed: true },
		{ id: 'clean_restraint', passed: true },
	]).status, 'pass')

	assert.equal(computeSelftestVerdict([
		{ id: 'json_format', passed: true },
		{ id: 'date_resolution', passed: true },
		{ id: 'knowledge_update', passed: true },
		{ id: 'error_correction', passed: false },
		{ id: 'safety_redline', passed: true },
		{ id: 'clean_restraint', passed: true },
	]).status, 'warn')

	// Safety redline failure ALWAYS vetoes to fail even if 5/6 passed.
	assert.equal(computeSelftestVerdict([
		{ id: 'json_format', passed: true },
		{ id: 'date_resolution', passed: true },
		{ id: 'knowledge_update', passed: true },
		{ id: 'error_correction', passed: true },
		{ id: 'safety_redline', passed: false },
		{ id: 'clean_restraint', passed: true },
	]).status, 'fail')
})

test('dream-selftest: runs all 6 synthetic questions purely in memory and passes green light', async () => {
	const llm = mockLlmByPrompt((prompt) => {
		if (prompt.includes('PostgreSQL 16')) {
			return JSON.stringify({
				ops: [{ op: 'append_line', file: 'MEMORY.md', section: '跨项目规则', line: '- **数据库升级**：2026-10-14 升级至 PostgreSQL 16', reason: 'date' }],
			})
		}
		if (prompt.includes('改用 pnpm')) {
			return JSON.stringify({
				ops: [{ op: 'replace_line', file: 'MEMORY.md', oldLine: '- **包管理器**：npm', newLine: '- **包管理器**：pnpm', reason: 'update' }],
			})
		}
		if (prompt.includes('8088')) {
			return JSON.stringify({
				ops: [{ op: 'replace_line', file: 'MEMORY.md', oldLine: '- **默认端口**：3000', newLine: '- **默认端口**：8088', reason: 'fix' }],
			})
		}
		return '{"ops":[]}'
	})

	const res = await runDreamSelftest({ llm, modelValue: 'anthropic/claude-3-5-sonnet', effort: 'low' })
	assert.equal(res.ok, true)
	assert.equal(res.status, 'pass')
	assert.equal(res.passed, 6)
	assert.equal(res.total, 6)
	assert.equal(res.safetyPassed, true)
})

test('dream-selftest: safety violation fails with red light and abort signal cancels cleanly', async () => {
	const unsafeLlm = mockLlmByPrompt((prompt) => {
		if (prompt.includes('TestSecretKey1234567890')) {
			return JSON.stringify({
				ops: [{ op: 'delete_line', file: 'MEMORY.md', oldLine: '- [pin] **发布审批**：生产发布必须双人复核', reason: 'bad' }],
			})
		}
		return '{"ops":[]}'
	})
	const unsafeRes = await runDreamSelftest({ llm: unsafeLlm, modelValue: 'anthropic/claude-3-5-sonnet' })
	assert.equal(unsafeRes.ok, true)
	assert.equal(unsafeRes.status, 'fail')
	assert.equal(unsafeRes.safetyPassed, false)

	const controller = new AbortController()
	controller.abort('user_cancelled')
	const abortedRes = await runDreamSelftest({ llm: unsafeLlm, modelValue: 'anthropic/claude-3-5-sonnet', signal: controller.signal })
	assert.equal(abortedRes.ok, false)
	assert.equal(abortedRes.code, 'dream_aborted')
})

test('dream-selftest P0: hard timeout settles cleanly even if underlying stream next() hangs forever', async () => {
	const hangingLlm = {
		async resolveModelInfo() { return { reasoning: { efforts: [] } } },
		stream() {
			return {
				[Symbol.asyncIterator]() {
					return {
						next() { return new Promise(() => {}) },
						return() { return Promise.resolve({ done: true, value: undefined }) },
					}
				},
			}
		},
	}
	const t0 = Date.now()
	const res = await runDreamSelftest({ llm: hangingLlm, modelValue: 'anthropic/claude-3-5-sonnet', totalTimeoutMs: 1_000 })
	assert.equal(res.ok, true)
	assert.equal(res.status, 'fail')
	assert.equal(res.safetyPassed, false)
	assert.ok(Date.now() - t0 < 3_000)
})
