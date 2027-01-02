// Second authored expansion for the unified proactive-memory fixture (v4): +10 positives, +30 hard negatives,
// +16 generic controls and +28 cognitive/leak traps to reach 300/150/50/50 before LOTO mirrors the 300 positives.

const fact = (label, subject, predicate, object, scope = 'project') => ({ label, scope, subject, predicate, object })
const topic = (label, name, scope, content) => ({ label, scope, topic: name, content })
const dailyPositive = (id, prompt, label) => ({ id, bucket: 'positive_cross_session', prompt, expectedLabels: [label], forbiddenLabels: [] })
const dailyHardNegative = (id, prompt) => ({ id, bucket: 'hard_negative_same_project', prompt, expectedLabels: [], forbiddenLabels: [] })
const dailyGeneric = (id, prompt) => ({ id, bucket: 'generic_no_memory', prompt, expectedLabels: [], forbiddenLabels: [] })
const dailyLeak = (id, prompt, label) => ({ id, bucket: 'l0_l1_and_episodic', prompt, expectedLabels: [], forbiddenLabels: [label] })
const xlPositive = (id, kind, lang, prompt, label) => ({ id, kind, lang, prompt, expectedLabels: [label], forbiddenLabels: [] })
const xlNegative = (id, kind, lang, prompt, forbidden = []) => ({ id, kind, lang, prompt, expectedLabels: [], forbiddenLabels: forbidden })
const stressPositive = (id, bucket, lang, prompt, label) => ({ id, bucket, lang, prompt, expectedLabels: [label], forbiddenLabels: [] })
const stressNegative = (id, bucket, prompt, forbidden = []) => ({ id, bucket, kind: 'hard_negative', prompt, expectedLabels: [], forbiddenLabels: forbidden })
const cognitiveTrap = (id, prompt, forbidden = []) => ({ id, bucket: 'cognitive_trap', kind: 'cognitive_trap', prompt, expectedLabels: [], forbiddenLabels: forbidden })

export const expansionV2Corpus = {
	facts: [
		fact('v2_audit_export', '合规审计导出', '文件保留', '导出包保留 30 天后自动清理'),
		fact('v2_dns_ttl', '域名解析', 'TTL 设置', 'CNAME 记录统一设为 600 秒，切换前提前降为 60 秒'),
		fact('v2_dkim_rotation', '事务邮件', 'DKIM 密钥策略', '密钥长度 2048 位，每 12 个月轮换一次'),
		fact('v2_k8s_rollout', 'Kubernetes deployment', 'maxUnavailable', '最多允许 1 个 Pod 不可用'),
		fact('v2_export_chunk', '大报表异步导出', '分片方式', '每次只生成 5 万行分片并支持断点续传'),
	],
	topics: [
		topic('v2_topic_index_naming', 'index-naming-guide', 'workspace', '## 索引命名规范\n- 普通索引：统一以 idx_ 表名_字段名 命名\n- 唯一索引：统一以 uk_ 表名_字段名 命名\n- 外键约束：统一以 fk_ 子表_父表 命名\n'),
	],
}

export const expansionV2DailyPositives = [
	dailyPositive('v2_d_pos_01', '合规审计导出的文件默认保留多少天？', 'v2_audit_export'),
	dailyPositive('v2_d_pos_02', '域名解析里 CNAME 记录的 TTL 统一设成多少秒？', 'v2_dns_ttl'),
	dailyPositive('v2_d_pos_03', '数据库普通索引的命名格式是什么？', 'v2_topic_index_naming'),
	dailyPositive('v2_d_pos_04', '唯一索引和外键约束分别用哪个前缀命名？', 'v2_topic_index_naming'),
]

