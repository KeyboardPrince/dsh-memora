# dsh-memora

[中文](README.md) | English

A cross-session **memory and persona** plugin for DeepSeek Harness (DSH): manages your assistant's identity, principles, and long-term memory through four transparent, editable local Markdown files plus section-indexed L1 topic shards, powered by CJK-aware FTS5 + local bilingual embeddings + a 35.8 MB local cross-lingual reranker, a bi-temporal fact timeline, zero-model consolidation and post-compaction bridging, optional Deep Dream verification, atomic persistence & secret guardrails, and a native DSH workbench + right-sidebar inspector.

![dsh-memora Local Memory Architecture](docs/media/architecture-en.webp)

- **Transparent & Local-First**: Every persona, memory doc, and topic shard is plain Markdown stored in `~/.dsh/mind/`—**never written into your project's Git repository**.
- **Fast & Cache-Friendly**: Session-level KV-Cache prefix locking preserves prompt cache hits and zero-model post-compaction bridging keeps context continuous; dual local CPU models (35.5 MB bi-encoder + 35.8 MB cross-lingual reranker) deliver millisecond recall at 0 API token cost.
- **Non-Intrusive & Safe**: Never hijacks DSH tool permissions or clutters slash commands; enforces an always-on **secret guardrail** and `tmp → fsync → rename` atomic writes while cleanly decoupling memory toggles from Plan/read-only gates.

---

## How It Works

### 1. Four-Step Turn Lifecycle (Matching `01–04` Above)

- **`01 Prefix Lock` (`assemble / pre-step`)**: Freezes `IDENTITY.md`, `SOUL.md`, and standing `MEMORY.md` into a session-level L0 snapshot so the prompt prefix stays byte-identical (0 KV-Cache breaks); mid-session edits append cleanly as tail `<memory-delta>` entries instead of invalidating the cache.
- **`02 Dual Recall` (`FTS5 + e5-small-v3 → Reranker`)**: When a turn touches past decisions, debugging history, or temporal cues, local CJK FTS5 and `bilingual-e5-small-zh-en-v3` (35.5 MB) retrieve broad candidates, then local `bilingual-reranker-small-zh-en-v1` (35.8 MB) applies two-channel scoring and hard guards within a 1.5s budget to append only high-confidence clues to the tail (0 API tokens).
- **`03 Guarded Write` (`6 × mind_*` + `secrets.js`)**: Model or user writes pass through secret detection before `tmp → fsync → rename` atomic commits, advancing the bi-temporal fact ledger and queueing updates in `pendingDelta` for the next turn.
- **`04 Async Archive` (`turn/end` + `compaction`)**: Turn-end archiving runs non-blocking in the background (noise slimming, semantic chunking into FTS5, async embedding backfill, and Digest v2 extraction); when context compaction occurs, the frozen snapshot invalidates and a zero-LLM ≤400-char bridge carries recent engineering changes and unresolved errors into the next turn.

### 2. Transparent Markdown Docs & Topic Shards (all in `~/.dsh/mind/`)

| File | Purpose | Update Policy |
| :--- | :--- | :--- |
| `IDENTITY.md` | Identity card: assistant name, how it addresses you, role, and tone | Injected every turn; updated only on explicit user request (`mind_identity_write`) or manual workbench edits |
| `SOUL.md` | Core principles, boundaries, and style guidelines | Injected every turn; updated only on explicit user request (`mind_soul_write`) or manual edits |
| `MEMORY.md` | Global memory: `## 关于你` (preferences/background) + `## 跨项目记忆` (3,000-char budget) | Injected every turn; maintained via `mind_global_note_write`, workbench editing, or consolidation |
| `topics/<topic>.md` | Global L1 topic shards for deep notes or specs | Not counted against standing budget; indexed per `##` section to return the exact matched section (capped at 1 slot per topic) with automatic orphan-index cleanup on external delete/rename |
| `workspaces/<project>-<key>/MEMORY.md` | Workspace-scoped progress, conventions, and pitfalls (2,000-char budget) | Injected only inside that workspace; maintained via `mind_project_note_write` |
| `workspaces/<project>-<key>/topics/<topic>.md` | Workspace L1 topic shards (architecture, checklists, release notes) | Isolated per workspace with section-level vector search; never touches your project Git repo |

