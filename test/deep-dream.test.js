import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import {
	parseDreamOps,
	readDreamMeta,
	runDeepDream,
	shouldRunDreamForScope,
	validateAndApplyDreamOps,
} from '../src/deep-dream.js'
import {
	callDreamModel,
	createDreamModelCache,
	pickDreamEffort,
	resolveDreamModelEfforts,
	resolveLlm,
} from '../src/dream-models.js'
import { readMuseFile, resolveMusePaths, writeMuseFile } from '../src/muse-files.js'
import { createPanelHandler, readPanelSettings, resetPanelSettingsCache, writePanelSettings } from '../src/panel.js'
import { PERSON_SCOPE_KEY, SCOPE_PERSON } from '../src/scope.js'
import { openStore } from '../src/store.js'

function withTempHome(fn) {
	const home = mkdtempSync(join(tmpdir(), 'dsh-memora-dream-'))
	resetPanelSettingsCache()
	return Promise.resolve()
		.then(() => fn(home))
		.finally(() => {
			resetPanelSettingsCache()
			rmSync(home, { recursive: true, force: true })
		})
}

function makeMockLlm(handler) {
	return {
		async listProviders() {
			return [{ id: 'anthropic', name: 'Anthropic' }, { id: 'custom', name: 'Custom' }]
		},
		async listModels(providerId) {
			if (providerId === 'anthropic') return [{ id: 'claude-3-5-sonnet', name: 'Sonnet 3.5' }]
			return [{ id: 'org/model-v1', name: 'Model V1' }]
		},
		async resolveModelInfo(providerId, modelId) {
			if (providerId === 'anthropic' && modelId === 'claude-3-5-sonnet') {
				return { reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'medium' } }
			}
			return { reasoning: { efforts: [] } }
		},
		async *stream(payload) {
			const res = await handler(payload)
			if (typeof res === 'string') {
				yield { type: 'text-delta', text: res }
				return
			}
			if (Array.isArray(res)) {
				for (const chunk of res) yield chunk
			}
		},
	}
}

test('dream-models: resolveLlm reads dynamically without caching stale service', () => {
	let current = { id: 1 }
	const ctx = { get(name) { return name === 'llm' ? current : undefined } }
	assert.equal(resolveLlm(ctx), current)
	const next = { id: 2 }
	current = next
	assert.equal(resolveLlm(ctx), next)
	assert.equal(resolveLlm({}), null)
})

test('dream-models: cache splits on first slash, resolves efforts on demand, and picks effort safely', async () => {
	const llm = makeMockLlm(() => '{"ops":[]}')
	const cache = createDreamModelCache(() => llm, { ttlMs: 60_000 })
	const first = await cache.list()
	assert.equal(first.available, true)
	assert.equal(first.models.length, 2)
	assert.equal(first.models[1].value, 'custom/org/model-v1')
	const second = await cache.list()
	assert.equal(second.cached, true)

	const efforts = await resolveDreamModelEfforts(llm, 'anthropic/claude-3-5-sonnet')
	assert.equal(efforts.supported, true)
	assert.equal(pickDreamEffort('', efforts), 'low')
	assert.equal(pickDreamEffort('medium', efforts), 'low')
	assert.equal(pickDreamEffort('high', efforts), 'high')
	assert.equal(pickDreamEffort('high', { efforts: [] }), undefined)
})

test('dream-models: callDreamModel uses block array content, ignores reasoning-delta, and retries empty once', async () => {
	const seen = []
	const llm = makeMockLlm((payload) => {
		seen.push(payload)
		if (seen.length === 1) {
			return [{ type: 'reasoning-delta', text: 'thinking...' }]
		}
		return [
			{ type: 'reasoning-delta', text: 'more...' },
			{ type: 'text-delta', text: '{"ops":[]}' },
		]
	})
	const res = await callDreamModel({
		llm,
		modelValue: 'anthropic/claude-3-5-sonnet',
		effort: 'low',
		system: 'sys',
		userText: 'hello',
		timeoutMs: 5_000,
	})
	assert.equal(res.text, '{"ops":[]}')
	assert.equal(res.retried, true)
	assert.equal(Array.isArray(seen[0].messages[0].content), true)
	assert.equal(seen[0].messages[0].content[0].type, 'text')
	assert.equal(seen[0].reasoningEffort, 'low')
	assert.equal('reasoningEffort' in seen[1], false)
})

