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
> **Optional Local Semantic Search & Second-Stage Reranker**: Installing `@huggingface/transformers` automatically enables local `asuka812378/bilingual-e5-small-zh-en-v3` (35.5 MB first-stage bi-encoder) paired with `asuka812378/bilingual-reranker-small-zh-en-v1` (35.8 MB local second-stage cross-encoder with 30-min idle memory reclamation and an independent Settings toggle); when unavailable or downloading, `dsh-memora` falls back seamlessly to the base gate and SQLite FTS5 keyword search. Query embedding and second-stage reranking share one `SOUL_RECALL_BUDGET_MS` budget (default 1500ms); if primary reranking times out or fails, the turn abstains from injecting unverified clues rather than guessing by keywords.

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

Measured with `node scripts/eval-public-bench.mjs --scale short|medium|long` on blind public benchmarks **LongMemEval** (long-term multi-session memory), **CoSQA** (natural-language code search), and the **LoCoMo** evidence-turn retrieval suite (included in default `--suite all`) (CC BY-NC 4.0, downloaded at runtime from the official repo, not redistributed), comparing `bilingual-e5-small-zh-en` (v1, 38 MB) vs `bilingual-e5-small-zh-en-v3` (v3, 35.53 MB, unchanged as the first-stage retriever in `1.1.0`; see Section 3 for the `1.1.0` second-stage reranker proactive recall gains):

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

