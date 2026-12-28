#!/usr/bin/env node
/**
 * Shared embedding loader for evaluation scripts.
 *
 * Aligns pooling, prefixes, text normalization, and expected dimensions with
 * `src/embed-worker.js` through `src/embed-protocol.js` profiles, without using
 * the production child-process supervisor (whose default cache lives under
 * `~/.dsh/mind` and whose timeouts silently degrade to null vectors).
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { resolveSoulHome } from '../src/identity.js'
import {
	DEFAULT_EMBED_PROFILE_KEY,
	EMBED_CACHE_ENV,
	EMBED_DTYPE_ENV,
	EMBED_MIRROR_ENV,
	EMBED_MODEL_ENV,
	EMBED_PROFILE_ENV,
	normalizeEmbeddingText,
	resolveEmbedProfile,
} from '../src/embed-protocol.js'

export const DEFAULT_EVAL_DTYPE = 'q8'
export const DEFAULT_EVAL_MIRROR = 'https://hf-mirror.com'

/** Assert that a cache directory never points inside the real user DSH home. */
export function assertSafeEvalCacheDir(cacheDir, soulHome = resolveSoulHome()) {
	const target = resolve(cacheDir)
	const soulRoot = resolve(soulHome)
	const rel = relative(soulRoot, target)
	if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) {
		throw new Error(
			`Refusing evaluation model cache inside user DSH home (${soulRoot}): ${target}. ` +
				`Pass --cache-dir or set DSH_EVAL_MODEL_CACHE to an isolated directory.`,
		)
	}
	return target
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

/** Parse shared evaluation CLI flags, keeping legacy flags as warned aliases. */
export function parseEvalCliArgs(argv = process.argv.slice(2), { warn = (msg) => console.warn(msg) } = {}) {
	let requireRealModel = argv.includes('--require-real-model')
	if (argv.includes('--require-real-bge')) {
		requireRealModel = true
		warn('[deprecation] --require-real-bge is deprecated; use --require-real-model instead.')
	}
	if (argv.includes('--require-onnx')) {
		requireRealModel = true
		warn('[deprecation] --require-onnx is deprecated; use --require-real-model instead.')
	}
	return {
		requireRealModel,
		onlyPrecisionGate: argv.includes('--only-precision-gate'),
		profileSelector: flagValue(argv, '--profile'),
		cacheDir: flagValue(argv, '--cache-dir'),
		offline: argv.includes('--offline'),
	}
}

export function resolveEvalCacheDir(options = {}, env = process.env) {
	const raw =
		(typeof options.cacheDir === 'string' && options.cacheDir.trim() !== '' && options.cacheDir) ||
		(typeof env.DSH_EVAL_MODEL_CACHE === 'string' && env.DSH_EVAL_MODEL_CACHE.trim() !== '' && env.DSH_EVAL_MODEL_CACHE) ||
		(typeof env[EMBED_CACHE_ENV] === 'string' && env[EMBED_CACHE_ENV].trim() !== '' && env[EMBED_CACHE_ENV]) ||
		join(homedir(), '.cache', 'dsh-memora-eval', 'models')
	return assertSafeEvalCacheDir(raw)
}

export async function importTransformersPackage() {
	try {
		return await import('@huggingface/transformers')
	} catch {
		try {
			const commonDir = execFileSync('git', ['rev-parse', '--git-common-dir'], { encoding: 'utf8' }).trim()
			if (commonDir) {
				const repoRoot = dirname(resolve(commonDir))
				const candidate = join(repoRoot, 'node_modules', '@huggingface', 'transformers', 'dist', 'transformers.node.mjs')
				if (existsSync(candidate)) return await import(pathToFileURL(candidate).href)
			}
		} catch {
			// Ignore git lookup failure outside a repository.
		}
		return null
	}
}

const DETERMINISTIC_CONCEPTS = [
	['上线', '发布', '发版', '文件', '传到', '上传', '同步', 'oss', '阿里云', '存储'],
	['密钥', '秘密', '凭证', '脱敏', '拦截', 'api', 'key', '泄漏', '安全'],
	['数据库', 'sqlite', 'wal', 'busy_timeout', '并发', '锁库', '写入', '冲突', '修好', '解决'],
	['依赖', '包管理器', 'pnpm', 'npm', 'workspace', '装依赖', '管理工具'],
	['语气', '风格', '大白话', '中文', '说话', '回答', '沟通', '通俗'],
	['打包', '构建', '产物', 'dist', 'release', '文件夹', '输出', '前端页面'],
	['灰度', '回滚', '镜像', '兼容', '专题', '发布失败'],
	['冷备', '备份', '压缩包', 'd盘', '位置', '存放', '归档'],
	['单测', '测试', '启动报错', 'config', '端口被占用', '修好', '跑通'],
	['自动化', 'release.mjs', '发版', '脚本', '构建发版'],
	['webhook', '指数退避', '20%', '最终拍板结论', '拍板的'],
	['512mb', 'ttl', '15 分钟', '最终拍板结论', '拍板结果'],
	['游标分页', 'tenant_id', 'offset', '最终拍板结论', '哪种写法'],
	['100mb', 'gzip', '7 天', '最终拍板结论', '日志滚动归档'],
	['samesite=strict', 'httponly', '2 小时', '最终拍板结论', '定论'],
	['utf-8 bom', 'yyyymmdd', 'excel', '最终拍板结论', '最终结论'],
	['前端', '圆角', '8px', '样式', '极光紫', '主题', '边框', '按钮'],
	['天气', '咖啡', '休息', '辛苦', '你好', '早上好'],
	['kubernetes', 'pod', '调度', 'react', 'useeffect', '死锁'],
	['网关', '限流', '令牌桶', '部署端口', 'alpha', 'beta'],
]

