#!/usr/bin/env node
/**
 * Automated DSH Host UI Spec (Chapter 10) & Frontend Hygiene checker for `client.js`.
 *
 * Mounts `client.js` inside a minimal stub to capture the exact stylesheet injected
 * into `<head>` and checks:
 * 1. No nonexistent `--dsw-*` legacy tokens.
 * 2. Every `border-radius: 50%` / `999px` rule pairs with `corner-shape: round` (Spec 2.2).
 * 3. No `transition: all` (Spec 8 / frontend design hygiene).
 * 4. No `:focus { outline: none }` focus-ring killers (Spec 7.1).
 * 5. No `z-index` above 1100 (Spec 12).
 * 6. No native `<select>` elements in `client.js` (Spec 5.5).
 * 7. Responsive & accessibility media queries present (`prefers-reduced-motion`, `hover: none`, `pointer: coarse`).
 * 8. R2 literal colour registry: every literal colour in CSS is registered, and no registered literal is dead.
 */
import { readFileSync } from 'node:fs'

const CLIENT_PATH = 'client.js'
const source = readFileSync(CLIENT_PATH, 'utf8')

function extractMountedCss(code) {
	let loaded = null
	let capturedCss = ''
	const win = {
		__ModuleLoader__: {
			load(def) {
				loaded = def
			},
		},
	}
	const doc = {
		getElementById() {
			return null
		},
		createElement() {
			return { id: '', textContent: '', remove() {} }
		},
		head: {
			appendChild(el) {
				if (el && typeof el.textContent === 'string') capturedCss += el.textContent
			},
		},
	}
	const React = {
		createElement() {
			return {}
		},
		memo(c) {
			return c
		},
		useState() {},
		useEffect() {},
		useRef() {},
		useMemo(fn) {
			return fn()
		},
		useCallback(fn) {
			return fn
		},
	}
	new Function('window', 'document', 'fetch', 'setTimeout', code)(
		win,
		doc,
		() => Promise.reject(new Error('no fetch in lint')),
		() => 0,
	)
	if (!loaded || typeof loaded.factory !== 'function') {
		throw new Error('client.js did not register a module factory')
	}
	const plugin = loaded.factory((name) => {
		if (name === 'react') return React
		throw new Error('unexpected require: ' + name)
	})
	plugin.apply({
		effect(fn) {
			fn()
		},
		locale: { register() {}, bind() { return (k) => k } },
		slots: { inject(_n, fn) { return fn() }, register() { return () => {} } },
		inject() {},
	})
	return capturedCss
}

function splitCssRuleBlocks(css) {
	// Collect leaf declaration blocks (`selector { prop: val; ... }`), skipping @keyframes / @media wrappers.
	const blocks = []
	let i = 0
	const len = css.length
	while (i < len) {
		const open = css.indexOf('{', i)
		if (open < 0) break
		const header = css.slice(i, open).trim()
		if (header.startsWith('@media') || header.startsWith('@supports') || header.startsWith('@keyframes')) {
			i = open + 1
			continue
		}
		const close = css.indexOf('}', open + 1)
		if (close < 0) break
		blocks.push({ selector: header, body: css.slice(open + 1, close) })
		i = close + 1
	}
	return blocks
}

function normalizeColor(c) {
	return c.toLowerCase().replace(/\s+/g, '')
}

function extractColorLiterals(text) {
	const found = new Set()
	const re = /#[0-9a-fA-F]{3,8}\b|rgba?\([^)]+\)/g
	let m
	while ((m = re.exec(text)) !== null) {
		found.add(normalizeColor(m[0]))
	}
	return found
}

