# 第五轮独立盲测确认：规范子问题统一、多分组宽豁免、求确认豁免与增强数值/单位前提护栏（一次性预注册）

> 验证目标：在保留前四轮已确认结构与护栏（假设门控收窄、数值前提护栏、子问题宽检索、分桶轮转、分组裁决、同槽专题去重）的基础上，验证本轮新增改动——全篇统一规范子问题列表与干净子句抽取、仅多分组内生效的宽候选豁免（0.35）、紧邻确认问句豁免 `isFactAlreadyStatedInPrompt`、增强数值/单位类别前提护栏（覆盖“吗”与英文 Is/Are 问法）及单位词实体过滤、按完整正文做同槽 topic 去重。预登记后模型在盲测集上**只执行了一次**（退出码 0），跑后与跑完 lint/全量测试后 8 个预登记代码文件哈希与题库 SHA-256 均未改变，r1～r4 四套封存盲测哈希亦全部不变。

> **总体结论如实说明：预注册的 5 条判据通过 4 条（4/5），未全过。** 未通过的是第 2 条 `multiIntentRecallStableGain`：本套盲测的 `multi_intent` 子集上 `prod_new` 与 `prev_prod` 逐槽位完全持平（R 均为 64.44%，配对 Δ=0，CI [0,0]）。其余 4 条（总体 F1 稳定提升、精确率 2pp 非劣、负例误插不明显恶化且错误值确认误插不增、求确认与长背景单参数召回提升且手册专题不受损）全部通过。未改动预登记判据、未重跑盲测。

## 1. 本轮改动明细（均在未提交工作区，未 commit/push/发版）