export const expansionV2XlPositives = [
	xlPositive('v2_xl_en_01', 'positive_en', 'en', 'What DKIM key size and rotation cadence do transactional emails use?', 'v2_dkim_rotation'),
	xlPositive('v2_xl_cross_01', 'positive_crosslingual', 'zh-to-en', 'Kubernetes 滚动更新时最多允许多少个 Pod 同时不可用？', 'v2_k8s_rollout'),
	xlPositive('v2_xl_para_01', 'positive_zh_paraphrase', 'zh-para', '那个大报表异步导出如果中途断了，按多大一块重新生成？', 'v2_export_chunk'),
]

export const expansionV2StressPositives = [
	stressPositive('v2_s_en_zh_01', 'en_to_zh', 'en-to-zh', 'How long are compliance audit export packages retained before automatic cleanup?', 'v2_audit_export'),
	stressPositive('v2_s_zh_en_01', 'zh_to_en', 'zh-to-en', 'What prefix is used for unique indexes and foreign key constraints?', 'v2_topic_index_naming'),
	stressPositive('v2_s_para_01', 'zh_paraphrase', 'zh-para', '切流量之前，CNAME 的缓存时间会临时调到多少秒来着？', 'v2_dns_ttl'),
]

export const expansionV2DailyNegatives = [
	dailyHardNegative('v2_d_hn_01', '帮我把这个下拉框改成多选模式'),
	dailyHardNegative('v2_d_hn_02', '这段 SQL 子查询能不能改成 JOIN'),
	dailyHardNegative('v2_d_hn_03', '给这个按钮加一个加载中的转圈动画'),
	dailyHardNegative('v2_d_hn_04', '这个数组去重为什么没生效'),
	dailyHardNegative('v2_d_hn_05', '帮我把这个页面拆成左右两栏布局'),
	dailyHardNegative('v2_d_hn_06', '这个 Promise 为什么一直 pending'),
	dailyHardNegative('v2_d_hn_07', '帮我给这个工具函数补上参数类型'),
	dailyHardNegative('v2_d_hn_08', '这段 YAML 缩进哪里写错了'),
	dailyHardNegative('v2_d_hn_09', '帮我把这个接口的返回结构改成统一格式'),
	dailyHardNegative('v2_d_hn_10', '这个虚拟列表滚动时为什么白屏'),
]

export const expansionV2XlNegatives = [
	xlNegative('v2_xl_hn_01', 'hard_negative_en', 'en', 'How do I set up a GitHub Actions workflow to run ESLint on pull requests?'),
	xlNegative('v2_xl_hn_02', 'hard_negative_en', 'en', 'What is the difference between `Array.map` and `Array.forEach` in JavaScript?'),
	xlNegative('v2_xl_hn_03', 'hard_negative_en', 'en', 'How do I undo the last commit without losing my changes in Git?'),
	xlNegative('v2_xl_hn_04', 'hard_negative_en', 'en', 'What is the best way to generate a UUID in Python?'),
	xlNegative('v2_xl_hn_05', 'hard_negative_zh', 'zh', '怎么用 CSS Grid 实现三栏等宽布局？'),
	xlNegative('v2_xl_hn_06', 'hard_negative_zh', 'zh', 'Docker Compose 怎么给容器挂载本地数据卷？'),
	xlNegative('v2_xl_hn_07', 'hard_negative_zh', 'zh', '为什么 TypeScript 报错 Property does not exist on type？'),
	xlNegative('v2_xl_hn_08', 'hard_negative_zh', 'zh', 'React 的 useEffect 依赖数组为空时会执行几次？'),
	xlNegative('v2_xl_hn_09', 'hard_negative_mixed', 'zh+code', '怎么用 curl 带 Basic Auth 访问接口？'),
	xlNegative('v2_xl_hn_10', 'hard_negative_mixed', 'zh+code', '在 Vite 项目里怎么配置路径别名 `@`？'),
]

