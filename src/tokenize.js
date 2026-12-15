/**
 * Zero-dependency CJK + code-aware tokenizer for segmented FTS5 (`raw_fts_seg`).
 *
 * Why this exists:
 * SQLite's `trigram` tokenizer cannot index 1–2 character Chinese words
 * (「备份」「路径」「端口」「鉴权」), which previously forced an unconditional
 * O(N) full-table `LIKE '%...%'` scan on every search.
 *
 * Using Node 22's built-in `Intl.Segmenter('zh-CN', { granularity: 'word' })`
 * with compound-noun preservation, overlapping CJK bi-grams, and
 * camelCase/snake_case code splitting lets FTS5's `unicode61` inverted index
 * answer 2-char Chinese words, unspaced Chinese queries, alphanumeric+CJK
 * tokens (like 「D盘」「30天」), and code identifiers in sub-millisecond time
 * with zero external dependencies.
 *
 * @module @local/dsh-mind/tokenize
 */

const MAX_INDEX_CHARS = 4000
const MAX_QUERY_BIGRAMS = 8
const MAX_QUORUM_CLAUSES = 6

const CJK_RUN_RE = /[\u3400-\u9fff\uf900-\ufaff]+/g
const ASCII_RUN_RE = /[A-Za-z0-9_]+/g
const CAMEL_SPLIT_RE = /([a-z0-9])([A-Z])/g
const CJK_CHAR_RE = /^[\u3400-\u9fff\uf900-\ufaff]$/
const HAS_CJK_RE = /[\u3400-\u9fff\uf900-\ufaff]/
const ASCII_WORD_RE = /^[A-Za-z0-9_.-]+$/

/**
 * Common Chinese technical and domain compounds that ICU's `Intl.Segmenter`
 * splits into separate morphemes (e.g. `数据库` -> `数据` + `库`).
 */
export const COMPOUND_NOUNS = new Set([
	'数据库', '服务器', '客户端', '服务端', '中间件', '工作区', '知识库', '浏览器',
	'文件夹', '目录树', '输入框', '下拉菜单', '代码块', '返回值', '错误码', '端口号',
	'版本号', '用户名', '密码框', '命令行', '配置文件', '环境变量', '锁库', '冷备',
	'热备', '回调', '持久化', '序列化', '反序列化', '微服务', '连接池', '线程池',
	'死锁', '热更新', '热重载', '预加载', '懒加载', '防抖', '节流', '回滚',
	'熔断', '降级', '鉴权', '状态机', '生命周期', '响应式', '占位符', '工具链',
	'工作流', '流水线', '脚手架', '上下文', '提示词', '向量库', '知识图谱', '召回率',
	'准确率', '分词器', '并发写', '写放大', '冷启动', '幂等性', '事务锁', '行级锁',
	'表级锁', '前缀缓存', '主从库', '读写分离', '数据库表', '索引表', '负载均衡',
	'容器化', '根目录', '子目录', '主分支', '测试集', '训练集', '单测', '压测',
	'白名单', '黑名单', '静态页', '动态页', '后端', '前端', '全栈', '接口',
	'网关', '缓存', '索引', '事务', '协程', '线程', '进程', '句柄', '快照',
	'归档', '迁移', '重构', '回溯', '降维', '相似度', '余弦', '向量', '长篇大论',
])

/** Single-char CJK anchors/units that belong to a preceding alphanumeric token (`D盘`, `30天`, `v2版`). */
const ALNUM_CJK_UNITS = new Set([
	'盘', '天', '年', '月', '日', '周', '秒', '分', '时', '次', '步',
	'个', '条', '层', '版', '级', '倍', '核', '路', '位', '行', '列', '页', '点',
])

