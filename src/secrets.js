/**
 * The write-time secret screen.
 *
 * Three facts shape this file.
 *
 * 1. The memory database is plain text on disk, in a file the user is invited
 *    to open. A credential written into it is a credential exposed for as long
 *    as the row lives, so the screen runs before the insert rather than after
 *    it.
 *
 * 2. The screen is a *pattern* check, not a classifier. It catches the shapes
 *    credentials actually have (a vendor prefix plus a long opaque tail) and
 *    deliberately leaves prose alone: `sk-` followed by eight or more
 *    identifier characters is a key, `sk-` in a sentence about keys is not.
 *    Over-blocking would train the user to route around the check.
 *
 * 3. A refusal never echoes the match. The reason names the pattern family —
 *    which is what tells the user what to remove — and nothing else, because
 *    repeating the secret into the command result, and from there into the
 *    session log, would undo the point of the refusal.
 *
 * @module @local/dsh-soul/secrets
 */

/**
 * Credential shapes worth refusing, most specific first.
 *
 * Order matters only for the label a match reports: an Anthropic key also
 * matches the plain `sk-` rule, and naming the narrower family is more useful.
 * No pattern carries the `g` flag, so a shared regex has no lastIndex state.
 */
export const SECRET_PATTERNS = [
	{
		label: 'Anthropic 风格的密钥（sk-ant-…）',
		pattern: /\bsk-ant-[A-Za-z0-9_-]{8,}/,
	},
	{
		label: 'OpenAI / DeepSeek 风格的密钥（sk-…）',
		pattern: /\bsk-[A-Za-z0-9_-]{8,}/,
	},
	{
		label: 'GitHub 细粒度令牌（github_pat_…）',
		pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}/,
	},
	{
		label: 'GitHub 令牌（ghp_ / gho_ / ghs_ / ghu_ / ghr_…）',
		pattern: /\bgh[pousr]_[A-Za-z0-9]{16,}/,
	},
	{
		label: 'HTTP 授权头里的 Bearer 令牌',
		pattern: /\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*/,
	},
	{
		label: 'AWS 访问密钥 ID（AKIA… / ASIA…）',
		pattern: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/,
	},
	{
		label: 'Google API 密钥（AIza…）',
		pattern: /\bAIza[0-9A-Za-z_-]{35}\b/,
	},
	{
		label: 'Slack 令牌（xox…）',
		pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}/,
	},
	{
		label: '私有密钥文件内容（-----BEGIN … PRIVATE KEY-----）',
		pattern: /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----/,
	},
]

/**
 * Find the first credential shape in a piece of text.
 *
 * @param text - the candidate memory text.
 * @returns the matched family's label, or null when nothing matched.
 */
export function detectSecret(text) {
	if (typeof text !== 'string' || text === '') return null
	for (const entry of SECRET_PATTERNS) {
		if (entry.pattern.test(text)) return entry.label
	}
	return null
}

/** Minimum non-secret characters required to retain a redacted raw fragment. */
export const MIN_REDACTED_KEEP_CHARS = 16

const PEM_BLOCK_RE = /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z]+ )*PRIVATE KEY-----|$)/g

const REDACT_PATTERNS = SECRET_PATTERNS.map((entry) => ({
	label: entry.label,
	pattern: entry.pattern.source.includes('BEGIN')
		? PEM_BLOCK_RE
		: new RegExp(entry.pattern.source, entry.pattern.flags + 'g'),
}))

/**
 * Redact every credential shape in `text` in-place without echoing any secret.
 *
 * Used by raw verbatim ingestion so a long, valuable engineering discussion
 * containing an accidental example token keeps 99% of its context safely
 * masked, while pure-credential snippets (`remainingMeaningfulChars < 16`)
 * are still dropped completely.
 *
 * @param text - candidate text.
 * @returns `{ text, redacted, rules, remainingMeaningfulChars }`.
 */
export function redactSecrets(text) {
	if (typeof text !== 'string' || text === '') {
		return { text: '', redacted: false, rules: [], remainingMeaningfulChars: 0 }
	}
	let out = text
	const rules = []
	for (const entry of REDACT_PATTERNS) {
		let matched = false
		out = out.replace(entry.pattern, () => {
			matched = true
			return '[REDACTED]'
		})
		if (matched && !rules.includes(entry.label)) rules.push(entry.label)
	}
	if (rules.length === 0) {
		return { text, redacted: false, rules, remainingMeaningfulChars: text.length }
	}
	const withoutMasks = out.replace(/\[REDACTED\]/g, '').replace(/[\s\p{P}\p{S}]/gu, '')
	return {
		text: out,
		redacted: true,
		rules,
		remainingMeaningfulChars: Array.from(withoutMasks).length,
	}
}

/**
 * The refusal the user reads when the screen fires.
 *
 * @param label - the family label from {@link detectSecret}.
 * @returns the explanation, which never contains the matched text.
 */
export function secretRefusal(label) {
	return [
		'没记住：这段文本里有密钥（识别为「' + label + '」）。',
		'记忆库是明文的，写进去就等于长期留在磁盘上。去掉密钥再发一次。',
	].join('\n')
}
