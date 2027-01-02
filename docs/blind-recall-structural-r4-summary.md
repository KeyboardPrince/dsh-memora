# 第四轮独立盲测确认：多意图子问题检索/分组裁决与同槽专题去重（一次性预注册）

> 验证目标：在保留第三轮“假设门控收窄 + 数值前提护栏”成果的前提下，治理第三轮遗留的多意图召回瓶颈（第三轮 3 目标多意图槽位召回仅 21.4%）与“简洁事实命中后仍多吐同主题手册小节”导致的精确率偏低。冻结后模型评估只执行了一次（退出码 0），跑后全部预登记代码文件哈希与题库 SHA-256 均未改变。预注册的 5 项判据 5/5 全过。

## 1. 本轮根因修正过程（为什么实现与开工前设想不同）

- 开工前假设的“maxPairs=24 变体外层排队截断导致第 3 问饥饿”在纸面算术成立，但在真实管线里并非主瓶颈：开发集实测进入精排的候选平均每题只有 **5.03 个不同候选**（`pairEntries` 平均只用 11 行，24 行预算远未用满）。
- 纯第一阶段漏斗尸检（不跑 CE）查明：非精排函数 `buildProactiveRecall` 在候选进 CE 前已按 `maxClues=3`、相对分差 `marginRatio=0.70` 与中位数 margin 整批弃权砍掉绝大部分候选（多意图 `baseItems` 平均每题仅 **1.08 条**）；而宽召回 `collectWideRerankCandidates` 每窗口只收 `limit=5` 条，300 个多意图目标槽位只有 **67.3%** 进入 `base ∪ wide` 池。
- 进一步实验发现：即使扩大候选池，全局 `peerKeepRatio=0.65` / `rescueMultiRatio=0.85` 仍会把 CE 0.60 的第 2、3 个子问题答案当“陪跑”杀掉（开发集 `long_k3` 曾出现输出 11 条全对、P=100% 但只召回 18.3% 的现象）。
- 因此最终实现收敛为下述四件套（全部限定在精排路径，不改动非精排路径和公共 `deduplicateSemanticItems` 行为）：

## 2. 改动内容（均在未提交工作区，未 commit/push）

1. **子问题向量宽检索与窗口限额放宽**（`src/rerank-pipeline.js`、`index.js`）：多子问题窗口用 `buildSubQuestionQueries` 抽取干净子问题（优先问号结尾子句以排除只含“配置/参数”名词的叙述背景句；对含明确“分别”疑问尾且各项均含主体/参数短语的连词并列句做克制拆分），在调用方预计算子问题向量后经共享异步入口 `collectRerankCandidatesForTurn` 传入 `collectProactiveRerankCandidates`。窗口向量 wide `limit` 由 5 提至 8，并对每个子问题向量另做 `limit=8` 的 wide 检索；**门控与 Phase-1 硬护栏的 `gateText` 仍传完整原窗口**，不放宽任何门控/护栏。单意图窗口（变体与窗口文本相同）不触发额外子问题 embed。子问题 embed 受剩余召回预算（1500ms 总封顶内）约束，超时/失败安全降级。
2. **按最匹配子问题分桶轮转调度**（`src/proactive.js` `buildRerankScoringPlan`）：候选内变体按与候选文本的词项/字符 2-gram 相关性排序，再按候选的最匹配变体分桶、桶间轮流取候选（发该候选最匹配的子问题），保证每个非空子问题桶都先有人出场；全部候选至少出场一次后，剩余 `maxPairs`（仍为 24，实测 24 行 CE 打分约 168ms，远低于 450ms 热等待上限）再按候选顺序补测次优变体。单变体顺序与旧代码完全一致。
3. **按子问题分组独立裁决 + 首选优先合并**（`adjudicateProactiveWithRerank` 支持 `pairEntries`+`pairProbs` 自动经 `groupRerankPairProbsByQuery` 派生分组概率）：当存在 ≥2 个不同子问题 query 时，每个 query 只对其参与打分的候选子集独立运行原有裁决规则（`topACe`、`rescueMultiRatio`、`peerKeepRatio` 均在该子问题组内计算，避免 Q1 高分误杀 Q2 答案；`topGapAbstain` 也只在组内互斥簇生效），随后按“各组第 1 名 → 各组第 2 名”的 round-robin 合并去重再按 `maxClues`/`maxChars` 打包。**数值前提护栏与实体护栏始终传入完整题干 `options.prompt`**（开发集曾抓到传子句导致数值护栏丢失确认语气而误放行的 bug，已修复并有单测锁定）。单 query 输入走原全局路径，逐字节兼容。
4. **同槽位事实覆盖重复专题去重**（`suppressFactCoveredTopics`，在 `deduplicateSemanticItems` 之后、`packProactiveItems` 之前）：仅在用户问题属于参数/值查询（不含手册流程/命令/how-to 意图）、且已有同品牌（实体词匹配）同槽位（谓词字符 2-gram 覆盖率 ≥0.4）的 fact 入选、且 topic 用户可见摘要（`line`）里包含与该 fact 主值相等的数值量（或相同枚举字面值）时，抑制该重复 topic。`long_topic_code` 等手册细节问法不受抑制。基线开关 `disableFactTopicDedup: true` 可关闭。
- 基线还原开关（仅供评测基线，生产不传）：`collectProactiveRerankCandidates` 的 `legacyWideCollection: true` 与 `buildRerankScoringPlan` 的 `legacyVariantMajorOrder: true`（**同时还原旧 `buildRerankQueryVariants` 变体与 variant-major 顺序**，已加防基线污染单测），以及裁决器的 `disableFactTopicDedup: true`（分组由不传 `pairEntries`+`pairProbs` 自动关闭）。

