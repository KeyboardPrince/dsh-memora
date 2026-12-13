import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createPanelHandler, PANEL_ROUTE, panelFailureMessage, readPanelSettings, writePanelSettings } from '../src/panel.js'
import { readMuseFile, resolveMusePaths, resolveWorkspaceMemoryLocation, writeMuseFile } from '../src/muse-files.js'
import { recordDocWrite } from '../src/muse-tools.js'
import { openStore, ROLE_USER, SecretRefusedError } from '../src/store.js'

function makeEnv(options = {}) {
	const home = mkdtempSync(join(tmpdir(), 'dsh-mind-panel-'))
	const repo = mkdtempSync(join(tmpdir(), 'dsh-mind-repo-'))
	mkdirSync(join(repo, '.git'), { recursive: true })
	const store = openStore(join(home, 'mind', 'mind.db'))
	const identitySaves = []
	const handler = createPanelHandler({
		getStore: () => store,
		home,
		resolveSessionCwd: () => repo,
		embeddingStatus: () => ({ state: 'ready', reason: null }),
		embedQuery: options.embedQuery,
		onIdentitySaved: () => identitySaves.push(true),
	})
	const get = async (qs = '') => {
		const res = await handler(new Request('http://host' + PANEL_ROUTE + (qs ? '?' + qs : '')))
		return { status: res.status, body: await res.json() }
	}
	const post = async (data) => {
		const res = await handler(
			new Request('http://host' + PANEL_ROUTE, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify(data),
			}),
		)
		return { status: res.status, body: await res.json() }
	}
	/** The raw answer, for the one operation that streams bytes instead of JSON. */
	const postRaw = (data) =>
		handler(
			new Request('http://host' + PANEL_ROUTE, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify(data),
			}),
		)
	return {
		home,
		repo,
		store,
		get,
		post,
		postRaw,
		identitySaves,
		cleanup: () => {
			store.close()
			rmSync(home, { recursive: true, force: true })
			rmSync(repo, { recursive: true, force: true })
		},
	}
}

test('GET returns muse docs, settings, vector state, and raws', async () => {
	const env = makeEnv()
	try {
		const { status, body } = await env.get()
		assert.equal(status, 200)
		assert.equal(body.ok, true)
		assert.equal(body.enabled, true)
		assert.equal(body.vector.ready, true)
		assert.ok(body.muse.identity)
		assert.ok(body.muse.soul)
		assert.ok(body.muse.globalMemory)
	} finally {
		env.cleanup()
	}
})

test('muse-save and muse-delete manage Markdown docs and reject secrets', async () => {
	const env = makeEnv()
	try {
		const saved = await env.post({ op: 'muse-save', file: 'soul', content: '# 核心原则\n简短直接。\n' })
		assert.equal(saved.status, 200)
		assert.match(saved.body.muse.soul.content, /简短直接/)

		const secretDenied = await env.post({
			op: 'muse-save',
			file: 'global',
			content: 'token: sk-test-1234567890abcdef1234567890',
		})
		assert.equal(secretDenied.status, 400)
		assert.equal(secretDenied.body.ok, false)

		const loc = resolveWorkspaceMemoryLocation(env.home, { projectRoot: env.repo })
		writeMuseFile(loc.path, '# 项目记忆\n测试中。\n')
		const del = await env.post({ op: 'muse-delete', scopeKey: loc.scopeKey })
		assert.equal(del.status, 200)
		assert.equal(del.body.ok, true)
		assert.equal(del.body.deleted, true)
		assert.equal(existsSync(loc.path), false)
	} finally {
		env.cleanup()
	}
})

test('raw management: raws=1 listing, forget-raw, undo, restore, cleanup-raws, purge-trash', async () => {
	const env = makeEnv()
	try {
		const id1 = env.store.insertRaw({ text: '发布前必须跑测试', role: ROLE_USER })
		const id2 = env.store.insertRaw({ text: '改吧', role: ROLE_USER })

		const page = await env.get('raws=1&role=user&limit=20')
		assert.equal(page.body.ok, true)
		assert.equal(page.body.raws.length, 2)
		assert.equal(page.body.counts.user, 2)

		const forgot = await env.post({ op: 'forget-raw', id: id1 })
		assert.equal(forgot.body.ok, true)
		assert.ok(forgot.body.undo.handle)

		const undone = await env.post({ op: 'undo-forget', handle: forgot.body.undo.handle })
		assert.equal(undone.body.ok, true)
		assert.deepEqual(undone.body.undo.restored.raws, [id1])

		const cleaned = await env.post({ op: 'cleanup-raws' })
		assert.equal(cleaned.body.ok, true)
		assert.equal(cleaned.body.noiseRemoved, 1)
		assert.equal(env.store.getRaw(id2), null)

		const purged = await env.post({ op: 'purge-trash' })
		assert.equal(purged.body.ok, true)
		assert.equal(purged.body.purged, 1)
		assert.equal(env.store.getRaw(id2, { includeDeleted: true }), null)
	} finally {
		env.cleanup()
	}
})

