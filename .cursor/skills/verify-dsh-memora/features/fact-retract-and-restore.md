# Fact retract and restore

A user can retract an outdated fact conclusion so it disappears from global `MEMORY.md` and becomes inactive on the fact timeline, then restore it from the workbench back to its original section — even after many newer activity entries have pushed the original retract entry out of the recent-activity ring.

## Sub-features

- `fact-seed-panel` saves global `MEMORY.md` through the workbench `muse-save` op and synchronizes `mem_fact` rows.
- `fact-model-retract` retracts an active fact through model tool `mind_memory_manage` and removes its Markdown bullet.
- `fact-panel-restore` restores the fact (`valid_to` back to NULL) and replays its Markdown removal receipt under the original heading.
- `fact-restore-after-ring` recovers a retracted fact from its durable SQLite undo receipt after more than 50 subsequent `muse-save` activity entries.

## How to get to it (user POV)

- Ask the model to mark a memory conclusion outdated (`mind_memory_manage` with `retract_fact`).
- Edit global memory in the workbench editor and save (`POST /api/dsh-mind/memory` with `op: 'muse-save'`).
- Open the workbench timeline/fact history view and choose the restore action on a superseded or retracted fact (`op: 'fact-restore'`).

## Driving it with dsh-memora-verify

Preconditions:

- The instance is running with run id `proof-20270102-skill3` and `doctor` exits `0`.
- Fact lookup uses `predicate` (the bold key in `- **key**：value`); in this parser `subject` is the section heading (`配置`), not the bullet key.

