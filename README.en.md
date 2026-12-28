# dsh-memora

[中文](README.md) | English

A cross-session **memory and persona** plugin for DeepSeek Harness (DSH): manages your assistant's identity, principles, and long-term memory through four transparent, editable local Markdown files plus on-demand L1 topic shards, powered by CJK-aware FTS5 + local vector hybrid search, a bi-temporal fact timeline, zero-model automatic consolidation, optional Deep Dream verification, secret guardrails, and a native DSH workbench + right-sidebar inspector.

- **Transparent & Local-First**: Every persona, memory doc, and topic shard is plain Markdown stored in `~/.dsh/mind/`—**never written into your project's Git repository**.
- **Fast & Cache-Friendly**: Session-level KV-Cache prefix locking preserves prompt cache hits; dual-path CJK FTS5 + flat typed-array vector search delivers millisecond local recall; gated proactive recall injects high-confidence clues only when relevant.
- **Non-Intrusive & Safe**: Never hijacks DSH tool permissions or clutters your slash commands; keeps an always-on **secret guardrail** before any write.

---

## Interface Preview

| Workbench Documents (Read / Edit / Split & L1 Topic Shards) | Right Sidebar (Session Injection & Quick Note) |
| :---: | :---: |
| ![Workbench Documents](docs/screenshots/workbench-docs.png) | ![Right Sidebar](docs/screenshots/right-sidebar.png) |

| Bi-Temporal Fact Timeline | Quotes Search | Engineering Digests (Digest v2) |
| :---: | :---: | :---: |
| ![Timeline](docs/screenshots/workbench-timeline.png) | ![Quotes Search](docs/screenshots/workbench-quotes.png) | ![Engineering Digests](docs/screenshots/workbench-digests.png) |

| Consolidation Preview & Snapshot Line Diff | `Ctrl+K` Command Palette | Settings, Deep Dream & Backup (Expanded) |
| :---: | :---: | :---: |
| ![Consolidation & Snapshot Diff](docs/screenshots/consolidate-diff.png) | ![Command Palette](docs/screenshots/command-palette.png) | ![Settings](docs/screenshots/workbench-settings.jpg) |

---

## Core Features

### Memory Engine

- **L0/L1 Layered Markdown Memory**: `IDENTITY.md`, `SOUL.md`, and global/workspace `MEMORY.md` stay injected each turn; detailed notes shard into on-demand `topics/*.md` files with `[pin]` / `📌` protection and recency-preserving truncation.
- **Fast Local Hybrid Retrieval**: Fine-grained CJK + trigram FTS5, automatic semantic chunking for long messages, contiguous Float32/Int8 flat vector index, SQL-pushed time windows, and same-session surrounding context—millisecond recall even at 5k+ entries.
- **Engineering Digests (Digest v2)**: Automatically captures file edits, command runs, and error troubleshooting with error/episode lifecycle and supersession tracking, zero-model short title distillation (`meta.taskTitle`), entity cross-lookup, and FTS v4 indexing.
- **Bi-Temporal Fact Ledger & Zero-Model Consolidation**: `mem_fact` tracks evolving decisions (`v1 → v2 → v3`) with validity intervals; local deterministic consolidation previews and executes deduplication, overflow sharding, and fact sync at zero LLM token cost, with line-by-line snapshot diff previews before undo.
- **KV-Cache Prefix Lock & Gated Proactive Recall**: Locks the standing prompt prefix per session and appends incremental updates as tail deltas to preserve cache hits; injects high-confidence memories only when the turn touches past decisions, debugging history, or temporal cues.
- **Long-Message Recall Budget**: Extracts focused semantic queries from long prompts with a ~1.5s budget target (falling back to keyword recall for remaining windows). Tune via `SOUL_RECALL_BUDGET_MS` (e.g. `1000`, or `0` to disable).

### Native DSH UI

