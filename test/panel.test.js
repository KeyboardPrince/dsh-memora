import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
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
		onMemoryRetired: options.onMemoryRetired,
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
		const scoped = env.store.insertRaw({ text: '这个项目里的原话', role: ROLE_USER, scopeKind: 'project', scopeKey: 'abc123def456' })

		const page = await env.get('raws=1&role=user&limit=20')
		assert.equal(page.body.ok, true)
		assert.equal(page.body.raws.length, 3)
		assert.equal(page.body.counts.user, 3)
		const scopedRow = page.body.raws.find((row) => row.id === scoped)
		assert.equal(scopedRow.scopeKind, 'project')
		assert.ok(scopedRow.workspaceName, 'the list row carries the project name')
		assert.ok(scopedRow.sessionId !== undefined, 'the list row keeps the session id field')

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

test('the quotes page can paint literal results without the model and fetch semantic-only rows separately', async () => {
	let embedCalls = 0
	const env = makeEnv({
		embedQuery: async () => {
			embedCalls += 1
			return Float32Array.from([1, 0, 0])
		},
	})
	try {
		const keywordId = env.store.insertRaw({
			text: '把下拉菜单宽度固定成 240px',
			role: ROLE_USER,
		})
		const semanticId = env.store.insertRaw({
			text: '这句没有字面关键词但意思相关',
			role: ROLE_USER,
		})
		env.store.setRawEmbedding(semanticId, [1, 0, 0])
		let lexicalCalls = 0
		const searchSegmented = env.store.searchRawSegmented
		env.store.searchRawSegmented = (...args) => {
			lexicalCalls += 1
			return searchSegmented(...args)
		}

		const literal = await env.get('raws=1&q=下拉菜单&role=user&limit=20&semantic=0')
		assert.equal(literal.status, 200)
		assert.equal(embedCalls, 0, 'the first paint never waits for the query embedding')
		assert.equal(literal.body.rows.some((row) => row.id === keywordId), true)
		assert.equal(literal.body.rows.some((row) => row.id === semanticId), false)

		const related = await env.get('raws=1&q=下拉菜单&role=user&limit=20&semanticOnly=1')
		assert.equal(related.status, 200)
		assert.equal(embedCalls, 1, 'only the supplemental request uses the model')
		assert.equal(lexicalCalls, 1, 'the semantic supplement does not repeat the literal FTS query')
		assert.deepEqual(related.body.rows.map((row) => row.id), [semanticId])
		assert.equal(related.body.rows[0].matchKind, 'semantic')
	} finally {
		env.cleanup()
	}
})

test('long quote results carry a match-centered snippet while keeping the complete reader text', async () => {
	const env = makeEnv({ embedQuery: async () => null })
	try {
		const text = '背景说明'.repeat(80) + '这里命中 SQLITE_BUSY 并开始解释处理步骤' + '后续内容'.repeat(40)
		const id = env.store.insertRaw({ text, role: ROLE_USER })
		const page = await env.get('raws=1&q=SQLITE_BUSY&role=user&limit=20&semantic=0')
		const row = page.body.rows.find((item) => item.id === id)
		assert.ok(row)
		assert.equal(row.text, text)
		assert.match(row.snippet, /SQLITE_BUSY/)
		assert.ok(row.snippet.indexOf('SQLITE_BUSY') <= 60, 'the match sits inside the visible start of the snippet: ' + row.snippet)
		assert.ok(row.snippet.length < text.length)
	} finally {
		env.cleanup()
	}
})

