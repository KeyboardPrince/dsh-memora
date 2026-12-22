# dsh-memora

DeepSeek Harness 跨会话 **记忆与人格** 插件：以四份透明可编辑的本地 Markdown 文档 + 按需 L1 专题分片管理 AI 的身份、原则与长期记忆，结合中文分词 FTS5 + 本地向量混合检索、2-Hop 本地实体图谱、双时态事实时间线、零模型自动整理、密钥防泄漏护栏，以及严格对齐 DSH 视觉规范的原生工作台与右侧边栏检视器。

- **透明可控**：所有人设、长期记忆与专题分片都是纯文本 Markdown，存放在本机 `~/.dsh/mind/`，**绝不写入你的项目 Git 仓库**。
- **快而省心**：会话级 KV-Cache 锁前缀不破缓存；双路中文 FTS5 + 连续内存扁平向量索引 + 2-Hop 实体图谱全本地毫秒级召回；对话涉及历史问题时按门控自动补充线索。
- **纯净无打扰**：不劫持 DSH 的工具执行权限，不塞多余斜杠命令，只保留写入前的**密钥防泄漏护栏**。

> **从 `dsh-mind` 或 v2.x 升级无需迁移**：本地数据目录 `~/.dsh/mind/`、`mind.db`、`mind_*` 模型工具与 `/api/dsh-mind/memory` 路由全部保持兼容，首次启动自动平滑升级 SQLite 索引表结构，老数据原样沿用。

---

## 界面预览

| 文档工作台（Markdown 阅读 / 编辑 / 分屏 & L1 专题分片） | 右侧边栏（会话注入检视 & 吸底速记） |
| :---: | :---: |
| ![文档工作台](docs/screenshots/workbench-docs.png) | ![右侧边栏](docs/screenshots/right-sidebar.png) |

| 双时态事实时间线 | 原话搜索与工程摘要 | 设置、索引总览与备份 |
| :---: | :---: | :---: |
| ![时间线](docs/screenshots/workbench-timeline.png) | ![原话搜索](docs/screenshots/workbench-quotes.png) | ![设置页](docs/screenshots/workbench-settings.jpg) |

---

## 核心特性

### 记忆引擎

- **L0/L1 分层 Markdown 记忆**：`IDENTITY.md`、`SOUL.md` 与全局/项目 `MEMORY.md` 常驻注入；长篇细节拆入按需加载的 `topics/*.md` 专题分片，支持 `[pin]` / `📌` 置顶保底与保新逆向截断，不挤占每轮上下文预算。
- **中文极速多路混合检索**：CJK 细粒度分词 + Trigram 双路 FTS5、长文自动语义切片、连续内存 Float32/Int8 向量扁平索引、时间窗 SQL 下推以及同会话前后邻句上下文，5k 规模本地检索保持毫秒级延迟。
- **2-Hop 本地实体图谱 & 工程摘要**：自动从对话与工具调用中提取文件、模块、报错与决策实体关系，跨会话支持 2 跳关联联想（即使没有共享关键词也能顺藤摸瓜），同时沉淀修改文件/命令/报错的工程操作摘要。
- **双时态事实账本与零模型整理**：`mem_fact` 记录结论的生效/失效时间演进链（`v1 → v2 → v3`）；本地确定性「整理记忆」无需消耗任何模型额度，即可预览并执行重复条目去重、超限章节自动拆片与事实同步。
- **KV-Cache 锁前缀 & 意图门控主动召回**：会话内固定常驻前缀，增量记忆走尾部 Delta 注入避免击穿提示词缓存；当对话提及历史决策、排查记录或时间线索时，按门控与阈值自动注入高置信回忆。
- **长消息主动召回预算**：超长消息按窗口检索时，会把含问句/结论的片段抽成更聚焦的语义查询，并以约 1.5 秒为总预算目标、为后续检索预留时间；未算到向量的窗口仍继续走关键词回忆。需要调参时可设置环境变量 `SOUL_RECALL_BUDGET_MS`（例如 `1000`；设为 `0` 可关闭总预算）。