- **4-Tab Workbench + `Ctrl+K` Command Palette**:
  - **Documents**: Two-column tree (with collapsible global & workspace `topics/*.md` shards), `Read / Edit / Split` modes, H2 outline, Markdown tables/code/checkboxes/`[pin]` highlights, `[topics/...]` internal links, and a Consolidation dry-run preview modal with line-level snapshot diff inspection.
  - **Timeline**: Filter bi-temporal facts by Active / Historical / All, workspace, inline calendar date range (All / Last 7d / Last 30d / custom start–end), and Changed-only; inspect version rails, Markdown source previews, single-source retraction, and direct jump to original quotes.
  - **Quotes & Digests**: Compact three-row filter bar with unified inline calendar date range across all sub-views (`All / Mine / Digests`), recall match rationale, Markdown reader with copy & long-text collapse, formatted surrounding-turn context with a "Current quote" anchor divider, Engineering Digests with distilled titles, and manual cleanup + recycle bin recovery.
  - **Settings**: Split into Basic and Advanced sections—master memory switch with dependent auto-record toggle, 4-state per-session override, 3 proactive recall presets + per-item muting, low-risk auto-consolidation, conflict review entry, and full JSON/Markdown/SQLite backup & restore.
- **Right Sidebar Inspector**:
  - Lightweight view of injected documents, character budget bar (auto-surfaces a one-click Tidy action above 85%), active L1 topic shards, and current-turn recalled memories with inline mute/retire actions.
  - Full activity stream (doc edits, topic writes, consolidation reports, fact revisions, searches, secret blocks) with expandable before/after previews and one-click revert.
  - Bottom quick-note composer targeting Workspace or Global memory; prefix `#topic note` to file directly into a topic shard.
- **Read-Only Topic Diagnostics**: Health checks surface broken topic links, stale unlinked shards, possible duplicate topics, and oversized or intra-section duplicate entries without modifying files automatically.
- **Deep Dream (Optional LLM Verification)**: Enabled on demand under `Settings → Advanced` using any host-configured model and reasoning effort; includes a 6-case synthetic self-test (safety veto, zero disk writes), optional idle auto-runs (24h interval + ≥15 new quotes, off by default), manual runs, and safe undo backed by full pre-change snapshots with **read-only line diff previews** and automatic pre-undo backups.

---

## Installation

Requires DeepSeek Harness `>=0.2.2-rc.1 <0.4.0` (`package.json#engines.dsh`) and Node.js 22+.

### Option 1: npm Package (Recommended)

In DSH's **Plugins** panel, click **Add Plugin** and enter `dsh-memora`, or run:

```sh
dsh plugin --profile <your-profile> add dsh-memora
```

Common profile names include `web`, `desktop`, `tui`, and `headless`.

### Option 2: GitHub Repository

Add `github:KeyboardPrince/dsh-memora` in the DSH Plugins panel, or run:

```sh
dsh plugin --profile <your-profile> add github:KeyboardPrince/dsh-memora
```

Pin a specific revision with `#<40-char-sha>` if needed.

### Option 3: Local Checkout (Development / Local Install)

```sh
git clone https://github.com/KeyboardPrince/dsh-memora.git
cd dsh-memora
npm install          # Optional: installs local semantic embeddings (@huggingface/transformers)
dsh plugin --profile <your-profile> add ./dsh-memora
```

> After installing, refresh in the Plugins page, restart DSH, or hard-reload (`Cmd/Ctrl+Shift+R`) if HMR is off.
>
> **Optional Local Semantic Search**: Installing `@huggingface/transformers` automatically enables local `asuka812378/bilingual-e5-small-zh-en-v3` (35.5 MB lightweight 384-dim Chinese/English bilingual & code embedding model with cross-lingual recall); without it, `dsh-memora` gracefully falls back to SQLite FTS5 keyword search.

---

## How It Works

### 1. Transparent Markdown Docs & Topic Shards (all in `~/.dsh/mind/`)

| File | Purpose | Update Policy |
| :--- | :--- | :--- |
| `IDENTITY.md` | Identity card: assistant name, how it addresses you, role, and tone | Injected every turn; updated only on explicit user request (`mind_identity_write`) or manual workbench edits |
| `SOUL.md` | Core principles, boundaries, and style guidelines | Injected every turn; updated only on explicit user request (`mind_soul_write`) or manual edits |
| `MEMORY.md` | Global memory: `## 关于你` (preferences/background) + `## 跨项目记忆` (3,000-char budget) | Injected every turn; maintained via `mind_global_note_write`, workbench editing, or consolidation |
| `topics/<topic>.md` | Global L1 topic shards for deep notes or specs | Not counted against standing budget; retrieved on demand via dialogue or `mind_memory_search` |
| `workspaces/<project>-<key>/MEMORY.md` | Workspace-scoped progress, conventions, and pitfalls (2,000-char budget) | Injected only inside that workspace; maintained via `mind_project_note_write` |
| `workspaces/<project>-<key>/topics/<topic>.md` | Workspace L1 topic shards (architecture, checklists, release notes) | Isolated per workspace; never touches your project Git repo |

