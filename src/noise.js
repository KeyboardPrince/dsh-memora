/**
 * Ticket 106: the 「真废话」 vocabulary for auto-tidying the person's own words.
 *
 * The panel's 原话 list is the person's own speech, and a large share of it is
 * pure acknowledgement — 「行」「嗯」「继续」. Those carry no information and the
 * person keeps deleting them by hand; this module is the closed set used to
 * auto-collect them into the recycle bin (soft delete, restorable) so that chore
 * goes away.
 *
 * Two rules keep it safe, both deliberate:
 *
 * 1. **A closed vocabulary, never a length rule.** A short turn is not noise —
 *    「做2」「动手吧」「没问题就修吧」 are short and load-bearing. Only exact
 *    matches of the words below are auto-collected; anything else is left alone.
 * 2. **Learning is exact-token and repeated.** A token is learned only after the
 *    person has deleted that *same* short turn more than once (see
 *    {@link ./store.js} noise_token) — never from one deletion, never a shape.
 *
 * @module @local/dsh-soul/noise
 */

/** Normalized forms of the pure acknowledgements this plugin may auto-collect. */
export const ACK_WORDS = new Set([
	'行', '好', '嗯', '可以', '继续', '收到', '好的', '行吧', '嗯嗯', '好嘞', '好滴',
	'行行', '好好', '对对', '是的', '中', 'ok', 'okay', '收到收到',
	'改吧', '删吧', '弄吧', '做吧', '继续吧', '好了', '可以了', '行了', '没问题',
	'明白了', '知道了', '了解', '明白', '知道', '嗯好', '好吧', '算了', '不用了', '不了',
])

/**
 * Fold one fragment onto the form the acknowledgement set is written in.
 *
 * Whitespace, punctuation and symbols are dropped and the rest lower-cased, so
 * 「行。」「OK！」「嗯…」 compare as their bare word. Left un-normalized, half of
 * real acknowledgements would slip past a literal set.
 *
 * @param text - the fragment text.
 * @returns the folded text, or '' for a non-string.
 */
export function normalizeAck(text) {
	if (typeof text !== 'string') return ''
	return text.replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase()
}

/**
 * Whether a fragment is exactly one of the pure acknowledgements.
 *
 * @param text - the fragment text.
 * @returns true for an acknowledgement, false for everything else.
 */
export function isAck(text) {
	return ACK_WORDS.has(normalizeAck(text))
}

/**
 * The longest folded turn still worth learning from a person's deletion.
 *
 * Deletions of a long, real instruction are not a noise signal — they are the
 * person pruning history they do not want kept, a different thing. Learning is
 * confined to short turns, and even then only an *exact repeated* token counts.
 */
export const NOISE_LEARN_MAX_LEN = 12

/**
 * Whether a deleted turn is short enough to be a candidate noise token.
 *
 * Short is necessary but not sufficient — {@link ./store.js} additionally
 * requires the same folded token to have been deleted more than once before it
 * is ever auto-collected.
 *
 * @param text - the fragment text.
 * @returns whether the folded text is non-empty and within the length cap.
 */
export function isLearnableNoise(text) {
	const folded = normalizeAck(text)
	return folded.length > 0 && folded.length <= NOISE_LEARN_MAX_LEN
}

/**
 * Ticket 129: the 「寒暄」 vocabulary — salutations and courtesies.
 *
 * A greeting carries no information worth a row in `raw`: 「你好」「早上好」
 * 「谢谢」 are the same closed-set rule as {@link ACK_WORDS}, kept in their own
 * set so the ticket-106 tidy vocabulary is unchanged. Exact matches only, on
 * the same fold as {@link normalizeAck}.
 */
export const GREETING_WORDS = new Set([
	'你好', '您好', '你好呀', '你好啊', '哈喽', 'hello', 'hi', 'hey', '嗨',
	'早上好', '早上好呀', '早安', '早', '中午好', '下午好', '晚上好', '晚安',
	'在吗', '在么', '在不在',
	'谢谢', '谢谢你', '谢谢啦', '谢谢哦', '感谢', '多谢', 'thanks', 'thankyou', 'thx',
	'不客气', '不用谢', '没事', '没关系', '再见', '拜拜', 'bye',
])

/**
 * Ticket 129: the 「无信息过程输出」 vocabulary — formulaic process markers.
 *
 * 「稍等」「让我看看」 narrate that work is happening without saying anything
 * about the work. Closed set, exact matches only: a turn that names its object
 * (「看一下这个报错」) is folded to a different string and kept. Deliberately
 * absent: go-aheads like 「开工」「动手吧」, which are short but load-bearing
 * (see the module comment's rule 1).
 */
export const PROCESS_WORDS = new Set([
	'稍等', '稍等一下', '稍等片刻', '等一下', '等会儿', '等一会儿', '等我一下',
	'让我想想', '我想想', '我想一下', '让我看看', '我看看', '我先看看', '我瞅瞅',
	'马上', '马上来', '马上好', '来了',
])

/**
 * Whether a fragment is 「废话原话」 — ticket 129's write-time drop.
 *
 * Pure acknowledgements, greetings and formulaic process output carry nothing
 * an extraction could keep, and the person's rule is 「没有意义的原话直接丢掉，
 * 不要保存」. The judgment is the closed vocabularies above folded through
 * {@link normalizeAck} — never a length rule, never a shape: anything that is
 * not an exact member is kept and stays available as extraction material.
 *
 * @param text - the fragment text (already stripped of injected blocks).
 * @returns true when the fragment may be dropped without being written.
 */
export function isJunkRaw(text) {
	const folded = normalizeAck(text)
	if (folded === '') return false
	return ACK_WORDS.has(folded) || GREETING_WORDS.has(folded) || PROCESS_WORDS.has(folded)
}
