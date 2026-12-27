/** Optional LLM discovery, reasoning-effort negotiation, and streaming calls for Deep Dream. */

const DEFAULT_CACHE_TTL_MS = 60_000
const DEFAULT_DISCOVERY_TIMEOUT_MS = 3_000
const DEFAULT_CALL_TIMEOUT_MS = 60_000

export const EFFORT_ORDER = Object.freeze(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])

function safeProp(obj, key) {
	if (obj === null || (typeof obj !== 'object' && typeof obj !== 'function')) return undefined
	try {
		return obj[key]
	} catch {
		return undefined
	}
}

/**
 * Resolve the optional `llm` service dynamically from the host context.
 * Never cached so a reloaded/replaced host service is always picked up.
 */
export function resolveLlm(ctx) {
	if (!ctx || (typeof ctx !== 'object' && typeof ctx !== 'function')) return null
	try {
		const get = safeProp(ctx, 'get')
		if (typeof get === 'function') {
			const service = get.call(ctx, 'llm')
			if (service && typeof service === 'object') return service
		}
	} catch {
		// Fall through to direct property access.
	}
	try {
		const direct = safeProp(ctx, 'llm')
		if (direct && typeof direct === 'object') return direct
	} catch {
		// Unavailable.
	}
	return null
}

/** Split `"provider/model"` on the FIRST slash so model IDs containing `/` stay intact. */
export function splitModelValue(modelValue) {
	if (typeof modelValue !== 'string') return null
	const trimmed = modelValue.trim()
	const idx = trimmed.indexOf('/')
	if (idx <= 0 || idx === trimmed.length - 1) return null
	const provider = trimmed.slice(0, idx).trim()
	const model = trimmed.slice(idx + 1).trim()
	if (!provider || !model) return null
	return { provider, model }
}

function withTimeout(promise, timeoutMs, message) {
	const ms = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.floor(timeoutMs) : DEFAULT_DISCOVERY_TIMEOUT_MS
	let timer = null
	const timeoutPromise = new Promise((_, reject) => {
		timer = setTimeout(() => {
			const err = new Error(message || ('timed out after ' + ms + 'ms'))
			err.name = 'TimeoutError'
			err.code = 'dream_timeout'
			reject(err)
		}, ms)
	})
	return Promise.race([Promise.resolve(promise), timeoutPromise]).finally(() => {
		if (timer !== null) clearTimeout(timer)
	})
}

function normalizeEffortEntries(rawEfforts) {
	if (!Array.isArray(rawEfforts)) return null
	const out = []
	const seen = new Set()
	for (const entry of rawEfforts) {
		let id = ''
		let name = ''
		if (typeof entry === 'string') {
			id = entry.trim()
			name = id
		} else if (entry && typeof entry === 'object') {
			id = typeof entry.id === 'string' ? entry.id.trim() : (typeof entry.value === 'string' ? entry.value.trim() : '')
			name = typeof entry.name === 'string' && entry.name.trim() !== ''
				? entry.name.trim()
				: (typeof entry.label === 'string' && entry.label.trim() !== '' ? entry.label.trim() : id)
		}
		if (!id || seen.has(id)) continue
		seen.add(id)
		out.push({ id, name })
	}
	return out
}

function effortRank(id) {
	if (id === 'off') return 0
	return EFFORT_ORDER.indexOf(id)
}

/**
 * Pick the effective `reasoningEffort` for a model call.
 * - Explicit empty request: prefer `'low'` when supported, otherwise `undefined`.
 * - Non-empty request: keep if supported; `'none'`/`'off'` alias each other;
 *   if unsupported, pick nearest in `EFFORT_ORDER`;
 *   if supported list is explicitly empty, return `undefined` to avoid HTTP 400.
 */
export function pickDreamEffort(requested, effortsInfo) {
	const req = typeof requested === 'string' ? requested.trim() : ''
	const rawList = effortsInfo && typeof effortsInfo === 'object' ? effortsInfo.efforts : null
	const hasExplicitList = Array.isArray(rawList)
	const ids = hasExplicitList
		? rawList
			.map((e) => (typeof e === 'string' ? e.trim() : (typeof e?.id === 'string' ? e.id.trim() : '')))
			.filter(Boolean)
		: []

	if (hasExplicitList && ids.length === 0) {
		return undefined
	}
	if (!req) {
		if (hasExplicitList && ids.includes('low')) return 'low'
		return undefined
	}
	if (!hasExplicitList) {
		return req
	}
	if (ids.includes(req)) {
		return req
	}
	if (req === 'none' && ids.includes('off')) return 'off'
	if (req === 'off' && ids.includes('none')) return 'none'
	const reqIdx = effortRank(req)
	if (reqIdx < 0) return ids[0]
	let bestId = ids[0]
	let bestDist = Infinity
	for (const id of ids) {
		const idx = effortRank(id)
		if (idx < 0) continue
		const dist = Math.abs(idx - reqIdx)
		if (dist < bestDist) {
			bestDist = dist
			bestId = id
		}
	}
	return bestId
}

