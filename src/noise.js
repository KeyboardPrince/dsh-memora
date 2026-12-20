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

const ASSISTANT_DISQUALIFIER_RE =
	/```|`[^`\n]+`|[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+|\.(?:js|mjs|cjs|ts|tsx|jsx|py|go|rs|java|json|md|yml|yaml|sql|db|css|html|sh|ps1)\b|https?:\/\/|[A-Za-z]:\\|(?:[A-Z]\s*盘)|\b(?:SQLITE_[A-Z_]+|ERR_[A-Z0-9_]+|HTTP\s+[45]\d\d|v\d+(?:\.\d+)*)\b|\d+(?:ms|s|px|MB|GB|KB|%|行|个错误|条测试|天|次)|报错(?:信息|是|为|如下|原因|：|:)|异常|失败原因|原因是|因为|导致|修复了|已修复|改成了|改为|决定|结论|配置在|路径在|端口|命令|PR\s*#\d+|^#{1,6}\s|^[-*]\s|^\d+\.\s/im

const PROGRESS_CLAUSE_RE =
	/^(?:(?:好[的吧]?|收到|明白|了解|行|嗯|ok|okay)[，,\s]*)?(?:让我先|我这就去|我马上|现在开始|先帮你|我先来|我先|先|让我|我来|我|正在|继续|接下来|再|现在|马上){0,2}(?:把)?(?:(?:相关|这几个|这两个|两个|几个|那几个|对应|当前|这个|这些|那个|那些|项目的?)\s*)?(?:(?:测试|构建|代码|文件|配置|说明|文档|日志|目录|报错|问题)\s*)?(?:帮你)?(?:查看|检查|查一下|查下|查一查|查|看一下|看下|看一看|看看|读取|读一下|读下|读一读|搜索|搜一下|搜下|搜一搜|检索|浏览|打开|定位|排查|分析|确认|核对|梳理|扫描|找一下|找到|跑一下|跑一遍|运行一下|运行一遍|测一下|测试一下|编译|拉取|拉一下|改一下|修改一下|处理一下)(?:一下|下|一遍|中)?(?:(?:相关|这几个|这两个|两个|几个|那几个|对应|当前|它们的?|它的?|这个|这些|那个|那些|项目的?)\s*){0,3}(?:(?:[「《“"][^」》”"\n]{1,18}[」》”"]|的|里|中)?\s*(?:仓库|代码|文件|配置|说明|文档|日志|目录|内容|实现|结构|情况|信息|测试|依赖|报错|问题|状态|部分)){0,3}[的\s]*[。….,，]*$/i

const CLOSER_TAIL_RE =
	/^(?:(?:好[的吧]?|收到|明白|了解|没问题|不客气|不用谢)[，,\s]*)?(?:有需要|有其他问题|有问题|有事|如有需要|若需调整|随时)(?:再)?(?:随时)?(?:叫我|喊我|告诉我|联系我|问我|说一声|沟通)[。！!~～.\s]*$/i

const CLOSER_WAIT_LEAD_RE =
	/^(?:(?:好[的吧]?|收到|明白|了解|没问题|不客气|不用谢)[，,\s]*)?(?:那就?)?(?:等.{1,16}(?:合并|完成|结束|跑完|上线)?即可|先这样|就这样|已(?:完成|搞定|处理))[。！!.\s]*$/i

const EN_PROGRESS_CLAUSE_RE =
	/^(?:(?:sure|ok|okay|got it|alright)[,.\s]*)?(?:let me|i(?:'ll| will| am|'m going to)|checking|reading|scanning|running|looking into)\s+(?:first\s+)?(?:check|read|inspect|search|scan|look at|look into|open|run|review|verify|the|this|that|those|these|your|my|some)(?:\s+[a-z0-9_-]+){0,6}[.…,\s]*$/i

const EN_CLOSER_TAIL_RE =
	/^(?:(?:sure|ok|okay|got it|no problem|you(?:'re| are) welcome)[,.\s]*)?(?:(?:please\s+)?let me know if you (?:need|have) (?:anything(?: else)?|any (?:other )?questions)|feel free to ask(?: if you (?:need|have) anything(?: else)?)?|hope (?:this|that) helps)[.!~\s]*$/i

/**
 * Whether an assistant reply carries substantive technical or structural signal
 * (code, paths, error explanations, decisions, markdown structure, or length >= 80).
 * Used to avoid overwriting substantive earlier replies during consecutive collapsing.
 *
 * @param text - assistant fragment text.
 * @returns true when the reply should be protected as substantive.
 */
export function hasAssistantSubstance(text) {
	if (typeof text !== 'string') return false
	const trimmed = text.trim()
	if (trimmed === '') return false
	if (Array.from(trimmed).length >= 80) return true
	if (trimmed.split(/\r?\n/).length > 2) return true
	return ASSISTANT_DISQUALIFIER_RE.test(trimmed)
}

/**
 * Conservative, high-precision detector for pure assistant noise:
 * - Pure progress narrations with no findings/code/decisions (Chinese or English)
 * - Pure courtesy closers (Chinese or English)
 *
 * Hard disqualifiers ensure substantive answers, paths, error explanations,
 * code blocks, or decisions are NEVER matched.
 *
 * @param text - assistant fragment text.
 * @returns true only for unmistakable assistant chatter or courtesy closers.
 */
export function isAssistantNoise(text) {
	if (typeof text !== 'string') return false
	const trimmed = text.trim()
	if (trimmed === '') return false
	const charLen = Array.from(trimmed).length
	if (charLen > 80) return false
	if (trimmed.split(/\r?\n/).length > 2) return false
	if (ASSISTANT_DISQUALIFIER_RE.test(trimmed)) return false

	if (isJunkRaw(trimmed)) return true

	const clauses = trimmed
		.split(/[。！？!?…\n]+/)
		.map((c) => c.trim())
		.filter((c) => c !== '')
	if (clauses.length === 0) return false

	// 1. Every clause is a pure progress narration (or bare ack), <= 60 chars.
	if (
		charLen <= 60 &&
		clauses.every((c) => isJunkRaw(c) || PROGRESS_CLAUSE_RE.test(c) || EN_PROGRESS_CLAUSE_RE.test(c))
	) {
		return true
	}

	// 2. Ends with a pure courtesy closer and all leading clauses are pure ack/wait/wrap-up, <= 60 chars.
	const last = clauses[clauses.length - 1]
	if (charLen <= 60 && (CLOSER_TAIL_RE.test(last) || EN_CLOSER_TAIL_RE.test(last))) {
		if (clauses.length === 1) return true
		const leading = clauses.slice(0, -1)
		if (leading.every((c) => isJunkRaw(c) || CLOSER_WAIT_LEAD_RE.test(c))) {
			return true
		}
	}

	return false
}