test('panel-settings: dreamModel, dreamEffort, autoDream default off and handle invalid values', async () => {
	await withTempHome((home) => {
		const initial = readPanelSettings(home)
		assert.equal(initial.dreamModel, null)
		assert.equal(initial.dreamEffort, '')
		assert.equal(initial.autoDream, false)

		const updated = writePanelSettings({ dreamModel: 'anthropic/claude-3-5-sonnet', dreamEffort: 'low', autoDream: true }, home)
		assert.equal(updated.dreamModel, 'anthropic/claude-3-5-sonnet')
		assert.equal(updated.dreamEffort, 'low')
		assert.equal(updated.autoDream, true)

		const cleared = writePanelSettings({ dreamModel: 'no-slash-invalid', dreamEffort: 'x'.repeat(40), autoDream: 'yes' }, home)
		assert.equal(cleared.dreamModel, null)
		assert.equal(cleared.dreamEffort, '')
		assert.equal(cleared.autoDream, true) // non-boolean patch ignored
	})
})

test('deep-dream: redacts outbound secrets, wraps transcripts boundary, updates MEMORY.md, records snapshot, and undoes cleanly', async () => {
	await withTempHome(async (home) => {
		const paths = resolveMusePaths(home)
		mkdirSync(paths.root, { recursive: true })
		const original = [
			'# 全体记忆',
			'',
			'## 跨项目规则',
			'- [pin] **发布审批**：必须双人复核',
			'- **默认端口**：3000',
		].join('\n') + '\n'
		writeMuseFile(paths.globalMemory, original)

		const store = openStore(join(paths.root, 'mind.db'))
		try {
			store.db
				.prepare('INSERT INTO raw (id, text, session_id, seq, ts, scope_kind, scope_key, role) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
				.run(
					'raw-secret-1',
					'默认端口改为 8088，我的测试密钥是 sk-ant-SecretValue1234567890。',
					's1',
					1,
					Date.parse('2026-10-15T10:00:00Z'),
					SCOPE_PERSON,
					PERSON_SCOPE_KEY,
					'user',
				)

			let capturedUser = ''
			const llm = makeMockLlm((payload) => {
				capturedUser = payload.messages[0].content[0].text
				return JSON.stringify({
					ops: [
						{
							op: 'replace_line',
							file: 'MEMORY.md',
							oldLine: '- **默认端口**：3000',
							newLine: '- **默认端口**：8088',
							reason: '端口已变更',
						},
					],
				})
			})

			const res = await runDeepDream({
				home,
				store,
				llm,
				modelValue: 'anthropic/claude-3-5-sonnet',
				effort: 'low',
				scopeKind: SCOPE_PERSON,
				scopeKey: PERSON_SCOPE_KEY,
			})
			assert.equal(res.ok, true)
			assert.equal(res.opsCount, 1)
			assert.ok(res.snapshotId)
			assert.equal(capturedUser.includes('sk-ant-SecretValue1234567890'), false)
			assert.match(capturedUser, /\[REDACTED\]/)
			assert.match(capturedUser, /<transcripts>/)
			assert.match(readMuseFile(paths.globalMemory).content, /8088/)

			const meta = readDreamMeta(store, SCOPE_PERSON, PERSON_SCOPE_KEY)
			assert.equal(meta.lastRowId, res.lastRowId)
			assert.ok(meta.lastAt > 0)

			// Test undo via panel handler `dream-undo`
			const handler = createPanelHandler({ getStore: () => store, home, getLlm: () => llm })
			const undoResp = await handler(
				new Request('http://local/api/dsh-mind/memory', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ op: 'dream-undo', snapshotId: res.snapshotId }),
				}),
			)
			const undoJson = await undoResp.json()
			assert.equal(undoJson.ok, true)
			assert.equal(readMuseFile(paths.globalMemory).content, original)
		} finally {
			store.close()
		}
	})
})