/** Resolve supported reasoning efforts for one `"provider/model"` value on demand. */
export async function resolveDreamModelEfforts(ctxOrLlm, modelValue, options = {}) {
	const parsed = splitModelValue(modelValue)
	if (!parsed) return { supported: false, efforts: [], defaultEffort: undefined }
	const llm = typeof ctxOrLlm?.resolveModelInfo === 'function' ? ctxOrLlm : resolveLlm(ctxOrLlm)
	if (!llm || typeof llm.resolveModelInfo !== 'function') {
		return { supported: false, efforts: null, defaultEffort: undefined }
	}
	const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
		? Math.floor(options.timeoutMs)
		: DEFAULT_DISCOVERY_TIMEOUT_MS
	try {
		const info = await withTimeout(
			llm.resolveModelInfo(parsed.provider, parsed.model),
			timeoutMs,
			'resolveModelInfo timed out',
		)
		const reasoning = info && typeof info === 'object' ? info.reasoning : null
		if (!reasoning || typeof reasoning !== 'object') {
			// Unknown reasoning capability (missing `reasoning` metadata).
			return { supported: false, efforts: null, defaultEffort: undefined }
		}
		const efforts = normalizeEffortEntries(reasoning.efforts)
		const defaultEffort = typeof reasoning.defaultEffort === 'string' && reasoning.defaultEffort.trim() !== ''
			? reasoning.defaultEffort.trim()
			: undefined
		if (efforts === null) {
			return { supported: false, efforts: null, defaultEffort }
		}
		return {
			supported: efforts.length > 0,
			efforts,
			defaultEffort,
		}
	} catch {
		return { supported: false, efforts: null, defaultEffort: undefined }
	}
}

/**
 * Create a TTL-cached model list fetcher for Deep Dream.
 * Does NOT call `resolveModelInfo` for every model to avoid 100+ request storms.
 */
export function createDreamModelCache(ctxOrGetLlm, options = {}) {
	const ttlMs = Number.isFinite(options.ttlMs) && options.ttlMs >= 0 ? Math.floor(options.ttlMs) : DEFAULT_CACHE_TTL_MS
	const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
		? Math.floor(options.timeoutMs)
		: DEFAULT_DISCOVERY_TIMEOUT_MS
	const getLlm = typeof ctxOrGetLlm === 'function' ? ctxOrGetLlm : () => resolveLlm(ctxOrGetLlm)

	let cachedAt = 0
	let cachedModels = null
	let inFlight = null

	const fetchModels = async () => {
		const llm = getLlm()
		if (!llm || typeof llm.listProviders !== 'function' || typeof llm.listModels !== 'function') {
			return { available: false, models: [], error: 'llm_unavailable' }
		}
		const providers = await withTimeout(llm.listProviders(), timeoutMs, 'listProviders timed out')
		const list = Array.isArray(providers) ? providers : []
		const providerResults = await Promise.all(
			list.map(async (prov) => {
				const providerId = typeof prov === 'string'
					? prov.trim()
					: (typeof prov?.id === 'string' ? prov.id.trim() : '')
				if (!providerId) return []
				const providerName = typeof prov === 'object' && prov !== null
					? (typeof prov.name === 'string' && prov.name.trim() !== ''
						? prov.name.trim()
						: (typeof prov.label === 'string' && prov.label.trim() !== '' ? prov.label.trim() : providerId))
					: providerId
				let rawModels = []
				try {
					const resp = await withTimeout(llm.listModels(providerId), timeoutMs, 'listModels timed out')
					rawModels = Array.isArray(resp) ? resp : (Array.isArray(resp?.models) ? resp.models : [])
				} catch {
					return []
				}
				const items = []
				for (const m of rawModels) {
					const modelId = typeof m === 'string'
						? m.trim()
						: (typeof m?.id === 'string' ? m.id.trim() : (typeof m?.model === 'string' ? m.model.trim() : ''))
					if (!modelId) continue
					const value = providerId + '/' + modelId
					const modelName = typeof m === 'object' && m !== null
						? (typeof m.name === 'string' && m.name.trim() !== ''
							? m.name.trim()
							: (typeof m.label === 'string' && m.label.trim() !== '' ? m.label.trim() : modelId))
						: modelId
					items.push({
						value,
						label: providerName !== providerId ? providerName + ' / ' + modelName : modelName,
						providerId,
						providerName,
						modelId,
					})
				}
				return items
			}),
		)
		const models = []
		const seen = new Set()
		for (const group of providerResults) {
			for (const item of group) {
				if (seen.has(item.value)) continue
				seen.add(item.value)
				models.push(item)
			}
		}
		return { available: true, models, error: null }
	}

	return {
		async list({ forceRefresh = false } = {}) {
			const now = Date.now()
			if (!forceRefresh && cachedModels !== null && now - cachedAt < ttlMs) {
				return { ...cachedModels, cached: true }
			}
			if (inFlight !== null) return inFlight
			inFlight = fetchModels()
				.then((result) => {
					if (result.available) {
						cachedModels = result
						cachedAt = Date.now()
					}
					return { ...result, cached: false }
				})
				.catch((error) => {
					return {
						available: false,
						models: cachedModels ? cachedModels.models : [],
						error: error?.code || error?.name || 'list_models_failed',
						cached: false,
					}
				})
				.finally(() => {
					inFlight = null
				})
			return inFlight
		},
		clear() {
			cachedAt = 0
			cachedModels = null
		},
	}
}

