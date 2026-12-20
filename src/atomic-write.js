/** Borrowing 5 (ticket 149): write-or-copy a file atomically. */

import { copyFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'

/** Per-process uniqueness for the sibling temporary name. */
let sequence = 0

/** The temporary path for one target. */
function temporaryPathFor(target) {
	sequence += 1
	return target + '.tmp-' + process.pid + '-' + sequence
}

/** Write `data` to `path` atomically, rethrowing any filesystem error. */
export function atomicWriteFileStrict(path, data, options) {
	const temporary = temporaryPathFor(path)
	try {
		writeFileSync(temporary, data, options)
		renameSync(temporary, path)
	} catch (error) {
		try { rmSync(temporary, { force: true }) } catch { /* best effort */ }
		throw error
	}
}

/** Write `data` to `path` atomically: a sibling temporary file, then a rename. */
export function atomicWriteFile(path, data) {
	try {
		atomicWriteFileStrict(path, data)
		return true
	} catch {
		return false
	}
}

/** Copy `from` to `to` atomically, rethrowing any filesystem error. */
export function atomicCopyFileStrict(from, to) {
	const temporary = temporaryPathFor(to)
	try {
		copyFileSync(from, temporary)
		renameSync(temporary, to)
	} catch (error) {
		try { rmSync(temporary, { force: true }) } catch { /* best effort */ }
		throw error
	}
}

/** Copy `from` to `to` atomically, with the same guarantee as {@link atomicWriteFile}: the destination is replaced in one rename, never half-copied. */
export function atomicCopyFile(from, to) {
	try {
		atomicCopyFileStrict(from, to)
		return true
	} catch {
		return false
	}
}

/** Run `write(tempPath)` to produce a sibling temporary file, then rename it onto `path`. */
export function atomicProduce(path, write) {
	const temporary = temporaryPathFor(path)
	try {
		write(temporary)
		renameSync(temporary, path)
		return true
	} catch {
		try { rmSync(temporary, { force: true }) } catch { /* best effort */ }
		return false
	}
}