### 原生 DSH 界面

- **工作台四页签 + `Ctrl+K` 快速跳转**：
  - **文档**：双栏目录树（含全局与项目 `topics/*.md` 专题分片新建/筛选/删除）、`阅读 / 编辑 / 分屏` 三模式、H2 章节目录、表格/代码块/复选框/`[pin]` 强调条与 `[topics/...]` 内链直跳，以及「整理记忆」干跑 Diff 预览弹窗。
  - **时间线**：按「现行 / 历史 / 全部」、项目、月份与「仅看有变更」筛选双时态事实，展示纵向演进链、1-Hop 实体图谱标签与内联 Markdown 出处预览卡片，支持单来源撤回与直跳原话。
  - **原话搜索**：三行紧凑筛选头与窗口化列表、时间窗筛选、召回依据展示、原话详情 Markdown 渲染 / 复制 / 长文折叠、`工程摘要` 子视图（点击实体一键反查）、带样本预览的手动清理与回收站恢复/清空。
  - **设置**：拆分为「基础 / 高级」分区；提供“启用记忆 → 允许自动记录”的主从读写边界、四态会话模式、主动召回三档风格与按条静音、合并后的低风险自动整理、冲突待审核入口和整包备份恢复。关闭可逆功能时直接执行并保留撤销/安心提示，不再反复弹确认框。
- **右侧栏（记忆）**：
  - 轻量按需加载当前会话注入文档与预算进度条（超 85% 自动出现一键 `整理` 入口），直接展示当前活跃的 L1 专题分片胶囊。
  - 完整记忆活动流（文档写入、专题写入、整理报告、事实修订、原话检索、密钥拦截），每条可展开查看前后对比或结果预览，支持一键撤回或直跳工作台。
  - 底部速记栏支持选择「本项目 / 全体」，回车即时写入，输入 `#专题名 内容` 可直接归档至对应专题分片。

---

## 安装

需要 DeepSeek Harness `>=0.2.2-rc.1 <0.4.0`（声明于 `package.json#engines.dsh`）、Node.js 22+。三种安装方式任选：

### 方式一：npm 包名（推荐）

在 DSH 侧栏「插件」页点 **添加插件** 填入包名 `dsh-memora`，或使用 CLI：

```sh
dsh plugin --profile <你的 profile 名> add dsh-memora
```

常见 profile 名如 `web`、`desktop`、`tui`、`headless`。

### 方式二：GitHub 仓库

在 DSH 侧栏「插件」页点 **添加插件**，填入 `github:KeyboardPrince/dsh-memora`；或使用 CLI：

```sh
dsh plugin --profile <你的 profile 名> add github:KeyboardPrince/dsh-memora
```

如需锁定特定版本，可附加 commit hash：`github:KeyboardPrince/dsh-memora#<40 位 sha>`。

### 方式三：本地目录（开发调试 / 桌面端本地安装）

```sh
git clone https://github.com/KeyboardPrince/dsh-memora.git
cd dsh-memora
npm install          # 可选：安装本地语义向量依赖（@huggingface/transformers）
dsh plugin --profile <你的 profile 名> add ./dsh-memora
```

> 装完后 DSH 会自动把包名加入该 profile 的 `dsh.profile.bundles`。若未开启 HMR，在「插件」页点击刷新、重启 DSH 或硬刷新页面（`Cmd/Ctrl+Shift+R`）即可生效。
>
> **关于本地语义搜索（可选依赖）**：安装 `@huggingface/transformers` 后会自动启用本地 `bge-small-zh-v1.5` 语义向量检索；未安装时自动降级为纯 SQLite FTS5 + 实体图谱检索，并在工作台顶部提示「语义搜索未启用」。

---

## 工作原理

### 1. 透明 Markdown 文档与专题分片（全部位于 `~/.dsh/mind/`）