## 3. 防泄题、去污染与一次性预注册

- 出题：3 个全新上下文独立子代理（`blind4-author-c1/c2/c3`，与前三轮出题人及开发集出题人均不同会话），使用 12 个全新虚构品牌（Braxenvel、Quervelis、Vexmarune、Trelvakos；Drovethil、Zynkavora、Pelqurith、Sovraxen；Lumivarex、Kethrovun、Ylvaxoria、Nexqurath），程序核验在所有旧 fixture 与 docs 中零出现。出题代理严禁读取 `test/fixtures/`、`docs/`、`scripts/` 内容与 `~/.dsh/mind`。合并统一 `scope.key = "scopeBlindR4"`。
- 规模与结构：192 题（108 正例 / 84 负例），144 条事实 + 16 个长运维专题（16 篇 Markdown 专题，汉字数 1300～2200+）。正例按本轮目标配比：`multi_intent` 48 题（2 目标 24、3 目标 24；每分片短分句 5、长背景多窗口 5、连词“分别”并列 6）、`internal_param_value` 24 题（单参数值题，topic 含相同参数值讲解以制造蹭车条件）、`crosslingual_paraphrase` 18 题、`long_topic_code` 18 题（专题手册细节题，expected 为 topic）。负例构成与第三轮完全一致：硬负 24、错误数值确认 24、未配置数值确认 18、泛化对照 18。
- 去污染（跑任何 r4 检索/CE 之前完成，`docs/blind-recall-structural-r4-decontamination.json`）：与除 r4 外全部 fixture 的 1,373 道去重旧 prompt 比对，字符 3-gram 最大 Jaccard **0.3178**、**0 对 ≥0.4**；向量余弦最大 0.8277（人工核查 top 对为通用槽位词或背景叙事相似，品牌与目标槽位不同，详见 JSON 审查结论）。
- 冻结与预登记（`docs/blind-recall-structural-r4-preregister.json`）：题库 SHA-256 完整值为 `dbd5fbac14e0824909fb2a965e4399bf44dd0a64472e32d1bcc401c4d815b88d`（前缀 `dbd5fbac`），预登记 8 个代码文件哈希与模型 ID。主对照设为 **`prev_prod`（`prevProdProfile="pre-round4-struct"`，即第三轮盲测确认后的生产行为）**；默认 `pre-guards` 模式保留用于第三轮归档重放。
- 预注册 5 条判据（跑前写死）：
  1. `overallF1DeltaPositiveStable`：整体 F1 相对 `prev_prod` 配对 Δ 95% CI 下界 > 0。
  2. `multiIntentRecallDeltaPositiveStable`：`multi_intent` 子集槽位召回配对 Δ 95% CI 下界 > 0。
  3. `slotPrecisionNonInferior5pp`：整体精确率配对 Δ 95% CI 下界 > −0.05（非劣边际 5pp）。
  4. `negativeInsertionNotWorseThan5pp`：负例误插率配对 Δ 95% CI 上界 < +0.05。
  5. `longTopicRecallPreserved`：`long_topic_code` 子集 R ≥ 0.80 且相对 `prev_prod` 点差 ≥ −0.05。
