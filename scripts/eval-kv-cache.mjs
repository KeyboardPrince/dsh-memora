#!/usr/bin/env node
/**
 * Real multi-turn KV-Cache hit-rate & cost benchmark for dsh-memora (`eval-kv-cache.mjs`).
 *
 * Boots the real dsh-memora plugin against an isolated temp DSH_HOME (never touching
 * `~/.dsh/mind`), simulates a realistic multi-turn coding session with mid-session
 * MEMORY.md updates (exercising 1.0.8's frozen STANDING_SECTION + tail `<memory-delta>`),
 * and reports:
 *   1. Byte-level prefix stability across turns (zero prefix invalidations).
 *   2. Real LLM API token usage (`prompt_tokens`, `cached_tokens`, `completion_tokens`)
 *      and per-turn / aggregate KV-Cache hit rate.
 *   3. Estimated cost & savings in DeepSeek off-peak (谷价时段) and standard hours,
 *      comparing 1.0.8 cached prefix vs naive prefix-breaking baseline.
 *
 * Usage:
 *   node scripts/eval-kv-cache.mjs --scale short
 *   node scripts/eval-kv-cache.mjs --scale medium
 *   node scripts/eval-kv-cache.mjs --scale long
 *   node scripts/eval-kv-cache.mjs --scale medium --dry-run
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { STANDING_SECTION, apply } from '../index.js'
import { MAINTAIN_NOTICE_SECTION, resetIdentityCache } from '../src/identity.js'
import { resolveMusePaths, writeMuseFile } from '../src/muse-files.js'
import { resetPanelSettingsCache } from '../src/panel-settings.js'

const DEFAULT_LLM_URL = 'http://127.0.0.1:3425/v1'
const DEFAULT_LLM_MODEL = 'workbuddy-ai/deepseek-v4.1-flash'
const DEFAULT_LLM_KEY = 'magpie'

// DeepSeek API reference rates (CNY per 1M tokens):
// Standard (08:30-00:30): cache hit ¥0.2/M, cache miss ¥2.0/M, output ¥3.0/M
// Off-peak / 谷价 (00:30-08:30, 50% off): cache hit ¥0.1/M, cache miss ¥1.0/M, output ¥1.5/M
const PRICING_CNY_PER_M = {
	offPeak: { label: '谷价时段 (00:30-08:30)', hit: 0.1, miss: 1.0, output: 1.5 },
	standard: { label: '标准时段 (08:30-00:30)', hit: 0.2, miss: 2.0, output: 3.0 },
}

const SCALE_CONFIG = {
	short: { contextBlocks: 18, turns: 6 },
	medium: { contextBlocks: 220, turns: 10 },
	long: { contextBlocks: 520, turns: 12 },
}

function flagValue(argv, name) {
	const prefix = name + '='
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i]
		if (arg === name && i + 1 < argv.length) return argv[i + 1]
		if (arg.startsWith(prefix)) return arg.slice(prefix.length)
	}
	return undefined
}

function makeMockCtx() {
	const listeners = new Map()
	const sections = new Map()
	const disposers = []
	const ctx = {
		logger: { warn() {}, info() {} },
		on(event, fn) {
			if (!listeners.has(event)) listeners.set(event, [])
			listeners.get(event).push(fn)
		},
		effect(fn) {
			const dispose = fn()
			if (typeof dispose === 'function') disposers.push(dispose)
		},
		systemPrompt: {
			section(def) {
				sections.set(def.name, def)
				return () => {}
			},
		},
		tools: {
			register() {
				return () => {}
			},
		},
		get() {
			return null
		},
	}
	return {
		ctx,
		listeners,
		sections,
		disposeAll: () => {
			for (const d of disposers.reverse()) d()
		},
	}
}

async function assembleSystemPrompt(sections, agent) {
	const ordered = [...sections.values()].sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
	const parts = []
	for (const sec of ordered) {
		const out = typeof sec.text === 'function' ? await sec.text({ agent }) : sec.text
		if (typeof out === 'string' && out.trim() !== '') {
			parts.push(out)
		}
	}
	return parts.join('\n\n')
}

async function callChat({ url, model, apiKey, messages }) {
	const endpoint = `${url.replace(/\/+$/, '')}/chat/completions`
	const t0 = Date.now()
	const res = await fetch(endpoint, {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
		},
		body: JSON.stringify({
			model,
			messages,
			temperature: 0,
			max_tokens: 96,
		}),
	})
	const elapsedMs = Date.now() - t0
	if (!res.ok) {
		const txt = await res.text().catch(() => '')
		throw new Error(`HTTP ${res.status}: ${txt.slice(0, 200)}`)
	}
	const data = await res.json()
	const reply = String(data?.choices?.[0]?.message?.content ?? '').trim()
	const usage = data?.usage || {}
	const promptTokens = Number(usage.prompt_tokens) || 0
	const completionTokens = Number(usage.completion_tokens) || 0
	const cachedTokens =
		Number(usage?.prompt_tokens_details?.cached_tokens) ||
		Number(usage?.prompt_cache_hit_tokens) ||
		0
	return { reply, promptTokens, cachedTokens, completionTokens, elapsedMs, rawUsage: usage }
}

function calcCost(hitTok, missTok, outTok, rate) {
	return (hitTok * rate.hit + missTok * rate.miss + outTok * rate.output) / 1_000_000
}

function buildTurns(initialMemory, turnCount) {
	const allTurns = [
		{ prompt: '请用一句话确认我们项目的默认数据库模式和包管理器。', updateMemory: null },
		{ prompt: '前端 client.js 写代码时有什么语法限制？一句话回答。', updateMemory: null },
		{
			prompt: '刚加了一条新的端口约定，请你确认收到并复述端口号。',
			updateMemory: `${initialMemory}\n- Local staging gateway runs on port 8443 with strict TLS.`,
		},
		{ prompt: 'Webhook 重试策略和 API 缓存上限各是多少？简短回答。', updateMemory: null },
		{ prompt: '构建产物输出目录和冷备归档目录分别在哪里？一句话回答。', updateMemory: null },
		{
			prompt: '我又更新了一条发版前检查项，请确认你看到了哪条新规则。',
			updateMemory: `${initialMemory}\n- Local staging gateway runs on port 8443 with strict TLS.\n- Release gate requires verify:release to pass on clean working tree.`,
		},
		{ prompt: '游标分页为什么不用 OFFSET？用一句话说明原因。', updateMemory: null },
		{ prompt: '默认本地向量模型的维度、池化方式和最低相似度阈值分别是多少？', updateMemory: null },
		{
			prompt: '我补充了一条日志保留策略，请确认收到并复述保留天数。',
			updateMemory: `${initialMemory}\n- Local staging gateway runs on port 8443 with strict TLS.\n- Release gate requires verify:release to pass on clean working tree.\n- Production audit logs rotate at 100MB gzip and retain for 14 days.`,
		},
		{ prompt: '请用一句话总结刚才整个会话里新增的三条规则。', updateMemory: null },
		{ prompt: 'UI 主题和国际化文件有什么约束？一句话回答。', updateMemory: null },
		{ prompt: '测试和评测为什么绝对不能触碰 ~/.dsh/mind？一句话说明。', updateMemory: null },
	]
	return allTurns.slice(0, turnCount)
}

async function main() {
	const argv = process.argv.slice(2)
	const scale = (flagValue(argv, '--scale') || 'medium').toLowerCase()
	if (!SCALE_CONFIG[scale]) {
		throw new Error(`Invalid --scale "${scale}". Expected: short, medium, long.`)
	}
	const cfg = SCALE_CONFIG[scale]
	const dryRun = argv.includes('--dry-run')
	const llmUrl = flagValue(argv, '--llm-url') || process.env.EVAL_LLM_BASE_URL || DEFAULT_LLM_URL
	const llmModel = flagValue(argv, '--llm-model') || process.env.EVAL_LLM_MODEL || DEFAULT_LLM_MODEL
	const llmKey = flagValue(argv, '--llm-key') || process.env.EVAL_LLM_API_KEY || DEFAULT_LLM_KEY

	const home = mkdtempSync(join(tmpdir(), 'dsh-kv-cache-eval-'))
	const prevHome = process.env.DSH_HOME
	const prevWorker = process.env.SOUL_EMBED_WORKER
	process.env.DSH_HOME = home
	process.env.SOUL_EMBED_WORKER = join(process.cwd(), 'test', 'fixtures', 'embed-missing.js')
	resetIdentityCache()
	resetPanelSettingsCache()

	const { ctx, listeners, sections, disposeAll } = makeMockCtx()
	try {
		const paths = resolveMusePaths(home)
		const initialMemory = [
			'# Project Memory',
			'',
			'## Architecture & Conventions',
			'- Primary database is SQLite in WAL mode with busy_timeout=5000 and synchronous=NORMAL.',
			'- Package manager is pnpm workspace; never mix npm lockfiles in production packages.',
			'- Default local embedding model is asuka812378/bilingual-e5-small-zh-en-v3 (384 dims, mean pooling, minSimilarity 0.48).',
			'- Releases are published to npm only after running lint, unit tests, and verify:recall-precision.',
			'- Frontend client.js must stay in strict ES5 var/function syntax (only async/await allowed).',
			'- All tests and evaluations must run in isolated temporary directories and never touch ~/.dsh/mind.',
			'- UI theme follows DSH host light/dark tokens with R4 contrast compliance and synced zh/en locales.',
			'- Build artifacts output to dist/release; cold backup archives are stored on D:\\backup\\archives.',
			'- Webhook retries use exponential backoff with 20% jitter; API cache TTL is 15 minutes with 512MB cap.',
			'- Cursor pagination is keyed on (tenant_id, id) instead of OFFSET to prevent deep-page table scans.',
		].join('\n')
		writeMuseFile(paths.globalMemory, initialMemory)

		apply(ctx)

		// Realistic host system prompt + tool schema + repo engineering context scaled by preset
		const baseHostSystem = [
			'You are an expert software engineering assistant working on the dsh-memora repository.',
			'Follow all project conventions strictly, answer concisely in plain Chinese, and respect memory updates delivered in conversation.',
			'## Repository Architecture, Tool Schemas & Engineering Reference',
			...Array.from({ length: cfg.contextBlocks }, (_, i) =>
				`- ModuleSpec #${String(i + 1).padStart(3, '0')}: Keep SQLite transactions atomic with rollback safety, validate FTS5 segmented queries and RRF fusion weights (RRF_K=20), enforce scope isolation between project and person memories, redact credentials before disk writes, and preserve deterministic JSON schemas for tool invocations.`,
			),
		].join('\n')

		const sessionId = `kv-eval-${scale}-${Date.now()}`
		const session = { id: sessionId, header: { inHistory: true } }
		const agent = { session, capabilities: { inHistory: true } }
		const assemble = listeners.get('system-prompt/assemble')?.[0]
		const preStep = listeners.get('agent/pre-step')?.[0]

		const turns = buildTurns(initialMemory, cfg.turns)
		const messages = []
		let firstSystemPrompt = null
		let prefixBreaks = 0
		let deltaDeliveries = 0
		const turnMetrics = []

		for (let i = 0; i < turns.length; i += 1) {
			const turn = turns[i]
			if (turn.updateMemory !== null) {
				writeMuseFile(paths.globalMemory, turn.updateMemory)
			}

			if (assemble) await assemble({}, { agent }, () => {})
			const pluginSystem = await assembleSystemPrompt(sections, agent)
			const fullSystem = `${baseHostSystem}\n\n${pluginSystem}`
			if (firstSystemPrompt === null) {
				firstSystemPrompt = fullSystem
				messages.push({ role: 'system', content: fullSystem })
			} else if (fullSystem !== firstSystemPrompt) {
				prefixBreaks += 1
				messages[0] = { role: 'system', content: fullSystem }
			}

			const stepMsgs = [...messages, { role: 'user', content: turn.prompt }]
			if (preStep) await preStep({ agent, messages: stepMsgs }, {}, () => {})
			const appended = stepMsgs.slice(messages.length)
			const hasDelta = appended.some(
				(m) => m?.source?.form === 'memory-delta' || String(m?.content ?? '').includes('<memory-delta>'),
			)
			if (hasDelta) deltaDeliveries += 1

			for (const m of appended) {
				const text = typeof m.content === 'string'
					? m.content
					: Array.isArray(m.content)
						? m.content.map((b) => (typeof b === 'string' ? b : b?.text || '')).join('\n')
						: JSON.stringify(m.content)
				messages.push({ role: m.role || 'user', content: text })
			}

			if (dryRun) {
				messages.push({ role: 'assistant', content: `(dry-run turn ${i + 1})` })
				turnMetrics.push({
					turn: i + 1,
					prefixIntact: fullSystem === firstSystemPrompt,
					hasDelta,
					promptTokens: 0,
					cachedTokens: 0,
					missTokens: 0,
					completionTokens: 0,
					hitRate: 0,
					elapsedMs: 0,
				})
				continue
			}

			const res = await callChat({ url: llmUrl, model: llmModel, apiKey: llmKey, messages })
			messages.push({ role: 'assistant', content: res.reply })
			const missTokens = Math.max(0, res.promptTokens - res.cachedTokens)
			const hitRate = res.promptTokens > 0 ? res.cachedTokens / res.promptTokens : 0
			turnMetrics.push({
				turn: i + 1,
				prefixIntact: fullSystem === firstSystemPrompt,
				hasDelta,
				promptTokens: res.promptTokens,
				cachedTokens: res.cachedTokens,
				missTokens,
				completionTokens: res.completionTokens,
				hitRate,
				elapsedMs: res.elapsedMs,
			})
		}

		console.log(`\n=== KV-Cache Multi-Turn Benchmark [scale=${scale}] (${dryRun ? 'dry-run' : llmModel}) ===`)
		console.log(`System prompt sections: ${MAINTAIN_NOTICE_SECTION}, ${STANDING_SECTION}`)
		console.log(`Prefix invalidations: ${prefixBreaks} / ${turns.length - 1} | Tail <memory-delta> deliveries: ${deltaDeliveries}`)
		console.log('Turn | Prefix | Delta | PromptTok | CachedTok |  MissTok | OutTok | HitRate | Elapsed')
		console.log('--------------------------------------------------------------------------------------')
		for (const m of turnMetrics) {
			console.log(
				[
					String(m.turn).padStart(4),
					(m.prefixIntact ? 'OK' : 'BREAK').padStart(6),
					(m.hasDelta ? 'YES' : 'no').padStart(5),
					String(m.promptTokens).padStart(9),
					String(m.cachedTokens).padStart(9),
					String(m.missTokens).padStart(8),
					String(m.completionTokens).padStart(6),
					`${(m.hitRate * 100).toFixed(1)}%`.padStart(7),
					`${m.elapsedMs ?? 0}ms`.padStart(7),
				].join(' | '),
			)
		}

		if (!dryRun) {
			const totalPrompt = turnMetrics.reduce((s, m) => s + m.promptTokens, 0)
			const totalCached = turnMetrics.reduce((s, m) => s + m.cachedTokens, 0)
			const totalMiss = turnMetrics.reduce((s, m) => s + m.missTokens, 0)
			const totalOut = turnMetrics.reduce((s, m) => s + m.completionTokens, 0)

			const followUps = turnMetrics.slice(1)
			const fuPrompt = followUps.reduce((s, m) => s + m.promptTokens, 0)
			const fuCached = followUps.reduce((s, m) => s + m.cachedTokens, 0)
			const fuHitRate = fuPrompt > 0 ? fuCached / fuPrompt : 0
			const overallHitRate = totalPrompt > 0 ? totalCached / totalPrompt : 0

			console.log('\n=== Token Usage Summary ===')
			console.log(`Total tokens (all ${turns.length} turns): prompt=${totalPrompt} (cached=${totalCached}, miss=${totalMiss}), completion=${totalOut}, total=${totalPrompt + totalOut}`)
			console.log(`Overall KV-Cache hit rate (all turns):     ${(overallHitRate * 100).toFixed(1)}%`)
			console.log(`Follow-up KV-Cache hit rate (turns 2..${turns.length}): ${(fuHitRate * 100).toFixed(1)}% (${fuCached}/${fuPrompt} tokens)`)

			console.log('\n=== Cost & Savings Estimate (DeepSeek Official API Reference Rates) ===')
			for (const rate of [PRICING_CNY_PER_M.offPeak, PRICING_CNY_PER_M.standard]) {
				const actualCost = calcCost(totalCached, totalMiss, totalOut, rate)
				const noCacheCost = calcCost(0, totalPrompt, totalOut, rate)
				const saved = noCacheCost - actualCost
				const savedPct = noCacheCost > 0 ? (saved / noCacheCost) * 100 : 0
				console.log(
					`  ${rate.label}: 实花 ¥${actualCost.toFixed(4)} | 无缓存/断链 ¥${noCacheCost.toFixed(4)} | 节省 ¥${saved.toFixed(4)} (${savedPct.toFixed(1)}%)`,
				)
			}
			console.log('  (Note: magpie workbuddy-ai/deepseek-v4.1-flash channel itself is free: ¥0.0000)')
		}

		if (prefixBreaks > 0) {
			process.exitCode = 1
		}
	} finally {
		disposeAll()
		if (prevHome === undefined) delete process.env.DSH_HOME
		else process.env.DSH_HOME = prevHome
		if (prevWorker === undefined) delete process.env.SOUL_EMBED_WORKER
		else process.env.SOUL_EMBED_WORKER = prevWorker
		resetIdentityCache()
		resetPanelSettingsCache()
		rmSync(home, { recursive: true, force: true })
	}
}

main().catch((err) => {
	console.error('[eval-kv-cache] ERROR:', err?.message || err)
	process.exit(1)
})