test('the quotes search fuses the local vector leg when it is ready, and degrades to the keyword page when it is not', async () => {
	const env = makeEnv({ embedQuery: async () => Float32Array.from([1, 0, 0]) })
	try {
		const keywordId = env.store.insertRaw({ text: '把下拉菜单宽度固定成 240px', role: ROLE_USER })
		const semanticId = env.store.insertRaw({ text: '这句跟关键词毫不相干', role: ROLE_USER })
		const assistantId = env.store.insertRaw({ text: '下拉菜单已经改好了', role: 'assistant' })
		env.store.setRawEmbedding(semanticId, [1, 0, 0])

		const hybrid = await env.get('raws=1&q=下拉菜单&role=user&limit=20')
		assert.equal(hybrid.body.ok, true)
		const ids = hybrid.body.rows.map((row) => row.id)
		assert.ok(ids.includes(keywordId), 'the keyword leg still answers')
		assert.ok(ids.includes(semanticId), 'the vector leg adds a quote no keyword would find')
		assert.equal(ids.includes(assistantId), false, 'the role filter is honoured')

		const paged = await env.get('raws=1&q=下拉菜单&role=user&limit=1&offset=1')
		assert.equal(paged.body.rows.length, 1)
		assert.equal(paged.body.offset, 1)

		// The recycle bin and an exact id never pay for a vector.
		const trash = await env.get('raws=1&q=下拉菜单&role=deleted&limit=20')
		assert.equal(trash.body.rows.length, 0)
	} finally {
		env.cleanup()
	}

	const degraded = makeEnv({ embedQuery: async () => null })
	try {
		const keywordId = degraded.store.insertRaw({ text: '把下拉菜单宽度固定成 240px', role: ROLE_USER })
		const semanticId = degraded.store.insertRaw({ text: '这句跟关键词毫不相干', role: ROLE_USER })
		degraded.store.setRawEmbedding(semanticId, [1, 0, 0])
		const page = await degraded.get('raws=1&q=下拉菜单&role=user&limit=20')
		assert.deepEqual(page.body.rows.map((row) => row.id), [keywordId], 'the keyword page answers instead of blocking')
	} finally {
		degraded.cleanup()
	}

	const withoutLeg = makeEnv()
	try {
		const id = withoutLeg.store.insertRaw({ text: '把下拉菜单宽度固定成 240px', role: ROLE_USER })
		const page = await withoutLeg.get('raws=1&q=下拉菜单&role=user&limit=20')
		assert.deepEqual(page.body.rows.map((row) => row.id), [id])
	} finally {
		withoutLeg.cleanup()
	}
})

test('import-json restores an exported document set and refreshes identity', async () => {
	const env = makeEnv()
	try {
		const loc = resolveWorkspaceMemoryLocation(env.home, { projectRoot: env.repo })
		const paths = resolveMusePaths(env.home)
		const data = {
			version: 2,
			documents: {
				identity: '# IDENTITY\n- **Name**: 导入的名字\n',
				soul: '# 核心原则\n导入的原则。\n',
				globalMemory: '# 全体记忆\n导入的全体记忆。\n',
				workspaces: [{ scopeKey: loc.scopeKey, workspaceName: loc.workspaceName, content: '# 本项目记忆\n导入的项目记忆。\n' }],
			},
		}
		const res = await env.post({ op: 'import-json', data })
		assert.equal(res.status, 200)
		assert.deepEqual(res.body.imported, { identity: true, soul: true, globalMemory: true, workspaces: 1 })
		assert.match(readMuseFile(paths.identity).content, /导入的名字/)
		assert.match(readMuseFile(paths.soul).content, /导入的原则/)
		assert.match(readMuseFile(paths.globalMemory).content, /导入的全体记忆/)
		assert.match(readMuseFile(loc.path).content, /导入的项目记忆/)
		assert.equal(env.identitySaves.length, 1, 'identity and soul take effect immediately')
		assert.match(res.body.muse.identity.content, /导入的名字/)
	} finally {
		env.cleanup()
	}
})

