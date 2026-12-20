/**
 * Export and import of the Muse documents and the database.
 *
 * Split out of `panel.js`: the readable Markdown backup, the JSON export, the
 * hot `VACUUM INTO` snapshot and the atomic JSON import live here. `panel.js`
 * keeps the route and the HTTP envelope.
 *
 * @module @local/dsh-mind/panel-export
 */

import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'

import { atomicWriteFileStrict } from './atomic-write.js'
import { resolveSoulDbPath } from './db.js'
import { resetIdentityCache, resolveSoulHome } from './identity.js'
import {
	isValidWorkspaceScopeKey,
	listTopicMemories,
	listWorkspaceMemories,
	MUSE_MEMORY_FILE,
	MUSE_TOPICS_DIR,
	readMuseFile,
	resolveMusePaths,
	resolveTopicLocation,
	resolveWorkspaceMemoryLocation,
	resetMuseFileCache,
	topicSlug,
	writeMuseFile,
} from './muse-files.js'
import { detectSecret, secretRefusal } from './secrets.js'
import { createConsolidateSnapshot, undoConsolidation } from './slim-snapshots.js'
import { syncDocumentLedger } from './maintenance.js'

/** How many verbatim rows one JSON export carries. */
const EXPORT_MAX_ROWS = 100000

/** Hard cap on the compressed `.memora.gz` payload the panel accepts. */
export const MAX_ARCHIVE_COMPRESSED_BYTES = 64 * 1024 * 1024

/** Cap on the uncompressed JSON payload of one `.memora.gz` archive. */
export const MAX_ARCHIVE_UNCOMPRESSED_BYTES = 256 * 1024 * 1024
export function renderReadableBackupMarkdown(home) {
	const resolvedHome = home ?? resolveSoulHome()
	const paths = resolveMusePaths(resolvedHome)
	const identity = readMuseFile(paths.identity)
	const soul = readMuseFile(paths.soul)
	const globalMem = readMuseFile(paths.globalMemory)
	const globalTopics = listTopicMemories(resolvedHome)
	const workspaces = listWorkspaceMemories(resolvedHome)

	const lines = [
		'# dsh-memora 记忆与人格导出',
		'',
		'- 导出时间：' + new Date().toISOString(),
		'- 存储目录：`' + paths.root + '`',
		'',
		'---',
		'',
		'## IDENTITY.md',
		'',
		identity.exists ? identity.content.trim() : '（空）',
		'',
		'---',
		'',
		'## SOUL.md',
		'',
		soul.exists ? soul.content.trim() : '（空）',
		'',
		'---',
		'',
		'## MEMORY.md（全体记忆）',
		'',
		globalMem.exists ? globalMem.content.trim() : '（空）',
		'',
	]

	if (globalTopics.length > 0) {
		lines.push('---', '', '## 全局专题分片', '')
		for (const tp of globalTopics) {
			lines.push('### `topics/' + tp.topic + '.md`', '', tp.content.trim() || '（空）', '')
		}
	}

	if (workspaces.length > 0) {
		lines.push('---', '', '## 项目记忆', '')
		for (const ws of workspaces) {
			lines.push('### ' + ws.workspaceName + ' (`' + ws.scopeKey + '`)', '', ws.content.trim() || '（空）', '')
			const wsTopics = listTopicMemories(resolvedHome, { scopeKey: ws.scopeKey })
			for (const tp of wsTopics) {
				lines.push('#### 专题：`topics/' + tp.topic + '.md`', '', tp.content.trim() || '（空）', '')
			}
		}
	}
	return lines.join('\n') + '\n'
}

