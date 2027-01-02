/** Wire protocol, defaults, and preset thresholds for the local Cross-Encoder reranker worker. */

import { normalizeRecallPreset } from './recall-presets.js'

/** Worker lifecycle states. */
export const RERANK_IDLE = 'idle'
export const RERANK_LOADING = 'loading'
export const RERANK_READY = 'ready'
export const RERANK_UNAVAILABLE = 'unavailable'

/** Default bilingual micro Cross-Encoder (12L x 384d, 35k vocab, 35.8 MB QUInt8, calibrated to 0.50). */
export const DEFAULT_RERANK_MODEL_ID = 'asuka812378/bilingual-reranker-small-zh-en-v1'

export const DEFAULT_RERANK_DTYPE = 'q8'
export const DEFAULT_RERANK_MAX_LEN = 192
export const DEFAULT_RERANK_THREADS = 4
export const DEFAULT_RERANK_IDLE_MS = 30 * 60 * 1000
export const DEFAULT_RERANK_WARM_WAIT_MS = 450
export const DEFAULT_RERANK_COLD_WAIT_MS = 1200

/** Environment variable names shared between host supervisor and worker process. */
export const RERANK_MODEL_ENV = 'SOUL_RERANK_MODEL'
export const RERANK_CACHE_ENV = 'SOUL_RERANK_CACHE'
export const RERANK_MIRROR_ENV = 'SOUL_RERANK_MIRROR'
export const RERANK_DTYPE_ENV = 'SOUL_RERANK_DTYPE'
export const RERANK_THREADS_ENV = 'SOUL_RERANK_THREADS'
export const RERANK_PACKAGE_ENV = 'SOUL_RERANK_PACKAGE'
export const RERANK_LOCAL_ONLY_ENV = 'SOUL_RERANK_LOCAL_ONLY'

/** Threshold profile per recall preset for calibrated CE probabilities in [0, 1]. */
export function rerankProfileForPreset(preset) {
	const p = normalizeRecallPreset(preset)
	if (p === 'restrained') {
		return {
			preset: p,
			keepTh: 0.25,
			strongLexKeepTh: 0.16,
			rescueTh: 0.65,
			rescueMultiRatio: 0.88,
			minAuxSim: 0.42,
			maxPairs: 16,
			peerKeepRatio: 0.65,
			topGapAbstain: 0.08,
		}
	}
	if (p === 'active') {
		return {
			preset: p,
			keepTh: 0.12,
			strongLexKeepTh: 0.08,
			rescueTh: 0.40,
			rescueMultiRatio: 0.82,
			minAuxSim: 0.40,
			maxPairs: 24,
			peerKeepRatio: 0.65,
			topGapAbstain: 0.08,
		}
	}
	return {
		preset: p,
		keepTh: 0.50,
		strongLexKeepTh: 0.12,
		rescueTh: 0.50,
		rescueMultiRatio: 0.85,
		minAuxSim: 0.42,
		maxPairs: 24,
		peerKeepRatio: 0.65,
		topGapAbstain: 0.08,
		// Pure-semantic wide rescues with weak vector similarity need near-certain CE confidence.
		pureSemanticMinSim: 0.54,
		pureSemanticCeil: 0.95,
	}
}

/**
 * Strip Markdown heading/list noise from L1 topic content before feeding to the Cross-Encoder.
 * Preserves semantic text while preventing `##` / `-` syntax from depressing CE logits.
 */
export function stripTopicMarkdownForRerank(text, maxChars = 260) {
	const cleaned = String(text ?? '')
		.replace(/^#{1,6}\s+/gm, '')
		.replace(/^\s*[-*+]\s+/gm, '')
		.replace(/`([^`]+)`/g, '$1')
		.replace(/\*\*([^*]+)\*\*/g, '$1')
		.replace(/\s+/g, ' ')
		.trim()
	if (cleaned.length <= maxChars) return cleaned
	return cleaned.slice(0, maxChars).trimEnd()
}

export function describeRerankError(error) {
	if (error === null || error === undefined) return 'unknown error'
	if (typeof error === 'string') return error
	const message = typeof error.message === 'string' ? error.message : String(error)
	return message.split(/\r?\n/)[0].slice(0, 200)
}