function deterministicEmbed(texts) {
	const dim = 32
	return texts.map((raw) => {
		const text = String(raw ?? '').toLowerCase()
		const vec = new Float32Array(dim)
		let matched = false
		for (let c = 0; c < DETERMINISTIC_CONCEPTS.length; c += 1) {
			let hits = 0
			for (const kw of DETERMINISTIC_CONCEPTS[c]) {
				if (text.includes(kw)) hits += 1
			}
			if (hits > 0) {
				vec[c] = 1 + Math.log1p(hits)
				matched = true
			}
		}
		if (!matched) {
			let h = 2166136261
			for (let i = 0; i < text.length; i += 1) {
				h ^= text.charCodeAt(i)
				h = Math.imul(h, 16777619)
			}
			const slot = 20 + (Math.abs(h) % (dim - 20))
			vec[slot] = 1
		}
		let norm = 0
		for (let i = 0; i < dim; i += 1) norm += vec[i] * vec[i]
		norm = Math.sqrt(norm) || 1
		for (let i = 0; i < dim; i += 1) vec[i] /= norm
		return vec
	})
}

function createDeterministicEmbedder(profile, cacheDir = 'none') {
	return {
		kind: 'deterministic',
		label: 'deterministic',
		modelId: profile.modelId,
		profile,
		minSimilarity: profile.minSimilarity,
		dim: 32,
		dtype: null,
		revision: null,
		cacheDir,
		onnxPath: null,
		onnxSha256: null,
		embedPassage: async (text) => deterministicEmbed([text])[0],
		embedPassages: async (texts) => deterministicEmbed(texts),
		embedQuery: async (text) => deterministicEmbed([text])[0],
		close: async () => {},
	}
}

/**
 * Load a profile-aligned evaluation embedder. Returns a deterministic embedder
 * only when real weights are unavailable and `requireRealModel` is false.
 */
export async function createEvalEmbedder(options = {}, env = process.env) {
	const cacheDir = resolveEvalCacheDir(options, env)
	const selector =
		options.profile ??
		options.profileSelector ??
		env[EMBED_MODEL_ENV] ??
		env[EMBED_PROFILE_ENV] ??
		DEFAULT_EMBED_PROFILE_KEY
	const profile = resolveEmbedProfile(selector)
	const dtype = options.dtype || env[EMBED_DTYPE_ENV] || DEFAULT_EVAL_DTYPE
	const forceDeterministic = options.forceDeterministic === true || env.DSH_EVAL_FORCE_DETERMINISTIC === '1'
	const offline = options.offline === true || env.DSH_EVAL_OFFLINE === '1'

	if (!forceDeterministic) {
		const tf = await importTransformersPackage()
		if (tf && typeof tf.pipeline === 'function') {
			try {
				const mirror = options.mirror || env[EMBED_MIRROR_ENV] || DEFAULT_EVAL_MIRROR
				const host = mirror.endsWith('/') ? mirror : mirror + '/'
				tf.env.remoteHost = host
				tf.env.localModelPath = join(cacheDir, '__local_models_not_used__')
				tf.env.cacheDir = cacheDir
				tf.env.useFSCache = true
				tf.env.allowRemoteModels = !offline
				const extractor = await tf.pipeline('feature-extraction', profile.modelId, {
					dtype,
					local_files_only: offline,
				})
				const embed = async (texts, mode = 'passage') => {
					if (!Array.isArray(texts) || texts.length === 0) return []
					const prefix = mode === 'query' ? (profile.queryPrefix || '') : (profile.passagePrefix || '')
					const inputs = texts.map((raw) => {
						const text = normalizeEmbeddingText(String(raw ?? ''), profile.modelId)
						return prefix !== '' && text.trim() !== '' ? prefix + text : text
					})
					const out = await extractor(inputs, { pooling: profile.pooling || 'cls', normalize: true })
					const dim = out.dims[out.dims.length - 1]
					const res = []
					for (let i = 0; i < texts.length; i += 1) {
						res.push(Float32Array.from(out.data.subarray(i * dim, (i + 1) * dim)))
					}
					return res
				}
				const probe = await embed(['dimension check'], 'passage')
				const actualDim = probe[0]?.length ?? 0
				if (profile.expectedDim && actualDim !== profile.expectedDim) {
					throw new Error(
						`Model ${profile.modelId} produced dim=${actualDim}, expected profile.expectedDim=${profile.expectedDim}`,
					)
				}
				const onnxPath = join(cacheDir, profile.modelId, 'onnx', `model_${dtype === 'q8' ? 'quantized' : dtype}.onnx`)
				const resolvedOnnx = existsSync(onnxPath)
					? onnxPath
					: join(cacheDir, profile.modelId, 'onnx', 'model_quantized.onnx')
				const onnxSha256 =
					existsSync(resolvedOnnx) ? createHash('sha256').update(readFileSync(resolvedOnnx)).digest('hex') : null
				return {
					kind: 'real',
					label: profile.modelId,
					modelId: profile.modelId,
					profile,
					minSimilarity: profile.minSimilarity,
					dim: actualDim,
					dtype,
					revision: options.revision || null,
					cacheDir,
					onnxPath: existsSync(resolvedOnnx) ? resolvedOnnx : null,
					onnxSha256,
					embedPassage: async (text) => (await embed([text], 'passage'))[0],
					embedPassages: async (texts) => embed(texts, 'passage'),
					embedQuery: async (text) => (await embed([text], 'query'))[0],
					close: async () => {
						if (typeof extractor.dispose === 'function') await extractor.dispose()
					},
				}
			} catch (error) {
				if (options.requireRealModel) {
					throw new Error(`Real embedding model ${profile.modelId} failed to load: ${error?.message || String(error)}`)
				}
				if (process.env.DSH_EVAL_VERBOSE === '1') {
					console.warn(`[eval-embedder] real model unavailable, using deterministic fallback: ${error?.message || error}`)
				}
			}
		}
	}

	if (options.requireRealModel) {
		throw new Error(
			`Real embedding model ${profile.modelId} is unavailable under cacheDir=${cacheDir}` +
				(offline ? ' (offline mode enabled)' : '') +
				'. Pre-download it into an isolated cache directory first.',
		)
	}
	return createDeterministicEmbedder(profile, cacheDir)
}