- **LoCoMo evidence retrieval (included in default `--suite all`; run alone with `--suite locomo`)**: `node scripts/eval-public-bench.mjs --suite locomo --scale short` scores long-conversation retrieval against annotated evidence turns (`--locomo-conv <n>`, `--limit <n>`, `--offline` supported). Add `--rerank` (`node scripts/eval-public-bench.mjs --suite locomo --scale short --rerank`) to reproduce the CE numbers below. Reported Hit@1/3/5 (JSON field names `recallAt1/3/5`) are Hit@k rates — the share of questions with at least one gold evidence turn in the top k — while Coverage@5 (`evidenceCoverageAt5`) is the mean fraction of gold evidence retrieved. Only retrieval metrics are measured, not end-to-end LLM QA accuracy or adversarial abstention. On `short` (conversations #1 and #10: 2 conversations / 40 questions, including 8 category-5 adversarial questions / 987 turns), the 1.1.0 default model reaches Hybrid Hit@1/3/5 = 30.0% / 42.5% / 47.5% (MRR 0.374, Coverage@5 41.3%), and CE with `--rerank` reaches 40.0% / 52.5% / 57.5% (MRR 0.467, Coverage@5 48.1%); pure-vector R@5 = 42.5%. Full report: `docs/locomo-short-baseline.json`.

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

### 4. Unified Local Long-Term Memory Suite (daily + crosslingual + stress, 550 cases)

Measured with `npm run eval:unified` (equivalent to `node scripts/eval-proactive-bench.mjs --fixture test/fixtures/proactive-unified-bench.json --require-real-model --rerank`). The fixture contains 550 distinct cases (300 positives / 250 negatives: 150 hard negatives, 50 generic controls, 50 cognitive traps) across daily, crosslingual, and stress tracks; the 300 positives also run Leave-One-Target-Out. The corpus has 166 facts + 24 topics + 7 raw quotes + 6 digests + 6 standing fact keys. Rebuild deterministically via `npm run build:unified-fixture` (expansions in `scripts/unified-expansion.mjs` and `scripts/unified-expansion-v2.mjs`). Candidate collection and CE pair assembly share the production multi-window path used by `index.js`. The full report for the current single-model default (35.8 MB primary CE only) is stored in `docs/proactive-unified-baseline.json`.

| Metric (`preset=balanced`, v3 + 35.8 MB single primary CE) | Measured baseline (sample-internal, approx. 95% CI) |
| :--- | :---: |
| Micro Precision / Recall / F1 | **92.6% (239 TP / 19 FP, slot micro over all 550) / 79.7% (239/300, CI 74.8–83.8) / 0.857** |
| Positive full hit (Case Coverage) | **79.7% (239/300)** |
| Negative false-insertion rate (≥1 injected) | **1.6% (4/250)** |
| Hard-negative FP | 2.0% (3/150; 2 of them hit forbidden labels) |
| Generic controls / cognitive traps / episodic leak | 0/50, 1/50 (forbidden=1), 0 |
| Leave-One-Target-Out FP | 11.7% (35/300, CI 8.5–15.8) |
| Positive recall by track: daily / crosslingual / stress | 89.4% (93/104) / 64.5% (60/93) / 83.5% (86/103) |

- **Pooled sealed-holdout comparison vs v1.1.0 (960 cases, paired)**: Re-aggregating all five sealed holdouts r1–r5 (960 cases: 540 positive / 420 negative, all authored after v1.1.0) from paired isolated temp-store runs of v1.1.0 vs the mainline snapshot at this cleanup, on the default model (5,000 cluster bootstrap reps, seed 20270102). Slot precision **60.90% → 81.96%** (Δ **+21.06pp**, 95% CI [+17.69, +24.32]), slot recall **70.79% → 78.28%** (Δ +7.49pp, CI [+3.13, +11.82]), F1 **0.6547 → 0.8008** (Δ +0.1461, CI [+0.1156, +0.1759]), and negative insertion **61.43% → 29.29%** (Δ −32.14pp, CI [−37.38, −27.14]; all four paired CIs exclude 0). Later review-fix hash changes are in commit history; original sealed run archives are unmodified. Pooled stats and per-set breakdown: `docs/proactive-pooled-v110-vs-current.json`.
- **Sample-internal baseline and multi-round blind evidence**: These 550 cases were used during development (300 positives map to 163 distinct target labels). A first one-shot preregistered blind test (192 cases, 12 invented brands) proved the 570.7 MB secondary CE had no stable gain over primary CE (paired ΔF1 = −0.0028, CI spanning 0); it was **completely removed** and primary-CE timeout now abstains. Pre-optimization primary-only structure scored `56.1%` slot recall there. We then applied pure structural fixes: scoring candidates against multi-question clause variants with per-candidate max pooling (`aggregateRerankPairProbs`), decoupling scoring pool from output `maxClues` (`maxPairs` row budget 24), scoring topic section chunks independently via `rerankKey`, applying `topGapAbstain` within competing-slot clusters with `peerKeepRatio`/`rescueMultiRatio` floors against weak peers, and a 450 ms warm reranker wait cap under the 1500 ms recall budget. On top of that, the current multi-question pipeline adds: extra wide retrieval per clean sub-question vector (gates and Phase-1 hard guards still run on the full original window), scoring-plan buckets rotated by each candidate's best-matching sub-question (`maxPairs` stays 24), per-sub-question group adjudication for multi-query inputs (`peerKeepRatio`/`rescueMultiRatio` computed inside each group while value-premise and entity guards always use the full prompt; single-query inputs keep the original global-pool path), and final-stage suppression of redundant topic excerpts that repeat an already-selected fact's subject, predicate slot, and primary value (`suppressFactCoveredTopics`). Target-grouped 5-fold dev CV (`npm run eval:dev-cv`, `docs/proactive-structural-cv.json`) gives `full_pkg12` F1 0.8654 vs `legacy` 0.8597 on the 550 cases (F1 paired CI crossing 0; slot recall point delta +1.66pp, CI [+0.34, +3.24]), and slot recall from 31.7% to 76.7% (`full_pkg12` vs `legacy`) on 150 dev-composed multi-intent pairs (synthetic dev data, not blind proof).
- **Second fresh one-shot blind confirmation**: Three brand-new isolated authors wrote 192 cases on 12 new invented brands (max char 3-gram Jaccard 0.297 vs 908 old prompts). The fixture SHA-256 (`320904a9…0074c8`) and code file hashes were preregistered before the single run and verified unchanged afterwards. Paired on identical cases, new structure vs pre-optimization structure scored slot recall **79.1%** vs **56.9%** (paired ΔR **+22.2pp**, 95% cluster CI [+15.2, +29.2]) and F1 **0.832** vs **0.685** (paired ΔF1 **+0.147**, CI [+0.094, +0.201]); multi-intent full-hit rate **75.0%** vs **19.4%**; long code-topic recall **91.7%** vs **45.8%**; positive slot precision **87.7%** vs **86.1%**. **Unsolved limitations are also measured**: on this harder negative set both arms had **48.8%** negative insertion (cognitive traps 16/18 injected in both; generic controls 7/24 vs 6/24), and regex-sensitive internal prompts stayed at **50%** recall in both arms (regex gates deliberately untouched here). Full protocol, raw predictions, and caveats: `docs/blind-recall-structural-r2-summary.md` and `docs/blind-recall-structural-r2-report.json` (round-1 archive: `docs/blind-recall-summary.md`). Note: the `legacy_struct` / `legacy` arms use the legacy pair/adjudication flow in `scripts/lib/legacy-rerank-baseline.mjs` with current `rerankProfileForPreset` thresholds rather than a byte-exact v1.1.0 tag binary, and 56.1% (round 1) vs 56.9% (round 2) are different baseline arms.
- **Third fresh one-shot blind confirmation: narrower hypothetical gate + value-premise guard**: Targeting the two round-2 gaps, iteration was restricted to development sets (a separate 128-case targeted dev set; the 550-case baseline stayed unchanged at P 92.58% / R 79.0% / F1 0.853). Three fresh isolated authors then wrote 192 new cases on 12 new invented brands (max char 3-gram Jaccard 0.246 vs 1,061 prior prompts, none ≥0.4). After freezing fixture SHA-256 (`dc477347…06f`) and code hashes, the model was run **once** with post-run hashes unchanged. Against `prev_prod` (identical structural code with `legacyHypotheticalGate=true` and `disableValueConfirmationGuard=true`), slot recall rose **62.66% vs 44.30%** (paired ΔR **+18.36pp**, 95% CI [+13.25, +23.57]), F1 **0.6387 vs 0.5323** (ΔF1 **+0.1064**, CI [+0.0713, +0.1446]), positive full-hit **65.74% vs 38.89%**, and negative insertion fell from **39.29% (33/84) to 19.05% (16/84)** (Δ **−20.24pp**, CI [−28.57, −11.90]). Legacy-gate-blocked `regex_sensitive_internal` recall reached **80.56% vs 0%** (new gate blocks only 1/36), while generic/external hypothetical controls stayed at **0/18** injections. Wrong-value confirmation traps dropped to **25.0% (6/24)** any-injection vs **87.5% (21/24)** (forbidden hits 4/24 vs 19/24), and unconfigured-value trap forbidden hits fell to **0/18 vs 2/18**. **Boundaries**: trap injection is reduced, not eliminated (remaining injections mostly non-forbidden neighbors); hard-negative FP stayed 8/24; regex-sensitive subset precision is 61.7% and this harder 2–3-target multi-intent recall is 43.02% (unchanged vs `prev_prod`, with no post-hoc tuning); ordinary correct-value confirmations still pass through the pre-existing `isFactAlreadyStatedInPrompt` filter, deliberately untouched. Archives: `docs/blind-recall-guards-r3-summary.md` and `docs/blind-recall-guards-r3-report.json`.
- **Fourth fresh one-shot blind confirmation: sub-question wide retrieval / grouped adjudication + same-slot topic dedup**: Round 3 left multi-intent recall on 3-target prompts at 21.4% and topic-riding precision drag. Dev funnel autopsy showed the main bottleneck was not the 24-row budget but candidate-pool starvation (only 5.03 distinct candidates per prompt reaching CE due to Phase-1 `marginRatio`/`maxClues` truncation plus window wide limit 5) and global `peerKeepRatio` killing 0.60-CE answers of sub-questions 2/3. After the four structural changes above, three brand-new isolated authors wrote 192 fresh cases on 12 new invented brands (144 facts + 16 long topics; max char 3-gram Jaccard 0.318 vs 1,373 prior prompts, zero pairs ≥0.4). After freezing fixture SHA-256 (`dbd5fbac…88d`) and 8 code file hashes with 5 preregistered criteria, the model ran **once** (exit code 0; all fixture/code hashes unchanged after run and after tests). Primary baseline `prev_prod` reproduces round-3 confirmed production (`prevProdProfile="pre-round4-struct"`): slot recall **80.00% vs 53.33%** (paired Δ **+26.67pp**, CI [+17.65, +33.09]), precision **79.56% vs 57.83%** (Δ **+21.73pp**, CI [+12.40, +27.60]), F1 **0.7978 vs 0.5549** (Δ **+0.2429**, CI [+0.1575, +0.2953]), negative insertion **15.48% (13/84) vs 17.86% (15/84)** (Δ −2.38pp [−5.95, 0], not increased). **All 5 preregistered criteria passed (5/5)**: `multi_intent` R **76.67% vs 38.33%** (full-hit **62.5% vs 12.5%**; 3-target slot R **70.83% vs 30.56%**); single-parameter-value P **75.86% vs 44.68%** (R 91.67% vs 87.50%); cross-lingual R unchanged (77.78%) with P **70.0% vs 53.85%**; manual code-topic R **88.89% vs 83.33%** (protected). Round-3 guards held: wrong-value confirmation injection **2/24 vs 2/24**, generic controls **0/18 vs 0/18**. **Remaining limits**: ordinary hard-negative FP is still high (10/24 vs 12/24, the bulk of residual negative injections), cross-lingual CE recall itself did not improve, and multi-intent is not yet at 100% (62.5% full hit). All r1–r4 blind sets are frozen and archived. Full records: `docs/blind-recall-structural-r4-summary.md` and `docs/blind-recall-structural-r4-report.json`.
- **Fifth fresh one-shot blind confirmation: canonical sub-questions + confirmation exemption + stronger value/unit premise guard (4 of 5 preregistered criteria passed)**: Targeting round-4 residual confirmation misses and wrong/unconfigured confirmation traps, changes were iterated on development sets first (a synthetic confirmation dev set rose from 0% to 97.78% recall while passing all three preregistered acceptance checks with a narrow value-adjacent confirmation rule that leaves troubleshooting sentences filtered), then landed: a single canonical clean sub-question list from the full prompt (eliminating false groups from sliding-window fragments and background "几个/配置" phrases), wide-candidate rescue relaxation restricted to multi-query groups only (single-intent wide rules unchanged), an `adjudicateProactiveWithRerank` pair-score derivation fix, `postgres`/`PostgreSQL` alias normalization, unit-token exclusion from entity matching, enhanced `吗`/`Is` and strict-unit value-premise checks, and full-body topic dedup (`maxPairs` stays 24). Three brand-new isolated authors wrote 192 fresh cases on 12 new invented brands (144 facts + 15 long topics; max char 3-gram Jaccard 0.216 vs 1,565 prior prompts, zero pairs ≥0.4). After preregistering fixture SHA-256 (`85d6275c…5bfb`), 8 code file hashes, and 5 criteria, the model ran **once** (exit code 0; all fixture, code, and sealed r1–r4 hashes unchanged after run and after tests). Primary baseline `prev_prod` reproduces round-4 confirmed production (`prevProdProfile="pre-round5-struct"`, verified bit-identical on the 550 dev baseline at P 93.25% / R 78.33% / F1 0.8514): slot recall **79.01% vs 66.05%** (paired Δ **+12.96pp**, CI [+8.40, +17.49]), precision **87.67% vs 77.54%** (Δ **+10.13pp**, CI [+4.29, +15.61]), F1 **0.8312 vs 0.7133** (Δ **+0.1179**, CI [+0.0852, +0.1539]), and negative insertion fell from **51.19% (43/84) to 27.38% (23/84)** (Δ **−23.81pp**, CI [−33.33, −14.29]). **4 of 5 preregistered criteria passed**: `correct_value_confirmation` R **100% vs 14.29%** (P 95.45%), `long_background_single` R **96.30% vs 85.19%**, `manual_runbook` R **100% vs 100%**, wrong-value confirmation injection **1/24 vs 12/24** (forbidden **0/24 vs 12/24**), and unconfigured-value injection **0/18 vs 10/18** (forbidden **0/18 vs 8/18**). **The 1 failed criterion is reported plainly**: on this clean-clause `multi_intent` subset, recall was identical in both arms (**64.44% vs 64.44%**, Δ=0; k2 both 75.0%, k3 both 57.4%), failing the significant-gain check. Remaining limits: hard-negative FP unchanged in both arms (19/24; forbidden 16/24), cross-lingual R flat (91.67%). Larger multilingual CE candidates were also benchmarked offline without changing the default model: they failed either CPU latency budgets or cross-set false-insertion checks due to overlapping score distributions, so the current 34 MB single model was kept. All five blind sets r1–r5 are now sealed. Full archives: `docs/blind-recall-round5-summary.md`, `docs/blind-recall-round5-preregister.json`, `docs/blind-recall-round5-report.json`.
- **Gates**: `npm run eval:unified` reports metrics only; `npm run eval:unified:gate` runs `src/proactive-gate.js` and exits non-zero on failure (`--json` mode also records `report.gate`). Always-on failures (default bars of 0): episodic leak `episodicLeak > 0`, generic control FP `genericControlsFP > 0`, and cognitive-trap forbidden hits `cognitiveTrapsForbidden > 0`. Default bars: minRecall (0.50 without rerank, 0.78 with rerank; compared against case-hit ratio `proactiveHit/total` on non-unified reports and slot-micro recall on unified reports when `report.unified.micro.recall` is finite), hardNegFP ≤10% with rerank (≤18% otherwise), cross-lingual recall ≥60% in rerank mode (fails too when cross-lingual buckets are empty with total 0; non-rerank has no cross-lingual floor by default), and LOTO FP ≤12% with rerank (≤18% otherwise) unless `--skip-loto` is passed. Extra override flags: `--min-recall` / `--min-precision` / `--min-f1` (recall uses slot-micro on unified reports; precision/F1 are checked on unified.micro and fail closed with `unifiedMicro=missing` when micro is missing while either flag is explicitly supplied), `--max-cognitive-trap-fp 0` (requires zero **any** cognitive-trap injection rate, stricter than zero forbidden hits), and `--max-hard-neg-forbidden 0` (zero hard-negative forbidden hits). `npm run eval:unified:gate` passes exactly this strict set (`0.85/0.95/0.89/0/0`); **this current unified strict gate still fails** and is kept to test future improvements. The legacy 200-case `npm run verify:proactive-bench` gate remains independent and passes.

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

# 200-case strict proactive recall gate / 550-case unified report / 550-case strict target gate / digest gate
# Note: eval:unified:gate enforces strict targets and currently fails (non-zero exit code)
npm run verify:proactive-bench
npm run eval:unified
npm run eval:unified:gate
npm run verify:tool-digest

# Full pre-release verification (lint + unit tests + real-model precision gate)
npm run verify:release
```

> **Evaluation isolation & model cache**: Evaluation scripts share `src/embed-protocol.js` profiles (pooling, prefixes, normalization, and min similarity match production), create databases in temporary directories only, and refuse to place the model cache inside `~/.dsh`. Set `--cache-dir <dir>` or `DSH_EVAL_MODEL_CACHE` / `SOUL_EMBED_CACHE` to use an isolated cache, `--offline` to disable network downloads, and `--profile <keyOrModelId>` to test another model profile. `eval:l0-blind` and `eval:raw-timeline` also accept `--require-real-model` (`--require-real-bge` and `--require-onnx` remain as deprecated aliases).

## License

MIT — see [LICENSE](LICENSE).
