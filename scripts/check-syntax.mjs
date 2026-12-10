#!/usr/bin/env node
/**
 * Syntax-check every module the plugin ships.
 *
 * There is no linter here, but a syntax error in one of these files is a plugin
 * that fails to load, and `node --check` catches that with no dependency. The
 * browser half cannot be imported under Node (it talks to `window`), so
 * `--check` — which parses without running — is the only check it can take.
 */
import { spawnSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { runUiSpecCheck } from './check-ui-spec.mjs'
import { checkLocaleSync } from './sync-locale.mjs'

const srcFiles = readdirSync('src').filter((name) => name.endsWith('.js')).sort().map((name) => join('src', name))
const files = [
	'index.js',
	'client.js',
	...srcFiles,
	...readdirSync('scripts').filter((name) => name.endsWith('.mjs')).sort().map((name) => join('scripts', name)),
]

let failed = 0
for (const file of files) {
	const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' })
	if (result.status !== 0) {
		failed += 1
		console.error('syntax error: ' + file + '\n' + (result.stderr || ''))
	}
}

const localeStatus = checkLocaleSync()
if (!localeStatus.ok) {
	failed += 1
	console.error('locale sync error: ' + localeStatus.reason + ' (run `node scripts/sync-locale.mjs`)')
}

const uiSpecStatus = runUiSpecCheck()
if (!uiSpecStatus.ok) {
	failed += 1
	console.error('ui-spec error:\n  - ' + uiSpecStatus.failures.join('\n  - '))
}

for (const file of srcFiles) {
	if (file.endsWith('atomic-write.js')) continue
	const content = readFileSync(file, 'utf8')
	if (/\bwriteFileSync\s*\(/.test(content)) {
		failed += 1
		console.error('non-atomic writeFileSync in ' + file + ' (use src/atomic-write.js)')
	}
}

if (failed > 0) {
	console.error(failed + ' check(s) failed')
	process.exit(1)
}
console.log('lint ok: ' + files.length + ' files, locale sync, ui-spec, atomic writes')
