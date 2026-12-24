/** The write-time secret screen. */

/** Credential shapes worth refusing, most specific first. */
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
		label: 'npm 访问令牌（npm_…）',
		pattern: /\bnpm_[A-Za-z0-9]{20,}\b/,
	},
	{
		label: 'Stripe 生产密钥（sk_live_… / rk_live_…）',
		pattern: /\b[sr]k_live_[A-Za-z0-9]{16,}\b/,
	},
	{
		label: 'SendGrid API 密钥（SG.…）',
		pattern: /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{20,}\b/,
	},
	{
		label: 'JWT 令牌（eyJ….eyJ….…）',
		pattern: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
	},
	{
		label: '带密码的数据库连接串',
		pattern: /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?):\/\/[^\s:/@]+:[^\s/@]{4,}@[^\s/]+/i,
	},
	{
		label: '私有密钥文件内容（-----BEGIN … PRIVATE KEY-----）',
		pattern: /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----/,
	},
]

/** Find the first credential shape in a piece of text. */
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

/** Redact every credential shape in `text` in-place without echoing any secret. */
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

/** The refusal the user reads when the screen fires. */
export function secretRefusal(label) {
	return [
		'没记住：这段文本里有密钥（识别为「' + label + '」）。',
		'记忆库是明文的，写进去就等于长期留在磁盘上。去掉密钥再发一次。',
	].join('\n')
}
