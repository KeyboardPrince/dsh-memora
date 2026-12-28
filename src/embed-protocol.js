/**
 * The contract between the embedder and its worker, written down once.
 *
 * There are two implementations of this file's vocabulary — the host half in
 * `embed.js` and the child in `embed-worker.js` — and they cannot share code
 * the way two functions can: one of them is a different process, started before
 * the other has said anything. What they can share is the spelling of the few
 * things they say to each other, which is what this module is. Everything the
 * protocol carries is one JSON object per line, because both ends already speak
 * lines and neither wants to own a parser.
 *
 * @module @local/dsh-soul/embed-protocol
 */

/**
 * The environment variable that names the package which runs the model.
 *
 * The host sets it, so the worker does not have to be told by argument, and a
 * test can point the real worker at a package that is not installed.
 */
export const EMBED_PACKAGE_ENV = 'SOUL_EMBED_PACKAGE'

/** The environment variable that names the model. */
export const EMBED_MODEL_ENV = 'SOUL_EMBED_MODEL'

/** The environment variable that names the active model profile key. */
export const EMBED_PROFILE_ENV = 'SOUL_EMBED_PROFILE'

/** The environment variable that overrides the model mirror. */
export const EMBED_MIRROR_ENV = 'SOUL_EMBED_MIRROR'

/** The environment variable that overrides the weight format. */
export const EMBED_DTYPE_ENV = 'SOUL_EMBED_DTYPE'

/** The environment variable that names the directory the weights are cached in. */
export const EMBED_CACHE_ENV = 'SOUL_EMBED_CACHE'

/**
 * Version of the text normalization applied before the model sees a string.
 * Bump this whenever normalization changes so stored vectors rebuild once.
 */
export const EMBED_TEXT_NORMALIZATION_VERSION = 2

/** Built-in embedding model preset key used when none is configured. */
export const DEFAULT_EMBED_PROFILE_KEY = 'default'

/** Legacy preset keys retired in 1.0.8; mapped seamlessly to the built-in bilingual default. */
const LEGACY_PRESET_ALIASES = new Set(['zh-fast', 'bilingual'])

/** Verified local embedding model profiles. */
export const EMBED_MODEL_PROFILES = Object.freeze({
	default: Object.freeze({
		key: 'default',
		modelId: 'asuka812378/bilingual-e5-small-zh-en-v3',
		pooling: 'mean',
		queryPrefix: '',
		passagePrefix: '',
		lowerCaseAscii: false,
		minSimilarity: 0.48,
		expectedDim: 384,
	}),
})

/** Normalize any persisted embedding preset key to the single built-in bilingual default. */
export function normalizeEmbedModelPreset() {
	return DEFAULT_EMBED_PROFILE_KEY
}

/** Resolve an embedding profile from a profile key or explicit custom model id. */
export function resolveEmbedProfile(keyOrModelId) {
	const raw = typeof keyOrModelId === 'string' ? keyOrModelId.trim() : ''
	if (raw === '' || LEGACY_PRESET_ALIASES.has(raw)) {
		return EMBED_MODEL_PROFILES[DEFAULT_EMBED_PROFILE_KEY]
	}
	if (Object.prototype.hasOwnProperty.call(EMBED_MODEL_PROFILES, raw)) {
		return EMBED_MODEL_PROFILES[raw]
	}
	const lower = raw.toLowerCase()
	for (const profile of Object.values(EMBED_MODEL_PROFILES)) {
		if (profile.modelId.toLowerCase() === lower) return profile
	}
	if (/bilingual-e5/i.test(raw)) {
		const expectedDim = /large/i.test(raw) ? 1024 : /base/i.test(raw) ? 768 : 384
		return Object.freeze({
			key: 'custom',
			modelId: raw,
			pooling: 'mean',
			queryPrefix: '',
			passagePrefix: '',
			lowerCaseAscii: false,
			minSimilarity: 0.48,
			expectedDim,
		})
	}
	if (/multilingual-e5/i.test(raw)) {
		const expectedDim = /large/i.test(raw) ? 1024 : /base/i.test(raw) ? 768 : 384
		return Object.freeze({
			key: 'custom',
			modelId: raw,
			pooling: 'mean',
			queryPrefix: 'query: ',
			passagePrefix: 'passage: ',
			lowerCaseAscii: false,
			minSimilarity: 0.48,
			expectedDim,
		})
	}
	if (/jina/i.test(raw)) {
		return Object.freeze({
			key: 'custom',
			modelId: raw,
			pooling: 'mean',
			queryPrefix: '',
			passagePrefix: '',
			lowerCaseAscii: false,
			minSimilarity: 0.40,
			expectedDim: 768,
		})
	}
	if (/bge-.*-en/i.test(raw)) {
		return Object.freeze({
			key: 'custom',
			modelId: raw,
			pooling: 'cls',
			queryPrefix: 'Represent this sentence for searching relevant passages: ',
			passagePrefix: '',
			lowerCaseAscii: false,
			minSimilarity: 0.46,
			expectedDim: 384,
		})
	}
	return Object.freeze({
		key: 'custom',
		modelId: raw,
		pooling: 'cls',
		queryPrefix: /bge-.*-zh/i.test(raw) ? '为这个句子生成表示以用于检索相关文章：' : '',
		passagePrefix: '',
		lowerCaseAscii: /bge-.*-zh/i.test(raw),
		minSimilarity: 0.46,
		expectedDim: 512,
	})
}

