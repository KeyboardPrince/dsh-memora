import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { runIdleMaintenance } from '../src/maintenance.js'
import { resolveMusePaths } from '../src/muse-files.js'
import {
	createConsolidateSnapshot,
	listConsolidateSnapshots,
	pruneConsolidateSnapshots,
	undoConsolidation,
} from '../src/slim-snapshots.js'
import { openStore } from '../src/store.js'

test('pruneConsolidateSnapshots enforces maxKeep and maxAgeMs', () => {
	const home = mkdtempSync(join(tmpdir(), 'memora-snap-prune-'))
	try {
		const paths = resolveMusePaths(home)
		mkdirSync(paths.root, { recursive: true })
		writeFileSync(paths.globalMemory, '# 全体记忆\n', 'utf8')
		const now = 1_800_000_000_000
		const DAY = 86_400_000
		for (let i = 0; i < 6; i++) {
			createConsolidateSnapshot(home, [{ path: paths.globalMemory, existed: true, content: 'v' + i }], {
				createdAtMs: now - i * DAY,
			})
		}
		// Force timestamps in filenames via old snapshot creation or direct maxKeep check
		const res = pruneConsolidateSnapshots(home, { maxKeep: 3, maxAgeMs: 14 * DAY, now })
		assert.equal(res.removed, 3)
		assert.equal(listConsolidateSnapshots(home).length, 3)
	} finally {
		rmSync(home, { recursive: true, force: true })
	}
})

test('runIdleMaintenance auto-purges expired trash and runs snapshot-backed safe auto-consolidation when over budget', async () => {
	const home = mkdtempSync(join(tmpdir(), 'memora-auto-maint-'))
	const store = openStore(join(home, 'mind.db'))
	try {
		const paths = resolveMusePaths(home)
		mkdirSync(paths.root, { recursive: true })
		const DAY = 86_400_000
		const now = 1_800_000_000_000

		// 1. Expired trashed raw (> 30d old)
		const oldTrashId = store.insertRaw({ text: '旧回收站原话', role: 'user', ts: now - 50 * DAY })
		store.softDeleteRaw(oldTrashId, now - 40 * DAY)

		// 2. Over-budget MEMORY.md (> 3000 chars) with a pinned line and old cold entries
		const oldLines = []
		for (let i = 0; i < 45; i++) {
			oldLines.push(`- 2026-01-01 历史条目 ${i}：这是一段用于测试自动拆片的较长背景说明内容，编号 ${i}，确保超过常驻字数预算阈值。`)
		}
		const initialMd =
			'# 全体记忆\n\n## 关于你\n- [pin] 称呼：主人\n\n## 跨项目记忆\n' + oldLines.join('\n') + '\n'
		writeFileSync(paths.globalMemory, initialMd, 'utf8')

		const report = runIdleMaintenance({
			home,
			store,
			now,
			aiSlimDays: 30,
			trashDays: 30,
			autoConsolidate: true,
		})
		assert.equal(report.trashPurged, 1)
		assert.ok(report.autoConsolidated?.snapshotId, 'auto-consolidation must record a snapshotId')
		assert.ok(report.autoConsolidated.shardedTopics.length > 0 || report.autoConsolidated.deduplicated > 0)

		// Pinned entry must remain intact
		const afterMd = (await import('node:fs')).readFileSync(paths.globalMemory, 'utf8')
		assert.match(afterMd, /\[pin\] 称呼：主人/)

		// Undo snapshot must restore verbatim
		const undone = undoConsolidation(home, report.autoConsolidated.snapshotId)
		assert.equal(undone.ok, true)
		const restoredMd = (await import('node:fs')).readFileSync(paths.globalMemory, 'utf8')
		assert.equal(restoredMd, initialMd)
	} finally {
		store.close()
		rmSync(home, { recursive: true, force: true })
	}
})