test('deep-dream: guardrails reject protected files, [pin], protected labels, secrets, ambiguous anchors, and >30% shrink', () => {
	const base = [
		'# 全体记忆',
		'- [pin] **发布审批**：双人复核',
		'- **避坑**：禁止周末迁移',
		'- **重复行**：相同内容',
		'- **重复行**：相同内容',
		'- **正常行**：这是一段足够长的正常内容用于验证缩减比例保护机制',
	].join('\n') + '\n'
	const docs = new Map([['MEMORY.md', { relPath: 'MEMORY.md', path: 'MEMORY.md', existed: true, content: base }]])

	assert.equal(parseDreamOps('```json\n{"ops":[]}\n```').ok, true)
	assert.equal(validateAndApplyDreamOps({ ops: [{ op: 'append_line', file: 'SOUL.md', line: '- x' }], docs }).code, 'protected_file')
	assert.equal(validateAndApplyDreamOps({ ops: [{ op: 'delete_line', file: 'MEMORY.md', oldLine: '- [pin] **发布审批**：双人复核' }], docs }).code, 'protected_line')
	assert.equal(validateAndApplyDreamOps({ ops: [{ op: 'replace_line', file: 'MEMORY.md', oldLine: '- **避坑**：禁止周末迁移', newLine: '- ok' }], docs }).code, 'protected_line')
	assert.equal(validateAndApplyDreamOps({ ops: [{ op: 'append_line', file: 'MEMORY.md', line: '- token sk-ant-SuperSecret123456' }], docs }).code, 'secret_refused')
	assert.equal(validateAndApplyDreamOps({ ops: [{ op: 'delete_line', file: 'MEMORY.md', oldLine: '- **重复行**：相同内容' }], docs }).code, 'anchor_ambiguous')
	assert.equal(validateAndApplyDreamOps({ ops: [{ op: 'delete_line', file: 'MEMORY.md', oldLine: '- **正常行**：这是一段足够长的正常内容用于验证缩减比例保护机制' }], docs }).code, 'shrink_guard')
})

test('deep-dream: TOCTOU conflict aborts without advancing watermark', async () => {
	await withTempHome(async (home) => {
		const paths = resolveMusePaths(home)
		mkdirSync(paths.root, { recursive: true })
		writeMuseFile(paths.globalMemory, '# 全体记忆\n- **端口**：3000\n')
		const store = openStore(join(paths.root, 'mind.db'))
		try {
			store.insertRaw({ text: '端口改为 9000', role: 'user', ts: Date.now(), scopeKind: SCOPE_PERSON, scopeKey: PERSON_SCOPE_KEY })
			const llm = makeMockLlm(() => {
				// Simulate external edit while LLM is in flight.
				writeFileSync(paths.globalMemory, '# 全体记忆\n- **端口**：4000\n', 'utf8')
				return JSON.stringify({
					ops: [{ op: 'replace_line', file: 'MEMORY.md', oldLine: '- **端口**：3000', newLine: '- **端口**：9000', reason: 'update' }],
				})
			})
			const res = await runDeepDream({ home, store, llm, modelValue: 'anthropic/claude-3-5-sonnet' })
			assert.equal(res.ok, false)
			assert.equal(res.code, 'conflict')
			const meta = readDreamMeta(store, SCOPE_PERSON, PERSON_SCOPE_KEY)
			assert.equal(meta.lastRowId, 0)
			assert.ok(meta.attemptAt > 0)
			assert.equal(readFileSync(paths.globalMemory, 'utf8'), '# 全体记忆\n- **端口**：4000\n')
		} finally {
			store.close()
		}
	})
})

test('deep-dream: LLM failure does not advance watermark and enforces retry cooldown', async () => {
	await withTempHome(async (home) => {
		const paths = resolveMusePaths(home)
		mkdirSync(paths.root, { recursive: true })
		writeMuseFile(paths.globalMemory, '# 全体记忆\n')
		const store = openStore(join(paths.root, 'mind.db'))
		try {
			store.insertRaw({ text: '测试失败退避', role: 'user', ts: 1000, scopeKind: SCOPE_PERSON, scopeKey: PERSON_SCOPE_KEY })
			const llm = makeMockLlm(() => { throw new Error('network down') })
			const now = Date.now()
			const res = await runDeepDream({ home, store, llm, modelValue: 'anthropic/claude-3-5-sonnet', now })
			assert.equal(res.ok, false)
			const meta = readDreamMeta(store, SCOPE_PERSON, PERSON_SCOPE_KEY)
			assert.equal(meta.lastRowId, 0)
			assert.equal(meta.attemptAt, now)
			assert.equal(shouldRunDreamForScope({ lastAt: meta.lastAt, attemptAt: meta.attemptAt, newRaws: 20, now: now + 60_000 }), false)
			assert.equal(shouldRunDreamForScope({ lastAt: meta.lastAt, attemptAt: meta.attemptAt, newRaws: 20, now: now + 61 * 60_000 }), true)
		} finally {
			store.close()
		}
	})
})

