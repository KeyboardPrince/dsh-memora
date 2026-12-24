/** Collecting a session's events as the things worth remembering. */

import { stripInjectedBlocks } from './echo.js'
import { ROLE_ASSISTANT, ROLE_USER } from './store.js'

/** The `source.kind` of a message the person actually wrote, RPC or not. */
export const USER_SOURCE_KIND = 'user'

// The two role strings are the table's vocabulary, defined in `store.js` beside
export { ROLE_ASSISTANT, ROLE_USER }

/** §7.3's query window: the most recent one or two user messages. */
export const QUERY_MESSAGE_LIMIT = 2

/** Join the text blocks of one message's content. */
export function messageText(content) {
	if (!Array.isArray(content)) return ''
	return content
		.filter((block) => block?.type === 'text' && typeof block.text === 'string')
		.map((block) => block.text.trim())
		.filter((text) => text !== '')
		.join('\n')
}

/** The person's own message in one event, when the event is one. */
export function userMessageOf(event) {
	if (event?.type !== 'user/message') return null
	const message = event.data
	if (message?.source?.kind !== USER_SOURCE_KIND) return null
	return message
}

/** Every user message one event carries, oldest first. */
function userMessagesOf(event) {
	const direct = userMessageOf(event)
	if (direct !== null) return [direct]
	if (event?.type !== 'agent/inbox/spliced') return []
	const inserted = event.data?.inserted
	if (!Array.isArray(inserted)) return []
	return inserted.filter((message) => message?.source?.kind === USER_SOURCE_KIND)
}

/** The assistant's text in one event. */
export function assistantTextOf(event) {
	if (event?.type !== 'assistant/message') return ''
	return messageText(event.data?.message?.content)
}

/** The fragment one event contributes, or null when it contributes none. */
export function fragmentOf(event) {
	const seq = event?.seq
	if (!Number.isFinite(seq)) return null
	const user = userMessageOf(event) !== null
	const text = user ? messageText(event.data.content) : assistantTextOf(event)
	if (text === '') return null
	const hasToolCall =
		!user &&
		Array.isArray(event?.data?.message?.content) &&
		event.data.message.content.some((block) => block?.type === 'tool-call' || block?.type === 'tool_use')
	return {
		role: user ? ROLE_USER : ROLE_ASSISTANT,
		text,
		seq,
		ts: Number.isFinite(event.time) ? event.time : undefined,
		hasToolCall,
	}
}

/** Whether a session belongs to a subagent rather than to the person. */
export function isSubagentSession(session) {
	const header = session?.header
	if (header === undefined || header === null) return false
	return header.origin === 'subagent' || (header.delegationDepth ?? 0) > 0
}

/** Whether an event belongs to the parent session inherited across a fork. */
export function isInheritedForkEvent(session, event) {
	return (
		Number.isFinite(session?.header?.inheritedEventCount) &&
		Number.isFinite(event?.seq) &&
		event.seq <= session.header.inheritedEventCount
	)
}

/** How many sessions may be remembered at once. */
export const MAX_BUFFERED_SESSIONS = 512

