# Raw trash and undo

A user's real conversation turns are ingested into the local raw memory store, can be moved to the recycle bin by an explicitly authorized model call that returns an undo handle, and can be restored immediately from the workbench undo action so `deleted_at` is cleared again.

## Sub-features

- `raw-ingest-events` persists substantive user speech into `raw` through real `session/event` listeners on `turn/end`.
- `raw-trash-tool` moves a raw row to trash via `mind_memory_manage` with `trash_raw` and returns a `handle` receipt.
- `raw-undo-panel` replays `undo-forget` on the panel HTTP route to restore the soft-deleted row.

## How to get to it (user POV)

- Talk to the agent in a normal session and let the turn finish so the plugin ingests the user's message.
- Ask the model to delete a remembered utterance; it calls `mind_memory_manage` with `trash_raw`.
- In the workbench recycle bin or activity inspector, choose undo on the deletion notification (`POST /api/dsh-mind/memory` with `op: 'undo-forget'`).

## Driving it with dsh-memora-verify

Preconditions:

- The instance is running with run id `proof-20270102-skill3` and `doctor` exits `0`.
- Write the following exact JSON array to `C:/Users/Administrator/AppData/Local/Temp/dsh-memora-verify-fixtures/trash-events.json` before running the first command (it contains a substantive user sentence well over 30 characters plus assistant context and `turn/end`):

```json
[
  {
    "type": "user/message",
    "seq": 1,
    "time": 1798894100001,
    "data": {
      "source": { "kind": "user" },
      "content": [
        {
          "type": "text",
          "text": "请长期记住这次回收站验证编号 TrashToken7719，它用于确认原话移入回收站后还能通过撤销凭证完整恢复。"
        }
      ]
    }
  },
  {
    "type": "assistant/message",
    "seq": 2,
    "time": 1798894100011,
    "data": {
      "message": {
        "content": [{ "type": "text", "text": "好的，我已经记下这个验证编号。" }]
      }
    }
  },
  {
    "type": "turn/end",
    "seq": 3,
    "time": 1798894100021
  }
]
```

- **Ingest session events.** Feed the turn through the real captured `session/event` listeners. Run `node .cursor/skills/verify-dsh-memora/scripts/cli.mjs session-event --run-id proof-20270102-skill3 --file C:/Users/Administrator/AppData/Local/Temp/dsh-memora-verify-fixtures/trash-events.json --session verify-trash-session --save f3-session-events`. Exit code is `0`, HTTP status is `200`, and `delivered` is `3` with `ok` true.
- **Find raw before trash.** Confirm the real ingestion pipeline persisted a live raw row and get its id. Run `node .cursor/skills/verify-dsh-memora/scripts/cli.mjs db --run-id proof-20270102-skill3 --sql "SELECT id, deleted_at FROM raw WHERE text LIKE '%TrashToken7719%'" --save f3-raw-before`. Exit code is `0` and `rows` contains exactly one row with `deleted_at` null.
- **Select raw id.** Save the id for exact targeting in `trash_raw`. Run `node .cursor/skills/verify-dsh-memora/scripts/cli.mjs db --run-id proof-20270102-skill3 --sql "SELECT id FROM raw WHERE text LIKE '%TrashToken7719%' AND deleted_at IS NULL" --save f3-raw-id`. Exit code is `0` and `rows[0].id` is a non-empty string.
- **Trash via model tool.** Call `mind_memory_manage` with `trash_raw` and explicit user authorization. Run `node .cursor/skills/verify-dsh-memora/scripts/cli.mjs tool --run-id proof-20270102-skill3 --name mind_memory_manage --json '{"action":"trash_raw","ids":[{"$from":"f3-raw-id","path":"rows.0.id"}],"user_requested":true,"reason":"verify raw trash and undo"}' --save f3-trash-tool`. Exit code is `0`, `result.ok` is `true`, `result.affected` is `1`, and `result.handle` is a non-empty string.
- **Verify deleted_at set.** Read the raw row back from SQLite after trashing. Run `node .cursor/skills/verify-dsh-memora/scripts/cli.mjs db --run-id proof-20270102-skill3 --sql "SELECT id, deleted_at FROM raw WHERE text LIKE '%TrashToken7719%'" --save f3-raw-trashed`. Exit code is `0` and the row matching the saved id has a non-null `deleted_at`.
- **Undo via panel HTTP.** Undo the deletion on the workbench panel using the exact returned handle. Run `node .cursor/skills/verify-dsh-memora/scripts/cli.mjs http --run-id proof-20270102-skill3 --method POST --path /api/dsh-mind/memory --json '{"op":"undo-forget","handle":{"$from":"f3-trash-tool","path":"response.result.handle"}}' --save f3-undo-forget`. Exit code is `0`, HTTP status is `200`, and `body.ok` and `body.undo.complete` are both `true`.
- **Verify deleted_at cleared.** Re-read the raw row from SQLite after undo. Run `node .cursor/skills/verify-dsh-memora/scripts/cli.mjs db --run-id proof-20270102-skill3 --sql "SELECT id, deleted_at FROM raw WHERE text LIKE '%TrashToken7719%'" --save f3-raw-restored`. Exit code is `0` and every returned row (including the original id) has `deleted_at` equal to null.

## Gotchas

- Ingestion happens on `turn/end`, not on `user/message` alone. Omitting the `turn/end` event leaves the user text buffered in memory with zero `raw` rows.
- Short acknowledgements or noise-like sentences can be dropped by the noise filter; use a substantive sentence well over 30 characters that includes a distinctive token.
- The undo credential for a single trashed raw row is top-level `result.handle` in the model tool result (multi-id results expose `result.handles` / `result.undo.handles` instead, and a single `undo-forget` call expects one string `handle`).
- Do not trash via panel `forget-raw` when testing model tool behavior; that calls the same store receipt path but bypasses the model `mind_memory_manage` gate under test.
- `trash_raw` sets `deleted_at`; query `raw` directly with SQLite because default active-only panel lists intentionally hide deleted rows.
