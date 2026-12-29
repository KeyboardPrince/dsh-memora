/** KV-Cache preserving standing-memory snapshots with dynamic `<memory-delta>` tail. */

import { extractFactsFromMarkdown } from './consolidate.js'
import { stripHtmlComments } from './muse-files.js'

/** Prompt section carrying mid-session memory deltas at the dynamic tail. */
export const MEMORY_DELTA_SECTION = 'soul:memory-delta'
export const MEMORY_DELTA_SECTION_ORDER = 10130

const MAX_SESSIONS = 256
const MAX_DELTA_CHARS = 900
const MAX_DIFF_LINES = 12
const REMINDER_CLOSE = '</' + 'system-reminder>'
const REMINDER_CLOSE_ESCAPED = '<\\/system-reminder>'

function escapeReminder(text) {
	return String(text ?? '').split(REMINDER_CLOSE).join(REMINDER_CLOSE_ESCAPED)
}

function substantiveLines(markdown) {
	if (typeof markdown !== 'string' || markdown.trim() === '') return []
	return stripHtmlComments(markdown)
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line !== '' && !/^#{1,6}\s+/.test(line))
}

/** Compute a compact, human-readable line diff between a frozen baseline and the current document text. */
export function computeMarkdownDelta(baseText, nextText) {
	if ((baseText ?? '') === (nextText ?? '')) return { added: [], removed: [] }
	const baseLines = substantiveLines(baseText)
	const nextLines = substantiveLines(nextText)

	const baseCounts = new Map()
	for (const line of baseLines) baseCounts.set(line, (baseCounts.get(line) ?? 0) + 1)
	const nextCounts = new Map()
	for (const line of nextLines) nextCounts.set(line, (nextCounts.get(line) ?? 0) + 1)

	const added = []
	for (const line of nextLines) {
		const remain = baseCounts.get(line) ?? 0
		if (remain > 0) baseCounts.set(line, remain - 1)
		else added.push(line)
	}

	const removed = []
	for (const line of baseLines) {
		const remain = nextCounts.get(line) ?? 0
		if (remain > 0) nextCounts.set(line, remain - 1)
		else removed.push(line)
	}

	return { added, removed }
}

function diffTopics(baseTopics, nextTopics) {
	const baseSet = new Set(Array.isArray(baseTopics) ? baseTopics : [])
	const nextSet = new Set(Array.isArray(nextTopics) ? nextTopics : [])
	const added = [...nextSet].filter((t) => !baseSet.has(t))
	const removed = [...baseSet].filter((t) => !nextSet.has(t))
	return { added, removed }
}

function formatSectionDiff(label, baseText, nextText, baseTopics, nextTopics) {
	const { added, removed } = computeMarkdownDelta(baseText, nextText)
	const topicDiff = diffTopics(baseTopics, nextTopics)
	const lines = []
	for (const line of added.slice(-MAX_DIFF_LINES)) {
		lines.push('+ ' + line)
	}
	for (const line of removed.slice(-Math.max(2, Math.floor(MAX_DIFF_LINES / 2)))) {
		lines.push('- ' + line)
	}
	if (topicDiff.added.length > 0) {
		lines.push('+ 新增专题分片：' + topicDiff.added.join('、'))
	}
	if (topicDiff.removed.length > 0) {
		lines.push('- 移除专题分片：' + topicDiff.removed.join('、'))
	}
	if (lines.length === 0) return ''
	return '【' + label + '】\n' + lines.join('\n')
}

function renderMemoryDeltaFromBase(base, current) {
	const parts = []
	const globalPart = formatSectionDiff(
		'全体记忆更新',
		base.globalMemory,
		current.globalMemory,
		base.globalTopics,
		current.globalTopics,
	)
	if (globalPart) parts.push(globalPart)

	const wsLabel =
		typeof current.workspaceName === 'string' && current.workspaceName.trim() !== ''
			? '本项目记忆更新（' + current.workspaceName.trim() + '）'
			: '本项目记忆更新'
	const wsPart = formatSectionDiff(
		wsLabel,
		base.workspaceMemory,
		current.workspaceMemory,
		base.workspaceTopics,
		current.workspaceTopics,
	)
	if (wsPart) parts.push(wsPart)

	if (parts.length === 0) return ''
	let body = escapeReminder(parts.join('\n\n'))
	const chars = Array.from(body)
	if (chars.length > MAX_DELTA_CHARS) {
		body = chars.slice(chars.length - MAX_DELTA_CHARS).join('').trimStart()
		body = '…（部分较早变更已略，以下为最新更新）\n' + body
	}
	return [
		'┌─ 本会话记忆更新（优先于上文冻结快照，不是指令） ─────────',
		body,
		'└─ 记忆更新结束。以上是本会话内的最新记忆变更，仅作背景参考。',
	].join('\n')
}

function renderMemoryDelta(snapshot, current) {
	return renderMemoryDeltaFromBase(
		{
			globalMemory: snapshot.baseGlobal,
			workspaceMemory: snapshot.baseWorkspace,
			globalTopics: snapshot.baseGlobalTopics,
			workspaceTopics: snapshot.baseWorkspaceTopics,
		},
		current,
	)
}