export function buildJsonExport(home, store) {
	const resolvedHome = home ?? resolveSoulHome()
	const paths = resolveMusePaths(resolvedHome)
	const raws = store.listRaw({ limit: EXPORT_MAX_ROWS })
	const totalRaws = store.countRaw({})
	return {
		version: 2,
		exportedAt: new Date().toISOString(),
		documents: {
			identity: readMuseFile(paths.identity).content,
			soul: readMuseFile(paths.soul).content,
			globalMemory: readMuseFile(paths.globalMemory).content,
			globalTopics: listTopicMemories(resolvedHome).map((t) => ({
				topic: t.topic,
				updatedAt: t.updatedAt,
				content: t.content,
			})),
			workspaces: listWorkspaceMemories(resolvedHome).map((ws) => ({
				scopeKey: ws.scopeKey,
				workspaceName: ws.workspaceName,
				updatedAt: ws.updatedAt,
				content: ws.content,
				topics: listTopicMemories(resolvedHome, { scopeKey: ws.scopeKey }).map((t) => ({
					topic: t.topic,
					updatedAt: t.updatedAt,
					content: t.content,
				})),
			})),
		},
		raws: raws.map((row) => ({
			id: row.id,
			role: row.role ?? 'user',
			text: row.text,
			ts: row.ts ?? null,
			scopeKind: row.scopeKind,
			scopeKey: row.scopeKey,
		})),
		counts: { raws: raws.length, totalRaws },
		truncated: totalRaws > raws.length,
	}
}

/** `mind-2026-12-08T15-20-35.db` — the name the save dialog suggests. */
export function backupFileName() {
	return 'mind-' + new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19) + '.db'
}

/**
 * A consistent `VACUUM INTO` copy of the database, as bytes.
 *
 * The copy is produced inside a throwaway temporary directory and read back
 * whole, so the caller streams it to wherever the person chose and nothing is
 * ever written under the plugin's own data directory. The directory is removed
 * whether the copy succeeded or not.
 */
