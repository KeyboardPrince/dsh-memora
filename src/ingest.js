/**
 * Collecting a session's events as the things worth remembering.
 *
 * Six facts shape this file.
 *
 * 1. Nothing here calls a model. §7.2 splits automatic ingestion in two, and
 *    this is the mechanical half: whatever was said is written down as it was
 *    said. Everything that would have to *understand* the turn — the summary,
 *    the keywords, the confidence — is M4 and runs elsewhere.
 *
 * 2. Only two kinds of event carry text worth keeping, and which ones they are
 *    is not obvious from the outside: a `user/message` can be the person's own
 *    words or a snapshot the harness assembled for itself. They are told apart
 *    by `source.kind`. The runtime-context snapshot is a user-role message that
 *    the user never wrote — ingesting it would put the working directory and
 *    the sandbox policy into memory and then retrieve them as things the user
 *    said.
 *
 * 3. A `user/message` is not the only place a user message appears. The prompt
 *    is committed to the inbox first (`agent/inbox/spliced`, with the inserted
 *    messages on the event) and appended as a `user/message` a step later, so
 *    at prompt-assembly time the sentence the user just typed exists in the log
 *    only in its inbox form. Both are read, and messages are identified by
 *    `id`, so the same sentence seen twice is one sentence.
 *
 * 4. Assistant text is the text blocks and nothing else. §7.2 says the turn's
 *    text, and a tool call's name and arguments are not text the assistant
 *    said — they are a JSON payload, and the harness's own session search folds
 *    them into its index because it is searching for *anything* related. Here
 *    they would be retrieved as conversational memory, which they are not.
 *
 * 5. Subagent sessions are left out of ingestion. Their transcripts are
 *    derived work — a delegated search, a re-read of files the user already
 *    discussed — and the person's memory is the place the user's own words go.
 *    The check is the header's, the same one `dsh-rewind-plugin` makes, rather
 *    than anything about the session's content.
 *
 * 6. The events are *collected*, not read back. The harness deprecated its
 *    synchronous session readers — `snapshotEvents`, `eventAt`, `ownEvents`
 *    all carry "new calls are prohibited" — and this plugin is subscribed to
 *    `session/event` anyway. So the per-event functions below are pure and
 *    the state lives in {@link createSessionBuffer}, which is fed as events
 *    arrive. See that function for what falls out of it.
 *
 * @module @local/dsh-soul/ingest
 */

import { stripInjectedBlocks } from './echo.js'
import { ROLE_ASSISTANT, ROLE_USER } from './store.js'

/** The `source.kind` of a message the person actually wrote, RPC or not. */
export const USER_SOURCE_KIND = 'user'

// The two role strings are the table's vocabulary, defined in `store.js` beside
// the column they land in, and re-exported here because this is where a caller
// building a fragment looks for them.
export { ROLE_ASSISTANT, ROLE_USER }

/** §7.3's query window: the most recent one or two user messages. */
export const QUERY_MESSAGE_LIMIT = 2

/**
 * Join the text blocks of one message's content.
 *
 * The edges of each block are trimmed, and that is the whole of the editing: a
 * block's interior — its newlines, its spacing — is the text as it was written.
 * Reasoning and tool-call blocks contribute nothing.
 *
 * @param content - a message's content blocks.
 * @returns the joined text, or the empty string when there is none.
 */
export function messageText(content) {
	if (!Array.isArray(content)) return ''
	return content
		.filter((block) => block?.type === 'text' && typeof block.text === 'string')
		.map((block) => block.text.trim())
		.filter((text) => text !== '')
		.join('\n')
}

/**
 * The person's own message in one event, when the event is one.
 *
 * @param event - a session event.
 * @returns the `UserMessage`, or null when this event is not the user speaking.
 */
export function userMessageOf(event) {
	if (event?.type !== 'user/message') return null
	const message = event.data
	if (message?.source?.kind !== USER_SOURCE_KIND) return null
	return message
}

/**
 * Every user message one event carries, oldest first.
 *
 * @param event - a session event.
 * @returns the messages this event contributes.
 */
function userMessagesOf(event) {
	const direct = userMessageOf(event)
	if (direct !== null) return [direct]
	if (event?.type !== 'agent/inbox/spliced') return []
	const inserted = event.data?.inserted
	if (!Array.isArray(inserted)) return []
	return inserted.filter((message) => message?.source?.kind === USER_SOURCE_KIND)
}

/**
 * The assistant's text in one event.
 *
 * @param event - a session event.
 * @returns the text, or the empty string when this event carries none.
 */
export function assistantTextOf(event) {
	if (event?.type !== 'assistant/message') return ''
	return messageText(event.data?.message?.content)
}

