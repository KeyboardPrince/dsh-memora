import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { gunzipSync, gzipSync } from 'node:zlib'

import { resolveMusePaths } from '../src/muse-files.js'
import { buildFullArchiveBuffer, restoreFullArchiveBuffer } from '../src/panel-export.js'
import { openStore } from '../src/store.js'

test('buildFullArchiveBuffer and restoreFullArchiveBuffer round-trip docs, topics, and mind.db with pre-restore backup', () => {
	const srcHome = mkdtempSync(join(tmpdir(), 'memora-arch-src-'))
	const dstHome = mkdtempSync(join(tmpdir(), 'memora-arch-dst-'))
	let srcStore = openStore(join(srcHome, 'mind.db'))
	let dstStore = openStore(join(dstHome, 'mind.db'))
	try {
		const srcPaths = resolveMusePaths(srcHome)
		mkdirSync(join(srcPaths.root, 'topics'), { recursive: true })
		writeFileSync(srcPaths.globalMemory, '# 全体记忆\n- 来源机器测试条目\n', 'utf8')
		writeFileSync(join(srcPaths.root, 'topics', '迁移专题.md'), '# 迁移专题\n- 专题内容\n', 'utf8')
		const rawId = srcStore.insertRaw({ text: '迁移的原话记录 12345', role: 'user' })

		const archive = buildFullArchiveBuffer(srcHome, srcStore)
		assert.ok(Buffer.isBuffer(archive) && archive.length > 100)

		// Put existing data in destination to verify pre-restore backup
		const dstPaths = resolveMusePaths(dstHome)
		mkdirSync(dstPaths.root, { recursive: true })
		writeFileSync(dstPaths.globalMemory, '# 旧机器记忆\n', 'utf8')

		const res = restoreFullArchiveBuffer(dstHome, archive, {
			closeStore: () => { dstStore.close(); dstStore = null },
			reopenStore: () => { dstStore = openStore(join(dstHome, 'mind.db')) },
		})
		assert.equal(res.ok, true)
		assert.ok(res.backupDir && existsSync(res.backupDir), 'pre-restore backup dir must exist')
		assert.match(readFileSync(dstPaths.globalMemory, 'utf8'), /来源机器测试条目/)
		assert.match(readFileSync(join(dstPaths.root, 'topics', '迁移专题.md'), 'utf8'), /专题内容/)
		assert.ok(dstStore.getRaw(rawId), 'restored mind.db must contain original raw row')
	} finally {
		srcStore?.close()
		dstStore?.close()
		rmSync(srcHome, { recursive: true, force: true })
		rmSync(dstHome, { recursive: true, force: true })
	}
})

test('buildFullArchiveBuffer and restoreFullArchiveBuffer preserve topic-only workspaces without MEMORY.md', () => {
	const srcHome = mkdtempSync(join(tmpdir(), 'memora-arch-topic-only-src-'))
	const dstHome = mkdtempSync(join(tmpdir(), 'memora-arch-topic-only-dst-'))
	const srcStore = openStore(join(srcHome, 'mind', 'mind.db'))
	try {
		const srcPaths = resolveMusePaths(srcHome)
		const workspaceDir = join(srcPaths.root, 'workspaces', 'deploy-0123456789ab')
		mkdirSync(join(workspaceDir, 'topics'), { recursive: true })
		const topicContent = '# 部署专题\n- 只有专题，没有 MEMORY.md\n'
		writeFileSync(join(workspaceDir, 'topics', 'deploy.md'), topicContent, 'utf8')

		const archive = buildFullArchiveBuffer(srcHome, srcStore)
		const res = restoreFullArchiveBuffer(dstHome, archive)
		assert.equal(res.ok, true)
		assert.equal(res.prunedFiles, 0)

		const dstPaths = resolveMusePaths(dstHome)
		const restoredWorkspace = join(dstPaths.root, 'workspaces', 'deploy-0123456789ab')
		assert.equal(readFileSync(join(restoredWorkspace, 'topics', 'deploy.md'), 'utf8'), topicContent)
		assert.equal(existsSync(join(restoredWorkspace, 'MEMORY.md')), false, 'restore must not fabricate an empty MEMORY.md')
	} finally {
		srcStore.close()
		rmSync(srcHome, { recursive: true, force: true })
		rmSync(dstHome, { recursive: true, force: true })
	}
})

