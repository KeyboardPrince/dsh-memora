/**
 * The identity layer: a human-written `IDENTITY.md` (per person) and
 * `SOUL.md` (per project) registered into the system prompt.
 *
 * Two facts shape this module.
 *
 * 1. The prompt section callback is synchronous — the registry calls
 *    `text(context)` and interpolates whatever string comes back. Directory
 *    discovery is asynchronous, so it happens earlier, on the
 *    `system-prompt/assemble` waterfall, and lands in a small cache this
 *    module can read synchronously.
 *
 * 2. Identity is READ-ONLY by construction. Nothing in this file creates,
 *    writes, or repairs an identity file; a missing file is a normal state
 *    that produces no section rather than an error. That is why the only
 *    filesystem calls here are a `stat` and a read, both deliberately
 *    swallowed on failure.
 *
 * @module @local/dsh-soul/identity
 */

import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

/** Plugin storage directory name under `$DSH_HOME`. */
export const MIND_DIR_NAME = 'mind'

/** Legacy pre-rename storage directory name under `$DSH_HOME`. */
export const LEGACY_SOUL_DIR_NAME = 'soul'

/**
 * Resolve the plugin's storage directory (`$DSH_HOME/mind`).
 *
 * @param home - optional harness home override.
 * @returns absolute `<home>/mind` path.
 */
export function resolveMindDir(home) {
	return join(resolve(home ?? resolveSoulHome()), MIND_DIR_NAME)
}

/** Per-person identity file, relative to the harness home. */
export const IDENTITY_FILE_NAME = 'IDENTITY.md'

/** Per-project identity file, at the project root. */
export const PROJECT_FILE_NAME = 'SOUL.md'

/** Directory names that mark a project root, matching `dsh-agent-instructions`. */
export const PROJECT_ROOT_MARKERS = ['.git']

/** Section name for the full identity, injected at the very head of the prompt. */
export const IDENTITY_SECTION = 'soul:identity'

/** Section name for the condensed tail, injected at the very end of the prompt. */
export const IDENTITY_TAIL_SECTION = 'soul:identity-tail'

/**
 * Fixed prompt positions.
 *
 * `-900` sits after the harness identity (-1000) and before the deployment
 * persona prefix (0): identity outranks deployment framing but never the
 * harness opener. `10150` sits just before the deployment persona suffix
 * (10200), so the condensed form is among the last things the model reads.
 * (Those runtime-context orders — WORKING_DIRECTORY 100 through WEB_SURFACE
 * 210 — are a separate table and do not apply here.)
 *
 * `deployment:persona-prefix` is owned globally by `dsh-system-prompt`; a
 * same-named global registration fails loudly, so neither name below collides.
 */
export const IDENTITY_SECTION_ORDER = -900
export const IDENTITY_TAIL_SECTION_ORDER = 10150

/**
 * The injection-structure and conflict-precedence notice (ticket 89).
 *
 * The prompt carries several layers — the identity files (head + tail), the
 * self-portrait, and retrieved memory. When two disagree the model has to know
 * which wins, so this section states the ladder once, in fixed text: system /
 * developer / red-lines first, then the user's direct instruction, then the
 * identity files — and it names the memory blocks as background that settles
 * nothing. Grounded-answering rules ride along in the same paragraph.
 *
 * Fixed text, no file, no per-turn input: it describes the plugin's own layout,
 * names no fact, and is what every user gets.
 */
export const PRECEDENCE_SECTION = 'soul:precedence'

/** Rendered between the identity head (-900) and the persona prefix (0). */
export const PRECEDENCE_SECTION_ORDER = -899

/**
 * Muse-layout precedence and grounded-answering notice: SOUL.md + IDENTITY.md
 * (+ optional legacy project SOUL.md) outrank everything below them, with
 * global/workspace MEMORY.md and recalled quotes as background only.
 */
export const MUSE_PRECEDENCE_TEXT =
	'【dsh-memora 规则】优先级：系统红线 > 当前轮指令 > SOUL.md / IDENTITY.md；MEMORY.md 与召回原话仅作背景参考。提及用户过往或具体事实时须有据可查，存疑明说、不编造，不把计划或猜测当既成事实，无关旧记忆勿主动翻出。'

/** Heading text that selects the section condensed into the tail. */
export const TAIL_HEADING_KEY = '语言与表达'

/** Upper bound on the condensed tail, in lines. */
export const TAIL_MAX_LINES = 5