/** The turns and the recent prompts of every session, collected as they arrive. */
export function createSessionBuffer(options = {}) {
	const queryMessages = options.queryMessages ?? QUERY_MESSAGE_LIMIT
	const sessions = new Map()

	/** The state for one session, re-inserted so the map stays least-recently-used. */
	function stateFor(id) {
		const existing = sessions.get(id)
		if (existing !== undefined) {
			sessions.delete(id)
			sessions.set(id, existing)
			return existing
		}
		const state = { fragments: [], prompts: [], session: null, turnId: '', retrieved: undefined, injectedRefs: new Map() }
		sessions.set(id, state)
		while (sessions.size > MAX_BUFFERED_SESSIONS) {
			const oldest = sessions.keys().next().value
			if (oldest === undefined) break
			sessions.delete(oldest)
		}
		return state
	}

	/** Remember one recent prompt, keeping the ring newest-first. */
	function rememberPrompt(state, message) {
		if (typeof message?.id !== 'string' || message.id === '') return
		if (state.prompts.some((prompt) => prompt.id === message.id)) return
		const text = messageText(message.content)
		if (text === '') return
		state.prompts.unshift({ id: message.id, text })
		if (state.prompts.length > queryMessages) state.prompts.length = queryMessages
	}

	/** Take in one session event. */
	function record(session, event) {
		const id = session?.id
		if (typeof id !== 'string' || id === '') return
		if (isSubagentSession(session)) return
		if (isInheritedForkEvent(session, event)) return
		const state = stateFor(id)
		// The session object itself is kept, not just its id. `turn/end` carries
		state.session = session
		for (const message of userMessagesOf(event)) rememberPrompt(state, message)
		const fragment = fragmentOf(event)
		if (fragment !== null) state.fragments.push(fragment)
	}

	/** The fragments waiting for a `turn/end`, without clearing them. */
	function pending(id, options = {}) {
		const state = sessions.get(id)
		if (state === undefined) return []
		const afterSeq = Number.isFinite(options.afterSeq) ? options.afterSeq : -Infinity
		return state.fragments.filter((fragment) => fragment.seq > afterSeq)
	}

	/** Drop this turn's fragments, keeping the recent prompts. */
	function clear(id) {
		const state = sessions.get(id)
		if (state !== undefined) state.fragments = []
	}

	/** Build the retrieval query for one session. */
	function queryText(id) {
		const state = sessions.get(id)
		if (state === undefined) return ''
		// Ticket 118: the retrieval query is the person's words, not the injected
		return stripInjectedBlocks(state.prompts.map((prompt) => prompt.text).join('\n'))
	}

	/** The single newest user prompt for a session, stripped of injected blocks. */
	function latestPrompt(id) {
		const state = sessions.get(id)
		if (state === undefined || state.prompts.length === 0) return ''
		return stripInjectedBlocks(state.prompts[0].text)
	}

	/** Recent user prompts for a session, oldest first, stripped of injected blocks. */
	function recentPrompts(id) {
		const state = sessions.get(id)
		if (state === undefined || state.prompts.length === 0) return []
		return [...state.prompts]
			.reverse()
			.map((prompt) => stripInjectedBlocks(prompt.text))
			.filter((text) => text !== '')
	}

	/** Whether every non-empty reference in `refKeys` was already injected into this session on an *earlier* turn (different `turnId`). */
	function hasInjectedAllRefs(id, refKeys, currentTurnId) {
		if (!Array.isArray(refKeys) || refKeys.length === 0) return false
		const state = sessions.get(id)
		if (state === undefined || state.injectedRefs.size === 0) return false
		let checked = 0
		for (const key of refKeys) {
			if (typeof key !== 'string' || key === '') continue
			checked++
			const firstTurnId = state.injectedRefs.get(key)
			if (firstTurnId === undefined || firstTurnId === currentTurnId) return false
		}
		return checked > 0
	}

	/** Record that `refKeys` were injected into this session on `currentTurnId`. */
	function markInjectedRefs(id, refKeys, currentTurnId) {
		if (typeof id !== 'string' || id === '' || !Array.isArray(refKeys) || refKeys.length === 0) return
		const state = stateFor(id)
		for (const key of refKeys) {
			if (typeof key !== 'string' || key === '') continue
			if (!state.injectedRefs.has(key)) state.injectedRefs.set(key, currentTurnId)
		}
	}

	/** Whether `refKey` was injected into `id` at any earlier turn. */
	function hasInjectedRef(id, refKey) {
		if (typeof refKey !== 'string' || refKey === '') return false
		const state = sessions.get(id)
		return state !== undefined && state.injectedRefs.has(refKey)
	}

	/** Find all active buffered sessions that previously received any key in `refKeys`. */
	function sessionsWithInjectedRefs(refKeys) {
		const list = Array.isArray(refKeys) ? refKeys.filter((k) => typeof k === 'string' && k !== '') : []
		if (list.length === 0) return []
		const matches = []
		for (const [sessionId, state] of sessions.entries()) {
			if (state.injectedRefs.size === 0) continue
			const matchedRefs = list.filter((k) => state.injectedRefs.has(k))
			if (matchedRefs.length > 0) matches.push({ sessionId, matchedRefs })
		}
		return matches
	}

	/** Clear the session's injected-reference cache (e.g. on compaction). */
	function clearInjectedRefs(id) {
		const state = sessions.get(id)
		if (state !== undefined) state.injectedRefs.clear()
	}

	/** Start one automatic prompt assembly. */
	function beginTurn(id, turnId) {
		if (typeof id !== 'string' || id === '') return ''
		if (typeof turnId !== 'string' || turnId === '') return ''
		const state = stateFor(id)
		if (state.turnId !== turnId) {
			state.turnId = turnId
			state.retrieved = undefined
		}
		return turnId
	}

	/** This assembly's turn id. */
	function turnId(id) {
		const state = sessions.get(id)
		return typeof state?.turnId === 'string' ? state.turnId : ''
	}

	/** Park the embedding of the current query, for the assembly that follows. */
	function setQueryVector(id, text, vector, embedMs = null) {
		const state = sessions.get(id)
		if (state === undefined) return
		state.vector = { text, vector, embedMs: Number.isFinite(embedMs) ? embedMs : null }
	}

	/** The embedding of the current query, if it has one. */
	function queryVector(id) {
		const state = sessions.get(id)
		if (state?.vector === undefined) return null
		return state.vector.text === queryText(id) ? state.vector.vector : null
	}

	/** The measured embedding latency (ms) for the current query, or null. */
	function queryEmbedMs(id) {
		const state = sessions.get(id)
		if (state?.vector === undefined) return null
		return state.vector.text === queryText(id) ? state.vector.embedMs ?? null : null
	}

	/** Park the assembled retrieved block for the assembly that follows. */
	function setRetrieved(id, text, block, rows, selectedRows, meta = null) {
		const state = sessions.get(id)
		if (state === undefined) return
		state.retrieved = {
			text,
			block,
			rows,
			selectedRows: Array.isArray(selectedRows) ? selectedRows : [],
			turnId: state.turnId,
			...(meta && typeof meta === 'object' ? { diagnostics: meta.diagnostics ?? null, expandedQuery: meta.expandedQuery ?? '' } : {}),
		}
	}

	/** The parked retrieved block, if it answers the current query. */
	function retrieved(id) {
		const state = sessions.get(id)
		if (state?.retrieved === undefined) return null
		return state.retrieved.text === queryText(id) ? state.retrieved : null
	}

	/** Forget one session entirely. */
	function forget(id) {
		sessions.delete(id)
	}

	/** The session object last seen for an id, when one is still buffered. */
	function session(id) {
		return sessions.get(id)?.session ?? null
	}

	return {
		record,
		pending,
		clear,
		queryText,
		latestPrompt,
		recentPrompts,
		beginTurn,
		turnId,
		setQueryVector,
		queryVector,
		queryEmbedMs,
		setRetrieved,
		retrieved,
		hasInjectedRef,
		hasInjectedAllRefs,
		markInjectedRefs,
		sessionsWithInjectedRefs,
		clearInjectedRefs,
		session,
		forget,
		size: () => sessions.size,
	}
}

export default createSessionBuffer