- 执行与完整性：仅运行一次 `scripts/eval-holdout-recall.mjs`（`--baseline prev_prod`，`--offline`），退出码 `BLIND_R4_EXIT=0`。跑后及最终 lint/test 后两次核验：题库 SHA 不变、8 个代码文件哈希全部不变（`docs/blind-recall-structural-r4-integrity.json`）。前三轮盲测冻结 SHA 复核亦全部不变。

## 4. 一次性盲测结果（n=192：108 正例 / 84 负例）

主对照为同题配对的 `prev_prod`（第三轮已确认生产），另附更早的 `legacy_struct` 作参照：

| 指标 | `prod_new`（当前生产） | `prev_prod`（第三轮生产） | `legacy_struct` | `prod_new − prev_prod` 配对 Δ（95% CI） |
| :--- | :---: | :---: | :---: | :--- |
| 槽位精确率 P | **79.56%** | 57.83% | 61.76% | **+21.73pp** [+12.40, +27.60] |
| 槽位召回 R | **80.00%** | 53.33% | 35.00% | **+26.67pp** [+17.65, +33.09] |
| F1 | **0.7978** | 0.5549 | 0.4468 | **+0.2429** [+0.1575, +0.2953] |
| 正例全中率 | **75.93%** | 51.85% | 37.96% | **+24.08pp** [+15.79, +32.08] |
| 多意图槽位召回 | **76.67%** | 38.33% | 18.33% | **+38.34pp** [+27.27, +48.00] |
| 负例误插率 | **15.48%（13/84）** | 17.86%（15/84） | 35.71%（30/84） | **−2.38pp** [−5.95, 0]（未增加） |

### 预注册判据结果：5 / 5 全部通过

- `overallF1DeltaPositiveStable`：通过（CI 下界 +0.1575 > 0）。
- `multiIntentRecallDeltaPositiveStable`：通过（`multi_intent` ΔR 95% CI [+0.2727, +0.48] > 0）。
- `slotPrecisionNonInferior5pp`：通过（P 不仅未回退，反而显著提升，CI 下界 +0.124）。
- `negativeInsertionNotWorseThan5pp`：通过（误插 Δ CI 上界 0 < +0.05）。
- `longTopicRecallPreserved`：通过（`long_topic_code` R = 88.89% ≥ 0.80，点差 +5.56pp ≥ −0.05）。

### 分子集明细（`prod_new` vs `prev_prod`）