test('restoreFullArchiveBuffer rejects a SQLite payload that fails PRAGMA quick_check without touching the destination', () => {
	const home = mkdtempSync(join(tmpdir(), 'memora-arch-quickcheck-'))
	let store = null
	try {
		const paths = resolveMusePaths(home)
		mkdirSync(paths.root, { recursive: true })
		const dbPath = join(paths.root, 'mind.db')
		store = openStore(dbPath)
		const keptId = store.insertRaw({ text: '必须原样保留的记录', role: 'user' })
		const beforeBytes = readFileSync(dbPath)

		const brokenDb = Buffer.concat([Buffer.from('SQLite format 3\0', 'latin1'), Buffer.alloc(4096, 0x5a)])
		const payload = gzipSync(
			Buffer.from(JSON.stringify({
				format: 'dsh-memora-archive',
				version: 1,
				documents: { globalTopics: [] },
				dbBase64: brokenDb.toString('base64'),
			})),
		)
		let closed = 0
		const res = restoreFullArchiveBuffer(home, payload, {
			closeStore: () => {
				closed += 1
				store.close()
				store = null
			},
		})
		assert.equal(res.ok, false)
		assert.equal(res.code, 'invalid_database')
		assert.equal(closed, 0, 'invalid archive is rejected before closing the live store')
		assert.deepEqual(readFileSync(dbPath), beforeBytes, 'existing mind.db bytes stay intact')
		assert.ok(store.getRaw(keptId), 'existing database remains readable')

		// Also verify a real multi-page SQLite DB whose middle page is corrupted fails PRAGMA quick_check.
		const multiPageHome = mkdtempSync(join(tmpdir(), 'memora-arch-multipage-'))
		try {
			const mpStore = openStore(join(multiPageHome, 'mp.db'))
			for (let i = 0; i < 60; i += 1) {
				mpStore.insertRaw({ text: `page-filler-${i}-` + 'x'.repeat(300), role: 'user' })
			}
			const validArchive = buildFullArchiveBuffer(multiPageHome, mpStore)
			mpStore.close()
			const env = JSON.parse(gunzipSync(validArchive).toString('utf8'))
			const realDbBytes = Buffer.from(env.dbBase64, 'base64')
			assert.ok(realDbBytes.length >= 16384, 'fixture DB must span multiple 4096-byte pages')
			// Corrupt page 3 from its B-tree page header onward while keeping the 100-byte SQLite file header completely valid.
			realDbBytes.fill(0xff, 8192, 8192 + 1900)
			const pageCorruptArchive = gzipSync(Buffer.from(JSON.stringify({ ...env, dbBase64: realDbBytes.toString('base64') })))
			const res2 = restoreFullArchiveBuffer(home, pageCorruptArchive, {
				closeStore: () => {
					closed += 1
					store.close()
					store = null
				},
			})
			assert.equal(res2.ok, false)
			assert.equal(res2.code, 'invalid_database')
			assert.equal(closed, 0, 'page-corrupted archive is also rejected before closing live store')
			assert.deepEqual(readFileSync(dbPath), beforeBytes, 'existing mind.db still intact after page-corrupt rejection')
		} finally {
			rmSync(multiPageHome, { recursive: true, force: true })
		}
	} finally {
		try { store?.close() } catch {}
		rmSync(home, { recursive: true, force: true })
	}
})

test('buildFullArchiveBuffer throws archive_too_large when uncompressed JSON exceeds limit', () => {
	const home = mkdtempSync(join(tmpdir(), 'memora-arch-limit-'))
	const store = openStore(join(home, 'mind.db'))
	try {
		assert.throws(
			() => buildFullArchiveBuffer(home, store, { maxUncompressedBytes: 64 }),
			(error) => error?.code === 'archive_too_large',
		)
		const archive = buildFullArchiveBuffer(home, store)
		assert.ok(Buffer.isBuffer(archive))
	} finally {
		store.close()
		rmSync(home, { recursive: true, force: true })
	}
})