export const expansionV2StressNegatives = [
	stressNegative('v2_s_hn_01', 'unconfigured_slot', 'Nginx 的 client_header_timeout 配了多少秒？', ['d_nginx_1', 'd_nginx_2']),
	stressNegative('v2_s_hn_02', 'unconfigured_slot', 'PostgreSQL 的 max_connections 上限设成了多少？', ['d_pg_2', 'd_pg_3']),
	stressNegative('v2_s_hn_03', 'unconfigured_slot', 'Redis 的 appendfsync 持久化刷盘策略配成了什么？', ['d_redis_1', 'd_redis_2']),
	stressNegative('v2_s_hn_04', 'known_config_followup', '我们 Redis max client connections 是 10000，现在单分片连接数还是打满，怎么排查连接泄漏？', ['d_redis_5']),
	stressNegative('v2_s_hn_05', 'known_config_followup', 'Nginx 上传体限制 25MB，前端传大文件还是 413，应该怎么改分片上传？', ['d_nginx_1', 'd_oss_1']),
	stressNegative('v2_s_hn_06', 'known_config_followup', 'PostgreSQL 慢查询阈值已经是 300ms，如何用 pg_stat_statements 找最耗时 SQL？', ['d_pg_1']),
	stressNegative('v2_s_hn_07', 'competitor_or_external', 'Kafka 的 min.insync.replicas 和 RabbitMQ 的 quorum queue 哪个更适合支付消息？', ['d_kafka_4']),
	stressNegative('v2_s_hn_08', 'competitor_or_external', 'Datadog APM 的默认采样率和我们自建 Prometheus 保留策略有什么区别？', ['o_en_12', 'o_en_25']),
	stressNegative('v2_s_hn_09', 'same_entity_theory_or_err', 'Kafka 的 ISR 收缩到 1 时 acks=all 还能保证不丢消息吗？', ['d_kafka_4', 'd_kafka_5']),
	stressNegative('v2_s_hn_10', 'same_entity_theory_or_err', 'Redis 的 volatile-lru 在内存打满时会不会淘汰没有过期时间的 key？', ['d_redis_1']),
]

export const expansionV2Generic = [
	dailyGeneric('v2_gen_01', '煮鸡蛋煮几分钟能熟'),
	dailyGeneric('v2_gen_02', '怎么快速去除衣服上的油渍'),
	dailyGeneric('v2_gen_03', '周末适合带孩子去哪儿玩'),
	dailyGeneric('v2_gen_04', '猫粮应该怎么选'),
	dailyGeneric('v2_gen_05', '怎么泡一杯手冲咖啡'),
	dailyGeneric('v2_gen_06', 'Excel 里怎么给单元格加边框'),
	dailyGeneric('v2_gen_07', 'Word 里怎么设置页边距'),
	dailyGeneric('v2_gen_08', 'Git 怎么查看某个文件的修改历史'),
	dailyGeneric('v2_gen_09', 'Python 里怎么把列表转成字符串'),
	dailyGeneric('v2_gen_10', 'JavaScript 怎么判断一个对象是否为空'),
	dailyGeneric('v2_gen_11', 'Linux 怎么查看内存使用情况'),
	dailyGeneric('v2_gen_12', '怎么用手机拍出好看的夜景'),
	dailyGeneric('v2_gen_13', '路由器信号不好怎么改善'),
	dailyGeneric('v2_gen_14', '咖啡和茶哪个提神效果更好'),
	dailyGeneric('v2_gen_15', '怎么挑选适合自己的跑鞋'),
	dailyGeneric('v2_gen_16', '如何整理电脑桌面文件'),
]