export function backupDatabase(store) {
	const dir = mkdtempSync(join(tmpdir(), 'dsh-mind-backup-'))
	try {
		const target = join(dir, 'mind.db')
		const escaped = target.replace(/'/g, "''")
		store.db.exec("VACUUM INTO '" + escaped + "'")
		return readFileSync(target)
	} catch (error) {
		throw new Error('数据库备份写入失败', { cause: error })
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
}

/** Build a complete `.memora.gz` archive: all documents plus a hot SQLite copy. */
export function buildFullArchiveBuffer(home, store, options = {}) {
	const resolvedHome = home ?? resolveSoulHome()
	const exportedAt = new Date().toISOString()
	const exported = buildJsonExport(resolvedHome, store)
	const envelope = {
		format: 'dsh-memora-archive',
		version: 1,
		exportedAt,
		documents: exported.documents,
		dbBase64: backupDatabase(store).toString('base64'),
	}
	const limit = Number.isFinite(options.maxUncompressedBytes) && options.maxUncompressedBytes > 0
		? Math.floor(options.maxUncompressedBytes)
		: MAX_ARCHIVE_UNCOMPRESSED_BYTES
	const payload = Buffer.from(JSON.stringify(envelope), 'utf8')
	if (payload.length > limit) {
		throw Object.assign(new Error('归档未压缩体积超过上限，无法打包导出'), { code: 'archive_too_large' })
	}
	return gzipSync(payload)
}

function archiveFail(error, code) {
	return { ok: false, error, code }
}

function isWithinDir(parent, candidate) {
	const p = resolve(parent)
	const c = resolve(candidate)
	return c === p || c.startsWith(p + sep)
}

function isValidArchiveTopic(topic) {
	return (
		typeof topic === 'string' &&
		topic !== '' &&
		topic === topicSlug(topic) &&
		!/[/\\]|\.\./.test(topic)
	)
}

function buildArchiveRestorePlan(resolvedHome, paths, documents) {
	if (typeof documents !== 'object' || documents === null || Array.isArray(documents)) {
		return archiveFail('归档缺少合法的 documents 字段', 'invalid_document')
	}
	const plan = []
	for (const [key, filePath, label] of [
		['identity', paths.identity, 'IDENTITY.md'],
		['soul', paths.soul, 'SOUL.md'],
		['globalMemory', paths.globalMemory, 'MEMORY.md'],
	]) {
		const raw = documents[key]
		const content = raw === undefined || raw === null ? '' : raw
		if (typeof content !== 'string') return archiveFail(label + ' 内容不是字符串', 'invalid_document')
		if (!isWithinDir(paths.root, filePath)) return archiveFail('归档文档路径越界', 'invalid_path')
		plan.push({ kind: key, filePath, content })
	}
	if (documents.globalTopics !== undefined && documents.globalTopics !== null && !Array.isArray(documents.globalTopics)) {
		return archiveFail('归档的全局专题不是数组', 'invalid_topic')
	}
	const addTopics = (topics, scopeKey, workspaceName, prefix) => {
		for (const entry of topics) {
			if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
				return archiveFail(prefix + ' 专题条目不是对象', 'invalid_topic')
			}
			if (!isValidArchiveTopic(entry.topic)) {
				return archiveFail(prefix + ' 含非法专题名称：' + String(entry.topic ?? ''), 'invalid_topic')
			}
			if (typeof entry.content !== 'string') {
				return archiveFail(prefix + ' 专题内容不是字符串', 'invalid_topic')
			}
			const loc = scopeKey === null
				? resolveTopicLocation(resolvedHome, { topic: entry.topic })
				: resolveTopicLocation(resolvedHome, { scopeKey, workspaceName, topic: entry.topic })
			const baseDir = scopeKey === null ? join(paths.root, 'topics') : paths.workspacesDir
			if (loc === null || !isWithinDir(baseDir, loc.path)) {
				return archiveFail(prefix + ' 专题路径越界', 'invalid_path')
			}
			plan.push({ kind: 'topic', filePath: loc.path, content: entry.content })
		}
		return null
	}
	if (documents.workspaces !== undefined && documents.workspaces !== null && !Array.isArray(documents.workspaces)) {
		return archiveFail('归档的工作区列表不是数组', 'invalid_scope')
	}
	for (const entry of Array.isArray(documents.workspaces) ? documents.workspaces : []) {
		if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
			return archiveFail('归档的工作区条目不是对象', 'invalid_scope')
		}
		const scopeKey = typeof entry.scopeKey === 'string' ? entry.scopeKey.trim() : ''
		if (!isValidWorkspaceScopeKey(scopeKey)) return archiveFail('归档包含无效的工作区标识', 'invalid_scope')
		const raw = entry.content
		const content = raw === undefined || raw === null ? '' : raw
		if (typeof content !== 'string') return archiveFail('工作区记忆内容不是字符串', 'invalid_document')
		const workspaceName = typeof entry.workspaceName === 'string' ? entry.workspaceName : ''
		const loc = resolveWorkspaceMemoryLocation(resolvedHome, { scopeKey, workspaceName })
		if (loc === null || !isWithinDir(paths.workspacesDir, loc.path)) {
			return archiveFail('归档工作区路径越界', 'invalid_scope')
		}
		plan.push({ kind: 'workspace', filePath: loc.path, content })
		if (entry.topics !== undefined && entry.topics !== null && !Array.isArray(entry.topics)) {
			return archiveFail('工作区专题不是数组', 'invalid_topic')
		}
		const failed = addTopics(entry.topics ?? [], scopeKey, workspaceName, 'workspaces/' + scopeKey + '/topics/')
		if (failed !== null) return failed
	}
	const failed = addTopics(documents.globalTopics ?? [], null, '', 'topics/')
	if (failed !== null) return failed
	return { ok: true, plan }
}

/**
 * Remove topic and workspace Markdown files that are not part of the archive's
 * restore plan, so restoring behaves as a clean mirror instead of a merge. Only
 * paths inside the memory root are touched, and only after the pre-restore
 * backup already exists.
 */
