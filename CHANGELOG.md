# 变更日志

## 1.0.3

从 1.0.2 升级后首次打开旧数据库会自动执行一次性 Schema v7 迁移，迁移前通过 `VACUUM INTO` 生成热备份；新增空壳报错摘要清理、预算提醒联动、空闲静默维护与 30 天 AI-only 保骨瘦身。宿主要求不变。

### 记忆整理与预算

- 「当前状态」升级为软核心：优先拆普通章节，仍有需要时把最旧/最冷条目归档到 `topics/历史状态.md`，保留至少最新一半条目；`关于你`、`这是什么` 仍永不拆分
- 日期提取支持 `YYYY-MM-DD`、`YYYY/MM/DD`、`YYYY年MM月DD日` 以及括号内补充说明，多条日期取最新；冷热排序区分旧日期、无日期与近 7 天热条目
- 整理预览支持语义查重/冲突雷达、逐条勾选、实时字数与合并数、过时原话可选移入回收站，以及逐文件快照一键撤回；整理报告补充每份文档预算与超预算清单，不再在超限时谎称结构整洁
- 预算提醒阈值统一到 85% 并按超标比例排序；多条提醒合并为一条紧凑横幅，点击直接打开全部工作区整理预览
- `fact-upsert(writeDoc)`、`fact-retract` 与文档章节块解析联动，保留置顶标记与缩进子行

### 检索与记忆

- 搜索与主动回忆流程重造，中文分词 FTS5、扁平向量索引与 2-Hop 实体图谱统一接入；真实工具通道工程摘要记录文件、命令与报错
- 工程摘要详情页对文件与实体标签按名称去重；清理旧版无上下文的空壳报错摘要时保留新版结构化 `meta_json`、`task_hint` 与详细报错
- 修复跨工作区 `quick-note` / `promote-raw` 的 `scopeKey` 归属；会话模式新增正常 / 只记不翻 / 暂停

### 界面

- 原话搜索：角色筛选改为自适应内容宽度的紧凑胶囊页签，时间窗与清理/立即清空移入独立工具行，不再挤出视口；工程摘要范围过滤条补足上下间距与分隔线
- 时间线：`+ 记一条结论` 固定到搜索框同一行右上角；项目范围与月份改为自定义 `listbox` 下拉菜单并与「仅看有变更」合并为单行筛选条，支持点外部或 Escape 关闭；历史/筛选空态使用独立准确文案
- 工作台与右侧栏：整理弹窗实时统计与按条撤回、Ctrl+K 全库搜索、健康体检与整理入口、文档↔事实时间线联动

### 存储与性能

- Schema v7：`raw_chunk` 只存偏移量不复制正文，纯代码/表格块跳过向量化，向量采用 Int8 compact 存储，小库不写缓存文件，图谱增加两提及孤岛阈值
- 空闲静默维护同步事实账本、修复索引并清理图孤岛，绝不自动改写用户 Markdown 文档
- 大扫除（清理旧版废弃表）先备份再压缩，支持无旧表时回收空闲页与大 WAL；v7 迁移后执行 `VACUUM` 与 WAL 截断
- 30 天 AI-only 保骨瘦身只卸载超期且未被引用的 AI 长回复；用户原话、工程摘要与被引用原话永久保留

### 兼容性

- 宿主要求不变：`engines.dsh` 仍为 `>=0.2.2-rc.1 <0.3.0`
- 现有本地数据目录、`mind.db`、五个 `mind_*` 模型工具与 `/api/dsh-mind/memory` 路由保持不变，无需手工迁移

## 1.0.2

从 1.0.1 升级后首次打开数据库会自动执行一次性 Schema 升级（`PRAGMA user_version` 从无到 5）。其中 `mem_edge` → `mem_mention` 迁移前会先用 `VACUUM INTO` 生成备份，备份不可用时直接中止，不会执行迁移。

### Schema 与存储

- 引入 `SCHEMA_VERSION` 与 `PRAGMA user_version` 快速开库路径：版本一致时跳过全部建表与升级语句
- `mem_edge` 迁移为带覆盖索引的 `mem_mention`，2-Hop 图谱遍历走 `idx_mem_mention_node_rank`
- `raw_fts_seg` 改为 contentless（`content=''` + `contentless_delete=1`），`raw_fts` 在分段索引追平后于启动写路径退役
- 全新库不再创建 13 张历史死表；老库里已存在的历史表与未识别表保持不动
- 新增部分索引 `idx_raw_embedded`；`getEngineStats` 的原话数与已嵌向量数在同一只读快照事务内取值

### 向量检索

- 两档精确索引：少于 2048 槽或维度小于 32 时保持 Float32 矩阵；跨过阈值后切换为单份 Int8 镜像 + Top-48 SQLite Float32 精确重排
- 新增 `mind.vec.bin` 快照：8 字节对齐、CRC32 与指纹校验，损坏或过期时自动回退到从数据库重建；仅在量化档位才落盘
- `loadFromDb` 改为流式加载；已分片的原话不再重复做整段向量化

### 其他性能

- 嵌入 worker 增加请求级 `waitMs` 超时与下限保护，以及 query 优先的双优先级队列
- Markdown 专题解析按路径缓存；常驻提示的 6 来源指纹在压缩后保持有效
- `stmtCache` 用 `json_each` 稳定语句数量；`listFacts` 改为批量且与 SQLite 的 `lower()` 语义一致

### 修复

- `idx_raw_embedded` 移出 `SCHEMA_STATEMENTS`，修复 M3 之前的旧库升级时报 `no such column: deleted_at`
- 小库关闭时不再写出不会被读取的 `mind.vec.bin`

### 工具

- 新增 `npm run profile`：把 `mind.db` 连同 `-wal` / `-shm` 拷到临时目录后以只读方式输出纯数字诊断，不写本机数据库，不打印任何原话正文或实体名
- `npm run bench` 的规模由 `BENCH_SCALE` 决定（如 `BENCH_SCALE=50000 npm run bench`），11 项全部离线运行，不下载模型、不联网

### 兼容性

- 宿主要求不变：`engines.dsh` 仍为 `>=0.2.2-rc.1 <0.3.0`
- 已在 DeepSeek Harness `0.3.0-rc.1` 上逐项核对用到的宿主 API（`slots` / `locale` / `layout` / `sidebarRightTabs` / `systemPrompt.section` / `tools.register` / 两个事件 / `defineTool`），未发现破坏性变化；`0.3.0` 正式版发布后需要实测并放宽 `engines.dsh`
