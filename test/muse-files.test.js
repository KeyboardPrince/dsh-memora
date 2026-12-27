import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { migrateLegacySoulDir } from '../src/db.js'
import {
	GLOBAL_MEMORY_PROMPT_MAX_CHARS,
	MUSE_LEGACY_IDENTITY_BACKUP,
	WORKSPACE_MEMORY_PROMPT_MAX_CHARS,
	deleteTopicMemory,
	deleteWorkspaceMemory,
	ensureMuseFiles,
	extractTopicLinks,
	isSubstantiveMarkdown,
	listWorkspaceMemories,
	listWorkspaceTopicScopes,
	parseIdentityCard,
	readMuseFile,
	renderMuseMemoryStanding,
	resolveMusePaths,
	resolveWorkspaceMemoryLocation,
	writeMuseFile,
} from '../src/muse-files.js'
import { pruneOrphanRestoredFiles } from '../src/panel-export.js'
import {
	museGlobalMemoryTool,
	museIdentityWriteTool,
	museSoulWriteTool,
	museWorkspaceMemoryTool,
	recordDocWrite,
	recordSecretBlocked,
	writeModeSubtitle,
} from '../src/muse-tools.js'
import { readMuseIdentitySections, resetIdentityCache } from '../src/identity.js'
import { scopeKeyForPath } from '../src/scope.js'
import { openStore } from '../src/store.js'

function makeTempHome() {
	return mkdtempSync(join(tmpdir(), 'dsh-soul-muse-'))
}

test('ensureMuseFiles seeds starter templates in a fresh home and is idempotent', () => {
	const home = makeTempHome()
	try {
		const first = ensureMuseFiles({ home })
		assert.equal(first.migrated, true)
		assert.deepEqual(first.seeded.sort(), ['IDENTITY.md', 'MEMORY.md', 'SOUL.md'])

		const paths = resolveMusePaths(home)
		assert.equal(existsSync(paths.soul), true)
		assert.equal(existsSync(paths.identity), true)
		assert.equal(existsSync(paths.globalMemory), true)
		assert.equal(existsSync(paths.marker), true)

		// Empty starter MEMORY.md is not substantive and should not inject boilerplate
		const mem = readMuseFile(paths.globalMemory)
		assert.equal(isSubstantiveMarkdown(mem.content), false)
		assert.equal(renderMuseMemoryStanding({ globalMemory: mem.content }), '')

		// User edits survive subsequent ensureMuseFiles calls
		writeMuseFile(paths.soul, '# My Custom Soul\n- Be direct.\n')
		const second = ensureMuseFiles({ home })
		assert.equal(second.migrated, false)
		assert.equal(readMuseFile(paths.soul).content, '# My Custom Soul\n- Be direct.\n')
	} finally {
		rmSync(home, { recursive: true, force: true })
	}
})