- **求确认豁免（`isFactAlreadyStatedInPrompt` 默认开启，`disableConfirmQuestionExempt` 可关）**：开发集实验先证宽豁免在 550 硬负上 forbidden 增加 2→4 被拒；收紧为“被确认数值到句末问号间仅允许紧邻确认语气词（吗/对吧/对吗/right 等），英文要求值后紧跟 `?` 且句首 `Is/Are`，带排障语气词（为什么/怎么还不生效等）一律不豁免”后，三条预先承诺的验收线全过（求确认专项小集正确召回 0%→97.78%、错误值误插仅 +1 道且 forbidden 不增；550 F1 0.8514→0.8535 且误插/forbidden 零增；128 集 CVC 召回 46.4%→60.7% 且负例误插零增）。默认开启并进入生产。
- **全篇统一规范子问题列表（修复第四轮分组结构缺陷）**：第四轮按每个候选自己的 `item.bestWindow`（重叠滑动字符窗口）单独抽子问题，导致同一逻辑问题在不同窗口里被切成不同字符串而拆成假组；且兜底正则把背景句里的“几个”（如“最近几个缓存节点”）误判为疑问词、单问号子句时回退整段含背景甚至跨段拼接的窗口文本。本轮改为从完整 `prompt` 只算一次 `buildSubQuestionQueries`，严格优先取以问号结尾的子句（长句只截连续尾部、不跨段拼接），单问号子句先试“分别”连词拆分、否则只返回干净子句本身；子问题向量宽检索、`buildRerankScoringPlan` 打分变体与分组 `query` 共用同一 `canonicalSubQs` 字符串列表（`maxPairs` 仍保持预设默认 24，不加行数）。
- **仅多分组内的宽候选豁免**：开发集实验表明无差别放宽宽候选门槛会把 128 负例误插推高；改为只在分组裁决的多子问题组内部（`args.multiGroup === true`）启用宽候选 `specificHits>=2 && CE>=strongLexKeepTh` 豁免和 `0.35` 的宽候选门槛（`multiWideKeepTh`），单意图全局裁决的宽候选规则逐字节保持第四轮原样；`disableMultiWideRescue` 可还原。
- **接口陷阱修复**：`adjudicateProactiveWithRerank` 原先在 `options.ceProbsByRef` 缺失时直接 `return baseItems`（未过滤的初筛候选），导致第四轮新加的 `pairEntries/pairProbs` 自动派生分支不可达。现改为：传了 `pairEntries/pairProbs` 时自动用 `aggregateRerankPairProbs` 派生 `ceProbsByRef` 再裁决，并补单测锁死。核实过生产 `index.js` 与原评测脚本原本都传了 `ceProbsByRef`，故第四轮线上与盲测成绩未受此缺陷影响。
- **主体别名归一与单位词过滤**：`hasConflictingSubjectEntity` 支持别名表（`postgres`→`postgresql`，修复 CE 0.957 正确事实被当跨品牌误杀；`legacyEntityAlias` 可还原），并默认将 `mib/mb/gb/qps/ms` 等单位 token 排除在实体匹配之外（修复问 `Zyrqenox` 内存 MiB 时因共享 `MiB` 而放行另一品牌 `Ruvanthel` 事实的漏洞；`disableEntityUnitFilter` 可还原）。
- **增强数值/单位类别前提护栏与 topic 正文去重**：`hasUnsupportedValueConfirmation` 将问号句尾“吗/么”与英文句首 `Is/Are` 带数量问法纳入确认前提检查；新增 `unitKey` 严格单位类别比较（如 `2000 台` 的 `count` 与 `2000 QPS` 的 `custom:qps` 不再因裸数值相同而被视为相等）；topic 候选做前提核对时只取与断言内容词匹配的句段数字（不再拿整段手册里乱撞的数字过关）。`isTopicRedundantToSelectedFact` 查值时同时核对候选完整正文（`rerankDoc`/`rawText`），不再只查 snippet 小片段。基线开关：`legacyValueGuardRules`、`legacyTopicDedupRules`。
- **明确放弃的第 2/3 项尝试（均有开发集或离线证据，未进入生产）**：① 删除了一次未触发过的布尔前提函数死代码；② `maxPairs` 提 32 与相关性路由回放在开发集与 24 行打平（CI [0,0]），为不白付延迟退回 24 行与原轮转；③ **同组双表述“术语桥” `queryBridge` 开发集否决已移除**：它使 120 多意图开发集召回从 79.67% 跌至 68.67%（挤占子问题预算），550 误插从 4/250 翻倍到 8/250；④ **离线替换更大单精排模型否决，保留 34MB 现模型**：在相同候选池与逐题打分口径下离线测试 3 个本地缓存多语 CE（`onnx-community/gte-multilingual-reranker-base` 325MB、`jinaai/jina-reranker-v2-base-multilingual` 267MB、`Horizon-Labs/multilingual-reranker-small` 256MB），与当前 `asuka812378/bilingual-reranker-small-zh-en-v1`（34MB）对比：gte 热态 24 对 828ms 超 450ms 预算且 128 迁移集 F1 仅 0.30；jina 跨语召回降至 51.6%（现模型 64.5%）；Horizon-Labs 虽跨语召回高（默认阈值 84.95%），但正负 CE 分数分布严重重叠压缩在高位（目标最高 CE 中位 0.987，负例 forbidden 候选 CE 中位也高达 0.915，现模型负例中位仅 0.007），经开发集偶数半校准阈值后在异语料 128 迁移集仍出现 19～21/64（30%+）负例误插、P 仅 33%、F1 约 0.49（现模型 F1 0.734、误插 9/64）。故保留现模型不替换（`rProfOverride` 实验代码已移除）。

## 2. 盲测协议与完整性

