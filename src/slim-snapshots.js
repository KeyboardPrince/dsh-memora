/** One-click undo snapshots for memory consolidation. */

import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'

import { atomicWriteFileStrict } from './atomic-write.js'
import { resetMuseFileCache, resolveMusePaths, writeMuseFile } from './muse-files.js'

const SNAPSHOT_DIR_NAME = 'snapshots'
const SNAPSHOT_FILE_RE = /^consolidate-(\d{1,20})-([a-z0-9]{4,32})\.json$/i
const SNAPSHOT_ID_RE = /^consolidate-\d{1,20}-[a-z0-9]{4,32}$/i
const DEFAULT_LIST_LIMIT = 20
const DEFAULT_CONTEXT_LINES = 3
const MAX_EDIT_DISTANCE = 600
const MAX_MIDDLE_LINES = 10000
const DEFAULT_MAX_FILE_BYTES_FOR_DIFF = 256 * 1024
const DEFAULT_MAX_FILES_WITH_DIFF = 20
const DEFAULT_MAX_DIFF_LINES_PER_FILE = 300
const DEFAULT_MAX_TOTAL_DIFF_LINES = 1200
const MAX_REL_PATHS_IN_LIST = 20
const MAX_FILTER_SCAN = 500

function normalizeForDiff(text) {
	return String(text ?? '').replace(/\r\n/g, '\n')
}

function splitDiffLines(normalized) {
	if (normalized === '') return []
	const parts = normalized.split('\n')
	if (parts.length > 0 && parts[parts.length - 1] === '') parts.pop()
	return parts
}

function sha256Hex(text) {
	return createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex')
}

function clampContextLines(val) {
	const num = Number(val)
	if (!Number.isFinite(num)) return DEFAULT_CONTEXT_LINES
	return Math.max(0, Math.min(5, Math.floor(num)))
}

/** Build unified-diff hunks from an op stream `{ type: 'equal'|'del'|'add', text, oldLineNo, newLineNo }`. */
function buildHunksFromOps(ops, contextLines, maxDiffLines) {
	let added = 0
	let removed = 0
	const changeIndices = []
	for (let i = 0; i < ops.length; i += 1) {
		const op = ops[i]
		if (op.type === 'add') {
			added += 1
			changeIndices.push(i)
		} else if (op.type === 'del') {
			removed += 1
			changeIndices.push(i)
		}
	}
	if (changeIndices.length === 0) {
		return { hunks: [], stats: { added: 0, removed: 0 }, truncated: false, omittedLines: 0, emittedLines: 0 }
	}
	// Group change indices separated by <= 2 * contextLines equal lines.
	const ranges = []
	let start = Math.max(0, changeIndices[0] - contextLines)
	let end = Math.min(ops.length - 1, changeIndices[0] + contextLines)
	for (let k = 1; k < changeIndices.length; k += 1) {
		const nextStart = Math.max(0, changeIndices[k] - contextLines)
		const nextEnd = Math.min(ops.length - 1, changeIndices[k] + contextLines)
		if (nextStart <= end + 1) {
			end = Math.max(end, nextEnd)
		} else {
			ranges.push([start, end])
			start = nextStart
			end = nextEnd
		}
	}
	ranges.push([start, end])

	const cap = Number.isFinite(maxDiffLines) && maxDiffLines >= 0 ? Math.floor(maxDiffLines) : DEFAULT_MAX_DIFF_LINES_PER_FILE
	const hunks = []
	let emittedLines = 0
	let omittedLines = 0
	let truncated = false

	for (const [rStart, rEnd] of ranges) {
		const firstOp = ops[rStart]
		const fullLines = []
		let oldLines = 0
		let newLines = 0
		for (let i = rStart; i <= rEnd; i += 1) {
			const op = ops[i]
			const type = op.type === 'equal' ? 'context' : op.type
			if (type === 'context' || type === 'del') oldLines += 1
			if (type === 'context' || type === 'add') newLines += 1
			fullLines.push({
				type,
				text: op.text,
				oldLineNo: op.oldLineNo,
				newLineNo: op.newLineNo,
			})
		}
		if (emittedLines >= cap) {
			truncated = true
			omittedLines += fullLines.length
			continue
		}
		const remaining = cap - emittedLines
		let hunkLines = fullLines
		if (fullLines.length > remaining) {
			hunkLines = fullLines.slice(0, remaining)
			truncated = true
			omittedLines += fullLines.length - remaining
		}
		emittedLines += hunkLines.length
		let hOldLines = 0
		let hNewLines = 0
		for (const ln of hunkLines) {
			if (ln.type === 'context' || ln.type === 'del') hOldLines += 1
			if (ln.type === 'context' || ln.type === 'add') hNewLines += 1
		}
		const oldStart = firstOp.oldLineNo !== null ? firstOp.oldLineNo : (firstOp.prevOldLineNo + 1)
		const newStart = firstOp.newLineNo !== null ? firstOp.newLineNo : (firstOp.prevNewLineNo + 1)
		hunks.push({
			oldStart: hOldLines === 0 ? Math.max(0, oldStart - 1) : oldStart,
			oldLines: hOldLines,
			newStart: hNewLines === 0 ? Math.max(0, newStart - 1) : newStart,
			newLines: hNewLines,
			lines: hunkLines,
		})
	}
	return { hunks, stats: { added, removed }, truncated, omittedLines, emittedLines }
}

