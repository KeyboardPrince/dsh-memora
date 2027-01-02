import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
	adjudicateProactiveWithRerank,
	hasConflictingSubjectEntity,
	hasUnmatchedConfigKey,
	hasUnsupportedValueConfirmation,
	isHypotheticalGenericQuestion,
	shouldProactiveRecall,
} from '../src/proactive.js'

describe('narrowed prompt & candidate hard guards', () => {
	it('does not treat bare third-party or internal if/general phrasing as generic non-recall questions', () => {
		const internalPrompts = [
			'第三方接口的密钥放在哪个配置中心？',
			'对外分享文档的默认权限是什么？',
			'如果我们要调整订单服务的超时时间，一般设多少比较合适？',
			'假如按我们团队的规范，代码注释一般怎么写？',
			'之前我们约定的超时时间是多少？',
		]
		for (const p of internalPrompts) {
			assert.equal(isHypotheticalGenericQuestion(p), false, p)
			assert.equal(shouldProactiveRecall(p), true, p)
		}
	})

	it('still filters hypothetical generic knowledge including interview preference traps', () => {
		const genericPrompts = [
			'假设面试时被问到，大家通常有什么编码偏好？',
			'如果面试官问一般大家有哪些命名偏好，怎么回答？',
			'what if we deploy a new gateway, what is the typical timeout?',
			'what if we deploy a new gateway, what is the usually timeout?',
		]
		for (const p of genericPrompts) {
			assert.equal(isHypotheticalGenericQuestion(p), true, p)
			assert.equal(shouldProactiveRecall(p), false, p)
		}
	})

	it('does not mistake method chains, filenames or domains for config keys', () => {
		const nonConfig = [
			'os.path.join 拼接路径在我们的部署脚本里写在哪？',
			'process.env.PATH 在我们镜像里默认是什么？',
			'object.prototype.toString 的兼容性约定是什么？',
			'report_final_v2.pdf 文件存在哪？',
			'api.example.com 的域名解析记录在哪配？',
		]
		for (const p of nonConfig) {
			assert.equal(hasUnmatchedConfigKey(p, 'Python 路径与部署文件说明'), false, p)
		}
		assert.equal(hasUnmatchedConfigKey('Nginx 的 client_body_timeout 超时时间配了多少秒？', 'Nginx upload body limit via client_max_body_size'), true)
		assert.equal(hasUnmatchedConfigKey('Nginx 的 client_body_timeout 超时时间配了多少秒？', 'Nginx client_body_timeout 60s'), false)
		assert.equal(hasUnmatchedConfigKey('Kafka max.message.bytes 配了多少？', 'Kafka max.message.bytes=1048576'), false)
	})

	it('avoids HTTP method and generic abbreviation entity conflicts while preserving real conflicts', () => {
		assert.equal(hasConflictingSubjectEntity('POST 请求上传文件大小限制是多少？', 'Nginx · client_max_body_size：50m'), false)
		assert.equal(hasConflictingSubjectEntity('P0 告警升级要多久？', '值班 SOP · 升级机制：值班长确认后升级'), false)
		assert.equal(hasConflictingSubjectEntity('Kubernetes Pod 驱逐阈值是多少？', 'GRPC 网关 · 限流阈值：每秒 200 请求'), false)
		assert.equal(hasConflictingSubjectEntity('Stripe webhook 并发数怎么配？', 'stripe-ops ## 并发配置 默认 worker 数 4'), false)
		assert.equal(hasConflictingSubjectEntity('Stripe webhook worker 并发线程数是多少？', 'Redis · max client connections：10000'), true)
		assert.equal(hasConflictingSubjectEntity('v1 接口超时怎么配？', 'Redis · v10 接口超时：30s'), true)
	})
})