### 3. Local SQLite Store (`~/.dsh/mind/mind.db`)

- **Verbatim Quotes & Persistent Vectors**: Archives valuable turns asynchronously, chunks long replies, and backfills local vectors in batches; older vectors are retained rather than evicted, and `mind.vec.bin` verifies `meta.vec_epoch` to prevent stale cache reads. **Quote slimming** (on by default) filters low-value pleasantries and collapses progress chatter.
- **Bi-Temporal Fact Ledger & Date Anchors**: Tracks evolving decisions (`v1 → v2 → v3`) with validity intervals; relative time phrases ("yesterday / next week") receive sidecar `dateAnchor` timestamps without mutating Markdown or FTS; retracting a fact removes matching Markdown lines in the same scope so it cannot resurface.
- **Engineering Digests (Digest v2)**: Extracts file edits, command runs, and error resolutions; adds workspace-isolated pure-Node **code-drift badges (`files changed`)** and automatic same-turn/cross-turn **error → fix pairing (`fixPairs`)**.
- **Retention & Recycle Bin**: Configure day-based retention, permanent retention, or immediate cleanup in `Settings → Advanced`; `Quotes → Trash` supports multi-select batch restore/delete, restore-all, single permanent delete, clickable active-conclusion citation jumps to Timeline, and a shared count-preview purge modal with Settings.

### 4. Six Core Model Tools (`mind_*`)

- `mind_identity_write` — Read or explicitly update `IDENTITY.md` (reads are concurrency-safe; writes require `user_requested: true`)
- `mind_soul_write` — Read or explicitly update `SOUL.md` (reads are concurrency-safe; writes require `user_requested: true`)
- `mind_global_note_write` — Read/write global `MEMORY.md` and global topics (overwrite, replace, or append); omits full-doc echo on write to save 80%+ context tokens and nudges newly added oversized details toward topics
- `mind_project_note_write` — Read/write workspace `MEMORY.md` and workspace topics with the same token-saving and L0-governance rules
- `mind_memory_search` — Multi-path hybrid search across quotes, section-indexed topics, bi-temporal facts, and engineering digests with strict `mode/role/scope` enums, 15s timeout + `AbortSignal` cascading cancel, full-payload 30s PTC cache reuse, time filters, and surrounding-turn context
- `mind_memory_manage` — Archive, retract outdated conclusions (cleaning matching Markdown lines to prevent resurrection), or manage entries; `dry_run` stays usable in Plan/read-only modes while remaining gated when memory is globally off

### 5. Guardrails, Atomic Persistence & Lossless Migration

- **Always-On Secret Guardrail**: Blocks API keys, npm/Stripe/SendGrid tokens, JWTs, database URIs, private keys, and similar credentials before writing to Markdown; redacts or refuses sensitive quotes automatically.
- **Atomic Persistence & Boundary Safety**: All Markdown and settings writes use `tmp → fsync → rename` atomic replacement; blocks symlink/junction traversal outside `~/.dsh/mind/`; cleanly separates master memory toggles from Plan/read-only write gates.
- **Automatic Legacy Migration**: On first run, if `~/.dsh/soul/` exists and `~/.dsh/mind/` does not, copies and migrates data (`soul.db` → `mind.db`) losslessly while leaving the original directory intact as backup.

---

## Interface Preview

| Workbench Documents (Compact Topic Tree & H2 Outline) | Right Sidebar (Inline Doc Diff, Recall Attribution & Quick Note) |
| :---: | :---: |
| ![Workbench Documents](docs/screenshots/workbench-docs.png) | ![Right Sidebar](docs/screenshots/right-sidebar.png) |

| Bi-Temporal Fact Timeline (Inline Calendar & Diff) | Quotes Search (Live Tab Counts) | Engineering Digests (Digest v2, Code Drift & Fix Pairs) |
| :---: | :---: | :---: |
| ![Timeline](docs/screenshots/workbench-timeline.png) | ![Quotes Search](docs/screenshots/workbench-quotes.png) | ![Engineering Digests](docs/screenshots/workbench-digests.png) |

