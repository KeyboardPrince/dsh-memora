/**
 * Borrowing 5 (ticket 149): the atomic-write helpers' contract tests.
 *
 * The guarantee is narrow and testable: a successful call replaces the file in
 * one rename, and a failed call leaves the previous file's bytes exactly as
 * they were — with no temporary file left behind.
 */
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

import { atomicCopyFile, atomicCopyFileStrict, atomicProduce, atomicWriteFile, atomicWriteFileStrict } from '../src/atomic-write.js'
import { useTemporaryDir } from './helpers.js'

test('atomicWriteFile writes the contents and leaves no temporary file', () => {
	const home = useTemporaryDir('dsh-soul-atomic-')
	const target = join(home, 'x.txt')
	assert.equal(atomicWriteFile(target, '第一版'), true)
	assert.equal(readFileSync(target, 'utf8'), '第一版')
	assert.equal(atomicWriteFile(target, '第二版'), true)
	assert.equal(readFileSync(target, 'utf8'), '第二版')
	assert.deepEqual(readdirSync(home), ['x.txt'], 'no .tmp-* sibling is left behind')
})

test('atomicWriteFile failure keeps the previous file and removes the temporary one', () => {
	const home = useTemporaryDir('dsh-soul-atomic-')
	const target = join(home, 'x.txt')
	writeFileSync(target, '旧内容', 'utf8')
	// The parent directory is replaced by a *file*, so the write of the sibling
	// temporary file fails: the target's directory no longer exists as one.
	const blocker = join(home, 'blocked')
	writeFileSync(blocker, 'x', 'utf8')
	const nested = join(blocker, 'nested', 'x.txt')
	assert.equal(atomicWriteFile(nested, '写不进'), false)
	assert.equal(readFileSync(target, 'utf8'), '旧内容', 'the untouched file is untouched')
	assert.deepEqual(readdirSync(home).sort(), ['blocked', 'x.txt'])
})

test('atomicCopyFile copies and is atomic on failure', () => {
	const home = useTemporaryDir('dsh-soul-atomic-')
	const source = join(home, 'src.txt')
	const target = join(home, 'dst.txt')
	writeFileSync(source, '源内容', 'utf8')
	assert.equal(atomicCopyFile(source, target), true)
	assert.equal(readFileSync(target, 'utf8'), '源内容')
	assert.deepEqual(readdirSync(home).sort(), ['dst.txt', 'src.txt'])
	assert.equal(atomicCopyFile(join(home, '不存在'), target), false)
	assert.equal(readFileSync(target, 'utf8'), '源内容', 'a missing source never truncates the destination')
	assert.deepEqual(readdirSync(home).sort(), ['dst.txt', 'src.txt'])
})

test('atomicProduce runs the writer against a sibling path and renames on success', () => {
	const home = useTemporaryDir('dsh-soul-atomic-')
	const target = join(home, 'x.txt')
	let seen = null
	assert.equal(atomicProduce(target, (temp) => {
		seen = temp
		assert.ok(temp !== target, 'the writer gets a sibling temporary path')
		writeFileSync(temp, '产物', 'utf8')
	}), true)
	assert.ok(seen.includes('.tmp-'), 'the temporary path is marked')
	assert.equal(readFileSync(target, 'utf8'), '产物')
	assert.deepEqual(readdirSync(home), ['x.txt'])
})

test('atomicProduce failure keeps the previous file and cleans the temporary one', () => {
	const home = useTemporaryDir('dsh-soul-atomic-')
	const target = join(home, 'x.txt')
	writeFileSync(target, '旧内容', 'utf8')
	assert.equal(atomicProduce(target, (temp) => {
		writeFileSync(temp, '半截', 'utf8')
		throw new Error('写炸了')
	}), false)
	assert.equal(readFileSync(target, 'utf8'), '旧内容')
	assert.deepEqual(readdirSync(home), ['x.txt'], 'the failed temporary is removed')
})

test('atomicWriteFileStrict and atomicCopyFileStrict write atomically and rethrow on error', () => {
	const home = useTemporaryDir('dsh-soul-atomic-strict-')
	const target = join(home, 's.txt')
	atomicWriteFileStrict(target, '严格写入', 'utf8')
	assert.equal(readFileSync(target, 'utf8'), '严格写入')

	const blocker = join(home, 'blocker')
	writeFileSync(blocker, 'x', 'utf8')
	assert.throws(() => atomicWriteFileStrict(join(blocker, 'nested', 's.txt'), 'fail', 'utf8'))
	assert.throws(() => atomicCopyFileStrict(join(home, 'missing.txt'), target))
	assert.equal(readFileSync(target, 'utf8'), '严格写入')
	assert.deepEqual(readdirSync(home).sort(), ['blocker', 's.txt'])
})
