import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { resolveMusePaths, writeMuseFile } from '../src/muse-files.js'
import {
	computeLineDiff,
	createConsolidateSnapshot,
	inspectConsolidateSnapshot,
	listConsolidateSnapshots,
	undoConsolidation,
} from '../src/slim-snapshots.js'

function withTempHome(fn) {
	const dir = mkdtempSync(join(tmpdir(), 'dsh-snap-diff-'))
	return Promise.resolve()
		.then(() => fn(dir))
		.finally(() => {
			try { rmSync(dir, { recursive: true, force: true }) } catch {}
		})
}

test('computeLineDiff uses current -> snapshot direction and accurate stats', () => {
	const current = 'line 1\nnew current line\nline 3\n'
	const snapshot = 'line 1\nold snapshot line\nline 3\n'
	const diff = computeLineDiff(current, snapshot, { contextLines: 3 })
	assert.equal(diff.skipped, false)
	assert.deepEqual(diff.stats, { added: 1, removed: 1 })
	assert.equal(diff.truncated, false)
	assert.equal(diff.omittedLines, 0)
	assert.equal(diff.hunks.length, 1)
	const lines = diff.hunks[0].lines
	const delLine = lines.find((l) => l.type === 'del')
	const addLine = lines.find((l) => l.type === 'add')
	assert.equal(delLine.text, 'new current line')
	assert.equal(delLine.oldLineNo, 2)
	assert.equal(delLine.newLineNo, null)
	assert.equal(addLine.text, 'old snapshot line')
	assert.equal(addLine.oldLineNo, null)
	assert.equal(addLine.newLineNo, 2)
})

test('computeLineDiff normalizes CRLF vs LF and detects no-op', () => {
	const diff = computeLineDiff('a\r\nb\r\nc\r\n', 'a\nb\nc\n')
	assert.equal(diff.skipped, false)
	assert.deepEqual(diff.stats, { added: 0, removed: 0 })
	assert.deepEqual(diff.hunks, [])
})

test('computeLineDiff merges nearby hunks and separates distant hunks with exact line numbers', () => {
	const base = Array.from({ length: 20 }, (_, i) => 'row ' + (i + 1))
	const next = base.slice()
	next[1] = 'row 2 changed'
	next[4] = 'row 5 changed' // gap of 2 equal lines (<= 2 * 2 context) -> merge
	next[18] = 'row 19 changed' // distant -> separate hunk
	const diff = computeLineDiff(next.join('\n') + '\n', base.join('\n') + '\n', { contextLines: 2 })
	assert.equal(diff.hunks.length, 2)
	assert.equal(diff.hunks[0].oldStart, 1)
	assert.equal(diff.hunks[0].newStart, 1)
	assert.equal(diff.hunks[1].oldStart, 17)
	assert.equal(diff.hunks[1].newStart, 17)
	assert.deepEqual(diff.stats, { added: 3, removed: 3 })
})

test('computeLineDiff truncates cleanly while preserving full stats and skips extreme edit distance', () => {
	const a = Array.from({ length: 30 }, (_, i) => 'cur ' + i).join('\n') + '\n'
	const b = Array.from({ length: 30 }, (_, i) => 'snap ' + i).join('\n') + '\n'
	const truncated = computeLineDiff(a, b, { contextLines: 0, maxDiffLines: 10 })
	assert.equal(truncated.skipped, false)
	assert.equal(truncated.truncated, true)
	assert.equal(truncated.omittedLines, 50)
	assert.deepEqual(truncated.stats, { added: 30, removed: 30 })

	const bigA = Array.from({ length: 700 }, (_, i) => 'A' + i).join('\n') + '\n'
	const bigB = Array.from({ length: 700 }, (_, i) => 'B' + i).join('\n') + '\n'
	const capped = computeLineDiff(bigA, bigB, { maxEditDistance: 600 })
	assert.equal(capped.skipped, true)
	assert.equal(capped.skipReason, 'too_large')
	assert.equal(capped.stats, null)
})