/** Pure bounded Myers O(ND) line diff in direction `currentText -> snapshotText`. */
export function computeLineDiff(currentText, snapshotText, options = {}) {
	const contextLines = clampContextLines(options?.contextLines)
	const maxDiffLines = Number.isFinite(Number(options?.maxDiffLines))
		? Math.max(0, Math.floor(Number(options.maxDiffLines)))
		: DEFAULT_MAX_DIFF_LINES_PER_FILE
	const maxEditDistance = Number.isFinite(Number(options?.maxEditDistance))
		? Math.max(1, Math.floor(Number(options.maxEditDistance)))
		: MAX_EDIT_DISTANCE

	const a = splitDiffLines(normalizeForDiff(currentText))
	const b = splitDiffLines(normalizeForDiff(snapshotText))

	// Fast path: pure deletion (snapshot side empty).
	if (b.length === 0 && a.length > 0) {
		const ops = a.map((text, idx) => ({ type: 'del', text, oldLineNo: idx + 1, newLineNo: null, prevOldLineNo: idx, prevNewLineNo: 0 }))
		const built = buildHunksFromOps(ops, contextLines, maxDiffLines)
		return { skipped: false, skipReason: null, ...built }
	}
	// Fast path: pure addition (current side empty).
	if (a.length === 0 && b.length > 0) {
		const ops = b.map((text, idx) => ({ type: 'add', text, oldLineNo: null, newLineNo: idx + 1, prevOldLineNo: 0, prevNewLineNo: idx }))
		const built = buildHunksFromOps(ops, contextLines, maxDiffLines)
		return { skipped: false, skipReason: null, ...built }
	}
	if (a.length === 0 && b.length === 0) {
		return { skipped: false, skipReason: null, hunks: [], stats: { added: 0, removed: 0 }, truncated: false, omittedLines: 0, emittedLines: 0 }
	}

	// Trim common prefix and suffix.
	let prefix = 0
	const minLen = Math.min(a.length, b.length)
	while (prefix < minLen && a[prefix] === b[prefix]) prefix += 1
	let suffix = 0
	while (suffix < minLen - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix += 1

	const midA = a.slice(prefix, a.length - suffix)
	const midB = b.slice(prefix, b.length - suffix)
	const n = midA.length
	const m = midB.length

	if (n === 0 && m === 0) {
		return { skipped: false, skipReason: null, hunks: [], stats: { added: 0, removed: 0 }, truncated: false, omittedLines: 0, emittedLines: 0 }
	}
	if (n + m > MAX_MIDDLE_LINES) {
		return { skipped: true, skipReason: 'too_large', hunks: [], stats: null, truncated: false, omittedLines: 0, emittedLines: 0 }
	}

	let midOps = null
	if (n === 0) {
		midOps = midB.map((text) => ({ type: 'add', text }))
	} else if (m === 0) {
		midOps = midA.map((text) => ({ type: 'del', text }))
	} else {
		const maxD = Math.min(maxEditDistance, n + m)
		const offset = maxD
		const v = new Int32Array(2 * maxD + 1)
		const trace = []
		let foundD = -1
		for (let d = 0; d <= maxD; d += 1) {
			trace.push(v.slice())
			for (let k = -d; k <= d; k += 2) {
				let x
				if (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])) {
					x = v[offset + k + 1]
				} else {
					x = v[offset + k - 1] + 1
				}
				let y = x - k
				while (x < n && y < m && midA[x] === midB[y]) {
					x += 1
					y += 1
				}
				v[offset + k] = x
				if (x >= n && y >= m) {
					foundD = d
					break
				}
			}
			if (foundD !== -1) break
		}
		if (foundD === -1) {
			return { skipped: true, skipReason: 'too_large', hunks: [], stats: null, truncated: false, omittedLines: 0, emittedLines: 0 }
		}
		// Backtrack trace from (n, m) to (0, 0).
		const revOps = []
		let x = n
		let y = m
		for (let d = foundD; d >= 0; d -= 1) {
			const prevV = trace[d]
			const k = x - y
			let prevK
			if (k === -d || (k !== d && prevV[offset + k - 1] < prevV[offset + k + 1])) {
				prevK = k + 1
			} else {
				prevK = k - 1
			}
			const prevX = prevV[offset + prevK]
			const prevY = prevX - prevK
			while (x > prevX && y > prevY) {
				x -= 1
				y -= 1
				revOps.push({ type: 'equal', text: midA[x] })
			}
			if (d > 0) {
				if (x === prevX) {
					y -= 1
					revOps.push({ type: 'add', text: midB[y] })
				} else {
					x -= 1
					revOps.push({ type: 'del', text: midA[x] })
				}
			}
		}
		revOps.reverse()
		midOps = revOps
	}

	const ops = []
	let oldNo = 1
	let newNo = 1
	for (let i = 0; i < prefix; i += 1) {
		ops.push({ type: 'equal', text: a[i], oldLineNo: oldNo, newLineNo: newNo, prevOldLineNo: oldNo - 1, prevNewLineNo: newNo - 1 })
		oldNo += 1
		newNo += 1
	}
	for (const op of midOps) {
		if (op.type === 'equal') {
			ops.push({ type: 'equal', text: op.text, oldLineNo: oldNo, newLineNo: newNo, prevOldLineNo: oldNo - 1, prevNewLineNo: newNo - 1 })
			oldNo += 1
			newNo += 1
		} else if (op.type === 'del') {
			ops.push({ type: 'del', text: op.text, oldLineNo: oldNo, newLineNo: null, prevOldLineNo: oldNo - 1, prevNewLineNo: newNo - 1 })
			oldNo += 1
		} else {
			ops.push({ type: 'add', text: op.text, oldLineNo: null, newLineNo: newNo, prevOldLineNo: oldNo - 1, prevNewLineNo: newNo - 1 })
			newNo += 1
		}
	}
	for (let i = a.length - suffix; i < a.length; i += 1) {
		ops.push({ type: 'equal', text: a[i], oldLineNo: oldNo, newLineNo: newNo, prevOldLineNo: oldNo - 1, prevNewLineNo: newNo - 1 })
		oldNo += 1
		newNo += 1
	}
	const built = buildHunksFromOps(ops, contextLines, maxDiffLines)
	return { skipped: false, skipReason: null, ...built }
}

