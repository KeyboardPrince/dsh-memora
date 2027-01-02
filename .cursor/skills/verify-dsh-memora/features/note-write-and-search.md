# Note write and search

A user can ask the model to save a durable cross-project preference into global `MEMORY.md`, read the saved Markdown back, and find it from either the model's memory search tool or the workbench timeline search box.

## Sub-features

- `note-upsert` writes or replaces one key under a named section in global `MEMORY.md` via `mind_global_note_write`.
- `note-readback` reads the saved value back through both the model note tool and the Markdown file on disk.
- `note-tool-search` finds the written fact/note through `mind_memory_search`.
- `note-panel-search` finds the written fact through the workbench timeline view using its real `q` query parameter.

## How to get to it (user POV)

- Ask the model in chat to remember a cross-project rule or preference in global memory.
- Open the workbench global memory document (`MEMORY.md`) and inspect the `## 跨项目规则` section.
- Ask the model to search memory for the saved topic, or type the keyword in the workbench global search / timeline filter (which queries `/api/dsh-mind/memory?view=timeline&q=...`).

## Driving it with dsh-memora-verify

Preconditions:

- The instance is running with run id `proof-20270102-skill3` and `doctor` exits `0` with all checks true.
- Global `MEMORY.md` initially contains its seeded template sections including `## 跨项目规则`.

- **Note write.** Ask the model to record the preference `检索信标 = CobaltRecall8123 位于北侧机柜` under `## 跨项目规则`. Run `node .cursor/skills/verify-dsh-memora/scripts/cli.mjs tool --run-id proof-20270102-skill3 --name mind_global_note_write --json '{"upsert_key":"检索信标","value":"CobaltRecall8123 位于北侧机柜","section":"## 跨项目规则","user_requested":true,"reason":"verify global note write"}' --save f1-note-write`. Exit code is `0`, HTTP status is `200`, and `result.ok` and `result.wrote` are `true`.
- **Read back file.** Inspect global `MEMORY.md` on disk. Run `node .cursor/skills/verify-dsh-memora/scripts/cli.mjs file --run-id proof-20270102-skill3 --rel mind/MEMORY.md --save f1-file-readback`. Exit code is `0`, `exists` is `true`, `sha256` is a 64-character hex digest, and saved `content` contains both `## 跨项目规则` and `CobaltRecall8123 位于北侧机柜`.
- **Read back tool.** Read global memory through the model note tool without write arguments. Run `node .cursor/skills/verify-dsh-memora/scripts/cli.mjs tool --run-id proof-20270102-skill3 --name mind_global_note_write --json '{}' --session verify-f1-read --save f1-tool-readback`. Exit code is `0` and the JSON of `result` contains `CobaltRecall8123`.
- **Search model tool.** Search memory with a short core noun as the model would. Run `node .cursor/skills/verify-dsh-memora/scripts/cli.mjs tool --run-id proof-20270102-skill3 --name mind_memory_search --json '{"query":"检索信标","scope":"all"}' --session verify-f1-search --save f1-tool-search`. Exit code is `0`, `result.ok` is `true`, and the returned `facts` or `notes` entries contain `CobaltRecall8123`.
- **Search panel timeline.** Search from the workbench timeline view, which reads query parameter `q`. Run `node .cursor/skills/verify-dsh-memora/scripts/cli.mjs http --run-id proof-20270102-skill3 --method GET --path '/api/dsh-mind/memory?view=timeline&q=CobaltRecall8123' --save f1-panel-timeline-search`. Exit code is `0`, HTTP status is `200`, `body.ok` is `true`, and `body.rows` is non-empty with at least one row containing `CobaltRecall8123`.

## Gotchas

- Model note writes that omit `user_requested: true` can be refused when auto-record is off or for guarded files; pass `user_requested: true` for user-requested writes.
- `upsert_key` must not contain `**` or a colon and `value` must be one line; otherwise the note tool rejects arguments.
- `mind_memory_search` caches identical queries per session for 30 seconds; pass a fresh `--session` value instead of reusing a session id across distinct searches.
- Do not query panel timeline without `q`: `view` defaults to the full state payload when omitted and search ignores unrecognized parameter names. The real search parameter in `src/panel.js` and `client.js` is `q`.
- Panel timeline rows use camelCase fields (`validTo`), whereas SQLite `mem_fact` uses `valid_to`; assert the right field name for each surface.