function pruneOrphanRestoredFiles(paths, plannedSet) {
	let pruned = 0
	const dropOrphan = (targetPath) => {
		const resolvedTarget = resolve(targetPath)
		if (!isWithinDir(paths.root, resolvedTarget)) return
		if (plannedSet.has(resolvedTarget)) return
		rmSync(resolvedTarget, { force: true })
		pruned += 1
	}
	const pruneTopicsDir = (topicsDir) => {
		if (!existsSync(topicsDir)) return
		for (const entry of readdirSync(topicsDir, { withFileTypes: true })) {
			if (!entry.isFile() || !entry.name.endsWith('.md')) continue
			dropOrphan(join(topicsDir, entry.name))
		}
	}
	const removeEmptyDir = (dir) => {
		const resolvedDir = resolve(dir)
		if (resolvedDir === resolve(paths.root) || !isWithinDir(paths.root, resolvedDir)) return
		if (existsSync(resolvedDir) && readdirSync(resolvedDir).length === 0) {
			rmSync(resolvedDir, { recursive: true, force: true })
		}
	}
	pruneTopicsDir(join(paths.root, MUSE_TOPICS_DIR))
	if (existsSync(paths.workspacesDir)) {
		for (const entry of readdirSync(paths.workspacesDir, { withFileTypes: true })) {
			if (!entry.isDirectory()) continue
			const wsDir = join(paths.workspacesDir, entry.name)
			const wsMemory = join(wsDir, MUSE_MEMORY_FILE)
			if (existsSync(wsMemory)) dropOrphan(wsMemory)
			const wsTopics = join(wsDir, MUSE_TOPICS_DIR)
			pruneTopicsDir(wsTopics)
			try {
				removeEmptyDir(wsTopics)
				removeEmptyDir(wsDir)
			} catch {
				// Best-effort cleanup of now-empty workspace directories.
			}
		}
	}
	return pruned
}

/**
 * Validate and restore a `.memora.gz` archive.
 *
 * Every format, SQLite header, scope key, topic and path boundary check runs
 * before the current store is closed or any file is touched. A sibling
 * `mind-pre-restore-<ts>` copy is then made before documents and `mind.db` are
 * replaced atomically. Topic and workspace Markdown files absent from the
 * archive, plus stale `mind.vec.bin` vector caches, are pruned.
 */
