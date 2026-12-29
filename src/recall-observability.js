/** Best-effort local JSONL observability for proactive recall, explicit search, and mute actions. */

import { createHash } from 'node:crypto'
import { appendFileSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { atomicWriteFileStrict } from './atomic-write.js'
import { resolveMindDir } from './identity.js'

export const OBSERVABILITY_DIR = 'observability'
export const OBSERVABILITY_FILE = 'recall-events.jsonl'
export const RECALL_EVENT_VERSION = 1
export const OBSERVABILITY_MAX_BYTES = 2 * 1024 * 1024

export function resolveObservabilityPath(homeOrOptions) {
	if (typeof homeOrOptions === 'string') {
		return join(resolveMindDir(homeOrOptions), OBSERVABILITY_DIR, OBSERVABILITY_FILE)
	}
	if (homeOrOptions && typeof homeOrOptions === 'object') {
		if (typeof homeOrOptions.mindDir === 'string' && homeOrOptions.mindDir !== '') {
			return join(homeOrOptions.mindDir, OBSERVABILITY_DIR, OBSERVABILITY_FILE)
		}
		if (typeof homeOrOptions.home === 'string') {
			return join(resolveMindDir(homeOrOptions.home), OBSERVABILITY_DIR, OBSERVABILITY_FILE)
		}
	}
	return join(resolveMindDir(undefined), OBSERVABILITY_DIR, OBSERVABILITY_FILE)
}

/** Stable short SHA-256 hash so raw session IDs and topic/ref names never hit disk. */
export function hashObservabilityId(value) {
	if (typeof value !== 'string') return ''
	const trimmed = value.trim()
	if (trimmed === '') return ''
	return createHash('sha256').update(trimmed).digest('hex').slice(0, 12)
}

export function scoreBucket(score) {
	if (typeof score !== 'number' || !Number.isFinite(score)) return 'unknown'
	if (score < 0.35) return 'low'
	if (score < 0.65) return 'mid'
	if (score < 0.85) return 'high'
	return 'very_high'
}

export function recordRecallEvent(event, homeOrOptions) {
	if (!event || typeof event !== 'object' || typeof event.type !== 'string' || event.type === '') {
		return false
	}
	try {
		const filePath = resolveObservabilityPath(homeOrOptions)
		const ts = Number.isFinite(event.ts) ? Math.floor(event.ts) : Date.now()
		const payload = {
			v: RECALL_EVENT_VERSION,
			...event,
			ts,
		}
		mkdirSync(dirname(filePath), { recursive: true })
		try {
			const st = statSync(filePath)
			if (st.size > OBSERVABILITY_MAX_BYTES) {
				const buf = readFileSync(filePath)
				const half = Math.floor(buf.length / 2)
				const nl = buf.indexOf(0x0a, half)
				const tail = nl >= 0 ? buf.subarray(nl + 1) : buf.subarray(half)
				atomicWriteFileStrict(filePath, tail)
			}
		} catch {
			// File may not exist yet; proceed to append.
		}
		appendFileSync(filePath, JSON.stringify(payload) + '\n', 'utf8')
		return true
	} catch {
		return false
	}
}

export function recordProactiveDelivery({ channel, sessionId, preset, items, ts } = {}, homeOrOptions) {
	if (!Array.isArray(items) || items.length === 0) return false
	const compactItems = items.map((item, idx) => ({
		rank: idx + 1,
		kind: typeof item?.kind === 'string' && item.kind !== '' ? item.kind : 'unknown',
		refHash: hashObservabilityId(item?.ref),
		scoreBucket: scoreBucket(item?.finalScore),
	}))
	const sessionHash = hashObservabilityId(sessionId)
	return recordRecallEvent(
		{
			type: 'proactive_delivered',
			channel: channel === 'pre_step' ? 'pre_step' : 'system_prompt',
			...(sessionHash !== '' ? { sessionHash } : {}),
			preset: preset === 'restrained' || preset === 'active' ? preset : 'balanced',
			count: compactItems.length,
			items: compactItems,
			...(Number.isFinite(ts) ? { ts } : {}),
		},
		homeOrOptions,
	)
}

export function recordMemorySearchEvent({ sessionId, mode, isAnchor, hits, durationMs, ts } = {}, homeOrOptions) {
	const sessionHash = hashObservabilityId(sessionId)
	return recordRecallEvent(
		{
			type: 'memory_search',
			...(sessionHash !== '' ? { sessionHash } : {}),
			mode: typeof mode === 'string' && mode !== '' ? mode : 'hybrid',
			isAnchor: Boolean(isAnchor),
			hits: Number.isFinite(hits) && hits >= 0 ? Math.floor(hits) : 0,
			durationMs: Number.isFinite(durationMs) && durationMs >= 0 ? Math.round(durationMs) : 0,
			...(Number.isFinite(ts) ? { ts } : {}),
		},
		homeOrOptions,
	)
}

export function recordRecallMuteEvent({ action, ref, count, ts } = {}, homeOrOptions) {
	if (action !== 'mute' && action !== 'unmute' && action !== 'clear') return false
	const refHash = action === 'clear' ? '' : hashObservabilityId(ref)
	return recordRecallEvent(
		{
			type: 'recall_mute',
			action,
			...(refHash !== '' ? { refHash } : {}),
			...(Number.isFinite(count) && count >= 0 ? { count: Math.floor(count) } : {}),
			...(Number.isFinite(ts) ? { ts } : {}),
		},
		homeOrOptions,
	)
}
