#!/usr/bin/env node
/**
 * Run every `test/*.test.js` through Node's test runner.
 *
 * The package script used to be `node --test test/*.test.js`, which relies on
 * the shell expanding the glob. npm runs a script through cmd.exe on Windows,
 * where `test/*.test.js` reaches Node as one literal path and no test runs —
 * while the command still exits 0. Node's own auto-discovery is not the answer
 * either: it walks the whole repository, node_modules included. This lists the
 * files itself and hands them over, so the same command works in every shell.
 */
import { spawnSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'

const files = readdirSync('test')
	.filter((name) => name.endsWith('.test.js'))
	.sort()
	.map((name) => join('test', name))

if (files.length === 0) {
	console.error('no test files found under test/')
	process.exit(1)
}

const result = spawnSync(process.execPath, ['--test', ...files], { stdio: 'inherit' })
process.exit(result.status ?? 1)