test('import-json refuses malformed bodies, traversing scope keys and secrets', async () => {
	const env = makeEnv()
	try {
		const paths = resolveMusePaths(env.home)
		writeMuseFile(paths.identity, '# IDENTITY\n- **Name**: 原来的\n')

		for (const data of [undefined, 'text', [], { documents: [] }, { documents: { workspaces: {} } }]) {
			const bad = await env.post({ op: 'import-json', data })
			assert.equal(bad.status, 400, 'structure is validated: ' + JSON.stringify(data))
			assert.equal(bad.body.ok, false)
		}

		const traversal = await env.post({
			op: 'import-json',
			data: { documents: { workspaces: [{ scopeKey: '../../evil', content: '# 逃逸\n' }] } },
		})
		assert.equal(traversal.status, 400)
		assert.equal(traversal.body.code, 'invalid_scope')
		assert.equal(existsSync(join(env.home, 'evil')), false, 'nothing is written outside workspaces/')
		assert.equal(existsSync(join(env.home, 'mind', 'evil')), false)

		const refused = await env.post({
			op: 'import-json',
			data: { documents: { identity: 'key sk-1234567890abcdefghijklmnop', soul: '# 核心原则\n不该被写入。\n' } },
		})
		assert.equal(refused.status, 400)
		assert.equal(refused.body.code, 'secret_refused')
		assert.equal(refused.body.document, 'IDENTITY.md')
		assert.match(refused.body.error, /密钥/)
		assert.match(readMuseFile(paths.identity).content, /原来的/, 'the refused document is untouched')
		assert.equal(readMuseFile(paths.soul).content.includes('不该被写入'), false, 'the import stops at the refused document')
	} finally {
		env.cleanup()
	}
})

test('a refused secret is reported by its rule label, never as [object Object]', () => {
	const message = panelFailureMessage(new SecretRefusedError({ rule: 'OpenAI / DeepSeek 风格的密钥（sk-…）' }))
	assert.match(message, /识别为「OpenAI \/ DeepSeek 风格的密钥（sk-…）」/)
	assert.equal(message.includes('[object Object]'), false)
})

/** Throwaway directories `backupDatabase` creates under the OS temp folder. */
function backupScratchDirs() {
	return readdirSync(tmpdir()).filter((name) => name.startsWith('dsh-mind-backup-'))
}

test('export-backup streams the database as bytes and leaves nothing on disk', async () => {
	const env = makeEnv()
	const before = backupScratchDirs()
	try {
		const res = await env.postRaw({ op: 'export-backup' })
		assert.equal(res.status, 200)
		assert.equal(res.headers.get('content-type'), 'application/octet-stream')
		const filename = res.headers.get('x-dsh-mind-filename')
		assert.match(filename, /^mind-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.db$/)
		assert.equal(res.headers.get('content-disposition'), 'attachment; filename="' + filename + '"')
		const bytes = Buffer.from(await res.arrayBuffer())
		assert.equal(bytes.subarray(0, 16).toString('latin1'), 'SQLite format 3\0')
		assert.equal(existsSync(join(env.home, 'mind', 'backups')), false, 'no default backup directory is created')
		assert.deepEqual(backupScratchDirs(), before, 'the temporary directory is cleaned up')
	} finally {
		env.cleanup()
	}
})

test('export-backup fails loudly when the VACUUM INTO copy cannot be written', async () => {
	const home = mkdtempSync(join(tmpdir(), 'dsh-mind-panel-backup-'))
	const before = backupScratchDirs()
	const handler = createPanelHandler({
		getStore: () => ({ db: { exec() { throw new Error('disk full') } } }),
		home,
		resolveSessionCwd: () => '',
	})
	try {
		const res = await handler(
			new Request('http://host' + PANEL_ROUTE, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ op: 'export-backup' }),
			}),
		)
		const body = await res.json()
		assert.equal(res.status, 500)
		assert.equal(body.ok, false)
		assert.match(body.error, /数据库备份写入失败/)
		assert.equal(existsSync(join(home, 'mind', 'backups')), false, 'a failed backup never touches the data directory')
		assert.deepEqual(backupScratchDirs(), before, 'no half-written snapshot is left behind')
	} finally {
		rmSync(home, { recursive: true, force: true })
	}
})