- `multi_intent`（48 题）：R **76.67% vs 38.33%**（Δ +38.34pp [+27.27, +48.00]）、P **80.0% vs 58.97%**（Δ +21.03pp [+7.89, +29.36]）、全中 **62.5%（30/48）vs 12.5%（6/48）**。按目标数拆：2 目标（24 题 48 槽）命中 41 vs 24（**85.42% vs 50.0%**），全中 19/24 vs 5/24；3 目标（24 题 72 槽）命中 51 vs 22（**70.83% vs 30.56%**），全中 11/24 vs 1/24。
- `internal_param_value`（24 题）：R **91.67% vs 87.50%**（Δ +4.17pp [0, +8.33]），P **75.86% vs 44.68%**（Δ **+31.18pp** [+15.88, +44.69]），F1 0.8302 vs 0.5915——同槽 topic 去重将精确率提高 31pp 且未损失召回。
- `crosslingual_paraphrase`（18 题）：R **77.78% vs 77.78%**（Δ 0），P **70.0% vs 53.85%**（Δ +16.15pp [0, +30.14]）——跨语漏召未改善，但多吐减少使精确率上升。
- `long_topic_code`（18 题）：R **88.89%（16/18）vs 83.33%（15/18）**（Δ +5.56pp [0, +20.00]），P 94.12% vs 100%（仅 1 题多带 1 条非期望项）——专题答案保护有效。
- 负例与第三轮护栏保持：错误数值确认任意误插 **2/24 vs 2/24**（forbidden 1/24 vs 1/24；`legacy_struct` 为 16/24、forbidden 15/24）；未配置数值确认误插 **1/18 vs 1/18**（forbidden 1/18 vs 1/18）；泛化对照误插 **0/18 vs 0/18**。普通硬负误插 **10/24 vs 12/24**（forbidden 8/24 vs 9/24，配对 Δ −8.33pp [−21.05, 0] 跨 0）。

## 5. 开发集与门禁佐证（与盲测区分）

- 开发集多意图 120 题（`test/fixtures/proactive-multi-dev-r4.json`，由 550 开发语料标签组合）：R 26.0%→67.33%（Δ +41.3pp，CI [+35.1, +47.6]），P 93.98%→94.84%。
- 开发集护栏 128 题（`proactive-guards-dev-r3.json`）：P 41.82%→52.13%、R 66.67%→71.01%，误插 18.75% 持平。
- 统一 550 开发基线（`docs/proactive-unified-baseline.json`）：P 93.25%（235 TP/17 FP）、R 78.33%（235/300）、F1 0.8514、负例误插 1.6%（4/250）、硬负误插 3/150（forbidden 2）、认知陷阱 1/50、泛化 0/50、LOTO 11.0%（33/300）。与上一轮基线（P 92.58% / R 79.0% / F1 0.8525 / LOTO 11.0%）相比处于单意图统计噪声内（基本持平）。**严格统一门禁 `npm run eval:unified:gate` 仍未通过**，状态不变。
- 开发集分组 CV（`docs/proactive-structural-cv.json`）：550 单意图 `full_pkg12` vs `legacy` F1 0.8623 vs 0.8582（CI 跨 0）；150 道开发拼接双意图 `full_pkg12` R 71.33% vs `legacy` 32.0%。
- 既有门禁：`npm run lint` 通过、`npm test` 777/777 通过、`npm run verify:proactive-bench -- --offline`（200 题门禁）通过、`npm run verify:recall-precision`（真实 v3 向量门禁）通过。

## 6. 未解决边界（诚实归档）

- **普通未配置/近邻硬负误插仍不低**：本轮 10/24（41.67%，forbidden 8/24）误插，占整体负例误插的绝大部分（13/84 里的 10 题）。本轮没有专门攻未配置硬负的语义近邻混淆，只保证扩池后误插未恶化。
- **跨语/口语改写的 CE 召回本身没涨**：`crosslingual_paraphrase` 召回与 `prev_prod` 持平（77.78%），本轮收益主要来自少多吐（P 53.85%→70%）。跨语低分漏召仍是下一轮若继续优化时的独立硬骨头。
- **多意图虽大幅提升但未到满分**：`multi_intent` R 76.67%、全中 62.5%（3 目标题全中 45.8%），且本轮语料 topic 与 fact 重叠度较高，虽然同槽去重已把整体 P 拉到 79.56%，复杂干扰语境下仍有约 20% 多吐槽位。
- **产品规则未动**：普通正确值确认句中部分仍被既有 `isFactAlreadyStatedInPrompt` 前置过滤（本轮刻意未触碰该规则）。
- **工作区纪律**：所有改动未 commit、未 push、未发版，分支指针未动，真实用户数据目录 `~/.dsh/mind` 未触碰。r1～r4 四套盲测集全部封存，后续不得用于调参刷分。