test('inspectConsolidateSnapshot handles delete, recreate, unchanged, unchanged-missing, and read-only safety', async () => {
	await withTempHome((home) => {
		const paths = resolveMusePaths(home)
		const memPath = paths.globalMemory
		const createdPath = join(paths.root, 'topics', 'created.md')
		const missingCreatedPath = join(paths.root, 'topics', 'already-gone.md')
		const recreatedPath = join(paths.root, 'topics', 'deleted-later.md')
		const samePath = join(paths.root, 'topics', 'same.md')

		writeMuseFile(memPath, '# Memory\n- current\n')
		writeMuseFile(createdPath, '# Created\n- line 1\n- line 2\n')
		writeMuseFile(samePath, 'same line 1\r\nsame line 2\r\n')

		const snap = createConsolidateSnapshot(home, [
			{ path: memPath, existed: true, content: '# Memory\n- snapshot\n' },
			{ path: createdPath, existed: false, content: '' },
			{ path: missingCreatedPath, existed: false, content: '' },
			{ path: recreatedPath, existed: true, content: '# Old Topic\n- restored\n' },
			{ path: samePath, existed: true, content: 'same line 1\nsame line 2\n' },
		], { kind: 'consolidate' })

		const snapDir = join(paths.root, 'snapshots')
		const beforeFiles = readdirSync(snapDir)
		const info = inspectConsolidateSnapshot(home, snap.snapshotId)
		assert.equal(info.ok, true)
		assert.equal(info.unchangedCount, 2)
		assert.equal(info.changedCount, 3)
		assert.deepEqual(readdirSync(snapDir), beforeFiles, 'inspect never writes files')
		assert.equal(existsSync(recreatedPath), false, 'inspect never recreates files')

		const byRel = new Map(info.files.map((f) => [f.relPath, f]))
		assert.equal(byRel.get('MEMORY.md').action, 'overwrite')
		assert.equal(byRel.get('MEMORY.md').status, 'overwrite')
		assert.equal(byRel.get('MEMORY.md').direction, 'current-to-snapshot')

		const delFile = byRel.get('topics/created.md')
		assert.equal(delFile.action, 'delete')
		assert.equal(delFile.status, 'delete')
		assert.deepEqual(delFile.stats, { added: 0, removed: 3 })

		const goneFile = byRel.get('topics/already-gone.md')
		assert.equal(goneFile.action, 'delete')
		assert.equal(goneFile.status, 'unchanged-missing')
		assert.equal(goneFile.unchanged, true)
		assert.deepEqual(goneFile.hunks, [])

		const recFile = byRel.get('topics/deleted-later.md')
		assert.equal(recFile.action, 'overwrite')
		assert.equal(recFile.status, 'recreate')
		assert.deepEqual(recFile.stats, { added: 2, removed: 0 })

		const sameFile = byRel.get('topics/same.md')
		assert.equal(sameFile.status, 'unchanged')
		assert.equal(sameFile.unchanged, true)
		assert.deepEqual(sameFile.hunks, [])

		const noDiff = inspectConsolidateSnapshot(home, snap.snapshotId, { includeDiff: false })
		assert.equal(noDiff.ok, true)
		assert.equal(noDiff.files[0].action, 'overwrite')
		assert.equal('hunks' in noDiff.files[0], false)
	})
})

test('inspectConsolidateSnapshot skips oversized files, detects postHashes mismatch, and rejects traversal', async () => {
	await withTempHome((home) => {
		const paths = resolveMusePaths(home)
		const bigPath = join(paths.root, 'topics', 'big.md')
		const memPath = paths.globalMemory
		writeMuseFile(memPath, '# Memory\n- edited after dream\n')
		writeMuseFile(bigPath, 'x'.repeat(2048))

		const postHash = createHash('sha256').update('# Memory\n- dream output\n', 'utf8').digest('hex')
		const snap = createConsolidateSnapshot(home, [
			{ path: memPath, existed: true, content: '# Memory\n- original\n' },
			{ path: bigPath, existed: true, content: 'y'.repeat(2048) },
		], { kind: 'dream', scopeKind: 'person', scopeKey: 'self', postHashes: { 'MEMORY.md': postHash } })

		const info = inspectConsolidateSnapshot(home, snap.snapshotId, { maxFileBytesForDiff: 1024 })
		assert.equal(info.ok, true)
		assert.equal(info.hasPostHashes, true)
		assert.equal(info.postHashMismatchCount, 1)
		const big = info.files.find((f) => f.relPath === 'topics/big.md')
		assert.equal(big.diffSkipped, true)
		assert.equal(big.skipReason, 'too_large')
		assert.equal(big.unchanged, null)
		assert.equal(big.stats, null)

		assert.equal(inspectConsolidateSnapshot(home, '../evil').ok, false)
		assert.equal(inspectConsolidateSnapshot(home, 'consolidate-1-bad!').ok, false)
	})
})

test('listConsolidateSnapshots enriches kind/relPaths, supports kind filter, and pre-undo records targetKind', async () => {
	await withTempHome((home) => {
		const paths = resolveMusePaths(home)
		writeMuseFile(paths.globalMemory, '# Original\n')
		const dSnap = createConsolidateSnapshot(home, [
			{ path: paths.globalMemory, existed: true, content: '# Original\n' },
		], { kind: 'dream', scopeKind: 'person', scopeKey: 'self', opsCount: 2, summary: 'Dream summary' }, { createdAtMs: 1_700_000_000_000 })
		createConsolidateSnapshot(home, [
			{ path: paths.globalMemory, existed: true, content: '# Original\n' },
		], { kind: 'consolidate', deduplicated: 1 }, { createdAtMs: 1_700_000_010_000 })

		const dreamOnly = listConsolidateSnapshots(home, { kind: 'dream', limit: 10 })
		assert.equal(dreamOnly.length, 1)
		assert.equal(dreamOnly[0].snapshotId, dSnap.snapshotId)
		assert.equal(dreamOnly[0].kind, 'dream')
		assert.deepEqual(dreamOnly[0].relPaths, ['MEMORY.md'])
		assert.equal(dreamOnly[0].summary.opsCount, 2)
		assert.equal(dreamOnly[0].summary.summaryText, 'Dream summary')

		const undone = undoConsolidation({ home, snapshotId: dSnap.snapshotId, backupCurrent: true })
		assert.equal(undone.ok, true)
		assert.ok(undone.backupSnapshotId)
		const preUndoInfo = inspectConsolidateSnapshot(home, undone.backupSnapshotId, { includeDiff: false })
		assert.equal(preUndoInfo.kind, 'pre-undo')
		assert.equal(preUndoInfo.meta.targetKind, 'dream')
		assert.equal(preUndoInfo.meta.targetSnapshotId, dSnap.snapshotId)
		assert.equal(preUndoInfo.meta.targetScopeKind, 'person')
	})
})