/** Build the canonical model fingerprint stored in SQLite `meta` and `mind.vec.bin`. */
export function buildModelFingerprint(profileOrModelId, dim) {
	const profile =
		profileOrModelId && typeof profileOrModelId === 'object' && typeof profileOrModelId.modelId === 'string'
			? profileOrModelId
			: resolveEmbedProfile(profileOrModelId)
	return (
		profile.modelId +
		':' +
		Number(dim) +
		':' +
		profile.key +
		':norm' +
		EMBED_TEXT_NORMALIZATION_VERSION
	)
}

/**
 * What the embedder currently is.
 *
 * One vocabulary for two uses: the worker announces these as it loads, and the
 * host reports them as its own state (`embedder.status()`). `unavailable` is
 * the one anybody acts on — it is what `/memory` shows and what the log line
 * quotes — so it is the one that must not be spelled twice.
 */
export const EMBED_IDLE = 'idle'

/** The model is being imported, downloaded, or loaded. */
export const EMBED_LOADING = 'loading'

/** The model is loaded and vectors can be asked for. */
export const EMBED_READY = 'ready'

/** There is no model: the package, the weights, or the load failed. */
export const EMBED_UNAVAILABLE = 'unavailable'

/** The host has stopped asking, and the process is gone. */
export const EMBED_CLOSED = 'closed'

/**
 * Describe a failure in the one line a log or a listing will carry.
 *
 * Both ends of the protocol need this — the child to explain why the model is
 * not there, the host to explain why the process is not — and a reason is only
 * useful if it says what actually happened. `err.code` is part of that:
 * `ERR_MODULE_NOT_FOUND` and "the file is corrupt" are different problems with
 * the same one-word message.
 *
 * @param error - whatever was thrown.
 * @returns the reason text.
 */
export function describeError(error) {
	if (error === null || error === undefined) return 'unknown failure'
	const message = typeof error?.message === 'string' ? error.message : String(error)
	const code = typeof error?.code === 'string' ? error.code + ': ' : ''
	return code + message
}

/**
 * Normalize text for models whose tokenizer does not fold ASCII case itself.
 *
 * `Xenova/bge-small-zh-v1.5` ships with `do_lower_case: false`; mixed-case
 * identifiers such as `SQLITE_BUSY` or `src/Panel.js` therefore collapse into
 * `[UNK]` tokens. Lowercasing ASCII letters keeps the exact text in FTS while
 * giving the embedding model useful tokens for code identifiers.
 *
 * @param text - the input string.
 * @param model - the model id; only Chinese BGE models are normalized.
 * @returns the normalized string.
 */
export function normalizeEmbeddingText(text, model = '') {
	if (typeof text !== 'string' || text === '') return text
	if (!resolveEmbedProfile(model).lowerCaseAscii) return text
	return text.replace(/[A-Z]/g, (letter) => letter.toLowerCase())
}
