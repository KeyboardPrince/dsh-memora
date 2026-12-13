# 变更日志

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