- **Seed bullets.** Save global `MEMORY.md` from the workbench with two facts under `## 配置` and a following section. Run `node .cursor/skills/verify-dsh-memora/scripts/cli.mjs http --run-id proof-20270102-skill3 --method POST --path /api/dsh-mind/memory --json '{"op":"muse-save","file":"global","content":"# 全体记忆\n\n## 配置\n- **模型端口**：4317\n- **缓存后端**：redis-7\n\n## 尾部\n- 保留项：不动\n"}' --save f2-seed`. Exit code is `0`, HTTP status is `200`, and `body.ok` is `true`.
- **Find port fact.** Query `mem_fact` for the seeded fact row. Run `node .cursor/skills/verify-dsh-memora/scripts/cli.mjs db --run-id proof-20270102-skill3 --sql "SELECT id, subject, predicate, object, valid_to FROM mem_fact WHERE predicate = '模型端口'" --save f2-port-facts`. Exit code is `0` and `rows` has exactly one row with `object` `4317` and `valid_to` null.
- **Port fact id.** Select just the active id for evidence chaining. Run `node .cursor/skills/verify-dsh-memora/scripts/cli.mjs db --run-id proof-20270102-skill3 --sql "SELECT id FROM mem_fact WHERE predicate = '模型端口' AND valid_to IS NULL" --save f2-port-id`. Exit code is `0` and `rows[0].id` is a non-empty string.
- **Model retract port.** Ask the model tool to retract that fact id. Run `node .cursor/skills/verify-dsh-memora/scripts/cli.mjs tool --run-id proof-20270102-skill3 --name mind_memory_manage --json '{"action":"retract_fact","ids":[{"$from":"f2-port-id","path":"rows.0.id"}],"user_requested":true,"reason":"verify model fact retract"}' --save f2-retract-port`. Exit code is `0`, bridge status is `200`, and `result.ok` is `true` with `result.affected` equal to `1`.
- **Verify port inactive.** Re-read the fact timeline row in SQLite. Run `node .cursor/skills/verify-dsh-memora/scripts/cli.mjs db --run-id proof-20270102-skill3 --sql "SELECT id, valid_to FROM mem_fact WHERE predicate = '模型端口'" --save f2-port-inactive`. Exit code is `0` and the row's `valid_to` is non-null.
- **Verify port bullet removed.** Check global `MEMORY.md` content. Run `node .cursor/skills/verify-dsh-memora/scripts/cli.mjs file --run-id proof-20270102-skill3 --rel mind/MEMORY.md --save f2-file-after-retract`. Exit code is `0` and saved `content` no longer contains `- **模型端口**：4317` while still containing `- **缓存后端**：redis-7`.
- **Panel restore port.** Restore the retracted fact through the real workbench HTTP op. Run `node .cursor/skills/verify-dsh-memora/scripts/cli.mjs http --run-id proof-20270102-skill3 --method POST --path /api/dsh-mind/memory --json '{"op":"fact-restore","id":{"$from":"f2-port-id","path":"rows.0.id"},"restoreDocs":true}' --save f2-restore-port`. Exit code is `0`, HTTP status is `200`, and `body.ok` and `body.docRestored` are both `true`.
- **Verify port active again.** Check the fact row is active in SQLite. Run `node .cursor/skills/verify-dsh-memora/scripts/cli.mjs db --run-id proof-20270102-skill3 --sql "SELECT id, valid_to FROM mem_fact WHERE predicate = '模型端口'" --save f2-port-active`. Exit code is `0` and `valid_to` is null.
- **Verify port bullet position.** Verify the original bullet is back under its original `## 配置` heading. Run `node .cursor/skills/verify-dsh-memora/scripts/cli.mjs file --run-id proof-20270102-skill3 --rel mind/MEMORY.md --save f2-file-after-restore`. Exit code is `0` and saved `content` contains `- **模型端口**：4317` exactly once, after `## 配置` and before `## 尾部`.
- **Find cache fact id.** Select the second seeded fact id for the eviction journey. Run `node .cursor/skills/verify-dsh-memora/scripts/cli.mjs db --run-id proof-20270102-skill3 --sql "SELECT id FROM mem_fact WHERE predicate = '缓存后端' AND valid_to IS NULL" --save f2-cache-id`. Exit code is `0` and `rows[0].id` is non-empty.
- **Retract cache bullet.** Retract the second bullet through the workbench `fact-retract` op so a `fact_retract` activity row is recorded. Run `node .cursor/skills/verify-dsh-memora/scripts/cli.mjs http --run-id proof-20270102-skill3 --method POST --path /api/dsh-mind/memory --json '{"op":"fact-retract","id":{"$from":"f2-cache-id","path":"rows.0.id"},"syncDocs":true}' --save f2-retract-cache`. Exit code is `0`, `body.ok` is `true`, and `body.docSynced` is `true`.
- **Baseline activity ids.** Read current activity ring count and maximum id before pushing new activity. Run `node .cursor/skills/verify-dsh-memora/scripts/cli.mjs db --run-id proof-20270102-skill3 --sql "SELECT count(*) AS n, max(id) AS maxId FROM activity" --save f2-activity-before`. Exit code is `0` and `rows[0].maxId` is a positive integer.
- **Push 60 filler saves.** Push more than 50 later real panel activity rows by saving a valid global document that omits the retracted cache bullet; run this exact command sixty separate times. Run `node .cursor/skills/verify-dsh-memora/scripts/cli.mjs http --run-id proof-20270102-skill3 --method POST --path /api/dsh-mind/memory --json '{"op":"muse-save","file":"global","content":"# 全体记忆\n\n## 配置\n- **模型端口**：4317\n\n## 尾部\n- 保留项：不动\n"}' --save f2-filler-save`. Every one of the 60 invocations exits `0` with HTTP `200` and `body.ok === true`, overwriting `f2-filler-save.json` on each save.
- **Activity ring count.** Check activity `count(*)`, minimum id, and maximum id after the 60 saves. Run `node .cursor/skills/verify-dsh-memora/scripts/cli.mjs db --run-id proof-20270102-skill3 --sql "SELECT count(*) AS n, min(id) AS minId, max(id) AS maxId FROM activity" --save f2-activity-after`. Exit code is `0`; `n` is `50` (the production ring cap), while `maxId` exceeds the baseline `maxId` by at least 60 (the surviving 50 ring rows are consecutive, so their own id span is 50 rather than >50).
- **Legacy retract activity evicted.** Confirm the earlier `fact_retract` activity row was pushed out of the capped activity table. Run `node .cursor/skills/verify-dsh-memora/scripts/cli.mjs db --run-id proof-20270102-skill3 --sql "SELECT count(*) AS n FROM activity WHERE kind = 'fact_retract'" --save f2-fact-retract-activity`. Exit code is `0` and `rows[0].n` is `0`.
- **Restore cache after eviction.** Restore the second fact from the workbench after its activity row is gone. Run `node .cursor/skills/verify-dsh-memora/scripts/cli.mjs http --run-id proof-20270102-skill3 --method POST --path /api/dsh-mind/memory --json '{"op":"fact-restore","id":{"$from":"f2-cache-id","path":"rows.0.id"},"restoreDocs":true}' --save f2-restore-cache`. Exit code is `0`, HTTP status is `200`, and `body.ok` and `body.docRestored` are `true`.
- **Verify cache fact active.** Check the second fact is active again in SQLite. Run `node .cursor/skills/verify-dsh-memora/scripts/cli.mjs db --run-id proof-20270102-skill3 --sql "SELECT id, valid_to FROM mem_fact WHERE predicate = '缓存后端'" --save f2-cache-active`. Exit code is `0` and `valid_to` is null.
- **Verify cache bullet restored.** Check the second bullet returns under `## 配置` without losing other content. Run `node .cursor/skills/verify-dsh-memora/scripts/cli.mjs file --run-id proof-20270102-skill3 --rel mind/MEMORY.md --save f2-file-final`. Exit code is `0` and saved `content` has `- **缓存后端**：redis-7` exactly once between `## 配置` and `## 尾部` and still contains `- **模型端口**：4317`.

## Gotchas

- `src/store.js` sets `ACTIVITY_MAX_ROWS = 50` and `recordActivity` deletes older rows beyond the newest 50 on every insert. Consequently `SELECT count(*) FROM activity` physically caps at `50` and can never return `> 50`; verify that more than 50 real activity rows were inserted via 60 exit-0 HTTP `muse-save` responses, the `max(id)` delta, and eviction of the prior `fact_retract` activity row (`count = 0`), not via `count(*) > 50`.
- `muse-save` replaces the whole global `MEMORY.md` file; include all content you want to keep or it will be removed from the document and synchronized from `mem_fact`.
- In Markdown bullets like `- **模型端口**：4317` under `## 配置`, the synced `mem_fact.subject` is `配置` and `mem_fact.predicate` is `模型端口`. Filtering `WHERE subject = '模型端口'` returns zero rows.
- Model `retract_fact` without `user_requested: true` (and without valid conflict-retract fields) returns `ok: false` with code `user_requested_required`.
- Do not read the restore fact id from a later `muse-save` that already changed the object value; keep the original fact id in its saved `--save` label and pass it via `$from`.
