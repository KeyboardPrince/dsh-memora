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
	if (!/bge-.*-zh/i.test(String(model))) return text
	return text.replace(/[A-Z]/g, (letter) => letter.toLowerCase())
}
