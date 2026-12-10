/**
 * Shared fixtures for the identity tests.
 *
 * Both test files need a throwaway harness home and an identity file in it;
 * neither starts DSH or touches the real `~/.dsh`.
 */

import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** Every temporary directory a suite created, removed by {@link cleanupTemporaryRoots}. */
export const temporaryRoots = []

/** The `DSH_HOME` value to restore when a suite ends. */
export const originalHome = process.env.DSH_HOME

/**
 * Create a throwaway harness home and point `DSH_HOME` at it.
 *
 * @param prefix - the temporary directory prefix.
 * @param resetCache - the identity cache reset, called after the new home is set.
 * @returns the new home's absolute path.
 */
export function useTemporaryHome(prefix, resetCache) {
	const root = mkdtempSync(join(tmpdir(), prefix))
	temporaryRoots.push(root)
	process.env.DSH_HOME = root
	resetCache()
	return root
}

/**
 * Create a throwaway directory that is not a harness home.
 *
 * @param prefix - the temporary directory prefix.
 * @returns its absolute path.
 */
export function useTemporaryDir(prefix) {
	const root = mkdtempSync(join(tmpdir(), prefix))
	temporaryRoots.push(root)
	return root
}

/**
 * Build a database path inside a throwaway directory.
 *
 * The parent directory is deliberately left absent: creating it is the
 * schema layer's job, and a test that pre-creates it would not notice a
 * regression there.
 *
 * @param prefix - the temporary directory prefix.
 * @returns the absolute path to a not-yet-existing `soul.db`.
 */
export function temporaryDbPath(prefix = 'dsh-mind-db-') {
	return join(useTemporaryDir(prefix), 'mind', 'mind.db')
}

/**
 * Write the person identity file under a harness home.
 *
 * @param home - the harness home.
 * @param text - the file's contents.
 */
export function writeIdentity(home, text) {
	mkdirSync(join(home, 'mind'), { recursive: true })
	writeFileSync(join(home, 'mind', 'IDENTITY.md'), text, 'utf8')
}

/**
 * Close every handle a suite opened, then delete its temporary directories.
 *
 * Handles have to go before the directories do: an open SQLite file cannot be
 * removed on Windows. A handle a test already closed is not a failure — the
 * guarantee this function owes its caller is the directory removal.
 *
 * @param handles - objects with a `close` method, in the order they were opened.
 */
export function closeHandles(handles) {
	for (const handle of handles) {
		try {
			handle.close()
		} catch {
			// Already closed by the test that owned it.
		}
	}
	cleanupTemporaryRoots()
}

/**
 * Restore `DSH_HOME` and delete every temporary directory this suite made.
 */
export function cleanupTemporaryRoots() {
	if (originalHome === undefined) delete process.env.DSH_HOME
	else process.env.DSH_HOME = originalHome
	for (const root of temporaryRoots) rmSync(root, { recursive: true, force: true })
}

/**
 * Build a `user/message` event.
 *
 * @param seq - the event's sequence number.
 * @param text - the text, or a content array for the cases that need one.
 * @param options - `kind` (the message source) and `id`.
 * @returns the event.
 */
export function userMessageEvent(seq, text, options = {}) {
	return {
		type: 'user/message',
		seq,
		time: 1_000 + seq,
		data: {
			id: options.id ?? 'u' + seq,
			source: { kind: options.kind ?? 'user' },
			content: Array.isArray(text) ? text : [{ type: 'text', text }],
		},
	}
}

/**
 * Build an `assistant/message` event.
 *
 * @param seq - the event's sequence number.
 * @param content - the content blocks.
 * @returns the event.
 */
export function assistantMessageEvent(seq, content) {
	return {
		type: 'assistant/message',
		seq,
		time: 2_000 + seq,
		data: {
			turn: 1,
			step: 0,
			message: { id: 'a' + seq, source: { kind: 'model' }, content },
			stream: [],
		},
	}
}

/**
 * Build an `agent/inbox/spliced` event carrying user prompts.
 *
 * @param seq - the event's sequence number.
 * @param messages - the messages inserted.
 * @returns the event.
 */
export function inboxSpliceEvent(seq, messages) {
	return {
		type: 'agent/inbox/spliced',
		seq,
		time: 3_000 + seq,
		data: { target: 'next-turn', start: 0, inserted: messages },
	}
}

/**
 * Build a `turn/end` event.
 *
 * @param seq - the event's sequence number.
 * @returns the event.
 */
export function turnEndEvent(seq) {
	return {
		type: 'turn/end',
		seq,
		time: 4_000 + seq,
		data: { turn: 1, reason: { kind: 'completed' } },
	}
}

/**
 * Build the session shape a plugin listener sees.
 *
 * An id and a header, and nothing else: the plugin collects events from
 * `session/event` rather than reading a log back, so a fake session with a
 * `snapshotEvents` method would be testing a call the plugin does not make.
 *
 * @param id - the session id.
 * @param options - `header`.
 * @returns the session.
 */
export function fakeSession(id, options = {}) {
	return { id, header: options.header ?? {} }
}

/** The name rule \`@deepseek-ai/dsh-commands\` enforces, copied verbatim. */
const COMMAND_NAME = /^[a-z][a-z0-9_-]*$/u

/**
 * The command contract the real registry enforces at registration.
 *
 * A fake registry that accepts anything cannot catch a definition the real one
 * refuses, and ticket 17 is what that blind spot cost: \`/soul-trust\` and
 * \`/soul-guard\` declared an empty \`input.hint\`, the host threw, the plugin
 * caught the throw, and both commands disappeared leaving nothing behind but a
 * log line nobody reads.
 *
 * The rules below are copied from that package's \`normalizeDefinition\`
 * (\`@deepseek-ai/dsh-commands/lib/index.js\`) down to the messages, so a test
 * that registers through a fake registry fails exactly where the harness would.
 * When the package adds a rule, this copy is one rule behind — the runtime path
 * that reports an unexpected refusal is what covers that gap; see
 * \`/soul-guard\`'s self-check.
 *
 * @param definition - the command definition under test.
 * @throws {TypeError} for the first rule the definition breaks.
 */
export function assertRegisterableDefinition(definition) {
	const name = definition?.name
	if (!COMMAND_NAME.test(name)) throw new TypeError(`command name "${name}" must match ${String(COMMAND_NAME)}`)
	if (typeof definition.description !== 'string') {
		throw new TypeError(`command "${name}" description must be a string`)
	}
	if (definition.description.trim().length === 0) {
		throw new TypeError(`command "${name}" description must not be empty`)
	}
	if (typeof definition.handler !== 'function') {
		throw new TypeError(`command "${name}" handler must be a function`)
	}
	const input = definition.input
	if (input === undefined) return
	if (typeof input !== 'object' || input === null || !('hint' in input) || typeof input.hint !== 'string') {
		throw new TypeError(`command "${name}" input hint must be a string`)
	}
	if (input.hint.trim().length === 0) {
		throw new TypeError(`command "${name}" input hint must not be empty`)
	}
	if ('attachments' in input && input.attachments !== undefined && typeof input.attachments !== 'boolean') {
		throw new TypeError(`command "${name}" input attachments flag must be a boolean`)
	}
}
