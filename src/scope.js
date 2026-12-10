/**
 * The two memory tiers: `person` and `project`.
 *
 * Two facts shape this file.
 *
 * 1. A scope key is a *path digest*, not a path. The whole point of the
 *    project tier is that the database stays global (spec §11.4) while rows
 *    still sort into buckets; the bucket id is the first 12 hex characters of
 *    the sha1 of the normalized path. 48 bits is not a security boundary — it
 *    is an identifier, and a collision would merge two projects' memories, so
 *    the hash is over the whole path rather than its basename.
 *
 * 2. Normalization is what makes the key stable. The same project reached as
 *    `C:\\Repo\\app`, `c:/repo/app/`, and `C:\\Repo\\app\\.\\` must land in one
 *    bucket, so separators are unified, a trailing separator is dropped, and
 *    on Windows the whole path is folded to lower case (NTFS is
 *    case-insensitive, so `C:\\Repo` and `C:\\repo` are one directory). On
 *    case-sensitive filesystems the case is part of the identity and is kept.
 *
 * @module @local/dsh-soul/scope
 */

import { createHash } from 'node:crypto'
import { resolve } from 'node:path'

/** Memories that follow the person across every project. */
export const SCOPE_PERSON = 'person'

/** Memories that belong to one project directory tree. */
export const SCOPE_PROJECT = 'project'

/** Hex characters kept from the path digest. */
export const SCOPE_KEY_LENGTH = 12

/** The scope key a person-tier row carries: the empty string, meaning "no bucket". */
export const PERSON_SCOPE_KEY = ''

/**
 * Fold a filesystem path into the one spelling every spelling of it shares.
 *
 * @param path - an absolute or relative path, in any separator style.
 * @returns the normalized path, or `''` when there is nothing to normalize.
 */
export function normalizeScopePath(path) {
	if (typeof path !== 'string' || path.trim() === '') return ''
	let normalized = resolve(path).replaceAll('\\', '/')
	// A trailing separator is dropped, but a filesystem root keeps the one that
	// makes it a root: `/` on POSIX, `C:/` on Windows. `C:` and `C:/` name the
	// same directory, and folding both to the bare drive would only make the
	// digest harder to read back.
	const isRoot = normalized === '/' || /^[A-Za-z]:\/$/.test(normalized)
	if (!isRoot && normalized.endsWith('/')) normalized = normalized.slice(0, -1)
	if (process.platform === 'win32') normalized = normalized.toLowerCase()
	return normalized
}

/**
 * Derive the project-tier scope key for a directory.
 *
 * @param path - the project root.
 * @returns 12 hex characters, or `''` when the path is unusable.
 */
export function scopeKeyForPath(path) {
	const normalized = normalizeScopePath(path)
	if (normalized === '') return ''
	return createHash('sha1').update(normalized).digest('hex').slice(0, SCOPE_KEY_LENGTH)
}

/**
 * Bind a tier choice to the directory it applies to.
 *
 * The one place that decides what a tier means for a write: the person tier
 * carries the empty key and needs no directory, the project tier needs a root
 * to digest, and a project-tier choice with no root is not a scope at all.
 *
 * @param scopeKind - `person` or `project`.
 * @param projectRoot - the current project root, when one was resolved.
 * @returns the bound scope, or null when the project tier has no root.
 */
export function describeScope(scopeKind, projectRoot) {
	const root = typeof projectRoot === 'string' && projectRoot.trim() !== '' ? projectRoot : undefined
	if (scopeKind !== SCOPE_PROJECT) {
		return { kind: SCOPE_PERSON, key: PERSON_SCOPE_KEY, root: root }
	}
	if (root === undefined) return null
	const key = scopeKeyForPath(root)
	if (key === '') return null
	return { kind: SCOPE_PROJECT, key, root: root }
}

/**
 * Bind the tier a *directory* implies.
 *
 * The counterpart of {@link describeScope} for the caller that has no choice
 * to make: automatic ingestion is not asked which tier a turn belongs to, and
 * the only tier it can know is the one it can derive. A session inside a
 * project is a project turn; a session outside one belongs to the person.
 *
 * @param projectRoot - the project root the session is in, when there is one.
 * @returns the bound scope.
 */
export function scopeForRoot(projectRoot) {
	return describeScope(SCOPE_PROJECT, projectRoot) ?? describeScope(SCOPE_PERSON, undefined)
}

/**
 * Describe a scope for a human reading a command result.
 *
 * @param scopeKind - `person` or `project`.
 * @param scopeKey - the project bucket, ignored for the person tier.
 * @returns `person`, or `project:<key>`.
 */
export function formatScope(scopeKind, scopeKey) {
	if (scopeKind === SCOPE_PROJECT) return SCOPE_PROJECT + ':' + (scopeKey === '' ? '?' : scopeKey)
	return SCOPE_PERSON
}
