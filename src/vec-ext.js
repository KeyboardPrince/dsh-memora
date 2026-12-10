/**
 * The optional sqlite-vec extension: load it when it is there, and be the
 * ordinary brute-force plugin when it is not.
 *
 * Ticket 31. Three facts shape this file.
 *
 * 1. Loading is a *best effort* with no second chances and no failure: the
 *    extension is a native library, it may be absent (a profile install has no
 *    node_modules), unsupported (a platform this file does not know), or
 *    refused by a hardened SQLite build. Every one of those is the same
 *    answer — "no extension, carry on" — because §11.3's brute-force cosine is
 *    not a fallback of last resort, it is a complete implementation that this
 *    extension merely makes faster.
 *
 * 2. The load happens once per database handle. `loadExtension` on an already
 *    loaded handle is an error, and a per-call try would make that error part
 *    of the hot path.
 *
 * 3. What the extension buys is `vec_distance_cosine` — cosine in C, against
 *    the stored float32 BLOB, without copying the corpus into JavaScript. The
 *    numbers it returns are float32-rounded versions of what
 *    {@link ./vector.js}'s float64 arithmetic produces, which is close enough
 *    to rank identically except for exact ties.
 *
 * @module @local/dsh-soul/vec-ext
 */

import { createRequire } from 'node:module'

/** The require that reaches the optional dependency from this ESM module. */
const require = createRequire(import.meta.url)

/** Handles this process has already tried, so the try happens once per handle. */
const attempted = new WeakSet()

/** Handles where the extension loaded. */
const loaded = new WeakSet()

/**
 * Try to load sqlite-vec into a database handle.
 *
 * @param db - the open `node:sqlite` handle (opened with `allowExtension: true`).
 * @returns whether the extension is available on this handle.
 */
export function tryLoadVectorExtension(db) {
	if (attempted.has(db)) return loaded.has(db)
	attempted.add(db)
	try {
		const { load } = requireSqliteVec()
		db.enableLoadExtension?.(true)
		load(db)
		loaded.add(db)
		return true
	} catch {
		return false
	}
}

/**
 * Whether this handle has the extension.
 *
 * @param db - the open handle.
 * @returns whether cosine is available in SQL on this handle.
 */
export function hasVectorExtension(db) {
	return loaded.has(db)
}

/**
 * The cosine distance between a query vector and a stored float32 BLOB, in SQL.
 *
 * The expression callers splice into a SELECT list. It is exported as a string
 * so that one spelling of the function reaches every query, and so a caller can
 * see exactly what runs when the extension is present.
 */
export const COSINE_DISTANCE_SQL = 'vec_distance_cosine(embedding, ?)'

/**
 * Require the sqlite-vec package, if it was installed.
 *
 * A dynamic require rather than a static import: the package is an optional
 * dependency (like the embedder's transformers), and a profile install that
 * does not have it must not fail to load this plugin.
 *
 * @returns the package, or throws — the caller treats that as "no extension".
 */
function requireSqliteVec() {
	return require('sqlite-vec')
}

export default tryLoadVectorExtension
