/** The two memory tiers: `person` and `project`. */

import { createHash } from 'node:crypto'
import { resolve } from 'node:path'

/** Memories that follow the person across every project. */
export const SCOPE_PERSON = 'person'

/** Memories that belong to one project directory tree. */
export const SCOPE_PROJECT = 'project'

/** Explicit cross-scope search marker. Missing scope remains a safe person-only default. */
export const SCOPE_ALL = 'all'

/** Canonical explicit all-scope selector. */
export const ALL_SCOPE = Object.freeze({ kind: SCOPE_ALL, key: '' })

/** Hex characters kept from the path digest. */
export const SCOPE_KEY_LENGTH = 12

/** The scope key a person-tier row carries: the empty string, meaning "no bucket". */
export const PERSON_SCOPE_KEY = ''

/** Fold a filesystem path into the one spelling every spelling of it shares. */
export function normalizeScopePath(path) {
	if (typeof path !== 'string' || path.trim() === '') return ''
	let normalized = resolve(path).replaceAll('\\', '/')
	// A trailing separator is dropped, but a filesystem root keeps the one that
	const isRoot = normalized === '/' || /^[A-Za-z]:\/$/.test(normalized)
	if (!isRoot && normalized.endsWith('/')) normalized = normalized.slice(0, -1)
	if (process.platform === 'win32') normalized = normalized.toLowerCase()
	return normalized
}

/** Derive the project-tier scope key for a directory. */
export function scopeKeyForPath(path) {
	const normalized = normalizeScopePath(path)
	if (normalized === '') return ''
	return createHash('sha1').update(normalized).digest('hex').slice(0, SCOPE_KEY_LENGTH)
}

/** Bind a tier choice to the directory it applies to. */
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

/** Bind the tier a *directory* implies. */
export function scopeForRoot(projectRoot) {
	return describeScope(SCOPE_PROJECT, projectRoot) ?? describeScope(SCOPE_PERSON, undefined)
}

/** Describe a scope for a human reading a command result. */
export function formatScope(scopeKind, scopeKey) {
	if (scopeKind === SCOPE_PROJECT) return SCOPE_PROJECT + ':' + (scopeKey === '' ? '?' : scopeKey)
	return SCOPE_PERSON
}