export function restoreFullArchiveBuffer(home, buffer, options = {}) {
	const resolvedHome = home ?? resolveSoulHome()
	let bytes
	if (Buffer.isBuffer(buffer)) bytes = buffer
	else if (buffer instanceof Uint8Array) bytes = Buffer.from(buffer)
	else if (buffer instanceof ArrayBuffer) bytes = Buffer.from(new Uint8Array(buffer))
	else return archiveFail('归档内容不是二进制数据', 'invalid_archive')
	if (bytes.length === 0) return archiveFail('归档内容为空', 'invalid_gzip')
	const maxOutputLength = Number.isFinite(options?.maxOutputLength) && options.maxOutputLength > 0
		? Math.floor(options.maxOutputLength)
		: MAX_ARCHIVE_UNCOMPRESSED_BYTES
	let jsonText
	try {
		jsonText = gunzipSync(bytes, { maxOutputLength }).toString('utf8')
	} catch (error) {
		if (error?.code === 'ERR_BUFFER_TOO_LARGE') {
			return archiveFail('归档解压后超过大小上限，无法恢复', 'archive_too_large')
		}
		return archiveFail('归档压缩数据损坏或无法解压', 'invalid_gzip')
	}
	let envelope
	try {
		envelope = JSON.parse(jsonText)
	} catch {
		return archiveFail('归档内容不是合法 JSON', 'invalid_json')
	}
	if (typeof envelope !== 'object' || envelope === null || Array.isArray(envelope)) {
		return archiveFail('归档格式无效', 'invalid_format')
	}
	if (envelope.format !== 'dsh-memora-archive') return archiveFail('不是 dsh-memora 整包归档', 'invalid_format')
	if (envelope.version !== 1) return archiveFail('不支持的归档版本', 'invalid_version')
	const paths = resolveMusePaths(resolvedHome)
	const planResult = buildArchiveRestorePlan(resolvedHome, paths, envelope.documents)
	if (!planResult.ok) return planResult
	if (typeof envelope.dbBase64 !== 'string') return archiveFail('归档缺少数据库内容', 'invalid_database')
	const compactDb = envelope.dbBase64.replace(/\s+/g, '')
	if (compactDb === '' || compactDb.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(compactDb)) {
		return archiveFail('归档数据库编码无效', 'invalid_database')
	}
	const dbBuffer = Buffer.from(compactDb, 'base64')
	if (dbBuffer.length < 16 || dbBuffer.subarray(0, 16).toString('latin1') !== 'SQLite format 3\0') {
		return archiveFail('归档数据库不是有效的 SQLite 文件', 'invalid_database')
	}
	const exportedAt = typeof envelope.exportedAt === 'string' ? envelope.exportedAt : null
	const dbPath = resolveSoulDbPath(resolvedHome)
	const legacyTopDbPath = join(resolvedHome, 'mind.db')
	const dbTargets = [dbPath]
	if (resolve(legacyTopDbPath) !== resolve(dbPath) && existsSync(legacyTopDbPath)) dbTargets.push(legacyTopDbPath)
	const nowMs = Number.isFinite(options?.now) ? options.now : Date.now()
	let backupDir = join(dirname(paths.root), 'mind-pre-restore-' + nowMs)
	let bump = 0
	while (existsSync(backupDir)) {
		bump += 1
		backupDir = join(dirname(paths.root), 'mind-pre-restore-' + (nowMs + bump))
	}
	try {
		if (existsSync(paths.root)) cpSync(paths.root, backupDir, { recursive: true, force: true })
		else mkdirSync(backupDir, { recursive: true })
		if (dbTargets.length > 1 && !existsSync(join(backupDir, 'mind.db'))) {
			cpSync(legacyTopDbPath, join(backupDir, 'mind.db'), { force: true })
		}
	} catch (error) {
		return archiveFail('恢复前备份失败：' + String(error?.message ?? error), 'backup_failed')
	}
	let shouldReopen = false
	try {
		if (typeof options?.closeStore === 'function') {
			options.closeStore()
			shouldReopen = true
		}
		resetMuseFileCache()
		resetIdentityCache()
		const plannedSet = new Set(planResult.plan.map((item) => resolve(item.filePath)))
		const prunedFiles = pruneOrphanRestoredFiles(paths, plannedSet)
		for (const item of planResult.plan) {
			mkdirSync(dirname(item.filePath), { recursive: true })
			atomicWriteFileStrict(item.filePath, item.content, 'utf8')
		}
		for (const targetDb of dbTargets) {
			mkdirSync(dirname(targetDb), { recursive: true })
			rmSync(targetDb + '-wal', { force: true })
			rmSync(targetDb + '-shm', { force: true })
			rmSync(join(dirname(targetDb), 'mind.vec.bin'), { force: true })
			atomicWriteFileStrict(targetDb, dbBuffer)
		}
		resetMuseFileCache()
		resetIdentityCache()
		if (typeof options?.reopenStore === 'function') {
			options.reopenStore()
			shouldReopen = false
		}
		return { ok: true, restoredDocs: planResult.plan.length, prunedFiles, backupDir, exportedAt }
	} catch (error) {
		resetMuseFileCache()
		resetIdentityCache()
		if (shouldReopen) {
			try {
				options.reopenStore?.()
			} catch {
				// Best-effort reopen after a failed restore.
			}
		}
		return {
			ok: false,
			error: '恢复归档失败：' + String(error?.message ?? error),
			code: 'restore_failed',
			backupDir,
		}
	}
}

/**
 * Restore one exported document set, atomically.
 *
 * Phase 1 validates the whole package and builds the write plan without
 * touching disk; phase 2 writes it and refreshes the identity caches in a
 * `finally`. The HTTP envelope stays with the caller, so this returns a plain
 * `{ status, body }`.
 *
 * @param options - `{ data, resolvedHome, store, onIdentitySaved, recordPanelActivity }`.
 * @returns `{ status, body }`; on success `body` is `{ ok: true, imported }`.
 */