function snapshotsDirFor(home) {
	return join(resolveMusePaths(home).root, SNAPSHOT_DIR_NAME)
}

function isWithin(parent, candidate) {
	return candidate === parent || candidate.startsWith(parent + sep)
}

/** Create one atomic snapshot storing the original pre-image of every file that the current consolidation pass is about to modify or create. */
export function createConsolidateSnapshot(home, files, meta = null, options = {}) {
	if (!Array.isArray(files)) throw new TypeError('snapshot files must be an array')
	const snapshotsDir = snapshotsDirFor(home)
	mkdirSync(snapshotsDir, { recursive: true })
	const requestedAt = Number(options?.createdAtMs ?? meta?.createdAtMs)
	const createdAtMs = Number.isFinite(requestedAt) && requestedAt > 0 ? Math.floor(requestedAt) : Date.now()
	const snapshotId = 'consolidate-' + createdAtMs + '-' + randomBytes(4).toString('hex')
	const seen = new Set()
	const entries = []
	for (const file of files) {
		if (!file || typeof file.path !== 'string' || file.path.trim() === '') continue
		const resolvedPath = resolve(file.path)
		if (seen.has(resolvedPath)) continue
		seen.add(resolvedPath)
		entries.push({
			path: resolvedPath,
			existed: file.existed === true,
			content: typeof file.content === 'string' ? file.content : '',
		})
	}
	const payload = {
		version: 1,
		snapshotId,
		createdAt: new Date(createdAtMs).toISOString(),
		createdAtMs,
		files: entries,
	}
	if (meta && typeof meta === 'object') payload.meta = meta
	const snapshotPath = join(snapshotsDir, snapshotId + '.json')
	atomicWriteFileStrict(snapshotPath, JSON.stringify(payload, null, 2) + '\n', 'utf8')
	return { snapshotId, path: snapshotPath, createdAt: payload.createdAt, createdAtMs, count: entries.length }
}