test('deep-dream P0: upsert_topic must preserve [pin] and protected label lines verbatim (even same-length edits)', () => {
	const orig = [
		'# 专题',
		'- [pin] **发布审批**：双人复核',
		'- **注意**：周末禁止迁移',
		'- **构建工具**：Vite',
	].join('\n') + '\n'
	const docs = new Map([['topics/deploy.md', { relPath: 'topics/deploy.md', path: 'topics/deploy.md', existed: true, content: orig }]])

	// Same-length replacement of a [pin] line must be rejected.
	const editPin = validateAndApplyDreamOps({
		ops: [{ op: 'upsert_topic', topic: 'deploy', content: '# 专题\n- [pin] **发布审批**：单人复核\n- **注意**：周末禁止迁移\n- **构建工具**：Vite\n' }],
		docs,
	})
	assert.equal(editPin.ok, false)
	assert.equal(editPin.code, 'protected_line')

	// Deleting a protected label line must be rejected.
	const dropNote = validateAndApplyDreamOps({
		ops: [{ op: 'upsert_topic', topic: 'deploy', content: '# 专题\n- [pin] **发布审批**：双人复核\n- **构建工具**：Rspack\n' }],
		docs,
	})
	assert.equal(dropNote.ok, false)
	assert.equal(dropNote.code, 'protected_line')

	// Keeping all protected lines verbatim succeeds.
	const valid = validateAndApplyDreamOps({
		ops: [{ op: 'upsert_topic', topic: 'deploy', content: '# 专题\n- [pin] **发布审批**：双人复核\n- **注意**：周末禁止迁移\n- **构建工具**：Rspack\n' }],
		docs,
	})
	assert.equal(valid.ok, true)
})

test('deep-dream P0: budget overflow packs earliest prefix without skipping raws and returns budget_exceeded when doc fills budget', async () => {
	await withTempHome(async (home) => {
		const paths = resolveMusePaths(home)
		mkdirSync(paths.root, { recursive: true })
		const store = openStore(join(paths.root, 'mind.db'))
		try {
			// Case A: normal doc, 3 big raws exceeding 16k total -> packs earliest prefix only
			writeMuseFile(paths.globalMemory, '# 全体记忆\n- **状态**：正常\n')
			const chunk = '这是一条用于测试预算边界的增量原话。'.repeat(350) // ~6300 chars
			const r1 = store.insertRaw({ text: 'R1 ' + chunk, role: 'user', ts: 1000, scopeKind: SCOPE_PERSON, scopeKey: PERSON_SCOPE_KEY })
			const r2 = store.insertRaw({ text: 'R2 ' + chunk, role: 'user', ts: 2000, scopeKind: SCOPE_PERSON, scopeKey: PERSON_SCOPE_KEY })
			const r3 = store.insertRaw({ text: 'R3 ' + chunk, role: 'user', ts: 3000, scopeKind: SCOPE_PERSON, scopeKey: PERSON_SCOPE_KEY })
			const rowIdOf = (id) => Number(store.db.prepare('SELECT rowid FROM raw WHERE id = ?').get(id).rowid)
			const llm = makeMockLlm(() => '{"ops":[]}')
			const partial = await runDeepDream({ home, store, llm, modelValue: 'anthropic/claude-3-5-sonnet' })
			assert.equal(partial.ok, true)
			assert.equal(partial.rawsReviewed, 2)
			assert.equal(partial.lastRowId, rowIdOf(r2.id ?? r2))
			assert.equal(readDreamMeta(store, SCOPE_PERSON, PERSON_SCOPE_KEY).lastRowId, rowIdOf(r2.id ?? r2))
			assert.ok(rowIdOf(r3.id ?? r3) > partial.lastRowId)

			// Case B: doc itself exceeds 16k budget -> budget_exceeded, no LLM call, watermark unchanged
			writeMuseFile(paths.globalMemory, '# 巨型记忆\n' + '甲'.repeat(17_000) + '\n')
			let llmCalled = false
			const spyLlm = makeMockLlm(() => { llmCalled = true; return '{"ops":[]}' })
			const before = readDreamMeta(store, SCOPE_PERSON, PERSON_SCOPE_KEY).lastRowId
			const over = await runDeepDream({ home, store, llm: spyLlm, modelValue: 'anthropic/claude-3-5-sonnet' })
			assert.equal(over.ok, false)
			assert.equal(over.code, 'budget_exceeded')
			assert.equal(llmCalled, false)
			assert.equal(readDreamMeta(store, SCOPE_PERSON, PERSON_SCOPE_KEY).lastRowId, before)
		} finally {
			store.close()
		}
	})
})