test('settings updates and export/backup operations succeed', async () => {
	const env = makeEnv()
	try {
		await env.post({ op: 'set-enabled', enabled: false })
		await env.post({ op: 'set-raw-slim', rawSlim: false })
		await env.post({ op: 'set-raw-keep-days', rawKeepDays: 14 })
		await env.post({ op: 'set-trash-days', trashDays: 7 })
		const settings = readPanelSettings(env.home)
		assert.deepEqual(settings, { enabled: false, rawSlim: false, rawKeepDays: 14, trashDays: 7 })

		writePanelSettings({ enabled: true }, env.home)
		const md = await env.post({ op: 'export-markdown' })
		assert.equal(md.body.ok, true)
		assert.match(md.body.markdown, /IDENTITY\.md/)
		assert.match(md.body.markdown, /SOUL\.md/)

		const js = await env.post({ op: 'export-json' })
		assert.equal(js.body.ok, true)
		assert.equal(js.body.export.version, 2)

		const bak = await env.postRaw({ op: 'export-backup' })
		assert.equal(bak.status, 200)
		assert.equal(Buffer.from(await bak.arrayBuffer()).subarray(0, 15).toString('latin1'), 'SQLite format 3')
	} finally {
		env.cleanup()
	}
})

test('the activity stream keeps only the newest fifty rows', async () => {
	const env = makeEnv()
	try {
		for (let i = 0; i < 60; i += 1) {
			env.store.recordActivity({ actor: 'model', kind: 'doc_write', title: '第 ' + i + ' 条', ts: 1_000 + i })
		}
		const rows = env.store.listActivity({ limit: 50 })
		assert.equal(rows.length, 50, 'the table is pruned on insert, never grown')
		assert.equal(rows[0].title, '第 59 条', 'the newest row is first')
		assert.equal(env.store.listActivity().length, 30, 'the sidebar reads thirty rows by default')
	} finally {
		env.cleanup()
	}
})

test('quick-note appends a Markdown bullet, records it, and a secret becomes a guard entry without the text', async () => {
	const env = makeEnv()
	try {
		const paths = resolveMusePaths(env.home)
		writeMuseFile(paths.globalMemory, '# 全体记忆\n')

		const ok = await env.post({ op: 'quick-note', target: 'global', text: '用 pnpm test' })
		assert.equal(ok.status, 200)
		assert.equal(ok.body.ok, true)
		assert.match(readMuseFile(paths.globalMemory).content, /^- 用 pnpm test$/m)
		const entry = env.store.listActivity({ limit: 1 })[0]
		assert.equal(entry.kind, 'quick_note')
		assert.equal(entry.actor, 'user')
		assert.equal(entry.target, 'global-memory')
		assert.equal(entry.detail.appendText, '- 用 pnpm test')

		const alreadyBullet = await env.post({ op: 'quick-note', target: 'global', text: '* 不要重复加符号' })
		assert.equal(alreadyBullet.status, 200)
		assert.match(readMuseFile(paths.globalMemory).content, /^\* 不要重复加符号$/m)

		const refused = await env.post({ op: 'quick-note', target: 'global', text: 'key sk-1234567890abcdefghijklmnop' })
		assert.equal(refused.status, 400)
		assert.equal(refused.body.code, 'secret_refused')
		const guard = env.store.listActivity({ limit: 1 })[0]
		assert.equal(guard.kind, 'secret_blocked')
		assert.equal(guard.actor, 'guard')
		assert.deepEqual(Object.keys(guard.detail).sort(), ['rule', 'target'])
		assert.equal(JSON.stringify(guard).includes('sk-1234567890abcdefghijklmnop'), false, 'the guard entry never stores the secret')

		const empty = await env.post({ op: 'quick-note', target: 'global', text: '   ' })
		assert.equal(empty.status, 400)
	} finally {
		env.cleanup()
	}
})

