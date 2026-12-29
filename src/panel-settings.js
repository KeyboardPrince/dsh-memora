/** Panel settings: `$DSH_HOME/mind/panel-settings.json`. */

import { mkdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

import { atomicWriteFileStrict } from './atomic-write.js'
import { resolveMindDir } from './identity.js'
import { normalizeRecallPreset } from './recall-presets.js'
import { DEFAULT_RAW_KEEP_DAYS, normalizeRawKeepDays } from './raw-keep.js'
import { DEFAULT_EMBED_PROFILE_KEY, normalizeEmbedModelPreset } from './embed-protocol.js'

/** File under `mind/` holding panel-wide settings. */
export const PANEL_SETTINGS_FILE = 'panel-settings.json'
export class PanelSettingsCorruptError extends Error {
	constructor(filePath, reason) {
		super('panel settings unreadable at ' + filePath + ': ' + reason)
		this.name = 'PanelSettingsCorruptError'
		this.code = 'settings_corrupt'
		this.path = filePath
		this.reason = reason
	}
}

function resolveHomeArg(homeOrOptions) {
	if (typeof homeOrOptions === 'string') return homeOrOptions
	if (homeOrOptions && typeof homeOrOptions === 'object' && typeof homeOrOptions.home === 'string') {
		return homeOrOptions.home
	}
	return undefined
}

function readSettingsFile(filePath) {
	let raw
	try {
		raw = readFileSync(filePath, 'utf8')
	} catch (error) {
		if (error?.code === 'ENOENT') return null
		throw new PanelSettingsCorruptError(filePath, error?.code || 'read_failed')
	}
	let parsed
	try {
		parsed = JSON.parse(raw)
	} catch {
		throw new PanelSettingsCorruptError(filePath, 'invalid_json')
	}
	if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
		throw new PanelSettingsCorruptError(filePath, 'not_an_object')
	}
	return parsed
}

const SETTINGS_CACHE_TTL_MS = 1000
const settingsCache = new Map()
let settingsGeneration = 0
const MAX_RECALL_MUTES = 200
const MAX_RECALL_MUTE_CHARS = 240
const MAX_DREAM_MODEL_CHARS = 200
const MAX_DREAM_EFFORT_CHARS = 32

function normalizeDreamModel(value) {
	if (typeof value !== 'string') return null
	const trimmed = value.trim()
	if (trimmed === '' || trimmed.length > MAX_DREAM_MODEL_CHARS || !trimmed.includes('/')) return null
	const slash = trimmed.indexOf('/')
	if (slash <= 0 || slash === trimmed.length - 1) return null
	return trimmed
}

function normalizeDreamEffort(value) {
	if (typeof value !== 'string') return ''
	const trimmed = value.trim()
	if (trimmed.length > MAX_DREAM_EFFORT_CHARS) return ''
	return trimmed
}

function normalizeRecallMutedRefs(value) {
	if (!Array.isArray(value)) return []
	const out = []
	const seen = new Set()
	for (const item of value) {
		if (typeof item !== 'string') continue
		const ref = item.trim()
		if (ref === '' || ref.length > MAX_RECALL_MUTE_CHARS || seen.has(ref)) continue
		seen.add(ref)
		out.push(ref)
		if (out.length >= MAX_RECALL_MUTES) break
	}
	return out
}

function normalizePanelSettings(parsed) {
	const enabled = parsed === null ? true : parsed.enabled !== false
	const autoRecord = parsed === null ? true : parsed.autoRecord !== false
	const rawSlim = parsed === null ? true : parsed.rawSlim !== false
	// Legacy profiles had separate archive and housekeeping switches. Both now map
	// to one user-facing auto-maintenance switch; either old off value stays off.
	const autoConsolidate =
		parsed === null
			? true
			: parsed.autoConsolidate !== false && parsed.idleMaintenance !== false
	const proactiveRecall = parsed === null ? true : parsed.proactiveRecall !== false
	const proactiveRerankEnabled = parsed === null ? true : parsed.proactiveRerankEnabled !== false
	const rawKeepDays = parsed === null ? DEFAULT_RAW_KEEP_DAYS : normalizeRawKeepDays(parsed.rawKeepDays)
	const trashDays =
		parsed !== null && Number.isInteger(parsed.trashDays) && parsed.trashDays >= 0 ? parsed.trashDays : 30
	const recallPreset = normalizeRecallPreset(parsed?.recallPreset)
	const recallMutedRefs = normalizeRecallMutedRefs(parsed?.recallMutedRefs)
	const dreamModel = parsed === null ? null : normalizeDreamModel(parsed.dreamModel)
	const dreamEffort = parsed === null ? '' : normalizeDreamEffort(parsed.dreamEffort)
	const autoDream = parsed !== null && parsed.autoDream === true
	const embedModelPreset = parsed === null ? DEFAULT_EMBED_PROFILE_KEY : normalizeEmbedModelPreset(parsed.embedModelPreset)
	const out = {
		enabled,
		autoRecord,
		rawSlim,
		rawKeepDays,
		trashDays,
		autoConsolidate,
		idleMaintenance: autoConsolidate,
		proactiveRecall,
		proactiveRerankEnabled,
		recallPreset,
		recallMutedRefs,
		dreamModel,
		dreamEffort,
		autoDream,
		embedModelPreset,
	}
	if (parsed !== null && Number.isInteger(parsed.aiSlimDays) && parsed.aiSlimDays >= 1) {
		out.aiSlimDays = parsed.aiSlimDays
	}
	return out
}