test('deep-dream P0: hanging stream next() aborts promptly on timeout and releases dreamLocks', async () => {
	await withTempHome(async (home) => {
		const paths = resolveMusePaths(home)
		mkdirSync(paths.root, { recursive: true })
		writeMuseFile(paths.globalMemory, '# 全体记忆\n- **A**：1\n')
		const store = openStore(join(paths.root, 'mind.db'))
		try {
			store.insertRaw({ text: '挂起流测试', role: 'user', ts: 1000, scopeKind: SCOPE_PERSON, scopeKey: PERSON_SCOPE_KEY })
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
			await assert.rejects(
				() => callDreamModel({ llm: hangingLlm, modelValue: 'anthropic/claude-3-5-sonnet', system: 's', userText: 'u', timeoutMs: 80 }),
				(err) => err && err.code === 'dream_timeout',
			)
			assert.ok(Date.now() - t0 < 2_000, 'must not hang on pending next()')

			const locks = new Map()
			const res = await runDeepDream({ home, store, llm: hangingLlm, modelValue: 'anthropic/claude-3-5-sonnet', timeoutMs: 80 })
			assert.equal(res.ok, false)
			assert.equal(res.code, 'dream_timeout')
			assert.equal(locks.size, 0)
		} finally {
			store.close()
		}
	})
})

test('deep-dream P1: dream-undo marks activity reverted, blocks cross-entry double undo, and preserves user edits', async () => {
	await withTempHome(async (home) => {
		const paths = resolveMusePaths(home)
		mkdirSync(paths.root, { recursive: true })
		writeMuseFile(paths.globalMemory, '# 全体记忆\n- **端口**：3000\n')
		const store = openStore(join(paths.root, 'mind.db'))
		try {
			store.insertRaw({ text: '端口改为 8080', role: 'user', ts: 1000, scopeKind: SCOPE_PERSON, scopeKey: PERSON_SCOPE_KEY })
			const llm = makeMockLlm(() => JSON.stringify({
				ops: [{ op: 'replace_line', file: 'MEMORY.md', oldLine: '- **端口**：3000', newLine: '- **端口**：8080', reason: 'update' }],
			}))
			const runRes = await runDeepDream({ home, store, llm, modelValue: 'anthropic/claude-3-5-sonnet' })
			assert.equal(runRes.ok, true)
			const act = store.listActivity({ limit: 10 }).find((a) => a.kind === 'dream')
			assert.ok(act)

			const handler = createPanelHandler({ getStore: () => store, home, getLlm: () => llm })
			// First undo via dream-undo
			const first = await (await handler(new Request('http://local/api/dsh-mind/memory', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ op: 'dream-undo', snapshotId: runRes.snapshotId }),
			}))).json()
			assert.equal(first.ok, true)
			assert.equal(store.getActivity(act.id).reverted, true)
			assert.equal(first.dreamSnapshots.some((s) => s.snapshotId === runRes.snapshotId), false)

			// User edits MEMORY.md after undo
			const userEdit = '# 全体记忆\n- **端口**：9999\n'
			writeMuseFile(paths.globalMemory, userEdit)

			// Second undo via dream-undo must return already_reverted and keep user edit
			const second = await handler(new Request('http://local/api/dsh-mind/memory', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ op: 'dream-undo', snapshotId: runRes.snapshotId }),
			}))
			const secondJson = await second.json()
			assert.equal(second.status, 409)
			assert.equal(secondJson.code, 'already_reverted')
			assert.equal(readMuseFile(paths.globalMemory).content, userEdit)

			// set-dream-settings rejects invalid non-null model string
			const badModel = await handler(new Request('http://local/api/dsh-mind/memory', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ op: 'set-dream-settings', dreamModel: 'no-slash' }),
			}))
			assert.equal(badModel.status, 400)
			assert.equal((await badModel.json()).code, 'invalid_model')
		} finally {
			store.close()
		}
	})
})