test('revert-activity restores a quick note and a partial replace, and refuses a second revert', async () => {
	const env = makeEnv()
	try {
		const paths = resolveMusePaths(env.home)
		writeMuseFile(paths.globalMemory, '# 全体记忆\n\n## 关于你\n喜欢简洁。\n')

		await env.post({ op: 'quick-note', target: 'global', text: '用 pnpm test' })
		const noteId = env.store.listActivity({ limit: 1 })[0].id
		const revertedNote = await env.post({ op: 'revert-activity', id: noteId })
		assert.equal(revertedNote.status, 200)
		assert.equal(readMuseFile(paths.globalMemory).content.includes('用 pnpm test'), false, 'the appended bullet is gone')
		assert.match(readMuseFile(paths.globalMemory).content, /喜欢简洁。/, 'nothing else moved')

		const again = await env.post({ op: 'revert-activity', id: noteId })
		assert.equal(again.status, 400)
		assert.match(again.body.error, /已经撤回/)

		recordDocWrite(env.store, {
			actor: 'model',
			kind: 'doc_write',
			target: 'global-memory',
			title: '记住目标统一用中文',
			subtitle: '局部替换',
			mode: 'replace',
			file: 'MEMORY.md',
			oldText: '喜欢简洁。',
			newText: '喜欢极简。',
		})
		writeMuseFile(paths.globalMemory, '# 全体记忆\n\n## 关于你\n喜欢极简。\n')
		const replaceId = env.store.listActivity({ limit: 1 })[0].id
		const revertedReplace = await env.post({ op: 'revert-activity', id: replaceId })
		assert.equal(revertedReplace.status, 200)
		assert.match(readMuseFile(paths.globalMemory).content, /喜欢简洁。/)

		const unknown = await env.post({ op: 'revert-activity', id: 9999 })
		assert.equal(unknown.status, 400)
		const bad = await env.post({ op: 'revert-activity', id: 'nope' })
		assert.equal(bad.status, 400)
	} finally {
		env.cleanup()
	}
})

test('revert-activity refuses instead of damaging a document that moved on', async () => {
	const env = makeEnv()
	try {
		const paths = resolveMusePaths(env.home)
		writeMuseFile(paths.globalMemory, '# 全体记忆\n')
		await env.post({ op: 'quick-note', target: 'global', text: '用 pnpm test' })
		const id = env.store.listActivity({ limit: 1 })[0].id

		const duplicated = '# 全体记忆\n\n- 用 pnpm test\n\n- 用 pnpm test\n'
		writeMuseFile(paths.globalMemory, duplicated)
		const ambiguous = await env.post({ op: 'revert-activity', id })
		assert.equal(ambiguous.status, 400)
		assert.match(ambiguous.body.error, /多处/)
		assert.equal(readMuseFile(paths.globalMemory).content, duplicated, 'a refused revert never touches the file')

		writeMuseFile(paths.globalMemory, '# 全体记忆\n后来整篇改过了。\n')
		const missing = await env.post({ op: 'revert-activity', id })
		assert.equal(missing.status, 400)
		assert.match(missing.body.error, /找不到/)
		assert.match(readMuseFile(paths.globalMemory).content, /后来整篇改过了/)

		// A whole-document overwrite has no anchor to undo, so it is not offered.
		recordDocWrite(env.store, {
			actor: 'user',
			kind: 'doc_write',
			target: 'global-memory',
			title: '保存了 MEMORY.md',
			subtitle: '整篇覆写',
			mode: 'text',
			file: 'MEMORY.md',
			charCount: 20,
			prevCharCount: 10,
		})
		const overwrite = await env.post({ op: 'revert-activity', id: env.store.listActivity({ limit: 1 })[0].id })
		assert.equal(overwrite.status, 400)
	} finally {
		env.cleanup()
	}
})