| Consolidation Preview & Snapshot Line Diff | `Ctrl+K` Command Palette | Light Theme & Split Editor |
| :---: | :---: | :---: |
| ![Consolidation & Snapshot Diff](docs/screenshots/consolidate-diff.png) | ![Command Palette](docs/screenshots/command-palette.png) | ![Light Theme & Split Editor](docs/screenshots/workbench-docs-light.png) |

| Basic Settings & Cross-Lingual Reranker | Advanced Diagnostics, Health Check & Deep Dream |
| :---: | :---: |
| ![Basic Settings](docs/screenshots/workbench-settings.jpg) | ![Advanced Diagnostics & Deep Dream](docs/screenshots/workbench-settings-advanced.png) |

---

## Installation

Requires DeepSeek Harness `>=0.2.2-rc.1 <0.5.0` (`package.json#engines.dsh`) and Node.js 22+.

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
> **Optional Local Semantic Search & Second-Stage Reranker**: Installing `@huggingface/transformers` automatically enables local `asuka812378/bilingual-e5-small-zh-en-v3` (35.5 MB first-stage bi-encoder) paired with `asuka812378/bilingual-reranker-small-zh-en-v1` (35.8 MB local second-stage cross-encoder with 30-min idle memory reclamation and an independent Settings toggle); when unavailable or downloading, `dsh-memora` falls back seamlessly to the base gate and SQLite FTS5 keyword search.

---

## Core Features

### Memory Engine

- **L0/L1 Layered Markdown & Section-Indexed Topics**: `IDENTITY.md`, `SOUL.md`, and global/workspace `MEMORY.md` stay injected each turn; detailed notes shard into on-demand `topics/*.md` files with `[pin]` / `📌` protection, L0 oversized-entry nudges, `##` section-level vectorization returning the exact matched section (capped at 1 slot per topic), and automatic orphan-index cleanup when files are deleted or renamed externally.
- **Dual Local Models & Second-Stage Cross-Lingual Reranker**: First-stage `CJK + trigram` FTS5 paired with `bilingual-e5-small-zh-en-v3` (35.5 MB) and a contiguous Float32/Int8 flat vector index delivers millisecond recall at 5k+ scale (retaining older vectors with `vec_epoch` cache validation while keeping `mind_memory_search` sharp on code and long docs); second-stage `bilingual-reranker-small-zh-en-v1` (35.8 MB) runs dual-channel proactive adjudication + hard guards, lifting 200-case proactive recall from `56.0% → 88.0%` (up to `+75.0%` cross-lingual) while cutting hard-negative FPs from `50.0% → 6.0%`, reclaiming idle memory after 30 min at 0 API token cost.
- **Engineering Digests (Digest v2), Code Drift & Fix Pairs**: Automatically captures file edits, command runs, and error troubleshooting with lifecycle/supersession tracking, zero-model short title distillation (`meta.taskTitle`), workspace-isolated pure-Node file fingerprint drift badges (`files changed`), automatic same-turn/cross-turn `error → fix` pairs (`fixPairs`), entity lookup, and FTS v4 indexing.
- **Bi-Temporal Fact Ledger, Date Anchors & Zero-Model Consolidation**: `mem_fact` tracks evolving decisions (`v1 → v2 → v3`) with sidecar `dateAnchor` resolution for relative time words and Markdown-synced retraction so retired facts stay retired; local deterministic consolidation previews and executes deduplication, overflow sharding, and fact sync at zero LLM cost with line-level snapshot diff previews before undo.
- **KV-Cache Prefix Lock, Post-Compaction Bridge & Recall Budget**: Locks the standing prompt prefix per session with tail `<memory-delta>` updates to preserve cache hits; automatically injects a deduplicated, zero-LLM ≤400-char append-only working bridge (recent changes + unresolved errors) after context compaction; caps long-message multi-window semantic recall to ~1.5s via `SOUL_RECALL_BUDGET_MS` (`0` disables).
- **DSH 0.4 Concurrency, Cancellation & PTC Compatibility**: Read/write tools declare dynamic concurrency safety; doc writes omit full-text echo to save 80%+ context tokens; `mind_memory_search` enforces strict enums, 15s timeout + cascading `AbortSignal` cancel, and full-payload 30s PTC cache reuse; write gates accurately track Plan mode and global/session overrides.

