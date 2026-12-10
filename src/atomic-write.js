/**
 * Borrowing 5 (ticket 149): write-or-copy a file atomically.
 *
 * The pattern writeTrustFile() already proved for trusted.json: the bytes land
 * in a sibling temporary file, and the rename to the real name is the single
 * moment the file becomes visible. A crash mid-write leaves the previous file
 * untouched and only the temporary file behind, which the next run removes.
 *
 * The temporary name is unique per call (pid + monotonic counter), so two
 * writers in one directory never share one. The rename is same-directory, so
 * it is atomic on the same volume on both Windows and POSIX.
 *
 * @module @local/dsh-soul/atomic-write
 */

import { copyFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'

/** Per-process uniqueness for the sibling temporary name. */
let sequence = 0

/**
 * The temporary path for one target.
 *
 * @param target - the final file path.
 * @returns the sibling temporary path.
 */
function temporaryPathFor(target) {
	sequence += 1
	return target + '.tmp-' + process.pid + '-' + sequence
}

/**
 * Write `data` to `path` atomically, rethrowing any filesystem error.
 *
 * Same sibling-temporary-file + rename guarantee as {@link atomicWriteFile},
 * for callers that handle or propagate write errors themselves.
 *
 * @param path - the final file path.
 * @param data - the contents (string or Buffer).
 * @param options - optional `writeFileSync` encoding/options.
 */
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

/**
 * Write `data` to `path` atomically: a sibling temporary file, then a rename.
 *
 * On any failure the previous file at `path` is untouched and the temporary
 * file is removed. Returns whether the write completed.
 *
 * @param path - the final file path.
 * @param data - the contents (string or Buffer).
 * @returns whether the file was replaced.
 */
export function atomicWriteFile(path, data) {
	try {
		atomicWriteFileStrict(path, data)
		return true
	} catch {
		return false
	}
}

/**
 * Copy `from` to `to` atomically, rethrowing any filesystem error.
 *
 * @param from - the source file path.
 * @param to - the destination file path.
 */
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

/**
 * Copy `from` to `to` atomically, with the same guarantee as
 * {@link atomicWriteFile}: the destination is replaced in one rename, never
 * half-copied. Used for the database backups, where a half-copied SQLite file
 * would open and lie.
 *
 * @param from - the source file path.
 * @param to - the destination file path.
 * @returns whether the copy completed.
 */
export function atomicCopyFile(from, to) {
	try {
		atomicCopyFileStrict(from, to)
		return true
	} catch {
		return false
	}
}

/**
 * Run `write(tempPath)` to produce a sibling temporary file, then rename it
 * onto `path`. For writes that are not a single buffer — VACUUM INTO writes a
 * whole database to a path — this keeps the same guarantee without going
 * through memory.
 *
 * @param path - the final file path.
 * @param write - `(tempPath) => void`; throws abort the replacement.
 * @returns whether the replacement completed.
 */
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