/** Filler/stop words dropped from multi-term queries so natural questions match core terms. */
export const QUERY_STOP_WORDS = new Set([
	'一下', '那个', '这个', '怎么', '如何', '为什么', '请问', '什么', '帮我', '帮忙',
	'看看', '看一下', '查下', '查一下', '这些', '那些', '哪里', '哪儿', '放哪', '放哪儿',
	'放哪里', '放在', '放', '在哪', '在哪里', '在哪儿', '哪', '里', '的', '地', '得', '了',
	'吗', '呢', '啊', '吧', '呀', '哦', '嘛', '是', '在', '有', '把', '被', '给',
	'让', '请', '我', '你', '他', '它', '我们', '你们', '他们', '咱们', '自己',
	'已经', '现在', '目前', '刚刚', '最近', '今天', '昨天', '可以', '能否', '是否',
	'应该', '关于', '有关', '需要', '想要', '上次', '之前', '以前', '当初', '记得',
	'确认', '再确认',
	'the', 'this', 'that', 'with', 'from', 'have', 'what', 'when', 'where', 'how',
	'why', 'please', 'help', 'a', 'an', 'is', 'are', 'to', 'in', 'of', 'for', 'on',
])

let zhSegmenter = null
function getSegmenter() {
	if (zhSegmenter === null && typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
		try {
			zhSegmenter = new Intl.Segmenter('zh-CN', { granularity: 'word' })
		} catch {
			zhSegmenter = false
		}
	}
	return zhSegmenter || null
}

function splitAsciiIdentifier(token) {
	const out = []
	const lower = token.toLowerCase()
	out.push(lower)
	const parts = token
		.replace(CAMEL_SPLIT_RE, '$1 $2')
		.split(/[_\s]+/)
		.map((part) => part.toLowerCase())
		.filter((part) => part.length > 0 && part !== lower)
	for (const part of parts) out.push(part)
	// Also split alpha+digit boundaries like `240px` -> `240`, `px`.
	const alphaNum = lower.match(/[a-z]+|[0-9]+/g)
	if (alphaNum && alphaNum.length > 1) {
		for (const part of alphaNum) {
			if (part !== lower) out.push(part)
		}
	}
	return out
}

function emitCjkRun(run, out) {
	const chars = Array.from(run)
	if (chars.length === 1) {
		out.push(chars[0])
		return
	}
	// Overlapping bi-grams cover every >=2-char Chinese substring deterministically.
	for (let i = 0; i < chars.length - 1; i += 1) {
		out.push(chars[i] + chars[i + 1])
	}
	// Also add Intl.Segmenter word tokens (useful for 3+ char proper nouns and
	// 1-char standalone words inside a run).
	const seg = getSegmenter()
	if (seg) {
		for (const item of seg.segment(run)) {
			if (!item.isWordLike) continue
			const w = item.segment
			if (w.length !== 2) out.push(w)
		}
	}
}

/**
 * Convert document text into a space-delimited token string for `raw_fts_seg`.
 *
 * @param text - raw fragment or Markdown chunk text.
 * @returns space-separated normalized tokens.
 */
export function tokenizeForIndex(text) {
	if (typeof text !== 'string' || text === '') return ''
	const bounded = text.length > MAX_INDEX_CHARS ? text.slice(0, MAX_INDEX_CHARS) : text
	const tokens = []

	CJK_RUN_RE.lastIndex = 0
	let match
	while ((match = CJK_RUN_RE.exec(bounded)) !== null) {
		emitCjkRun(match[0], tokens)
	}

	ASCII_RUN_RE.lastIndex = 0
	while ((match = ASCII_RUN_RE.exec(bounded)) !== null) {
		for (const part of splitAsciiIdentifier(match[0])) {
			tokens.push(part)
		}
	}

	return tokens.join(' ')
}

