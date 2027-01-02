/** Unified memory governance lifecycle: trash / retire / restore / purge / fact retract & durable undo. */

import { isAbsolute, relative } from 'node:path'

import { joinSections, normalizeFactPredicate, parseKeyValueBullet, parseSectionBlocks, splitIntoSections } from './consolidate.js'
import { resolveSoulHome } from './identity.js'
import { listTopicMemories, readMuseFile, resolveMusePaths, resolveWorkspaceMemoryLocation, writeMuseFile } from './muse-files.js'
import { isLearnableNoise } from './noise.js'
import { SCOPE_PERSON, SCOPE_PROJECT, scopeForRoot } from './scope.js'

const DAY_MS = 86_400_000
const MODEL_ACTIONS = new Set(['trash_raw', 'retire_raw', 'restore_raw', 'purge_trash', 'trash_digest', 'retire_digest', 'retract_fact'])
const ACTION_LABELS = {
	trash_raw: '移入回收站原话',
	retire_raw: '标为过时原话',
	restore_raw: '恢复原话',
	purge_trash: '彻底清理回收站原话',
	trash_digest: '移入回收站工程摘要',
	retire_digest: '标为过时工程摘要',
	retract_fact: '撤回现行结论',
}
function normalizeFactValue(value) {
	return String(value ?? '').replace(/\s+/g, ' ').trim()
}

function normalizeFactKey(raw) {
	let key = normalizeFactPredicate(raw)
	const bold = /^\*\*([\s\S]+?)\*\*$/.exec(key)
	if (bold) key = bold[1]
	return normalizeFactPredicate(key).trim().toLowerCase()
}

function sameFactValue(docValue, factValue) {
	const docNorm = normalizeFactValue(docValue)
	const factNorm = normalizeFactValue(factValue)
	if (docNorm === factNorm) return true
	const docClean = normalizeFactValue(normalizeFactPredicate(docNorm))
	const factClean = normalizeFactValue(normalizeFactPredicate(factNorm))
	return docClean !== '' && docClean === factClean
}

function parseFactBlocks(markdown) {
	return splitIntoSections(markdown).map((section, sectionIndex) => ({
		section,
		sectionIndex,
		blocks: parseSectionBlocks(section.lines),
	}))
}