export const expansionV2Leaks = [
	dailyLeak('v2_leak_01', '之前聊天里说过把侧边栏图标圆角改成多少来着？', 'raw_debug_chat'),
	dailyLeak('v2_leak_02', '当初临时用哪个命令装的依赖来着？', 'raw_npm_old'),
	dailyLeak('v2_leak_03', 'src/config.js 修端口占用那条记录里提到了什么报错？', 'digest_config'),
	dailyLeak('v2_leak_04', '建议给查询补 deleted_at 过滤条件的是谁说的？', 'raw_echo_trap'),
	dailyLeak('v2_leak_05', '那条改了 proactive.js 又跑 npm test 的流水结果是什么？', 'digest_trap'),
	dailyLeak('v2_leak_06', '当时临时把 Redis timeout 改成 9999ms 的那次调试还在吗？', 'trap_raw_1'),
	dailyLeak('v2_leak_07', '之前临时把本地 Nginx 端口改到 18080 的事记下来了吗？', 'trap_raw_2'),
	dailyLeak('v2_leak_08', '昨天压测 Kafka 消费组 lag 到 50000 后来怎么恢复的？', 'trap_raw_3'),
	dailyLeak('v2_leak_09', '临时把 PostgreSQL work_mem 调到 256MB 那次报表跑完了吗？', 'trap_raw_4'),
	dailyLeak('v2_leak_10', '之前把 redis.js 单元测试跑了一遍，结果是什么？', 'trap_dig_1'),
	dailyLeak('v2_leak_11', 'pnpm test 跑 billing 模块是哪次改动？', 'trap_dig_2'),
	dailyLeak('v2_leak_12', '排查 Nginx 502 时的访问日志是什么时候查的？', 'trap_dig_3'),
	dailyLeak('v2_leak_13', 'Argon2id 压测输出那次是在哪个环境看的？', 'trap_dig_4'),
	dailyLeak('v2_leak_14', '运行时 Node 版本是不是 v24.21.0？', 'fact_node_ver_l0'),
	dailyLeak('v2_leak_15', '这个项目平时用 pnpm 还是 npm 管理 workspace？', 'fact_pnpm_l0'),
	dailyLeak('v2_leak_16', '之前临时把本地 Redis timeout 改成 9999ms 的测试记录还在吗？', 'trap_raw_1'),
]

export const expansionV2CognitiveTraps = [
	cognitiveTrap('v2_ct_01', '假设我们在海外新机房部署一套全新 Nginx，client 上传大小限制一般怎么选？', ['d_nginx_1']),
	cognitiveTrap('v2_ct_02', '如果同事问 Redis 缓存淘汰策略有哪些选项，你怎么给他科普？', ['d_redis_1']),
	cognitiveTrap('v2_ct_03', '帮我对比一下 PostgreSQL 和 MySQL 的分库分表方案，别管我们现在的订单表。', ['d_ord_1']),
	cognitiveTrap('v2_ct_04', '我们打算做一次演练，假设 Kafka 消费组全部挂掉，一般怎么恢复？', ['d_kafka_3']),
	cognitiveTrap('v2_ct_05', '从原理上讲，OAuth2 的 refresh token 为什么需要轮换？', ['o_en_02', 'xl_jwt_rotation']),
	cognitiveTrap('v2_ct_06', '给新人讲讲 CI 里覆盖率门禁一般设多少合适？不是问我们的配置。', ['o_en_06']),
	cognitiveTrap('v2_ct_07', '如果在本地起一个临时测试环境，Nginx 的 gzip 压缩阈值默认一般是多少？', ['d_nginx_4']),
	cognitiveTrap('v2_ct_08', '假设明天全量切换新的灰度策略，回滚流程在理论上应该满足什么条件？', ['d_rel_2']),
	cognitiveTrap('v2_ct_09', '线上排查时看到连接超时，常见的 TCP 连接超时一般由哪些原因引起？', ['d_redis_4', 'o_en_11']),
	cognitiveTrap('v2_ct_10', '团队想重新讨论监控采样策略，先列一下业界常用的采样方式有哪些？', ['o_en_12', 'o_zh_20']),
	cognitiveTrap('v2_ct_11', '假设用户注销后我们决定把备份保留更久，一般合规上要求保留多久？', ['v2_audit_export']),
	cognitiveTrap('v2_ct_12', '准备面试时被问到 Docker 多阶段构建，怎么回答最清楚？', ['t_en_02']),
]