function statStamp(filePath) {
	try {
		const info = statSync(filePath, { bigint: true })
		return info.isFile() ? info.mtimeNs + ':' + info.ctimeNs + ':' + info.size : 'NOTFILE'
	} catch (error) {
		if (error?.code === 'ENOENT') return 'ENOENT'
		return null
	}
}

/**
 * Clear the in-memory panel settings cache (used by tests or explicit reloads).
 */
export function resetPanelSettingsCache() {
	settingsCache.clear()
	settingsGeneration += 1
}

/** Read panel settings from `$DSH_HOME/mind/panel-settings.json`. */
export function readPanelSettings(homeOrOptions) {
	const home = resolveHomeArg(homeOrOptions)
	const filePath = join(resolveMindDir(home), PANEL_SETTINGS_FILE)
	const stamp = statStamp(filePath)
	const cached = settingsCache.get(filePath)
	if (stamp !== null && cached !== undefined && cached.stamp === stamp) {
		cached.checkedAt = Date.now()
		cached.generation = settingsGeneration
		return { ...cached.settings }
	}
	const parsed = readSettingsFile(filePath)
	const settings = normalizePanelSettings(parsed)
	if (stamp !== null) {
		settingsCache.set(filePath, {
			stamp,
			settings,
			checkedAt: Date.now(),
			generation: settingsGeneration,
		})
	}
	return { ...settings }
}

/** Hot-path cached settings reader for high-frequency hooks (`session/event`). */
export function readPanelSettingsCached(homeOrOptions, options = {}) {
	const maxAgeMs = Number.isFinite(options.maxAgeMs) ? options.maxAgeMs : SETTINGS_CACHE_TTL_MS
	const home = resolveHomeArg(homeOrOptions)
	const filePath = join(resolveMindDir(home), PANEL_SETTINGS_FILE)
	const cached = settingsCache.get(filePath)
	if (
		cached !== undefined &&
		cached.generation === settingsGeneration &&
		Date.now() - cached.checkedAt < maxAgeMs
	) {
		return { ...cached.settings }
	}
	return readPanelSettings(home)
}

/**
 * Update panel settings atomically. Fail-closed when existing file is corrupt.
 */
export function writePanelSettings(patch, homeOrOptions) {
	const home = resolveHomeArg(homeOrOptions)
	const dir = resolveMindDir(home)
	const filePath = join(dir, PANEL_SETTINGS_FILE)
	const current = readSettingsFile(filePath) ?? {}
	const next = { ...current }
	if (typeof patch?.enabled === 'boolean') next.enabled = patch.enabled
	if (typeof patch?.autoRecord === 'boolean') next.autoRecord = patch.autoRecord
	if (typeof patch?.rawSlim === 'boolean') next.rawSlim = patch.rawSlim
	if (typeof patch?.autoConsolidate === 'boolean') {
		next.autoConsolidate = patch.autoConsolidate
		next.idleMaintenance = patch.autoConsolidate
	}
	if (typeof patch?.proactiveRecall === 'boolean') next.proactiveRecall = patch.proactiveRecall
	if (typeof patch?.proactiveRerankEnabled === 'boolean') next.proactiveRerankEnabled = patch.proactiveRerankEnabled
	if (typeof patch?.idleMaintenance === 'boolean') {
		next.idleMaintenance = patch.idleMaintenance
		next.autoConsolidate = patch.idleMaintenance
	}
	if (patch?.recallPreset !== undefined) next.recallPreset = normalizeRecallPreset(patch.recallPreset)
	if (patch?.recallMutedRefs !== undefined) next.recallMutedRefs = normalizeRecallMutedRefs(patch.recallMutedRefs)
	if (patch?.dreamModel !== undefined) {
		next.dreamModel = patch.dreamModel === null ? null : normalizeDreamModel(patch.dreamModel)
	}
	if (patch?.dreamEffort !== undefined) {
		next.dreamEffort = normalizeDreamEffort(patch.dreamEffort)
	}
	if (typeof patch?.autoDream === 'boolean') {
		next.autoDream = patch.autoDream
	}
	if (patch?.embedModelPreset !== undefined) {
		next.embedModelPreset = normalizeEmbedModelPreset(patch.embedModelPreset)
	}
	if (patch?.aiSlimDays !== undefined) {
		const n = Math.floor(Number(patch.aiSlimDays))
		if (Number.isFinite(n) && n >= 1) next.aiSlimDays = n
	}
	if (patch?.rawKeepDays !== undefined) next.rawKeepDays = normalizeRawKeepDays(patch.rawKeepDays)
	if (Number.isInteger(patch?.trashDays) && patch.trashDays >= 0) next.trashDays = patch.trashDays
	mkdirSync(dir, { recursive: true })
	atomicWriteFileStrict(filePath, JSON.stringify(next, null, 2) + '\n')
	settingsCache.delete(filePath)
	settingsGeneration += 1
	return readPanelSettings(home)
}
