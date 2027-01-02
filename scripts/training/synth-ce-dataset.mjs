#!/usr/bin/env node
/**
 * Offline synthetic training data generator + dual-benchmark blacklist deduplicator
 * for the dsh-memora 6L x 384d bilingual micro Cross-Encoder reranker.
 *
 * Uses local OpenAI-compatible gateway (default: magpie `http://127.0.0.1:3425/v1`
 * with `auto/deepseek-v4.1-flash`) to generate high-density multi-slot entity groups
 * containing:
 *   - Cross-lingual de-jargonized positives (ZH->EN, EN->ZH)
 *   - Colloquial/causal paraphrase positives + noisy code/log positives
 *   - Same-entity other-slot hard negatives
 *   - Pure-negative groups (all label=0): unconfigured_slot, known_config_followup,
 *     competitor_conflict, and same_entity_theory_or_err
 *
 * Automatically deduplicates all generated queries and facts against both holdout
 * fixtures (`proactive-precision-eval.json` and `proactive-recall-bench.json`)
 * using real v3 embeddings (`cos >= 0.72` dropped) to guarantee zero benchmark leakage.
 *
 * Usage:
 *   node scripts/training/synth-ce-dataset.mjs --limit 5 --out %TEMP%\ce_sample.jsonl
 *   node scripts/training/synth-ce-dataset.mjs --model workbuddy-ai/deepseek-v4.1-flash --limit 160 --variant-start 2 --variants 2 --concurrency 6 --out D:\ce_train.jsonl
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

import { createEvalEmbedder } from '../eval-embedder.mjs'

const DEFAULT_URL = process.env.SYNTH_LLM_URL || 'http://127.0.0.1:3425/v1'
const DEFAULT_MODEL = process.env.SYNTH_LLM_MODEL || 'auto/deepseek-v4.1-flash'
const DEFAULT_KEY = process.env.SYNTH_LLM_KEY || 'magpie'

// 160 diverse software engineering, infra, data, frontend, mobile, AI & personal preference domains
// (deliberately broad and disjoint from legacy 61-case & v2 200-case holdout specifics)
const DOMAINS = [
	['WebSocket gateway', 'en'], ['MinIO object cluster', 'en'], ['Consul service mesh', 'en'], ['ArgoCD gitops sync', 'en'],
	['Alertmanager routing', 'en'], ['ClickHouse analytics', 'en'], ['Meilisearch engine', 'en'], ['Prisma ORM client', 'en'],
	['Next.js ISR cache', 'en'], ['Electron auto-updater', 'en'], ['Vite bundler config', 'en'], ['Docker Compose health', 'en'],
	['WireGuard VPN tunnel', 'en'], ['Cloudflare WAF rules', 'en'], ['GitHub Actions runner', 'en'], ['Temporal workflow engine', 'en'],
	['OpenTelemetry collector', 'en'], ['systemd service unit', 'en'], ['Cargo Rust registry', 'en'], ['Python uv package cache', 'en'],
	['RabbitMQ exchange', 'en'], ['MongoDB replica set', 'en'], ['DynamoDB table billing', 'en'], ['AWS SQS fifo queue', 'en'],
	['AWS Lambda cold start', 'en'], ['GCP Cloud Run scaling', 'en'], ['Azure Key Vault secrets', 'en'], ['Traefik ingress router', 'en'],
	['Caddy reverse proxy', 'en'], ['HAProxy load balancer', 'en'], ['Envoy sidecar mesh', 'en'], ['Istio mTLS policy', 'en'],
	['Helm chart deployment', 'en'], ['Vault PKI issuer', 'en'], ['Keycloak realm SSO', 'en'], ['Auth0 tenant rules', 'en'],
	['FastAPI async worker', 'en'], ['Celery task queue', 'en'], ['BullMQ job processor', 'en'], ['Sidekiq worker pool', 'en'],
	['Spring Boot actuator', 'en'], ['Go HTTP server tuning', 'en'], ['Tokio async runtime', 'en'], ['JVM G1GC tuning', 'en'],
	['Node.js cluster mode', 'en'], ['Deno edge runtime', 'en'], ['Bun test runner', 'en'], ['Playwright E2E suite', 'en'],
	['Vitest workspace config', 'en'], ['ESLint flat config', 'en'], ['Prettier formatting', 'en'], ['Storybook build setup', 'en'],
	['Tailwind design tokens', 'en'], ['React Query staleTime', 'en'], ['Redux Toolkit persist', 'en'], ['Vue Pinia store', 'en'],
	['Flutter build flavors', 'en'], ['React Native Hermes', 'en'], ['iOS Fastlane signing', 'en'], ['Android Gradle cache', 'en'],
	['GraphQL Apollo cache', 'en'], ['tRPC batching link', 'en'], ['Swagger OpenAPI spec', 'en'], ['Protobuf schema lint', 'en'],
	['DuckDB local analytics', 'en'], ['Apache Airflow DAGs', 'en'], ['dbt warehouse models', 'en'], ['Spark executor memory', 'en'],
	['Flink checkpointing', 'en'], ['Vector DB Qdrant index', 'en'], ['Milvus HNSW params', 'en'], ['vLLM inference server', 'en'],
	['Ollama local model', 'en'], ['Langfuse trace logger', 'en'], ['PostHog product events', 'en'], ['Datadog log pipeline', 'en'],
	['Grafana dashboard alerts', 'en'], ['Loki log retention', 'en'], ['Jaeger span sampling', 'en'], ['PagerDuty escalation', 'en'],

	['实时聊天长连接网关', 'zh'], ['对象存储分层归档', 'zh'], ['微服务注册中心', 'zh'], ['GitOps 持续部署流水线', 'zh'],
	['告警静默与值班排班', 'zh'], ['实时数仓写入管道', 'zh'], ['站内全文搜索引擎', 'zh'], ['ORM 连接池与事务超时', 'zh'],
	['服务端渲染缓存策略', 'zh'], ['桌面客户端静默更新', 'zh'], ['前端打包分包策略', 'zh'], ['容器健康探针与重启', 'zh'],
	['内网办公 VPN 隧道', 'zh'], ['边缘防火墙限流规则', 'zh'], ['持续集成缓存清理', 'zh'], ['长周期异步工作流引擎', 'zh'],
	['分布式链路采集网关', 'zh'], ['Linux 守护进程资源限制', 'zh'], ['私有制品库代理策略', 'zh'], ['定时对账批处理任务', 'zh'],
	['消息中间件死信巡检', 'zh'], ['文档型数据库分片键', 'zh'], ['分布式全局发号器', 'zh'], ['云函数冷启动预热', 'zh'],
	['跨云密钥托管服务', 'zh'], ['入口流量灰度染色', 'zh'], ['零信任内网鉴权网关', 'zh'], ['统一单点登录中心', 'zh'],
	['异步队列并发消费组', 'zh'], ['推荐系统特征缓存', 'zh'], ['风控反欺诈规则引擎', 'zh'], ['支付渠道路由降级', 'zh'],
	['清结算账务日终核对', 'zh'], ['商品库存扣减防超卖', 'zh'], ['优惠券核销幂等校验', 'zh'], ['秒杀活动令牌桶限流', 'zh'],
	['会员积分过期清零', 'zh'], ['站内信与邮件触达频控', 'zh'], ['音视频转码集群队列', 'zh'], ['实时弹幕敏感词过滤', 'zh'],
	['直播推流鉴权签名', 'zh'], ['地图轨迹纠偏与压缩', 'zh'], ['物联网设备心跳保活', 'zh'], ['边缘节点固件差分升级', 'zh'],
	['多租户数据隔离方案', 'zh'], ['企业级审计导出合规', 'zh'], ['工单流转 SLA 升级规则', 'zh'], ['客服机器人转人工阈值', 'zh'],
	['自动化压测流量回放', 'zh'], ['混沌工程故障注入演练', 'zh'], ['蓝绿发布数据库兼容', 'zh'], ['多区域灾备切换预案', 'zh'],
	['研发代码评审规范', 'zh'], ['接口变更兼容性约定', 'zh'], ['日志脱敏与隐私合规', 'zh'], ['开源依赖许可证检查', 'zh'],
	['前端埋点上报批量策略', 'zh'], ['弱网环境离线重试队列', 'zh'], ['小程序分包体积管控', 'zh'], ['桌面端本地数据库备份', 'zh'],
	['暗黑模式主题色规范', 'zh'], ['无障碍键盘导航约定', 'zh'], ['多语言文案同步流程', 'zh'], ['数据看板刷新频率规范', 'zh'],
	['模型推理显存预算控制', 'zh'], ['检索增强分段切片策略', 'zh'], ['向量索引离线重算窗口', 'zh'], ['提示词模板版本管理', 'zh'],
	['文档知识库过期清理', 'zh'], ['个人开发快捷键偏好', 'zh'], ['个人代码注释与命名习惯', 'zh'], ['个人文档排版与图表偏好', 'zh'],
	['个人周报与复盘模板', 'zh'], ['个人终端与 Shell 环境', 'zh'], ['个人调试日志输出风格', 'zh'], ['个人 Git 提交信息规范', 'zh'],
	['个人测试驱动开发流程', 'zh'], ['个人代码重构优先级', 'zh'], ['个人性能剖析工具链', 'zh'], ['个人学习笔记归档结构', 'zh'],
]

function flagValue(argv, name) {
	const prefix = name + '='
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i]
		if (arg === name && i + 1 < argv.length) return argv[i + 1]
		if (arg.startsWith(prefix)) return arg.slice(prefix.length)
	}
	return undefined
}

function cosine(a, b) {
	if (!a || !b || a.length !== b.length) return 0
	let dot = 0
	let na = 0
	let nb = 0
	for (let i = 0; i < a.length; i += 1) {
		dot += a[i] * b[i]
		na += a[i] * a[i]
		nb += b[i] * b[i]
	}
	return dot / (Math.sqrt(na) * Math.sqrt(nb) || 1)
}

function extractJsonObject(raw) {
	if (typeof raw !== 'string') return null
	const trimmed = raw.trim()
	const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i)
	const body = fenced ? fenced[1].trim() : trimmed
	const start = body.indexOf('{')
	const end = body.lastIndexOf('}')
	if (start < 0 || end <= start) return null
	try {
		return JSON.parse(body.slice(start, end + 1))
	} catch {
		return null
	}
}

function buildPrompt(domainName, lang, variantIdx) {
	const langInstr =
		lang === 'en'
			? 'Write all 5 facts in concise technical English (subject, predicate, object).'
			: 'Write all 5 facts in concise technical Chinese (subject, predicate, object).'
	const crossInstr =
		lang === 'en'
			? 'For cross_lingual positives, write natural Chinese questions with ZERO English keywords from the fact (de-jargonized).'
			: 'For cross_lingual positives, write natural English questions with ZERO Chinese characters.'
	const angleHint = variantIdx > 0 ? ` Focus on a distinct operational angle (variant #${variantIdx + 1}) with completely different concrete numbers and slots.` : ''

	return `You are generating high-precision training data for a bilingual (ZH/EN) Cross-Encoder reranker used in an AI coding assistant's long-term memory system.

Domain/Entity: "${domainName}" (${lang === 'en' ? 'English facts' : 'Chinese facts'}).${angleHint}

Requirements:
1. Generate exactly 5 distinct, realistic project-memory facts sharing the same domain/entity "${domainName}", covering 5 DIFFERENT configuration/policy slots (with concrete numbers/units/rules). ${langInstr}
2. Generate exactly 8 realistic user queries (groups) tested against these 5 facts:
   - 2 "cross_lingual" positives (each targets 1 specific fact index 0..4). ${crossInstr}
   - 2 "paraphrase" positives (same language as the fact, colloquial/causal/pain-point wording, AVOID copying subject/predicate words verbatim; 1 of them should include a short realistic code/log snippet or context sentence).
   - 1 "direct" positive (natural engineering question in same language).
   - 1 "unconfigured_slot" ALL-NEGATIVE query (asks about a 6th realistic configuration slot of "${domainName}" that is NOT in any of the 5 facts! target_idx = -1).
   - 1 "followup_or_competitor" ALL-NEGATIVE query (either already states the exact numeric value from one fact and asks troubleshooting/why, OR asks about a peer competitor product instead of "${domainName}"! target_idx = -1).
   - 1 "theory_or_err" ALL-NEGATIVE query (asks general architecture theory, unrelated error code, or general how-to about "${domainName}" that none of the 5 facts answer! target_idx = -1).

Return ONLY valid JSON with this exact schema (no markdown explanation):
{
  "facts": [
    { "subject": "...", "predicate": "...", "object": "..." }
  ],
  "queries": [
    { "kind": "cross_lingual|paraphrase|direct|unconfigured_slot|followup_or_competitor|theory_or_err", "target_idx": 0, "query": "..." }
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
				signal: AbortSignal.timeout(180000),
				headers: {
					'Content-Type': 'application/json',
					...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
				},
				body: JSON.stringify({
					model,
					messages: [{ role: 'user', content: prompt }],
					temperature: 0.7,
					max_tokens: 4096,
				}),
			})
			if (!res.ok) {
				const txt = await res.text().catch(() => '')
				throw new Error(`HTTP ${res.status}: ${txt.slice(0, 160)}`)
			}
			const json = await res.json()
			const content = json.choices?.[0]?.message?.content || ''
			const parsed = extractJsonObject(content)
			if (!parsed || !Array.isArray(parsed.facts) || parsed.facts.length < 4 || !Array.isArray(parsed.queries) || parsed.queries.length < 6) {
				throw new Error(`Invalid JSON schema (facts=${parsed?.facts?.length}, queries=${parsed?.queries?.length})`)
			}
			return parsed
		} catch (err) {
			lastErr = err
			await new Promise((r) => setTimeout(r, 1200 * attempt))
		}
	}
	throw lastErr
}

function formatFactSummary(f) {
	return `${String(f.subject || '').trim()} · ${String(f.predicate || '').trim()}：${String(f.object || '').trim()}`
}

function normalizeDomainGroups(domainName, lang, variantIdx, parsed) {
	const facts = parsed.facts
		.slice(0, 5)
		.map((f) => ({
			subject: String(f.subject || '').trim(),
			predicate: String(f.predicate || '').trim(),
			object: String(f.object || '').trim(),
			text: formatFactSummary(f),
		}))
		.filter((f) => f.subject && f.predicate && f.object)
	if (facts.length < 4) return []

	const groups = []
	for (let qi = 0; qi < parsed.queries.length; qi += 1) {
		const q = parsed.queries[qi]
		const queryText = String(q.query || '').trim()
		if (queryText.length < 8) continue
		const kind = String(q.kind || '').trim()
		const targetIdx = Number.isInteger(q.target_idx) ? q.target_idx : -1
		const isAllNeg = targetIdx < 0 || targetIdx >= facts.length || ['unconfigured_slot', 'followup_or_competitor', 'theory_or_err'].includes(kind)
		const candidates = facts.map((f, idx) => ({
			doc: f.text,
			label: !isAllNeg && idx === targetIdx ? 1 : 0,
			neg_type: !isAllNeg && idx === targetIdx ? 'positive' : isAllNeg ? kind : 'same_entity_other_slot',
		}))
		groups.push({
			group_id: `${domainName.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, '_')}_v${variantIdx}_q${qi}`,
			domain: domainName,
			fact_lang: lang,
			kind,
			all_negative: isAllNeg,
			query: queryText,
			candidates,
		})
	}
	return groups
}

async function runDedupe(rawPath, cleanPath, threshold = 0.72) {
	const legacy = JSON.parse(readFileSync(new URL('../../test/fixtures/proactive-precision-eval.json', import.meta.url), 'utf8'))
	const v2 = JSON.parse(readFileSync(new URL('../../test/fixtures/proactive-recall-bench.json', import.meta.url), 'utf8'))
	const blacklistTexts = []
	for (const c of legacy.cases || []) blacklistTexts.push(c.prompt)
	for (const c of legacy.crosslingualAndParaphrase || []) blacklistTexts.push(c.prompt)
	for (const f of legacy.corpus?.facts || []) blacklistTexts.push(`${f.subject} · ${f.predicate}：${f.object}`)
	for (const f of legacy.crosslingualCorpus?.facts || []) blacklistTexts.push(`${f.subject} · ${f.predicate}：${f.object}`)
	for (const c of v2.positives || []) blacklistTexts.push(c.prompt)
	for (const c of v2.hardNegatives || []) blacklistTexts.push(c.prompt)
	for (const f of v2.corpus?.facts || []) blacklistTexts.push(`${f.subject} · ${f.predicate}：${f.object}`)

	// Unified 466-case holdout (superset of gate + expansion + xl) must stay unseen too.
	const unified = JSON.parse(readFileSync(new URL('../../test/fixtures/proactive-unified-bench.json', import.meta.url), 'utf8'))
	for (const list of [unified.positives, unified.hardNegatives, unified.genericControls, unified.cognitiveTraps]) {
		for (const c of list || []) if (c.prompt) blacklistTexts.push(c.prompt)
	}
	for (const f of unified.corpus?.facts || []) blacklistTexts.push(`${f.subject} · ${f.predicate}：${f.object}`)
	for (const t of unified.corpus?.topics || []) {
		blacklistTexts.push(`${t.topic} · ${t.content}`)
		for (const line of String(t.content || '').split(/\r?\n/)) {
			const cleanLine = line.replace(/^[#*\-\s]+/, '').trim()
			if (cleanLine.length >= 6) blacklistTexts.push(`${t.topic} · ${cleanLine}`)
		}
	}

	const emb = await createEvalEmbedder({ requireRealModel: true })
	const blVecs = []
	for (const txt of blacklistTexts) {
		blVecs.push(await emb.embedQuery(txt))
	}

	const lines = readFileSync(rawPath, 'utf8').split(/\r?\n/).filter(Boolean)
	const kept = []
	let droppedQuery = 0
	let droppedDoc = 0
	const docVecCache = new Map()

	const isTooClose = (vec) => {
		for (const bv of blVecs) {
			if (cosine(vec, bv) >= threshold) return true
		}
		return false
	}

	for (const line of lines) {
		const g = JSON.parse(line)
		const qVec = await emb.embedQuery(g.query)
		if (isTooClose(qVec)) {
			droppedQuery += 1
			continue
		}
		let docBlocked = false
		for (const cand of g.candidates) {
			let dVec = docVecCache.get(cand.doc)
			if (!dVec) {
				dVec = await emb.embedPassage(cand.doc)
				docVecCache.set(cand.doc, dVec)
			}
			if (isTooClose(dVec)) {
				docBlocked = true
				break
			}
		}
		if (docBlocked) {
			droppedDoc += 1
			continue
		}
		kept.push(JSON.stringify(g))
	}

	writeFileSync(cleanPath, kept.join('\n') + (kept.length ? '\n' : ''), 'utf8')
	return { total: lines.length, kept: kept.length, droppedQuery, droppedDoc, blacklistSize: blVecs.length }
}

async function main() {
	const argv = process.argv.slice(2)
	const url = flagValue(argv, '--url') || DEFAULT_URL
	const model = flagValue(argv, '--model') || DEFAULT_MODEL
	const apiKey = flagValue(argv, '--api-key') || DEFAULT_KEY
	const limit = Number(flagValue(argv, '--limit') || DOMAINS.length)
	const variants = Math.max(1, Number(flagValue(argv, '--variants') || 1))
	const variantStart = Math.max(0, Number(flagValue(argv, '--variant-start') || 0))
	const concurrency = Math.max(1, Number(flagValue(argv, '--concurrency') || 4))
	const outPath = resolve(flagValue(argv, '--out') || join(tmpdir(), 'memora_ce_synth_raw.jsonl'))
	const cleanPath = resolve(flagValue(argv, '--clean-out') || outPath.replace(/\.jsonl$/i, '.clean.jsonl'))
	const skipDedupe = argv.includes('--skip-dedupe')
	const dedupeOnly = argv.includes('--dedupe-only')

	mkdirSync(dirname(outPath), { recursive: true })

	if (!dedupeOnly) {
		const doneKeys = new Set()
		if (existsSync(outPath)) {
			for (const line of readFileSync(outPath, 'utf8').split(/\r?\n/).filter(Boolean)) {
				try {
					const g = JSON.parse(line)
					doneKeys.add(`${g.domain}::${g.group_id.match(/_v(\d+)_/)?.[1] ?? '0'}`)
				} catch {
					// Ignore malformed tail line.
				}
			}
		}

		const tasks = []
		const selected = DOMAINS.slice(0, Math.min(limit, DOMAINS.length))
		for (let vi = 0; vi < variants; vi += 1) {
			const v = variantStart + vi
			for (const [domainName, lang] of selected) {
				if (!doneKeys.has(`${domainName}::${v}`)) {
					tasks.push({ domainName, lang, variantIdx: v })
				}
			}
		}

		console.log(`Synthesizing ${tasks.length} domain-batches (model=${model}, concurrency=${concurrency}) -> ${outPath}`)
		let cursor = 0
		let okCount = 0
		let failCount = 0
		let totalGroups = 0

		async function worker() {
			while (cursor < tasks.length) {
				const idx = cursor
				cursor += 1
				const { domainName, lang, variantIdx } = tasks[idx]
				try {
					const parsed = await callLLM({ url, model, apiKey, prompt: buildPrompt(domainName, lang, variantIdx) })
					const groups = normalizeDomainGroups(domainName, lang, variantIdx, parsed)
					if (groups.length > 0) {
						appendFileSync(outPath, groups.map((g) => JSON.stringify(g)).join('\n') + '\n', 'utf8')
						okCount += 1
						totalGroups += groups.length
						if (okCount % 5 === 0 || okCount === tasks.length) {
							console.log(`  [${okCount + failCount}/${tasks.length}] ok=${okCount} fail=${failCount} groups+=${totalGroups} (last: ${domainName})`)
						}
					} else {
						failCount += 1
					}
				} catch (err) {
					failCount += 1
					console.warn(`  [FAIL] ${domainName} (v${variantIdx}): ${err.message}`)
				}
			}
		}

		await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, tasks.length)) }, () => worker()))
		console.log(`Synthesis finished: ok=${okCount}, fail=${failCount}, newGroups=${totalGroups}`)
	}

	if (!skipDedupe && existsSync(outPath)) {
		console.log(`Running v3 embedding blacklist dedupe (cos >= 0.72) against legacy 61 + v2 200 fixtures...`)
		const stats = await runDedupe(outPath, cleanPath, 0.72)
		console.log(
			`Dedupe complete: total=${stats.total}, kept=${stats.kept}, droppedQuery=${stats.droppedQuery}, droppedDoc=${stats.droppedDoc} (blacklist=${stats.blacklistSize}) -> ${cleanPath}`,
		)
	}
}

main().catch((err) => {
	console.error(err)
	process.exit(1)
})