### 2. Local SQLite Store (`~/.dsh/mind/mind.db`)

- **Verbatim Quotes & Semantic Chunks**: Archives valuable turns automatically, chunks long replies, and backfills local embeddings asynchronously. **Quote slimming** (on by default) filters low-value pleasantries and collapses progress chatter.
- **Bi-Temporal Fact Ledger**: Stores structured long-term decision chains shared by the Timeline UI and hybrid recall.
- **Engineering Digests**: Extracts file edits, command runs, and error resolutions for fast cross-session engineering lookup.
- **Retention & Recycle Bin**: Configure day-based retention, permanent retention, or immediate cleanup; manage trash retention and empty/restore directly in `Quotes → Trash`.

### 3. Six Core Model Tools (`mind_*`)

- `mind_identity_write` — Read or explicitly update `IDENTITY.md` (`user_requested: true` required for writes)
- `mind_soul_write` — Read or explicitly update `SOUL.md` (`user_requested: true` required for writes)
- `mind_global_note_write` — Read/write global `MEMORY.md` and global topics (overwrite, replace, or append)
- `mind_project_note_write` — Read/write workspace `MEMORY.md` and workspace topics
- `mind_memory_search` — Multi-path hybrid search across quotes, topic notes, bi-temporal facts, and engineering digests with time filters and surrounding-turn context
- `mind_memory_manage` — Archive, retract outdated conclusions, or manage memory entries on demand

### 4. Security & Lossless Migration

- **Always-On Secret Guardrail**: Blocks API keys, npm/Stripe/SendGrid tokens, JWTs, database URIs, private keys, and similar credentials before writing to Markdown; redacts or refuses sensitive quotes automatically.
- **Automatic Legacy Migration**: On first run, if `~/.dsh/soul/` exists and `~/.dsh/mind/` does not, copies and migrates data (`soul.db` → `mind.db`) losslessly while leaving the original directory intact as backup.

---

## Benchmarks & Cost Comparison

### 1. Short / Medium / Long Sessions: Tokens, KV-Cache Hit Rate & Cost

Measured with `node scripts/eval-kv-cache.mjs --scale short|medium|long` across real multi-turn sessions with 2–3 mid-session `MEMORY.md` updates, comparing the **legacy prefix-breaking baseline (1.0.7 and earlier)** against **frozen standing snapshots + tail `<memory-delta>` delivery**. Costs use DeepSeek official API reference rates (standard: ¥0.2/M cached, ¥2.0/M uncached, ¥3.0/M output; off-peak: 50% off):

| Scale | Turns / Prompt Size | Prefix Breaks | Total Tokens (Prompt / Cached / Output) | KV-Cache Hit Rate (All / Follow-up) | Actual Cost (Off-peak / Standard) | Legacy Uncached Cost (Off-peak / Standard) | Savings |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **Short (`short`)** | 6 turns / ~2.2k | **0 / 5** | 13,711 (13,546 / 8,448 / 165) | **62.4%** / **73.7%** | **¥0.0062** / **¥0.0124** | ¥0.0138 / ¥0.0276 | **55.1%** |
| **Medium (`medium`)** | 10 turns / ~14.7k | **0 / 9** | 147,469 (147,142 / 116,480 / 327) | **79.2%** / **87.8%** | **¥0.0428** / **¥0.0856** | ¥0.1476 / ¥0.2953 | **71.0%** |
| **Long (`long`)** | 12 turns / ~33.1k | **0 / 11** | 397,557 (397,144 / 361,728 / 413) | **91.1%** / **99.3%** | **¥0.0722** / **¥0.1444** | ¥0.3978 / ¥0.7955 | **81.8%** |

> Local embeddings run entirely on local CPU with zero extra LLM API token cost.

### 2. Short / Medium / Long Retrieval Quality (1.0.8 `v1` vs 1.0.9 `v3`)

Measured with `node scripts/eval-public-bench.mjs --scale short|medium|long` on blind public benchmarks **LongMemEval** (long-term multi-session memory) and **CoSQA** (natural-language code search), comparing `bilingual-e5-small-zh-en` (v1, 38 MB) vs `bilingual-e5-small-zh-en-v3` (v3, 35.53 MB):