test('a digest page inlines linked quotes only for its first row and hydrates other selections on demand', async () => {
	const env = makeEnv()
	try {
		const firstRaw = env.store.insertRaw({ text: '第一轮的原始提问', role: ROLE_USER })
		const secondRaw = env.store.insertRaw({ text: '第二轮的原始提问', role: ROLE_USER })
		env.store.insertToolDigest({
			summary: '先完成的工程摘要',
			ts: 2000,
			sourceRawIds: [firstRaw],
		})
		const secondDigest = env.store.insertToolDigest({
			summary: '后点开的工程摘要',
			ts: 1000,
			sourceRawIds: [secondRaw],
		})

		const page = await env.get('view=digests&limit=20&status=all')
		assert.equal(page.status, 200)
		assert.equal(page.body.rows.length, 2)
		assert.equal(page.body.rows[0].turnRaws.length, 1, 'the selected first row arrives complete')
		assert.equal(Object.prototype.hasOwnProperty.call(page.body.rows[1], 'turnRaws'), false, 'the unselected row carries no expanded turns')

		const detail = await env.get('view=digest-detail&id=' + encodeURIComponent(secondDigest))
		assert.equal(detail.status, 200)
		assert.deepEqual(detail.body.turnRaws.map((row) => row.id), [secondRaw])
	} finally {
		env.cleanup()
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
		assert.deepEqual(settings, { enabled: false, rawSlim: false, rawKeepDays: 14, trashDays: 7, autoConsolidate: true })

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
		assert.equal(hist.body.rawHistory.length, 2)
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
		writeMuseFile(loc.path, '# 本项目记忆\n\n## 数据库\n- 数据库：PostgreSQL\n- 数据库：PostgreSQL\n')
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

test('op consolidate respects explicit scopeKey for a non-active workspace (Screenshot #1/#2 fix)', async () => {
	const env = makeEnv()
	const repoOther = mkdtempSync(join(tmpdir(), 'dsh-chat-polish-'))
	mkdirSync(join(repoOther, '.git'), { recursive: true })
	try {
		const locActive = resolveWorkspaceMemoryLocation(env.home, { projectRoot: env.repo })
		const locOther = resolveWorkspaceMemoryLocation(env.home, { projectRoot: repoOther })
		writeMuseFile(locActive.path, '# 本项目记忆\n\n## 当前状态\n- 状态：保持不动\n')
		writeMuseFile(
			locOther.path,
			'# 本项目记忆\n\n## 技术栈\n- **样式方案**：Tailwind CSS v4\n- **样式方案**：Tailwind CSS v4\n',
		)

		const dry = await env.post({ op: 'consolidate', dryRun: true, scopeKey: locOther.scopeKey })
		assert.equal(dry.status, 200)
		assert.equal(dry.body.report.workspaces.length, 1)
		assert.equal(dry.body.report.workspaces[0].scopeKey, locOther.scopeKey)
		assert.equal(dry.body.report.deduplicated, 1)
		assert.ok(dry.body.report.workspaces[0].charsAfter < dry.body.report.workspaces[0].charsBefore)

		const exec = await env.post({ op: 'consolidate', dryRun: false, scopeKey: locOther.scopeKey })
		assert.equal(exec.status, 200)
		assert.equal(exec.body.report.deduplicated, 1)
		assert.equal((readMuseFile(locOther.path).content.match(/Tailwind CSS v4/g) ?? []).length, 1)
		assert.match(readMuseFile(locOther.path).content, /Tailwind CSS v4/)
		assert.match(readMuseFile(locActive.path).content, /保持不动/)

		const badScope = await env.post({ op: 'consolidate', dryRun: true, scopeKey: '../../evil' })
		assert.equal(badScope.status, 400)
	} finally {
		env.cleanup()
		rmSync(repoOther, { recursive: true, force: true })
	}
})

test('op cleanup-raws removes user acks, assistant chatter/closers, and legacy empty-shell digests (Screenshot #3 fix)', async () => {
	const env = makeEnv()
	try {
		const uAck = env.store.insertRaw({ text: '收到！', role: ROLE_USER })
		const uKeep = env.store.insertRaw({ text: '生产库冷备路径统一放在 D 盘', role: ROLE_USER })
		const aProgress = env.store.insertRaw({ text: '好的，我先检查一下相关文件。', role: 'assistant' })
		const aCloser = env.store.insertRaw({ text: '好，那就等两个 PR 合并即可。有需要再叫我。', role: 'assistant' })
		const aKeep = env.store.insertRaw({ text: '已修复 src/panel.js 中的参数校验。', role: 'assistant' })

		const dShell = env.store.insertToolDigest({ summary: '遇到错误: CodeRunFailedError, EXIT' })
		const dKeep = env.store.insertToolDigest({ summary: '修改文件 src/panel.js | 测试 ✓' })

		const res = await env.post({ op: 'cleanup-raws' })
		assert.equal(res.status, 200)
		assert.equal(res.body.ok, true)
		assert.equal(res.body.rawsCleaned, 3)
		assert.equal(res.body.digestsCleaned, 1)
		assert.equal(res.body.cleaned, 4)
		assert.equal(res.body.removed, 4)

		assert.equal(env.store.getRaw(uAck), null)
		assert.equal(env.store.getRaw(aProgress), null)
		assert.equal(env.store.getRaw(aCloser), null)
		assert.ok(env.store.getRaw(uKeep))
		assert.ok(env.store.getRaw(aKeep))

		const digests = env.store.listToolDigests({ limit: 20 }).rows.map((d) => d.id)
		assert.equal(digests.includes(dShell), false)
		assert.equal(digests.includes(dKeep), true)
	} finally {
		env.cleanup()
	}
})

test('workbench Quotes Search without embedder uses segmented FTS + graph instead of LIKE', async () => {
	const env = makeEnv({ embedQuery: async () => null })
	try {
		const backupRaw = env.store.insertRaw({ text: '数据库备份路径统一放到 D 盘冷备目录', role: ROLE_USER })
		const hop1 = env.store.insertRaw({ text: '在 src/db.js 触发了 SQLITE_BUSY 锁库', role: ROLE_USER })
		const hop2 = env.store.insertRaw({ text: '给 src/db.js 加上 busy_timeout 参数就稳了', role: 'assistant' })

		// Multi-word no-space Chinese query that would fail literal LIKE '%D盘 备份%'
		const segPage = await env.get('raws=1&q=' + encodeURIComponent('D盘 备份') + '&limit=20')
		assert.equal(segPage.status, 200)
		assert.ok(segPage.body.rows.some((r) => r.id === backupRaw), 'segmented FTS finds D盘 备份 without embedder')

		// 2-hop graph expansion surfaces busy_timeout fix even though it has no SQLITE_BUSY literal
		const graphPage = await env.get('raws=1&q=SQLITE_BUSY&limit=20')
		assert.equal(graphPage.status, 200)
		const ids = graphPage.body.rows.map((r) => r.id)
		assert.ok(ids.includes(hop1))
		assert.ok(ids.includes(hop2), '2-hop graph neighbor surfaced in workbench search without embedder')
	} finally {
		env.cleanup()
	}
})

test('muse-save, topic-save, topic-delete, and quick-note immediately sync mem_fact and remove ghost facts', async () => {
	const retiredEvents = []
	const env = makeEnv({ onMemoryRetired: (e) => retiredEvents.push(e) })
	try {
		const loc = resolveWorkspaceMemoryLocation(env.home, { projectRoot: env.repo })

		// 1. muse-save global MEMORY.md syncs facts immediately
		const s1 = await env.post({
			op: 'muse-save',
			file: 'global',
			content: '# 全体记忆\n\n## 关于你\n- **包管理器**：pnpm\n- **测试框架**：vitest\n',
		})
		assert.equal(s1.status, 200)
		assert.equal(env.store.searchFacts({ query: '包管理器 pnpm' }).length, 1)
		assert.equal(env.store.searchFacts({ query: '测试框架 vitest' }).length, 1)

		// Removing a bullet from MEMORY.md retires the ghost fact and fires onMemoryRetired
		const s2 = await env.post({
			op: 'muse-save',
			file: 'global',
			content: '# 全体记忆\n\n## 关于你\n- **包管理器**：pnpm\n',
		})
		assert.equal(s2.status, 200)
		assert.equal(env.store.searchFacts({ query: '测试框架 vitest' }).length, 0, 'ghost fact retired on doc removal')
		assert.ok(retiredEvents.some((e) => Array.isArray(e.factIds) && e.factIds.length > 0))

		// 2. topic-save syncs workspace topic facts; topic-delete removes ghost facts
		const t1 = await env.post({
			op: 'topic-save',
			scope: 'workspace',
			scopeKey: loc.scopeKey,
			topic: 'deploy',
			content: '# 部署规范\n\n- **部署端口**：9090\n',
		})
		assert.equal(t1.status, 200)
		assert.equal(
			env.store.searchFacts({ query: '部署端口 9090', scope: { kind: 'project', key: loc.scopeKey } }).length,
			1,
		)

		const tDel = await env.post({
			op: 'topic-delete',
			scope: 'workspace',
			scopeKey: loc.scopeKey,
			topic: 'deploy',
		})
		assert.equal(tDel.status, 200)
		assert.equal(
			env.store.searchFacts({ query: '部署端口 9090', scope: { kind: 'project', key: loc.scopeKey } }).length,
			0,
			'deleted topic removes ghost facts',
		)

		// 3. quick-note syncs key-value bullet immediately
		const qn = await env.post({ op: 'quick-note', target: 'global', text: '- **日志级别**：debug' })
		assert.equal(qn.status, 200)
		assert.equal(env.store.searchFacts({ query: '日志级别 debug' }).length, 1)
	} finally {
		env.cleanup()
	}
})

test('Phase 1 panel retirement/retract ops and enriched timeline/digests/raws views', async () => {
	const retiredEvents = []
	const env = makeEnv({ onMemoryRetired: (e) => retiredEvents.push(e) })
	const otherRepo = mkdtempSync(join(tmpdir(), 'dsh-other-ws-'))
	mkdirSync(join(otherRepo, '.git'), { recursive: true })
	try {
		const locOther = resolveWorkspaceMemoryLocation(env.home, { projectRoot: otherRepo, workspaceName: 'other-ws' })
		writeMuseFile(locOther.path, '# 本项目记忆 — other-ws\n')

		// Raws retire / unretire + view=raws&status=retired
		const rId = env.store.insertRaw({ text: '旧配置：端口是 3000', role: ROLE_USER, sessionId: 's_dig', seq: 1, ts: 1000 })
		const aId = env.store.insertRaw({ text: '已配置端口 3000', role: 'assistant', sessionId: 's_dig', seq: 2, ts: 1100 })
		const ret = await env.post({ op: 'retire-raw', id: rId })
		assert.equal(ret.status, 200)
		assert.equal(ret.body.retired, true)
		assert.ok(retiredEvents.some((e) => e.rawIds?.includes(rId)))

		const retiredPage = await env.get('view=raws&status=retired')
		assert.equal(retiredPage.status, 200)
		assert.deepEqual(retiredPage.body.rows.map((r) => r.id), [rId])

		const unret = await env.post({ op: 'unretire-raw', id: rId })
		assert.equal(unret.status, 200)
		assert.equal(unret.body.retired, false)

		// GET view=raws forwards real refCount and citingTexts from active mem_fact citations
		env.store.upsertFact({
			scopeKind: 'person',
			scopeKey: '',
			subject: '服务',
			predicate: '旧端口',
			object: '3000',
			sourceRawIds: [rId],
			eventTs: 1500,
		})
		const rawsWithCites = await env.get('view=raws&limit=20')
		assert.equal(rawsWithCites.status, 200)
		const citedRow = rawsWithCites.body.rows.find((r) => r.id === rId)
		assert.ok(citedRow, 'cited raw is present in view=raws')
		assert.ok(citedRow.refCount >= 1, 'refCount must forward active mem_fact citation count')
		assert.ok(Array.isArray(citedRow.citingTexts) && citedRow.citingTexts.length >= 1, 'citingTexts must forward citing fact summaries')

		// Facts retract / restore + view=timeline (grouped + explicit scopeKey + workspaceName)
		const f1 = env.store.upsertFact({
			scopeKind: 'project',
			scopeKey: locOther.scopeKey,
			subject: '服务',
			predicate: '端口',
			object: '3000',
			eventTs: 1000,
		})
		const f2 = env.store.upsertFact({
			scopeKind: 'project',
			scopeKey: locOther.scopeKey,
			subject: '服务',
			predicate: '端口',
			object: '8080',
			eventTs: 2000,
		})
		const tlGrouped = await env.get('view=timeline&status=all&scopeKey=' + encodeURIComponent(locOther.scopeKey))
		assert.equal(tlGrouped.status, 200)
		assert.equal(tlGrouped.body.rows.length, 1, 'status=all groups versions into 1 row')
		assert.equal(tlGrouped.body.rows[0].id, f2.id)
		assert.equal(tlGrouped.body.rows[0].versionCount, 2)
		assert.equal(tlGrouped.body.rows[0].workspaceName, 'other-ws')

		const fRet = await env.post({ op: 'fact-retract', id: f2.id })
		assert.equal(fRet.status, 200)
		assert.equal(fRet.body.fact.active, false)
		assert.ok(retiredEvents.some((e) => e.factIds?.includes(f2.id)))

		// Restoring f1 succeeds since f2 is retracted
		const fRes = await env.post({ op: 'fact-restore', id: f1.id })
		assert.equal(fRes.status, 200)
		assert.equal(fRes.body.fact.active, true)

		// Digests view (scopeKey, workspaceName, turnRaws) + retire/unretire/delete
		const dId = env.store.insertToolDigest({
			sessionId: 's_dig',
			seq: 3,
			ts: 1200,
			scopeKind: 'project',
			scopeKey: locOther.scopeKey,
			summary: '修改了 server.js 配置端口',
			entities: ['server.js'],
			sourceRawIds: [rId, aId],
		})
		const digView = await env.get('view=digests&scope=workspace&scopeKey=' + encodeURIComponent(locOther.scopeKey))
		assert.equal(digView.status, 200)
		assert.equal(digView.body.rows.length, 1)
		assert.equal(digView.body.rows[0].workspaceName, 'other-ws')
		assert.equal(digView.body.rows[0].turnRaws.length, 2)

		assert.equal((await env.post({ op: 'digest-retire', id: dId })).status, 200)
		assert.equal((await env.get('view=digests&status=retired')).body.rows[0].id, dId)
		assert.equal((await env.post({ op: 'digest-unretire', id: dId })).status, 200)
		assert.equal((await env.post({ op: 'digest-delete', id: dId })).status, 200)
		assert.equal((await env.get('view=digests')).body.rows.length, 0)
	} finally {
		env.cleanup()
		rmSync(otherRepo, { recursive: true, force: true })
	}
})

test('fact-retract dryRun lists affected docs without mutating fact or markdown', async () => {
	const env = makeEnv()
	try {
		const docPath = resolveMusePaths(env.home).globalMemory
		const saved = await env.post({
			op: 'muse-save',
			file: 'global',
			content: '# 全体记忆\n\n## 服务\n- **端口**：3000\n- 保留项：不动\n',
		})
		assert.equal(saved.status, 200)
		const fact = env.store.searchFacts({ query: '端口 3000' })[0]
		assert.ok(fact, 'the saved bullet is indexed as a fact')
		const before = readMuseFile(docPath).content

		const dry = await env.post({ op: 'fact-retract', id: fact.id, dryRun: true })
		assert.equal(dry.status, 200)
		assert.equal(dry.body.ok, true)
		assert.equal(dry.body.preview, true)
		assert.equal(dry.body.affectedDocs.length, 1)
		assert.equal(dry.body.affectedDocs[0].path, docPath)
		assert.ok(dry.body.affectedDocs[0].label)
		assert.deepEqual(dry.body.affectedDocs[0].removedBlocks, ['- **端口**：3000'])
		assert.equal(readMuseFile(docPath).content, before, 'dry-run leaves markdown untouched')
		const live = env.store.listFacts({ status: 'all', limit: 200 }).rows.find((row) => row.id === fact.id)
		assert.equal(live.active, true, 'dry-run leaves the fact active')
		assert.equal(env.store.listActivity({ limit: 50 }).some((entry) => entry.kind === 'fact_retract'), false)
	} finally {
		env.cleanup()
	}
})

test('fact-retract with syncDocs=false retracts fact without modifying MEMORY.md', async () => {
	const env = makeEnv()
	try {
		const docPath = resolveMusePaths(env.home).globalMemory
		await env.post({
			op: 'muse-save',
			file: 'global',
			content: '# 全体记忆\n\n## 服务\n- **端口**：3000\n- 保留项：不动\n',
		})
		const fact = env.store.searchFacts({ query: '端口 3000' })[0]
		assert.ok(fact)
		const before = readMuseFile(docPath).content
		const res = await env.post({ op: 'fact-retract', id: fact.id, syncDocs: false })
		assert.equal(res.status, 200)
		assert.equal(res.body.docSynced, false)
		assert.equal(readMuseFile(docPath).content, before, 'the document keeps its bullet')
		const live = env.store.listFacts({ status: 'all', limit: 200 }).rows.find((row) => row.id === fact.id)
		assert.equal(live.active, false, 'the timeline fact is still retracted')
	} finally {
		env.cleanup()
	}
})

test('fact-retract with syncDocs=true removes bullet and fact-restore restores it idempotently even after manual edits', async () => {
	const env = makeEnv()
	try {
		const docPath = resolveMusePaths(env.home).globalMemory
		await env.post({
			op: 'muse-save',
			file: 'global',
			content: '# 全体记忆\n\n## 服务\n- **端口**：3000\n- 保留项：不动\n',
		})
		const fact = env.store.searchFacts({ query: '端口 3000' })[0]
		assert.ok(fact)

		const retracted = await env.post({ op: 'fact-retract', id: fact.id, syncDocs: true })
		assert.equal(retracted.status, 200)
		assert.equal(retracted.body.docSynced, true)
		assert.equal(retracted.body.affectedDocs.length, 1)
		let afterRetract = readMuseFile(docPath).content
		assert.equal(afterRetract.includes('- **端口**：3000'), false)
		assert.match(afterRetract, /保留项：不动/)

		writeMuseFile(docPath, afterRetract + '\n- 手动补充：别覆盖这一行\n')
		const restored = await env.post({ op: 'fact-restore', id: fact.id, restoreDocs: true })
		assert.equal(restored.status, 200)
		assert.equal(restored.body.docRestored, true)
		assert.equal(restored.body.restoredDocs.length, 1)
		let afterRestore = readMuseFile(docPath).content
		assert.match(afterRestore, /手动补充：别覆盖这一行/, 'manual edits survive restore')
		assert.match(afterRestore, /保留项：不动/)
		assert.equal(afterRestore.split('- **端口**：3000').length - 1, 1, 'the removed bullet returns once')

		const secondRestore = await env.post({ op: 'fact-restore', id: fact.id, restoreDocs: true })
		assert.equal(secondRestore.status, 200)
		assert.equal(secondRestore.body.docRestored, false)
		assert.equal(readMuseFile(docPath).content, afterRestore)

		// A later retract followed by a manual re-add must not create a duplicate on restore.
		const retractedAgain = await env.post({ op: 'fact-retract', id: fact.id, syncDocs: true })
		assert.equal(retractedAgain.status, 200)
		const afterRetractAgain = readMuseFile(docPath).content
		writeMuseFile(docPath, afterRetractAgain + '- **端口**：3000\n')
		const restoredAgain = await env.post({ op: 'fact-restore', id: fact.id, restoreDocs: true })
		assert.equal(restoredAgain.status, 200)
		assert.equal(restoredAgain.body.docRestored, false)
		assert.equal(readMuseFile(docPath).content.split('- **端口**：3000').length - 1, 1)
	} finally {
		env.cleanup()
	}
})

test('quick-note returns activityId and targetKey that can be immediately reverted via revert-activity', async () => {
	const env = makeEnv()
	try {
		const paths = resolveMusePaths(env.home)
		const wsLoc = resolveWorkspaceMemoryLocation(env.home, { projectRoot: env.repo })
		writeMuseFile(paths.globalMemory, '# 全体记忆\n')
		writeMuseFile(wsLoc.path, '# 本项目记忆\n')
		const globalResult = await env.post({ op: 'quick-note', target: 'global', text: '- **速记验证**：稍后撤回' })
		assert.equal(globalResult.status, 200)
		assert.equal(globalResult.body.ok, true)
		assert.equal(globalResult.body.target, 'global')
		assert.equal(globalResult.body.targetKey, 'global-memory')
		assert.ok(Number.isInteger(globalResult.body.activityId))
		const globalEntry = env.store.getActivity(globalResult.body.activityId)
		assert.ok(globalEntry)
		assert.equal(globalEntry.kind, 'quick_note')
		assert.equal(globalEntry.reverted, false)
		assert.match(readMuseFile(paths.globalMemory).content, /速记验证/)
		const revertedGlobal = await env.post({ op: 'revert-activity', id: globalResult.body.activityId })
		assert.equal(revertedGlobal.status, 200)
		assert.equal(revertedGlobal.body.ok, true)
		assert.equal(readMuseFile(paths.globalMemory).content.includes('速记验证'), false)

		const workspaceResult = await env.post({ op: 'quick-note', target: 'workspace', text: '只属于这个项目的速记', cwd: env.repo })
		assert.equal(workspaceResult.status, 200)
		assert.equal(workspaceResult.body.target, 'workspace')
		assert.equal(workspaceResult.body.targetKey, 'ws:' + wsLoc.scopeKey)
		assert.ok(Number.isInteger(workspaceResult.body.activityId))
		assert.match(readMuseFile(wsLoc.path).content, /只属于这个项目的速记/)
		const revertedWorkspace = await env.post({ op: 'revert-activity', id: workspaceResult.body.activityId })
		assert.equal(revertedWorkspace.status, 200)
		assert.equal(readMuseFile(wsLoc.path).content.includes('只属于这个项目的速记'), false)
	} finally {
		env.cleanup()
	}
})

test('maintenance-run respects autoConsolidate=false and keeps MEMORY.md unchanged', async () => {
	const env = makeEnv()
	try {
		const paths = resolveMusePaths(env.home)
		const lines = []
		for (let i = 0; i < 45; i += 1) {
			lines.push('- 2026-01-01 历史条目 ' + i + '：这是一段用于触发自动拆片的较长背景说明内容，编号 ' + i + '，确保超过常驻字数预算阈值。')
		}
		const initialMd = '# 全体记忆\n\n## 关于你\n- 称呼：主人\n\n## 跨项目记忆\n' + lines.join('\n') + '\n'
		writeMuseFile(paths.globalMemory, initialMd)
		writePanelSettings({ autoConsolidate: false, aiSlimDays: 90, trashDays: 60 }, env.home)

		const { status, body } = await env.post({ op: 'maintenance-run' })
		assert.equal(status, 200)
		assert.equal(body.ok, true)
		assert.equal(body.report.autoConsolidated, null)
		assert.equal(readMuseFile(paths.globalMemory).content, initialMd, 'autoConsolidate=false must leave MEMORY.md untouched')
	} finally {
		env.cleanup()
	}
})

test('maintenance-run fails safe when panel-settings.json is corrupt', async () => {
	const env = makeEnv()
	try {
		const paths = resolveMusePaths(env.home)
		const lines = []
		for (let i = 0; i < 45; i += 1) {
			lines.push('- 2026-01-01 损坏设置条目 ' + i + '：这是一段用于触发自动拆片的较长背景说明内容，编号 ' + i + '，确保超过常驻字数预算阈值。')
		}
		const initialMd = '# 全体记忆\n\n## 关于你\n- 称呼：主人\n\n## 跨项目记忆\n' + lines.join('\n') + '\n'
		writeMuseFile(paths.globalMemory, initialMd)
		writeFileSync(join(env.home, 'mind', 'panel-settings.json'), '{ not json', 'utf8')

		const { status, body } = await env.post({ op: 'maintenance-run' })
		assert.equal(status, 200)
		assert.equal(body.ok, true)
		assert.equal(body.report.autoConsolidated, null)
		assert.equal(readMuseFile(paths.globalMemory).content, initialMd, 'corrupt settings must not rewrite MEMORY.md')
	} finally {
		env.cleanup()
	}
})

test('import-archive returns HTTP 413 when the compressed archive exceeds the size limit', async () => {
	const env = makeEnv()
	try {
		// 90 MiB of base64 decodes to 67.5 MiB, just past the 64 MiB compressed cap.
		const oversized = 'A'.repeat(90 * 1024 * 1024)
		const { status, body } = await env.post({ op: 'import-archive', archiveBase64: oversized })
		assert.equal(status, 413)
		assert.equal(body.ok, false)
		assert.equal(body.code, 'archive_too_large')
	} finally {
		env.cleanup()
	}
})