/** Validate and load one snapshot before any current-state backup is attempted. */
function loadValidatedSnapshot(home, snapshotId) {
	if (typeof snapshotId !== 'string' || !SNAPSHOT_ID_RE.test(snapshotId)) {
		return { ok: false, error: '无效的快照标识。', code: 'invalid_snapshot_id' }
	}
	const snapshotsDir = resolve(snapshotsDirFor(home))
	const snapshotPath = resolve(snapshotsDir, snapshotId + '.json')
	if (dirname(snapshotPath) !== snapshotsDir || !isWithin(snapshotsDir, snapshotPath)) {
		return { ok: false, error: '无效的快照路径。', code: 'invalid_snapshot_id' }
	}
	if (!existsSync(snapshotPath)) {
		return { ok: false, error: '快照不存在。', code: 'snapshot_not_found' }
	}
	let payload
	try {
		payload = JSON.parse(readFileSync(snapshotPath, 'utf8'))
	} catch {
		return { ok: false, error: '快照文件损坏或无法读取。', code: 'snapshot_corrupt' }
	}
	if (!payload || typeof payload !== 'object' || !Array.isArray(payload.files)) {
		return { ok: false, error: '快照格式无效。', code: 'snapshot_corrupt' }
	}
	const mindRoot = resolve(resolveMusePaths(home).root)
	const entries = []
	for (const raw of payload.files) {
		if (!raw || typeof raw.path !== 'string' || raw.path.trim() === '' || typeof raw.existed !== 'boolean') {
			return { ok: false, error: '快照条目格式无效。', code: 'snapshot_corrupt' }
		}
		if (raw.existed && typeof raw.content !== 'string') {
			return { ok: false, error: '快照条目缺少原始内容。', code: 'snapshot_corrupt' }
		}
		const resolvedPath = resolve(raw.path)
		if (!isWithin(mindRoot, resolvedPath)) {
			return { ok: false, error: '快照包含越界文件路径。', code: 'invalid_snapshot_path' }
		}
		entries.push({
			path: resolvedPath,
			existed: raw.existed,
			content: typeof raw.content === 'string' ? raw.content : '',
		})
	}
	const parsedTs = Number(/^consolidate-(\d{1,20})-/i.exec(snapshotId)?.[1] ?? NaN)
	let createdAtMs = Number(payload.createdAtMs)
	if (!Number.isFinite(createdAtMs) || createdAtMs <= 0) createdAtMs = Date.parse(String(payload.createdAt ?? ''))
	if (!Number.isFinite(createdAtMs) || createdAtMs <= 0) createdAtMs = Number.isFinite(parsedTs) && parsedTs > 0 ? parsedTs : 0
	const createdAt = typeof payload.createdAt === 'string' && payload.createdAt !== '' ? payload.createdAt : new Date(createdAtMs).toISOString()
	const meta = payload.meta && typeof payload.meta === 'object' && !Array.isArray(payload.meta) ? payload.meta : null
	const kind = meta && typeof meta.kind === 'string' && meta.kind !== '' ? meta.kind : 'consolidate'
	return { ok: true, snapshotId, payload, entries, mindRoot, createdAt, createdAtMs, kind, meta }
}