| Scale | Suite | Model | Hyb R@1 | Hyb R@3 | Hyb R@5 | Hyb MRR | Vec R@5 | Vec MRR | ms/emb |
| :--- | :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **Short (`short`)**<br>*(20 pos / 1,015 turns, 50×500)* | LongMemEval | v1 (1.0.8) | 85.0% | 90.0% | 90.0% | 0.875 | 90.0% | 0.810 | 42.9 |
| | | **v3 (1.0.9)** | 80.0% | **90.0%** | **90.0%** | 0.842 | 85.0% | **0.817** | **42.0** |
| | CoSQA | v1 (1.0.8) | 60.0% | 78.0% | 86.0% | 0.707 | 90.0% | 0.730 | 29.4 |
| | | **v3 (1.0.9)** | **60.0%** | **88.0%** | **94.0%** | **0.732** | **98.0%** | **0.791** | **26.6** |
| **Medium (`medium`)**<br>*(70 pos / 2,835 turns, 500×500)* | LongMemEval | v1 (1.0.8) | 70.0% | 84.3% | 88.6% | 0.776 | 90.0% | 0.751 | 41.0 |
| | | **v3 (1.0.9)** | 67.1% | **87.1%** | **90.0%** | 0.773 | 87.1% | 0.744 | 42.3 |
| | CoSQA | v1 (1.0.8) | 60.6% | 82.6% | 90.0% | 0.723 | 89.6% | 0.747 | 28.0 |
| | | **v3 (1.0.9)** | **61.8%** | **87.6%** | **92.0%** | **0.743** | **92.2%** | **0.790** | **26.5** |
| **Long (`long`)**<br>*(120 pos / 4,979 turns, 500×1,000)* | LongMemEval | v1 (1.0.8) | 64.2% | 81.7% | 85.0% | 0.722 | 80.8% | — | 41.7 |
| | | **v3 (1.0.9)** | **65.0%** | **83.3%** | **85.8%** | **0.738** | **83.3%** | — | **41.1** |
| | CoSQA | v1 (1.0.8) | — | 74.6% | 82.8% | 0.629 | 84.2% | 0.652 | 31.1 |
| | | **v3 (1.0.9)** | — | **76.8%** | **85.2%** | **0.637** | **88.0%** | **0.694** | **30.7** |

- **Real-model precision gate (`npm run verify:recall-precision`)**: 43-case 3-preset suite (`restrained / balanced / active`) hits `positiveRecallAt3 = 100.0%`, `slotPrecision = 93.8%`, `hardNegFP / genericFP / leak = 0.0%`; on the 18-case cross-lingual/paraphrase subset, tool search hits `R@3 = 100.0%` and proactive recall rises from `33.3%` (v1) to **`41.7%` (+8.4%)** with **`0.0%`** false positives.

---

## Development & Verification

```bash
# Syntax, atomic writes, zh/en locale parity & DSH UI spec check
npm run lint          # or node scripts/check-syntax.mjs

# Sync client.js inline dictionaries after editing locale/zh.json or locale/en.json
npm run sync-locale   # or node scripts/sync-locale.mjs

# Run full unit & client panel test suite
npm test              # or node scripts/run-tests.mjs

# Run 5-track memory evaluation + 50-case adversarial suite + precision gate
# Without a cached local model, falls back to deterministic vectors (offline smoke, skips real-model gate).
npm run eval          # or node scripts/eval-memory.mjs

# Enforced real-model precision gate (modelSpec + ONNX SHA-256 checks, plus cross-lingual/paraphrase subset)
npm run verify:recall-precision

# Full pre-release verification (lint + unit tests + real-model precision gate)
npm run verify:release
```

> **Evaluation isolation & model cache**: Evaluation scripts share `src/embed-protocol.js` profiles (pooling, prefixes, normalization, and min similarity match production), create databases in temporary directories only, and refuse to place the model cache inside `~/.dsh`. Set `--cache-dir <dir>` or `DSH_EVAL_MODEL_CACHE` / `SOUL_EMBED_CACHE` to use an isolated cache, `--offline` to disable network downloads, and `--profile <keyOrModelId>` to test another model profile. `eval:l0-blind` and `eval:raw-timeline` also accept `--require-real-model` (`--require-real-bge` and `--require-onnx` remain as deprecated aliases).

## License

MIT — see [LICENSE](LICENSE).