### Native DSH UI

- **4-Tab Workbench + `Ctrl+K` Command Palette**:
  - **Documents**: Two-column tree (compact topic shards with auto-collapse past 6 items, create/filter/delete), `Read / Edit / Split` modes, unified compact H2 outline across all docs including `SOUL.md`, Markdown tables/code/checkboxes/`[pin]` highlights, `[topics/...]` internal links, and a Consolidation dry-run preview modal with line-level snapshot diff inspection.
  - **Timeline**: Filter bi-temporal facts by Active / Historical / All, workspace, inline calendar date range (All / Last 7d / Last 30d / custom start–end), and Changed-only; inspect version rails, Markdown source previews, single-source retraction, and direct jump to original quotes.
  - **Quotes & Digests**: Compact three-row filter bar with unified inline calendar date range across all sub-views (`All / Mine / Digests`), recall match rationale, Markdown reader with copy & long-text collapse, formatted surrounding-turn context with a "Current quote" anchor divider, Engineering Digests with live counts, distilled titles, code-drift alerts & error-to-fix pairs, manual cleanup with previews, and a redesigned Recycle Bin with multi-select batch restore/delete, single permanent delete, clickable cited-conclusion jumps, and a shared count-preview confirmation modal.
  - **Settings**: Split into Basic and Advanced sections—master memory switch with dependent auto-record toggle, 4-state per-session override, 3 proactive recall presets + per-item muting, cross-lingual reranker toggle, low-risk auto-consolidation, recycle bin retention days & shared empty-bin preview modal, conflict review entry, and full JSON/Markdown/SQLite backup & restore.
- **Right Sidebar Inspector**:
  - Lightweight view of injected documents, character budget bar (auto-surfaces a one-click Tidy action above 85%), active L1 topic shards, inline recent doc line diffs, and transparent current-turn recall attribution (hybrid / rerank confirmed / matched section) with inline mute/retire actions.
  - Full activity stream (doc edits, topic writes, consolidation reports, fact revisions, searches, secret blocks) with expandable before/after previews and safe `prevText + postHash` full-overwrite undo or workbench jump.
  - Bottom quick-note composer targeting Workspace or Global memory; prefix `#topic note` to file directly into a topic shard.
- **Read-Only Health Diagnostics**: Surfaces broken topic links, stale unlinked shards, possible duplicate/oversized/intra-section duplicate topics, plus oversized L0 detail bullets and exact `MEMORY.md / SOUL.md` duplicate lines—without modifying files automatically.
- **Deep Dream (Optional LLM Verification)**: Enabled on demand under `Settings → Advanced` using any host-configured model and reasoning effort; includes a 6-case synthetic self-test (safety veto, zero disk writes), optional idle auto-runs (24h interval + ≥15 new quotes, off by default), manual runs, and safe undo backed by full pre-change snapshots with **read-only line diff previews** and automatic pre-undo backups.

---

## Benchmarks & Cost Comparison

### 1. Short / Medium / Long Sessions: Tokens, KV-Cache Hit Rate & Cost

Measured with `node scripts/eval-kv-cache.mjs --scale short|medium|long` across real multi-turn sessions with 2–3 mid-session `MEMORY.md` updates, comparing the **legacy prefix-breaking baseline (1.0.7 and earlier)** against **frozen standing snapshots + tail `<memory-delta>` delivery**. Costs use DeepSeek official API reference rates (standard: ¥0.2/M cached, ¥2.0/M uncached, ¥3.0/M output; off-peak: 50% off):