/** Inspect the files an undo would overwrite or delete, without touching disk. */
export function inspectConsolidateSnapshot(home, snapshotId, options = {}) {
	const loaded = loadValidatedSnapshot(home, snapshotId)
	if (!loaded.ok) return loaded
	const includeDiff = options?.includeDiff !== false
	const contextLines = clampContextLines(options?.contextLines)
	const maxFilesWithDiff = Number.isFinite(Number(options?.maxFilesWithDiff))
		? Math.max(0, Math.floor(Number(options.maxFilesWithDiff)))
		: DEFAULT_MAX_FILES_WITH_DIFF
	const maxDiffLinesPerFile = Number.isFinite(Number(options?.maxDiffLinesPerFile))
		? Math.max(0, Math.floor(Number(options.maxDiffLinesPerFile)))
		: DEFAULT_MAX_DIFF_LINES_PER_FILE
	const maxTotalDiffLines = Number.isFinite(Number(options?.maxTotalDiffLines))
		? Math.max(0, Math.floor(Number(options.maxTotalDiffLines)))
		: DEFAULT_MAX_TOTAL_DIFF_LINES
	const maxFileBytesForDiff = Number.isFinite(Number(options?.maxFileBytesForDiff))
		? Math.max(0, Math.floor(Number(options.maxFileBytesForDiff)))
		: DEFAULT_MAX_FILE_BYTES_FOR_DIFF

	const postHashes =
		options?.postHashes && typeof options.postHashes === 'object' && !Array.isArray(options.postHashes)
			? options.postHashes
			: (loaded.meta?.postHashes && typeof loaded.meta.postHashes === 'object' && !Array.isArray(loaded.meta.postHashes)
					? loaded.meta.postHashes
					: null)
	const hasPostHashes = postHashes !== null && Object.keys(postHashes).length > 0

	const scopeKind = loaded.meta?.scopeKind === 'project' ? 'project' : (loaded.kind === 'dream' ? 'person' : null)
	const scopeKey = typeof loaded.meta?.scopeKey === 'string' ? loaded.meta.scopeKey : null

	let unchangedCount = 0
	let changedCount = 0
	let postHashMismatchCount = 0
	let globalTruncated = false
	let filesWithDiff = 0
	let remainingTotalDiffLines = maxTotalDiffLines

	const files = loaded.entries.map((entry) => {
		const relPath = relative(loaded.mindRoot, entry.path).replace(/\\/g, '/')
		const action = entry.existed ? 'overwrite' : 'delete'
		const base = {
			path: entry.path,
			relPath,
			action,
			existed: entry.existed,
		}
		if (!includeDiff) return base

		const currentExists = existsSync(entry.path)
		const expectedPostHash = hasPostHashes && typeof postHashes[relPath] === 'string' ? postHashes[relPath] : null
		const makeResult = (extra) => ({
			...base,
			currentExists,
			direction: 'current-to-snapshot',
			...extra,
		})

		if (!entry.existed && !currentExists) {
			if (expectedPostHash !== null) postHashMismatchCount += 1
			unchangedCount += 1
			return makeResult({
				unchanged: true,
				status: 'unchanged-missing',
				stats: { added: 0, removed: 0 },
				hunks: [],
				truncated: false,
				omittedLines: 0,
				diffSkipped: false,
				skipReason: null,
			})
		}

		// Read current file when it exists (guarded by byte size).
		let currentText = ''
		let currentReadSkippedReason = null
		if (currentExists) {
			try {
				const st = statSync(entry.path)
				if (st.size > maxFileBytesForDiff) {
					currentReadSkippedReason = 'too_large'
				} else {
					currentText = readFileSync(entry.path, 'utf8')
				}
			} catch {
				currentReadSkippedReason = 'unreadable'
			}
		}

		if (expectedPostHash !== null) {
			if (!currentExists) {
				postHashMismatchCount += 1
			} else if (currentReadSkippedReason === null) {
				if (sha256Hex(currentText) !== expectedPostHash) postHashMismatchCount += 1
			}
		}

		if (currentReadSkippedReason !== null) {
			changedCount += 1
			return makeResult({
				unchanged: null,
				status: entry.existed ? 'overwrite' : 'delete',
				stats: null,
				hunks: [],
				truncated: false,
				omittedLines: 0,
				diffSkipped: true,
				skipReason: currentReadSkippedReason,
			})
		}

		if (entry.existed && Buffer.byteLength(entry.content, 'utf8') > maxFileBytesForDiff) {
			changedCount += 1
			return makeResult({
				unchanged: null,
				status: currentExists ? 'overwrite' : 'recreate',
				stats: null,
				hunks: [],
				truncated: false,
				omittedLines: 0,
				diffSkipped: true,
				skipReason: 'too_large',
			})
		}

		if (entry.existed && currentExists && normalizeForDiff(currentText) === normalizeForDiff(entry.content)) {
			unchangedCount += 1
			return makeResult({
				unchanged: true,
				status: 'unchanged',
				stats: { added: 0, removed: 0 },
				hunks: [],
				truncated: false,
				omittedLines: 0,
				diffSkipped: false,
				skipReason: null,
			})
		}

		changedCount += 1
		const status = !entry.existed ? 'delete' : (!currentExists ? 'recreate' : 'overwrite')
		if (filesWithDiff >= maxFilesWithDiff) {
			globalTruncated = true
			return makeResult({
				unchanged: false,
				status,
				stats: null,
				hunks: [],
				truncated: false,
				omittedLines: 0,
				diffSkipped: true,
				skipReason: 'file_limit',
			})
		}
		if (remainingTotalDiffLines <= 0) {
			globalTruncated = true
			return makeResult({
				unchanged: false,
				status,
				stats: null,
				hunks: [],
				truncated: false,
				omittedLines: 0,
				diffSkipped: true,
				skipReason: 'total_budget',
			})
		}

		const lineCap = Math.min(maxDiffLinesPerFile, remainingTotalDiffLines)
		const diff = computeLineDiff(currentText, entry.content, { contextLines, maxDiffLines: lineCap })
		if (diff.skipped) {
			return makeResult({
				unchanged: false,
				status,
				stats: null,
				hunks: [],
				truncated: false,
				omittedLines: 0,
				diffSkipped: true,
				skipReason: diff.skipReason || 'too_large',
			})
		}
		filesWithDiff += 1
		remainingTotalDiffLines = Math.max(0, remainingTotalDiffLines - diff.emittedLines)
		if (diff.truncated) globalTruncated = true
		return makeResult({
			unchanged: false,
			status,
			stats: diff.stats,
			hunks: diff.hunks,
			truncated: diff.truncated,
			omittedLines: diff.omittedLines,
			diffSkipped: false,
			skipReason: null,
		})
	})

	return {
		ok: true,
		snapshotId: loaded.snapshotId,
		createdAt: loaded.createdAt,
		createdAtMs: loaded.createdAtMs,
		kind: loaded.kind,
		scopeKind,
		scopeKey,
		meta: loaded.meta,
		hasPostHashes,
		postHashMismatchCount,
		unchangedCount,
		changedCount,
		truncated: globalTruncated,
		files,
	}
}

