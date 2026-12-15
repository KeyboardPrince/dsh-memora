/**
 * Host wiring for the 5 core model tools (`mind_*`):
 *
 * - `mind_project_note_write` — read/write workspace `MEMORY.md`
 * - `mind_global_note_write` — read/write global `MEMORY.md`
 * - `mind_identity_write` — read/write `IDENTITY.md` (write requires `user_requested: true`)
 * - `mind_soul_write` — read/write `SOUL.md` (write requires `user_requested: true`)
 * - `mind_memory_search` — hybrid keyword + vector search over verbatim raws
 *
 * The tools are built once (`createModelToolRegistrations`) and mounted
 * atomically into any scope that exposes `tools.register`
 * (`mountModelToolsInScope`). A live mount count per scope drives
 * `createToolStatusTracker`, so the prompt only advertises the maintenance
 * notice to an agent that really has every tool.
 *
 * @module @local/dsh-mind/host-tools
 */

import { gateMemoryWrite } from './define-tool.js'
import { resolveSoulHome } from './identity.js'
import { readMuseFile, resolveTopicLocation, searchMuseNotes } from './muse-files.js'
import {
	museGlobalMemoryTool,
	museIdentityWriteTool,
	museSoulWriteTool,
	museWorkspaceMemoryTool,
	recordDocWrite,
	recordSecretBlocked,
	writeModeSubtitle,
} from './muse-tools.js'
import { MIN_VECTOR_SIMILARITY, searchRaws } from './retrieve.js'
import { PERSON_SCOPE_KEY, SCOPE_PERSON, SCOPE_PROJECT, scopeForRoot } from './scope.js'

/**
 * Track which tools are mounted in which scope, and why a mount failed.
 *
 * @param expectedCount - how many tools a complete mount registers.
 * @returns the tracker: `markMounted` / `markUnmounted` / `markFailed` /
 *   `setGlobalError` / `isLiveFor(agent)` / `snapshot()`.
 */
export function createToolStatusTracker(expectedCount) {
	const total = Number.isInteger(expectedCount) && expectedCount > 0 ? expectedCount : 0
	const globalMounted = new Set()
	const agentMounted = new Map()
	const failures = new Map()
	let globalError = null

	const scopeKeyOf = (scopeKey) => (typeof scopeKey === 'string' && scopeKey !== '' ? scopeKey : String(scopeKey))

	const agentKeyOf = (agent) => {
		if (agent === null || agent === undefined) return null
		if (typeof agent === 'string') return agent === '' ? null : agent
		if (typeof agent === 'object') {
			const id = agent.id
			if (typeof id === 'string' && id !== '') return id
			return agent
		}
		return agent
	}

	return {
		total,
		markMounted(scopeKind, scopeKey, toolName) {
			if (scopeKind === 'agent') {
				const key = scopeKeyOf(scopeKey)
				const mounted = agentMounted.get(key) ?? new Set()
				mounted.add(toolName)
				agentMounted.set(key, mounted)
				return
			}
			globalMounted.add(toolName)
		},
		markUnmounted(scopeKind, scopeKey, toolName) {
			if (scopeKind === 'agent') {
				const key = scopeKeyOf(scopeKey)
				const mounted = agentMounted.get(key)
				if (mounted === undefined) return
				mounted.delete(toolName)
				if (mounted.size === 0) agentMounted.delete(key)
				return
			}
			globalMounted.delete(toolName)
		},
		markFailed(toolName, reason) {
			failures.set(String(toolName), String(reason ?? ''))
		},
		setGlobalError(reason) {
			globalError = reason === null || reason === undefined || reason === '' ? null : String(reason)
		},
		/**
		 * A partial mount never counts as live: advertising the notice to an
		 * agent that is missing one tool would send the model to a tool that
		 * is not there.
		 */
		isLiveFor(agent) {
			if (total === 0) return false
			if (globalMounted.size === total) return true
			const key = agentKeyOf(agent)
			if (key === null) return false
			const mounted = agentMounted.get(key)
			return mounted !== undefined && mounted.size === total
		},
		snapshot() {
			const okCount = globalMounted.size
			return {
				live: total > 0 && okCount === total,
				okCount,
				total,
				globalError,
				failures: Object.fromEntries(failures),
			}
		},
	}
}