describe('adjudicator disableNewGuards option', () => {
	it('bypasses subject-entity hard guard only when explicitly requested', () => {
		const baseItems = [{ ref: 'fact:guard-1', kind: 'fact', line: 'Redis · max connections：10000', bestWindow: 'Stripe webhook worker timeout', specificHits: 2, finalScore: 0.9 }]
		const ceProbsByRef = new Map([['fact:guard-1', 0.90]])
		const blocked = adjudicateProactiveWithRerank({ baseItems, wideCandidates: [], ceProbsByRef, recallPreset: 'balanced' })
		const allowed = adjudicateProactiveWithRerank({ baseItems, wideCandidates: [], ceProbsByRef, recallPreset: 'balanced', disableNewGuards: true })
		assert.deepEqual(blocked, [])
		assert.deepEqual(allowed.map((x) => x.ref), ['fact:guard-1'])
	})

	it('bypasses hypothetical generic gate only when explicitly requested', () => {
		const prompt = '假设第三方物流平台高峰期大量重复推单导致报错，Zephralix 一般投递失败多少次会把消息扔进死信队列？'
		assert.equal(shouldProactiveRecall(prompt), false)
		assert.equal(shouldProactiveRecall(prompt, { disableNewGuards: true }), true)
	})
})

describe('narrowed hypothetical internal-config gate and value-confirmation guard', () => {
	it('allows internal current-config questions and concrete named-product config phrasing despite 假设+一般', () => {
		const prompts = [
			'假设调度器刚触发抢占，现有配置里冷启动宽限期一般是多少秒？按已有配置值回答。',
			'如果源库做主备切换导致报错，Cendralis 同步失败重试上限当前配的是多少？',
			'假设推送网关偶尔抖动，Mavrelith 的到达回执一般等多久算超时？',
			'假设分区小文件暴涨，Norvethix 小文件合并触发阈值现在配的是什么条件？',
		]
		for (const prompt of prompts) {
			assert.equal(isHypotheticalGenericQuestion(prompt), false, prompt)
			if (/一般|通常/.test(prompt)) assert.equal(isHypotheticalGenericQuestion(prompt, { legacyHypotheticalGate: true }), true, prompt)
		}
	})

	it('still blocks general advice, temporary/new environments, third-party hypotheticals and interviews', () => {
		const prompts = [
			'假设面试时被问到，大家通常有什么编码偏好？',
			'如果临时起一个测试环境，Nginx 的 gzip 压缩阈值默认一般是多少？',
			'假设第三方物流平台高峰期重复推单，Zephralix 一般投递失败多少次会进死信队列？',
			'假设 Redis 缓存满了，一般怎么淘汰比较好？',
			'what if we deploy a new gateway, what is the typical timeout?',
		]
		for (const prompt of prompts) assert.equal(isHypotheticalGenericQuestion(prompt), true, prompt)
	})

	it('blocks unsupported asserted values in confirmation questions and allows matching values', () => {
		const wrongs = [
			['Vastrelune 回源超时是不是 60 秒？', 'Vastrelune · 回源超时：20 秒', '20 秒'],
			['Tiralveth 的 TTL 默认也是 300 秒吧？', 'Tiralveth · 否定缓存 TTL：30 秒', '30 秒'],
			['Cendralis 保留时长是不是 30 天？', 'Cendralis · 增量位点保留时长：72 小时', '72 小时'],
			['Cendralis 最大拉取行数是不是 50000 行？', 'Cendralis · 单批次最大拉取行数：20000 行', '20000 行'],
			['Orynvexis 默认 CRF 应该是 18 吧？', 'Orynvexis · HEVC 默认输出质量：默认 CRF 23，码率上限 8 Mbps', '默认 CRF 23，码率上限 8 Mbps'],
			['Thalquora 有害概率阈值应该是 0.95 吧？', 'Thalquora · 文本机审阈值：有害概率 ≥ 0.86 直接拒绝', '有害概率 ≥ 0.86 直接拒绝'],
			['Lyrmekor 空值率阈值是不是 5%？', 'Lyrmekor · 空值率强阻断阈值：0.5%', '0.5%'],
			['Mavrelith 回执超时默认就是 30 秒吧？', 'Mavrelith · 到达回执超时：等待 8 秒，重发间隔 30 秒', '等待 8 秒，重发间隔 30 秒'],
		]
		for (const [prompt, doc, objectText] of wrongs) assert.equal(hasUnsupportedValueConfirmation(prompt, doc, { kind: 'fact', objectText }), true, prompt)
		// Confirmation clause after a comma with the slot name in the previous clause.
		assert.equal(hasUnsupportedValueConfirmation('Ruvanthel 本地缓存的热点命中率告警下限，我记得定的是 85%，对吧？', 'Ruvanthel 本地缓存 · 热点命中率告警下限：92%', { kind: 'fact', objectText: '92%' }), true)
		assert.equal(hasUnsupportedValueConfirmation('Ruvanthel 本地缓存的热点命中率告警下限，我记得定的是 92%，对吧？', 'Ruvanthel 本地缓存 · 热点命中率告警下限：92%', { kind: 'fact', objectText: '92%' }), false)
		const rights = [
			['Vastrelune 回源超时是不是 20 秒？', 'Vastrelune · 回源超时：20 秒', '20 秒'],
			['Vastrelune 回源超时是不是 1 分钟？', 'Vastrelune · 回源超时：60 秒', '60 秒'],
			['Orynvexis 默认 CRF 是不是 18 吧？', 'Orynvexis · HEVC 默认输出质量：默认 CRF 18', '默认 CRF 18'],
			['PostgreSQL 慢查询阈值是不是 300ms？', 'PostgreSQL · 慢查询阈值：300ms', '300ms'],
		]
		for (const [prompt, doc, objectText] of rights) assert.equal(hasUnsupportedValueConfirmation(prompt, doc, { kind: 'fact', objectText }), false, prompt)
	})

	it('blocks unsupported confirmation for unconfigured slots but preserves other slots and non-confirm contexts', () => {
		const unconfiguredDoc = 'Pluvionex 审批催办升级机制 工单超时自动升级：24 小时，最多 2 级'
		assert.equal(hasUnsupportedValueConfirmation('Pluvionex 的工单附件大小上限是不是默认 200 MB？', unconfiguredDoc, { kind: 'topic' }), true)
		const multi = 'Cendralis 的增量位点保留时长是不是也是 30 天？另外它的失败重试次数是多少？'
		assert.equal(hasUnsupportedValueConfirmation(multi, 'Cendralis · 失败重试次数上限：5 次', { kind: 'fact', objectText: '5 次' }), false)
		assert.equal(hasUnsupportedValueConfirmation(multi, 'Cendralis · 增量位点最大保留时长：72 小时', { kind: 'fact', objectText: '72 小时' }), true)
		assert.equal(hasUnsupportedValueConfirmation('Nginx 超时是 30 秒对吧？', 'Redis · 超时：20 秒', { kind: 'fact', objectText: '20 秒' }), false)
		assert.equal(hasUnsupportedValueConfirmation('Redis 内存调到 512MB 时淘汰策略怎么配？', 'Redis · 内存上限：2GB', { kind: 'fact', objectText: '2GB' }), false)
	})

	it('enforces value-confirmation guard inside adjudicator and supports explicit baseline switches', () => {
		const baseItems = [{ ref: 'fact:guard-v', kind: 'fact', subjectText: 'Vastrelune', predicateText: '回源超时', objectText: '20 秒', line: '[事实 fact:guard-v] Vastrelune · 回源超时：20 秒', bestWindow: 'Vastrelune 回源超时是不是 60 秒？', specificHits: 3, finalScore: 0.9 }]
		const ceProbsByRef = new Map([['fact:guard-v', 0.95]])
		const blocked = adjudicateProactiveWithRerank({ baseItems, wideCandidates: [], ceProbsByRef, recallPreset: 'balanced', prompt: 'Vastrelune 回源超时是不是 60 秒？' })
		const legacyBase = adjudicateProactiveWithRerank({ baseItems, wideCandidates: [], ceProbsByRef, recallPreset: 'balanced', prompt: 'Vastrelune 回源超时是不是 60 秒？', disableValueConfirmationGuard: true })
		assert.deepEqual(blocked, [])
		assert.deepEqual(legacyBase.map((x) => x.ref), ['fact:guard-v'])
		assert.deepEqual(adjudicateProactiveWithRerank({ baseItems, wideCandidates: [], ceProbsByRef, recallPreset: 'balanced', prompt: '无关前缀。' + '背景补充。' + 'Vastrelune 回源超时是不是 60 秒？', disableNewGuards: true }).map((x) => x.ref), ['fact:guard-v'])
	})
})