/** Restore every pre-image in a consolidation snapshot verbatim. */
export function undoConsolidation(input = {}, snapshotIdArg = undefined) {
	const positional = typeof input === 'string'
	const home = positional ? input : input?.home
	const snapshotId = positional ? snapshotIdArg : input?.snapshotId
	const backupCurrent = positional ? true : input?.backupCurrent !== false
	const loaded = loadValidatedSnapshot(home, snapshotId)
	if (!loaded.ok) return loaded
	const { entries, meta } = loaded
	let backupSnapshotId = null
	if (backupCurrent) {
		try {
			const currentPreImages = entries.map((entry) => {
				const existed = existsSync(entry.path)
				return { path: entry.path, existed, content: existed ? readFileSync(entry.path, 'utf8') : '' }
			})
			const backupMeta = {
				kind: 'pre-undo',
				targetSnapshotId: snapshotId,
				targetKind: loaded.kind,
			}
			if (meta && typeof meta.scopeKind === 'string' && meta.scopeKind !== '') backupMeta.targetScopeKind = meta.scopeKind
			if (meta && typeof meta.scopeKey === 'string' && meta.scopeKey !== '') backupMeta.targetScopeKey = meta.scopeKey
			const backup = createConsolidateSnapshot(home, currentPreImages, backupMeta)
			backupSnapshotId = backup.snapshotId
		} catch (error) {
			return {
				ok: false,
				error: '恢复前自动备份失败：' + String(error?.message ?? error),
				code: 'backup_failed',
				snapshotId,
			}
		}
	}
	const restored = []
	const removed = []
	try {
		for (const entry of entries) {
			if (entry.existed) {
				const res = writeMuseFile(entry.path, entry.content, { checkSecret: false })
				if (!res.ok) {
					mkdirSync(dirname(entry.path), { recursive: true })
					atomicWriteFileStrict(entry.path, entry.content, 'utf8')
				}
				restored.push(entry.path)
			} else {
				rmSync(entry.path, { force: true })
				removed.push(entry.path)
				restored.push(entry.path)
			}
		}
	} catch (error) {
		resetMuseFileCache()
		return {
			ok: false,
			error: '恢复快照失败：' + String(error?.message ?? error),
			code: 'restore_failed',
			snapshotId,
			restored,
			removed,
			...(backupSnapshotId ? { backupSnapshotId } : {}),
		}
	}
	resetMuseFileCache()
	return { ok: true, restored, removed, snapshotId, ...(backupSnapshotId ? { backupSnapshotId } : {}) }
}