- 题库：`test/fixtures/proactive-blind-holdout-20270101-r5.json`，SHA-256 `85d6275c00e359be5c6b99891c50af65b40f61b7ac6ef619339984da65995bfb`（144 条事实、15 个长运维专题（每篇汉字数 ≥1100）、192 题 = 108 正例 / 84 负例；12 个全新虚构品牌 Zephqorin/Vluvexia/Korqavel/Mynthralo、Qelvarun/Tyxovena/Brelqith/Novakzur、Dralqveon/Xyphorix/Wuvaness/Sorqithil，经检索历史 fixtures/docs 零撞车）。
- 三个出题子代理均为全新上下文（`blind5-author-c1/c2/c3`），严格禁止读取 fixtures/docs/scripts/桌面报告/`~/.dsh/mind`；三个分片语料与题目配额完全对称（各 48 facts / 5 topics / 36 正 / 28 负，9 个主标签逐分片配额精确一致）。
- 去污染（`docs/blind-recall-round5-decontamination.json`）：对全部历史 fixtures（含 r1～r4 冻结题库，仅读取 prompt 文本/向量算重合度，绝不用检索/精排跑它们）共 **1,565** 道去重旧 prompt，最大字符 3-gram Jaccard = **0.2162**（0 对 ≥0.4）；最大向量余弦 **0.8203**（top 对人工核查为不同品牌下的通用槽位问法相似，目标事实标签完全独立）。
- 预登记（`docs/blind-recall-round5-preregister.json`）：冻结题库 SHA-256、8 个代码文件哈希、模型 `asuka812378/bilingual-reranker-small-zh-en-v1`、预设 `balanced` 与 5 条判据。主基线 `prev_prod` 使用 `prevProdProfile="pre-round5-struct"` 精确还原第四轮已确认生产（基线开关组合：`disableConfirmQuestionExempt`、`legacySubQuestionGrouping`、`disableMultiWideRescue`、`legacyEntityAlias`、`disableEntityUnitFilter`、`legacyValueGuardRules`、`legacyTopicDedupRules` 及收集侧旧子问题宽检索；该基线模式在 550 开发集上的实测值 P 93.25% / R 78.33% / F1 0.8514 / 负例 4/250 与第四轮官方基线**逐位一致**，证明基线纯净无变量泄漏）。`legacy_struct` 收集与裁决同样显式锁定旧开关，冻结不受新默认值影响。
- 唯一一次跑分退出码 0；跑后与 `npm run lint` + `npm test`（787/787 通过）后，8 个代码哈希、r5 题库 SHA 以及 r1～r4 全部历史盲测 SHA-256 复核均未变化（`docs/blind-recall-round5-integrity.json`）。

## 3. 预注册 5 条判据核对（4/5 通过）

| 编号 | 判据 | 实测值 | 结果 |
| :--- | :--- | :--- | :---: |
| C1 `overallF1StableImprovement` | 总体 F1 提升且配对 95% CI 全正 | ΔF1 **+0.1179**，CI [+0.0852, +0.1539] | **通过** |
| C2 `multiIntentRecallStableGain` | `multi_intent` 槽位召回提升且 CI 全正 | ΔR = **0.0000**，CI [0, 0]（两组 R 均 64.44%） | **未通过** |
| C3 `slotPrecisionNonInferior2pp` | 总体槽位精确率点差 ≥ −2pp | ΔP = **+0.1013**（+10.13pp） | **通过** |
| C4 `negativeInsertionNotMateriallyWorse` | 总体负例误插点差 ≤ +3pp 且 `wrong_value_confirmation` 误插不高于基线 | 总体误插 Δ = **-23.81pp**；错误值确认误插 **4.17% vs 50.00%** | **通过** |
| C5 `confirmationAndLongBackgroundRecallGainWithoutTopicHarm` | 求确认召回增量 ≥ +10pp、长背景单参数召回增量 > 0、手册专题召回降幅 ≤ 10pp | 求确认 ΔR **+85.71pp**；长背景 ΔR **+11.11pp**；手册专题 R **100.00% vs 100.00%** | **通过** |

## 4. 总体结果（prod_new vs 第四轮生产 prev_prod；括号参考 legacy_struct）

| 指标 | prod_new（第五轮候选） | prev_prod（第四轮生产） | legacy_struct | 配对差值 prod_new − prev_prod（95% CI） |
| :--- | ---: | ---: | ---: | ---: |
| 槽位召回 R | **79.01%** | 66.05% | 44.44% | **+12.96pp** [+8.40, +17.49] |
| 槽位精确率 P | **87.67%** | 77.54% | 77.42% | **+10.13pp** [+4.29, +15.61] |
| F1 | **0.8312** | 0.7133 | 0.5647 | **+0.1179** [+0.0852, +0.1539] |
| 正例全中率（Case Coverage） | **79.63%** | 60.19% | 40.74% | **+19.44pp** [+12.63, +25.96] |
| 负例误插率（至少注入 1 条） | **27.38%（23/84）** | 51.19%（43/84） | 71.43%（60/84） | **-23.81pp** [-33.33, -14.29]（稳定减少） |

## 5. 分标签明细（prod_new vs prev_prod vs legacy_struct）

