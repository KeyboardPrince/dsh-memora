/** Pure read-only topic diagnostics for Local Dream. */

import { isArchivalSectionName, parseSectionBlocks, splitIntoSections } from './consolidate.js'
import { effectiveCharCount, extractTopicLinks, stripHtmlComments, topicSlug } from './muse-files.js'

export const TOPIC_ORPHAN_COOLDOWN_MS = 7 * 86_400_000
export const TOPIC_HEAT_WINDOW_MS = 30 * 86_400_000
export const TOPIC_SIMILARITY_THRESHOLD = 0.6
export const TOPIC_BLOAT_MAX_CHARS = 8000

const GLOBAL_HEAT_PREFIXES = ['person', '', 'global']

function normalizeTopicName(name) {
	return String(name ?? '')
		.toLowerCase()
		.replace(/[\s\-_]+/g, '')
}

function charBigrams(text) {
	const chars = Array.from(text)
	const out = new Set()
	for (let i = 0; i < chars.length - 1; i += 1) {
		out.add(chars[i] + chars[i + 1])
	}
	return out
}

function nameSimilarity(nameA, nameB) {
	const normA = normalizeTopicName(nameA)
	const normB = normalizeTopicName(nameB)
	if (normA === '' || normB === '') return 0
	if (normA === normB) return 1
	const bigramsA = charBigrams(normA)
	const bigramsB = charBigrams(normB)
	if (bigramsA.size < 2 || bigramsB.size < 2) return 0
	let intersection = 0
	for (const gram of bigramsA) {
		if (bigramsB.has(gram)) intersection += 1
	}
	const union = bigramsA.size + bigramsB.size - intersection
	return union > 0 ? intersection / union : 0
}

function hasRecentHeatHit(heat, { scope, scopeKey, topicName, nowMs }) {
	const cutoff = nowMs - TOPIC_HEAT_WINDOW_MS
	const prefixes = scope === 'person' ? GLOBAL_HEAT_PREFIXES : [scopeKey]
	const names = new Set([topicName])
	const slug = topicSlug(topicName)
	if (slug !== '') names.add(slug)
	for (const prefix of prefixes) {
		for (const name of names) {
			const hits = heat[prefix + ':' + name]
			if (!Array.isArray(hits)) continue
			if (hits.some((ts) => Number.isFinite(Number(ts)) && Number(ts) >= cutoff)) {
				return true
			}
		}
	}
	return false
}

function countDuplicateBlocksInSections(content) {
	const stripped = stripHtmlComments(String(content ?? ''))
	let duplicates = 0
	for (const section of splitIntoSections(stripped)) {
		const seen = new Set()
		for (const block of parseSectionBlocks(section.lines)) {
			if (block.type !== 'bullet' || block.pointer) continue
			const text = String(block.text ?? '').trim()
			if (text === '') continue
			if (seen.has(text)) duplicates += 1
			else seen.add(text)
		}
	}
	return duplicates
}

function topicLookupKey(name, platform = process.platform) {
	const value = String(name ?? '')
	return platform === 'win32' ? value.toLowerCase() : value
}