test('restoreFullArchiveBuffer distinguishes archive_too_large from invalid_gzip', () => {
	const srcHome = mkdtempSync(join(tmpdir(), 'memora-arch-limit-src-'))
	const dstHome = mkdtempSync(join(tmpdir(), 'memora-arch-limit-dst-'))
	const srcStore = openStore(join(srcHome, 'mind.db'))
	try {
		const archive = buildFullArchiveBuffer(srcHome, srcStore)
		const tooLarge = restoreFullArchiveBuffer(dstHome, archive, { maxOutputLength: 64 })
		assert.equal(tooLarge.ok, false)
		assert.equal(tooLarge.code, 'archive_too_large')
		const corrupt = restoreFullArchiveBuffer(dstHome, Buffer.from('not-gzip'))
		assert.equal(corrupt.ok, false)
		assert.equal(corrupt.code, 'invalid_gzip')
	} finally {
		srcStore.close()
		rmSync(srcHome, { recursive: true, force: true })
		rmSync(dstHome, { recursive: true, force: true })
	}
})

test('restoreFullArchiveBuffer rejects corrupt gzip, bad SQLite header, and path traversal without touching disk', () => {
	const home = mkdtempSync(join(tmpdir(), 'memora-arch-bad-'))
	try {
		const paths = resolveMusePaths(home)
		mkdirSync(paths.root, { recursive: true })
		writeFileSync(paths.globalMemory, '# 原样保留\n', 'utf8')

		const r1 = restoreFullArchiveBuffer(home, Buffer.from('not-gzip'))
		assert.equal(r1.ok, false)

		const badPayload = gzipSync(
			Buffer.from(JSON.stringify({
				format: 'dsh-memora-archive',
				version: 1,
				documents: { globalTopics: [{ topic: '../escape', content: 'x' }] },
				dbBase64: Buffer.from('not-sqlite').toString('base64'),
			})),
		)
		const r2 = restoreFullArchiveBuffer(home, badPayload)
		assert.equal(r2.ok, false)
		assert.equal(readFileSync(paths.globalMemory, 'utf8'), '# 原样保留\n')
	} finally {
		rmSync(home, { recursive: true, force: true })
	}
})

test('restoreFullArchiveBuffer prunes post-backup orphan topics, orphan workspaces, and stale mind.vec.bin', () => {
	const srcHome = mkdtempSync(join(tmpdir(), 'memora-arch-prune-src-'))
	const dstHome = mkdtempSync(join(tmpdir(), 'memora-arch-prune-dst-'))
	let srcStore = openStore(join(srcHome, 'mind.db'))
	let dstStore = openStore(join(dstHome, 'mind.db'))
	try {
		// Archive contains only MEMORY.md and topics/keep.md.
		const srcPaths = resolveMusePaths(srcHome)
		mkdirSync(join(srcPaths.root, 'topics'), { recursive: true })
		writeFileSync(srcPaths.globalMemory, '# 全体记忆\n- 来源条目\n', 'utf8')
		writeFileSync(join(srcPaths.root, 'topics', 'keep.md'), '# 保留专题\n- 保留内容\n', 'utf8')
		const archive = buildFullArchiveBuffer(srcHome, srcStore)

		// Destination holds topics and a workspace created after the backup.
		const dstPaths = resolveMusePaths(dstHome)
		mkdirSync(join(dstPaths.root, 'topics'), { recursive: true })
		writeFileSync(join(dstPaths.root, 'topics', 'keep.md'), '# 改动过的专题\n', 'utf8')
		writeFileSync(join(dstPaths.root, 'topics', 'orphan-later.md'), '# 残留专题\n- 备份后新建\n', 'utf8')
		const orphanWs = join(dstPaths.workspacesDir, 'ws_orphan_1234')
		mkdirSync(join(orphanWs, 'topics'), { recursive: true })
		writeFileSync(join(orphanWs, 'MEMORY.md'), '# 残留工作区\n', 'utf8')
		writeFileSync(join(orphanWs, 'topics', 'extra.md'), '# 残留工作区专题\n', 'utf8')
		writeFileSync(join(dstPaths.root, 'mind.vec.bin'), 'stale-vec', 'utf8')
		writeFileSync(join(dstHome, 'mind.vec.bin'), 'stale-legacy-vec', 'utf8')

		const res = restoreFullArchiveBuffer(dstHome, archive, {
			closeStore: () => { dstStore.close(); dstStore = null },
			reopenStore: () => { dstStore = openStore(join(dstHome, 'mind.db')) },
		})
		assert.equal(res.ok, true)
		assert.ok(res.prunedFiles >= 3, 'three orphan documents must be pruned, got ' + res.prunedFiles)
		assert.equal(existsSync(join(dstPaths.root, 'topics', 'keep.md')), true)
		assert.equal(existsSync(join(dstPaths.root, 'topics', 'orphan-later.md')), false)
		assert.equal(existsSync(orphanWs), false)
		assert.equal(existsSync(join(dstPaths.root, 'mind.vec.bin')), false)
		assert.equal(existsSync(join(dstHome, 'mind.vec.bin')), false)
		// Everything pruned stays recoverable inside the pre-restore backup.
		assert.equal(existsSync(join(res.backupDir, 'topics', 'orphan-later.md')), true)
		assert.equal(existsSync(join(res.backupDir, 'workspaces', 'ws_orphan_1234', 'MEMORY.md')), true)
		assert.equal(existsSync(join(res.backupDir, 'workspaces', 'ws_orphan_1234', 'topics', 'extra.md')), true)
		assert.equal(existsSync(join(res.backupDir, 'topics', 'keep.md')), true)
	} finally {
		srcStore?.close()
		dstStore?.close()
		rmSync(srcHome, { recursive: true, force: true })
		rmSync(dstHome, { recursive: true, force: true })
	}
})

