/** Ticket 106: the 「真废话」 vocabulary for auto-tidying the person's own words. */

/** Normalized forms of the pure acknowledgements this plugin may auto-collect. */
export const ACK_WORDS = new Set([
	'行', '好', '嗯', '可以', '继续', '收到', '好的', '行吧', '嗯嗯', '好嘞', '好滴',
	'行行', '好好', '对对', '是的', '中', 'ok', 'okay', '收到收到',
	'改吧', '删吧', '弄吧', '做吧', '继续吧', '好了', '可以了', '行了', '没问题',
	'明白了', '知道了', '了解', '明白', '知道', '嗯好', '好吧', '算了', '不用了', '不了',
])

/** Fold one fragment onto the form the acknowledgement set is written in. */
export function normalizeAck(text) {
	if (typeof text !== 'string') return ''
	return text.replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase()
}

/** Whether a fragment is exactly one of the pure acknowledgements. */
export function isAck(text) {
	return ACK_WORDS.has(normalizeAck(text))
}

/** The longest folded turn still worth learning from a person's deletion. */
export const NOISE_LEARN_MAX_LEN = 12

/** Whether a deleted turn is short enough to be a candidate noise token. */
export function isLearnableNoise(text) {
	const folded = normalizeAck(text)
	return folded.length > 0 && folded.length <= NOISE_LEARN_MAX_LEN
}

/** Ticket 129: the 「寒暄」 vocabulary — salutations and courtesies. */
export const GREETING_WORDS = new Set([
	'你好', '您好', '你好呀', '你好啊', '哈喽', 'hello', 'hi', 'hey', '嗨',
	'早上好', '早上好呀', '早安', '早', '中午好', '下午好', '晚上好', '晚安',
	'在吗', '在么', '在不在',
	'谢谢', '谢谢你', '谢谢啦', '谢谢哦', '感谢', '多谢', 'thanks', 'thankyou', 'thx',
	'不客气', '不用谢', '没事', '没关系', '再见', '拜拜', 'bye',
])

/** Whether a fragment is 「废话原话」 — ticket 129's write-time drop. */
export function isJunkRaw(text) {
	const folded = normalizeAck(text)
	if (folded === '') return false
	return ACK_WORDS.has(folded) || GREETING_WORDS.has(folded)
}
