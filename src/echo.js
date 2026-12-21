/** The memory-injection block is prompt plumbing, not conversation (ticket 109). */

/** Every injected block opens with one of these borders (legacy soul + standing + dynamic delta/recall). */
const BLOCK_STARTS = ['┌─ soul', '┌─ 全体记忆', '┌─ 本项目记忆', '┌─ 本会话记忆更新', '┌─ 相关历史线索', '┌─ 相关长期线索']

/** Matches a complete injected box block from its opening border to its closing border. */
const BLOCK_RE = /┌─ (?:soul|全体记忆|本项目记忆|本会话记忆更新|相关历史线索|相关长期线索)[^\n]*\n[\s\S]*?└─[^\n]*/g

/** A bare context label the host prints above the block. */
const LABEL_LINE = /^\s*soul:(?:memory|portrait|identity|standing|memory-delta|recall)\s*$/i

/** Whether a fragment carries any part of the injected block. */
export function containsInjectedBlock(text) {
	if (typeof text !== 'string') return false
	for (const start of BLOCK_STARTS) {
		if (text.indexOf(start) >= 0) return true
	}
	return text.split('\n').some((line) => LABEL_LINE.test(line))
}

/** Remove every injected block (and bare label line) from a fragment. */
export function stripInjectedBlocks(text) {
	if (typeof text !== 'string' || text === '') return text
	let out = text.replace(BLOCK_RE, '')
	out = out.split('\n').filter((line) => !LABEL_LINE.test(line)).join('\n')
	out = out.replace(/\n{3,}/g, '\n\n').replace(/^\s+|\s+$/g, '')
	return out
}