export function runUiSpecCheck() {
	const css = extractMountedCss(source)
	const failures = []

	// 1. No nonexistent legacy host variables
	const bannedTokens = [
		'--dsw-surface',
		'--dsw-surface-raised',
		'--dsw-surface-sunken',
		'--dsw-text',
		'--dsw-text-secondary',
		'--dsw-text-tertiary',
		'--dsw-border',
		'--dsw-border-strong',
		'--dsw-danger',
		'--dsw-accent',
	]
	for (const tok of bannedTokens) {
		if (css.includes(tok + ')') || css.includes(tok + ',') || css.includes(tok + ';')) {
			failures.push('nonexistent host token referenced: ' + tok)
		}
	}

	// 2. Every border-radius: 50% or 999px must pair with corner-shape: round
	const blocks = splitCssRuleBlocks(css)
	for (const block of blocks) {
		const hasRoundRadius = /border-radius\s*:\s*(?:50%|999px|var\(--dsh-plugin-radius-pill)/i.test(block.body)
		if (hasRoundRadius && !/corner-shape\s*:\s*round/i.test(block.body)) {
			failures.push('missing `corner-shape: round` for 50%/999px radius in selector: ' + block.selector)
		}
	}

	// 3. No `transition: all`
	if (/transition\s*:\s*all\b/i.test(css)) {
		failures.push('forbidden `transition: all` found in CSS')
	}

	// 4. No `:focus { outline: none }` killer (allow `:focus:not(:focus-visible)` or modal container `.soul-modal:focus`)
	for (const block of blocks) {
		if (/:focus(?!-visible)\b/.test(block.selector) && !/\.soul-modal\b|\.soul-cmdk\b/.test(block.selector)) {
			if (/outline\s*:\s*(?:none|0)\b/i.test(block.body)) {
				failures.push('focus ring stripped on `:focus` in selector: ' + block.selector)
			}
		}
	}

	// 5. No z-index > 1100
	const zRe = /z-index\s*:\s*(\d+)/gi
	let zm
	while ((zm = zRe.exec(css)) !== null) {
		if (Number(zm[1]) > 1100) {
			failures.push('z-index exceeds host cap 1100: ' + zm[0])
		}
	}

	// 6. No native `<select>` elements
	if (/\bh\(\s*['"]select['"]/.test(source) || /createElement\(\s*['"]select['"]/.test(source)) {
		failures.push('native `<select>` element forbidden by DSH UI Spec 5.5')
	}

	// 7. Required accessibility & pointer media queries
	for (const mq of ['prefers-reduced-motion', 'hover:none', 'pointer:coarse']) {
		const re = new RegExp(mq.replace(':', '\\s*:\\s*'), 'i')
		if (!re.test(css)) {
			failures.push('missing required media query: @media (' + mq + ')')
		}
	}

	// 8. R2 bidirectional colour literal registry check (marked with `/* R2-REGISTRY-START */ ... /* R2-REGISTRY-END */`)
	const regMatch = /\/\* R2-REGISTRY-START \*\/([\s\S]*?)\/\* R2-REGISTRY-END \*\//.exec(source)
	if (!regMatch) {
		failures.push('missing /* R2-REGISTRY-START */ ... /* R2-REGISTRY-END */ literal colour registry block')
	} else {
		const registered = extractColorLiterals(regMatch[1])
		const used = extractColorLiterals(css)
		for (const color of used) {
			if (!registered.has(color)) failures.push('R2 unregistered literal colour in CSS: ' + color)
		}
		for (const color of registered) {
			if (!used.has(color)) failures.push('R2 unused literal colour in registry: ' + color)
		}
	}

	return {
		ok: failures.length === 0,
		cssBytes: Buffer.byteLength(css, 'utf8'),
		ruleCount: blocks.length,
		failures,
	}
}

if (import.meta.url === new URL(process.argv[1], 'file://').href || process.argv[1]?.endsWith('check-ui-spec.mjs')) {
	const result = runUiSpecCheck()
	if (!result.ok) {
		console.error('ui-spec check failed (' + result.failures.length + ' issue(s)):')
		for (const f of result.failures) console.error('  - ' + f)
		process.exit(1)
	}
	console.log('ui-spec ok: ' + result.ruleCount + ' CSS rules, ' + result.cssBytes + ' bytes, 0 violations')
}