test('auto-consolidation over budget shards safe cold items while leaving conflicts and pins untouched', () => {
	const home = mkdtempSync(join(tmpdir(), 'memora-auto-safe-'))
	const store = openStore(join(home, 'mind.db'))
	try {
		const paths = resolveMusePaths(home)
		mkdirSync(paths.root, { recursive: true })
		const now = 1_800_000_000_000
		const safeColdLines = ["- 2025-02-01 物流追踪：运单状态机只允许单向推进，异常签收需上传凭证，轨迹节点保留操作员工号。","- 2025-02-02 客服工单：优先级由影响范围与等待时长计算，重复来件自动关联母单，结案前必须填写根因。","- 2025-02-03 会议预约：会议室冲突检测覆盖设备借用，跨时区参与者显示本地时间，取消后释放候补队列。","- 2025-02-04 库存盘点：循环盘点按周转率抽样，差异超过阈值触发复盘，批次号与货架位置同时冻结。","- 2025-02-05 合同审批：金额分档决定会签节点，法务意见只追加不覆盖，电子签章时间戳写入存证摘要。","- 2025-02-06 课程排表：教师与教室双资源约束求解，连堂课程优先上午，节假日调休自动顺延到下一周。","- 2025-02-07 医疗随访：量表评分按版本解释，异常指标提醒责任护士，患者隐私字段在导出时脱敏。","- 2025-02-08 车队调度：车辆保养里程与司机工时联合约束，临时改派保留原计划，油耗异常标记待核查。","- 2025-02-09 零售促销：满减与折扣互斥规则集中配置，会员价取最优组合，活动库存单独锁定避免超卖。","- 2025-02-10 设备巡检：点检项绑定二维码位置，漏检自动生成补检任务，照片压缩后上传并保留拍摄时刻。","- 2025-02-11 账单分摊：公共费用按面积与人数加权，舍入尾差归入最大份额，调整记录保留审批意见。","- 2025-02-12 招聘面试：候选人评分维度权重可配置，面试官回避关联企业，反馈在解锁前互相不可见。","- 2025-02-13 科研样本：冻存管按层级坐标定位，出入库需双人复核，温度偏离报警联动备用制冷机组。","- 2025-02-14 建筑图纸：图层命名遵循专业前缀，碰撞检查结果按楼层分组，修订云线关联变更单编号。","- 2025-02-15 电商退货：退货原因码驱动质检路由，拆封商品折价规则公开，退款在原支付渠道发起。","- 2025-02-16 保险理赔：影像资料自动分类，缺失材料一次性告知，小额案件走快速通道并保留抽查比例。","- 2025-02-17 能源计量：电表读数按倍率换算，峰谷平电价分时统计，缺失时段采用插值并标注估算标记。","- 2025-02-18 生产排程：瓶颈工序优先分配班次，换线时间计入准备窗口，急单插队需记录授权来源。","- 2025-02-19 资产盘点：二维码标签采用耐磨材质，折旧年限按类别维护，报废处置需附回收凭证。","- 2025-02-20 物业报修：报修单按公共区域与户内分流，紧急漏水直派值班组，完工评价影响承包商等级。","- 2025-02-21 版本发布：灰度批次按租户哈希划分，回滚阈值绑定错误率与延迟，发布窗口避开结算高峰。","- 2025-02-22 数据脱敏：测试环境使用可逆假名映射，生产快照禁止下载到个人设备，审计日志保存操作人。","- 2025-02-23 证书管理：到期前三十天提醒续签，私钥仅存加密模块，吊销列表每日同步到边缘网关。","- 2025-02-24 物流计费：首重续重按分区价目计算，体积重与实际重取较大值，燃油附加费按公布周期更新。","- 2025-02-25 电子发票：抬头校验税号格式，红冲必须关联原蓝票，开票结果异步回写并保留请求流水。","- 2025-02-26 访客登记：预约码一次性核销，黑名单校验在发码前执行，离场超时提醒前台确认状态。","- 2025-02-27 运动训练：心率区间依据最大摄氧量估算，恢复日强度自动下调，伤病史触发动作替代建议。","- 2025-02-28 园艺养护：浇水频率随季节与盆径调整，施肥记录绑定批次浓度，病虫害照片保留处理前后对照。","- 2025-02-29 摄影归档：原始底片按拍摄日期分卷，校色版本单独保存，导出水印位置与透明度可配置。","- 2025-02-30 桌游记录：积分规则在开局前锁定，平局按次级指标排名，角色配置与剧本版本一并存档。","- 2025-02-31 烘焙配方：面粉吸水率决定液体调整量，发酵温度与时长分别记录，成品高度作为复盘指标。","- 2025-02-32 乐器练习：慢速节拍器分段循环，错音位置标记到小节，每周录音对比音准与节奏稳定度。","- 2025-02-33 天文观测：赤道仪校准记录极轴偏差，滤镜曝光按目标亮度叠加，云量突变自动暂停拍摄。","- 2025-02-34 骑行路线：海拔曲线按每公里聚合，补给点标注营业时间，施工封路在出发前重新核验。","- 2025-02-35 咖啡冲煮：研磨度按萃取时间回调，水温与粉水比分别记录，杯测风味标签用于下一批对照。","- 2025-02-36 语言学习：生词按间隔重复安排复习，听力材料分级标注语速，口语录音保留原声与转写。","- 2025-02-37 家具组装：五金件按步骤分袋编号，板材正反以贴纸识别，剩余螺丝建议保留以便后期加固。","- 2025-02-38 宠物照护：疫苗日期与体重曲线关联，驱虫提醒按体重分档，异常食欲连续记录后提示就诊。","- 2025-02-39 旅行预算：交通住宿餐饮分别设定上限，汇率按结算日快照换算，超支项目需从机动金调剂。","- 2025-02-40 手工皮具：裁切模板标注皮向，缝线孔距保持均匀，边油分薄层打磨并记录干燥间隔。","- 2025-03-01 城市徒步：路线避开机动车道，补给点间距不超过五公里，雨后湿滑路段提前标注绕行。","- 2025-03-02 独立书店：库存按版次区分，预订到货短信通知，借阅破损等级在归还时由店员复核。","- 2025-03-03 社区花园：堆肥温度每周测量，雨水收集桶溢流接入排水沟，志愿者排班表张贴在入口。","- 2025-03-04 家庭药箱：开封日期写到药盒侧面，儿童剂量单独贴签，过期药品送往指定回收点。","- 2025-03-05 旧物修复：木器裂缝先清理再补胶，金属锈蚀按程度选择打磨，修复前后照片编号保存。","- 2025-03-06 观鸟记录：时间地点与天气一并登记，稀有鸟种隐藏精确巢址，照片仅作个体识别辅助。","- 2025-03-07 手工皂制作：碱液浓度按批次检测，油脂皂化值决定用量，脱模时间随室温调整并记录。","- 2025-03-08 模型涂装：底漆干燥后薄涂多层，金属漆最后喷保护层，稀释比例按颜料品牌分别登记。","- 2025-03-09 茶具养护：紫砂壶专茶专用，瓷杯茶垢用软刷清理，长期不用时彻底晾干再入柜。","- 2025-03-10 自行车保养：链条每两百公里清洁上油，胎压按载重调整，刹车皮磨损到刻线立即更换。","- 2025-03-11 家庭影音：投影幕布避开顶灯反光，环绕音箱高度与坐姿耳位齐平，线材编号便于检修。","- 2025-03-12 收纳整理：换季衣物真空压缩前确认干燥，工具箱按使用频率分层，标签注明最后盘点日期。","- 2025-03-13 烘焙咖啡：生豆含水率影响烘焙曲线，一爆时间作为批次基准，冷却后静置排气再密封。","- 2025-03-14 星空摄影：暗场与平场单独归档，堆栈前剔除拖线帧，赤道仪配重平衡在架设后复核。","- 2025-03-15 阳台种菜：轮作表避开同科连作，浇水见干见湿，挂果期补充钾肥并记录采收重量。"];
		const pinLine = '- [pin] 称呼：主人'
		const conflictA = '- **默认测试框架**：Vitest'
		const conflictB = '- **默认测试框架**：node --test'
		const initialMd =
			'# 全体记忆\n\n## 关于你\n' + pinLine + '\n\n## 跨项目记忆\n' + conflictA + '\n' + conflictB + '\n' + safeColdLines.join('\n') + '\n'
		writeFileSync(paths.globalMemory, initialMd, 'utf8')

		const report = runIdleMaintenance({ home, store, now, aiSlimDays: 0, trashDays: 0, autoConsolidate: true })
		assert.ok(report.autoConsolidated?.snapshotId)
		assert.ok(report.autoConsolidated.shardedTopics.includes('跨项目记忆'))

		const afterMd = readFileSync(paths.globalMemory, 'utf8')
		assert.ok(afterMd.includes(pinLine), 'pinned entry must remain untouched')
		assert.ok(afterMd.includes(conflictA), 'first side of the semantic conflict must stay untouched')
		assert.ok(afterMd.includes(conflictB), 'second side of the semantic conflict must stay untouched')
		assert.ok(!afterMd.includes('- 2025-02-01 物流追踪：'), 'safe cold item should move out of MEMORY.md')
		const topicPath = join(paths.root, 'topics', '跨项目记忆.md')
		assert.match(readFileSync(topicPath, 'utf8'), /物流追踪/)

		const undone = undoConsolidation(home, report.autoConsolidated.snapshotId)
		assert.equal(undone.ok, true)
		assert.equal(readFileSync(paths.globalMemory, 'utf8'), initialMd)
	} finally {
		store.close()
		rmSync(home, { recursive: true, force: true })
	}
})