/** List consolidation undo snapshots. */
export function listConsolidateSnapshots(home, options = {}) {
	const rawLimit = Number(options?.limit)
	const limit = Number.isInteger(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 1000) : DEFAULT_LIST_LIMIT
	const kindFilter = typeof options?.kind === 'string' && options.kind.trim() !== '' ? options.kind.trim() : null
	const snapshotsDir = snapshotsDirFor(home)
	const mindRoot = resolve(resolveMusePaths(home).root)
	let entries
	try {
		entries = readdirSync(snapshotsDir, { withFileTypes: true })
	} catch {
		return []
	}
	const rows = []
	for (const entry of entries) {
		if (!entry.isFile()) continue
		const match = SNAPSHOT_FILE_RE.exec(entry.name)
		if (!match) continue
		const snapshotId = entry.name.slice(0, -'.json'.length)
		const filePath = join(snapshotsDir, entry.name)
		let info
		try {
			info = statSync(filePath)
		} catch {
			continue
		}
		const parsedTs = Number(match[1])
		const createdAt = Number.isFinite(parsedTs) && parsedTs > 0 ? parsedTs : Math.floor(info.mtimeMs)
		rows.push({
			snapshotId,
			createdAt,
			createdAtMs: createdAt,
			size: info.size,
			mtimeMs: Math.floor(info.mtimeMs),
			path: filePath,
		})
	}
	rows.sort((a, b) => b.createdAt - a.createdAt || b.mtimeMs - a.mtimeMs || a.snapshotId.localeCompare(b.snapshotId))
	const scanRows = kindFilter ? rows.slice(0, MAX_FILTER_SCAN) : rows.slice(0, limit)
	const selected = []
	for (const row of scanRows) {
		let kind = 'consolidate'
		let relPaths = []
		let summary = null
		try {
			const payload = JSON.parse(readFileSync(row.path, 'utf8'))
			const meta = payload && typeof payload.meta === 'object' && payload.meta !== null ? payload.meta : null
			const files = Array.isArray(payload?.files) ? payload.files : []
			let createCount = 0
			for (const f of files) {
				if (!f || typeof f.path !== 'string' || f.path.trim() === '') continue
				if (f.existed === false) createCount += 1
				if (relPaths.length < MAX_REL_PATHS_IN_LIST) {
					const resolvedPath = resolve(f.path)
					if (isWithin(mindRoot, resolvedPath)) {
						relPaths.push(relative(mindRoot, resolvedPath).replace(/\\/g, '/'))
					}
				}
			}
			kind = meta && typeof meta.kind === 'string' && meta.kind !== '' ? meta.kind : 'consolidate'
			if (kindFilter && kind !== kindFilter) continue
			if (meta !== null) {
				const targetSnapshotId = kind === 'pre-undo' && typeof meta.targetSnapshotId === 'string' ? meta.targetSnapshotId : undefined
				const targetTsMatch = targetSnapshotId ? /^consolidate-(\d{1,20})-/i.exec(targetSnapshotId) : null
				const targetCreatedAtMs = targetTsMatch ? Number(targetTsMatch[1]) : undefined
				summary = {
					kind,
					deduplicated: Number(meta.deduplicated) || 0,
					shardedTopics: Array.isArray(meta.shardedTopics) ? meta.shardedTopics.slice(0, 20) : [],
					factsSynced: Number(meta.factsSynced) || 0,
					fileCount: files.length,
					opsCount: Number(meta.opsCount) || 0,
					scopeKind: meta.scopeKind === 'project' ? 'project' : (kind === 'dream' ? 'person' : null),
					scopeKey: typeof meta.scopeKey === 'string' ? meta.scopeKey : null,
					summaryText: typeof meta.summary === 'string' ? meta.summary : '',
					...(targetSnapshotId ? { targetSnapshotId } : {}),
					...(typeof meta.targetKind === 'string' && meta.targetKind !== '' ? { targetKind: meta.targetKind } : {}),
					...(Number.isFinite(targetCreatedAtMs) && targetCreatedAtMs > 0 ? { targetCreatedAtMs } : {}),
					createCount,
				}
			}
		} catch {
			if (kindFilter) continue
			summary = null
		}
		row.kind = kind
		row.relPaths = relPaths
		row.summary = summary
		selected.push(row)
		if (selected.length >= limit) break
	}
	return selected
}