function makeTimeoutError(ms) {
	const err = new Error('Deep Dream LLM call timed out after ' + ms + 'ms')
	err.name = 'TimeoutError'
	err.code = 'dream_timeout'
	return err
}

function makeAbortError(signal) {
	const reason = signal?.reason
	if (reason instanceof Error) return reason
	const err = new Error(typeof reason === 'string' && reason ? reason : 'Deep Dream LLM call aborted')
	err.name = 'AbortError'
	err.code = 'dream_aborted'
	return err
}

const USAGE_KEYS = ['inputTokens', 'outputTokens', 'totalTokens', 'cacheReadTokens', 'cacheWriteTokens']

function mergeDreamUsage(acc, raw) {
	if (!raw || typeof raw !== 'object') return acc
	let next = acc ? { ...acc } : null
	for (const key of USAGE_KEYS) {
		const val = raw[key]
		if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
			if (!next) next = {}
			next[key] = (next[key] ?? 0) + val
		}
	}
	return next
}

async function streamOnce({ llm, provider, model, system, userText, reasoningEffort, controller, externalSignal, deadlineMs }) {
	const payload = {
		provider,
		model,
		system: typeof system === 'string' ? system : '',
		temperature: 0,
		messages: [{ role: 'user', content: [{ type: 'text', text: String(userText ?? '') }] }],
		signal: controller.signal,
	}
	if (typeof reasoningEffort === 'string' && reasoningEffort.trim() !== '') {
		payload.reasoningEffort = reasoningEffort.trim()
	}

	let text = ''
	let reasoningChars = 0
	let usage = null
	const abortErrorOf = () => (externalSignal?.aborted ? makeAbortError(externalSignal) : makeTimeoutError(deadlineMs))
	if (controller.signal.aborted) throw abortErrorOf()

	let onAbort = null
	const abortPromise = new Promise((_, reject) => {
		onAbort = () => reject(abortErrorOf())
		try {
			controller.signal.addEventListener('abort', onAbort, { once: true })
		} catch {}
	})

	let iterator = null
	try {
		const stream = llm.stream(payload)
		const getIterator = stream && typeof stream[Symbol.asyncIterator] === 'function'
			? stream[Symbol.asyncIterator].bind(stream)
			: null
		if (!getIterator) {
			throw new TypeError('LLM stream is not async iterable')
		}
		iterator = getIterator()
		for (;;) {
			if (controller.signal.aborted) throw abortErrorOf()
			const step = await Promise.race([Promise.resolve(iterator.next()), abortPromise])
			if (controller.signal.aborted) throw abortErrorOf()
			if (!step || step.done) break
			const chunk = step.value
			if (chunk && typeof chunk === 'object') {
				if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
					text += chunk.text
				} else if (chunk.type === 'reasoning-delta' && typeof chunk.text === 'string') {
					reasoningChars += chunk.text.length
				} else if (chunk.type === 'usage' && chunk.usage && typeof chunk.usage === 'object') {
					usage = mergeDreamUsage(usage, chunk.usage)
				} else if (chunk.type === 'finish' && chunk.reason && typeof chunk.reason === 'object') {
					const kind = chunk.reason.kind
					if (kind === 'aborted') {
						throw makeAbortError(externalSignal)
					}
					if (kind === 'error') {
						const failure = chunk.reason.failure && typeof chunk.reason.failure === 'object' ? chunk.reason.failure : null
						const msg = typeof failure?.message === 'string' && failure.message.trim() !== ''
							? failure.message.trim()
							: 'LLM stream failed'
						const err = new Error(msg)
						err.code = typeof failure?.code === 'string' && failure.code.trim() !== ''
							? failure.code.trim()
							: 'llm_stream_error'
						throw err
					}
				}
			}
		}
	} catch (error) {
		if (iterator && typeof iterator.return === 'function') {
			try { Promise.resolve(iterator.return()).catch(() => {}) } catch {}
		}
		if (controller.signal.aborted) throw abortErrorOf()
		throw error
	} finally {
		if (onAbort) {
			try { controller.signal.removeEventListener('abort', onAbort) } catch {}
		}
	}
	if (controller.signal.aborted) throw abortErrorOf()
	return { text, reasoningChars, usage }
}