/**
 * The fragment one event contributes, or null when it contributes none.
 *
 * Both speaker and position are kept. The position is what makes a replayed
 * `turn/end` write nothing, and the speaker is why a fragment can be told from
 * an answer when the two are read back.
 *
 * @param event - a session event.
 * @returns `{ role, text, seq, ts }`, or null.
 */
export function fragmentOf(event) {
	const seq = event?.seq
	if (!Number.isFinite(seq)) return null
	const user = userMessageOf(event) !== null
	const text = user ? messageText(event.data.content) : assistantTextOf(event)
	if (text === '') return null
	return {
		role: user ? ROLE_USER : ROLE_ASSISTANT,
		text,
		seq,
		ts: Number.isFinite(event.time) ? event.time : undefined,
	}
}

/**
 * Whether a session belongs to a subagent rather than to the person.
 *
 * @param session - the session.
 * @returns true when the turn is delegated work.
 */
export function isSubagentSession(session) {
	const header = session?.header
	if (header === undefined || header === null) return false
	return header.origin === 'subagent' || (header.delegationDepth ?? 0) > 0
}

/**
 * Whether an event belongs to the parent session inherited across a fork.
 *
 * @param session - the session.
 * @param event - the session event (or fragment with `seq`).
 * @returns true when the event precedes or equals `header.inheritedEventCount`.
 */
export function isInheritedForkEvent(session, event) {
	return (
		Number.isFinite(session?.header?.inheritedEventCount) &&
		Number.isFinite(event?.seq) &&
		event.seq <= session.header.inheritedEventCount
	)
}

/**
 * How many sessions may be remembered at once.
 *
 * A backstop, not a design: the state per session is a handful of strings, and a
 * host process handles a bounded number of conversations. The bound exists so
 * that a process which somehow saw thousands of sessions could not grow without
 * limit. The least recently active session is the one dropped, and a session
 * dropped before its turn ends loses that turn's fragments — the price of a
 * bound, paid at a scale where nothing else about the plugin works either.
 */
export const MAX_BUFFERED_SESSIONS = 512

/**
 * The turns and the recent prompts of every session, collected as they arrive.
 *
 * This exists because reading a session's log back is the wrong way round. The
 * harness deprecated its synchronous session readers — `snapshotEvents`,
 * `eventAt` and `ownEvents` all carry "new calls are prohibited" — and this
 * plugin is subscribed to `session/event` anyway, so the events are already
 * arriving. It collects what it is handed instead of asking for the log later.
 *
 * Three things fall out of that, and all three are improvements. Prompt assembly
 * stops walking a log that grows all session; it is a lookup now. A replayed
 * `turn/end` drains nothing, so writing is idempotent by construction. And a
 * forked session's inherited transcript is never seen at all, because only
 * events appended after the fork are ever emitted — the `isOwnSeq` filter the
 * log reader needed has nothing left to filter.
 *
 * The state is two rings per session: the fragments of the turn in progress,
 * waiting for its `turn/end`, and the last few prompts the person typed, which
 * are §7.3's query.
 *
 * @param options - `queryMessages`, how many recent prompts to keep.
 * @returns the buffer.
 */