| 主标签 | 题数 | prod_new（P / R / 误插 / forb命中） | prev_prod | legacy_struct |
| :--- | ---: | :--- | :--- | :--- |
| `multi_intent` | 36 | P 87.88% / R 64.44% | P 87.88% / R 64.44% | P 88.57% / R 34.44% |
| `long_background_single` | 27 | P 81.25% / R 96.30% | P 65.71% / R 85.19% | P 88.89% / R 59.26% |
| `correct_value_confirmation` | 21 | P 95.45% / R 100.00% | P 27.27% / R 14.29% | P 23.08% / R 14.29% |
| `crosslingual_paraphrase` | 12 | P 84.62% / R 91.67% | P 84.62% / R 91.67% | P 73.33% / R 91.67% |
| `manual_runbook` | 12 | P 92.31% / R 100.00% | P 92.31% / R 100.00% | P 91.67% / R 91.67% |
| `hard_negative` | 24 | 误插 19/24 / forb案例 16 | 误插 19/24 / forb案例 16 | 误插 20/24 / forb案例 16 |
| `wrong_value_confirmation` | 24 | 误插 1/24 / forb案例 0 | 误插 12/24 / forb案例 12 | 误插 24/24 / forb案例 24 |
| `unconfigured_value_confirmation` | 18 | 误插 0/18 / forb案例 0 | 误插 10/18 / forb案例 8 | 误插 14/18 / forb案例 12 |
| `hypothetical_generic_control` | 18 | 误插 3/18 / forb案例 1 | 误插 2/18 / forb案例 1 | 误插 2/18 / forb案例 1 |

## 6. 关键解释与残余边界（如实说明）

- **多意图持平而非退步的原因分析**：r5 的 36 道 `multi_intent` 中 12 道是纯连词“分别”句（单问号拆句在两轮函数中已一致），其余多为干净问号短分句，第四轮 `buildLegacySubQuestionQueries` 在这类干净句子上本来就已经抽到正确子句（本轮规范子问题改造主要救的是“背景长句只有 1 个问号被整段窗口污染”的场景——正对应本轮 `long_background_single` 召回从 85.19% 升至 96.30%、精确率从 65.71% 升至 81.25% 的显著提升）。在干净多意图上，漏掉的 32 个目标槽位主要卡在候选池覆盖与组内 CE/`maxClues=3` 打包上限，因此两组 k2 召回均 75.0%（27/36）、k3 召回均 57.41%（31/54）、全中均 11/18 与 5/18。预登记第 2 条要求显著正增益，在此未达成，如实记为未通过，留待后续单独立轮针对候选覆盖与打包裁决验证。
- **确认类护栏收益极其显著**：错误数值确认 `wrong_value_confirmation` 任意误插 12/24→1/24、forbidden 命中案例 12/24→**0/24**；未配置值确认 `unconfigured_value_confirmation` 任意误插 10/18→**0/18**、forbidden 命中 8/18→**0/18**（旧 legacy_struct 分别 24/24 与 14/18 误插）。这是总体负例误插从 51.19% 砍半到 27.38% 的主要来源。
- **未解决项**：普通同品牌近邻未配置硬负 `hard_negative` 在新旧两组完全相同且偏高（误插 19/24、forbidden 16/24 两组一致），说明它不是本轮改动引起，而是两代共有的近邻槽位区分短板；`hypothetical_generic_control` 任意误插 3/18 vs 2/18（forbidden 两组均 1/18，CI 跨 0）。跨语子集 R 91.67% 两组持平。
- **开发集与门禁汇总**：lint ok、`npm test` **787/787** 通过、200 题 `verify:proactive-bench -- --offline` 通过、真实 v3 `verify:recall-precision` 通过；严格统一门禁 `npm run eval:unified:gate` **仍未通过**（实测退出码 1，失败项：认知陷阱 forbidden=1、proactiveRecall 79.7% < 85%、hardNegForbidden=2、microPrecision 92.64% < 95%、microF1 0.857 < 0.89）。
- 四套历史盲测（r1～r4）与本轮 r5 **现在全部封存**，后续任何调参都不得再用这五套跑分选参数。所有改动均在未提交工作区，未 commit、未 push、未发版、未动分支指针，`~/.dsh/mind` 未触碰。