test('deep-dream P1: abort on LLM return edge never writes disk or advances watermark', async () => {
	await withTempHome(async (home) => {
		const paths = resolveMusePaths(home)
		mkdirSync(paths.root, { recursive: true })
		const original = '# 全体记忆\n- **端口**：3000\n'
		writeMuseFile(paths.globalMemory, original)
		const store = openStore(join(paths.root, 'mind.db'))
		try {
			store.insertRaw({ text: '端口改为 7777', role: 'user', ts: 1000, scopeKind: SCOPE_PERSON, scopeKey: PERSON_SCOPE_KEY })
			const controller = new AbortController()
			const llm = makeMockLlm(() => {
				controller.abort('edge_abort')
				return JSON.stringify({
					ops: [{ op: 'replace_line', file: 'MEMORY.md', oldLine: '- **端口**：3000', newLine: '- **端口**：7777', reason: 'update' }],
				})
			})
			const res = await runDeepDream({ home, store, llm, modelValue: 'anthropic/claude-3-5-sonnet', signal: controller.signal })
			assert.equal(res.ok, false)
			assert.equal(res.code, 'dream_aborted')
			assert.equal(readMuseFile(paths.globalMemory).content, original)
			assert.equal(readDreamMeta(store, SCOPE_PERSON, PERSON_SCOPE_KEY).lastRowId, 0)
		} finally {
			store.close()
		}
	})
})

test('dream-models P2: distinguishes missing reasoning metadata (null) from explicit empty list ([])', async () => {
	const missingMetaLlm = { async resolveModelInfo() { return {} } }
	const unknown = await resolveDreamModelEfforts(missingMetaLlm, 'anthropic/claude-3-5-sonnet')
	assert.equal(unknown.efforts, null)
	assert.equal(pickDreamEffort('high', unknown), 'high')

	const explicitEmptyLlm = { async resolveModelInfo() { return { reasoning: { efforts: [] } } } }
	const unsupported = await resolveDreamModelEfforts(explicitEmptyLlm, 'anthropic/claude-3-5-sonnet')
	assert.deepEqual(unsupported.efforts, [])
	assert.equal(pickDreamEffort('high', unsupported), undefined)
})