| Scale | Turns / Prompt Size | Prefix Breaks | Total Tokens (Prompt / Cached / Output) | KV-Cache Hit Rate (All / Follow-up) | Actual Cost (Off-peak / Standard) | Legacy Uncached Cost (Off-peak / Standard) | Savings |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **Short (`short`)** | 6 turns / ~2.2k | **0 / 5** | 13,716 (13,548 / 8,448 / 168) | **62.4%** / **73.7%** | **¥0.0062** / **¥0.0124** | ¥0.0138 / ¥0.0276 | **55.1%** |
| **Medium (`medium`)** | 10 turns / ~14.7k | **0 / 9** | 147,620 (147,267 / 116,480 / 353) | **79.1%** / **87.7%** | **¥0.0430** / **¥0.0859** | ¥0.1478 / ¥0.2956 | **70.9%** |
| **Long (`long`)** | 12 turns / ~33.1k | **0 / 11** | 397,535 (397,137 / 361,728 / 398) | **91.1%** / **99.3%** | **¥0.0722** / **¥0.1444** | ¥0.3977 / ¥0.7955 | **81.9%** |

> Both local embeddings and the second-stage reranker run entirely on local CPU with zero extra LLM API token cost (measured on `1.1.0`).

### 2. Short / Medium / Long Retrieval Quality (1.0.8 `v1` vs 1.0.9 / 1.1.0 `v3`)

Measured with `node scripts/eval-public-bench.mjs --scale short|medium|long` on blind public benchmarks **LongMemEval** (long-term multi-session memory) and **CoSQA** (natural-language code search), comparing `bilingual-e5-small-zh-en` (v1, 38 MB) vs `bilingual-e5-small-zh-en-v3` (v3, 35.53 MB, unchanged as the first-stage retriever in `1.1.0`; see Section 3 for the `1.1.0` second-stage reranker proactive recall gains):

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

### 3. Strict 200-Case Proactive Recall Benchmark (1.0.9 Bi-Encoder vs 1.1.0 + 35.8 MB Reranker)

Measured with `npm run verify:proactive-bench` on a strict holdout suite (100 high-density multi-slot facts + 12 topics + 100 positives + 50 high-intensity hard negatives + 100 clean isolated Leave-One-Target-Out abstention tests):

| Metric (`preset=balanced`) | 1.0.9 (Base) | 1.1.0 (Guards) | **1.1.0 (+ 35.8 MB CE)** | Delta |
| :--- | :---: | :---: | :---: | :---: |
| **100 Positives · Proactive Recall** | 56.0% | 56.0% | **88.0% (88/100)** | **+32.0%** |
| ├ `zh_to_en` (ZH query → EN fact) | 15.0% | 15.0% | **90.0% (18/20)** | **+75.0%** |
| ├ `en_to_zh` (EN query → ZH fact) | 10.0% | 10.0% | **70.0% (14/20)** | **+60.0%** |
| └ `zh_paraphrase` (ZH colloquial) | 65.0% | 65.0% | **85.0% (17/20)** | **+20.0%** |
| **50 High-Intensity Hard Neg FP** | 50.0% (25/50) | 12.0% (6/50) | **6.0% (3/50)** | **-44.0%** |
| **100 Clean LOTO (Target Deleted) FP** | 13.0% | 13.0% | **11.0% (11/100)** | **-2.0%** |
| **WrongSlot / Episodic Leak** | 2 / 0 | 2 / 0 | **1 / 0** | Cleaner |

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

# 200-case strict proactive recall & local reranker gate / engineering digest gate
npm run verify:proactive-bench
npm run verify:tool-digest

# Full pre-release verification (lint + unit tests + real-model precision gate)
npm run verify:release
```

> **Evaluation isolation & model cache**: Evaluation scripts share `src/embed-protocol.js` profiles (pooling, prefixes, normalization, and min similarity match production), create databases in temporary directories only, and refuse to place the model cache inside `~/.dsh`. Set `--cache-dir <dir>` or `DSH_EVAL_MODEL_CACHE` / `SOUL_EMBED_CACHE` to use an isolated cache, `--offline` to disable network downloads, and `--profile <keyOrModelId>` to test another model profile. `eval:l0-blind` and `eval:raw-timeline` also accept `--require-real-model` (`--require-real-bge` and `--require-onnx` remain as deprecated aliases).

## License

MIT — see [LICENSE](LICENSE).