/**
 * Build the 5 `mind_*` tool registrations without touching any host scope.
 *
 * @param deps - `{ defineTool, memoryEnabled, projectRootForSession, getStore, embedQuery, onIdentitySaved }`.
 * @returns `[toolName, factory, label]` triples; `factory(tools)` registers one tool and returns its unregister.
 */
export function createModelToolRegistrations(deps) {
	const {
		defineTool,
		memoryEnabled,
		projectRootForSession,
		getStore,
		embedQuery,
		onIdentitySaved,
		recentTurnRawIdsForSession,
		onMemoryRetired,
	} = deps

	const defineMemoryTool = (definition, isWrite) =>
		defineTool(gateMemoryWrite(definition, memoryEnabled, isWrite))
	/** Any of the three write shapes counts as a write, so the switch can gate them too. */
	const isWrite = (args) => {
		const a = args ?? {}
		return (
			(a.text !== undefined && a.text !== null) ||
			(a.old_text !== undefined && a.old_text !== null) ||
			(a.new_text !== undefined && a.new_text !== null) ||
			(a.append !== undefined && a.append !== null)
		)
	}

	const DAY_MS = 86_400_000

	const pad2 = (n) => String(n).padStart(2, '0')
	/** `YYYY-MM-DD HH:mm` in local time, or null when the row carries no timestamp. */
	const formatRowDate = (ts) => {
		if (!Number.isFinite(ts)) return null
		const d = new Date(ts)
		return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes())
	}
	const searchRowOf = (row) => {
		const out = {
			id: row.id,
			role: row.role,
			text: row.text,
			ts: Number.isFinite(row.ts) ? row.ts : null,
			date: formatRowDate(row.ts),
		}
		if (
			typeof row.matchedExcerpt === 'string' &&
			row.matchedExcerpt !== '' &&
			(row.matchedExcerpt !== row.text || Number.isInteger(row.matchedChunkIdx))
		) {
			out.matchedExcerpt = row.matchedExcerpt
		}
		if (Number.isInteger(row.matchedChunkIdx)) {
			out.matchedChunkIdx = row.matchedChunkIdx
		}
		return out
	}

	const parseTopicAuxRef = (refId) => {
		if (typeof refId !== 'string' || refId === '') return null
		const clean = refId.startsWith('topic:') ? refId.slice(6) : refId
		if (clean.startsWith('global:')) return { scope: 'global', scopeKey: '', topic: clean.slice(7) }
		if (clean.startsWith('ws:')) {
			const rest = clean.slice(3)
			const sep = rest.indexOf(':')
			if (sep > 0) return { scope: 'workspace', scopeKey: rest.slice(0, sep), topic: rest.slice(sep + 1) }
		}
		const colon = clean.indexOf(':')
		if (colon > 0) return { scope: 'workspace', scopeKey: clean.slice(0, colon), topic: clean.slice(colon + 1) }
		return { scope: 'global', scopeKey: '', topic: clean }
	}

	const snapshotActiveScopeFacts = (store, scopeKind, scopeKey) => {
		if (typeof onMemoryRetired !== 'function' || !store?.db) return []
		try {
			return store.db
				.prepare('SELECT id, summary FROM mem_fact WHERE scope_kind = ? AND scope_key = ? AND valid_to IS NULL')
				.all(scopeKind, scopeKey)
		} catch {
			return []
		}
	}

	const notifyRetiredScopeFacts = (store, beforeFacts, reason) => {
		if (typeof onMemoryRetired !== 'function' || !store?.db || !Array.isArray(beforeFacts) || beforeFacts.length === 0) return
		try {
			const ids = beforeFacts.map((f) => f.id)
			const retiredRows = store.db
				.prepare('SELECT id, summary FROM mem_fact WHERE valid_to IS NOT NULL AND id IN (SELECT value FROM json_each(?))')
				.all(JSON.stringify(ids))
			if (retiredRows.length === 0) return
			for (const r of retiredRows) {
				if (typeof store.deleteAuxEmbedding === 'function') {
					try { store.deleteAuxEmbedding('fact', r.id) } catch {}
				}
			}
			onMemoryRetired({
				factIds: retiredRows.map((r) => r.id),
				labels: retiredRows.map((r) => r.summary),
				items: retiredRows.map((r) => ({ ref: 'fact:' + r.id, id: r.id, summary: r.summary, reason })),
			})
		} catch {
			// Best-effort obsolete notification.
		}
	}

	/** How much of one neighbouring turn is kept beside a hit. */
	const NEIGHBOR_MAX_CHARS = 200

	const clipNeighbor = (text) => {
		const chars = Array.from(String(text ?? ''))
		return chars.length > NEIGHBOR_MAX_CHARS ? chars.slice(0, NEIGHBOR_MAX_CHARS).join('') : chars.join('')
	}

	/**
	 * Attach the turn before and after each hit, from the hit's own session.
	 *
	 * A quote read alone is a fragment of a conversation, so every kept hit
	 * carries its neighbours — except the ones already among the hits, which the
	 * model can read in the result itself.
	 */
	const withNeighbors = (store, rows, anchors) => {
		const keptIds = new Set(rows.map((row) => row.id))
		return rows.map((row) => {
			const anchor = anchors.get(row.id)
			if (anchor === undefined) return row
			const { prev, next } = store.getRawNeighbors(anchor.sessionId, anchor.seq)
			const context = {}
			if (prev !== null && !keptIds.has(prev.id)) context.prev = { role: prev.role, text: clipNeighbor(prev.text) }
			if (next !== null && !keptIds.has(next.id)) context.next = { role: next.role, text: clipNeighbor(next.text) }
			return Object.keys(context).length === 0 ? row : { ...row, context }
		})
	}

	const output = {
		schema: { type: 'json' },
		render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
	}

	const REASON_DESCRIPTION =
		'可选：用 6～12 字概括这次改了什么（例如「记住目标统一用中文」），会显示在右侧栏的近期动态里。'

	/**
	 * Record one document-tool call in the activity stream.
	 *
	 * Reads never reach this: a tool only reports `wrote: true` when it really
	 * changed a file. A guard refusal records the rule label only.
	 */
	const trackDocWrite = (result, args, target, fallbackTitle) => {
		if (!result || typeof result !== 'object') return
		const store = getStore()
		if (result.ok !== true || result.wrote !== true) {
			if (result.code === 'secret_refused') recordSecretBlocked(store, target, result.secret)
			return
		}
		const reason = typeof args?.reason === 'string' ? args.reason.trim() : ''
		recordDocWrite(store, {
			actor: 'model',
			kind: 'doc_write',
			target,
			title: reason !== '' ? reason : fallbackTitle,
			subtitle: writeModeSubtitle(result.mode, args?.section),
			mode: result.mode,
			file: result.file,
			scopeKey: result.scopeKey ?? '',
			section: args?.section,
			oldText: args?.old_text,
			newText: args?.new_text,
			appendText: args?.append,
			charCount: result.charCount,
			prevCharCount: result.prevCharCount,
			truncatedInPrompt: result.truncatedInPrompt,
		})
	}

	const registrations = []
	const add = (toolName, factory, label) => {
		registrations.push([toolName, factory, label])
	}

	add(
		'mind_project_note_write',
		(tools) =>
			tools.register(
				defineMemoryTool(
					{
						name: 'mind_project_note_write',
						description:
							'维护「本项目记忆」（~/.dsh/mind/workspaces/<项目>/MEMORY.md）：当前工作区的长期记忆（这是什么 / 当前状态 / 关键约定与踩坑）。' +
							'对话里出现值得长期记住的项目进展、结论或约定时，主动调用更新；也可以不带任何写入参数只读。' +
							'写入三选一：old_text + new_text（把原文里唯一出现的一处替换掉，日常小改动首选）、append（追加到文档末尾，或用 section 指定小节末尾）、text（整篇覆写，仅在大幅整理或瘦身压缩时用）。',
						parameters: {
							text: { type: 'string', description: '本项目 MEMORY.md 全文（整篇覆写）。省略 = 不走整篇覆写。' },
							old_text: { type: 'string', description: '要被替换的原文片段，必须与文档里的内容逐字一致且只出现 1 次。' },
							new_text: { type: 'string', description: '替换后的新内容；传空字符串表示删掉这一段。' },
							append: { type: 'string', description: '要追加的正文。' },
							section: { type: 'string', description: '可选小节标题（如「## 当前状态」）：追加到该小节末尾，不存在则新建该小节。' },
							topic: { type: 'string', description: '可选专题分片名（如「database」「踩坑记录」）：读写 topics/<topic>.md，不占主 MEMORY.md 常驻字数预算，可按需检索与展开。' },
							reason: { type: 'string', description: REASON_DESCRIPTION },
						},
						output,
						async execute(args, exec) {
							const session = exec?.agent?.session
							const root = projectRootForSession(session)
							const projectScope = root ? scopeForRoot(root) : null
							const writing = isWrite(args)
							const store = writing ? getStore() : null
							const beforeFacts =
								writing && store && projectScope
									? snapshotActiveScopeFacts(store, SCOPE_PROJECT, projectScope.key)
									: []
							const sourceRawIds =
								writing && typeof recentTurnRawIdsForSession === 'function'
									? recentTurnRawIdsForSession(session?.id)
									: []
							const result = museWorkspaceMemoryTool(
								resolveSoulHome(),
								{ projectRoot: root ?? '', scopeKey: projectScope?.key ?? '' },
								args,
								writing ? { store, sourceRawIds } : undefined,
							)
							if (writing && store && result?.ok && result?.wrote) {
								notifyRetiredScopeFacts(store, beforeFacts, '项目记忆已更新')
							}
							const topic = typeof result?.topic === 'string' && result.topic !== '' ? result.topic : ''
							const target = topic
								? 'topic:ws:' + (projectScope?.key ?? '') + ':' + topic
								: 'ws:' + (projectScope?.key ?? '')
							const fallbackTitle = topic ? '更新了本项目专题 ' + topic + '.md' : '更新了本项目 MEMORY.md'
							trackDocWrite(result, args, target, fallbackTitle)
							return result
						},
					},
					isWrite,
				),
			),
		'dsh-memora: 项目记忆工具',
	)

	add(
		'mind_global_note_write',
		(tools) =>
			tools.register(
				defineMemoryTool(
					{
						name: 'mind_global_note_write',
						description:
							'维护「全体记忆」（~/.dsh/mind/MEMORY.md）：顶部「## 关于你」放用户长期偏好与背景，「## 跨项目记忆」放跨工作区的重要结论与长期安排。' +
							'单个工作区的细节写「本项目记忆」。不带任何写入参数 = 读取当前全体记忆与各工作区记忆摘要。' +
							'写入三选一：old_text + new_text（把原文里唯一出现的一处替换掉，日常小改动首选）、append（追加到文档末尾，或用 section 指定「## 关于你」「## 跨项目记忆」末尾）、text（整篇覆写，仅在大幅整理或瘦身压缩时用）。',
						parameters: {
							text: { type: 'string', description: '全体 MEMORY.md 全文（整篇覆写）。省略 = 不走整篇覆写。' },
							old_text: { type: 'string', description: '要被替换的原文片段，必须与文档里的内容逐字一致且只出现 1 次。' },
							new_text: { type: 'string', description: '替换后的新内容；传空字符串表示删掉这一段。' },
							append: { type: 'string', description: '要追加的正文。' },
							section: { type: 'string', description: '可选小节标题（如「## 关于你」）：追加到该小节末尾，不存在则新建该小节。' },
							topic: { type: 'string', description: '可选专题分片名（如「deploy」「编码规范」）：读写 topics/<topic>.md，不占主 MEMORY.md 常驻字数预算，可按需检索与展开。' },
							reason: { type: 'string', description: REASON_DESCRIPTION },
						},
						output,
						async execute(args, exec) {
							const session = exec?.agent?.session
							const writing = isWrite(args)
							const store = writing ? getStore() : null
							const beforeFacts =
								writing && store ? snapshotActiveScopeFacts(store, SCOPE_PERSON, PERSON_SCOPE_KEY) : []
							const sourceRawIds =
								writing && typeof recentTurnRawIdsForSession === 'function'
									? recentTurnRawIdsForSession(session?.id)
									: []
							const result = museGlobalMemoryTool(
								resolveSoulHome(),
								args,
								writing ? { store, sourceRawIds } : undefined,
							)
							if (writing && store && result?.ok && result?.wrote) {
								notifyRetiredScopeFacts(store, beforeFacts, '全局记忆已更新')
							}
							const topic = typeof result?.topic === 'string' && result.topic !== '' ? result.topic : ''
							const target = topic ? 'topic:global:' + topic : 'global-memory'
							const fallbackTitle = topic ? '更新了全局专题 ' + topic + '.md' : '更新了全体 MEMORY.md'
							trackDocWrite(result, args, target, fallbackTitle)
							return result
						},
					},
					isWrite,
				),
			),
		'dsh-memora: 全体记忆工具',
	)

	add(
		'mind_identity_write',
		(tools) =>
			tools.register(
				defineTool({
					name: 'mind_identity_write',
					description:
						'读取或按用户明确要求更新 IDENTITY.md（你的名字、对用户的称呼、角色设定、风格气质、Emoji）。' +
						'平时绝不可主动修改；只有当用户明确吩咐你修改名字、称呼或角色身份时，才带上 user_requested: true 写入。' +
						'写入二选一：text（整篇覆写）或 old_text + new_text（精准替换一处原文）。都不带 = 只读。',
					parameters: {
						text: { type: 'string', description: '更新后的 IDENTITY.md 全文。省略 = 不走整篇覆写。' },
						old_text: { type: 'string', description: '要被替换的原文片段，必须与文档里的内容逐字一致且只出现 1 次。' },
						new_text: { type: 'string', description: '替换后的新内容；传空字符串表示删掉这一段。' },
						user_requested: { type: 'boolean', description: '仅当用户明确要求修改身份时置 true，否则拒绝写入。' },
						reason: { type: 'string', description: REASON_DESCRIPTION },
					},
					output,
					async execute(args) {
						const result = museIdentityWriteTool(resolveSoulHome(), args, { onSaved: onIdentitySaved })
						trackDocWrite(result, args, 'identity', '更新了 IDENTITY.md')
						return result
					},
				}),
			),
		'dsh-memora: 身份文件工具',
	)

	add(
		'mind_soul_write',
		(tools) =>
			tools.register(
				defineTool({
					name: 'mind_soul_write',
					description:
						'读取或按用户明确要求更新 SOUL.md（核心原则、行为边界、语言与表达规范）。' +
						'平时绝不可主动修改；只有当用户明确吩咐你修改原则、规矩或表达风格时，才带上 user_requested: true 写入。' +
						'写入二选一：text（整篇覆写）或 old_text + new_text（精准替换一处原文）。都不带 = 只读。',
					parameters: {
						text: { type: 'string', description: '更新后的 SOUL.md 全文。省略 = 不走整篇覆写。' },
						old_text: { type: 'string', description: '要被替换的原文片段，必须与文档里的内容逐字一致且只出现 1 次。' },
						new_text: { type: 'string', description: '替换后的新内容；传空字符串表示删掉这一段。' },
						user_requested: { type: 'boolean', description: '仅当用户明确要求修改原则/风格时置 true，否则拒绝写入。' },
						reason: { type: 'string', description: REASON_DESCRIPTION },
					},
					output,
					async execute(args) {
						const result = museSoulWriteTool(resolveSoulHome(), args, { onSaved: onIdentitySaved })
						trackDocWrite(result, args, 'soul', '更新了 SOUL.md')
						return result
					},
				}),
			),
		'dsh-memora: 原则文件工具',
	)

	add(
		'mind_memory_search',
		(tools) =>
			tools.register(
				defineTool({
					name: 'mind_memory_search',
					description:
						'在本地原话库中按关键词与语义搜索历史对话原话，用于追溯用户或助手以前具体说过什么。' +
						'query 尽量写简短的核心名词、实体或主题词（例如「下拉菜单」「数据库备份」），比整句更容易命中；多个词用空格隔开时要求同一条原话里都出现。' +
						'每条结果都带 ts（毫秒时间戳）与 date（YYYY-MM-DD HH:mm），用来判断新旧结论的先后；传 days 可只看最近几天的原话。' +
						'命中会附带 context：同一会话里紧邻的前一句（prev）与后一句（next），用来读懂这句话的来龙去脉，不要断章取义；已被本次命中覆盖的邻句不会重复出现。',
					parameters: {
						query: { type: 'string', description: '要搜的核心关键词或短语，尽量简短精确。' },
						scope: {
							type: 'string',
							description: '检索范围：auto（默认，先查当前工作区，无命中时自动回退全局）或 all（跨所有工作区搜索）。',
						},
						days: {
							type: 'integer',
							description: '可选：只返回最近这么多天内的原话（例如 7 = 最近 7 天）。',
						},
					},
					output,
					async execute(args, exec) {
						const session = exec?.agent?.session
						const query = typeof args.query === 'string' ? args.query.trim() : ''
						if (query === '') return { ok: false, code: 'empty_query', message: '没有搜索词。' }
						const daysRaw = args?.days
						const days = Number.isInteger(daysRaw) ? daysRaw : Number.parseInt(String(daysRaw ?? ''), 10)
						if (daysRaw !== undefined && daysRaw !== null && (!Number.isInteger(days) || days <= 0)) {
							return { ok: false, code: 'invalid_days', message: 'days 必须是正整数（表示最近多少天）。' }
						}
						const since = Number.isInteger(days) && days > 0 ? Date.now() - days * DAY_MS : null
						const store = getStore()
						const root = projectRootForSession(session)
						const projectScope = root ? scopeForRoot(root) : null
						const wantAll = args?.scope === 'all'
						const primaryScope = wantAll || !projectScope ? undefined : projectScope
						const queryVector = typeof embedQuery === 'function' ? await embedQuery(query).catch(() => null) : null
						// `since` is pushed straight into SQL/index queries so `days` never
						// gets crowded out by older matches.
						const limit = 8

						const result = searchRaws(store, {
							query,
							scope: primaryScope,
							includePerson: true,
							since: since ?? undefined,
							queryVector,
							limit,
						})
						const rows = []
						const anchors = new Map()
						const pushRow = (row) => {
							if (rows.some((item) => item.id === row.id)) return
							rows.push(searchRowOf(row))
							anchors.set(row.id, { sessionId: row.sessionId, seq: row.seq })
						}
						result.rows.forEach(pushRow)
						let fallbackScope = null
						if (primaryScope && rows.length === 0) {
							const globalRes = searchRaws(store, {
								query,
								scope: undefined,
								includePerson: true,
								since: since ?? undefined,
								queryVector,
								limit,
							})
							for (const row of globalRes.rows) {
								pushRow(row)
								fallbackScope = 'all'
							}
						}
						const kept = rows.slice(0, limit)
						const answered = withNeighbors(store, kept, anchors)
						const home = resolveSoulHome()
						const notes =
							since === null
								? searchMuseNotes(home, {
										query,
										scopeKey: projectScope?.key,
										allWorkspaces: wantAll || fallbackScope === 'all',
										limit: 4,
									})
								: []
						const effectiveScope = fallbackScope === 'all' ? undefined : primaryScope
						const digests =
							typeof store.searchToolDigests === 'function'
								? store
										.searchToolDigests({
											query,
											scope: effectiveScope,
											includePerson: true,
											since: since ?? undefined,
											limit: 3,
										})
										.map((d) => ({
											id: d.id,
											summary: d.summary,
											entities: d.entities,
											ts: d.ts,
											date: formatRowDate(d.ts),
										}))
								: []
						const facts =
							typeof store.searchFacts === 'function'
								? store
										.searchFacts({
											query,
											scope: effectiveScope,
											includePerson: true,
											limit: 4,
										})
										.map((f) => ({
											id: f.id,
											subject: f.subject,
											predicate: f.predicate,
											object: f.object,
											summary: f.summary,
											validFrom: f.validFrom,
											date: formatRowDate(f.validFrom),
											active: f.active,
										}))
								: []

						const hasQueryVec =
							ArrayBuffer.isView(queryVector) || (Array.isArray(queryVector) && queryVector.length > 0)
						if (hasQueryVec && typeof store.searchAuxByVector === 'function') {
							try {
								const auxHits = store.searchAuxByVector({
									vector: queryVector,
									scope: effectiveScope,
									refTypes: ['fact', 'digest', 'topic'],
									limit: 8,
									minScore: MIN_VECTOR_SIMILARITY,
									includePerson: true,
								})
								for (const hit of auxHits) {
									if (hit.refType === 'fact' && facts.length < 6 && !facts.some((f) => f.id === hit.refId) && store.db) {
										const row = store.db
											.prepare(
												'SELECT id, subject, predicate, object, summary, valid_from AS validFrom, event_ts AS eventTs FROM mem_fact WHERE id = ? AND valid_to IS NULL',
											)
											.get(hit.refId)
										if (row) {
											const fTs = row.validFrom ?? row.eventTs ?? hit.ts ?? null
											if (since === null || (Number.isFinite(fTs) && fTs >= since)) {
												facts.push({
													id: row.id,
													subject: row.subject,
													predicate: row.predicate,
													object: row.object,
													summary: row.summary,
													validFrom: row.validFrom,
													date: formatRowDate(row.validFrom),
													active: true,
													similarity: hit.similarity,
												})
											}
										}
									} else if (
										hit.refType === 'digest' &&
										digests.length < 4 &&
										!digests.some((d) => d.id === hit.refId) &&
										store.db
									) {
										const row = store.db
											.prepare(
												'SELECT id, summary, entities, ts FROM tool_digest WHERE id = ? AND deleted_at IS NULL AND retired_at IS NULL',
											)
											.get(hit.refId)
										if (row && (since === null || (Number.isFinite(row.ts) && row.ts >= since))) {
											let entities = []
											try {
												const parsed = JSON.parse(row.entities ?? '[]')
												if (Array.isArray(parsed)) entities = parsed.filter((e) => typeof e === 'string' && e !== '')
											} catch {
												entities = []
											}
											digests.push({
												id: row.id,
												summary: row.summary,
												entities,
												ts: row.ts,
												date: formatRowDate(row.ts),
												similarity: hit.similarity,
											})
										}
									} else if (hit.refType === 'topic' && since === null && notes.length < 4) {
										const parsed = parseTopicAuxRef(hit.refId)
										if (!parsed) continue
										const already = notes.some(
											(n) =>
												n.topic === parsed.topic &&
												(n.scope ?? 'global') === parsed.scope &&
												(n.scopeKey ?? '') === (parsed.scopeKey ?? ''),
										)
										if (already) continue
										const loc = resolveTopicLocation(
											home,
											parsed.scope === 'workspace'
												? { scopeKey: parsed.scopeKey, topic: parsed.topic }
												: { topic: parsed.topic },
										)
										const file = loc ? readMuseFile(loc.path) : null
										if (file && file.exists) {
											notes.push({
												scope: parsed.scope,
												...(parsed.scopeKey ? { scopeKey: parsed.scopeKey } : {}),
												topic: parsed.topic,
												text: file.content.slice(0, 320),
												updatedAt: file.updatedAt,
												similarity: hit.similarity,
											})
										}
									}
								}
							} catch {
								// Best-effort aux vector enrichment.
							}
						}

						const totalHits = kept.length + notes.length + digests.length + facts.length

						// A search is a real memory action, so the stream records it —
						// the query and a bounded hit preview, never the whole answer.
						try {
							store.recordActivity({
								actor: 'model',
								kind: 'search',
								title: '检索原话「' + query + '」',
								subtitle:
									'命中 ' + totalHits + ' 条' + (since === null ? '' : ' · 最近 ' + days + ' 天'),
								target: '',
								detail: {
									query,
									scope: wantAll ? 'all' : 'auto',
									days: since === null ? null : days,
									hits: totalHits,
									rows: kept.slice(0, 5).map((row) => ({
										id: row.id,
										role: row.role,
										text: String(row.text ?? '').slice(0, 160),
										date: row.date,
									})),
								},
							})
						} catch {
							// The stream is best-effort; the search result still answers.
						}

						if (totalHits === 0) {
							return {
								ok: true,
								query,
								hits: 0,
								message: since === null ? '原话库里没找到相关记录。' : '最近 ' + days + ' 天内没找到相关原话。',
								hint: '可尝试换用更短的核心名词或实体词重试。',
							}
						}
						const payload = {
							ok: true,
							query,
							hits: totalHits,
							...(fallbackScope ? { fallbackScope } : {}),
							rows: answered,
							...(notes.length > 0 ? { notes } : {}),
							...(facts.length > 0 ? { facts } : {}),
							...(digests.length > 0 ? { digests } : {}),
						}
						return payload
					},
				}),
			),
		'dsh-memora: 原话检索工具',
	)

	return registrations
}