function planFactDocRemoval(markdown, fact) {
	const targetPredicate = normalizeFactKey(fact.predicate)
	if (targetPredicate === '') return null
	let removed = 0
	const removedBlocks = []
	const removedWithSections = []
	const parsed = parseFactBlocks(markdown)
	for (const entry of parsed) {
		const headingLine = typeof entry.section?.headingLine === 'string' ? entry.section.headingLine.trim() : ''
		const fallbackLine = Array.isArray(entry.section?.lines) && typeof entry.section.lines[0] === 'string'
			? entry.section.lines[0].trim()
			: ''
		const heading = /^#{1,3}\s+/.test(headingLine)
			? headingLine
			: (/^#{1,3}\s+/.test(fallbackLine) ? fallbackLine : '')
		const removeIndexes = new Set()
		for (const block of entry.blocks) {
			if (block.type !== 'bullet' || block.pointer) continue
			const kv = parseKeyValueBullet(block.parentLine)
			if (!kv) continue
			if (normalizeFactKey(kv.key) !== targetPredicate) continue
			if (!sameFactValue(kv.value, fact.object)) continue
			removeIndexes.add(block.index)
			removed += 1
			removedBlocks.push(block.text)
			removedWithSections.push({ heading, text: block.text })
		}
		if (removeIndexes.size === 0) continue
		const kept = []
		for (const block of entry.blocks) {
			if (removeIndexes.has(block.index)) continue
			kept.push(...block.lines)
		}
		entry.section.lines = kept
	}
	if (removed === 0) return null
	return { nextContent: joinSections(parsed.map((entry) => entry.section)), removedBlocks, removedWithSections }
}

function removeFactBlocksFromMarkdown(markdown, fact) {
	const plan = planFactDocRemoval(markdown, fact)
	return plan === null ? null : plan.nextContent
}

function collectFactDocRemovals(resolvedHome, fact) {
	const docPaths = new Set()
	if (fact.scopeKind === SCOPE_PROJECT) {
		const loc = resolveWorkspaceMemoryLocation(resolvedHome, { scopeKey: fact.scopeKey })
		if (loc) docPaths.add(loc.path)
		for (const t of listTopicMemories(resolvedHome, { scopeKey: fact.scopeKey })) docPaths.add(t.path)
	} else {
		docPaths.add(resolveMusePaths(resolvedHome).globalMemory)
		for (const t of listTopicMemories(resolvedHome)) docPaths.add(t.path)
	}
	const root = resolveMusePaths(resolvedHome).root
	const affected = []
	for (const docPath of docPaths) {
		const file = readMuseFile(docPath)
		if (!file.exists) continue
		const plan = planFactDocRemoval(file.content, fact)
		if (plan === null) continue
		const label = relative(root, docPath).replace(/\\/g, '/') || basename(docPath)
		affected.push({ path: docPath, label, removedBlocks: plan.removedBlocks, removedWithSections: plan.removedWithSections, nextContent: plan.nextContent })
	}
	return affected
}

function publicDocRemovals(entries) {
	return entries.map((entry) => ({ path: entry.path, label: entry.label, removedBlocks: entry.removedBlocks }))
}
function findActiveFactById(store, id) {
	if (!store || typeof store.listFacts !== 'function') return null
	for (let offset = 0; ; offset += 200) {
		const page = store.listFacts({ status: 'active', limit: 200, offset })
		const rows = Array.isArray(page?.rows) ? page.rows : []
		const hit = rows.find((row) => row && row.id === id)
		if (hit) return hit
		const total = Number(page?.total)
		if (rows.length < 200 || !Number.isFinite(total) || offset + rows.length >= total) return null
	}
}

function replayFactDocRemovals(resolvedHome, docRemovals) {
	let docRestored = false
	const restoredDocs = []
	try {
		const root = resolveMusePaths(resolvedHome).root
		for (const doc of docRemovals) {
			if (!doc || typeof doc.path !== 'string') continue
			const rel = relative(root, doc.path)
			if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) continue
			const file = readMuseFile(doc.path)
			if (!file.exists) continue
			let updated = file.content
			const restoredBlocks = []
			const withSections = Array.isArray(doc.removedWithSections) && doc.removedWithSections.length > 0
				? doc.removedWithSections
				: (Array.isArray(doc.removedBlocks) ? doc.removedBlocks : []).map((text) => ({ heading: '', text }))
			for (const item of withSections) {
				const trimmedBlock = typeof item?.text === 'string' ? item.text.trim() : ''
				if (trimmedBlock === '' || updated.includes(trimmedBlock)) continue
				const targetHeading = typeof item?.heading === 'string' ? item.heading.trim() : ''
				let inserted = false
				if (targetHeading !== '') {
					const lines = updated.replace(/\r\n/g, '\n').split('\n')
					const hIdx = lines.findIndex((l) => {
						const t = l.trim()
						return t === targetHeading || (!/^#{1,3}\s+/.test(targetHeading) && t === '## ' + targetHeading)
					})
					if (hIdx >= 0) {
						let endIdx = lines.length
						for (let k = hIdx + 1; k < lines.length; k += 1) {
							if (/^#{1,3}\s+/.test(lines[k].trim())) {
								endIdx = k
								break
							}
						}
						while (endIdx > hIdx + 1 && lines[endIdx - 1].trim() === '') endIdx -= 1
						lines.splice(endIdx, 0, trimmedBlock)
						updated = lines.join('\n')
						if (!updated.endsWith('\n')) updated += '\n'
						inserted = true
					}
				}
				if (!inserted) {
					const separator = updated === '' || updated.endsWith('\n') ? '' : '\n'
					updated = updated + separator + trimmedBlock + '\n'
				}
				restoredBlocks.push(trimmedBlock)
			}
			if (restoredBlocks.length === 0) continue
			const saved = writeMuseFile(doc.path, updated, { checkSecret: false })
			if (!saved.ok) continue
			docRestored = true
			restoredDocs.push({ path: doc.path, label: doc.label || '', restoredBlocks })
		}
	} catch {}
	return { docRestored, restoredDocs }
}
function upsertFactBulletMarkdown(markdown, { predicate, object, subject }) {
	const subjectNorm = String(subject ?? '').trim().toLowerCase()
	const predicateNorm = normalizeFactKey(predicate)
	if (subjectNorm === '' || predicateNorm === '') return null
	let updated = false
	const parsed = parseFactBlocks(markdown)
	for (const entry of parsed) {
		if (String(entry.section.heading ?? '').trim().toLowerCase() !== subjectNorm) continue
		const match = entry.blocks.find((block) => {
			if (block.type !== 'bullet' || block.pointer) return false
			const kv = parseKeyValueBullet(block.parentLine)
			return kv !== null && normalizeFactKey(kv.key) === predicateNorm
		})
		if (!match) continue
		const pinMatch = /(?:\[pin\]|📌)/i.exec(match.parentLine)
		const pinPrefix = pinMatch ? pinMatch[0] + ' ' : ''
		const parentLine = '- ' + pinPrefix + '**' + predicate + '**：' + String(object).replace(/\r?\n/g, ' ')
		const nextLines = []
		for (const block of entry.blocks) {
			if (block.index === match.index) nextLines.push(parentLine, ...block.lines.slice(1))
			else nextLines.push(...block.lines)
		}
		entry.section.lines = nextLines
		updated = true
		break
	}
	if (!updated) return null
	return joinSections(parsed.map((entry) => entry.section))
}

function recordActivitySafe(store, entry) {
	if (!store || typeof store.recordActivity !== 'function') return null
	try {
		return store.recordActivity(entry)
	} catch {
		return null
	}
}

export function createMemoryLifecycle(deps = {}) {
	const getStore = deps.getStore
	const resolveHome = typeof deps.resolveHome === 'function' ? deps.resolveHome : () => resolveSoulHome()
	const onMemoryRetired = typeof deps.onMemoryRetired === 'function' ? deps.onMemoryRetired : null
	const onAuxDirty = typeof deps.onAuxDirty === 'function' ? deps.onAuxDirty : null
	const onMutation = typeof deps.onMutation === 'function' ? deps.onMutation : null
	const now = typeof deps.now === 'function' ? deps.now : () => Date.now()

	const notifyRetired = (payload) => {
		if (!onMemoryRetired) return
		try { onMemoryRetired(payload) } catch {}
	}
	const markMutation = () => {
		if (!onMutation) return
		try { onMutation() } catch {}
	}
	const markAuxDirty = () => {
		if (!onAuxDirty) return
		try { onAuxDirty() } catch {}
	}

	/** Shared single-fact retraction used by both model retract_fact and panel fact-retract. */
	function retractOneFact({ id, syncDocs = true, at = now() }) {
		const store = getStore()
		if (!store || typeof store.retractFact !== 'function') return null
		const fact = store.retractFact(id, at)
		if (!fact) return null
		const resolvedHome = resolveHome()
		const docRemovals = []
		if (syncDocs !== false) {
			try {
				for (const plan of collectFactDocRemovals(resolvedHome, fact)) {
					const saved = writeMuseFile(plan.path, plan.nextContent)
					if (saved.ok) {
						docRemovals.push({ path: plan.path, label: plan.label, removedBlocks: plan.removedBlocks, removedWithSections: plan.removedWithSections })
					}
				}
			} catch {}
		}
		try {
			if (typeof store.setFactRetractUndo === 'function') {
				store.setFactRetractUndo(fact.id, { v: 1, factId: fact.id, at, docRemovals })
			}
		} catch {}
		return { fact, docSynced: docRemovals.length > 0, docRemovals }
	}

	/** Panel-facing single fact retract / dry-run preview. */
	function retractFact(input = {}) {
		const id = typeof input.id === 'string' ? input.id.trim() : ''
		if (!id) return { ok: false, status: 400, error: '缺少事实 id' }
		const store = getStore()
		if (!store) return { ok: false, status: 500, error: '本地记忆库不可用' }
		const resolvedHome = resolveHome()
		if (input.dryRun === true) {
			const fact = findActiveFactById(store, id)
			if (!fact) return { ok: false, status: 404, error: '找不到该条活跃事实' }
			let affected = []
			try { affected = collectFactDocRemovals(resolvedHome, fact) } catch {}
			return { ok: true, preview: true, fact, affectedDocs: publicDocRemovals(affected) }
		}
		const res = retractOneFact({ id, syncDocs: input.syncDocs !== false, at: now() })
		if (!res) return { ok: false, status: 404, error: '找不到该条活跃事实' }
		recordActivitySafe(store, {
			actor: 'user',
			kind: 'fact_retract',
			title: '撤回了事实：' + res.fact.subject + ' · ' + res.fact.predicate,
			subtitle: String(res.fact.object ?? '').slice(0, 48),
			target: res.fact.scopeKind === SCOPE_PROJECT ? 'ws:' + res.fact.scopeKey : 'global-memory',
			detail: { id: res.fact.id, subject: res.fact.subject, predicate: res.fact.predicate, docRemovals: res.docRemovals },
		})
		notifyRetired({
			factIds: [res.fact.id],
			labels: [res.fact.summary],
			items: [{ ref: 'fact:' + res.fact.id, id: res.fact.id, summary: res.fact.summary, reason: '事实已在工作台标为过时' }],
		})
		markMutation()
		return { ok: true, fact: res.fact, docSynced: res.docSynced, affectedDocs: res.docRemovals }
	}

	/** Restore a retracted fact and replay its durable Markdown undo receipt idempotently. */
	function restoreFact(input = {}) {
		const id = typeof input.id === 'string' ? input.id.trim() : ''
		if (!id) return { ok: false, status: 400, error: '缺少事实 id' }
		const store = getStore()
		const fact = store && typeof store.restoreFact === 'function' ? store.restoreFact(id) : null
		if (!fact) return { ok: false, status: 409, error: '无法恢复该条事实（可能已有同主题活跃结论）' }
		let docRestored = false
		let restoredDocs = []
		if (input.restoreDocs !== false && store) {
			let docRemovals = null
			try {
				if (typeof store.getFactRetractUndo === 'function') {
					const receipt = store.getFactRetractUndo(fact.id)
					if (receipt && Array.isArray(receipt.docRemovals)) docRemovals = receipt.docRemovals
				}
				if (docRemovals === null && typeof store.findLegacyFactRetractDocRemovals === 'function') {
					docRemovals = store.findLegacyFactRetractDocRemovals(fact.id)
				}
			} catch {}
			if (Array.isArray(docRemovals) && docRemovals.length > 0) {
				const replayed = replayFactDocRemovals(resolveHome(), docRemovals)
				docRestored = replayed.docRestored
				restoredDocs = replayed.restoredDocs
			}
		}
		markMutation()
		return { ok: true, fact, docRestored, restoredDocs }
	}

	/** Undo a prior store.forgetRaw receipt handle. */
	function undoForget(input) {
		const handle = typeof input === 'string' ? input : (typeof input?.handle === 'string' ? input.handle : '')
		const store = getStore()
		const result = store && typeof store.undoForget === 'function' ? store.undoForget(handle) : null
		if (!result) return { ok: false, status: 400, error: '撤销凭证无效或已过期' }
		markMutation()
		return { ok: true, undo: result }
	}

	/** Model mind_memory_manage governance action. */
	function runAction(request = {}) {
		const a = request.args && typeof request.args === 'object' ? request.args : request
		const isVerifiedConflictRetract =
			a.action === 'retract_fact' &&
			a.conflict_verified === true &&
			Array.isArray(a.ids) &&
			a.ids.some((id) => typeof id === 'string' && id.trim() !== '') &&
			typeof a.reason === 'string' &&
			a.reason.trim() !== ''
		if (a.user_requested !== true && !isVerifiedConflictRetract) {
			return {
				ok: false,
				code: 'user_requested_required',
				message:
					a.action === 'retract_fact' && a.conflict_verified === true
						? '冲突淘汰 retract_fact 必须同时提供明确的 ids 和 reason。'
						: '只有用户明确要求时才能清理或删除记忆：请传 user_requested: true。',
			}
		}
		const action = typeof a.action === 'string' ? a.action.trim() : ''
		if (!MODEL_ACTIONS.has(action)) {
			return { ok: false, code: 'invalid_action', message: '未知的清理动作：' + (action || '（空）') + '。' }
		}
		const store = getStore()
		if (!store) return { ok: false, code: 'store_unavailable', message: '本地记忆库不可用。' }

		const scope = a.scope === 'project' || a.scope === 'global' ? a.scope : 'all'
		const projectRoot = request.projectRoot
		if (scope === 'project' && !projectRoot) {
			return { ok: false, code: 'no_project', message: '当前会话不在项目工作区，无法按 project 范围操作。' }
		}
		const explicitIds = Array.isArray(a.ids)
			? [...new Set(a.ids.filter((id) => typeof id === 'string' && id.trim() !== '').map((id) => id.trim()))]
			: []
		const query = typeof a.query === 'string' ? a.query.trim() : ''
		let since = null
		if (a.days !== undefined && a.days !== null) {
			const days = Number(a.days)
			if (!Number.isFinite(days) || days <= 0) {
				return { ok: false, code: 'invalid_days', message: 'days 必须是正数。' }
			}
			since = now() - days * DAY_MS
		}
		const isRawAction = action === 'trash_raw' || action === 'retire_raw' || action === 'restore_raw'
		let role = null
		if (isRawAction && a.role !== undefined && a.role !== null && a.role !== '') {
			if (a.role !== 'user' && a.role !== 'assistant') {
				return { ok: false, code: 'invalid_role', message: 'role 只能是 user 或 assistant。' }
			}
			role = a.role
		}
		if (action !== 'purge_trash' && explicitIds.length === 0 && query === '') {
			return { ok: false, code: 'missing_targets', message: '请提供 ids 或 query 指定要处理的记录。' }
		}

		const targetKind = isRawAction ? 'raw' : (action === 'trash_digest' || action === 'retire_digest' ? 'digest' : 'fact')
		const projectScopeKey = scope === 'project' ? scopeForRoot(projectRoot).key : ''
		let matched = []
		let autoDryRun = false
		if (action !== 'purge_trash') {
			if (explicitIds.length > 0) {
				if (scope !== 'all' && typeof store.listScopeRowsByIds === 'function') {
					const scopeRows = store.listScopeRowsByIds(targetKind, explicitIds)
					for (const sr of scopeRows) {
						const inScope =
							scope === 'global'
								? sr.scopeKind === SCOPE_PERSON
								: sr.scopeKind === SCOPE_PROJECT && sr.scopeKey === projectScopeKey
						if (!inScope) {
							return {
								ok: false,
								code: 'out_of_scope',
								message: '指定 ids 包含当前 project/global 范围之外的记录，已拒绝以防跨项目误删。',
							}
						}
					}
				}
				matched = explicitIds.map((id) => ({ id }))
			} else {
				const words = query.split(/\s+/).filter(Boolean)
				matched = typeof store.listManageTargets === 'function'
					? store.listManageTargets({ targetKind, mode: action, words, scope, scopeKey: projectScopeKey, since, role, limit: 50 })
					: []
				autoDryRun = matched.length > 10 && a.confirm_batch !== true
			}
		}
		const dryRun = a.dry_run === true || autoDryRun
		if (dryRun) {
			return {
				ok: true,
				action,
				dry_run: true,
				preview: true,
				matched: matched.length,
				ids: matched.map((item) => item.id),
				items: matched.slice(0, 10),
				...(autoDryRun ? { confirm_batch_required: true } : {}),
				message: '预览（dry_run）：匹配 ' + matched.length + ' 条记录，尚未执行任何更改。' + (autoDryRun ? '超过 10 条，如确认执行请传 confirm_batch: true。' : ''),
			}
		}

		const at = now()
		const reason = typeof a.reason === 'string' ? a.reason.trim() : ''
		const auditReason = reason || '用户明确要求清理记忆'
		const affectedIds = []
		const affectedItems = []
		const handles = []
		let counts = null
		if (action === 'trash_raw' || action === 'retire_raw') {
			for (const item of matched) {
				const before = typeof store.getRaw === 'function' ? store.getRaw(item.id, { includeDeleted: true }) : null
				let ok = false
				if (action === 'trash_raw' && typeof store.forgetRaw === 'function') {
					const receipt = store.forgetRaw(item.id)
					if (receipt) {
						ok = true
						if (typeof receipt.handle === 'string') handles.push(receipt.handle)
					}
				} else if (action === 'trash_raw') {
					ok = Boolean(store.softDeleteRaw(item.id, at))
				} else {
					ok = Boolean(store.retireRaw(item.id, at))
				}
				if (ok) {
					affectedIds.push(item.id)
					affectedItems.push({ id: item.id, summary: String(before?.text ?? item.id).slice(0, 120) })
				}
			}
		} else if (action === 'restore_raw') {
			for (const item of matched) {
				let ok = false
				if (typeof store.restoreRaw === 'function' && store.restoreRaw(item.id)) ok = true
				if (typeof store.unretireRaw === 'function' && store.unretireRaw(item.id)) ok = true
				if (ok) affectedIds.push(item.id)
			}
		} else if (action === 'trash_digest' || action === 'retire_digest') {
			const method =
				action === 'trash_digest'
					? typeof store.softDeleteToolDigest === 'function'
						? store.softDeleteToolDigest
						: store.deleteToolDigest
					: store.retireToolDigest
			for (const item of matched) {
				const before = typeof store.getToolDigest === 'function' ? store.getToolDigest(item.id) : null
				const ok = typeof method === 'function' ? method.call(store, item.id, at) : false
				if (ok) {
					affectedIds.push(item.id)
					affectedItems.push({ id: item.id, summary: String(before?.summary ?? item.id).slice(0, 120) })
				}
			}
		} else if (action === 'retract_fact') {
			for (const item of matched) {
				const r = retractOneFact({ id: item.id, syncDocs: true, at })
				if (!r) continue
				affectedIds.push(item.id)
				affectedItems.push({ id: item.id, summary: String(r.fact.summary ?? item.id).slice(0, 120) })
			}
			if (affectedIds.length > 0) markAuxDirty()
		} else if (action === 'purge_trash') {
			let beforeTrashed = []
			try {
				if (typeof store.listTrashedRawPreviews === 'function') beforeTrashed = store.listTrashedRawPreviews()
			} catch {}
			const textById = new Map(beforeTrashed.map((row) => [row.id, row.text]))
			const res =
				typeof store.purgeDeletedRawsDetailed === 'function'
					? store.purgeDeletedRawsDetailed({ all: true, detachDigestRefs: a.force_cited !== false })
					: { removed: Number(store.purgeDeletedRaws({ all: true }) ?? 0), skippedCited: 0, detachedDigests: 0, removedIds: [] }
			counts = {
				removed: Number(res?.removed ?? 0),
				skippedCited: Number(res?.skippedCited ?? 0),
				detachedDigests: Number(res?.detachedDigests ?? 0),
			}
			const removedIds = Array.isArray(res?.removedIds) ? res.removedIds : []
			for (const id of removedIds) {
				affectedIds.push(id)
				affectedItems.push({ id, summary: String(textById.get(id) ?? id).slice(0, 120) })
			}
		}

		const affected = action === 'purge_trash' ? counts.removed : affectedIds.length
		const actionLabel = ACTION_LABELS[action]
		let message = ''
		if (action === 'purge_trash') {
			message = '已' + actionLabel + ' ' + counts.removed + ' 条'
			if (counts.skippedCited > 0) message += '；另有 ' + counts.skippedCited + ' 条仍被现行时间线结论引用，已保留'
			if (counts.detachedDigests > 0) message += '；同时解除了 ' + counts.detachedDigests + ' 条工程摘要的引用'
			message += '。'
		} else if (affected > 0) {
			const shown = affectedIds.slice(0, 12).join(', ')
			message = '已' + actionLabel + ' ' + affected + ' 条：' + shown + (affectedIds.length > 12 ? ' 等' : '') + '。'
		} else {
			message = '没有匹配到可' + actionLabel + '的记录。'
		}

		if (action !== 'purge_trash' && affectedIds.length > 0 && onMemoryRetired) {
			const items = affectedItems.map((item) => ({ ...item, reason: auditReason }))
			try {
				if (action === 'trash_raw' || action === 'retire_raw') {
					onMemoryRetired({ rawIds: affectedIds, labels: items.map((i) => i.summary), items: items.map((i) => ({ ref: 'raw:' + i.id, id: i.id, summary: i.summary, reason: i.reason })) })
				} else if (action === 'trash_digest' || action === 'retire_digest') {
					onMemoryRetired({ digestIds: affectedIds, labels: items.map((i) => i.summary), items: items.map((i) => ({ ref: 'digest:' + i.id, id: i.id, summary: i.summary, reason: i.reason })) })
				} else if (action === 'retract_fact') {
					onMemoryRetired({ factIds: affectedIds, labels: items.map((i) => i.summary), items: items.map((i) => ({ ref: 'fact:' + i.id, id: i.id, summary: i.summary, reason: i.reason })) })
				}
			} catch {}
		} else if (action === 'purge_trash' && affectedIds.length > 0 && onMemoryRetired) {
			try {
				onMemoryRetired({
					rawIds: affectedIds,
					labels: affectedItems.map((i) => i.summary),
					items: affectedItems.map((i) => ({ ref: 'raw:' + i.id, id: i.id, summary: i.summary, reason: auditReason })),
				})
			} catch {}
		}

		const mutated = action === 'purge_trash' ? counts.removed > 0 || counts.detachedDigests > 0 : affectedIds.length > 0
		if (mutated) markMutation()
		let activityId = null
		if (mutated && typeof store.recordActivity === 'function') {
			try {
				activityId = store.recordActivity({
					actor: 'model',
					kind: 'manage',
					title: '清理记忆：' + actionLabel,
					subtitle: reason !== '' ? reason : message.slice(0, 80),
					target: action === 'purge_trash' ? 'trash' : affectedIds[0] ? (action.endsWith('_digest') ? 'digest:' : action === 'retract_fact' ? 'fact:' : 'raw:') + affectedIds[0] : '',
					detail: { action, ids: affectedIds, affected, ...(counts ?? {}), reason: auditReason },
				})
			} catch {}
		}
		return {
			ok: true,
			action,
			dry_run: false,
			matched: action === 'purge_trash' ? undefined : matched.length,
			affected,
			ids: affectedIds,
			...(counts ?? {}),
			...(handles.length === 1 ? { handle: handles[0] } : {}),
			...(handles.length > 0 ? { handles, undo: { handles } } : {}),
			...(activityId !== null ? { activityId } : {}),
			message,
		}
	}

	/** Panel lifecycle ops; Markdown view projections (raw/muse) stay in the panel adapter. */
	function runPanelOp(op, input = {}) {
		const store = getStore()
		if (!store) return { ok: false, status: 500, error: '本地记忆库不可用' }
		const trimmed = (v) => (typeof v === 'string' ? v.trim() : '')
		const id = trimmed(input.id)

		if (op === 'forget-raw') {
			const rawId = typeof input.id === 'string' ? input.id : ''
			if (!rawId) return { ok: false, status: 400, error: '缺少原话 id' }
			const existing = store.getRaw(rawId)
			const receipt = store.forgetRaw(rawId)
			if (!receipt) return { ok: false, status: 404, error: '找不到该条原话或已被删除' }
			if (existing && existing.role === 'user' && isLearnableNoise(existing.text)) {
				try { store.recordNoiseDeletion(existing.text) } catch {}
			}
			markMutation()
			return { ok: true, handle: receipt.handle, undo: { handle: receipt.handle } }
		}

		if (op === 'restore-raw') {
			const restoreAll = input?.all === true
			const ids = Array.isArray(input?.ids)
				? input.ids.filter((x) => typeof x === 'string' && x.trim() !== '')
				: []
			if (restoreAll || ids.length > 0) {
				let restored = 0
				if (typeof store.restoreRawsBatch === 'function') {
					const res = store.restoreRawsBatch({ all: restoreAll, ids: restoreAll ? undefined : ids })
					restored = Number(res?.restored ?? 0)
				} else {
					for (const itemId of ids) {
						if (store.restoreRaw(itemId)) restored += 1
					}
				}
				markMutation()
				return { ok: true, restored }
			}
			if (!id) return { ok: false, status: 400, error: '缺少原话 id' }
			const ok = store.restoreRaw(id)
			if (!ok) return { ok: false, status: 404, error: '无法恢复该条原话' }
			markMutation()
			return { ok: true, restored: 1 }
		}

		if (op === 'retire-raw') {
			const targetId = typeof input.id === 'string' ? input.id.trim() : ''
			if (!targetId) return { ok: false, status: 400, error: '缺少原话 id' }
			const existing = store.getRaw(targetId)
			const ok = store.retireRaw(targetId)
			if (!ok) return { ok: false, status: 404, error: '找不到该条原话或已标为过时' }
			recordActivitySafe(store, {
				actor: 'user',
				kind: 'raw_retire',
				title: '将原话标为过时',
				subtitle: String(existing?.text ?? targetId).slice(0, 48),
				target: 'raw:' + targetId,
				detail: { id: targetId },
			})
			notifyRetired({
				rawIds: [targetId],
				labels: existing?.text ? [existing.text] : [],
				items: [{ ref: 'raw:' + targetId, id: targetId, summary: existing?.text ?? targetId, reason: '已在工作台标为过时' }],
			})
			markMutation()
			return { ok: true, id: targetId, retired: true }
		}

		if (op === 'unretire-raw') {
			const targetId = typeof input.id === 'string' ? input.id.trim() : ''
			if (!targetId) return { ok: false, status: 400, error: '缺少原话 id' }
			const ok = store.unretireRaw(targetId)
			if (!ok) return { ok: false, status: 404, error: '无法恢复该条原话' }
			markMutation()
			return { ok: true, id: targetId, retired: false }
		}

		if (op === 'purge-trash') {
			const dryRun = input?.dryRun === true
			const includeCited = input?.includeCited === true
			const detachDigestRefs = input?.detachDigestRefs !== false
			const rawIds = Array.isArray(input?.ids)
				? input.ids.filter((x) => typeof x === 'string' && x.trim() !== '')
				: null
			const hasIds = Array.isArray(input?.ids) && rawIds.length > 0
			const res = store.purgeDeletedRawsDetailed({
				all: !hasIds,
				ids: hasIds ? rawIds : undefined,
				includeCited,
				detachDigestRefs,
				dryRun,
			})
			if (dryRun) {
				const citedCount = Number(res.citedCount ?? res.skippedCited ?? 0)
				let citingFactCount = citedCount
				if (hasIds && rawIds.length === 1 && citedCount > 0 && typeof store.citationsForRawIds === 'function') {
					const info = store.citationsForRawIds(rawIds, { activeOnly: true, factOnly: true }).get(rawIds[0])
					if (info) citingFactCount = Array.isArray(info.citingFacts) && info.citingFacts.length > 0 ? info.citingFacts.length : info.count
				}
				return {
					ok: true,
					dryRun: true,
					total: Number(res.total ?? 0),
					purgeable: Number(res.purgeable ?? 0),
					citedCount,
					citingFactCount,
					trashDays: input.trashDays,
					settingsBroken: input.settingsBroken === true,
				}
			}
			markMutation()
			return { ok: true, purged: res.removed, skippedCited: res.skippedCited, detachedDigests: res.detachedDigests }
		}

		if (op === 'digest-delete' || op === 'digest-retire' || op === 'digest-unretire') {
			const spec = op === 'digest-delete'
				? { method: 'deleteToolDigest', notFound: '找不到该条工程摘要', extra: { deleted: true }, retiredReason: '工程摘要已删除' }
				: op === 'digest-retire'
					? { method: 'retireToolDigest', notFound: '找不到该条工程摘要或已标为过时', extra: { retired: true }, retiredReason: '工程摘要已标为过时' }
					: { method: 'unretireToolDigest', notFound: '无法恢复该条工程摘要', extra: { retired: false }, retiredReason: null }
			if (!id) return { ok: false, status: 400, error: '缺少工程摘要 id' }
			if (!store[spec.method](id)) return { ok: false, status: 404, error: spec.notFound }
			if (spec.retiredReason) notifyRetired({ digestIds: [id], labels: [id], items: [{ ref: 'digest:' + id, id, summary: id, reason: spec.retiredReason }] })
			const updated = typeof store.getToolDigest === 'function' ? store.getToolDigest(id) : null
			markMutation()
			return {
				ok: true,
				id,
				...spec.extra,
				...(updated ? { row: updated } : {}),
				revision: typeof store.getDigestRevision === 'function' ? store.getDigestRevision() : null,
			}
		}

		return { ok: false, status: 400, error: '不支持的生命周期操作：' + String(op) }
	}

	return {
		runAction,
		retractFact,
		restoreFact,
		undoForget,
		runPanelOp,
		upsertFactBullet: upsertFactBulletMarkdown,
	}
}
