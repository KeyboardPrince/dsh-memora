/**
 * Read-only parsers for the files legacy `dsh-soul` left under `$DSH_HOME/mind/`.
 *
 * Nothing here writes: these five readers exist only so `ensureMuseFiles` can
 * carry a legacy install's persona card, quick settings, 全体记忆 note and
 * workspace-name map into the Markdown layout on its one-time migration pass.
 * The panel no longer edits any of these files, so the write halves are gone.
 *
 * Every reader tolerates a missing, unreadable or malformed file — a legacy
 * home that cannot be parsed must still migrate, never throw.
 *
 * @module dsh-mind/legacy-migrate
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { resolveMindDir } from './identity.js'

/** File holding the legacy 全体记忆 note. */
const GLOBAL_NOTE_FILE = 'global-note.json'

/** File mapping a project scope key back to the directory it came from. */
export const WORKSPACES_FILE = 'workspaces.json'

/** File holding the legacy quick-settings card. */
const QUICK_FILE_NAME = 'quick.json'

/** File holding every legacy persona set and the active id. */
const PERSONAS_FILE_NAME = 'personas.json'

/** How many personality traits a legacy card carried. */
const MAX_TRAITS = 3

/** Longest persona name a legacy book kept. */
const MAX_PERSONA_NAME = 40

/** A heading line whose text names the instruction section. */
const INSTRUCTION_HEADING_RE = /^#{1,6}[ \t]+.*(?:红线|指令|优先级).*$/

/** A string field, defaulting to the empty string. */
function text(value) {
	return typeof value === 'string' ? value : ''
}

/** Parsed JSON, or null when the file is absent or not JSON. */
function readJson(path) {
	try {
		return JSON.parse(readFileSync(path, 'utf8'))
	} catch {
		return null
	}
}

/** The four quick-settings fields, every one of the right shape. */
function normalizeQuick(value) {
	const fields = value !== null && typeof value === 'object' ? value : {}
	const clean = (input) => (typeof input === 'string' ? input.trim() : '')
	const traits = Array.isArray(fields.traits)
		? fields.traits
			.filter((trait) => typeof trait === 'string' && trait.trim() !== '')
			.map((trait) => trait.trim())
			.slice(0, MAX_TRAITS)
		: []
	return {
		callYou: clean(fields.callYou),
		itsName: clean(fields.itsName),
		style: clean(fields.style),
		traits,
	}
}

/**
 * Read the legacy 全体记忆 note.
 *
 * @param home - the harness home, or null for the default.
 * @returns `{ text, updatedAt, edited }`; the empty note when nothing is written.
 */
export function readGlobalNote(home) {
	const parsed = readJson(join(resolveMindDir(home), GLOBAL_NOTE_FILE))
	if (parsed === null || typeof parsed !== 'object') return { text: '', updatedAt: null, edited: false }
	const body = text(parsed.text)
	return {
		text: body,
		updatedAt: Number.isFinite(parsed.updatedAt) ? parsed.updatedAt : null,
		edited: parsed.edited === true || (parsed.edited === undefined && body !== ''),
	}
}

/**
 * Read the legacy workspace-key → directory map.
 *
 * @param home - the harness home, or null for the default.
 * @returns a Map from scope key to `{ name, rootPath, updatedAt, fromHost }`.
 */
export function readWorkspaceNames(home) {
	const out = new Map()
	const parsed = readJson(join(resolveMindDir(home), WORKSPACES_FILE))
	const rows = parsed !== null && typeof parsed === 'object' && Array.isArray(parsed.workspaces) ? parsed.workspaces : []
	for (const row of rows) {
		if (row === null || typeof row !== 'object') continue
		const key = text(row.key)
		if (key === '') continue
		out.set(key, {
			name: text(row.name),
			rootPath: text(row.rootPath),
			updatedAt: Number.isFinite(row.updatedAt) ? row.updatedAt : 0,
			fromHost: row.fromHost === true,
		})
	}
	return out
}

/**
 * Read the legacy quick-settings card.
 *
 * @param home - the harness home, or null for the default.
 * @returns the normalized card, or the empty one.
 */
export function readQuickSettings(home) {
	return normalizeQuick(readJson(join(resolveMindDir(home), QUICK_FILE_NAME)))
}

/**
 * Split a legacy identity file into persona and instruction.
 *
 * The first heading mentioning 红线 / 指令 / 优先级 opens the instruction
 * section; everything before it is persona, and the heading line itself is
 * handed back so a writer can put the same one down.
 *
 * @param markdown - the file's text, or null.
 * @returns `{ persona, instruction, heading }`, trimmed, each possibly empty.
 */
export function splitIdentity(markdown) {
	if (typeof markdown !== 'string' || markdown.trim() === '') return { persona: '', instruction: '', heading: '' }
	const lines = markdown.split(/\r?\n/)
	const splitAt = lines.findIndex((line) => INSTRUCTION_HEADING_RE.test(line))
	if (splitAt === -1) return { persona: markdown.trim(), instruction: '', heading: '' }
	return {
		persona: lines.slice(0, splitAt).join('\n').trim(),
		instruction: lines.slice(splitAt + 1).join('\n').trim(),
		heading: lines[splitAt],
	}
}

/**
 * The active legacy persona set, or null when there is no book.
 *
 * @param home - the harness home, or null for the default.
 * @returns `{ id, name, persona, instruction, quick }`, or null.
 */
export function activePersona(home) {
	const parsed = readJson(join(resolveMindDir(home), PERSONAS_FILE_NAME))
	const rows = parsed !== null && typeof parsed === 'object' && Array.isArray(parsed.sets) ? parsed.sets : []
	const sets = rows.filter((row) => row !== null && typeof row === 'object' && text(row.id) !== '')
	if (sets.length === 0) return null
	const activeId = text(parsed?.activeId)
	const set = sets.find((row) => text(row.id) === activeId) ?? sets[0]
	const name = text(set.name).trim().slice(0, MAX_PERSONA_NAME)
	return {
		id: text(set.id),
		name: name === '' ? '未命名人设' : name,
		persona: text(set.persona),
		instruction: text(set.instruction),
		quick: normalizeQuick(set.quick),
	}
}