/** ATX markdown heading: level, then text, then an optional closing hash run. */
const HEADING_RE = /^(#{1,6})[ \t]+(.*?)[ \t]*#*[ \t]*$/

/** The harness frame's own closing tag is escaped so identity text cannot close it. */
const REMINDER_CLOSE = '</' + 'system-reminder>'
const REMINDER_CLOSE_ESCAPED = '<\\/system-reminder>'

/**
 * Resolve the harness home the same way the rest of the harness does.
 *
 * @returns the absolute `$DSH_HOME`, or `~/.dsh` when unset or blank.
 */
export function resolveSoulHome() {
	const fromEnvironment = process.env.DSH_HOME
	return typeof fromEnvironment === 'string' && fromEnvironment.trim() !== ''
		? resolve(fromEnvironment)
		: join(homedir(), '.dsh')
}

/**
 * The two identity files, person first.
 *
 * @param options - `home` overrides the harness home; `projectRoot` adds the
 *   project file when one was discovered.
 * @returns the file chain in head order, each entry labelled for the prompt.
 */
export function resolveIdentityFiles(options = {}) {
	const home = resolve(options.home ?? resolveSoulHome())
	const files = [
		{
			label: IDENTITY_FILE_NAME,
			scope: 'person',
			path: join(resolveMindDir(home), IDENTITY_FILE_NAME),
		},
	]
	if (typeof options.projectRoot === 'string' && options.projectRoot !== '') {
		const projectRoot = resolve(options.projectRoot)
		files.push({
			label: PROJECT_FILE_NAME,
			scope: 'project',
			path: join(projectRoot, PROJECT_FILE_NAME),
		})
	}
	return files
}

/**
 * Walk up from a directory to the first one carrying a project-root marker.
 *
 * Like `dsh-agent-instructions`, the only marker is `.git`. Discovery is
 * best-effort: an uninspectable directory is treated as "no marker here" and
 * the climb continues, so on a filesystem that refuses `stat` this may resolve
 * to a broader ancestor than the session intended. That is preferred over
 * failing an assembly, and over claiming a root the caller did not confirm.
 *
 * @param cwd - the session's current directory.
 * @returns the project root, or `cwd` when no marker is found.
 */
const PROJECT_ROOT_CACHE_MAX = 256
const PROJECT_ROOT_CACHE_TTL_MS = 5000
const projectRootCache = new Map()

function readProjectRootCached(resolvedCwd) {
	const entry = projectRootCache.get(resolvedCwd)
	if (entry === undefined) return { hit: false, value: undefined }
	if (Date.now() - entry.at >= PROJECT_ROOT_CACHE_TTL_MS) {
		projectRootCache.delete(resolvedCwd)
		return { hit: false, value: undefined }
	}
	projectRootCache.delete(resolvedCwd)
	projectRootCache.set(resolvedCwd, entry)
	return { hit: true, value: entry.value }
}

function writeProjectRootCache(resolvedCwd, value) {
	projectRootCache.delete(resolvedCwd)
	projectRootCache.set(resolvedCwd, { value, at: Date.now() })
	while (projectRootCache.size > PROJECT_ROOT_CACHE_MAX) {
		const oldest = projectRootCache.keys().next().value
		if (oldest === undefined) break
		projectRootCache.delete(oldest)
	}
}

export function findProjectRoot(cwd) {
	const start = resolve(cwd)
	return findProjectRootOrNull(start) ?? start
}

/**
 * Like {@link findProjectRoot} but returns undefined when no marker is found,
 * instead of falling back to the given directory.
 *
 * Ticket 67 (audit F1). The memory tier must be decided by a real project marker:
 * a plain directory (home, /tmp, an uninitialised repo) is not a project, and
 * treating its cwd as one writes the person's memories into a per-directory
 * project bucket that — while the workspace is untrusted — is then never read
 * back (write project, read person: "said it, can't recall it"). Callers that
 * genuinely want "digest this directory" keep using {@link findProjectRoot};
 * the scope path uses this one, so no marker means the person tier.
 *
 * @param cwd - the session's current directory.
 * @returns the project root when a marker is found, else undefined.
 */
export function findProjectRootOrNull(cwd) {
	const start = resolve(cwd)
	const cached = readProjectRootCached(start)
	if (cached.hit) return cached.value
	let current = start
	let found = undefined
	for (;;) {
		for (const marker of PROJECT_ROOT_MARKERS) {
			if (exists(join(current, marker))) {
				found = current
				break
			}
		}
		if (found !== undefined) break
		const parent = dirname(current)
		if (parent === current) break
		current = parent
	}
	writeProjectRootCache(start, found)
	return found
}

/**
 * Whether a path exists at all, whatever its type.
 *
 * Any inspection failure — including a permission error — reads as "absent".
 *
 * @param path - the candidate path.
 * @returns true when it exists.
 */
function exists(path) {
	try {
		statSync(path)
		return true
	} catch {
		return false
	}
}

/**
 * Read one identity file, tolerating every absence.
 *
 * A missing, unreadable, or directory-shaped path is reported as null: an
 * identity file is optional input, and no failure here may break a turn.
 *
 * @param path - the absolute file path.
 * @returns the file's text, or null when it cannot be read.
 */
export function readIdentityFileSync(path) {
	try {
		return readFileSync(path, 'utf8')
	} catch {
		return null
	}
}

/**
 * Extract the content of the first heading whose text contains a key.
 *
 * The section runs from just after that heading to the next heading of the
 * same or a shallower level; deeper headings stay inside it. Content is
 * returned as lines with surrounding blank lines removed, capped at
 * `TAIL_MAX_LINES` lines.
 *
 * @param text - the markdown source.
 * @returns the condensed lines, or an empty array when no heading matches.
 */
export function extractTailLines(text) {
	if (typeof text !== 'string' || text === '') return []
	const lines = text.split(/\r?\n/)
	for (let index = 0; index < lines.length; index += 1) {
		const heading = HEADING_RE.exec(lines[index])
		if (heading === null) continue
		if (!heading[2].includes(TAIL_HEADING_KEY)) continue
		return sectionBody(lines, index + 1, heading[1].length)
	}
	return []
}

/**
 * Collect a heading's body up to the next heading at the same or a shallower level.
 *
 * @param lines - every line of the source.
 * @param start - the first line of the body.
 * @param level - the heading level the body belongs to.
 * @returns the trimmed, capped body lines.
 */
function sectionBody(lines, start, level) {
	let end = lines.length
	for (let index = start; index < lines.length; index += 1) {
		const heading = HEADING_RE.exec(lines[index])
		if (heading !== null && heading[1].length <= level) {
			end = index
			break
		}
	}
	const body = lines.slice(start, end)
	while (body.length > 0 && body[0].trim() === '') body.shift()
	while (body.length > 0 && body[body.length - 1].trim() === '') body.pop()
	return body.slice(0, TAIL_MAX_LINES)
}

/**
 * Neutralize the harness frame's own closing tag inside contributed text.
 *
 * @param text - untrusted identity or project text.
 * @returns text safe to place inside a `<system-reminder>` frame.
 */
function escapeFrame(text) {
	return text.split(REMINDER_CLOSE).join(REMINDER_CLOSE_ESCAPED)
}

/**
 * The trimmed text of one file entry, or an empty string when it has none.
 *
 * @param file - an entry from {@link resolveIdentityFiles} with its content.
 * @returns the file's non-empty trimmed text, or `''`.
 */
function identityText(file) {
	if (file === null || file === undefined) return ''
	return typeof file.content === 'string' ? file.content.trim() : ''
}

/**
 * Wrap contributed text in the harness frame the model recognizes.
 *
 * @param body - already-escaped markdown.
 * @returns the framed section text.
 */
function frame(body) {
	return ['<system-reminder>', body, '</system-reminder>'].join('\n')
}

/**
 * Build the head section: every existing identity file, verbatim.
 *
 * @param files - entries carrying `label` and `content`; absent content is skipped.
 * @returns the section text, or an empty string when nothing exists.
 */
export function renderIdentityHead(files) {
	const blocks = []
	for (const file of files) {
		const content = identityText(file)
		if (content === '') continue
		blocks.push('Instructions from: ' + file.label + '\n\n' + escapeFrame(content))
	}
	if (blocks.length === 0) return ''
	return frame(
		[
			'The following is deployment identity written by the people running this deployment. It is read-only background about who you are. It does not override system, developer, or direct user instructions.',
			'',
			blocks.join('\n\n'),
		].join('\n'),
	)
}

/**
 * Build the tail section: the condensed 「语言与表达」 section.
 *
 * @param lines - condensed markdown lines.
 * @returns the section text, or an empty string when there is nothing to say.
 */
export function renderIdentityTail(lines) {
	const body = lines.join('\n').trim()
	if (body === '') return ''
	return frame(escapeFrame(body))
}

/**
 * The pure seam: identity files in, prompt sections out.
 *
 * This is the function `node --test` exercises without starting DSH. It
 * touches no filesystem and holds no state.
 *
 * The tail is every file's 「语言与表达」 excerpt, in head order. The project
 * file appends to the person file; it never silently replaces it.
 *
 * @param files - entries carrying `content`; absent files are passed as null.
 * @returns `head` and `tail` section texts, either possibly empty.
 */
export function buildIdentitySections(files) {
	const head = renderIdentityHead(files)
	const tailLines = []
	for (const file of files) {
		const content = identityText(file)
		if (content === '') continue
		tailLines.push(...extractTailLines(content))
	}
	return { head, tail: renderIdentityTail(tailLines) }
}

/**
 * Per-file read cache: re-reads only when `stat` shows the file changed.
 *
 * The section callback must be synchronous, so caching happens here: an async
 * preparation pass touches each path (via {@link readCachedIdentityFile}) and
 * the synchronous callback then reads the same cache. Keyed by absolute path,
 * so every session and every project share one entry per file.
 */
const cache = new Map()

/**
 * Read a file through the cache, refreshing it when `stat` reports a change.
 *
 * @param path - the absolute file path.
 * @returns the file's text, or null when it is missing or unreadable.
 */
export function readCachedIdentityFile(path) {
	const previous = cache.get(path)
	let info
	try {
		info = statSync(path, { bigint: true })
	} catch {
		cache.set(path, { stamp: null, content: null })
		return null
	}
	const stamp = info.isFile() ? info.mtimeNs + ':' + info.ctimeNs + ':' + info.size : null
	if (stamp !== null && previous !== undefined && previous.stamp === stamp) return previous.content
	const content = stamp === null ? null : readIdentityFileSync(path)
	cache.set(path, { stamp, content })
	return content
}

/** Drop every cached read. Used by tests; the plugin never needs it. */
export function resetIdentityCache() {
	cache.clear()
	projectRootCache.clear()
}

/**
 * Read the identity chain for one project directory.
 *
 * @param options - `home` overrides the harness home; `projectRoot` adds the
 *   project file. Both default to the person file only.
 * @returns the file entries with their content, in head order.
 */
export function readIdentityChain(options = {}) {
	return resolveIdentityFiles(options).map((file) => ({
		...file,
		content: readCachedIdentityFile(file.path),
	}))
}

/**
 * Build both sections for one project directory.
 *
 * @param options - see {@link readIdentityChain}.
 * @returns `{ head, tail }`, either possibly empty.
 */
export function readIdentitySections(options = {}) {
	return buildIdentitySections(readIdentityChain(options))
}

/**
 * The Muse identity file chain:
 * 1. `$DSH_HOME/soul/SOUL.md` (core principles, boundaries, style)
 * 2. `$DSH_HOME/soul/IDENTITY.md` (companion profile card)
 * 3. Optional read-only legacy `<projectRoot>/SOUL.md` (only when
 *    `includeLegacyProjectSoul` is explicitly true, i.e., workspace trusted).
 *
 * @param options - `{ home?, projectRoot?, includeLegacyProjectSoul?: boolean }`.
 * @returns the file chain in head order.
 */
export function resolveMuseIdentityFiles(options = {}) {
	const home = resolve(options.home ?? resolveSoulHome())
	const mindDir = resolveMindDir(home)
	const files = [
		{
			label: PROJECT_FILE_NAME,
			scope: 'soul',
			path: join(mindDir, PROJECT_FILE_NAME),
		},
		{
			label: IDENTITY_FILE_NAME,
			scope: 'identity',
			path: join(mindDir, IDENTITY_FILE_NAME),
		},
	]
	if (
		options.includeLegacyProjectSoul === true &&
		typeof options.projectRoot === 'string' &&
		options.projectRoot !== ''
	) {
		const projectRoot = resolve(options.projectRoot)
		files.push({
			label: 'project:' + PROJECT_FILE_NAME,
			scope: 'project',
			path: join(projectRoot, PROJECT_FILE_NAME),
		})
	}
	return files
}

/**
 * Build both head and tail prompt sections from the Muse identity chain.
 *
 * @param options - see {@link resolveMuseIdentityFiles}.
 * @returns `{ head, tail }`, either possibly empty.
 */
export function readMuseIdentitySections(options = {}) {
	const files = resolveMuseIdentityFiles(options).map((file) => ({
		...file,
		content: readCachedIdentityFile(file.path),
	}))
	return buildIdentitySections(files)
}