test('v3 panel views and ops: topics, inspector, timeline, fact-history, digests, proactiveRecall, consolidate preview', async () => {
	const env = makeEnv()
	try {
		const loc = resolveWorkspaceMemoryLocation(env.home, { projectRoot: env.repo })
		writeMuseFile(loc.path, '# 本项目记忆\n\n## 数据库\n- 数据库：PostgreSQL\n- 数据库：SQLite WAL\n')

		// 1. topic-save, view=topic, secret guard, topic-delete
		const savedTopic = await env.post({
			op: 'topic-save',
			scope: 'global',
			topic: '部署规范',
			content: '# 部署规范\n\n- 蓝绿发布先跑回归测试\n',
		})
		assert.equal(savedTopic.status, 200)
		assert.equal(savedTopic.body.ok, true)
		assert.equal(savedTopic.body.topic.topic, '部署规范')
		assert.ok(savedTopic.body.muse.globalTopics.some((t) => t.topic === '部署规范'))

		const wsTopic = await env.post({
			op: 'topic-save',
			scope: 'workspace',
			scopeKey: loc.scopeKey,
			topic: '架构决策',
			content: '# 架构决策\n\n- 向量索引采用 Float32 连续内存\n',
		})
		assert.equal(wsTopic.status, 200)
		assert.ok(wsTopic.body.muse.workspaceMemory.topics.some((t) => t.topic === '架构决策'))

		const readTopic = await env.get('view=topic&scope=global&topic=' + encodeURIComponent('部署规范'))
		assert.equal(readTopic.status, 200)
		assert.equal(readTopic.body.exists, true)
		assert.match(readTopic.body.content, /蓝绿发布/)

		const secretTopic = await env.post({
			op: 'topic-save',
			scope: 'global',
			topic: 'secret-test',
			content: 'token sk-1234567890abcdefghijklmnop',
		})
		assert.equal(secretTopic.status, 400)
		assert.equal(secretTopic.body.code, 'secret_refused')

		// 2. quick-note with #topic prefix writes directly to topic shard and is revertable
		const qTopic = await env.post({ op: 'quick-note', target: 'global', text: '#部署规范 每次发版附带 changelog' })
		assert.equal(qTopic.status, 200)
		assert.equal(qTopic.body.topic, '部署规范')
		const readAfterQuick = await env.get('view=topic&scope=global&topic=' + encodeURIComponent('部署规范'))
		assert.match(readAfterQuick.body.content, /changelog/)
		const topicActId = env.store.listActivity({ limit: 1 })[0].id
		const revertedTopicQuick = await env.post({ op: 'revert-activity', id: topicActId })
		assert.equal(revertedTopicQuick.status, 200)
		const readAfterRevert = await env.get('view=topic&scope=global&topic=' + encodeURIComponent('部署规范'))
		assert.equal(readAfterRevert.body.content.includes('changelog'), false)

		// 3. view=inspector is lightweight (no raw payload) and carries engine counters + topics
		const insp = await env.get('view=inspector')
		assert.equal(insp.status, 200)
		assert.equal(insp.body.ok, true)
		assert.equal(insp.body.raw, undefined)
		assert.ok(insp.body.engine && insp.body.engine.topics >= 2)
		assert.ok(Array.isArray(insp.body.muse.globalTopics))

		// 4. set-proactive-recall persists cleanly
		const prOff = await env.post({ op: 'set-proactive-recall', proactiveRecall: false })
		assert.equal(prOff.status, 200)
		assert.equal(prOff.body.settings.proactiveRecall, false)
		assert.equal(readPanelSettings(env.home).proactiveRecall, false)

		// 5. fact-upsert, fact-pin, view=timeline, view=fact-history
		const rawSourceId = env.store.insertRaw({ text: '我们决定用 SQLite WAL 替换 PostgreSQL', role: ROLE_USER })
		env.store.upsertFact({
			scopeKind: 'project',
			scopeKey: loc.scopeKey,
			subject: '存储架构',
			predicate: '数据库',
			object: 'PostgreSQL',
			sourceRawIds: [rawSourceId],
			eventTs: 1_700_000_000_000,
		})
		const up = await env.post({
			op: 'fact-upsert',
			scopeKind: 'project',
			scopeKey: loc.scopeKey,
			subject: '存储架构',
			predicate: '数据库',
			object: 'SQLite WAL',
			pinned: true,
		})
		assert.equal(up.status, 200)
		assert.ok(up.body.result.supersededId)
		assert.equal(up.body.history.length, 2)

		const tlActive = await env.get('view=timeline&status=active&scope=all')
		assert.equal(tlActive.status, 200)
		assert.equal(tlActive.body.counts.active, 1)
		assert.equal(tlActive.body.counts.superseded, 1)
		assert.equal(tlActive.body.rows[0].versionCount, 2)
		assert.equal(tlActive.body.rows[0].pinned, true)

		const unpin = await env.post({ op: 'fact-pin', id: up.body.result.id, pinned: false })
		assert.equal(unpin.status, 200)
		assert.equal(unpin.body.fact.pinned, false)

		const hist = await env.get(
			'view=fact-history&subject=' +
				encodeURIComponent('存储架构') +
				'&predicate=' +
				encodeURIComponent('数据库') +
				'&scopeKind=project&scopeKey=' +
				encodeURIComponent(loc.scopeKey),
		)
		assert.equal(hist.status, 200)
		assert.equal(hist.body.history.length, 2)
		assert.equal(hist.body.sourceRaws.length, 1)
		assert.equal(hist.body.sourceRaws[0].id, rawSourceId)

		// 6. view=digests and raws=1&days=...
		env.store.insertToolDigest({
			summary: '修改了 src/db.js，修复了 SQLITE_BUSY',
			entities: ['src/db.js', 'SQLITE_BUSY'],
			scopeKind: 'project',
			scopeKey: loc.scopeKey,
		})
		const digests = await env.get('view=digests&q=SQLITE_BUSY')
		assert.equal(digests.status, 200)
		assert.equal(digests.body.rows.length, 1)
		assert.match(digests.body.rows[0].summary, /src\/db\.js/)

		const oldRawId = env.store.insertRaw({ text: '很久以前的一句话', role: ROLE_USER, ts: Date.now() - 40 * 86_400_000 })
		const recentOnly = await env.get('raws=1&role=user&days=7')
		assert.equal(recentOnly.status, 200)
		assert.equal(recentOnly.body.rows.some((r) => r.id === oldRawId), false)
		assert.equal(recentOnly.body.rows.some((r) => r.id === rawSourceId), true)

		// 7. consolidate dryRun returns retiredPreview without modifying files
		const preview = await env.post({ op: 'consolidate', dryRun: true })
		assert.equal(preview.status, 200)
		assert.equal(preview.body.report.dryRun, true)
		assert.equal(preview.body.report.deduplicated, 1)
		assert.equal(preview.body.report.retiredPreview.length, 1)
		assert.match(preview.body.report.retiredPreview[0].oldLine, /PostgreSQL/)

		// 8. topic-delete removes shard cleanly
		const delTopic = await env.post({ op: 'topic-delete', scope: 'global', topic: '部署规范' })
		assert.equal(delTopic.status, 200)
		assert.equal(delTopic.body.deleted, true)
		assert.equal(delTopic.body.muse.globalTopics.some((t) => t.topic === '部署规范'), false)
	} finally {
		env.cleanup()
	}
})

