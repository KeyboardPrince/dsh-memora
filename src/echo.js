/**
 * The memory-injection block is prompt plumbing, not conversation (ticket 109).
 *
 * A person who pastes the injected block into a message, or a reply that quotes
 * it whole, must not be written down as an "原话" — a later turn would retrieve
 * that copy and re-inject it, so the block would contain copies of earlier
 * blocks (the echo that inflates it and crowds out real memory). These helpers
 * recognise the block by its box border and drop it, keeping the real words
 * that surrounded it.
 *
 * @module @local/dsh-soul/echo
 */

/** Every injected block opens with one of these borders (legacy soul + standing + dynamic delta/recall). */
const BLOCK_STARTS = ['┌─ soul', '┌─ 全体记忆', '┌─ 本项目记忆', '┌─ 本会话记忆更新', '┌─ 相关历史线索']

/** Matches a complete injected box block from its opening border to its closing border. */
const BLOCK_RE = /┌─ (?:soul|全体记忆|本项目记忆|本会话记忆更新|相关历史线索)[^\n]*\n[\s\S]*?└─[^\n]*/g

/** A bare context label the host prints above the block. */
const LABEL_LINE = /^\s*soul:(?:memory|portrait|identity|standing|memory-delta|recall)\s*$/i

/**
 * Whether a fragment carries any part of the injected block.
 *
 * @param text - the fragment text.
 * @returns true when a block border or a bare soul: label is present.
 */
export function containsInjectedBlock(text) {
	if (typeof text !== 'string') return false
	for (const start of BLOCK_STARTS) {
		if (text.indexOf(start) >= 0) return true
	}
	return text.split('\n').some((line) => LABEL_LINE.test(line))
}

/**
 * Remove every injected block (and bare label line) from a fragment.
 *
 * A box runs from its `┌─` top border to the next `└─` bottom border; the whole
 * span is dropped. What remains — the person's or the assistant's real words —
 * is kept and its surrounding blank runs are tidied. A fragment that was only
 * the block reduces to the empty string, which the callers treat as "nothing to
 * keep".
 *
 * @param text - the fragment text.
 * @returns the text with every injected block removed, or '' when nothing remains.
 */
export function stripInjectedBlocks(text) {
	if (typeof text !== 'string' || text === '') return text
	let out = text.replace(BLOCK_RE, '')
	out = out.split('\n').filter((line) => !LABEL_LINE.test(line)).join('\n')
	out = out.replace(/\n{3,}/g, '\n\n').replace(/^\s+|\s+$/g, '')
	return out
}
