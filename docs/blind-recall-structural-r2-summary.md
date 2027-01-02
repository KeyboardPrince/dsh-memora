# 结构优化二轮独立盲测确认（一次性预注册）

> 性质：验证“多子问题 CE max 聚合 + 打分池/输出上限解耦 + 专题多小节独立打分 + 全局相对地板/簇内平局弃权”在完全未见题上的配对收益。冻结后只跑了一次模型评估（退出码 0），跑后未改任何代码、阈值、正则、题库或标签。

## 1. 防泄题与去污染

- 出题：3 个全新上下文的独立子代理（`blind2-author-a1/a2/a3`，与第一轮出题人完全不同会话），各自只用分配的 4 个全新虚构品牌（共 12 个，经脚本核对在旧题库和第一轮盲测语料中零出现），被明确禁止读取 `test/fixtures/`、`docs/blind-*`、扩充脚本、审查报告和 `~/.dsh/mind`。
- 规模：192 题（108 正例含 36 道多标签多意图、72 道单标签；84 负例含 42 硬负、24 泛化对照、18 认知陷阱）；66 条事实 + 24 个长代码专题（≥4 个 H2、≥2 段代码围栏）。
- 字面去污染：与旧三套题库（716 题）+ 第一轮冻结盲测（192 题）共 908 道题比对字符 3-gram Jaccard，最大 **0.2969**（≥0.4 为 0 对）；跨分片题干最大 Jaccard **0.1212**。
- 向量去污染：只用题面向量算余弦相似度（未跑检索或 CE 打分），与 908 道旧题最大余弦 **0.8224**；最高一对两边都是 RBAC/ABAC 通用原理负例（`generic_control`），其余 ≥0.73 的 12 对逐对人工核对均为品牌/槽位/数值不同的邻近话题或相似长度背景铺垫，非变相改写（明细见 `docs/blind-recall-structural-r2-decontamination.json`）。
- 预注册：题库写入 `test/fixtures/proactive-blind-holdout-20270101-r2.json`，SHA-256 = `320904a9663c30ae84a2a965f0c56a172b45484a152c61c4c3d20f5cb00074c8`，预登记于 `docs/blind-recall-structural-r2-preregister.json`。运行器在加载任何模型前强校验 SHA-256。
- 代码冻结：预注册文件记录了 `src/proactive.js`、`src/rerank-pipeline.js`、`src/rerank-protocol.js`、`scripts/lib/legacy-rerank-baseline.mjs`、`scripts/eval-holdout-recall.mjs` 的 SHA-256；跑后复核哈希全部一致（`codeUnchangedAfterRun=true`）。跑前 `npm run lint` 和 765 项单元测试全部通过。

## 2. 两组设置

- `prod_new`：当前生产新结构（`src/rerank-pipeline.js` 共享采集 + `adjudicateProactiveWithRerank` + `aggregateRerankPairProbs`），单主精排、新正则护栏开启。
- `legacy_struct`：优化前旧结构（`scripts/lib/legacy-rerank-baseline.mjs`）：多窗口 base 先按 `maxClues` 预截断、宽候选按 `ref` 折叠只留一节、`maxPairs=8`、整窗口未聚焦 query 送 CE、全局 `topGapAbstain` 平局整池清零、未打分 base 自动保留。两组共享同一题库快照、窗口向量与 CE 对分缓存，配对比较。

## 3. 总体配对结果（置信区间为目标记忆聚类 bootstrap，5000 次，seed=20270102）