test('a traversing scopeKey is rejected with 400 and writes nothing outside workspaces/', async () => {
	const env = makeEnv()
	const evil = '../../etc'
	try {
		const saved = await env.post({ op: 'muse-save', file: 'workspace', scopeKey: evil, content: '# 越界\n' })
		assert.equal(saved.status, 400)

		const topicSaved = await env.post({
			op: 'topic-save',
			scope: 'workspace',
			scopeKey: evil,
			topic: '部署规范',
			content: '# 越界\n',
		})
		assert.equal(topicSaved.status, 400)

		const topicDeleted = await env.post({ op: 'topic-delete', scope: 'workspace', scopeKey: evil, topic: '部署规范' })
		assert.equal(topicDeleted.status, 400)

		const viewed = await env.get(
			'view=topic&scope=workspace&scopeKey=' + encodeURIComponent(evil) + '&topic=' + encodeURIComponent('部署规范'),
		)
		assert.equal(viewed.status, 400)

		const workspacesDir = join(env.home, 'mind', 'workspaces')
		if (existsSync(workspacesDir)) {
			for (const name of readdirSync(workspacesDir)) {
				assert.equal(name.includes('..'), false, 'no traversing directory may be created')
				assert.equal(name === 'etc', false, 'no escaped directory may be created')
			}
		}
		assert.equal(existsSync(join(env.home, 'etc')), false)
		assert.equal(existsSync(join(workspacesDir, 'etc')), false)
	} finally {
		env.cleanup()
	}
})

test('import-json preflights the whole package, so a late bad workspace leaves every document untouched', async () => {
	const env = makeEnv()
	try {
		const paths = resolveMusePaths(env.home)
		const loc = resolveWorkspaceMemoryLocation(env.home, { projectRoot: env.repo })
		const identityBefore = '# IDENTITY\n- **Name**: 原来的\n'
		const soulBefore = '# 核心原则\n原来的原则。\n'
		const globalBefore = '# 全体记忆\n原来的全体记忆。\n'
		const projectBefore = '# 本项目记忆\n原来的项目记忆。\n'
		writeMuseFile(paths.identity, identityBefore)
		writeMuseFile(paths.soul, soulBefore)
		writeMuseFile(paths.globalMemory, globalBefore)
		writeMuseFile(loc.path, projectBefore)

		const data = {
			version: 2,
			documents: {
				identity: '# IDENTITY\n- **Name**: 新的\n',
				soul: '# 核心原则\n新的原则。\n',
				globalMemory: '# 全体记忆\n新的全体记忆。\n',
				workspaces: [
					{ scopeKey: loc.scopeKey, workspaceName: loc.workspaceName, content: '# 本项目记忆\n新的项目记忆。\n' },
					{ scopeKey: 'bbbb2222cccc', content: 'token sk-1234567890abcdefghijklmnop' },
				],
			},
		}

		const res = await env.post({ op: 'import-json', data })
		assert.equal(res.status, 400)
		assert.equal(res.body.code, 'secret_refused')
		assert.equal(readMuseFile(paths.identity).content, identityBefore, 'IDENTITY.md is untouched')
		assert.equal(readMuseFile(paths.soul).content, soulBefore, 'SOUL.md is untouched')
		assert.equal(readMuseFile(paths.globalMemory).content, globalBefore, 'MEMORY.md is untouched')
		assert.equal(readMuseFile(loc.path).content, projectBefore, 'the first workspace is untouched')
		assert.equal(env.identitySaves.length, 0, 'a refused import announces no identity refresh')
	} finally {
		env.cleanup()
	}
})