export function createSessionBuffer(options = {}) {
	const queryMessages = options.queryMessages ?? QUERY_MESSAGE_LIMIT
	const sessions = new Map()

	/**
	 * The state for one session, re-inserted so the map stays least-recently-used.
	 *
	 * @param id - the session id.
	 * @returns the state.
	 */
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

	/**
	 * Remember one recent prompt, keeping the ring newest-first.
	 *
	 * A prompt already in the ring keeps the place it arrived in. It arrives
	 * twice — once into the inbox, once as the `user/message` the loop appends a
	 * step later — and moving it to the front the second time would put it ahead
	 * of a prompt that came after it.
	 *
	 * @param state - the session's state.
	 * @param message - the user message.
	 */
	function rememberPrompt(state, message) {
		if (typeof message?.id !== 'string' || message.id === '') return
		if (state.prompts.some((prompt) => prompt.id === message.id)) return
		const text = messageText(message.content)
		if (text === '') return
		state.prompts.unshift({ id: message.id, text })
		if (state.prompts.length > queryMessages) state.prompts.length = queryMessages
	}

	/**
	 * Take in one session event.
	 *
	 * A subagent's conversation is not the person's, so it is not collected at
	 * all: its turns are derived work, and keeping them would mean keeping a
	 * buffer per delegated session. Nothing downstream has to re-check.
	 *
	 * @param session - the session the event was appended to.
	 * @param event - the event.
	 */
	function record(session, event) {
		const id = session?.id
		if (typeof id !== 'string' || id === '') return
		if (isSubagentSession(session)) return
		if (isInheritedForkEvent(session, event)) return
		const state = stateFor(id)
		// The session object itself is kept, not just its id. `turn/end` carries
		// both, and the extraction runs half a minute later with only the id in
		// hand — and it needs the session to ask which provider and model the
		// auxiliary call should use.
		state.session = session
		for (const message of userMessagesOf(event)) rememberPrompt(state, message)
		const fragment = fragmentOf(event)
		if (fragment !== null) state.fragments.push(fragment)
	}

	/**
	 * The fragments waiting for a `turn/end`, without clearing them.
	 *
	 * Reading and clearing are separate so that a write which fails halfway does
	 * not lose the rest: the caller writes, then clears. Sequences ascend, so the
	 * fragments a failed run did write all sit below the ones it did not — which is
	 * exactly what the caller's watermark filters on.
	 *
	 * @param id - the session id.
	 * @param options - `afterSeq`, the highest sequence already stored.
	 * @returns the fragments past the watermark, in order.
	 */
	function pending(id, options = {}) {
		const state = sessions.get(id)
		if (state === undefined) return []
		const afterSeq = Number.isFinite(options.afterSeq) ? options.afterSeq : -Infinity
		return state.fragments.filter((fragment) => fragment.seq > afterSeq)
	}

	/**
	 * Drop this turn's fragments, keeping the recent prompts.
	 *
	 * The prompts outlive the turn because they are the next turn's query, and a
	 * turn boundary is not a session boundary.
	 *
	 * @param id - the session id.
	 */
	function clear(id) {
		const state = sessions.get(id)
		if (state !== undefined) state.fragments = []
	}

	/**
	 * Build the retrieval query for one session.
	 *
	 * The prompts are held newest-first, which is what §7.3 asks for and also what
	 * a term list that has to be capped should spend its cap on.
	 *
	 * @param id - the session id.
	 * @returns the query text, or the empty string when nothing has been said.
	 */
	function queryText(id) {
		const state = sessions.get(id)
		if (state === undefined) return ''
		// Ticket 118: the retrieval query is the person's words, not the injected
		// block they pasted back. A turn that quotes the block (complaining about
		// it) would otherwise retrieve *because of* it — every pasted row shares
		// its whole text with the "question" and sails through the evidence gate —
		// and the block would summon copies of itself. Same wash as the write
		// path (ticket 109); the real words that surround the paste are kept.
		return stripInjectedBlocks(state.prompts.map((prompt) => prompt.text).join('\n'))
	}

	/**
	 * The single newest user prompt for a session, stripped of injected blocks.
	 *
	 * Unlike {@link queryText} (which joins the last two prompts), this isolates
	 * the current turn's own utterance so a pure acknowledgement or greeting
	 * cannot inherit an earlier recall question.
	 *
	 * @param id - the session id.
	 * @returns the latest prompt text, or ''.
	 */
	function latestPrompt(id) {
		const state = sessions.get(id)
		if (state === undefined || state.prompts.length === 0) return ''
		return stripInjectedBlocks(state.prompts[0].text)
	}

	/**
	 * Recent user prompts for a session, oldest first, stripped of injected blocks.
	 *
	 * @param id - the session id.
	 * @returns array of prompt strings.
	 */
	function recentPrompts(id) {
		const state = sessions.get(id)
		if (state === undefined || state.prompts.length === 0) return []
		return [...state.prompts]
			.reverse()
			.map((prompt) => stripInjectedBlocks(prompt.text))
			.filter((text) => text !== '')
	}

	/**
	 * Whether every non-empty reference in `refKeys` was already injected into
	 * this session on an *earlier* turn (different `turnId`).
	 *
	 * @param id - the session id.
	 * @param refKeys - normalized reference keys (`rawId + '\0' + memoryId`).
	 * @param currentTurnId - the current assembly's turn id.
	 * @returns true when every reference is already live in the transcript.
	 */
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

	/**
	 * Record that `refKeys` were injected into this session on `currentTurnId`.
	 *
	 * @param id - the session id.
	 * @param refKeys - normalized reference keys.
	 * @param currentTurnId - the current assembly's turn id.
	 */
	function markInjectedRefs(id, refKeys, currentTurnId) {
		if (typeof id !== 'string' || id === '' || !Array.isArray(refKeys) || refKeys.length === 0) return
		const state = stateFor(id)
		for (const key of refKeys) {
			if (typeof key !== 'string' || key === '') continue
			if (!state.injectedRefs.has(key)) state.injectedRefs.set(key, currentTurnId)
		}
	}

	/**
	 * Whether `refKey` was injected into `id` at any earlier turn.
	 *
	 * @param id - the session id.
	 * @param refKey - normalized reference key (e.g. `raw:r_123` or `fact:f_123`).
	 * @returns true when present in the session's injected-ref map.
	 */
	function hasInjectedRef(id, refKey) {
		if (typeof refKey !== 'string' || refKey === '') return false
		const state = sessions.get(id)
		return state !== undefined && state.injectedRefs.has(refKey)
	}

	/**
	 * Find all active buffered sessions that previously received any key in `refKeys`.
	 *
	 * @param refKeys - candidate reference keys.
	 * @returns array of `{ sessionId, matchedRefs }`.
	 */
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

	/**
	 * Clear the session's injected-reference cache (e.g. on compaction).
	 *
	 * @param id - the session id.
	 */
	function clearInjectedRefs(id) {
		const state = sessions.get(id)
		if (state !== undefined) state.injectedRefs.clear()
	}

	/**
	 * Start one automatic prompt assembly.
	 *
	 * The turn id is opaque and observation-only; the buffer keeps it so the
	 * asynchronous half ({@link setRetrieved}) and the synchronous half
	 * ({@link turnId}) of the same assembly write the same id. A new assembly
	 * drops the previous one's parked block, because a block parked for an
	 * earlier assembly was not built for this one — even when the question text
	 * happens to repeat.
	 *
	 * @param id - the session id.
	 * @param turnId - the freshly minted turn id.
	 * @returns the turn id, or '' when the arguments are unusable.
	 */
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

	/**
	 * This assembly's turn id.
	 *
	 * @param id - the session id.
	 * @returns the id, or '' before any assembly started.
	 */
	function turnId(id) {
		const state = sessions.get(id)
		return typeof state?.turnId === 'string' ? state.turnId : ''
	}

	/**
	 * Park the embedding of the current query, for the assembly that follows.
	 *
	 * Embedding is asynchronous — it happens in another process — and prompt
	 * assembly is not: the context callback that renders the memory block cannot
	 * await anything (§7.4). So the vector is computed while the assembly is
	 * still being prepared and left here, and the synchronous half either finds
	 * it or does without one.
	 *
	 * @param id - the session id.
	 * @param text - the query text this vector belongs to.
	 * @param vector - the embedding.
	 */
	function setQueryVector(id, text, vector, embedMs = null) {
		const state = sessions.get(id)
		if (state === undefined) return
		state.vector = { text, vector, embedMs: Number.isFinite(embedMs) ? embedMs : null }
	}

	/**
	 * The embedding of the current query, if it has one.
	 *
	 * Checked against the query text rather than trusted: the person may have
	 * said something else since the vector was computed, and ranking a new
	 * question by the previous question's embedding is worse than ranking it by
	 * keywords alone — it is a confident wrong answer.
	 *
	 * @param id - the session id.
	 * @returns the vector, or null when there is nothing current to use.
	 */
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

	/**
	 * Park the assembled retrieved block for the assembly that follows.
	 *
	 * Ticket 24's reranker is asynchronous, and prompt assembly is not: the block
	 * is built — candidates, rerank, budget — in the awaited `prepareRetrieval`
	 * step and left here, and the synchronous context callback reads it back or
	 * falls back to a fused retrieval. This is the exact shape of
	 * {@link setQueryVector}, for the exact same reason.
	 *
	 * @param id - the session id.
	 * @param text - the query text this block answers.
	 * @param block - the rendered block.
	 * @param rows - the rows the block was rendered from.
	 * @param selectedRows - the rows the retrieval *selected*, before context
	 *   expansion (omitted by callers that only park a rendered block).
	 * @param meta - optional diagnostics / expandedQuery metadata.
	 */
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

	/**
	 * The parked retrieved block, if it answers the current query.
	 *
	 * Checked against the query text, like {@link queryVector}: the person may have
	 * said something else since the block was built, and answering a new question
	 * with the previous question's memories is worse than not reranking at all.
	 *
	 * @param id - the session id.
	 * @returns `{ block, rows, selectedRows, turnId }`, or null when there is nothing current.
	 */
	function retrieved(id) {
		const state = sessions.get(id)
		if (state?.retrieved === undefined) return null
		return state.retrieved.text === queryText(id) ? state.retrieved : null
	}

	/**
	 * Forget one session entirely.
	 *
	 * @param id - the session id.
	 */
	function forget(id) {
		sessions.delete(id)
	}

	/**
	 * The session object last seen for an id, when one is still buffered.
	 *
	 * Read by the extraction pass, which is handed a session id by a timer and
	 * has to get back to the session it belongs to. Null rather than an error
	 * when the buffer has let it go: an extraction that cannot name a session
	 * has nothing to extract from anyway.
	 *
	 * @param id - the session id.
	 * @returns the session, or null.
	 */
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