export function handleImportJson({ data, resolvedHome, store, onIdentitySaved, recordPanelActivity }) {
	const refuse = (error, code, document) => ({ status: 400, body: { ok: false, error, code, document } })
	if (typeof data !== 'object' || data === null || Array.isArray(data)) {
		return { status: 400, body: { ok: false, error: '导入数据不是合法的 JSON 对象' } }
	}
	const documents = data.documents
	if (typeof documents !== 'object' || documents === null || Array.isArray(documents)) {
		return { status: 400, body: { ok: false, error: '导入数据缺少 documents 字段' } }
	}
	if (documents.workspaces !== undefined && documents.workspaces !== null && !Array.isArray(documents.workspaces)) {
		return { status: 400, body: { ok: false, error: 'documents.workspaces 必须是数组' } }
	}
	const paths = resolveMusePaths(resolvedHome)
	const imported = { identity: false, soul: false, globalMemory: false, workspaces: 0 }

	// Phase 1: validate the whole package and build the write plan without touching
	// disk, so one bad item can never leave a half-imported home behind.
	const plan = []
	const screen = (content, label) => {
		const hit = detectSecret(content)
		return hit === null ? null : refuse(secretRefusal(hit), 'secret_refused', label)
	}
	const optionalText = (value) => (value === undefined || value === null ? '' : value)

	for (const [key, filePath, label] of [
		['identity', paths.identity, 'IDENTITY.md'],
		['soul', paths.soul, 'SOUL.md'],
		['globalMemory', paths.globalMemory, 'MEMORY.md'],
	]) {
		const content = optionalText(documents[key])
		if (typeof content !== 'string') return refuse('导入文档内容不是字符串', 'invalid_document', label)
		if (content.trim() === '') continue
		const refused = screen(content, label)
		if (refused !== null) return refused
		plan.push({ kind: key, filePath, label, content })
	}

	if (documents.globalTopics !== undefined && documents.globalTopics !== null && !Array.isArray(documents.globalTopics)) {
		return { status: 400, body: { ok: false, error: 'documents.globalTopics 必须是数组' } }
	}

	const planTopics = (topics, scopeKey, labelPrefix) => {
		for (const tEntry of topics) {
			if (typeof tEntry !== 'object' || tEntry === null || Array.isArray(tEntry)) {
				return refuse('专题条目不是对象', 'invalid_topic', labelPrefix)
			}
			if (typeof tEntry.topic !== 'string' || typeof tEntry.content !== 'string') {
				return refuse('专题条目缺少 topic 或 content 字符串', 'invalid_topic', labelPrefix)
			}
			if (tEntry.content.trim() === '') continue
			const tLoc = scopeKey === null
				? resolveTopicLocation(resolvedHome, { topic: tEntry.topic })
				: resolveTopicLocation(resolvedHome, { scopeKey, topic: tEntry.topic })
			if (tLoc === null) return refuse('无效的专题名称：' + tEntry.topic, 'invalid_topic', labelPrefix)
			const label = labelPrefix + tLoc.topic + '.md'
			const refused = screen(tEntry.content, label)
			if (refused !== null) return refused
			plan.push({ kind: 'topic', filePath: tLoc.path, label, content: tEntry.content })
		}
		return null
	}

	for (const entry of Array.isArray(documents.workspaces) ? documents.workspaces : []) {
		if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
			return { status: 400, body: { ok: false, error: '项目记忆条目不是对象' } }
		}
		const scopeKey = typeof entry.scopeKey === 'string' ? entry.scopeKey.trim() : ''
		if (!isValidWorkspaceScopeKey(scopeKey)) {
			return { status: 400, body: { ok: false, error: '无效的工作区标识', code: 'invalid_scope' } }
		}
		const content = optionalText(entry.content)
		if (typeof content !== 'string') {
			return refuse('项目记忆内容不是字符串', 'invalid_document', 'workspaces/' + scopeKey + '/MEMORY.md')
		}
		if (content.trim() !== '') {
			const loc = resolveWorkspaceMemoryLocation(resolvedHome, {
				scopeKey,
				workspaceName: typeof entry.workspaceName === 'string' ? entry.workspaceName : '',
			})
			if (loc === null) return { status: 400, body: { ok: false, error: '无效的工作区标识', code: 'invalid_scope' } }
			const label = 'workspaces/' + scopeKey + '/MEMORY.md'
			const refused = screen(content, label)
			if (refused !== null) return refused
			plan.push({ kind: 'workspace', filePath: loc.path, label, content })
		}
		if (entry.topics !== undefined && entry.topics !== null && !Array.isArray(entry.topics)) {
			return { status: 400, body: { ok: false, error: '项目专题必须是数组', code: 'invalid_topic' } }
		}
		if (Array.isArray(entry.topics)) {
			const failed = planTopics(entry.topics, scopeKey, 'workspaces/' + scopeKey + '/topics/')
			if (failed !== null) return failed
		}
	}

	if (Array.isArray(documents.globalTopics)) {
		const failed = planTopics(documents.globalTopics, null, 'topics/')
		if (failed !== null) return failed
	}

	// Phase 2: every item passed. Before touching any target file, snapshot the
	// current pre-image of each file so an import can be undone verbatim. A
	// snapshot failure aborts before a single write happens.
	let snapshotId = null
	if (plan.length > 0) {
		const preimages = []
		const seenPaths = new Set()
		for (const item of plan) {
			if (seenPaths.has(item.filePath)) continue
			seenPaths.add(item.filePath)
			const current = readMuseFile(item.filePath)
			preimages.push({
				path: item.filePath,
				existed: current.exists === true,
				content: current.exists === true ? current.content : '',
			})
		}
		try {
			const snapshot = createConsolidateSnapshot(resolvedHome, preimages, { kind: 'import-json' })
			snapshotId = snapshot.snapshotId
		} catch (error) {
			return {
				status: 500,
				body: {
					ok: false,
					code: 'snapshot_failed',
					error: '导入前快照创建失败，已中止导入：' + String(error?.message ?? error),
				},
			}
		}
	}

	const applied = []
	try {
		for (const item of plan) {
			const saved = writeMuseFile(item.filePath, item.content, { checkSecret: false })
			if (!saved.ok) throw new Error(saved.message || '导入失败')
			applied.push(item)
			if (item.kind === 'workspace') imported.workspaces += 1
			else if (item.kind === 'topic') imported.topics = (imported.topics ?? 0) + 1
			else imported[item.kind] = true
		}
	} catch (error) {
		let rollback = { ok: true }
		if (snapshotId) rollback = undoConsolidation({ home: resolvedHome, snapshotId })
		resetMuseFileCache()
		if (imported.identity || imported.soul) {
			resetIdentityCache()
			if (typeof onIdentitySaved === 'function') onIdentitySaved()
		}
		return {
			status: 500,
			body: {
				ok: false,
				code: rollback.ok ? 'import_rolled_back' : 'import_rollback_failed',
				error: rollback.ok
					? '导入失败，已回滚到导入前状态：' + String(error?.message ?? error)
					: '导入失败，自动回滚也失败；请用快照 ' + snapshotId + ' 手动恢复：' + String(error?.message ?? error),
				snapshotId,
				rollbackOk: rollback.ok === true,
				applied: applied.length,
			},
		}
	} finally {
		if (imported.identity || imported.soul) {
			resetIdentityCache()
			if (typeof onIdentitySaved === 'function') onIdentitySaved()
		}
	}
	try {
		syncDocumentLedger({ home: resolvedHome, store })
	} catch {
		// Best-effort ledger refresh after import.
	}
	const importedCount =
		(imported.identity ? 1 : 0) +
		(imported.soul ? 1 : 0) +
		(imported.globalMemory ? 1 : 0) +
		imported.workspaces +
		(imported.topics ?? 0)
	recordPanelActivity({
		actor: 'user',
		kind: 'import',
		title: '导入了 JSON 备份',
		subtitle: '共 ' + importedCount + ' 份文档',
		target: '',
		detail: { ...imported, snapshotId },
	})
	return { status: 200, body: { ok: true, imported, snapshotId } }
}