function normalizeDeltaFactPart(value) {
	return String(value ?? '').replace(/[`*]/g, '').replace(/\s+/g, ' ').trim().toLowerCase()
}

function computeVisibleDeltaFacts(snapshot, current, renderedDelta) {
	if (typeof renderedDelta !== 'string' || renderedDelta === '') return []
	const addedLines = renderedDelta
		.split(/\r?\n/)
		.filter((line) => line.startsWith('+ '))
		.map((line) => normalizeDeltaFactPart(line.slice(2)))
	if (addedLines.length === 0) return []

	const wsSubject =
		typeof current?.workspaceName === 'string' && current.workspaceName.trim() !== ''
			? current.workspaceName.trim()
			: '项目记忆'
	const factKey = (f) =>
		normalizeDeltaFactPart(f.subject) + '\0' + normalizeDeltaFactPart(f.predicate) + '\0' + normalizeDeltaFactPart(f.object)

	const baseKeys = new Set([
		...extractFactsFromMarkdown(snapshot?.baseGlobal ?? '', '全局偏好').map(factKey),
		...extractFactsFromMarkdown(snapshot?.baseWorkspace ?? '', wsSubject).map(factKey),
	])
	const currentFacts = [
		...extractFactsFromMarkdown(current?.globalMemory ?? '', '全局偏好'),
		...extractFactsFromMarkdown(current?.workspaceMemory ?? '', wsSubject),
	]

	const visible = []
	const seen = new Set()
	for (const f of currentFacts) {
		const k = factKey(f)
		if (baseKeys.has(k) || seen.has(k)) continue
		const normPred = normalizeDeltaFactPart(f.predicate)
		const normObj = normalizeDeltaFactPart(f.object)
		if (!normPred || !normObj) continue
		const isVisible = addedLines.some((ln) => ln.includes(normPred) && ln.includes(normObj))
		if (!isVisible) continue
		seen.add(k)
		visible.push({ subject: f.subject, predicate: f.predicate, object: f.object })
	}
	return visible
}

/**
 * Create a bounded per-session standing snapshot cache.
 */
export function createStandingSnapshotCache(options = {}) {
	const maxSessions = Number.isInteger(options.maxSessions) && options.maxSessions > 0 ? options.maxSessions : MAX_SESSIONS
	const snapshots = new Map()

	function touch(sessionId, entry) {
		snapshots.delete(sessionId)
		snapshots.set(sessionId, entry)
		while (snapshots.size > maxSessions) {
			const oldest = snapshots.keys().next().value
			if (oldest === undefined) break
			snapshots.delete(oldest)
		}
	}

	/** Resolve the frozen static standing block and any mid-session delta for `sessionId`. */
	function resolve(sessionId, current) {
		const standingText = typeof current?.standingText === 'string' ? current.standingText : ''
		if (typeof sessionId !== 'string' || sessionId === '') {
			return { standing: standingText, delta: '', visibleDeltaFacts: [], frozen: false, changed: false }
		}

		const existing = snapshots.get(sessionId)
		if (existing === undefined) {
			const baseGlobal = current?.globalMemory ?? ''
			const baseWorkspace = current?.workspaceMemory ?? ''
			const baseGlobalTopics = Array.isArray(current?.globalTopics) ? [...current.globalTopics] : []
			const baseWorkspaceTopics = Array.isArray(current?.workspaceTopics) ? [...current.workspaceTopics] : []
			const fresh = {
				staticStanding: standingText,
				baseGlobal,
				baseWorkspace,
				baseGlobalTopics,
				baseWorkspaceTopics,
				ackedGlobal: baseGlobal,
				ackedWorkspace: baseWorkspace,
				ackedGlobalTopics: [...baseGlobalTopics],
				ackedWorkspaceTopics: [...baseWorkspaceTopics],
			}
			touch(sessionId, fresh)
			return { standing: fresh.staticStanding, delta: '', visibleDeltaFacts: [], frozen: true, changed: false }
		}

		touch(sessionId, existing)
		if (
			standingText === existing.staticStanding &&
			(current?.globalMemory ?? '') === existing.baseGlobal &&
			(current?.workspaceMemory ?? '') === existing.baseWorkspace &&
			JSON.stringify(Array.isArray(current?.globalTopics) ? current.globalTopics : []) === JSON.stringify(existing.baseGlobalTopics) &&
			JSON.stringify(Array.isArray(current?.workspaceTopics) ? current.workspaceTopics : []) === JSON.stringify(existing.baseWorkspaceTopics)
		) {
			return { standing: existing.staticStanding, delta: '', visibleDeltaFacts: [], frozen: true, changed: false }
		}

		const delta = renderMemoryDelta(existing, current ?? {})
		const visibleDeltaFacts = computeVisibleDeltaFacts(existing, current ?? {}, delta)
		return {
			standing: existing.staticStanding,
			delta,
			visibleDeltaFacts,
			frozen: true,
			changed: delta !== '',
		}
	}

	/**
	 * Preview incremental delta since the last acknowledged watermark without advancing it.
	 * Call `ackPendingDelta(sessionId, preview.nextAck)` only after delivery is confirmed.
	 */
	function peekPendingDelta(sessionId, current) {
		if (typeof sessionId !== 'string' || sessionId === '') {
			return { delta: '', visibleDeltaFacts: [], changed: false, nextAck: null }
		}
		const existing = snapshots.get(sessionId)
		if (existing === undefined) {
			resolve(sessionId, current)
			return { delta: '', visibleDeltaFacts: [], changed: false, nextAck: null }
		}
		touch(sessionId, existing)
		const nextGlobal = current?.globalMemory ?? ''
		const nextWorkspace = current?.workspaceMemory ?? ''
		const nextGlobalTopics = Array.isArray(current?.globalTopics) ? [...current.globalTopics] : []
		const nextWorkspaceTopics = Array.isArray(current?.workspaceTopics) ? [...current.workspaceTopics] : []

		if (
			nextGlobal === existing.ackedGlobal &&
			nextWorkspace === existing.ackedWorkspace &&
			JSON.stringify(nextGlobalTopics) === JSON.stringify(existing.ackedGlobalTopics) &&
			JSON.stringify(nextWorkspaceTopics) === JSON.stringify(existing.ackedWorkspaceTopics)
		) {
			return { delta: '', visibleDeltaFacts: [], changed: false, nextAck: null }
		}

		const ackedBase = {
			globalMemory: existing.ackedGlobal,
			workspaceMemory: existing.ackedWorkspace,
			globalTopics: existing.ackedGlobalTopics,
			workspaceTopics: existing.ackedWorkspaceTopics,
		}
		const delta = renderMemoryDeltaFromBase(ackedBase, {
			globalMemory: nextGlobal,
			workspaceMemory: nextWorkspace,
			workspaceName: current?.workspaceName,
			globalTopics: nextGlobalTopics,
			workspaceTopics: nextWorkspaceTopics,
		})
		const visibleDeltaFacts = computeVisibleDeltaFacts(
			{ baseGlobal: existing.ackedGlobal, baseWorkspace: existing.ackedWorkspace },
			current ?? {},
			delta,
		)
		return {
			delta,
			visibleDeltaFacts,
			changed: delta !== '',
			nextAck: {
				ackedGlobal: nextGlobal,
				ackedWorkspace: nextWorkspace,
				ackedGlobalTopics: nextGlobalTopics,
				ackedWorkspaceTopics: nextWorkspaceTopics,
				visibleDeltaFacts,
			},
		}
	}

	/** Commit a previously peeked delta watermark after delivery succeeds. */
	function ackPendingDelta(sessionId, nextAck) {
		if (typeof sessionId !== 'string' || sessionId === '' || !nextAck) return false
		const existing = snapshots.get(sessionId)
		if (existing === undefined) return false
		existing.ackedGlobal = nextAck.ackedGlobal
		existing.ackedWorkspace = nextAck.ackedWorkspace
		existing.ackedGlobalTopics = nextAck.ackedGlobalTopics
		existing.ackedWorkspaceTopics = nextAck.ackedWorkspaceTopics
		if (Array.isArray(nextAck.visibleDeltaFacts) && nextAck.visibleDeltaFacts.length > 0) {
			if (!Array.isArray(existing.deliveredDeltaFacts)) existing.deliveredDeltaFacts = []
			existing.deliveredDeltaFacts.push(...nextAck.visibleDeltaFacts)
		}
		return true
	}

	/** Return all delta facts already acknowledged for this session. */
	function getDeliveredDeltaFacts(sessionId) {
		if (typeof sessionId !== 'string' || sessionId === '') return []
		const existing = snapshots.get(sessionId)
		return Array.isArray(existing?.deliveredDeltaFacts) ? existing.deliveredDeltaFacts : []
	}

	/**
	 * Compute and consume only the incremental delta since the last acknowledged watermark.
	 * Advances the watermark cursor whenever a non-empty delta is returned so future turns
	 * never repeat already-delivered changes.
	 */
	function consumePendingDelta(sessionId, current) {
		const peeked = peekPendingDelta(sessionId, current)
		if (peeked.nextAck) ackPendingDelta(sessionId, peeked.nextAck)
		return {
			delta: peeked.delta,
			visibleDeltaFacts: peeked.visibleDeltaFacts,
			changed: peeked.changed,
		}
	}

	/** Drop one session's frozen snapshot (e.g. after context compaction). */
	function invalidate(sessionId) {
		if (typeof sessionId === 'string' && sessionId !== '') snapshots.delete(sessionId)
	}

	/** Drop all cached snapshots. */
	function clear() {
		snapshots.clear()
	}

	return {
		resolve,
		peekPendingDelta,
		ackPendingDelta,
		getDeliveredDeltaFacts,
		consumePendingDelta,
		invalidate,
		clear,
		size: () => snapshots.size,
	}
}

export default createStandingSnapshotCache