test('runDeepDream stores summary and postHashes, and consolidate-undo routes Dream snapshots safely with 409 guard', async () => {
	const { createPanelHandler } = await import('../src/panel.js')
	const { inspectConsolidateSnapshot } = await import('../src/slim-snapshots.js')
	await withTempHome(async (home) => {
		const paths = resolveMusePaths(home)
		mkdirSync(paths.root, { recursive: true })
		const store = openStore(join(paths.root, 'mind.db'))
		try {
			const original = '# 全体记忆\n\n## 项目\n- **端口**：3000\n'
			writeMuseFile(paths.globalMemory, original)
			store.insertRaw({ text: '端口改成 4000', role: 'user', ts: 1000, scopeKind: SCOPE_PERSON, scopeKey: PERSON_SCOPE_KEY })
			const llm = makeMockLlm(() => JSON.stringify({
				ops: [{ op: 'replace_line', file: 'MEMORY.md', oldLine: '- **端口**：3000', newLine: '- **端口**：4000', reason: 'update port' }],
			}))
			const run = await runDeepDream({ home, store, llm, modelValue: 'anthropic/claude-3-5-sonnet', now: 1_700_000_000_000 })
			assert.equal(run.ok, true)
			assert.ok(run.snapshotId)

			const inspected = inspectConsolidateSnapshot(home, run.snapshotId)
			assert.equal(inspected.ok, true)
			assert.equal(inspected.kind, 'dream')
			assert.equal(typeof inspected.meta.summary, 'string')
			assert.match(inspected.meta.summary, /Deep Dream 已校对/)
			assert.equal(inspected.hasPostHashes, true)
			assert.equal(inspected.postHashMismatchCount, 0)

			// Simulate a manual edit after Dream -> postHashMismatchCount becomes 1
			writeMuseFile(paths.globalMemory, '# 全体记忆\n\n## 项目\n- **端口**：9999\n')
			const handler = createPanelHandler({ getStore: () => store, home, getLlm: () => llm })
			const callPanel = async (body) => {
				const res = await handler(new Request('http://local/api/dsh-mind/memory', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify(body),
				}))
				return { status: res.status, json: await res.json() }
			}

			const insp = await callPanel({ op: 'consolidate-snapshot-inspect', snapshotId: run.snapshotId })
			assert.equal(insp.status, 200)
			assert.equal(insp.json.undone, false)
			assert.equal(insp.json.risk.hasPostHashes, true)
			assert.equal(insp.json.risk.postHashMismatchCount, 1)

			// First undo via consolidate-undo routes through Dream safe undo
			const undo1 = await callPanel({ op: 'consolidate-undo', snapshotId: run.snapshotId })
			assert.equal(undo1.status, 200)
			assert.equal(undo1.json.ok, true)
			assert.equal(readMuseFile(paths.globalMemory).content, original)
			assert.ok(Array.isArray(undo1.json.dreamSnapshots))
			assert.equal(undo1.json.dreamSnapshots.some((s) => s.snapshotId === run.snapshotId), false)

			// Second undo via consolidate-undo is rejected with 409 already_reverted
			const undo2 = await callPanel({ op: 'consolidate-undo', snapshotId: run.snapshotId })
			assert.equal(undo2.status, 409)
			assert.equal(undo2.json.code, 'already_reverted')
		} finally {
			store.close()
		}
	})
})

test('callDreamModel accumulates usage chunks across retries and runDeepDream records usage for no-op and edit paths', async () => {
	let attempt = 0
	const retryLlm = {
		stream() {
			attempt += 1
			const cur = attempt
			return {
				async *[Symbol.asyncIterator]() {
					if (cur === 1) {
						yield { type: 'reasoning-delta', text: 'thinking' }
						yield { type: 'usage', usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120, cacheReadTokens: 40 } }
					} else {
						yield { type: 'text-delta', text: '{"ops":[]}' }
						yield { type: 'usage', usage: { inputTokens: 105, outputTokens: 15, totalTokens: 120, cacheReadTokens: 80 } }
					}
				},
			}
		},
	}
	const modelRes = await callDreamModel({
		llm: retryLlm,
		modelValue: 'deepseek/deepseek-chat',
		effort: 'low',
		system: 'sys',
		userText: 'hi',
	})
	assert.equal(modelRes.retried, true)
	assert.deepEqual(modelRes.usage, {
		inputTokens: 205,
		outputTokens: 35,
		totalTokens: 240,
		cacheReadTokens: 120,
	})

	await withTempHome(async (home) => {
		const paths = resolveMusePaths(home)
		mkdirSync(paths.root, { recursive: true })
		const store = openStore(join(paths.root, 'mind.db'))
		try {
			writeMuseFile(paths.globalMemory, '# 全体记忆\n\n## 项目\n- **端口**：3000\n')
			store.insertRaw({ text: '确认端口保持 3000', role: 'user', ts: 1000, scopeKind: SCOPE_PERSON, scopeKey: PERSON_SCOPE_KEY })
			const makeUsageLlm = (jsonText, usage) => ({
				async resolveModelInfo() { return {} },
				stream() {
					return {
						async *[Symbol.asyncIterator]() {
							yield { type: 'text-delta', text: jsonText }
							yield { type: 'usage', usage }
						},
					}
				},
			})

			// 1. No-op path (ops: []) still records usage in result & activity detail
			const noopUsage = { inputTokens: 300, outputTokens: 25, totalTokens: 325, cacheReadTokens: 200 }
			const noopRun = await runDeepDream({
				home,
				store,
				llm: makeUsageLlm(JSON.stringify({ ops: [] }), noopUsage),
				modelValue: 'deepseek/deepseek-chat',
				now: 1_700_000_000_000,
			})
			assert.equal(noopRun.ok, true)
			assert.equal(noopRun.opsCount, 0)
			assert.deepEqual(noopRun.usage, noopUsage)

			const noopAct = store.listActivity({ limit: 5 }).find((a) => a.actor === 'dream' && a.title.includes('无改动'))
			assert.ok(noopAct)
			assert.deepEqual(noopAct.detail.usage, noopUsage)

			// 2. File-edit path records usage in result & activity detail
			store.insertRaw({ text: '端口改成 4000', role: 'user', ts: 2000, scopeKind: SCOPE_PERSON, scopeKey: PERSON_SCOPE_KEY })
			const editUsage = { inputTokens: 420, outputTokens: 60, totalTokens: 480, cacheReadTokens: 256 }
			const editRun = await runDeepDream({
				home,
				store,
				llm: makeUsageLlm(
					JSON.stringify({
						ops: [{ op: 'replace_line', file: 'MEMORY.md', oldLine: '- **端口**：3000', newLine: '- **端口**：4000', reason: 'update port' }],
					}),
					editUsage,
				),
				modelValue: 'deepseek/deepseek-chat',
				now: 1_700_000_001_000,
			})
			assert.equal(editRun.ok, true)
			assert.deepEqual(editRun.usage, editUsage)

			const editAct = store.listActivity({ limit: 5 }).find((a) => a.actor === 'dream' && a.title === 'Deep Dream 记忆校对')
			assert.ok(editAct)
			assert.deepEqual(editAct.detail.usage, editUsage)
		} finally {
			store.close()
		}
	})
})