test('restoreFullArchiveBuffer rolls back pruned files from backupDir on mid-write failure', () => {
	const srcHome = mkdtempSync(join(tmpdir(), 'memora-arch-rb-src-'))
	const dstHome = mkdtempSync(join(tmpdir(), 'memora-arch-rb-dst-'))
	let srcStore = openStore(join(srcHome, 'mind.db'))
	let dstStore = openStore(join(dstHome, 'mind.db'))
	try {
		const srcPaths = resolveMusePaths(srcHome)
		mkdirSync(join(srcPaths.root, 'topics'), { recursive: true })
		writeFileSync(srcPaths.globalMemory, '# 新记忆\n', 'utf8')
		writeFileSync(join(srcPaths.root, 'topics', 'keep.md'), '# 新专题\n', 'utf8')
		const archive = buildFullArchiveBuffer(srcHome, srcStore)

		const dstPaths = resolveMusePaths(dstHome)
		mkdirSync(join(dstPaths.root, 'topics'), { recursive: true })
		writeFileSync(dstPaths.globalMemory, '# 原始记忆\n', 'utf8')
		writeFileSync(join(dstPaths.root, 'topics', 'keep.md'), '# 原始专题\n', 'utf8')
		writeFileSync(join(dstPaths.root, 'topics', 'orphan.md'), '# 必须回滚保留\n', 'utf8')

		let calls = 0
		const res = restoreFullArchiveBuffer(dstHome, archive, {
			closeStore: () => { dstStore.close(); dstStore = null },
			reopenStore: () => { dstStore = openStore(join(dstHome, 'mind.db')) },
			_onBeforeWrite: () => {
				calls += 1
				if (calls === 2) throw new Error('simulated disk full')
			},
		})
		assert.equal(res.ok, false)
		assert.equal(res.code, 'restore_failed')
		assert.equal(readFileSync(dstPaths.globalMemory, 'utf8'), '# 原始记忆\n', 'globalMemory rolled back')
		assert.equal(readFileSync(join(dstPaths.root, 'topics', 'keep.md'), 'utf8'), '# 原始专题\n', 'keep.md rolled back')
		assert.equal(readFileSync(join(dstPaths.root, 'topics', 'orphan.md'), 'utf8'), '# 必须回滚保留\n', 'pruned orphan restored')
	} finally {
		srcStore?.close()
		dstStore?.close()
		rmSync(srcHome, { recursive: true, force: true })
		rmSync(dstHome, { recursive: true, force: true })
	}
})