/** Prune old consolidation snapshots by age and count, newest first. */
export function pruneConsolidateSnapshots(home, options = {}) {
	const rawMaxKeep = Number(options?.maxKeep)
	const maxKeep = Number.isFinite(rawMaxKeep) ? Math.max(1, Math.floor(rawMaxKeep)) : 10
	const rawMaxAgeMs = Number(options?.maxAgeMs)
	const maxAgeMs = Number.isFinite(rawMaxAgeMs) && rawMaxAgeMs >= 0 ? rawMaxAgeMs : 14 * 86_400_000
	const nowMs = Number.isFinite(options?.now) ? options.now : Date.now()
	const snapshotsDir = resolve(snapshotsDirFor(home))
	let entries
	try {
		entries = readdirSync(snapshotsDir, { withFileTypes: true })
	} catch {
		return { removed: 0, kept: 0 }
	}
	const rows = []
	for (const entry of entries) {
		if (!entry.isFile()) continue
		const match = SNAPSHOT_FILE_RE.exec(entry.name)
		if (!match) continue
		const filePath = resolve(snapshotsDir, entry.name)
		if (dirname(filePath) !== snapshotsDir) continue
		let info
		try {
			info = statSync(filePath)
		} catch {
			continue
		}
		const parsedTs = Number(match[1])
		const createdAt = Number.isFinite(parsedTs) && parsedTs > 0 ? parsedTs : Math.floor(info.mtimeMs)
		rows.push({ filePath, createdAt, mtimeMs: info.mtimeMs, snapshotId: entry.name.slice(0, -'.json'.length) })
	}
	rows.sort((a, b) => b.createdAt - a.createdAt || b.mtimeMs - a.mtimeMs || a.snapshotId.localeCompare(b.snapshotId))
	let removed = 0
	let kept = 0
	for (let index = 0; index < rows.length; index += 1) {
		const row = rows[index]
		const tooMany = index >= maxKeep
		const tooOld = nowMs - row.createdAt > maxAgeMs
		if (tooMany || tooOld) {
			try {
				rmSync(row.filePath, { force: true })
				removed += 1
			} catch {
				// Leave undeletable snapshots in place and keep counting.
			}
		} else {
			kept += 1
		}
	}
	return { removed, kept }
}

export default {
	createConsolidateSnapshot,
	inspectConsolidateSnapshot,
	undoConsolidation,
	listConsolidateSnapshots,
	pruneConsolidateSnapshots,
	computeLineDiff,
}