/** Inspect one scope's `MEMORY.md` and `topics/*.md` without mutating any state. */
export function inspectTopicScope(input = {}) {
	const scope = input.scope === 'project' ? 'project' : 'person'
	const scopeKey = typeof input.scopeKey === 'string' ? input.scopeKey : ''
	const label = typeof input.label === 'string' && input.label !== '' ? input.label : (scope === 'person' ? '全体记忆' : scopeKey)
	const memoryContent = typeof input.memory?.content === 'string' ? input.memory.content : ''
	const allTopics = Array.isArray(input.topics) ? input.topics : []
	const heat = input.heat && typeof input.heat === 'object' ? input.heat : null
	const nowMs = Number.isFinite(input.nowMs) ? input.nowMs : Date.now()
	const platform = typeof input.platform === 'string' && input.platform !== '' ? input.platform : process.platform
	const lookupKey = (name) => topicLookupKey(name, platform)

	const existingTargets = new Set()
	for (const item of allTopics) {
		if (!item || typeof item.topic !== 'string' || item.topic === '') continue
		existingTargets.add(lookupKey(item.topic))
		const slug = topicSlug(item.topic)
		if (slug !== '') existingTargets.add(lookupKey(slug))
	}
	const isExistingTarget = (rawSlug) => {
		if (existingTargets.has(lookupKey(rawSlug))) return true
		const slug = topicSlug(rawSlug)
		return slug !== '' && existingTargets.has(lookupKey(slug))
	}

	const activeTopics = allTopics.filter(
		(item) => item && typeof item.topic === 'string' && item.topic.trim() !== '' && !isArchivalSectionName(item.topic),
	)

	const diagnostics = []
	const usedIds = new Map()
	const uniqueId = (base) => {
		const count = usedIds.get(base) ?? 0
		usedIds.set(base, count + 1)
		return count === 0 ? base : base + '#' + (count + 1)
	}

	let brokenTopicLinks = 0
	let orphanTopics = 0
	let similarTopics = 0
	let bloatedTopics = 0

	const linkedFromMemory = new Set()
	const scanLinks = (sourceFile, content, recordMemoryLinks) => {
		for (const link of extractTopicLinks(content)) {
			if (recordMemoryLinks) {
				linkedFromMemory.add(lookupKey(link.slug))
				const slug = topicSlug(link.slug)
				if (slug !== '') linkedFromMemory.add(lookupKey(slug))
			}
			if (isExistingTarget(link.slug)) continue
			brokenTopicLinks += 1
			diagnostics.push({
				id: uniqueId('broken_topic_link:' + scope + ':' + scopeKey + ':' + sourceFile + ':' + link.line + ':' + link.slug),
				kind: 'broken_topic_link',
				severity: 'info',
				scope,
				scopeKey,
				label,
				message: label + ' 的 ' + sourceFile + ' 第 ' + link.line + ' 行存在失效专题链接：' + link.href,
				detail: { sourceFile, line: link.line, href: link.href, targetSlug: link.slug },
			})
		}
	}

	scanLinks('MEMORY.md', memoryContent, true)
	for (const item of activeTopics) {
		scanLinks('topics/' + item.topic + '.md', typeof item.content === 'string' ? item.content : '', false)
	}

	const isLinkedFromMemory = (topicName) => {
		if (linkedFromMemory.has(lookupKey(topicName))) return true
		const slug = topicSlug(topicName)
		return slug !== '' && linkedFromMemory.has(lookupKey(slug))
	}

	if (heat !== null) {
		for (const item of activeTopics) {
			if (isLinkedFromMemory(item.topic)) continue
			if (!Number.isFinite(item.updatedAt) || nowMs - item.updatedAt < TOPIC_ORPHAN_COOLDOWN_MS) continue
			if (hasRecentHeatHit(heat, { scope, scopeKey, topicName: item.topic, nowMs })) continue
			orphanTopics += 1
			const ageDays = Math.floor((nowMs - item.updatedAt) / 86_400_000)
			diagnostics.push({
				id: uniqueId('orphan_topic:' + scope + ':' + scopeKey + ':' + item.topic),
				kind: 'orphan_topic',
				severity: 'info',
				scope,
				scopeKey,
				label,
				message: label + ' 存在长期未链接且近 30 天未命中的专题：「' + item.topic + '」（已 ' + ageDays + ' 天未更新）',
				detail: { topic: item.topic, updatedAt: item.updatedAt, ageDays },
			})
		}
	}

	for (let i = 0; i < activeTopics.length; i += 1) {
		for (let j = i + 1; j < activeTopics.length; j += 1) {
			const scoreRaw = nameSimilarity(activeTopics[i].topic, activeTopics[j].topic)
			if (scoreRaw < TOPIC_SIMILARITY_THRESHOLD) continue
			similarTopics += 1
			const pair = [activeTopics[i].topic, activeTopics[j].topic].sort((a, b) => a.localeCompare(b))
			const similarity = Number(scoreRaw.toFixed(4))
			diagnostics.push({
				id: uniqueId('similar_topic:' + scope + ':' + scopeKey + ':' + pair[0] + ':' + pair[1]),
				kind: 'similar_topic',
				severity: 'info',
				scope,
				scopeKey,
				label,
				message: label + ' 存在名称高度相似的专题：「' + pair[0] + '」与「' + pair[1] + '」（相似度 ' + Math.round(similarity * 100) + '%）',
				detail: { topics: pair, similarity },
			})
		}
	}

	for (const item of activeTopics) {
		const content = typeof item.content === 'string' ? item.content : ''
		const chars = effectiveCharCount(content)
		const duplicateBlocks = countDuplicateBlocksInSections(content)
		const oversized = chars > TOPIC_BLOAT_MAX_CHARS
		if (!oversized && duplicateBlocks === 0) continue
		bloatedTopics += 1
		const reasons = []
		if (oversized) reasons.push('超过 ' + TOPIC_BLOAT_MAX_CHARS + ' 字（当前 ' + chars + ' 字）')
		if (duplicateBlocks > 0) reasons.push('同节存在 ' + duplicateBlocks + ' 条完全重复条目')
		diagnostics.push({
			id: uniqueId('topic_bloat:' + scope + ':' + scopeKey + ':' + item.topic),
			kind: 'topic_bloat',
			severity: 'info',
			scope,
			scopeKey,
			label,
			message: label + ' 的专题「' + item.topic + '」' + reasons.join('，'),
			detail: { topic: item.topic, chars, maxChars: TOPIC_BLOAT_MAX_CHARS, duplicateBlocks },
		})
	}

	return {
		diagnostics,
		metrics: {
			brokenTopicLinks,
			orphanTopics,
			similarTopics,
			bloatedTopics,
		},
	}
}