function quoteFtsToken(token) {
	return '"' + token.replace(/"/g, '') + '"'
}

/**
 * Split one continuous mixed/CJK chunk into natural word segments while
 * preserving compound nouns (`数据库`, `服务器`, `锁库`, `下拉菜单`) and
 * alphanumeric+CJK unit anchors (`D盘`, `30天`).
 */
function segmentChunkPreservingCompounds(chunk) {
	const seg = getSegmenter()
	const rawParts = []

	if (seg) {
		// Split at ASCII/CJK boundaries first so ICU never merges/splits across scripts awkwardly.
		const scriptRuns = chunk.match(/[\u3400-\u9fff\uf900-\ufaff]+|[A-Za-z0-9_.-]+/g) ?? []
		for (const run of scriptRuns) {
			if (ASCII_WORD_RE.test(run)) {
				rawParts.push(run)
				continue
			}
			for (const item of seg.segment(run)) {
				if (!item.isWordLike) continue
				const w = item.segment.trim()
				if (w !== '') rawParts.push(w)
			}
		}
	} else {
		const runs = chunk.match(/[\u3400-\u9fff\uf900-\ufaff]+|[A-Za-z0-9_.-]+/g) ?? []
		for (const run of runs) rawParts.push(run)
	}

	// Merge adjacent tokens that form known compound nouns or alphanumeric+CJK unit anchors.
	const merged = []
	for (let i = 0; i < rawParts.length; i += 1) {
		const cur = rawParts[i]
		// 3-token compound check (e.g. `下` + `拉` + `菜单` -> `下拉菜单`)
		if (i + 2 < rawParts.length && HAS_CJK_RE.test(cur)) {
			const tri = cur + rawParts[i + 1] + rawParts[i + 2]
			if (COMPOUND_NOUNS.has(tri)) {
				merged.push(tri)
				i += 2
				continue
			}
		}
		// 2-token compound check (e.g. `数据` + `库` -> `数据库`, `锁` + `库` -> `锁库`)
		if (i + 1 < rawParts.length && HAS_CJK_RE.test(cur) && HAS_CJK_RE.test(rawParts[i + 1])) {
			const pair = cur + rawParts[i + 1]
			if (COMPOUND_NOUNS.has(pair)) {
				merged.push(pair)
				i += 1
				continue
			}
		}
		// Alphanumeric + 1-char CJK unit anchor (e.g. `D` + `盘` -> `D盘`, `30` + `天` -> `30天`)
		if (
			i + 1 < rawParts.length &&
			/^[A-Za-z0-9_]+$/.test(cur) &&
			CJK_CHAR_RE.test(rawParts[i + 1]) &&
			ALNUM_CJK_UNITS.has(rawParts[i + 1])
		) {
			merged.push(cur + rawParts[i + 1])
			i += 1
			continue
		}
		merged.push(cur)
	}

	return merged
}

/**
 * Segment a free-text query or natural-language prompt into deduplicated,
 * compound-preserving search terms with filler stop-words removed.
 *
 * @param text - query or cleaned prose string.
 * @param options - `{ dropStopWords?: boolean, dropLooseSingleCjk?: boolean }`.
 * @returns array of normalized query clauses in appearance order.
 */
export function extractSearchTerms(text, options = {}) {
	if (typeof text !== 'string') return []
	const cleaned = text.replace(/["'`()*:^~+-]/g, ' ').trim()
	if (!cleaned) return []

	const dropStopWords = options.dropStopWords !== false
	const dropLooseSingleCjk = options.dropLooseSingleCjk === true

	const rawTokens = []
	for (const piece of cleaned.split(/\s+/)) {
		if (!piece) continue
		if (ASCII_WORD_RE.test(piece)) {
			rawTokens.push(piece)
		} else {
			for (const tok of segmentChunkPreservingCompounds(piece)) {
				rawTokens.push(tok)
			}
		}
	}
	if (rawTokens.length === 0) return []

	let filtered = rawTokens
	if (dropStopWords) {
		const kept = rawTokens.filter((tok) => !QUERY_STOP_WORDS.has(tok.toLowerCase()))
		if (kept.length > 0) filtered = kept
	}

	if (dropLooseSingleCjk && filtered.length > 1) {
		const nonSingle = filtered.filter((tok) => !CJK_CHAR_RE.test(tok) && !/^[a-z0-9]$/i.test(tok))
		if (nonSingle.length > 0) filtered = nonSingle
	}

	const out = []
	const seen = new Set()
	for (const tok of filtered) {
		const key = tok.toLowerCase()
		if (seen.has(key)) continue
		seen.add(key)
		out.push(tok)
	}
	return out
}

/**
 * Turn one word/compound query clause into an FTS5 token conjunction.
 *
 * Because `extractSearchTerms` has already split continuous Chinese into
 * natural words (preserving compounds like `数据库`), this never generates
 * cross-word garbage bi-grams.
 */
function clauseToFtsExpr(clause) {
	const parts = []
	const seen = new Set()
	const push = (t) => {
		if (!t || seen.has(t)) return
		seen.add(t)
		parts.push(quoteFtsToken(t))
	}

	CJK_RUN_RE.lastIndex = 0
	let match
	while ((match = CJK_RUN_RE.exec(clause)) !== null) {
		const chars = Array.from(match[0])
		if (chars.length === 1) {
			push(chars[0])
		} else {
			const total = chars.length - 1
			if (total <= MAX_QUERY_BIGRAMS) {
				for (let i = 0; i < total; i += 1) push(chars[i] + chars[i + 1])
			} else {
				const step = (total - 1) / (MAX_QUERY_BIGRAMS - 1)
				for (let k = 0; k < MAX_QUERY_BIGRAMS; k += 1) {
					const idx = Math.round(k * step)
					push(chars[idx] + chars[idx + 1])
				}
			}
		}
	}

	ASCII_RUN_RE.lastIndex = 0
	while ((match = ASCII_RUN_RE.exec(clause)) !== null) {
		push(match[0].toLowerCase())
	}

	if (parts.length === 0) return null
	return parts.length === 1 ? parts[0] : '(' + parts.join(' AND ') + ')'
}

function combinations(items, k) {
	const out = []
	const cur = []
	const walk = (start) => {
		if (cur.length === k) {
			out.push([...cur])
			return
		}
		for (let i = start; i <= items.length - (k - cur.length); i += 1) {
			cur.push(items[i])
			walk(i + 1)
			cur.pop()
		}
	}
	walk(0)
	return out
}

/**
 * Build graded FTS5 MATCH expressions for `raw_fts_seg` from a free-text query:
 * - `andMatch`: strict conjunction of all core word clauses
 * - `quorumMatch`: relaxed conjunction requiring `ceil(0.6 * n)` core clauses (for `n >= 3`)
 * - `orMatch`: ranked OR fallback across clauses (for `n >= 2`)
 *
 * @param query - raw query string.
 * @returns `{ andMatch, quorumMatch, orMatch, clauseCount, clauses, hasSingleCjk }` or `null`.
 */
export function buildSegmentedQuery(query) {
	const clauses = extractSearchTerms(query, { dropStopWords: true })
	if (clauses.length === 0) return null

	const exprs = []
	const validClauses = []
	let hasSingleCjk = false
	for (const clause of clauses) {
		if (CJK_CHAR_RE.test(clause)) hasSingleCjk = true
		const expr = clauseToFtsExpr(clause)
		if (expr !== null) {
			exprs.push(expr)
			validClauses.push(clause)
		}
	}
	if (exprs.length === 0) return null

	const n = exprs.length
	const andMatch = n === 1 ? exprs[0] : exprs.join(' AND ')
	const orMatch = n > 1 ? exprs.join(' OR ') : null

	let quorumMatch = null
	if (n >= 3) {
		const coreExprs = exprs.length <= MAX_QUORUM_CLAUSES
			? exprs
			: exprs
					.map((expr, idx) => ({ expr, len: Array.from(validClauses[idx]).length, idx }))
					.sort((a, b) => (b.len > 1 ? 1 : 0) - (a.len > 1 ? 1 : 0) || a.idx - b.idx)
					.slice(0, MAX_QUORUM_CLAUSES)
					.sort((a, b) => a.idx - b.idx)
					.map((entry) => entry.expr)
		const quorumK = Math.ceil(0.6 * coreExprs.length)
		if (quorumK < coreExprs.length && quorumK >= 2) {
			quorumMatch = combinations(coreExprs, quorumK)
				.map((combo) => '(' + combo.join(' AND ') + ')')
				.join(' OR ')
		}
	}

	return {
		andMatch,
		quorumMatch,
		orMatch,
		clauseCount: n,
		clauses: validClauses,
		hasSingleCjk,
	}
}
