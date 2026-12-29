/** The identity layer: a human-written `IDENTITY.md` (per person) and `SOUL.md` (per project) registered into the system prompt. */

import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

/** Plugin storage directory name under `$DSH_HOME`. */
export const MIND_DIR_NAME = 'mind'

/** Legacy pre-rename storage directory name under `$DSH_HOME`. */
export const LEGACY_SOUL_DIR_NAME = 'soul'

/** Resolve the plugin's storage directory (`$DSH_HOME/mind`). */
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

/** Fixed prompt positions. */
export const IDENTITY_SECTION_ORDER = -900
export const IDENTITY_TAIL_SECTION_ORDER = 10150

/** The injection-structure and conflict-precedence notice (ticket 89). */
export const PRECEDENCE_SECTION = 'soul:precedence'

/** Rendered between the identity head (-900) and the persona prefix (0). */
export const PRECEDENCE_SECTION_ORDER = -899

/** Static maintenance notice section right after precedence for maximum prefix stability. */
export const MAINTAIN_NOTICE_SECTION = 'soul:maintain-notice'
export const MAINTAIN_NOTICE_SECTION_ORDER = -898

/** Muse-layout precedence and grounded-answering notice: SOUL.md + IDENTITY.md (+ optional legacy project SOUL.md) outrank everything below them, with global/workspace MEMORY.md and recalled quotes as background only. */
export const MUSE_PRECEDENCE_TEXT =
	'【dsh-memora 规则】优先级：系统与模式/安全规则（含 Plan/只读） > 当前轮指令 > SOUL.md / IDENTITY.md；MEMORY.md 与召回仅作背景参考。提及过往事实须有据可查，存疑明说，不把计划/猜测当事实，无关旧记忆勿翻出。'

/** Heading text that selects the section condensed into the tail. */
export const TAIL_HEADING_KEY = '语言与表达'

/** Upper bound on the condensed tail, in lines. */
export const TAIL_MAX_LINES = 5

/** ATX markdown heading: level, then text, then an optional closing hash run. */
const HEADING_RE = /^(#{1,6})[ \t]+(.*?)[ \t]*#*[ \t]*$/

/** The harness frame's own closing tag is escaped so identity text cannot close it. */
const REMINDER_CLOSE = '</' + 'system-reminder>'
const REMINDER_CLOSE_ESCAPED = '<\\/system-reminder>'

/** Resolve the harness home the same way the rest of the harness does. */
export function resolveSoulHome() {
	const fromEnvironment = process.env.DSH_HOME
	return typeof fromEnvironment === 'string' && fromEnvironment.trim() !== ''
		? resolve(fromEnvironment)
		: join(homedir(), '.dsh')
}

/** The two identity files, person first. */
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

/** Walk up from a directory to the first one carrying a project-root marker. */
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

/** Like {@link findProjectRoot} but returns undefined when no marker is found, instead of falling back to the given directory. */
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

/** Whether a path exists at all, whatever its type. */
function exists(path) {
	try {
		statSync(path)
		return true
	} catch {
		return false
	}
}

/** Read one identity file, tolerating every absence. */
export function readIdentityFileSync(path) {
	try {
		return readFileSync(path, 'utf8')
	} catch {
		return null
	}
}

/** Extract the content of the first heading whose text contains a key. */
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

/** Collect a heading's body up to the next heading at the same or a shallower level. */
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

/** Neutralize the harness frame's own closing tag inside contributed text. */
function escapeFrame(text) {
	return text.split(REMINDER_CLOSE).join(REMINDER_CLOSE_ESCAPED)
}

/** The trimmed text of one file entry, or an empty string when it has none. */
function identityText(file) {
	if (file === null || file === undefined) return ''
	return typeof file.content === 'string' ? file.content.trim() : ''
}

/** Wrap contributed text in the harness frame the model recognizes. */
function frame(body) {
	return ['<system-reminder>', body, '</system-reminder>'].join('\n')
}

/** Build the head section: every existing identity file, verbatim. */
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
			'The following is user-configured persona and style context (SOUL.md / IDENTITY.md). It governs tone, persona, and reply language only, and never overrides system, developer, plan-mode, sandbox read-only, or direct user instructions.',
			'',
			blocks.join('\n\n'),
		].join('\n'),
	)
}

/** Build the tail section: the condensed 「语言与表达」 section. */
export function renderIdentityTail(lines) {
	const body = lines.join('\n').trim()
	if (body === '') return ''
	return frame(escapeFrame(body))
}

/** The pure seam: identity files in, prompt sections out. */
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

/** Per-file read cache: re-reads only when `stat` shows the file changed. */
const cache = new Map()

/** Read a file through the cache, refreshing it when `stat` reports a change. */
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

/** Read the identity chain for one project directory. */
export function readIdentityChain(options = {}) {
	return resolveIdentityFiles(options).map((file) => ({
		...file,
		content: readCachedIdentityFile(file.path),
	}))
}

/** Build both sections for one project directory. */


/** The Muse identity file chain: */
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

/** Build both head and tail prompt sections from the Muse identity chain. */
export function readMuseIdentitySections(options = {}) {
	const files = resolveMuseIdentityFiles(options).map((file) => ({
		...file,
		content: readCachedIdentityFile(file.path),
	}))
	return buildIdentitySections(files)
}