/**
 * Call the selected LLM using DSH's streaming contract (`messages[].content` block array).
 * Retries once without `reasoningEffort` inside the same deadline if the model returns empty text.
 */
export async function callDreamModel({
	llm,
	modelValue,
	effort,
	system,
	userText,
	timeoutMs = DEFAULT_CALL_TIMEOUT_MS,
	signal,
} = {}) {
	if (!llm || typeof llm.stream !== 'function') {
		const err = new Error('LLM service unavailable')
		err.code = 'llm_unavailable'
		throw err
	}
	const parsed = splitModelValue(modelValue)
	if (!parsed) {
		const err = new Error('Invalid dream model value: ' + String(modelValue ?? ''))
		err.code = 'invalid_model'
		throw err
	}
	const budgetMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.floor(timeoutMs) : DEFAULT_CALL_TIMEOUT_MS
	const controller = new AbortController()
	let timedOut = false
	const onExternalAbort = () => {
		if (!controller.signal.aborted) controller.abort(makeAbortError(signal))
	}
	if (signal) {
		if (signal.aborted) {
			throw makeAbortError(signal)
		}
		try { signal.addEventListener('abort', onExternalAbort, { once: true }) } catch {}
	}
	const timer = setTimeout(() => {
		timedOut = true
		if (!controller.signal.aborted) controller.abort(makeTimeoutError(budgetMs))
	}, budgetMs)

	const normalizedEffort = typeof effort === 'string' && effort.trim() !== '' ? effort.trim() : undefined
	try {
		const first = await streamOnce({
			llm,
			provider: parsed.provider,
			model: parsed.model,
			system,
			userText,
			reasoningEffort: normalizedEffort,
			controller,
			externalSignal: signal,
			deadlineMs: budgetMs,
		})
		if (first.text.trim() !== '') {
			return {
				text: first.text,
				reasoningChars: first.reasoningChars,
				retried: false,
				effort: normalizedEffort ?? null,
				usage: first.usage ?? null,
			}
		}
		if (signal?.aborted) throw makeAbortError(signal)
		if (timedOut || controller.signal.aborted) throw makeTimeoutError(budgetMs)
		// Retry once without reasoningEffort within the same deadline.
		const second = await streamOnce({
			llm,
			provider: parsed.provider,
			model: parsed.model,
			system,
			userText,
			reasoningEffort: undefined,
			controller,
			externalSignal: signal,
			deadlineMs: budgetMs,
		})
		const combinedUsage = mergeDreamUsage(first.usage, second.usage)
		if (second.text.trim() !== '') {
			return {
				text: second.text,
				reasoningChars: first.reasoningChars + second.reasoningChars,
				retried: true,
				effort: null,
				usage: combinedUsage ?? null,
			}
		}
		const err = new Error('Model returned empty response')
		err.code = 'empty_response'
		err.reasoningChars = first.reasoningChars + second.reasoningChars
		err.usage = combinedUsage ?? null
		throw err
	} catch (error) {
		if (signal?.aborted) throw makeAbortError(signal)
		if (timedOut) throw makeTimeoutError(budgetMs)
		throw error
	} finally {
		clearTimeout(timer)
		if (signal) {
			try { signal.removeEventListener('abort', onExternalAbort) } catch {}
		}
	}
}