| 文件 | 定位 | 更新方式 |
| :--- | :--- | :--- |
| `IDENTITY.md` | 身份名片：AI 的名字、对你的称呼、角色设定、风格气质 | 每轮注入；平时模型绝不主动改，仅在你明确吩咐时通过 `mind_identity_write` 更新，也可在工作台手改 |
| `SOUL.md` | 核心原则：行为边界、红线与表达规范 | 每轮注入；仅在你明确吩咐时通过 `mind_soul_write` 更新，也可在工作台手改 |
| `MEMORY.md` | 全体记忆：`## 关于你`（用户长期偏好与背景）+ `## 跨项目记忆`（常驻预算 3000 字） | 每轮注入；模型通过 `mind_global_note_write` 维护，也可在工作台手改或整理瘦身 |
| `topics/<专题>.md` | 全局 L1 专题分片：按主题独立归档的长文或规范 | 不占常驻预算，相关对话或 `mind_memory_search` 时按需检索；可在工作台直接新建/编辑/删除 |
| `workspaces/<项目>-<key>/MEMORY.md` | 项目记忆：按工作区隔离的进展、约定与踩坑（常驻预算 2000 字） | 仅在对应工作区每轮注入；模型通过 `mind_project_note_write` 维护，废弃工作区可在工作台一键删除 |
| `workspaces/<项目>-<key>/topics/<专题>.md` | 项目 L1 专题分片：当前项目的架构、踩坑、发布清单等专题文档 | 同上，按工作区隔离存储，绝不污染项目 Git 仓库 |

### 2. 本地记忆数据库（`~/.dsh/mind/mind.db`）

- **逐字原话与语义切片**：回合结束自动归档有价值的对话原话，长文自动切片并异步回填本地向量。开启 **原话瘦身**（默认开启）后过滤无信息寒暄短句并折叠中途进度播报。
- **双时态事实账本与实体图谱**：结构化沉淀长期决策演进链、实体节点与共现关系边，供时间线页面与多路召回共同复用。
- **工程操作摘要**：自动提炼文件改动、命令执行与错误排查记录，方便跨会话快速找回工程上下文。
- **灵活留存与回收站**：支持按天保留 / 永久保留 / 立即清理三档策略；回收站保留天数与一键清空直接在「原话搜索 → 回收站」视图内调整。

### 3. 六个核心模型工具（`mind_*`）

- `mind_identity_write` — 读取或按用户明确要求更新 `IDENTITY.md`（写需 `user_requested: true`）
- `mind_soul_write` — 读取或按用户明确要求更新 `SOUL.md`（写需 `user_requested: true`）
- `mind_global_note_write` — 读写全局 `MEMORY.md`（及全局专题），支持整篇覆写、局部替换与小节追加
- `mind_project_note_write` — 读写当前工作区 `MEMORY.md`（及项目专题），写入方式同上
- `mind_memory_search` — 多路混合检索历史原话、专题笔记、双时态事实与工程摘要，支持 `days` 时间筛选、全局兜底与同会话前后邻句上下文
- `mind_memory_manage` — 在对话中按需归档、撤回过时结论或管理记忆条目，保持长期记忆账本准确无冗余

### 4. 安全与无损迁移

- **密钥防泄漏护栏（始终开启）**：写入任何 Markdown 文档前自动拦截 API Key、Token、私钥等敏感凭据；对话原话触发密钥规则时优先脱敏保留周边上下文或拦截入库。
- **旧版自动迁移**：首次启动若检测到旧版 `~/.dsh/soul/` 且尚未创建 `~/.dsh/mind/`，自动无损复制迁移（`soul.db` → `mind.db`）并保留旧目录作为备份。

---

## 本地开发与验证

```bash
# 语法、原子写入、中英文词典同步与 DSH UI 规范自检
npm run lint          # 或 node scripts/check-syntax.mjs

# 修改 locale/zh.json 或 locale/en.json 后同步 client.js 内联词典
npm run sync-locale   # 或 node scripts/sync-locale.mjs

# 运行全量单元测试与前端渲染测试
npm test              # 或 node scripts/run-tests.mjs

# 运行中文长记忆 6 赛道回归评测
npm run eval          # 或 node scripts/eval-memory.mjs
```

## License

MIT，见 [LICENSE](LICENSE)。