/**
 * Mount every registration into one scope, all or nothing.
 *
 * A tool that fails to register rolls the whole scope back, records why, and
 * never throws: one bad mount must not take the plugin (and with it raw
 * ingestion and standing injection) down.
 *
 * @param targetScope - a plugin context or an `agent.ctx`, exposing `effect` and `tools.register`.
 * @param registrations - triples from `createModelToolRegistrations`.
 * @param tracker - the status tracker from `createToolStatusTracker`.
 * @param options - `{ scopeKind, scopeKey, label, logger, logSafely, errorForWarning, getStore, onDispose }`.
 * @returns whatever `targetScope.effect` returns (the disposer).
 */
export function mountModelToolsInScope(targetScope, registrations, tracker, options = {}) {
	const {
		scopeKind = 'global',
		scopeKey = 'root',
		label = 'dsh-memora: tools',
		logger,
		logSafely,
		errorForWarning,
		getStore,
		onDispose,
	} = options

	return targetScope.effect(() => {
		const offs = []
		const mounted = []
		try {
			for (const [toolName, factory] of registrations) {
				offs.push(factory(targetScope.tools))
				mounted.push(toolName)
				tracker.markMounted(scopeKind, scopeKey, toolName)
			}
		} catch (error) {
			// The tool that threw is the one right after the ones that already registered.
			const failedName = registrations[offs.length]?.[0] ?? registrations[0]?.[0] ?? 'unknown'
			for (let i = offs.length - 1; i >= 0; i -= 1) {
				try {
					if (typeof offs[i] === 'function') offs[i]()
				} catch {
					// A half-registered tool must not block the rollback of the rest.
				}
			}
			for (const toolName of mounted) tracker.markUnmounted(scopeKind, scopeKey, toolName)
			offs.length = 0
			mounted.length = 0


			const reason = typeof errorForWarning === 'function' ? errorForWarning(error) : String(error?.message ?? error)
			tracker.markFailed(failedName, reason)
			if (typeof logSafely === 'function') {
				logSafely(logger, 'warn', 'dsh-memora: 工具没有注册上：' + failedName + '：' + reason)
			}
			try {
				const store = typeof getStore === 'function' ? getStore() : null
				store?.recordActivity?.({
					actor: 'plugin',
					kind: 'tool_register_failed',
					title: '记忆工具注册失败：' + failedName,
					subtitle: reason,
					target: scopeKind + ':' + scopeKey,
					detail: { scopeKind, scopeKey, tool: failedName },
				})
			} catch {
				// The activity stream is best-effort; the tracker already holds the reason.
			}
		}

		return () => {
			for (let i = offs.length - 1; i >= 0; i -= 1) {
				try {
					if (typeof offs[i] === 'function') offs[i]()
				} catch {
					// Unregistering is best-effort on teardown.
				}
			}
			for (const toolName of mounted) tracker.markUnmounted(scopeKind, scopeKey, toolName)
			try {
				onDispose?.()
			} catch {
				// The outer map cleanup is best-effort too.
			}
		}
	}, label)
}
