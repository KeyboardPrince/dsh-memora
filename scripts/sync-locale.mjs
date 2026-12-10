#!/usr/bin/env node
/**
 * Keep `client.js` inline `ZH` / `EN` dictionaries in sync with `locale/*.json`.
 *
 * `locale/zh.json` and `locale/en.json` are the single source of truth; the
 * browser bundle cannot read package JSON files at runtime, so `client.js`
 * carries one-line JSON literals `var ZH = ...` and `var EN = ...`.
 *
 * Usage:
 *   node scripts/sync-locale.mjs          # rewrite var ZH / var EN in client.js
 *   node scripts/sync-locale.mjs --check  # exit 1 if client.js has drifted
 */
import { readFileSync, writeFileSync } from 'node:fs'

const CLIENT_PATH = 'client.js'
const ZH_PATH = 'locale/zh.json'
const EN_PATH = 'locale/en.json'

function loadMessages(path) {
	const parsed = JSON.parse(readFileSync(path, 'utf8'))
	if (!parsed || typeof parsed.messages !== 'object' || Array.isArray(parsed.messages)) {
		throw new Error(path + ' must contain a top-level "messages" object')
	}
	return parsed.messages
}

export function checkLocaleSync() {
	const zhMessages = loadMessages(ZH_PATH)
	const enMessages = loadMessages(EN_PATH)
	const client = readFileSync(CLIENT_PATH, 'utf8')
	const lines = client.split(/\r?\n/)
	const zhLine = lines.find((l) => l.trim().startsWith('var ZH = '))
	const enLine = lines.find((l) => l.trim().startsWith('var EN = '))
	if (!zhLine || !enLine) {
		return { ok: false, reason: 'client.js is missing single-line var ZH = or var EN =' }
	}
	const zhInline = JSON.parse(zhLine.trim().replace(/^var ZH = /, ''))
	const enInline = JSON.parse(enLine.trim().replace(/^var EN = /, ''))

	const diffs = []
	for (const [label, expected, actual] of [
		['zh', zhMessages, zhInline],
		['en', enMessages, enInline],
	]) {
		const missing = Object.keys(expected).filter((k) => !(k in actual))
		const extra = Object.keys(actual).filter((k) => !(k in expected))
		const changed = Object.keys(expected).filter((k) => (k in actual) && actual[k] !== expected[k])
		if (missing.length || extra.length || changed.length) {
			diffs.push(`${label}: missing=${missing.length} extra=${extra.length} changed=${changed.length}`)
		}
	}
	if (/Object\.assign\(\s*(ZH|EN)\s*,/.test(client)) {
		diffs.push('client.js still contains Object.assign(ZH/EN, ...) patches')
	}
	return diffs.length === 0 ? { ok: true } : { ok: false, reason: diffs.join('; ') }
}

if (import.meta.url === new URL(process.argv[1], 'file://').href || process.argv[1]?.endsWith('sync-locale.mjs')) {
	const checkOnly = process.argv.includes('--check')
	if (checkOnly) {
		const res = checkLocaleSync()
		if (!res.ok) {
			console.error('locale drift: ' + res.reason)
			process.exit(1)
		}
		console.log('locale sync ok')
	} else {
		const zhMessages = loadMessages(ZH_PATH)
		const enMessages = loadMessages(EN_PATH)
		const client = readFileSync(CLIENT_PATH, 'utf8')
		const eol = client.includes('\r\n') ? '\r\n' : '\n'
		const lines = client.split(/\r?\n/)
		const out = []
		let skippingPatch = false
		for (let i = 0; i < lines.length; i += 1) {
			const line = lines[i]
			const trimmed = line.trim()
			if (trimmed.startsWith('var ZH = ')) {
				out.push('    var ZH = ' + JSON.stringify(zhMessages))
				continue
			}
			if (trimmed.startsWith('var EN = ')) {
				out.push('    var EN = ' + JSON.stringify(enMessages))
				continue
			}
			if (/^Object\.assign\(\s*(ZH|EN)\s*,\s*\{$/.test(trimmed)) {
				skippingPatch = true
				continue
			}
			if (skippingPatch) {
				if (trimmed === '})') skippingPatch = false
				continue
			}
			out.push(line)
		}
		writeFileSync(CLIENT_PATH, out.join(eol), 'utf8')
		console.log('synced client.js ZH/EN from locale/*.json')
	}
}
