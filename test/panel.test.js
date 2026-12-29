import { compareCold, consolidateMemory, extractBlockDateMs, parseSectionBlocks } from '../src/consolidate.js'
import { openDatabase } from '../src/db.js'
import { BUDGET_REMINDER_RATIO, computeHealthReminders, syncDocumentLedger } from '../src/maintenance.js'
import { readMuseFile, resetMuseFileCache, resolveMusePaths, resolveTopicLocation, resolveWorkspaceMemoryLocation, writeMuseFile } from '../src/muse-files.js'
import { recordDocWrite } from '../src/muse-tools.js'
import { PANEL_ROUTE, createPanelHandler, panelFailureMessage, readPanelSettings, writePanelSettings } from '../src/panel.js'
import { scopeKeyForPath } from '../src/scope.js'
import { ROLE_USER, SecretRefusedError, openStore } from '../src/store.js'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'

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

test('muse-save accepts every document key the workbench can send', async () => {
	const env = makeEnv()
	try {
		const cases = [
			['identity', 'identity'],
			['soul', 'soul'],
			['global-memory', 'global-memory'],
			['global', 'global-memory'],
			['memory', 'global-memory'],
			['memory.md', 'global-memory'],
		]
		for (const [file, target] of cases) {
			const saved = await env.post({ op: 'muse-save', file, content: '# 文档\n内容：' + file + '\n' })
			assert.equal(saved.status, 200, 'the route saves ' + file + ' -> ' + String(saved.body.error))
			assert.equal(saved.body.ok, true, 'the route accepts the key ' + file)
		}
		assert.match(readFileSync(resolveMusePaths(env.home).globalMemory, 'utf8'), /内容：memory\.md/, 'every global key writes the global document')
		const targets = env.store.db
			.prepare("SELECT target FROM activity WHERE kind = 'doc_write' ORDER BY id ASC")
			.all()
			.map((row) => row.target)
		assert.deepEqual(
			targets,
			cases.map((item) => item[1]),
			'each key lands on its own activity target',
		)
		const unknown = await env.post({ op: 'muse-save', file: 'settings', content: 'x' })
		assert.equal(unknown.status, 400)
		assert.equal(unknown.body.ok, false, 'an unknown key still fails loudly')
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
		assert.equal(settings.enabled, false)
		assert.equal(settings.rawSlim, false)
		assert.equal(settings.rawKeepDays, 14)
		assert.equal(settings.trashDays, 7)
		assert.equal(settings.autoConsolidate, true)
		assert.equal(settings.autoRecord, true)
		assert.equal(settings.recallPreset, 'balanced')
		assert.equal((await env.post({ op: 'set-auto-record', autoRecord: false })).body.autoRecord, false)
		assert.equal((await env.post({ op: 'set-recall-preset', recallPreset: 'active' })).body.settings.recallPreset, 'active')
		assert.equal((await env.post({ op: 'set-recall-preset', recallPreset: 'bogus' })).body.ok, false)
		await env.post({ op: 'mute-recall-ref', ref: 'fact:f1' })
		await env.post({ op: 'mute-recall-ref', ref: 'fact:f1' })
		await env.post({ op: 'mute-recall-ref', ref: 'topic:global:deploy' })
		assert.deepEqual(readPanelSettings(env.home).recallMutedRefs, ['fact:f1', 'topic:global:deploy'])
		assert.deepEqual((await env.post({ op: 'clear-recall-mutes' })).body.settings.recallMutedRefs, [])
		const merged = await env.post({ op: 'set-auto-consolidate', autoConsolidate: false })
		assert.equal(merged.body.settings.autoConsolidate, false)
		assert.equal(merged.body.settings.idleMaintenance, false)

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

test('op cleanup-raws removes user acks and legacy empty-shell digests while leaving assistant rows untouched', async () => {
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
		assert.equal(res.body.rawsCleaned, 1)
		assert.equal(res.body.digestsCleaned, 1)
		assert.equal(res.body.cleaned, 2)
		assert.equal(res.body.removed, 2)

		assert.equal(env.store.getRaw(uAck), null)
		assert.ok(env.store.getRaw(aProgress))
		assert.ok(env.store.getRaw(aCloser))
		assert.ok(env.store.getRaw(uKeep))
		assert.ok(env.store.getRaw(aKeep))

		const digests = env.store.listToolDigests({ limit: 20 }).rows.map((d) => d.id)
		assert.equal(digests.includes(dShell), false)
		assert.equal(digests.includes(dKeep), true)
	} finally {
		env.cleanup()
	}
})

test('panel raw-detail and includeDetail touch raw usage only on exact detailId match, never on fallback row 0', async () => {
	const env = makeEnv()
	try {
		const r1 = env.store.insertRaw({ text: '第一条需要保留的长原话记录说明。', role: ROLE_USER, ts: 1000 })
		const r2 = env.store.insertRaw({ text: '第二条需要保留的长原话记录说明。', role: ROLE_USER, ts: 2000 })

		// Fallback to compactRows[0] when detailId is missing or mismatched must NOT touch row 0.
		await env.get('raws=1&paged=1&includeDetail=1&limit=10')
		assert.equal(env.store.getRaw(r2).useCount, 0)
		await env.get('raws=1&paged=1&includeDetail=1&detailId=non-existent&limit=10')
		assert.equal(env.store.getRaw(r2).useCount, 0)

		// Exact detailId match touches only that row.
		await env.get('raws=1&paged=1&includeDetail=1&detailId=' + encodeURIComponent(r1) + '&limit=10')
		assert.equal(env.store.getRaw(r1).useCount, 1)
		assert.equal(env.store.getRaw(r2).useCount, 0)

		// Explicit raw-detail view touches live row.
		await env.get('view=raw-detail&id=' + encodeURIComponent(r2))
		assert.equal(env.store.getRaw(r2).useCount, 1)
	} finally {
		env.cleanup()
	}
})

test('workbench Quotes Search without embedder uses segmented FTS instead of LIKE', async () => {
	const env = makeEnv({ embedQuery: async () => null })
	try {
		const backupRaw = env.store.insertRaw({ text: '数据库备份路径统一放到 D 盘冷备目录', role: ROLE_USER })
		const hop1 = env.store.insertRaw({ text: '在 src/db.js 触发了 SQLITE_BUSY 锁库', role: ROLE_USER })
		env.store.insertRaw({ text: '给 src/db.js 加上 busy_timeout 参数就稳了', role: 'assistant' })

		// Multi-word no-space Chinese query that would fail literal LIKE '%D盘 备份%'
		const segPage = await env.get('raws=1&q=' + encodeURIComponent('D盘 备份') + '&limit=20')
		assert.equal(segPage.status, 200)
		assert.ok(segPage.body.rows.some((r) => r.id === backupRaw), 'segmented FTS finds D盘 备份 without embedder')

		// Exact identifier search still hits literal row without graph expansion
		const literalPage = await env.get('raws=1&q=SQLITE_BUSY&limit=20')
		assert.equal(literalPage.status, 200)
		assert.ok(literalPage.body.rows.map((r) => r.id).includes(hop1))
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

test('fact-restore reinserts the bullet back under its original ## section instead of appending to document tail', async () => {
	const env = makeEnv()
	try {
		const docPath = resolveMusePaths(env.home).globalMemory
		await env.post({
			op: 'muse-save',
			file: 'global',
			content: '# 全体记忆\n\n## 服务\n- **端口**：3000\n- **保留**：A\n\n## 偏好\n- **颜色**：蓝\n',
		})
		const fact = env.store.searchFacts({ query: '端口 3000' })[0]
		assert.ok(fact)

		const retracted = await env.post({ op: 'fact-retract', id: fact.id, syncDocs: true })
		assert.equal(retracted.status, 200)
		assert.equal(readMuseFile(docPath).content.includes('- **端口**：3000'), false)

		const restored = await env.post({ op: 'fact-restore', id: fact.id, restoreDocs: true })
		assert.equal(restored.status, 200)
		assert.equal(restored.body.docRestored, true)
		const text = readMuseFile(docPath).content
		assert.ok(text.indexOf('## 服务') >= 0)
		assert.ok(text.indexOf('- **端口**：3000') > text.indexOf('## 服务'))
		assert.ok(text.indexOf('- **端口**：3000') < text.indexOf('## 偏好'))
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

// --- merged from phase3-ops.test.js ---
function makePhase3Env(options = {}) {
	const home = mkdtempSync(join(tmpdir(), 'dsh-phase3-ops-'))
	const repo = mkdtempSync(join(tmpdir(), 'dsh-phase3-repo-'))
	mkdirSync(join(repo, '.git'), { recursive: true })
	const store = openStore(join(home, 'mind', 'mind.db'))
	const modes = new Map()
	let lastMode = null
	const handler = createPanelHandler({
		getStore: () => store,
		home,
		resolveSessionCwd: () => repo,
		embeddingStatus: () => ({ state: 'unavailable', reason: null }),
		embedPassages: options.embedPassages,
		getSessionMode: (id) => modes.get(id) || 'normal',
		setSessionMode: (id, mode) => { lastMode = mode; if (mode === 'normal') modes.delete(id); else modes.set(id, mode); return mode },
		getSessionRecall: options.getSessionRecall,
	})
	const get = async (qs = '') => {
		const res = await handler(new Request('http://host' + PANEL_ROUTE + (qs ? '?' + qs : '')))
		return { status: res.status, body: await res.json() }
	}
	const post = async (data) => {
		const res = await handler(new Request('http://host' + PANEL_ROUTE, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) }))
		return { status: res.status, body: await res.json() }
	}
	return { home, repo, store, get, post, modes, getLastMode: () => lastMode, cleanup: () => { store.close(); rmSync(home, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }) } }
}

test('consolidate preview exposes radar/items/snapshots; apply creates undoable snapshot and restores exact bytes', async () => {
	const env = makePhase3Env()
	try {
		const paths = resolveMusePaths(env.home)
		const original = '# MEMORY.md\n\n## 当前状态\n- **部署端口**：8787\n- **部署端口**：8787\n- 注意：先备份\n- 注意：先备份\n'
		writeMuseFile(paths.globalMemory, original)
		resetMuseFileCache()
		const preview = await env.post({ op: 'consolidate', dryRun: true })
		assert.equal(preview.status, 200)
		assert.equal(preview.body.ok, true)
		const report = preview.body.report
		assert.ok(Array.isArray(report.items))
		assert.ok(report.items.some((it) => it.kind === 'duplicate'))
		assert.ok(report.items.some((it) => it.kind === 'duplicate' && it.protected === true) === false)
		assert.equal(readFileSync(paths.globalMemory, 'utf8'), original, 'preview never edits docs')
		assert.deepEqual(preview.body.snapshots, [])
		const selected = report.items.filter((it) => it.kind === 'duplicate' && it.protected !== true).map((it) => it.id)
		assert.ok(selected.length >= 1)
		const applied = await env.post({ op: 'consolidate', dryRun: false, selectedIds: selected })
		assert.equal(applied.body.ok, true)
		assert.ok(applied.body.report.snapshotId)
		const after = readFileSync(paths.globalMemory, 'utf8')
		assert.match(after, /先备份/, 'protected 注意 items stay')
		assert.equal((after.match(/部署端口/g) || []).length, 1, 'selected duplicate retired')
		assert.ok(applied.body.snapshots.length >= 1)
		const undone = await env.post({ op: 'consolidate-undo', snapshotId: applied.body.report.snapshotId })
		assert.equal(undone.body.ok, true)
		assert.equal(readFileSync(paths.globalMemory, 'utf8'), original, 'undo restores byte-identical original')
		// unknown snapshot fails cleanly.
		const bad = await env.post({ op: 'consolidate-undo', snapshotId: '../evil' })
		assert.equal(bad.body.ok, false)
	} finally {
		env.cleanup()
	}
})

test('consolidate semantic radar receives injected local embeddings and flags paraphrase duplicates', async () => {
	let called = 0
	const vec = (text) => {
		// Paraphrases share direction; unrelated lies on another axis.
		return /数据库|SQLite|存储引擎|数据仓库/.test(text) ? [1, 0, 0, 0] : [0, 1, 0, 0]
	}
	const env = makePhase3Env({ embedPassages: async (texts) => { called += 1; return texts.map(vec) } })
	try {
		const paths = resolveMusePaths(env.home)
		writeMuseFile(paths.globalMemory, '# MEMORY.md\n\n## 当前状态\n- 底层数据库用的是 SQLite\n- 数据仓库选定了 SQLite\n- 今天天气晴朗\n')
		resetMuseFileCache()
		const res = await env.post({ op: 'consolidate', dryRun: true })
		assert.equal(res.status, 200)
		assert.ok(called >= 1, 'semantic embedder was invoked during preview')
		assert.ok(res.body.report.dryRun)
		assert.ok(Array.isArray(res.body.report.radar))
	} finally {
		env.cleanup()
	}
})

test('panel exposes session mode/recall, switches modes, promotes a raw quote, and runs maintenance/cleanup ops', async () => {
	const recalledItems = [{ ref: 'raw:r_test', kind: 'raw', id: 'r_test', line: '想起的旧事', ts: 123 }]
	const env = makePhase3Env({ getSessionRecall: () => recalledItems })
	try {
		const id = env.store.insertRaw({ text: '生产库冷备路径统一放在 D 盘', role: ROLE_USER })
		const insp = await env.get('view=inspector&sessionId=sess-1')
		assert.equal(insp.status, 200)
		assert.equal(insp.body.sessionMode, 'normal')
		assert.equal(insp.body.recalled.length, 1)
		assert.ok(Array.isArray(insp.body.reminders))
		assert.ok(insp.body.health && insp.body.health.storage)
		const setMode = await env.post({ op: 'set-session-mode', sessionId: 'sess-1', mode: 'paused' })
		assert.equal(setMode.body.ok, true)
		assert.equal(setMode.body.mode, 'paused')
		assert.equal(env.modes.get('sess-1'), 'paused')
		assert.equal((await env.post({ op: 'set-session-mode', sessionId: 'sess-1', mode: 'bogus' })).body.mode, 'normal')
		assert.equal((await env.post({ op: 'set-session-mode', sessionId: 'sess-1', mode: 'read-only' })).body.mode, 'read-only')
		assert.equal((await env.post({ op: 'set-session-mode', sessionId: 'sess-1', mode: 'no-recall' })).body.mode, 'no-recall')

		// promote raw to global memory doc
		const promoted = await env.post({ op: 'promote-raw', rawId: id, target: 'global' })
		assert.equal(promoted.body.ok, true)
		const paths = resolveMusePaths(env.home)
		assert.match(readFileSync(paths.globalMemory, 'utf8'), /冷备路径统一放在 D 盘/)
		// promote raw to timeline fact with source citation
		const factPromoted = await env.post({ op: 'promote-raw', rawId: id, target: 'timeline', subject: '备份', predicate: '冷备路径' })
		assert.equal(factPromoted.body.ok, true)
		assert.ok(factPromoted.body.fact?.id)
		const facts = env.store.listFacts({ status: 'active', limit: 20 })
		const f = facts.rows.find((r) => r.subject === '备份')
		assert.equal(f.object, '生产库冷备路径统一放在 D 盘')
		assert.deepEqual(f.sourceRawIds, [id])

		// maintenance run is read-only wrt docs
		const before = readFileSync(paths.globalMemory, 'utf8')
		const maint = await env.post({ op: 'maintenance-run' })
		assert.equal(maint.body.ok, true)
		assert.ok(maint.body.report && maint.body.report.documentsTouched === 0)
		assert.equal(readFileSync(paths.globalMemory, 'utf8'), before)

		// settings ops
		assert.equal((await env.post({ op: 'set-idle-maintenance', idleMaintenance: false })).body.settings.idleMaintenance, false)
		assert.equal(readPanelSettings(env.home).idleMaintenance, false)
		const ai = await env.post({ op: 'set-ai-slim-days', aiSlimDays: 45 })
		assert.equal(ai.body.settings.aiSlimDays, 45)
		assert.equal((await env.post({ op: 'set-ai-slim-days', aiSlimDays: 0 })).body.ok, false)
		// cleanup legacy tables dry-run is available
		const cleanup = await env.post({ op: 'cleanup-legacy-tables', dryRun: true })
		assert.equal(cleanup.body.ok, true)
		assert.ok(Array.isArray(cleanup.body.willRemove))
	} finally {
		env.cleanup()
	}
})

test('panel cleanup-raws uses 30-day AI-only skeleton policy and never deletes old user raws', async () => {
	const env = makePhase3Env()
	try {
		const now = Date.now()
		const oldUser = env.store.insertRaw({ text: '很久以前用户说的重要原话', role: ROLE_USER, ts: now - 90 * 86400000 })
		const oldAssistantShort = env.store.insertRaw({ text: '短回复', role: 'assistant', ts: now - 90 * 86400000 })
		const res = await env.post({ op: 'cleanup-raws' })
		assert.equal(res.body.ok, true)
		assert.ok(env.store.getRaw(oldUser), 'user raw is permanent')
		assert.ok(env.store.getRaw(oldAssistantShort), 'short assistant reply stays')
	} finally {
		env.cleanup()
	}
})

test('fact-upsert writeDoc appends a long-term conclusion to the memory doc and updates in place on revision', async () => {
	const env = makePhase3Env()
	try {
		const paths = resolveMusePaths(env.home)
		writeMuseFile(paths.globalMemory, '# MEMORY.md\n\n## 当前状态\n- **已有条目**：旧值\n')
		resetMuseFileCache()
		const first = await env.post({ op: 'fact-upsert', subject: '当前状态', predicate: '部署端口', object: '8787', writeDoc: true })
		assert.equal(first.body.ok, true)
		assert.equal(first.body.docWrite.ok, true)
		let doc = readFileSync(paths.globalMemory, 'utf8')
		assert.match(doc, /- \*\*部署端口\*\*：8787/)
		const second = await env.post({ op: 'fact-upsert', subject: '当前状态', predicate: '部署端口', object: '9090', writeDoc: true })
		assert.equal(second.body.ok, true)
		assert.equal(second.body.docWrite.updated, true)
		doc = readFileSync(paths.globalMemory, 'utf8')
		assert.match(doc, /- \*\*部署端口\*\*：9090/)
		assert.equal((doc.match(/\*\*部署端口\*\*/g) || []).length, 1, 'revision updates the same doc line instead of duplicating')
		assert.equal(second.body.docWrite.ok, true)
	} finally {
		env.cleanup()
	}
})

test('fact-retract also removes the matching bullet from the memory document so it cannot resurrect', async () => {
	const env = makePhase3Env()
	try {
		const paths = resolveMusePaths(env.home)
		writeMuseFile(paths.globalMemory, '# MEMORY.md\n\n## 当前状态\n- **部署端口**：8787\n- **保留项**：不要动\n')
		resetMuseFileCache()
		const created = await env.post({ op: 'fact-upsert', subject: '当前状态', predicate: '部署端口', object: '8787' })
		assert.equal(created.body.ok, true)
		const id = created.body.result.id
		const retracted = await env.post({ op: 'fact-retract', id })
		assert.equal(retracted.body.ok, true)
		assert.equal(retracted.body.docSynced, true)
		const doc = readFileSync(paths.globalMemory, 'utf8')
		assert.equal(doc.includes('部署端口'), false, 'obsolete bullet removed from doc')
		assert.match(doc, /保留项/, 'other bullets untouched')
		// restore only brings the fact back; no secret/resurrection side effects.
		const restored = await env.post({ op: 'fact-restore', id })
		assert.equal(restored.body.ok, true)
	} finally {
		env.cleanup()
	}
})

// --- merged from audit-fixes.test.js ---
function makeAuditEnv(options = {}) {
	const home = mkdtempSync(join(tmpdir(), 'dsh-audit-'))
	const repo = options.noRepo === true ? null : mkdtempSync(join(tmpdir(), 'dsh-audit-repo-'))
	if (repo) mkdirSync(join(repo, '.git'), { recursive: true })
	const store = openStore(join(home, 'mind', 'mind.db'))
	let identitySaves = 0
	const handler = createPanelHandler({
		getStore: () => store,
		home,
		resolveSessionCwd: () => repo || '',
		embeddingStatus: () => ({ state: 'unavailable', reason: null }),
		embedPassages: options.embedPassages,
		onIdentitySaved: () => { identitySaves += 1 },
		openExternalDir: options.openExternalDir,
	})
	const get = async (qs = '') => {
		const res = await handler(new Request('http://host' + PANEL_ROUTE + (qs ? '?' + qs : '')))
		return { status: res.status, body: await res.json() }
	}
	const post = async (data) => {
		const res = await handler(new Request('http://host' + PANEL_ROUTE, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) }))
		return { status: res.status, body: await res.json() }
	}
	return {
		home,
		repo,
		store,
		get,
		post,
		identitySaves: () => identitySaves,
		cleanup: () => {
			store.close()
			rmSync(home, { recursive: true, force: true })
			if (repo) rmSync(repo, { recursive: true, force: true })
		},
	}
}

test('audit fix 1: semantic duplicate selected in preview is actually applied on execution', async () => {
	let embedCalls = 0
	const embedPassages = async (texts) => {
		embedCalls += 1
		return texts.map((text) => (/阿波罗|月面着陆/.test(text) ? [1, 0, 0, 0] : [0, 1, 0, 0]))
	}
	const env = makeAuditEnv({ embedPassages })
	try {
		const paths = resolveMusePaths(env.home)
		writeMuseFile(paths.globalMemory, '# 全体记忆\n\n## 当前状态\n- 阿波罗计划使用火箭\n- 月面着陆依赖运载工具\n- 今天天气晴朗\n')
		resetMuseFileCache()
		const dry = await env.post({ op: 'consolidate', dryRun: true })
		assert.equal(dry.status, 200)
		assert.equal(dry.body.ok, true)
		const item = dry.body.report.items.find((it) => it.kind === 'duplicate' && /阿波罗|月面着陆/.test(it.oldLine + it.keptLine))
		assert.ok(item, 'semantic preview produced a duplicate candidate')
		assert.equal(item.id.length > 0, true)
		const callsBeforeApply = embedCalls
		const applied = await env.post({ op: 'consolidate', dryRun: false, selectedIds: [item.id] })
		assert.equal(applied.body.ok, true)
		assert.ok(embedCalls > callsBeforeApply, 'execution still uses the semantic embedder')
		const after = readFileSync(paths.globalMemory, 'utf8')
		assert.equal(after.includes('阿波罗计划使用火箭'), false, 'selected semantic duplicate was really removed')
		assert.match(after, /月面着陆依赖运载工具/)
		assert.equal(applied.body.report.deduplicated, 1)
		assert.ok(applied.body.report.snapshotId)
	} finally {
		env.cleanup()
	}
})

test('audit fix 2: fact-retract removes dated block with children; writeDoc updates the right section and keeps pins', async () => {
	const env = makeAuditEnv()
	try {
		const paths = resolveMusePaths(env.home)
		writeMuseFile(paths.globalMemory, [
			'# 全体记忆',
			'',
			'## 当前状态',
			'- **包管理器（2026-12-14）**：pnpm',
			'  - 团队约定：锁文件必须提交',
			'  - 升级前先看变更日志',
			'- **保留项**：不要动',
			'',
		].join('\n'))
		resetMuseFileCache()
		const created = await env.post({ op: 'fact-upsert', subject: '当前状态', predicate: '包管理器', object: 'pnpm' })
		assert.equal(created.body.ok, true)
		const retracted = await env.post({ op: 'fact-retract', id: created.body.result.id })
		assert.equal(retracted.body.ok, true)
		assert.equal(retracted.body.docSynced, true)
		let doc = readFileSync(paths.globalMemory, 'utf8')
		assert.equal(doc.includes('包管理器'), false)
		assert.equal(doc.includes('团队约定'), false, 'indented child line removed with the block')
		assert.equal(doc.includes('升级前先看变更日志'), false)
		assert.match(doc, /保留项/)
		syncDocumentLedger({ home: env.home, store: env.store })
		const activeAfterSync = env.store.listFacts({ status: 'active', limit: 50 }).rows
		assert.equal(activeAfterSync.some((f) => f.predicate === '包管理器'), false, 'ledger sync does not resurrect the retracted fact')

		writeMuseFile(paths.globalMemory, [
			'# 全体记忆',
			'',
			'## 当前状态',
			'- 📌 **部署端口**：8787',
			'  - 线上 env 文件同步修改',
			'- **包管理器（2026-12-14）**：pnpm',
			'',
			'## 偏好',
			'- **部署端口**：9999',
			'- [pin] **数据库（2026-12-14）**：PostgreSQL',
			'',
		].join('\n'))
		resetMuseFileCache()
		const up1 = await env.post({ op: 'fact-upsert', subject: '当前状态', predicate: '部署端口', object: '9090', writeDoc: true })
		assert.equal(up1.body.ok, true)
		assert.equal(up1.body.docWrite.ok, true)
		assert.equal(up1.body.docWrite.updated, true)
		doc = readFileSync(paths.globalMemory, 'utf8')
		assert.match(doc, /- 📌 \*\*部署端口\*\*：9090/)
		assert.match(doc, /线上 env 文件同步修改/, 'indented child lines are preserved')
		assert.match(doc, /## 偏好[\s\S]*- \*\*部署端口\*\*：9999/, 'another section with the same predicate is untouched')
		assert.equal((doc.match(/\*\*部署端口\*\*/g) || []).length, 2)
		const up2 = await env.post({ op: 'fact-upsert', subject: '偏好', predicate: '数据库', object: 'SQLite', writeDoc: true })
		assert.equal(up2.body.ok, true)
		assert.equal(up2.body.docWrite.updated, true)
		doc = readFileSync(paths.globalMemory, 'utf8')
		assert.match(doc, /- \[pin\] \*\*数据库\*\*：SQLite/)
		assert.equal((doc.match(/\*\*数据库/g) || []).length, 1)
	} finally {
		env.cleanup()
	}
})

test('audit fix 3: v7 migration vacuums and truncates WAL; cleanupLegacyTables reclaims freelist without legacy tables', () => {
	const dir = mkdtempSync(join(tmpdir(), 'dsh-audit-migrate-'))
	const dbPath = join(dir, 'mind.db')
	try {
		const seed = openStore(dbPath)
		try {
			const insert = seed.db.prepare('INSERT INTO raw (id, text, ts, scope_kind, scope_key, role) VALUES (?, ?, ?, ?, ?, ?)')
			const big = '迁移压缩测试正文。'.repeat(160)
			for (let i = 0; i < 420; i += 1) insert.run('r_big_' + i, big, 1000 + i, 'person', '', 'user')
			seed.db.exec('DELETE FROM raw')
			seed.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
			seed.db.exec('PRAGMA user_version = 6')
		} finally {
			seed.close()
		}
		const before = statSync(dbPath).size
		const upgraded = openDatabase(dbPath)
		try {
			assert.equal(upgraded.prepare('PRAGMA user_version').get().user_version, 9)
			assert.equal(Number(upgraded.prepare('PRAGMA freelist_count').get().freelist_count), 0, 'freelist emptied by VACUUM')
		} finally {
			upgraded.close()
		}
		const after = statSync(dbPath).size
		assert.ok(before > 500_000, 'seed database was large: ' + before)
		assert.ok(after < before * 0.5, 'VACUUM shrinks the migrated file: ' + before + ' -> ' + after)
		const walPath = dbPath + '-wal'
		assert.ok(!existsSync(walPath) || statSync(walPath).size < 32_768, 'WAL was truncated')
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}

	const dir2 = mkdtempSync(join(tmpdir(), 'dsh-audit-freelist-'))
	const path2 = join(dir2, 'mind.db')
	const store = openStore(path2)
	try {
		const insert = store.db.prepare('INSERT INTO raw (id, text, ts, scope_kind, scope_key, role) VALUES (?, ?, ?, ?, ?, ?)')
		const big = '大扫除空闲页回收测试。'.repeat(120)
		for (let i = 0; i < 320; i += 1) insert.run('r_free_' + i, big, 2000 + i, 'person', '', 'user')
		store.db.exec('DELETE FROM raw')
		store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
		const dry = store.cleanupLegacyTables({ dryRun: true })
		assert.deepEqual(dry.tables, [])
		assert.equal(dry.freelistBytes > 0, true, 'dry-run reports reclaimable freelist bytes')
		assert.equal(dry.reclaimableBytes > 0, true)
		const before = statSync(path2).size
		const result = store.cleanupLegacyTables({ dryRun: false })
		assert.equal(result.ok, true)
		assert.deepEqual(result.removed, [])
		assert.equal(result.backupPath, null)
		assert.equal(result.reclaimedBytes > 0, true, 'reclaimedBytes reports real compaction')
		assert.ok(result.bytesAfter < result.bytesBefore)
		assert.ok(statSync(path2).size < before, 'file on disk shrinks')
		assert.equal(Number(store.db.prepare('PRAGMA freelist_count').get().freelist_count), 0)
	} finally {
		store.close()
		rmSync(dir2, { recursive: true, force: true })
	}
})

test('audit fix 4+5+8: JSON import takes a restorable snapshot, syncs ledger, and undo restores docs/identity/ledger', async () => {
	const env = makeAuditEnv()
	try {
		const paths = resolveMusePaths(env.home)
		const originalGlobal = '# 全体记忆\n\n## 当前状态\n- **数据库**：PostgreSQL\n'
		const originalIdentity = '# IDENTITY\n- **Name**: 原来的名字\n'
		const originalSoul = '# 核心原则\n原来的原则。\n'
		writeMuseFile(paths.globalMemory, originalGlobal)
		writeMuseFile(paths.identity, originalIdentity)
		writeMuseFile(paths.soul, originalSoul)
		resetMuseFileCache()
		syncDocumentLedger({ home: env.home, store: env.store })
		assert.equal(env.store.listFacts({ status: 'active', limit: 20 }).rows.some((f) => f.object === 'PostgreSQL'), true)
		env.identitySaves()
		const data = {
			version: 2,
			documents: {
				identity: '# IDENTITY\n- **Name**: 导入的新名字\n',
				soul: '# 核心原则\n导入的新原则。\n',
				globalMemory: '# 全体记忆\n\n## 当前状态\n- **数据库**：SQLite\n',
				workspaces: [{ scopeKey: 'abcdef123456', workspaceName: 'imported', content: '# 本项目记忆\n- **部署端口**：8787\n' }],
			},
		}
		const res = await env.post({ op: 'import-json', data })
		assert.equal(res.status, 200)
		assert.equal(res.body.ok, true)
		assert.match(res.body.snapshotId, /^consolidate-\d+-[a-z0-9]+$/i)
		assert.match(readFileSync(paths.globalMemory, 'utf8'), /SQLite/)
		assert.equal(env.store.listFacts({ status: 'active', limit: 20 }).rows.some((f) => f.object === 'SQLite'), true, 'import syncs timeline facts')
		const snapPath = join(env.home, 'mind', 'snapshots', res.body.snapshotId + '.json')
		assert.equal(existsSync(snapPath), true)
		const snap = JSON.parse(readFileSync(snapPath, 'utf8'))
		assert.equal(snap.meta.kind, 'import-json')
		const globalPre = snap.files.find((f) => f.path === paths.globalMemory)
		assert.ok(globalPre && globalPre.existed === true && globalPre.content === originalGlobal)
		const wsLoc = resolveWorkspaceMemoryLocation(env.home, { scopeKey: 'abcdef123456' })
		const wsPre = snap.files.find((f) => f.path === wsLoc.path)
		assert.ok(wsPre && wsPre.existed === false)
		const savesAfterImport = env.identitySaves()
		const undone = await env.post({ op: 'consolidate-undo', snapshotId: res.body.snapshotId })
		assert.equal(undone.status, 200)
		assert.equal(undone.body.ok, true)
		assert.equal(readFileSync(paths.globalMemory, 'utf8'), originalGlobal)
		assert.equal(readFileSync(paths.identity, 'utf8'), originalIdentity)
		assert.equal(readFileSync(paths.soul, 'utf8'), originalSoul)
		assert.equal(existsSync(wsLoc.path), false, 'newly created imported workspace file is removed on undo')
		assert.ok(env.identitySaves() > savesAfterImport, 'identity cache is refreshed on undo of IDENTITY/SOUL')
		const activeAfterUndo = env.store.listFacts({ status: 'active', limit: 30 }).rows
		assert.equal(activeAfterUndo.some((f) => f.object === 'PostgreSQL'), true, 'timeline reflects restored document')
		assert.equal(activeAfterUndo.some((f) => f.object === 'SQLite'), false)
	} finally {
		env.cleanup()
	}

	const envFail = makeAuditEnv()
	try {
		const paths = resolveMusePaths(envFail.home)
		const original = '# 全体记忆\n\n原来的内容。\n'
		writeMuseFile(paths.globalMemory, original)
		resetMuseFileCache()
		writeFileSync(join(envFail.home, 'mind', 'snapshots'), 'blocker', 'utf8')
		const res = await envFail.post({ op: 'import-json', data: { documents: { globalMemory: '# 全体记忆\n\n导入的新内容。\n' } } })
		assert.equal(res.body.ok, false)
		assert.equal(res.body.code, 'snapshot_failed')
		assert.equal(readFileSync(paths.globalMemory, 'utf8'), original, 'snapshot failure aborts before any write')
		assert.equal(envFail.identitySaves(), 0)
	} finally {
		envFail.cleanup()
	}
})

test('audit fix 6: consolidate reports retired raw count and can move them to recycle bin on apply', async () => {
	const env = makeAuditEnv()
	try {
		const retiredId = env.store.insertRaw({ text: '已标为过时的旧原话', role: ROLE_USER })
		const activeId = env.store.insertRaw({ text: '仍在使用的原话', role: ROLE_USER })
		assert.equal(env.store.retireRaw(retiredId), true)
		const dry = await env.post({ op: 'consolidate', dryRun: true })
		assert.equal(dry.body.ok, true)
		assert.equal(dry.body.report.retiredRawCount, 1)
		assert.equal(dry.body.report.trashedRetiredRaws, 0)
		let row = env.store.db.prepare('SELECT deleted_at, retired_at FROM raw WHERE id = ?').get(retiredId)
		assert.equal(row.deleted_at, null, 'dry-run does not modify raws')
		assert.notEqual(row.retired_at, null)
		const withoutFlag = await env.post({ op: 'consolidate', dryRun: false })
		assert.equal(withoutFlag.body.report.retiredRawCount, 1)
		assert.equal(withoutFlag.body.report.trashedRetiredRaws, 0)
		row = env.store.db.prepare('SELECT deleted_at FROM raw WHERE id = ?').get(retiredId)
		assert.equal(row.deleted_at, null, 'flag absent leaves retired raws untouched')
		const trashed = await env.post({ op: 'consolidate', dryRun: false, trashRetiredRaws: true })
		assert.equal(trashed.body.ok, true)
		assert.equal(trashed.body.report.trashedRetiredRaws, 1)
		row = env.store.db.prepare('SELECT deleted_at, retired_at FROM raw WHERE id = ?').get(retiredId)
		assert.notEqual(row.deleted_at, null, 'retired raw moved to recycle bin')
		assert.notEqual(row.retired_at, null)
		const activeRow = env.store.db.prepare('SELECT deleted_at, retired_at FROM raw WHERE id = ?').get(activeId)
		assert.equal(activeRow.deleted_at, null)
		assert.equal(activeRow.retired_at, null)
		assert.equal(env.store.restoreRaw(retiredId), true, 'trashed raw is restorable')
		row = env.store.db.prepare('SELECT deleted_at FROM raw WHERE id = ?').get(retiredId)
		assert.equal(row.deleted_at, null)
	} finally {
		env.cleanup()
	}
})

test('audit fix 7: open-data-dir ignores client paths and opens only the backend mind root', async () => {
	const opened = []
	const env = makeAuditEnv({ openExternalDir: async (dir) => { opened.push(dir) } })
	try {
		const expected = resolveMusePaths(env.home).root
		const res = await env.post({
			op: 'open-data-dir',
			path: 'C:\\\\Windows\\\\System32',
			dir: '../outside',
			home: '/tmp/attacker',
		})
		assert.equal(res.status, 200)
		assert.equal(res.body.ok, true)
		assert.equal(res.body.path, expected)
		assert.deepEqual(opened, [expected])
		assert.equal(existsSync(expected), true)
	} finally {
		env.cleanup()
	}
	const failing = makeAuditEnv({ openExternalDir: async () => { throw new Error('explorer unavailable') } })
	try {
		const res = await failing.post({ op: 'open-data-dir', path: 'C:\\evil' })
		assert.equal(res.body.ok, false)
		assert.match(res.body.error, /explorer unavailable/)
	} finally {
		failing.cleanup()
	}
})

test('audit fix 9: compareCold archives earlier undated same-size entries first', () => {
	const base = { sectionIndex: 1, blockIndex: 3, position: 9, chars: 12, dateMs: Number.POSITIVE_INFINITY }
	const earlier = { ...base, position: 2 }
	assert.ok(compareCold(earlier, base) < 0, 'smaller position (higher up) is colder')
	assert.ok(compareCold(base, earlier) > 0)
	const earlierBlock = { ...base, position: 5, blockIndex: 1 }
	const laterBlock = { ...base, position: 5, blockIndex: 4 }
	assert.ok(compareCold(earlierBlock, laterBlock) < 0)
	const earlierSection = { ...base, position: 5, blockIndex: 2, sectionIndex: 0 }
	const laterSection = { ...base, position: 5, blockIndex: 2, sectionIndex: 2 }
	assert.ok(compareCold(earlierSection, laterSection) < 0)
	const olderDated = { ...base, position: 30, dateMs: Date.UTC(2020, 0, 1) }
	assert.ok(compareCold(olderDated, earlier) < 0, 'explicit older dates stay first')
})

test('audit fix 10: quick-note and promote-raw honor explicit/raw workspace scopeKey over the current project', async () => {
	const env = makeAuditEnv()
	const tmpDirs = []
	const keyFor = () => {
		const dir = mkdtempSync(join(tmpdir(), 'dsh-audit-key-'))
		tmpDirs.push(dir)
		return scopeKeyForPath(dir)
	}
	try {
		const currentKey = scopeKeyForPath(env.repo)
		const targetKey = keyFor()
		const rawKey = keyFor()
		const wsFile = (key) => resolveWorkspaceMemoryLocation(env.home, { scopeKey: key }).path
		const currentFile = wsFile(currentKey)
		const quick = await env.post({ op: 'quick-note', target: 'workspace', scopeKey: targetKey, text: '写给另一个项目的速记' })
		assert.equal(quick.status, 200)
		assert.equal(quick.body.ok, true)
		assert.match(readFileSync(wsFile(targetKey), 'utf8'), /写给另一个项目的速记/)
		assert.equal(existsSync(currentFile) ? readFileSync(currentFile, 'utf8').includes('写给另一个项目的速记') : false, false, 'current project untouched')
		const badQuick = await env.post({ op: 'quick-note', target: 'workspace', scopeKey: '../../evil', text: 'x' })
		assert.equal(badQuick.status, 400)
		assert.equal(badQuick.body.code, 'invalid_scope')

		const raw1 = env.store.insertRaw({ text: '从原话收进指定项目', role: ROLE_USER })
		const promoted = await env.post({ op: 'promote-raw', rawId: raw1, target: 'workspace', scopeKey: targetKey, text: '从原话收进指定项目' })
		assert.equal(promoted.body.ok, true)
		assert.match(readFileSync(wsFile(targetKey), 'utf8'), /从原话收进指定项目/)
		const lastActivity = env.store.listActivity({ limit: 5 }).find((a) => a.kind === 'quick_note' || a.kind === 'doc_write' || String(a.title || '').includes('从原话收进'))
		assert.ok(lastActivity)
		assert.equal(lastActivity.target, 'ws:' + targetKey)

		const raw2 = env.store.insertRaw({ text: '原话自己归属的项目', role: ROLE_USER, scopeKind: 'project', scopeKey: rawKey })
		const promotedRawScope = await env.post({ op: 'promote-raw', rawId: raw2, target: 'workspace', text: '原话自己归属的项目' })
		assert.equal(promotedRawScope.body.ok, true)
		assert.match(readFileSync(wsFile(rawKey), 'utf8'), /原话自己归属的项目/)
		assert.equal(existsSync(currentFile) ? readFileSync(currentFile, 'utf8').includes('原话自己归属的项目') : false, false, 'raw scopeKey beats current project')
		const badPromote = await env.post({ op: 'promote-raw', rawId: raw1, target: 'workspace', scopeKey: '../../evil' })
		assert.equal(badPromote.status, 400)
		assert.equal(badPromote.body.code, 'invalid_scope')
	} finally {
		env.cleanup()
		for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true })
	}
})

test('shard fix 1: oversized project 当前状态 archives 2026-12-14 cold entries to topics/历史状态.md while keeping 2026-12-15 fresh entries', () => {
	const env = makeAuditEnv()
	try {
		const scopeKey = scopeKeyForPath(env.repo)
		const loc = resolveWorkspaceMemoryLocation(env.home, { scopeKey, workspaceName: 'demo-project' })
		const oldLines = Array.from({ length: 16 }, (_, i) =>
			`- **旧里程碑_${i}_${i * 13 + 5}（2026-12-14 三个提交）**：旧状态_${i + 100} 启用参数 alpha_${i} 与 beta_${i * 3}，完成第 ${i + 1} 轮灰度校验与回滚演练。`,
		)
		const freshLines = Array.from({ length: 4 }, (_, i) =>
			`- **新里程碑_${i}_${i * 17 + 3}（2026-12-15 晚，本地 main=abc_${i}）**：最新状态_${i + 300} 启用参数 gamma_${i} 与 delta_${i * 3}，完成第 ${i + 1} 轮发布与验证。`,
		)
		const before = ['# 本项目记忆', '', '## 当前状态', ...oldLines, ...freshLines, ''].join('\n')
		assert.ok(Array.from(before).length > 2000 * 0.85)
		writeMuseFile(loc.path, before)
		resetMuseFileCache()
		const report = consolidateMemory({ home: env.home, store: env.store, scopeKey, now: Date.UTC(2026, 11, 15, 12) })
		assert.equal(report.workspaces.length, 1)
		assert.equal(report.workspaces[0].budget, 2000)
		assert.ok(report.shardedTopics.includes('历史状态'))
		const wsReport = report.workspaces[0]
		assert.ok(wsReport.shardPreviews.some((s) => s.slug === '历史状态' && s.heading === '当前状态'))
		const topicLoc = resolveTopicLocation(env.home, { scopeKey, topic: '历史状态' })
		const topic = readFileSync(topicLoc.path, 'utf8')
		assert.match(topic, /^# 历史状态/)
		const movedOld = wsReport.moves.find((m) => /旧里程碑_/.test(m.text))
		assert.ok(movedOld, 'an old dated entry is archived')
		assert.match(movedOld.text, /（2026-12-14 三个提交）/)
		assert.equal(wsReport.moves.some((m) => /新里程碑_/.test(m.text)), false, 'fresh entries are not archived')
		const movedKey = /旧里程碑_\d+_\d+/.exec(movedOld.text)[0]
		assert.ok(topic.includes(movedKey))
		const after = readFileSync(loc.path, 'utf8')
		assert.equal(after.includes(movedKey), false, 'old dated entry moved out of main')
		for (const line of freshLines) assert.ok(after.includes(line), 'fresh dated entry stays in main: ' + line.slice(0, 22))
		assert.match(after, /## 当前状态/)
		assert.match(after, /\[topics\/历史状态\.md\]\(topics\/历史状态\.md\)/)
		assert.ok(Array.from(after).length <= 2000, 'main document drops back under its workspace budget')
		assert.ok(Array.from(after).length < Array.from(before).length)
	} finally {
		env.cleanup()
	}
})

test('shard fix 1: with only today-dated fresh entries and undated old entries, undated entries archive first and today stays', () => {
	const env = makeAuditEnv()
	try {
		const paths = resolveMusePaths(env.home)
		const uq = (i) => Array.from({ length: 8 }, (_, k) => 'uq' + (i * 10 + k) + 'x' + ((i + 1) * (k + 3))).join(' ')
		const undatedLines = Array.from({ length: 20 }, (_, i) =>
			`- **无日期旧记录_${i}_${i * 11 + 7}**：早先状况_${i + 50} 启用参数 old_${i} 与 prev_${i * 3}，完成第 ${i + 1} 轮历史归档与回归演练，覆盖构建验证、索引重建、快照回滚、账本同步与跨工作区检查等详细记录。${uq(i)}`,
		)
		const todayLines = Array.from({ length: 8 }, (_, i) =>
			`- **今日记录_${i}_${i * 7 + 5}（2026-12-15 晚，本地 main=abc_${i}）**：当前状态_${i + 200} 启用参数 now_${i} 与 next_${i * 3}，完成第 ${i + 1} 轮发布与校验，覆盖回归测试、评估脚本、基准测试、界面检查与文档同步等详细记录。${uq(i + 50)}`,
		)
		const before = ['# 全体记忆', '', '## 当前状态', ...undatedLines, ...todayLines, ''].join('\n')
		assert.ok(Array.from(before).length > 3000 * 0.85)
		writeMuseFile(paths.globalMemory, before)
		resetMuseFileCache()
		const report = consolidateMemory({ home: env.home, store: env.store, now: Date.UTC(2026, 11, 15, 12) })
		assert.equal(report.deduplicated, 0, 'fixture entries are distinct; only sharding should act')
		assert.ok(report.shardedTopics.includes('历史状态'))
		const topic = readFileSync(join(paths.root, 'topics', '历史状态.md'), 'utf8')
		const movedUndated = report.moves.find((m) => /无日期旧记录_/.test(m.text))
		assert.ok(movedUndated, 'an undated old entry is archived first')
		const movedUndatedKey = /无日期旧记录_\d+_\d+/.exec(movedUndated.text)[0]
		assert.ok(topic.includes(movedUndatedKey))
		assert.equal(topic.includes('今日记录_0_5'), false, 'fresh today entries are not archived ahead of undated old ones')
		const after = readFileSync(paths.globalMemory, 'utf8')
		assert.equal(after.includes(movedUndatedKey), false, 'undated old entry archived first')
		for (const line of todayLines) assert.ok(after.includes(line), 'today-dated entry stays in main: ' + line.slice(0, 20))
		assert.ok(Array.from(after).length <= 3000)
		// Cold/neutral/hot ordering and soft-core tier priority.
		const base = { tier: 0, chars: 10, position: 1, blockIndex: 1, sectionIndex: 1 }
		const oldDated = { ...base, dateMs: Date.UTC(2026, 11, 14), freshDate: false }
		const undated = { ...base, dateMs: Number.POSITIVE_INFINITY }
		const freshToday = { ...base, dateMs: Date.UTC(2026, 11, 15), freshDate: true }
		assert.ok(compareCold(oldDated, undated) < 0, 'old dated bucket 0 before neutral undated bucket 1')
		assert.ok(compareCold(undated, freshToday) < 0, 'neutral undated bucket 1 before fresh bucket 2')
		assert.ok(compareCold(freshToday, undated) > 0)
		const softCore = { ...undated, tier: 1 }
		assert.ok(compareCold(undated, softCore) < 0, 'normal section tier 0 always before soft-core 当前状态 tier 1')
		assert.ok(compareCold(softCore, undated) > 0)
	} finally {
		env.cleanup()
	}
})

test('reminder fix 2: budget reminders trigger only at >=85% and sort by over-budget ratio descending', () => {
	const home = mkdtempSync(join(tmpdir(), 'dsh-audit-reminders-'))
	try {
		assert.equal(BUDGET_REMINDER_RATIO, 0.85)
		const paths = resolveMusePaths(home)
		const exact = (prefix, total) => prefix + '甲'.repeat(total - Array.from(prefix).length)
		const wsHigh = resolveWorkspaceMemoryLocation(home, { scopeKey: 'aaaaaaaaaaaa', workspaceName: 'high' })
		const wsMid = resolveWorkspaceMemoryLocation(home, { scopeKey: 'bbbbbbbbbbbb', workspaceName: 'mid' })
		writeMuseFile(paths.globalMemory, exact('# 全体记忆\n', 2520)) // 84% of 3000
		writeMuseFile(wsHigh.path, exact('# 项目A\n', 1900)) // 95% of 2000
		writeMuseFile(wsMid.path, exact('# 项目B\n', 1800)) // 90% of 2000
		resetMuseFileCache()
		let result = computeHealthReminders({ home, store: null })
		assert.equal(result.reminders.length, 2, '80-84% never triggers a reminder')
		assert.equal(result.reminders.some((r) => r.id === 'budget:person:person'), false)
		assert.deepEqual(result.reminders.map((r) => r.ratio), [0.95, 0.9])
		assert.deepEqual(result.reminders.map((r) => r.label), ['high', 'mid'])

		writeMuseFile(paths.globalMemory, exact('# 全体记忆\n', 2550)) // exactly 85%
		resetMuseFileCache()
		result = computeHealthReminders({ home, store: null })
		assert.equal(result.reminders.length, 3, '>=85% triggers')
		assert.deepEqual(result.reminders.map((r) => r.ratio), [0.95, 0.9, 0.85])
	} finally {
		rmSync(home, { recursive: true, force: true })
	}
})

test('shard fix 1: extractBlockDateMs handles explained parentheses, all date formats, and picks the latest date', () => {
	const firstBlock = (lines) => parseSectionBlocks(lines)[0]
	assert.equal(extractBlockDateMs(firstBlock(['- **条目（2026-12-15 晚，本地 main=abc）**：内容'])), Date.UTC(2026, 11, 15))
	assert.equal(extractBlockDateMs(firstBlock(['- **条目（2026-12-14 三个提交）**：内容'])), Date.UTC(2026, 11, 14))
	assert.equal(extractBlockDateMs(firstBlock(['- 发布记录 2026-12-14 22:41 已推送'])), Date.UTC(2026, 11, 14))
	assert.equal(extractBlockDateMs(firstBlock(['- 记录 2026/12/11'])), Date.UTC(2026, 11, 11))
	assert.equal(extractBlockDateMs(firstBlock(['- 记录 2026年12月09日'])), Date.UTC(2026, 11, 9))
	assert.equal(extractBlockDateMs(firstBlock(['- **条目（2026-12-14 三个提交）**：后来 2026-12-15 复验'])), Date.UTC(2026, 11, 15), 'latest date within the entry wins')
	assert.equal(extractBlockDateMs(firstBlock(['- 主行 2026-12-14', '  - 子项 2026-12-16'])), Date.UTC(2026, 11, 16), 'child text dates participate in latest-date selection')
	assert.equal(extractBlockDateMs(firstBlock(['- 没有任何日期的条目'])), Number.POSITIVE_INFINITY)
})

test('panel state exposes read-only topic diagnostics', async () => {
	const env = makeEnv()
	try {
		const paths = resolveMusePaths(env.home)
		writeMuseFile(paths.globalMemory, '- [Missing](topics/missing.md)\n')
		const { status, body } = await env.get()
		assert.equal(status, 200)
		assert.ok(body.diagnostics.some((item) => item.kind === 'broken_topic_link'))
		const inspector = await env.get('view=inspector')
		assert.ok(inspector.body.diagnostics.some((item) => item.kind === 'broken_topic_link'))
		const health = await env.get('view=health')
		assert.ok(health.body.diagnostics.some((item) => item.kind === 'broken_topic_link'))
		await env.post({ op: 'muse-save', file: 'global', content: '# 全体记忆\n' })
		const repaired = await env.get()
		assert.equal(repaired.body.diagnostics.some((item) => item.kind === 'broken_topic_link'), false)
	} finally {
		env.cleanup()
	}
})

test('view=digests supports since/until date range filtering (paged and non-paged)', async () => {
	const env = makeEnv()
	try {
		const tsDec10 = Date.parse('2026-12-10T10:00:00.000Z')
		const tsDec20 = Date.parse('2026-12-20T10:00:00.000Z')
		const tsDec25 = Date.parse('2026-12-25T10:00:00.000Z')
		env.store.insertToolDigest({
			sessionId: 's-range',
			seq: 1,
			ts: tsDec10,
			scopeKind: 'person',
			scopeKey: 'default',
			summary: '修改 old.js',
			taskHint: '早期修改',
			entities: ['old.js'],
		})
		env.store.insertToolDigest({
			sessionId: 's-range',
			seq: 2,
			ts: tsDec20,
			scopeKind: 'person',
			scopeKey: 'default',
			summary: '修改 mid.js',
			taskHint: '中间修改',
			entities: ['mid.js'],
		})
		env.store.insertToolDigest({
			sessionId: 's-range',
			seq: 3,
			ts: tsDec25,
			scopeKind: 'person',
			scopeKey: 'default',
			summary: '修改 new.js',
			taskHint: '最新修改',
			entities: ['new.js'],
		})

		const paged = await env.get('view=digests&paged=1&since=2026-12-18&until=2026-12-22')
		assert.equal(paged.status, 200)
		assert.equal(paged.body.total, 1)
		assert.equal(paged.body.rows.length, 1)
		assert.equal(paged.body.rows[0].taskHint, '中间修改')

		const unpaged = await env.get('view=digests&since=2026-12-18&until=2026-12-22')
		assert.equal(unpaged.status, 200)
		assert.equal(unpaged.body.rows.length, 1)
		assert.equal(unpaged.body.rows[0].taskHint, '中间修改')

		const badRange = await env.get('view=digests&paged=1&since=2026-12-25&until=2026-12-10')
		assert.equal(badRange.status, 400)
		assert.equal(badRange.body.code, 'invalid_time_range')
	} finally {
		env.cleanup()
	}
})

test('muse-save records line diff and prevText/postHash; revert-activity restores full-text rewrite with 409 conflict guard and ledger sync', async () => {
	const env = makeEnv()
	try {
		const initial = '# 全体记忆\n\n## 关于你\n- 语言：中文\n- 编辑器：VSCode\n'
		const firstSave = await env.post({ op: 'muse-save', file: 'global-memory', content: initial })
		assert.equal(firstSave.status, 200)

		const updated = '# 全体记忆\n\n## 关于你\n- 语言：中文\n- 编辑器：Cursor\n- 主题：深色\n'
		const secondSave = await env.post({ op: 'muse-save', file: 'global-memory', content: updated })
		assert.equal(secondSave.status, 200)

		const state = await env.get('view=inspector')
		assert.equal(state.status, 200)
		const act = state.body.muse.activity.find((a) => a.target === 'global-memory' && a.detail?.mode === 'text')
		assert.ok(act, 'text write activity recorded')
		assert.equal(act.detail.existedBefore, true)
		assert.equal(act.detail.addedCount, 2)
		assert.equal(act.detail.removedCount, 1)
		assert.ok(act.detail.addedLines.some((l) => l.includes('Cursor')))
		assert.ok(act.detail.removedLines.some((l) => l.includes('VSCode')))
		assert.equal(act.detail.prevText, undefined, '32KB prevText is stripped from wire inspector payload')
		assert.equal(act.detail.canRevertText, true, 'wire inspector payload carries boolean canRevertText')
		assert.equal(typeof act.detail.postHash, 'string')

		// Revert succeeds when file hash matches postHash, and syncs mem_fact back to VSCode
		const reverted = await env.post({ op: 'revert-activity', id: act.id })
		assert.equal(reverted.status, 200)
		assert.equal(reverted.body.ok, true)
		assert.match(reverted.body.muse.globalMemory.content, /VSCode/)
		assert.doesNotMatch(reverted.body.muse.globalMemory.content, /Cursor/)
		const activeFacts = env.store.db.prepare('SELECT object FROM mem_fact WHERE valid_to IS NULL').all().map((r) => r.object)
		assert.ok(activeFacts.some((o) => o.includes('VSCode')), 'fact ledger synced back on text revert')
		assert.ok(!activeFacts.some((o) => o.includes('Cursor')), 'reverted fact removed from active ledger')

		// Conflict guard: if file moved on after a text write, revert returns 409
		const thirdSave = await env.post({ op: 'muse-save', file: 'global-memory', content: updated })
		assert.equal(thirdSave.status, 200)
		const state2 = await env.get('view=inspector')
		const act3 = state2.body.muse.activity[0]
		const fourthSave = await env.post({ op: 'muse-save', file: 'global-memory', content: updated + '- 新增：额外项\n' })
		assert.equal(fourthSave.status, 200)
		const conflict = await env.post({ op: 'revert-activity', id: act3.id })
		assert.equal(conflict.status, 409)
		assert.equal(conflict.body.code, 'conflict')
	} finally {
		env.cleanup()
	}
})
