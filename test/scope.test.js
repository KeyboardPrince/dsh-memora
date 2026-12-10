/**
 * Tests for the tier vocabulary.
 *
 * The seam is two pure functions, so nothing here touches a database or a
 * harness. What matters is that one directory has exactly one scope key, and
 * that the person tier's key is empty rather than absent.
 */
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { test } from 'node:test'

import {
	PERSON_SCOPE_KEY,
	SCOPE_KEY_LENGTH,
	SCOPE_PERSON,
	SCOPE_PROJECT,
	describeScope,
	formatScope,
	normalizeScopePath,
	scopeForRoot,
	scopeKeyForPath,
} from '../src/scope.js'

test('a directory with no project root is the person tier, not an error', () => {
	// Automatic ingestion is never asked which tier a turn belongs to, so the
	// derivation has to answer for both cases — including the one where the
	// `describeScope` a caller would use comes back null.
	const root = 'C:\\Repo\\dsh-soul'
	assert.deepEqual(scopeForRoot(root), {
		kind: SCOPE_PROJECT,
		key: scopeKeyForPath(root),
		root,
	})
	for (const missing of [undefined, '', null]) {
		assert.deepEqual(scopeForRoot(missing), { kind: SCOPE_PERSON, key: PERSON_SCOPE_KEY, root: undefined })
	}
})

/** Whether the running platform folds path case, as this module does. */
const caseInsensitive = process.platform === 'win32'

test('the two tiers and the person key are the spec\'s strings', () => {
	assert.equal(SCOPE_PERSON, 'person')
	assert.equal(SCOPE_PROJECT, 'project')
	assert.equal(PERSON_SCOPE_KEY, '')
})

test('normalization unifies separators and drops a trailing one', () => {
	if (process.platform === 'win32') {
		const normalized = normalizeScopePath('C:\\Repo\\app\\')
		assert.match(normalized, /^[a-z]:\/repo\/app$/)
		assert.equal(normalized.endsWith('/'), false)
		// A filesystem root keeps its separator; everything else loses it.
		const expectedDriveRoot = resolve('/').replaceAll('\\', '/').toLowerCase()
		assert.equal(normalizeScopePath('/'), expectedDriveRoot)
		assert.equal(normalizeScopePath('C:\\'), 'c:/')
	} else {
		const normalized = normalizeScopePath('/Repo/app/')
		assert.equal(normalized, '/Repo/app')
		assert.equal(normalized.endsWith('/'), false)
		assert.equal(normalizeScopePath('/'), '/')
	}
})

test('normalization keeps case only where the filesystem does', () => {
	const upper = normalizeScopePath(process.platform === 'win32' ? 'C:\\Repo\\App' : '/Repo/App')
	if (caseInsensitive) assert.equal(upper, 'c:/repo/app')
	else assert.equal(upper, '/Repo/App')
})

test('normalization answers an empty string for unusable input', () => {
	for (const value of ['', '   ', null, undefined, 42]) {
		assert.equal(normalizeScopePath(value), '')
	}
})

test('a scope key is 12 lowercase hex characters', () => {
	const key = scopeKeyForPath('C:\\Repo\\app')
	assert.match(key, /^[0-9a-f]{12}$/)
	assert.equal(key.length, SCOPE_KEY_LENGTH)
})

test('the same directory always digests to the same key', () => {
	if (process.platform === 'win32') {
		const first = scopeKeyForPath('C:\\Repo\\app')
		assert.equal(scopeKeyForPath('C:\\Repo\\app'), first)
		assert.equal(scopeKeyForPath('C:\\Repo\\app\\'), first)
		assert.equal(scopeKeyForPath('C:\\Repo\\app\\.\\'), first)
	} else {
		const first = scopeKeyForPath('/Repo/app')
		assert.equal(scopeKeyForPath('/Repo/app'), first)
		assert.equal(scopeKeyForPath('/Repo/app/'), first)
		assert.equal(scopeKeyForPath('/Repo/app/./'), first)
	}
})

test('case folds into one bucket only on a case-insensitive platform', () => {
	const lower = scopeKeyForPath(process.platform === 'win32' ? 'c:\\repo\\app' : '/repo/app')
	const upper = scopeKeyForPath(process.platform === 'win32' ? 'C:\\Repo\\App' : '/Repo/App')
	if (caseInsensitive) assert.equal(lower, upper)
	else assert.notEqual(lower, upper)
})

test('different directories get different keys', () => {
	assert.notEqual(scopeKeyForPath('C:\\Repo\\a'), scopeKeyForPath('C:\\Repo\\b'))
	// Over the whole path, not the basename: two projects may share a leaf name.
	assert.notEqual(scopeKeyForPath('C:\\one\\app'), scopeKeyForPath('C:\\two\\app'))
})

test('an unusable path yields no key at all', () => {
	assert.equal(scopeKeyForPath(''), '')
	assert.equal(scopeKeyForPath(undefined), '')
})

test('binding a tier to a directory gives its key, or nothing', () => {
	const root = 'C:\\Repo\\app'
	assert.deepEqual(describeScope(SCOPE_PERSON, root), {
		kind: SCOPE_PERSON,
		key: PERSON_SCOPE_KEY,
		root,
	})
	assert.deepEqual(describeScope(SCOPE_PROJECT, root), {
		kind: SCOPE_PROJECT,
		key: scopeKeyForPath(root),
		root,
	})
	// A project tier with no directory is not a scope, and the caller has to say so.
	for (const missing of [undefined, null, 42]) {
		assert.equal(describeScope(SCOPE_PROJECT, missing), null)
		assert.deepEqual(describeScope(SCOPE_PERSON, missing), {
			kind: SCOPE_PERSON,
			key: PERSON_SCOPE_KEY,
			root: undefined,
		})
	}
})

test('a scope renders as its tier, and the project tier shows its bucket', () => {
	assert.equal(formatScope(SCOPE_PERSON, ''), 'person')
	assert.equal(formatScope(SCOPE_PROJECT, 'abcdef123456'), 'project:abcdef123456')
	assert.equal(formatScope(SCOPE_PROJECT, ''), 'project:?')
	assert.equal(formatScope('something-else', 'x'), 'person')
})