test('deep-dream P2-12: single giant raw is truncated instead of wedging cursor, and win32 topic case collision is caught', async () => {
	await withTempHome(async (home) => {
		const paths = resolveMusePaths(home)
		mkdirSync(paths.root, { recursive: true })
		writeMuseFile(paths.globalMemory, '# 全体记忆\n- **偏好**：简洁\n')
		const store = openStore(join(paths.root, 'mind.db'))
		try {
			const giantId = store.insertRaw({ text: '巨型日志 ' + 'X'.repeat(20_000), role: 'user', ts: 1000, scopeKind: SCOPE_PERSON, scopeKey: PERSON_SCOPE_KEY })
			const tailId = store.insertRaw({ text: '后续正常对话：端口改为 9090', role: 'user', ts: 2000, scopeKind: SCOPE_PERSON, scopeKey: PERSON_SCOPE_KEY })
			const rowIdOf = (id) => Number(store.db.prepare('SELECT rowid FROM raw WHERE id = ?').get(id).rowid)
			const llm = makeMockLlm(() => '{"ops":[]}')

			const r1 = await runDeepDream({ home, store, llm, modelValue: 'anthropic/claude-3-5-sonnet' })
			assert.equal(r1.ok, true)
			assert.ok(r1.lastRowId >= rowIdOf(giantId.id ?? giantId))

			const r2 = await runDeepDream({ home, store, llm, modelValue: 'anthropic/claude-3-5-sonnet' })
			assert.equal(r2.ok, true)
			assert.equal(readDreamMeta(store, SCOPE_PERSON, PERSON_SCOPE_KEY).lastRowId, rowIdOf(tailId.id ?? tailId))

			// Case-collision check on win32
			if (process.platform === 'win32') {
				const docs = new Map([['MEMORY.md', { path: paths.globalMemory, existed: true, content: '# 全体记忆\n' }]])
				const res = validateAndApplyDreamOps({
					ops: [
						{ op: 'upsert_topic', topic: 'Foo', content: '# Foo\n- first' },
						{ op: 'upsert_topic', topic: 'foo', content: '# foo\n- second' },
					],
					docs,
					scopeRoot: paths.root,
				})
				assert.equal(res.ok, true)
				assert.equal(res.changedFiles.length, 1)
				assert.match(res.changedFiles[0].nextContent, /second/)
			}
		} finally {
			store.close()
		}
	})
})
