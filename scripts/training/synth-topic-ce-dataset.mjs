#!/usr/bin/env node
/**
 * Synthetic topic-chunk training data for the bilingual micro Cross-Encoder.
 * Generates Markdown topics with several sections/bullets and queries that target
 * exactly one bullet, then builds BOTH whole-topic and section-chunk candidate groups
 * (positive section vs sibling sections / other topics; all-negative groups keep the
 * right topic as a hard negative when the asked detail is absent).
 *
 * Usage:
 *   node scripts/training/synth-topic-ce-dataset.mjs --model workbuddy-ai/deepseek-v4.1-flash --limit 96 --concurrency 6 --out ...
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createEvalEmbedder } from '../eval-embedder.mjs'
import { stripTopicMarkdownForRerank } from '../../src/rerank-protocol.js'

const DEFAULT_URL = process.env.SYNTH_LLM_URL || 'http://127.0.0.1:3425/v1'
const DEFAULT_MODEL = process.env.SYNTH_LLM_MODEL || 'auto/deepseek-v4.1-flash'
const DEFAULT_KEY = process.env.SYNTH_LLM_KEY || 'magpie'

const DOMAINS = [
	['值班排班与告警处理规范', 'zh'], ['数据库变更审批流程', 'zh'], ['线上故障复盘制度', 'zh'], ['客服工单分级与升级规则', 'zh'],
	['发版与灰度发布规范', 'zh'], ['代码评审约定', 'zh'], ['测试环境使用规范', 'zh'], ['生产环境权限管理', 'zh'],
	['日志与监控告警规范', 'zh'], ['数据备份与恢复演练', 'zh'], ['用户隐私与数据脱敏规则', 'zh'], ['接口设计约定', 'zh'],
	['前端组件与样式规范', 'zh'], ['移动端发布流程', 'zh'], ['多语言文案管理', 'zh'], ['文档写作与评审规范', 'zh'],
	['需求评审与排期流程', 'zh'], ['项目目录与分支命名规范', 'zh'], ['依赖升级与安全扫描', 'zh'], ['性能压测与容量规划', 'zh'],
	['缓存使用规范', 'zh'], ['消息队列使用规范', 'zh'], ['定时任务与批处理规范', 'zh'], ['新人入职与权限开通流程', 'zh'],
	['离职与权限回收流程', 'zh'], ['报销与采购审批规则', 'zh'], ['数据分析与埋点规范', 'zh'], ['搜索与推荐配置规范', 'zh'],
	['内容审核与风控规则', 'zh'], ['客服话术与退款政策', 'zh'], ['会员积分与优惠券规则', 'zh'], ['活动上线检查清单', 'zh'],
	['发票与财务对账流程', 'zh'], ['合同与法务审批规范', 'zh'], ['招聘面试与评估标准', 'zh'], ['绩效考核与晋升流程', 'zh'],
	['团队会议与沟通约定', 'zh'], ['知识库维护与过期清理', 'zh'], ['桌面与设备管理规范', 'zh'], ['账号密码与密钥管理', 'zh'],
	['开源许可证使用规范', 'zh'], ['视频与图片素材规范', 'zh'], ['邮件与通知模板规范', 'zh'], ['线下活动组织规范', 'zh'],
	['供应商管理与验收规范', 'zh'], ['客户投诉处理流程', 'zh'], ['个人学习与时间管理习惯', 'zh'], ['远程办公与在线响应约定', 'zh'],
	['on-call escalation policy', 'en'], ['database migration checklist', 'en'], ['incident postmortem process', 'en'], ['support ticket triage rules', 'en'],
	['release and canary rollout policy', 'en'], ['code review guidelines', 'en'], ['staging environment usage rules', 'en'], ['production access control', 'en'],
	['logging and alerting conventions', 'en'], ['backup and restore drills', 'en'], ['data privacy and masking rules', 'en'], ['API design conventions', 'en'],
	['frontend component and style guide', 'en'], ['mobile release checklist', 'en'], ['localization and copy management', 'en'], ['documentation style guide', 'en'],
	['product requirement review process', 'en'], ['branch and commit naming rules', 'en'], ['dependency upgrade and security scan policy', 'en'], ['load testing and capacity planning', 'en'],
	['caching guidelines', 'en'], ['message queue usage rules', 'en'], ['scheduled jobs and batch processing policy', 'en'], ['new hire onboarding and access setup', 'en'],
	['offboarding and access removal checklist', 'en'], ['expense and procurement approval rules', 'en'], ['analytics event tracking spec', 'en'], ['search and recommendation config rules', 'en'],
	['content moderation guidelines', 'en'], ['customer support and refund policy', 'en'], ['loyalty points and coupon rules', 'en'], ['campaign launch checklist', 'en'],
	['invoicing and finance reconciliation process', 'en'], ['contract and legal review workflow', 'en'], ['recruiting and interview rubric', 'en'], ['performance review and promotion process', 'en'],
	['team meeting and communication norms', 'en'], ['knowledge base maintenance policy', 'en'], ['device and workstation management rules', 'en'], ['credentials and secret management policy', 'en'],
	['open source license compliance rules', 'en'], ['media asset guidelines', 'en'], ['email and notification templates', 'en'], ['offline event planning guide', 'en'],
	['vendor selection and acceptance process', 'en'], ['customer complaint handling procedure', 'en'], ['personal learning and time management habits', 'en'], ['remote work and availability policy', 'en'],
]

function flagValue(argv, name) { const prefix = name + '='; for (let i = 0; i < argv.length; i += 1) { const a = argv[i]; if (a === name && i + 1 < argv.length) return argv[i + 1]; if (a.startsWith(prefix)) return a.slice(prefix.length) } return undefined }
function cosine(a, b) { if (!a || !b || a.length !== b.length) return 0; let dot = 0, na = 0, nb = 0; for (let i = 0; i < a.length; i += 1) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i] } return dot / (Math.sqrt(na * nb) || 1) }
function extractJsonObject(raw) { if (typeof raw !== 'string') return null; const trimmed = raw.trim(); const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i); const body = fenced ? fenced[1].trim() : trimmed; const start = body.indexOf('{'); const end = body.lastIndexOf('}'); if (start < 0 || end <= start) return null; try { return JSON.parse(body.slice(start, end + 1)) } catch { return null } }

function buildPrompt(domainName, lang) {
	const langInstr = lang === 'en' ? 'Write all headings and bullets in concise technical English.' : 'Write all headings and bullets in concise technical Chinese.'
	const crossInstr = lang === 'en' ? 'write natural Chinese questions with ZERO English keywords copied from the bullets' : 'write natural English questions with ZERO Chinese characters or copied keywords'
	return `You are generating training data for a bilingual (ZH/EN) Cross-Encoder reranker used by an AI assistant's long-term memory system. The reranker must score whether a multi-bullet topic section answers a user question, without being distracted by other bullets in the same section or other sections.

Topic domain: "${domainName}" (${lang === 'en' ? 'English topic' : 'Chinese topic'}). ${langInstr}

Requirements:
1. Generate ONE realistic Markdown topic named after the domain, with exactly 3 sections (headings) and 2-3 concise bullets per section. Every bullet must state a concrete, specific rule/value/policy (numbers, units, time windows, thresholds, roles, formats). Total content should stay compact (roughly <= 260 characters for Chinese, <= 420 characters for English).
2. Generate exactly 8 realistic user queries:
   - 2 kind="cross_lingual": each targets ONE specific section+bullet, asks about its content in the OTHER language (${crossInstr}).
   - 2 kind="paraphrase": same language as the topic, colloquial/pain-point wording, targeting ONE specific section+bullet, avoid copying heading words verbatim.
   - 1 kind="direct": natural same-language question targeting ONE specific section+bullet.
   - 1 kind="unconfigured_detail": asks about a realistic specific detail/config of the SAME topic domain that is NOT covered by any bullet (all-negative, section=-1, bullet=-1).
   - 1 kind="already_stated_followup": states a concrete numeric value from one bullet and asks why/troubleshooting (the answer is already stated; all-negative, section=-1, bullet=-1).
   - 1 kind="general_theory": asks a general concept/how-to question not answered by the topic (all-negative, section=-1, bullet=-1).
For positive queries, "section" is the 0-based section index and "bullet" is the 0-based bullet index inside that section that contains the answer.

Return ONLY valid JSON with this exact schema:
{
  "topic_name": "short-kebab-or-slug-name (as referenced by our team)",
  "title": "...",
  "sections": [
    { "heading": "...", "bullets": ["...", "..."] },
    { "heading": "...", "bullets": ["...", "..."] },
    { "heading": "...", "bullets": ["...", "..."] }
  ],
  "queries": [
    { "kind": "cross_lingual|paraphrase|direct|unconfigured_detail|already_stated_followup|general_theory", "section": 0, "bullet": 1, "query": "..." }
  ]
}`
}

async function callLLM({ url, model, apiKey, prompt, retries = 4 }) {
	const endpoint = `${url.replace(/\/+$/, '')}/chat/completions`
	let lastErr = null
	for (let attempt = 1; attempt <= retries; attempt += 1) {
		try {
			const res = await fetch(endpoint, {
				method: 'POST',
				signal: AbortSignal.timeout(240000),
				headers: { 'Content-Type': 'application/json', ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
				body: JSON.stringify({ model, messages: [{ role: 'user', content: prompt }], temperature: 0.7, max_tokens: 4096 }),
			})
			if (!res.ok) { const txt = await res.text().catch(() => ''); throw new Error(`HTTP ${res.status}: ${txt.slice(0, 160)}`) }
			const json = await res.json()
			const content = json.choices?.[0]?.message?.content || ''
			const parsed = extractJsonObject(content)
			if (!parsed || !Array.isArray(parsed.sections) || parsed.sections.length < 2 || !Array.isArray(parsed.queries) || parsed.queries.length < 6) throw new Error(`Invalid JSON schema (sections=${parsed?.sections?.length}, queries=${parsed?.queries?.length})`)
			return parsed
		} catch (err) { lastErr = err; await new Promise((r) => setTimeout(r, 1200 * attempt)) }
	}
	throw lastErr
}

function normalizeTopic(domainName, lang, parsed, variantIdx = 0) {
	const sections = parsed.sections.slice(0, 4).map((s) => ({ heading: String(s.heading || '').trim(), bullets: (Array.isArray(s.bullets) ? s.bullets : []).map((b) => String(b || '').trim()).filter(Boolean).slice(0, 4) })).filter((s) => s.heading && s.bullets.length >= 2)
	if (sections.length < 2) return null
	const slug = String(parsed.topic_name || domainName).toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, '_').slice(0, 40) || 'topic'
	const title = String(parsed.title || domainName).trim()
	const fullDoc = stripTopicMarkdownForRerank(`${slug} ${title} ${sections.flatMap((s) => [s.heading, ...s.bullets]).join(' ')}`, 420)
	const sectionDocs = sections.map((s) => stripTopicMarkdownForRerank(`${slug} ${s.heading} ${s.bullets.join(' ')}`, 260))
	const queries = parsed.queries.slice(0, 12).map((q) => {
		const kind = String(q.kind || '').trim() || 'direct'
		const query = String(q.query || '').trim()
		const isNeg = ['unconfigured_detail', 'already_stated_followup', 'general_theory'].includes(kind)
		let section = Number.isInteger(q.section) ? q.section : -1
		let bullet = Number.isInteger(q.bullet) ? q.bullet : -1
		if (!isNeg && (section < 0 || section >= sections.length || bullet < 0 || bullet >= sections[section].bullets.length)) return null
		if (query.length < 8) return null
		return { kind, query, section: isNeg ? -1 : section, bullet: isNeg ? -1 : bullet, all_negative: isNeg }
	}).filter(Boolean)
	if (queries.length < 6) return null
	return { slug, domain: domainName, fact_lang: lang, title, sections, fullDoc, sectionDocs, queries, variant: variantIdx, group_id: `${slug}_v${variantIdx}` }
}

function buildGroups(topics) {
	const groups = []
	const n = topics.length
	for (let i = 0; i < n; i += 1) {
		const t = topics[i]
		const otherTopics = [1, 2, 3].map((d) => topics[(i + d * 7) % n]).filter((o) => o && o.slug !== t.slug)
		if (otherTopics.length < 2) continue
		for (let qi = 0; qi < t.queries.length; qi += 1) {
			const q = t.queries[qi]
			const negWhole = otherTopics.slice(0, 3).map((o) => ({ doc: o.fullDoc, label: 0, neg_type: o.slug === t.slug ? 'same_topic_missing_detail' : 'other_topic' }))
			// Whole-topic candidates: own topic (labeled 1 only when a bullet truly answers) + other topics.
			const wholeCands = [
				{ doc: t.fullDoc, label: q.all_negative ? 0 : 1, neg_type: q.all_negative ? 'same_topic_missing_detail' : 'positive' },
				...negWhole.slice(0, Math.min(3, otherTopics.length)).map((c) => ({ ...c, doc: c.doc })),
			]
			groups.push({ group_id: `${t.group_id}_q${qi}_whole`, domain: t.domain, fact_lang: t.fact_lang, kind: q.kind, doc_style: 'whole_topic', all_negative: q.all_negative, query: q.query, candidates: wholeCands })
			// Section-chunk candidates: one section (positive when targeted) vs sibling sections + one other-topic section.
			let sectionCands
			if (q.all_negative) {
				sectionCands = t.sectionDocs.map((doc) => ({ doc, label: 0, neg_type: 'same_topic_sibling_section' }))
				sectionCands.push({ doc: otherTopics[0].sectionDocs[0], label: 0, neg_type: 'other_topic_section' })
			} else {
				sectionCands = t.sectionDocs.map((doc, si) => ({ doc, label: si === q.section ? 1 : 0, neg_type: si === q.section ? 'positive' : 'same_topic_sibling_section' }))
				sectionCands.push({ doc: otherTopics[0].sectionDocs[qi % otherTopics[0].sectionDocs.length], label: 0, neg_type: 'other_topic_section' })
			}
			// Remove accidental duplicate docs while preserving the positive.
			const seen = new Set(); const uniq = []
			for (const c of sectionCands) { if (!c.doc || seen.has(c.doc)) continue; seen.add(c.doc); uniq.push(c) }
			if (uniq.length >= 2) groups.push({ group_id: `${t.group_id}_q${qi}_section`, domain: t.domain, fact_lang: t.fact_lang, kind: q.kind, doc_style: 'section', all_negative: q.all_negative, query: q.query, candidates: uniq })
		}
	}
	return groups
}

function buildBlacklist() {
	const readFixture = (name) => JSON.parse(readFileSync(new URL('../../test/fixtures/' + name, import.meta.url), 'utf8'))
	const gate = readFixture('proactive-precision-eval.json')
	const v2 = readFixture('proactive-recall-bench.json')
	const unified = readFixture('proactive-unified-bench.json')
	const texts = []
	for (const c of gate.cases || []) texts.push(c.prompt)
	for (const c of gate.crosslingualAndParaphrase || []) texts.push(c.prompt)
	for (const list of [gate.corpus?.facts, gate.crosslingualCorpus?.facts, v2.corpus?.facts, unified.corpus?.facts]) for (const f of list || []) texts.push(`${f.subject} · ${f.predicate}：${f.object}`)
	for (const c of v2.positives || []) texts.push(c.prompt)
	for (const c of v2.hardNegatives || []) texts.push(c.prompt)
	for (const c of v2.genericControls || []) texts.push(c.prompt)
	for (const c of v2.cognitiveTraps || []) texts.push(c.prompt)
	for (const list of [unified.positives, unified.hardNegatives, unified.genericControls, unified.cognitiveTraps]) for (const c of list || []) texts.push(c.prompt)
	for (const list of [gate.corpus?.topics, v2.corpus?.topics, unified.corpus?.topics]) for (const t of list || []) { texts.push(`${t.topic} · ${t.content}`); texts.push(stripTopicMarkdownForRerank(`${t.topic} ${t.content}`, 420)) }
	return [...new Set(texts.filter(Boolean))]
}

async function runDedupe(rawPath, cleanPath, threshold = 0.72) {
	const blacklist = buildBlacklist()
	const emb = await createEvalEmbedder({ requireRealModel: true })
	const blVecs = []
	for (const txt of blacklist) blVecs.push(await emb.embedQuery(txt))
	const isTooClose = (vec) => { for (const bv of blVecs) if (cosine(vec, bv) >= threshold) return true; return false }
	const lines = readFileSync(rawPath, 'utf8').split(/\r?\n/).filter(Boolean)
	const kept = []; const docCache = new Map(); let droppedQuery = 0, droppedDoc = 0
	for (const line of lines) {
		const g = JSON.parse(line)
		if (isTooClose(await emb.embedQuery(g.query))) { droppedQuery += 1; continue }
		let blocked = false
		for (const c of g.candidates || []) { let v = docCache.get(c.doc); if (!v) { v = await emb.embedPassage(c.doc); docCache.set(c.doc, v) } if (isTooClose(v)) { blocked = true; break } }
		if (blocked) { droppedDoc += 1; continue }
		kept.push(JSON.stringify(g))
	}
	writeFileSync(cleanPath, kept.join('\n') + (kept.length ? '\n' : ''), 'utf8')
	return { total: lines.length, kept: kept.length, droppedQuery, droppedDoc, blacklistSize: blacklist.length }
}

async function main() {
	const argv = process.argv.slice(2)
	const url = flagValue(argv, '--url') || DEFAULT_URL
	const model = flagValue(argv, '--model') || DEFAULT_MODEL
	const apiKey = flagValue(argv, '--api-key') || DEFAULT_KEY
	const limit = Math.min(DOMAINS.length, Math.max(1, Number(flagValue(argv, '--limit') || DOMAINS.length)))
	const concurrency = Math.max(1, Number(flagValue(argv, '--concurrency') || 4))
	const outPath = resolve(flagValue(argv, '--out') || join(tmpdir(), 'memora_ce_topic_raw.jsonl'))
	const cleanPath = resolve(flagValue(argv, '--clean-out') || outPath.replace(/\.jsonl$/i, '.clean.jsonl'))
	const skipDedupe = argv.includes('--skip-dedupe')
	const dedupeOnly = argv.includes('--dedupe-only')
	mkdirSync(dirname(outPath), { recursive: true })
	if (!dedupeOnly) {
		const done = new Set()
		if (existsSync(outPath)) { for (const line of readFileSync(outPath, 'utf8').split(/\r?\n/).filter(Boolean)) { try { const g = JSON.parse(line); if (g.topic_name) done.add(`${g.fact_lang}::${g.domain}`) } catch {} } }
		const selected = DOMAINS.slice(0, limit)
		const tasks = selected.filter(([name, lang]) => !done.has(`${lang}::${name}`))
		console.log(`Synthesizing ${tasks.length} topic-batches (model=${model}, concurrency=${concurrency}) -> ${outPath}`)
		let cursor = 0, ok = 0, fail = 0
		async function worker() {
			while (cursor < tasks.length) {
				const idx = cursor; cursor += 1
				const [domainName, lang] = tasks[idx]
				try {
					const parsed = await callLLM({ url, model, apiKey, prompt: buildPrompt(domainName, lang) })
					const norm = normalizeTopic(domainName, lang, parsed)
					if (!norm) { fail += 1; continue }
					appendFileSync(outPath, JSON.stringify({ domain: domainName, fact_lang: lang, topic_name: norm.slug, title: norm.title, sections: norm.sections, queries: norm.queries }) + '\n', 'utf8')
					ok += 1
					if ((ok + fail) % 5 === 0 || ok + fail === tasks.length) console.log(`  [${ok + fail}/${tasks.length}] ok=${ok} fail=${fail} (last: ${domainName})`)
				} catch (err) { fail += 1; console.warn(`  [FAIL] ${domainName}: ${err.message}`) }
			}
		}
		await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, tasks.length)) }, () => worker()))
		console.log(`Topic synthesis finished: ok=${ok}, fail=${fail}`)
	}
	if (!dedupeOnly) {
		// Rebuild deterministic groups from all synthesized topics so cross-topic distractors are available.
		const topics = []
		for (const line of readFileSync(outPath, 'utf8').split(/\r?\n/).filter(Boolean)) {
			try { const raw = JSON.parse(line); if (!raw.sections) continue; const norm = normalizeTopic(raw.domain, raw.fact_lang, { topic_name: raw.topic_name, title: raw.title, sections: raw.sections, queries: raw.queries }); if (norm) topics.push(norm) } catch {}
		}
		const groups = buildGroups(topics)
		const groupsPath = outPath.replace(/\.jsonl$/i, '.groups.jsonl')
		writeFileSync(groupsPath, groups.map((g) => JSON.stringify(g)).join('\n') + (groups.length ? '\n' : ''), 'utf8')
		console.log(`Built ${groups.length} topic training groups from ${topics.length} topics -> ${groupsPath}`)
	}
	const groupsPath = outPath.replace(/\.jsonl$/i, '.groups.jsonl')
	if (!skipDedupe && existsSync(groupsPath)) {
		console.log('Running v3 embedding blacklist dedupe for topic groups...')
		const stats = await runDedupe(groupsPath, cleanPath, 0.72)
		console.log(`Dedupe complete: total=${stats.total}, kept=${stats.kept}, droppedQuery=${stats.droppedQuery}, droppedDoc=${stats.droppedDoc} (blacklist=${stats.blacklistSize}) -> ${cleanPath}`)
	}
}

main().catch((err) => { console.error(err); process.exit(1) })