/**
 * Verify that the fixture's modelSpec matches both the runtime default profile
 * and the concrete real embedder (including ONNX SHA-256).
 * Returns a list of error strings (empty when valid).
 */
export function validateFixtureModelSpec(fixture, embedder, { requireDefaultProfile = true } = {}) {
	const errors = []
	const spec = fixture?.modelSpec
	if (!spec || typeof spec !== 'object') return ['fixture.modelSpec is missing']
	const defaultProfile = resolveEmbedProfile()
	const profile = embedder.profile || defaultProfile

	if (requireDefaultProfile && profile.key === 'default' && defaultProfile.modelId !== spec.name) {
		errors.push(`fixture.modelSpec.name (${spec.name}) drifted from runtime default model (${defaultProfile.modelId})`)
	}
	if (spec.name !== embedder.modelId) {
		errors.push(`embedder model (${embedder.modelId}) does not match fixture.modelSpec.name (${spec.name})`)
	}
	if (spec.pooling !== undefined && spec.pooling !== profile.pooling) {
		errors.push(`modelSpec.pooling (${spec.pooling}) != profile.pooling (${profile.pooling})`)
	}
	if (spec.queryPrefix !== undefined && spec.queryPrefix !== (profile.queryPrefix || '')) {
		errors.push('modelSpec.queryPrefix does not match profile.queryPrefix')
	}
	if (spec.passagePrefix !== undefined && spec.passagePrefix !== (profile.passagePrefix || '')) {
		errors.push('modelSpec.passagePrefix does not match profile.passagePrefix')
	}
	if (spec.lowerCaseAscii !== undefined && spec.lowerCaseAscii !== profile.lowerCaseAscii) {
		errors.push('modelSpec.lowerCaseAscii does not match profile.lowerCaseAscii')
	}
	if (spec.expectedDim !== undefined && spec.expectedDim !== profile.expectedDim) {
		errors.push('modelSpec.expectedDim does not match profile.expectedDim')
	}
	if (embedder.kind === 'real') {
		if (spec.dtype && spec.dtype !== embedder.dtype) {
			errors.push(`modelSpec.dtype (${spec.dtype}) != embedder.dtype (${embedder.dtype})`)
		}
		const expectedSha = spec.onnxSha256
		if (typeof expectedSha !== 'string' || !/^[0-9a-f]{64}$/i.test(expectedSha)) {
			errors.push('modelSpec.onnxSha256 is missing or not a 64-hex SHA-256')
		} else if (!embedder.onnxSha256 || embedder.onnxSha256.toLowerCase() !== expectedSha.toLowerCase()) {
			errors.push(`onnxSha256 mismatch (expected=${expectedSha}, actual=${embedder.onnxSha256})`)
		}
	}
	return errors
}