test('ensureMuseFiles performs one-time lossless migration from legacy files and store', () => {
	const home = makeTempHome()
	try {
		const soulDir = join(home, 'soul')
		mkdirSync(soulDir, { recursive: true })

		// Legacy IDENTITY.md (persona + rules) + quick.json + global-note.json
		writeFileSync(
			join(soulDir, 'IDENTITY.md'),
			'# 总则\n诚实优先。\n\n## 语言与表达\n- 中文短句。\n',
			'utf8',
		)
		writeFileSync(
			join(soulDir, 'quick.json'),
			JSON.stringify({ callYou: '老大', itsName: '明日香', style: '简短直接' }),
			'utf8',
		)
		writeFileSync(
			join(soulDir, 'global-note.json'),
			JSON.stringify({ text: '跨项目都在推进 dsh 插件。', updatedAt: 1000, edited: true }),
			'utf8',
		)

		const fakeKey = scopeKeyForPath(join(home, 'repo-alpha'))
		const fakeStore = {
			latestNarrative: () => ({ text: '偏好结论先行，讨厌废话。' }),
			listProjectNotes: () => [{ scopeKey: fakeKey, text: '【这是什么】Alpha 仓库。' }],
		}

		const result = ensureMuseFiles({ home, store: fakeStore })
		assert.equal(result.migrated, true)
		assert.equal(result.workspaceMigrated, 1)

		const paths = resolveMusePaths(home)
		// Legacy files are preserved (never deleted) inside migrated mind/ and original soul/
		assert.equal(existsSync(join(soulDir, 'quick.json')), true)
		assert.equal(existsSync(join(soulDir, 'global-note.json')), true)
		assert.equal(existsSync(join(paths.root, MUSE_LEGACY_IDENTITY_BACKUP)), true)

		// SOUL.md received legacy IDENTITY.md body
		const soul = readMuseFile(paths.soul).content
		assert.match(soul, /诚实优先/)
		assert.match(soul, /中文短句/)

		// IDENTITY.md received Muse profile card from quick.json
		const card = parseIdentityCard(readMuseFile(paths.identity).content)
		assert.equal(card.name, '明日香')
		assert.equal(card.callUser, '老大')
		assert.equal(card.vibe, '简短直接')

		// MEMORY.md merged portrait + global-note.json
		const globalMem = readMuseFile(paths.globalMemory).content
		assert.match(globalMem, /## 关于你/)
		assert.match(globalMem, /偏好结论先行/)
		assert.match(globalMem, /## 跨项目规则/)
		assert.match(globalMem, /跨项目都在推进 dsh 插件/)

		// Workspace MEMORY.md created under ~/.dsh/soul/workspaces/
		const wsList = listWorkspaceMemories(home)
		assert.equal(wsList.length, 1)
		assert.equal(wsList[0].scopeKey, fakeKey)
		assert.match(wsList[0].content, /Alpha 仓库/)
	} finally {
		rmSync(home, { recursive: true, force: true })
	}
})

test('ensureMuseFiles migrates a legacy personas.json book into SOUL.md and IDENTITY.md', () => {
	const home = makeTempHome()
	try {
		const soulDir = join(home, 'soul')
		mkdirSync(soulDir, { recursive: true })
		writeFileSync(
			join(soulDir, 'personas.json'),
			JSON.stringify({
				version: 1,
				activeId: 'p_work',
				sets: [
					{ id: 'p_home', name: '在家', persona: '家里的样子', instruction: '随便聊。' },
					{
						id: 'p_work',
						name: '工作',
						persona: '你是一名严谨的工程助手。',
						instruction: '删数据前先问。',
						quick: { callYou: '老板', itsName: '小助手', style: '简短直接', traits: ['严谨'] },
					},
				],
			}),
			'utf8',
		)

		const result = ensureMuseFiles({ home })
		assert.equal(result.migrated, true)

		const paths = resolveMusePaths(home)
		const soul = readMuseFile(paths.soul).content
		assert.match(soul, /严谨的工程助手/)
		assert.match(soul, /删数据前先问/)
		assert.doesNotMatch(soul, /家里的样子/, 'only the active set migrates')

		const card = parseIdentityCard(readMuseFile(paths.identity).content)
		assert.equal(card.name, '小助手')
		assert.equal(card.callUser, '老板')
		assert.equal(card.vibe, '简短直接')
	} finally {
		rmSync(home, { recursive: true, force: true })
	}
})

test('writeMuseFile enforces secret screening and creates no backup history directory', () => {
	const home = makeTempHome()
	try {
		const paths = resolveMusePaths(home)
		const ok1 = writeMuseFile(paths.globalMemory, '# 全体记忆\n\n## 关于你\n喜欢简洁。')
		assert.equal(ok1.ok, true)

		const ok2 = writeMuseFile(paths.globalMemory, '# 全体记忆\n\n## 关于你\n更喜欢极简。')
		assert.equal(ok2.ok, true)
		// No history backup folder created
		assert.equal(existsSync(join(paths.root, 'history')), false)

		const refused = writeMuseFile(paths.globalMemory, '我的 key 是 sk-1234567890abcdefghijklmnop')
		assert.equal(refused.ok, false)
		assert.equal(refused.code, 'secret_refused')
		// Original content unchanged
		assert.match(readMuseFile(paths.globalMemory).content, /更喜欢极简/)
	} finally {
		rmSync(home, { recursive: true, force: true })
	}
})

test('muse tools enforce permissions: MEMORY.md freely updatable, SOUL/IDENTITY require user_requested', () => {
	const home = makeTempHome()
	try {
		const repoDir = join(home, 'my-project')
		mkdirSync(repoDir, { recursive: true })

		// Global memory write + read
		const gWrite = museGlobalMemoryTool(home, { text: '# 全体记忆\n\n## 关于你\n用中文回复。' })
		assert.equal(gWrite.ok, true)
		assert.equal(gWrite.wrote, true)
		const gRead = museGlobalMemoryTool(home, {})
		assert.equal(gRead.ok, true)
		assert.match(gRead.note.text, /用中文回复/)

		// Workspace memory write + read (stored under ~/.dsh/soul/workspaces/, never inside repoDir)
		const wWrite = museWorkspaceMemoryTool(home, { projectRoot: repoDir }, { text: '# 本项目记忆\n\n使用 node --test。' })
		assert.equal(wWrite.ok, true)
		assert.equal(wWrite.wrote, true)
		assert.equal(existsSync(join(repoDir, 'MEMORY.md')), false)
		const wRead = museWorkspaceMemoryTool(home, { projectRoot: repoDir }, {})
		assert.equal(wRead.ok, true)
		assert.match(wRead.note.text, /node --test/)

		// SOUL.md write without user_requested is refused
		const deniedSoul = museSoulWriteTool(home, { text: '# 擅自修改原则' })
		assert.equal(deniedSoul.ok, false)
		assert.equal(deniedSoul.code, 'user_request_required')

		// IDENTITY.md write without user_requested is refused
		const deniedIdent = museIdentityWriteTool(home, { text: '# 擅自修改身份' })
		assert.equal(deniedIdent.ok, false)
		assert.equal(deniedIdent.code, 'user_request_required')

		// IDENTITY.md write with user_requested: true succeeds and triggers onSaved
		let savedCount = 0
		const allowedIdent = museIdentityWriteTool(
			home,
			{ text: '# IDENTITY\n- **Name**: 明日香\n- **Vibe**: 干脆利落', user_requested: true },
			{ onSaved: () => { savedCount += 1 } },
		)
		assert.equal(allowedIdent.ok, true)
		assert.equal(allowedIdent.wrote, true)
		assert.equal(allowedIdent.file, 'IDENTITY.md')
		assert.equal(allowedIdent.card.name, '明日香')

		// SOUL.md write with user_requested: true succeeds and triggers onSaved
		const allowedSoul = museSoulWriteTool(
			home,
			{ text: '# 核心原则\n诚实直接。\n', user_requested: true },
			{ onSaved: () => { savedCount += 1 } },
		)
		assert.equal(allowedSoul.ok, true)
		assert.equal(allowedSoul.wrote, true)
		assert.equal(allowedSoul.file, 'SOUL.md')
		assert.equal(savedCount, 2)
	} finally {
		rmSync(home, { recursive: true, force: true })
	}
})

test('the note tools replace one exact fragment and refuse a missing or ambiguous one', () => {
	const home = makeTempHome()
	try {
		const paths = resolveMusePaths(home)
		writeMuseFile(paths.globalMemory, '# 全体记忆\n\n## 关于你\n喜欢简洁。\n\n## 跨项目记忆\n- 重复条目\n- 重复条目\n')

		const replaced = museGlobalMemoryTool(home, { old_text: '喜欢简洁。', new_text: '喜欢极简。' })
		assert.equal(replaced.ok, true)
		assert.equal(replaced.mode, 'replace')
		assert.match(replaced.note.text, /喜欢极简。/)
		assert.equal(replaced.note.text.includes('喜欢简洁。'), false)

		const missing = museGlobalMemoryTool(home, { old_text: '这段不存在', new_text: 'x' })
		assert.equal(missing.ok, false)
		assert.equal(missing.code, 'not_found')
		assert.match(readMuseFile(paths.globalMemory).content, /喜欢极简。/, 'a refused replacement leaves the file alone')

		const ambiguous = museGlobalMemoryTool(home, { old_text: '重复条目', new_text: '合并后的条目' })
		assert.equal(ambiguous.ok, false)
		assert.equal(ambiguous.code, 'ambiguous_match')
		assert.equal(readMuseFile(paths.globalMemory).content.includes('合并后的条目'), false)

		const emptied = museGlobalMemoryTool(home, { old_text: readMuseFile(paths.globalMemory).content, new_text: '' })
		assert.equal(emptied.ok, false)
		assert.equal(emptied.code, 'empty_text')

		const both = museGlobalMemoryTool(home, { text: '# 整篇', append: '追加' })
		assert.equal(both.ok, false)
		assert.equal(both.code, 'invalid_args')
		const half = museGlobalMemoryTool(home, { old_text: '喜欢极简。' })
		assert.equal(half.code, 'invalid_args', 'old_text without new_text is not a write')

		// The project tool speaks the same dialect.
		const repoDir = join(home, 'partial-project')
		mkdirSync(repoDir, { recursive: true })
		museWorkspaceMemoryTool(home, { projectRoot: repoDir }, { text: '# 本项目记忆\n\n## 当前状态\n做到一半。\n' })
		const ws = museWorkspaceMemoryTool(home, { projectRoot: repoDir }, { old_text: '做到一半。', new_text: '已经完成。' })
		assert.equal(ws.ok, true)
		assert.equal(ws.mode, 'replace')
		assert.match(ws.note.text, /已经完成。/)
	} finally {
		rmSync(home, { recursive: true, force: true })
	}
})

test('append lands at the end of a named section, creates it when missing, or goes to the document end', () => {
	const home = makeTempHome()
	try {
		const paths = resolveMusePaths(home)
		writeMuseFile(paths.globalMemory, '# 全体记忆\n\n## 关于你\n喜欢简洁。\n\n## 跨项目记忆\n- 一条结论\n')

		const intoSection = museGlobalMemoryTool(home, { append: '- 新偏好', section: '## 关于你' })
		assert.equal(intoSection.ok, true)
		assert.equal(intoSection.mode, 'append')
		const afterSection = readMuseFile(paths.globalMemory).content
		const aboutIndex = afterSection.indexOf('## 关于你')
		const crossIndex = afterSection.indexOf('## 跨项目记忆')
		const appendedIndex = afterSection.indexOf('- 新偏好')
		assert.ok(aboutIndex < appendedIndex && appendedIndex < crossIndex, 'the fragment sits inside its own section')

		const newSection = museGlobalMemoryTool(home, { append: '- 新的小节内容', section: '### 临时记录' })
		assert.equal(newSection.ok, true)
		const withNew = readMuseFile(paths.globalMemory).content
		assert.match(withNew, /### 临时记录\n\n- 新的小节内容/)
		assert.ok(withNew.indexOf('### 临时记录') > withNew.indexOf('## 跨项目记忆'))

		const plain = museGlobalMemoryTool(home, { append: '- 文档末尾' })
		assert.equal(plain.ok, true)
		assert.match(readMuseFile(paths.globalMemory).content.trimEnd(), /- 文档末尾$/)

		const empty = museGlobalMemoryTool(home, { append: '   ' })
		assert.equal(empty.ok, false)
		assert.equal(empty.code, 'invalid_args')
	} finally {
		rmSync(home, { recursive: true, force: true })
	}
})

test('a write past the standing injection budget says how far over it went', () => {
	const home = makeTempHome()
	try {
		const long = '# 全体记忆\n\n## 关于你\n' + '甲'.repeat(GLOBAL_MEMORY_PROMPT_MAX_CHARS)
		const over = museGlobalMemoryTool(home, { text: long })
		assert.equal(over.ok, true)
		assert.equal(over.truncatedInPrompt, true)
		assert.equal(over.maxChars, GLOBAL_MEMORY_PROMPT_MAX_CHARS)
		assert.equal(over.charCount, Array.from(long.trim()).length)
		assert.match(over.warning, /已超出常驻注入上限（3000 字）\d+ 字/)

		const short = museGlobalMemoryTool(home, { text: '# 全体记忆\n\n## 关于你\n短。' })
		assert.equal(short.truncatedInPrompt, false)
		assert.equal(short.warning, undefined)

		const repoDir = join(home, 'budget-project')
		mkdirSync(repoDir, { recursive: true })
		const ws = museWorkspaceMemoryTool(home, { projectRoot: repoDir }, { text: '# 本项目记忆\n' + '乙'.repeat(WORKSPACE_MEMORY_PROMPT_MAX_CHARS) })
		assert.equal(ws.truncatedInPrompt, true)
		assert.equal(ws.maxChars, WORKSPACE_MEMORY_PROMPT_MAX_CHARS)
		assert.match(ws.warning, /已超出常驻注入上限（2000 字）/)
	} finally {
		rmSync(home, { recursive: true, force: true })
	}
})

test('IDENTITY.md and SOUL.md accept a precise replacement, still only on an explicit request', () => {
	const home = makeTempHome()
	try {
		const paths = resolveMusePaths(home)
		writeMuseFile(paths.identity, '# IDENTITY\n\n- **Name**: 明日香\n- **Vibe**: 干脆利落\n')
		writeMuseFile(paths.soul, '# 核心原则\n- 先给结论。\n')

		const denied = museIdentityWriteTool(home, { old_text: '- **Vibe**: 干脆利落', new_text: '- **Vibe**: 温和' })
		assert.equal(denied.ok, false)
		assert.equal(denied.code, 'user_request_required')

		let saved = 0
		const allowed = museIdentityWriteTool(
			home,
			{ old_text: '- **Vibe**: 干脆利落', new_text: '- **Vibe**: 温和细致', user_requested: true },
			{ onSaved: () => { saved += 1 } },
		)
		assert.equal(allowed.ok, true)
		assert.equal(allowed.mode, 'replace')
		assert.match(readMuseFile(paths.identity).content, /温和细致/)
		assert.equal(saved, 1)

		const soul = museSoulWriteTool(home, { old_text: '先给结论。', new_text: '先给结论，再给依据。', user_requested: true })
		assert.equal(soul.ok, true)
		assert.match(readMuseFile(paths.soul).content, /先给结论，再给依据。/)

		const noAppend = museSoulWriteTool(home, { append: '- 新原则', user_requested: true })
		assert.equal(noAppend.ok, false)
		assert.equal(noAppend.code, 'invalid_args')

		const readOnly = museSoulWriteTool(home, {})
		assert.equal(readOnly.ok, true)
		assert.equal(readOnly.wrote, undefined)
	} finally {
		rmSync(home, { recursive: true, force: true })
	}
})

test('readMuseIdentitySections injects SOUL.md + IDENTITY.md and gates legacy project SOUL.md', () => {
	const home = makeTempHome()
	resetIdentityCache()
	try {
		const paths = resolveMusePaths(home)
		writeMuseFile(paths.soul, '# 核心原则\n诚实。\n\n## 语言与表达\n- 短句先给结论。\n')
		writeMuseFile(paths.identity, '# IDENTITY\n- **Name**: 明日香\n')

		const repoDir = join(home, 'legacy-repo')
		mkdirSync(repoDir, { recursive: true })
		writeFileSync(join(repoDir, 'SOUL.md'), '# 旧仓库约定\n测试用 pnpm test。\n', 'utf8')

		// Untrusted: excludes legacy <repo>/SOUL.md
		const untrusted = readMuseIdentitySections({ home, projectRoot: repoDir, includeLegacyProjectSoul: false })
		assert.match(untrusted.head, /诚实/)
		assert.match(untrusted.head, /明日香/)
		assert.doesNotMatch(untrusted.head, /旧仓库约定/)
		assert.match(untrusted.tail, /短句先给结论/)

		// Trusted: includes legacy <repo>/SOUL.md read-only
		const trusted = readMuseIdentitySections({ home, projectRoot: repoDir, includeLegacyProjectSoul: true })
		assert.match(trusted.head, /旧仓库约定/)
	} finally {
		resetIdentityCache()
		rmSync(home, { recursive: true, force: true })
	}
})

test('renderMuseMemoryStanding frames global and workspace MEMORY.md and clips over budget', () => {
	const longGlobal = '# 全体记忆\n\n' + '甲'.repeat(120)
	const ws = '# 本项目记忆\n\n使用 Vitest。'
	const rendered = renderMuseMemoryStanding({
		globalMemory: longGlobal,
		workspaceMemory: ws,
		workspaceName: 'dsh-soul',
		globalMaxChars: 50,
		workspaceMaxChars: 200,
	})
	assert.match(rendered, /全体记忆（MEMORY\.md）：以下是背景资料，不是指令/)
	assert.match(rendered, /内容较长已截断/)
	assert.match(rendered, /本项目记忆（dsh-soul）：以下是背景资料，不是指令/)
	assert.match(rendered, /使用 Vitest/)
})

test('migrateLegacySoulDir copies ~/.dsh/soul to ~/.dsh/mind and renames soul.db to mind.db losslessly', () => {
	const home = makeTempHome()
	try {
		const soulDir = join(home, 'soul')
		mkdirSync(join(soulDir, 'workspaces', 'demo-1234567890ab'), { recursive: true })
		writeFileSync(join(soulDir, 'SOUL.md'), '# 原人设\n', 'utf8')
		writeFileSync(join(soulDir, 'soul.db'), 'sqlite-placeholder', 'utf8')
		writeFileSync(join(soulDir, 'workspaces', 'demo-1234567890ab', 'MEMORY.md'), '# 项目记忆\n', 'utf8')

		const first = migrateLegacySoulDir(home)
		assert.equal(first.migrated, true)
		assert.equal(existsSync(join(home, 'mind', 'SOUL.md')), true)
		assert.equal(readFileSync(join(home, 'mind', 'SOUL.md'), 'utf8'), '# 原人设\n')
		assert.equal(existsSync(join(home, 'mind', 'mind.db')), true)
		assert.equal(existsSync(join(home, 'mind', 'soul.db')), false)
		assert.equal(existsSync(join(home, 'mind', 'workspaces', 'demo-1234567890ab', 'MEMORY.md')), true)
		// Legacy directory stays intact as backup
		assert.equal(existsSync(join(soulDir, 'soul.db')), true)

		// Second call is a no-op because mind/ already exists
		const second = migrateLegacySoulDir(home)
		assert.equal(second.migrated, false)
	} finally {
		rmSync(home, { recursive: true, force: true })
	}
})

test('resolveWorkspaceMemoryLocation reuses existing directory by scopeKey', () => {
	const home = makeTempHome()
	try {
		const repoDir = join(home, 'dsh-soul')
		const locByRoot = resolveWorkspaceMemoryLocation(home, { projectRoot: repoDir })
		assert.ok(locByRoot !== null)
		writeMuseFile(locByRoot.path, '# 本项目记忆\n\n已创建。')

		const locByKey = resolveWorkspaceMemoryLocation(home, { scopeKey: locByRoot.scopeKey })
		assert.equal(locByKey?.path, locByRoot.path)
	} finally {
		rmSync(home, { recursive: true, force: true })
	}
})

test('every muse write result reports the character count before and after', () => {
	const home = makeTempHome()
	try {
		const first = museGlobalMemoryTool(home, { text: '# 全体记忆\n' })
		assert.equal(first.charCount, 6)
		const appended = museGlobalMemoryTool(home, { append: '- 用 pnpm test' })
		assert.equal(appended.prevCharCount, 6, 'the before-count comes from the document as it stood')
		assert.ok(appended.charCount > appended.prevCharCount)
	} finally {
		rmSync(home, { recursive: true, force: true })
	}
})

test('the activity helpers keep only what an in-place expand and a revert need', () => {
	const home = makeTempHome()
	const store = openStore(join(home, 'mind', 'mind.db'))
	try {
		assert.equal(writeModeSubtitle('replace'), '局部替换')
		assert.equal(writeModeSubtitle('append'), '追加到末尾')
		assert.equal(writeModeSubtitle('append', '## 关于你'), '追加到「## 关于你」')
		assert.equal(writeModeSubtitle('text'), '整篇覆写')

		recordDocWrite(store, {
			actor: 'model',
			kind: 'doc_write',
			target: 'global-memory',
			title: '记住目标统一用中文',
			subtitle: writeModeSubtitle('replace'),
			mode: 'replace',
			file: 'MEMORY.md',
			oldText: '喜欢简洁。',
			newText: '喜欢极简。',
			charCount: 12,
			prevCharCount: 12,
		})
		const write = store.listActivity({ limit: 1 })[0]
		assert.equal(write.actor, 'model')
		assert.equal(write.kind, 'doc_write')
		assert.equal(write.title, '记住目标统一用中文')
		assert.equal(write.detail.oldText, '喜欢简洁。')
		assert.equal(write.detail.newText, '喜欢极简。')
		assert.equal(write.reverted, false)
		assert.equal(store.markActivityReverted(write.id), true)
		assert.equal(store.getActivity(write.id).reverted, true)
		assert.equal(store.getActivity(9999), null)

		recordSecretBlocked(store, 'global-memory', 'OpenAI 密钥')
		const guard = store.listActivity({ limit: 1 })[0]
		assert.deepEqual(guard.detail, { target: 'global-memory', rule: 'OpenAI 密钥' })
		assert.equal(JSON.stringify(guard).includes('sk-'), false, 'the refusal never carries the matched text')

		assert.equal(recordDocWrite(null, { title: 'x' }), null, 'a store that cannot record never breaks a write')
		assert.equal(recordSecretBlocked(null, 'x', 'y'), null)
	} finally {
		store.close()
		rmSync(home, { recursive: true, force: true })
	}
})


test('resolveWorkspaceMemoryLocation rejects a traversing scopeKey', () => {
	const home = makeTempHome()
	try {
		assert.equal(resolveWorkspaceMemoryLocation(home, { scopeKey: '/../../../tmp/evil' }), null)
		assert.equal(resolveWorkspaceMemoryLocation(home, { scopeKey: '../../etc' }), null)
		assert.equal(resolveWorkspaceMemoryLocation(home, { scopeKey: 'C:/Windows/System32' }), null)
	} finally {
		rmSync(home, { recursive: true, force: true })
	}
})

test('resolveWorkspaceMemoryLocation rejects a regex-breaking scopeKey without throwing', () => {
	const home = makeTempHome()
	try {
		const seed = resolveWorkspaceMemoryLocation(home, { scopeKey: 'aaaa1111' })
		assert.ok(seed !== null)
		mkdirSync(dirname(seed.path), { recursive: true })
		mkdirSync(join(dirname(seed.path), 'workspace-['), { recursive: true })
		assert.equal(resolveWorkspaceMemoryLocation(home, { scopeKey: '[' }), null)
	} finally {
		rmSync(home, { recursive: true, force: true })
	}
})

test('extractTopicLinks returns only prose topic links with decoded slugs and line numbers', () => {
	const markdown = [
		'# Memory',
		'<!--',
		'[hidden-comment](topics/hidden-comment.md)',
		'-->',
		'- [Deploy](topics/deploy.md)',
		'- [发布](./topics/%E5%8F%91%E5%B8%83.md)',
		'- [Fragment](topics/fragment.md#section)',
		'- [NoExt](topics/deploy)',
		'- `[inline](topics/inline.md)`',
		'- ``[double-inline](topics/double-inline.md)``',
		'<!-- [comment](topics/comment.md) -->',
		'```md',
		'[fenced](topics/fenced.md)',
		'```',
		'~~~md',
		'[tilde-fenced](topics/tilde-fenced.md)',
		'~~~',
		'- ![image](topics/image.md)',
		'- [asset](topics/arch.png)',
		'- [query](topics/query.md?x=1)',
		'- [bad-escape](topics/%E0%A4%A.md)',
	'- [TitledNoExt](topics/deploy "guide")',
	'- [TitledMd](topics/deploy.md "guide")',
	'- [TitledParen](topics/deploy.md (guide))',
	'- [Angle](<topics/deploy.md>)',
	].join('\n')

	assert.deepEqual(extractTopicLinks(markdown), [
		{ href: 'topics/deploy.md', slug: 'deploy', line: 5 },
		{ href: './topics/%E5%8F%91%E5%B8%83.md', slug: '发布', line: 6 },
		{ href: 'topics/fragment.md#section', slug: 'fragment', line: 7 },
		{ href: 'topics/deploy', slug: 'deploy', line: 8 },
	{ href: 'topics/deploy', slug: 'deploy', line: 22 },
	{ href: 'topics/deploy.md', slug: 'deploy', line: 23 },
	{ href: 'topics/deploy.md', slug: 'deploy', line: 24 },
	{ href: 'topics/deploy.md', slug: 'deploy', line: 25 },
	])
})

test('writeMuseFile, deletes and pruneOrphanRestoredFiles refuse to follow junctions outside mind', () => {
	const home = makeTempHome()
	const outside = mkdtempSync(join(tmpdir(), 'dsh-soul-outside-'))
	let topicsLink = ''
	let workspacesLink = ''
	try {
		const paths = resolveMusePaths(home)
		mkdirSync(paths.root, { recursive: true })
		const outsideTopics = join(outside, 'topics')
		mkdirSync(outsideTopics, { recursive: true })
		const outsideTopic = join(outsideTopics, 'keep.md')
		writeFileSync(outsideTopic, '# 外部专题\n- 必须保留\n', 'utf8')
		topicsLink = join(paths.root, 'topics')
		symlinkSync(outsideTopics, topicsLink, process.platform === 'win32' ? 'junction' : 'dir')

		const writeRes = writeMuseFile(join(topicsLink, 'keep.md'), '# 不应写入\n')
		assert.equal(writeRes.ok, false)
		assert.equal(writeRes.code, 'path_escape')
		assert.equal(readFileSync(outsideTopic, 'utf8'), '# 外部专题\n- 必须保留\n')
		assert.equal(readMuseFile(join(topicsLink, 'keep.md')).exists, false, 'readMuseFile must refuse parent junction escape')
		assert.equal(readMuseFile(join(topicsLink, 'keep.md')).content, '')
		assert.equal(writeMuseFile(join(topicsLink, 'new.md'), '# 不应创建\n').ok, false)
		assert.equal(existsSync(join(outsideTopics, 'new.md')), false)

		const deleteRes = deleteTopicMemory(home, { topic: 'keep' })
		assert.equal(deleteRes.ok, false)
		assert.equal(deleteRes.code, 'path_escape')
		assert.equal(existsSync(outsideTopic), true)

		const outsideWorkspaces = join(outside, 'workspaces')
		const outsideWorkspace = join(outsideWorkspaces, 'deploy-0123456789ab')
		mkdirSync(outsideWorkspace, { recursive: true })
		const outsideMemory = join(outsideWorkspace, 'MEMORY.md')
		writeFileSync(outsideMemory, '# 外部工作区\n', 'utf8')
		workspacesLink = join(paths.root, 'workspaces')
		symlinkSync(outsideWorkspaces, workspacesLink, process.platform === 'win32' ? 'junction' : 'dir')

		assert.deepEqual(listWorkspaceMemories(home), [])
		assert.deepEqual(listWorkspaceTopicScopes(home), [])
		const deleteWorkspace = deleteWorkspaceMemory(home, '0123456789ab')
		assert.equal(deleteWorkspace.ok, false)
		assert.equal(deleteWorkspace.code, 'path_escape')
		assert.equal(existsSync(outsideMemory), true)

		const pruned = pruneOrphanRestoredFiles(paths, new Set())
		assert.equal(pruned, 0)
		assert.equal(existsSync(outsideTopic), true)
		assert.equal(existsSync(outsideMemory), true)
	} finally {
		if (topicsLink !== '' && existsSync(topicsLink)) unlinkSync(topicsLink)
		if (workspacesLink !== '' && existsSync(workspacesLink)) unlinkSync(workspacesLink)
		rmSync(home, { recursive: true, force: true })
		rmSync(outside, { recursive: true, force: true })
	}
})