test('the semantic page keeps a load-more signal past the candidate pool and marks the total approximate', async () => {
	const env = makeEnv({ embedQuery: async () => Float32Array.from([1, 0, 0]) })
	try {
		for (let i = 0; i < 65; i += 1) {
			const id = env.store.insertRaw({ text: '第 ' + i + ' 条带向量的原话', role: ROLE_USER })
			env.store.setRawEmbedding(id, [1, 0, 0])
		}

		const first = await env.get('raws=1&q=向量&limit=50&offset=0')
		assert.equal(first.body.ok, true)
		assert.equal(first.body.rows.length, 50)
		assert.equal(first.body.hasMore, true, 'the pool sentinel says more rows exist')
		assert.equal(first.body.approximateTotal, true)

		const second = await env.get('raws=1&q=向量&limit=50&offset=50')
		assert.equal(second.body.rows.length, 15)
		assert.equal(second.body.hasMore, false)
		assert.equal(second.body.approximateTotal, true)
	} finally {
		env.cleanup()
	}
})


test('listRawPage keeps exact substring semantics for every query shape the panel can send', () => {
	const env = makeEnv()
	try {
		const store = env.store
		const seed = (text) => store.insertRaw({ text, role: ROLE_USER })
		const cjk = seed('数据库备份路径统一放到 D 盘冷备目录')
		const rawpage = seed('listRawPage 遇到 SQLITE_BUSY')
		const awp = seed('缩写 awp 也要能搜到')
		const spaced = seed('备份 路径 中间只隔一个空格')
		const fileName = seed('测试文件 panel.test.js 里写了断言')
		const dbName = seed('库文件 mind.db 被占用')
		const winPath = seed('Windows 路径 C:\\Users\\demo\\mind.db 打不开')
		const comma = seed('参数写成 a,b 会报错')
		const colonStar = seed('匹配串 a:b*c 需要转义')
		const wildcard = seed('完成度 100%_收尾')
		const trashed = seed('被删掉的那句 备份路径')
		store.softDeleteRaw(trashed)

		const ids = (query, options = {}) =>
			store
				.listRawPage({ query, limit: 50, ...options })
				.rows.map((row) => row.id)
				.sort()

		assert.deepEqual(ids('备份路径'), [cjk].sort(), 'a plain Chinese word is a substring scan')
		assert.deepEqual(ids('awp'), [rawpage, awp].sort(), 'a fragment inside a word matches that word too')
		assert.deepEqual(ids('备份 路径'), [spaced].sort(), 'several words are matched as one whole string')
		assert.deepEqual(ids('panel.test.js'), [fileName].sort(), 'a file name with dots is literal')
		assert.deepEqual(ids('mind.db'), [dbName, winPath].sort(), 'a bare file name matches every row holding it')
		assert.deepEqual(ids('C:\\Users\\demo\\mind.db'), [winPath].sort(), 'a Windows path is literal')
		assert.deepEqual(ids('a,b'), [comma].sort(), 'a comma is not a separator')
		assert.deepEqual(ids('a:b*c'), [colonStar].sort(), 'a colon and a star are literal')
		assert.deepEqual(ids('100%'), [wildcard].sort(), 'a percent sign is not a wildcard')
		assert.deepEqual(ids('100%_'), [wildcard].sort(), 'an underscore is not a single-character wildcard')
		assert.deepEqual(
			ids('备份路径', { includeDeleted: true }),
			[trashed].sort(),
			'the recycle bin keeps the same substring scan',
		)
	} finally {
		env.cleanup()
	}
})
