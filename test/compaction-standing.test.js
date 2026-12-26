import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { createStandingSnapshotCache } from '../src/session-cache.js'

test('standing snapshot freezes even an empty initial standing block to keep KV-Cache prefix stable', () => {
	const cache = createStandingSnapshotCache()
	const first = cache.resolve('sess-empty', {
		standingText: '',
		globalMemory: '',
		workspaceMemory: '',
		workspaceName: '',
		globalTopics: [],
		workspaceTopics: [],
	})
	assert.equal(first.standing, '')
	assert.equal(first.delta, '')
	assert.equal(first.frozen, true)

	const second = cache.resolve('sess-empty', {
		standingText: '# 全体记忆\n- 称呼：主人',
		globalMemory: '# 全体记忆\n- 称呼：主人',
		workspaceMemory: '',
		workspaceName: '',
		globalTopics: [],
		workspaceTopics: [],
	})
	assert.equal(second.standing, '', 'prefix stays frozen empty until compaction')
	assert.match(second.delta, /称呼：主人/)
	assert.equal(second.changed, true)
})

test('apply() invalidates standing cache on DSH compaction/end and keeps soul:standing idempotent across repeated reads', async () => {
	const home = mkdtempSync(join(tmpdir(), 'memora-compact-'))
	const prevHome = process.env.DSH_HOME
	process.env.DSH_HOME = home
	const disposers = []
	try {
		const { apply } = await import('../index.js')
		const listeners = new Map()
		const sections = new Map()
		const ctx = {
			logger: { warn() {}, info() {} },
			on(event, fn) {
				if (!listeners.has(event)) listeners.set(event, [])
				listeners.get(event).push(fn)
			},
			effect(fn) {
				const dispose = fn()
				if (typeof dispose === 'function') disposers.push(dispose)
			},
			systemPrompt: {
				section(def) {
					sections.set(def.name, def)
					return () => {}
				},
			},
			tools: { register() { return () => {} } },
			get() { return null },
		}
		apply(ctx, {})

		const assemble = listeners.get('system-prompt/assemble')?.[0]
		const onEvent = listeners.get('session/event')?.[0]
		const standingSec = sections.get('soul:standing')
		assert.ok(assemble && onEvent && standingSec)

		const agent = { id: 'a1', session: { id: 's-compact-1', header: { cwd: home } } }
		await assemble({}, { agent }, () => {})
		const read1 = standingSec.text({ agent })
		const read2 = standingSec.text({ agent })
		assert.equal(read1, read2, 'repeated soul:standing reads in one turn must be byte-identical')

		// Mutate global MEMORY.md on disk, then emit DSH real compaction/end event
		const { writeFileSync } = await import('node:fs')
		writeFileSync(join(home, 'mind', 'MEMORY.md'), '# 全体记忆\n\n## 关于你\n- 压缩后新基线\n', 'utf8')
		onEvent(agent.session, { type: 'compaction/end', seq: 10, time: Date.now() })

		await assemble({}, { agent }, () => {})
		const afterCompact = standingSec.text({ agent })
		assert.match(afterCompact, /压缩后新基线/, 'compaction/end must invalidate frozen standing snapshot')
	} finally {
		for (const dispose of disposers.reverse()) dispose()
		if (prevHome === undefined) delete process.env.DSH_HOME
		else process.env.DSH_HOME = prevHome
		rmSync(home, { recursive: true, force: true })
	}
})
