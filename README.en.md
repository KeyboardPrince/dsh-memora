# dsh-memora

[中文](README.md) | English

A cross-session **memory and persona** plugin for DeepSeek Harness (DSH): manages your assistant's identity, principles, and long-term memory through four transparent, editable local Markdown files plus on-demand L1 topic shards, powered by CJK-aware FTS5 + local vector hybrid search, a bi-temporal fact timeline, zero-model automatic consolidation, optional Deep Dream verification, secret guardrails, and a native DSH workbench + right-sidebar inspector.

- **Transparent & Local-First**: Every persona, memory doc, and topic shard is plain Markdown stored in `~/.dsh/mind/`—**never written into your project's Git repository**.
- **Fast & Cache-Friendly**: Session-level KV-Cache prefix locking preserves prompt cache hits; dual-path CJK FTS5 + flat typed-array vector search delivers millisecond local recall; gated proactive recall injects high-confidence clues only when relevant.
- **Non-Intrusive & Safe**: Never hijacks DSH tool permissions or clutters your slash commands; keeps an always-on **secret guardrail** before any write.

> **Seamless upgrade from `dsh-mind` or v2.x**: Local data under `~/.dsh/mind/`, `mind.db`, `mind_*` model tools, and `/api/dsh-mind/memory` routes remain backward compatible. SQLite schema upgrades run automatically on first launch without touching existing data.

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
> **Optional Local Semantic Search**: Installing `@huggingface/transformers` automatically enables local `bge-small-zh-v1.5` vector recall; without it, `dsh-memora` gracefully falls back to SQLite FTS5 keyword search.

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

## Development & Verification

```bash
# Syntax, atomic writes, zh/en locale parity & DSH UI spec check
npm run lint          # or node scripts/check-syntax.mjs

# Sync client.js inline dictionaries after editing locale/zh.json or locale/en.json
npm run sync-locale   # or node scripts/sync-locale.mjs

# Run full unit & client panel test suite
npm test              # or node scripts/run-tests.mjs

# Run 5-track memory evaluation + 50-case adversarial suite + precision gate
npm run eval          # or node scripts/eval-memory.mjs
```

## License

MIT — see [LICENSE](LICENSE).