test('restoreFullArchiveBuffer keeps legacy top-level mind.db and root mind.db isolated on rollback', () => {
	const srcHome = mkdtempSync(join(tmpdir(), 'memora-arch-dual-src-'))
	const dstHome = mkdtempSync(join(tmpdir(), 'memora-arch-dual-dst-'))
	let srcStore = openStore(join(srcHome, 'mind.db'))
	try {
		const srcPaths = resolveMusePaths(srcHome)
		mkdirSync(srcPaths.root, { recursive: true })
		writeFileSync(srcPaths.globalMemory, '# 新记忆\n', 'utf8')
		const archive = buildFullArchiveBuffer(srcHome, srcStore)

		const dstPaths = resolveMusePaths(dstHome)
		mkdirSync(dstPaths.root, { recursive: true })
		writeFileSync(dstPaths.globalMemory, '# 原始记忆\n', 'utf8')
		// Legacy top-level mind.db and nested mind/mind.db hold distinct bytes.
		const legacyDbPath = join(dstHome, 'mind.db')
		const nestedDbPath = join(dstPaths.root, 'mind.db')
		writeFileSync(legacyDbPath, 'LEGACY-DB-BYTES', 'utf8')
		writeFileSync(nestedDbPath, 'NESTED-DB-BYTES', 'utf8')

		const res = restoreFullArchiveBuffer(dstHome, archive, {
			_onBeforeWrite: () => { throw new Error('boom') },
		})
		assert.equal(res.ok, false)
		assert.equal(readFileSync(legacyDbPath, 'utf8'), 'LEGACY-DB-BYTES', 'legacy top mind.db stays isolated')
		assert.equal(readFileSync(nestedDbPath, 'utf8'), 'NESTED-DB-BYTES', 'nested mind.db stays isolated')

		// When nested mind/mind.db did not exist originally, rollback must not fabricate it from legacy top mind.db.
		rmSync(nestedDbPath, { force: true })
		const res2 = restoreFullArchiveBuffer(dstHome, archive, {
			_onBeforeWrite: () => { throw new Error('boom2') },
		})
		assert.equal(res2.ok, false)
		assert.equal(readFileSync(legacyDbPath, 'utf8'), 'LEGACY-DB-BYTES', 'legacy top mind.db restored')
		assert.equal(existsSync(nestedDbPath), false, 'nested mind.db is not fabricated on rollback')
	} finally {
		srcStore?.close()
		rmSync(srcHome, { recursive: true, force: true })
		rmSync(dstHome, { recursive: true, force: true })
	}
})

test('restoreFullArchiveBuffer keeps paths.root intact instead of wiping it when rollback copy fails (e.g. ENOSPC)', () => {
	const srcHome = mkdtempSync(join(tmpdir(), 'memora-arch-enospc-src-'))
	const dstHome = mkdtempSync(join(tmpdir(), 'memora-arch-enospc-dst-'))
	let srcStore = openStore(join(srcHome, 'mind.db'))
	try {
		const srcPaths = resolveMusePaths(srcHome)
		mkdirSync(srcPaths.root, { recursive: true })
		writeFileSync(srcPaths.globalMemory, '# 新记忆\n', 'utf8')
		const archive = buildFullArchiveBuffer(srcHome, srcStore)

		const dstPaths = resolveMusePaths(dstHome)
		mkdirSync(dstPaths.root, { recursive: true })
		writeFileSync(dstPaths.globalMemory, '# 原始记忆\n', 'utf8')

		const res = restoreFullArchiveBuffer(dstHome, archive, {
			_onBeforeWrite: () => { throw new Error('ENOSPC during write') },
			_onRollbackCopy: () => { throw new Error('ENOSPC during rollback copy') },
		})
		assert.equal(res.ok, false)
		assert.equal(existsSync(dstPaths.root), true, 'paths.root is preserved instead of wiped')
		assert.equal(readFileSync(dstPaths.globalMemory, 'utf8'), '# 原始记忆\n', 'original content remains readable')
		assert.equal(existsSync(res.backupDir), true, 'backupDir remains intact on disk')
	} finally {
		srcStore?.close()
		rmSync(srcHome, { recursive: true, force: true })
		rmSync(dstHome, { recursive: true, force: true })
	}
})