| 指标 | `prod_new`（新结构） | `legacy_struct`（旧结构） | 配对差值与 95% CI |
| :--- | :---: | :---: | :---: |
| 槽位精确率 P | **87.68%**（121/138，CI 82.5–92.5%） | 86.14% | +1.54pp（CI −3.66 至 +7.46pp，跨 0） |
| 槽位召回 R | **79.08%**（121/153，CI 74.1–84.0%） | 56.86% | **+22.22pp（95% CI +15.15 至 +29.23pp）** |
| 槽位 F1 | **0.8316**（CI 0.7908–0.8716） | 0.6850 | **+0.1466（95% CI +0.0939 至 +0.2011）** |
| 正例至少命中 1 条率 | **83.33%** | 71.30% | +12.03pp |
| 正例全中率（全部期望槽位命中） | **75.93%** | 47.22% | **+28.71pp（95% CI +20.79 至 +36.73pp）** |
| 多槽位（36 题）槽位召回 | **81.48%**（66/81） | 53.09% | **+28.39pp（95% CI +16.22 至 +37.62pp）** |
| 多槽位（36 题）全中率 | **75.0%**（27/36） | 19.44%（7/36） | +55.56pp（配对 discordant 20:0：仅新全中 20 题、仅旧全中 0 题） |
| 负例误插率（≥1 条） | **48.81%**（41/84） | 48.81%（41/84） | 0.00pp（95% CI −7.14 至 +7.14pp） |

预注册主判定 `f1DeltaPositiveStable = true`、`recallDeltaPositiveStable = true`（配对 CI 下界均 > 0），确认新结构在未见题上带来稳定召回/F1 提升。

## 4. 子集与单意图拆分

| 子集 | `prod_new` 召回 | `legacy_struct` 召回 | 备注 |
| :--- | :---: | :---: | :--- |
| 单标签正例（72 题 / 72 槽） | **76.39%**（55/72） | 61.11%（44/72） | 单意图也提升 +15.28pp |
| 多意图 `multi_intent`（36 题） | **81.48%** 槽位召回 / **75.0%** 全中 | 53.09% / 19.44% | 只吐 ≤1 条的题从 26/36 降到 7/36；子集精确率 94.29% |
| 长专题代码 `long_topic_code`（24 题） | **91.67%**（22/24） | 45.83%（11/24） | 从不到一半提升到超九成 |
| 跨语改写 `crosslingual_paraphrase`（24 题） | **87.50%**（21/24） | 87.50%（21/24） | 跨语原有优势保持 |
| 正则敏感内部提问 `regex_sensitive_internal`（24 题） | 50.0%（12/24） | 50.0%（12/24） | 本轮按范围约定未改前置正则，仍被“第三方/假设+一般”拦截一半 |

## 5. 尚未解决的问题（诚实边界）

1. **负例绝对误插率仍高，尤其认知陷阱**：84 道负例两组都注入 41 道。拆开看：硬负 42 道新结构误插 18 道（42.9%，旧结构 19 道）、forbidden 命中 12 道（旧 13 道）；泛化对照 24 道误插 7 道（旧 6 道）；认知陷阱 18 道两组都误插 **16 道（88.9%）**、forbidden 命中 **16 道**（题面带错误预设数值如“默认也是 30 天吧？”，CE 仍给相关事实打高分）。这说明**负例防误插（特别是错误前提/诱导数值陷阱）没有因本轮召回优化而解决，后续要专门攻 precision-side 护栏/校准，且必须再出新盲测验证**。跨套件数字不可直接等同（第一轮盲测负例误插为 22.6%，本轮题更难），同套件两组 `prod_new` 与 `legacy_struct` 的配对差才是严格对照。
2. **前置“第三方/假设+一般”正则硬门控未动**：`regex_sensitive_internal` 子集召回仍只有 50%。按用户批准的方案范围，这一步刻意没碰正则，留给下一轮单独验证。
3. 所有开发集交叉验证与合成多意图数据（`docs/proactive-structural-cv.json`）只作开发证据；本轮二轮盲测证明的是**相对旧结构的配对提升**，不是“线上绝对无误插”的保证。

## 6. 归档文件

- 冻结题库：`test/fixtures/proactive-blind-holdout-20270101-r2.json`
- 预注册：`docs/blind-recall-structural-r2-preregister.json`
- 去污染：`docs/blind-recall-structural-r2-decontamination.json`
- 报告 JSON 与逐题原始预测：`docs/blind-recall-structural-r2-report.json`、`docs/blind-recall-structural-r2-raw.json`
- 开发集分组 CV 脚本与结果：`npm run eval:dev-cv`（`scripts/eval-dev-grouped-cv.mjs`）→ `docs/proactive-structural-cv.json`
- 留测确认运行器：`scripts/eval-holdout-recall.mjs`（两组对照 + 预登记 SHA-256 强校验 + 目标聚类 bootstrap）
