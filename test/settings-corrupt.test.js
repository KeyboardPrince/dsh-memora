import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
	createPanelHandler,
	PANEL_ROUTE,
	PANEL_SETTINGS_FILE,
	PanelSettingsCorruptError,
	readPanelSettings,
	writePanelSettings,
} from '../src/panel.js'
import { openStore } from '../src/store.js'

function makeEnv() {
	const home = mkdtempSync(join(tmpdir(), 'dsh-mind-corrupt-'))
	mkdirSync(join(home, 'mind'), { recursive: true })
	const settingsPath = join(home, 'mind', PANEL_SETTINGS_FILE)
	const store = openStore(join(home, 'mind', 'mind.db'))
	const handler = createPanelHandler({ getStore: () => store, home })
	return {
		home,
		settingsPath,
		store,
		handler,
		cleanup: () => {
			store.close()
			rmSync(home, { recursive: true, force: true })
		},
	}
}

test('corrupt JSON throws PanelSettingsCorruptError and writePanelSettings refuses to overwrite it', () => {
	const env = makeEnv()
	try {
		writeFileSync(env.settingsPath, '{ broken json', 'utf8')
		assert.throws(() => readPanelSettings(env.home), PanelSettingsCorruptError)
		assert.throws(() => writePanelSettings({ enabled: false }, env.home), PanelSettingsCorruptError)
		assert.equal(readFileSync(env.settingsPath, 'utf8'), '{ broken json')
	} finally {
		env.cleanup()
	}
})

test('non-object JSON roots (42 / null / []) are rejected as settings_corrupt by both API and helper', async () => {
	const env = makeEnv()
	try {
		for (const bad of ['42', 'null', '[]']) {
			writeFileSync(env.settingsPath, bad, 'utf8')
			let caught = null
			try {
				readPanelSettings(env.home)
			} catch (err) {
				caught = err
			}
			assert.equal(caught?.code, 'settings_corrupt')

			const res = await env.handler(
				new Request('http://host' + PANEL_ROUTE, {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ op: 'set-enabled', enabled: false }),
				}),
			)
			const body = await res.json()
			assert.equal(body.ok, false)
			assert.equal(body.code, 'settings_corrupt')
			assert.equal(readFileSync(env.settingsPath, 'utf8'), bad)
		}
	} finally {
		env.cleanup()
	}
})

test('missing settings file returns defaults and valid writes persist cleanly', () => {
	const env = makeEnv()
	try {
		const defaults = readPanelSettings(env.home)
		assert.equal(defaults.enabled, true)
		assert.equal(defaults.rawSlim, true)

		const updated = writePanelSettings({ enabled: false, trashDays: 5 }, env.home)
		assert.equal(updated.enabled, false)
		assert.equal(updated.trashDays, 5)
	} finally {
		env.cleanup()
	}
})
