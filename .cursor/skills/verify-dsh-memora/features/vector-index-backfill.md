# Vector index backfill

When facts and user conversation turns are saved on an instance whose embedder worker is available, the plugin's background vector lifecycle embeds raw rows and auxiliary fact vectors without blocking user writes, and the saved fact and raw text remain findable through `mind_memory_search`.

## Sub-features

- `backfill-seed` seeds a fact bullet via workbench `muse-save` and long user turns via real session events.
- `backfill-raw-vectors` populates `raw.embedding` for all live raw rows through the real embed worker protocol.
- `backfill-aux-vectors` populates `aux_vec` embeddings for facts and records the embed model fingerprint.
- `backfill-search` retrieves the seeded fact and raw text via `mind_memory_search`.

## How to get to it (user POV)

- Save a memory fact in the workbench global memory editor (`muse-save`) or through a model note write.
- Speak substantive messages in an agent session and finish the turn so raw memory rows are stored.
- Watch the workbench vector status become ready and search memory for the saved fact or earlier user sentence.

## Driving it with dsh-memora-verify

Preconditions:

- The instance is running with run id `proof-20270102-skill3` and `doctor` exits `0`; `SOUL_EMBED_WORKER` points to the repo's `test/fixtures/embed-stub.js`.
- Write the following exact JSON array to `C:/Users/Administrator/AppData/Local/Temp/dsh-memora-verify-fixtures/vector-events.json` before running the first command:

```json
[
  {
    "type": "user/message",
    "seq": 1,
    "time": 1798894200001,
    "data": {
      "source": { "kind": "user" },
      "content": [
        {
          "type": "text",
          "text": "我们在嵌入回填验证里记录了编号 NebulaBackfill7391，这条足够长的中文句子用于确认原话向量回填流程会处理会话原话。"
        }
      ]
    }
  },
  {
    "type": "turn/end",
    "seq": 2,
    "time": 1798894200011
  },
  {
    "type": "user/message",
    "seq": 3,
    "time": 1798894201001,
    "data": {
      "source": { "kind": "user" },
      "content": [
        {
          "type": "text",
          "text": "第二条独立会话原话用于补充嵌入覆盖样本 VegaBackfill5520，确保工作进程协议与批量嵌入写入都能被真实观察到。"
        }
      ]
    }
  },
  {
    "type": "turn/end",
    "seq": 4,
    "time": 1798894201011
  }
]
```

- **Seed fact bullet.** Save a fact under `## 配置` through the real panel `muse-save` op. Run `node .cursor/skills/verify-dsh-memora/scripts/cli.mjs http --run-id proof-20270102-skill3 --method POST --path /api/dsh-mind/memory --json '{"op":"muse-save","file":"global","content":"# 全体记忆\n\n## 配置\n- **向量标识**：云杉向量柜-704\n"}' --save f4-seed-fact`. Exit code is `0`, HTTP status is `200`, and `body.ok` is `true`.
- **Ingest vector session raws.** Feed two substantive user turns through real session-event listeners. Run `node .cursor/skills/verify-dsh-memora/scripts/cli.mjs session-event --run-id proof-20270102-skill3 --file C:/Users/Administrator/AppData/Local/Temp/dsh-memora-verify-fixtures/vector-events.json --session verify-vector-session --save f4-session-events`. Exit code is `0`, HTTP status is `200`, and `delivered` is `4` with `ok` true.
- **Warm embedder status.** Ask the panel health endpoint for current vector status so it warms the worker at its production seam. Run `node .cursor/skills/verify-dsh-memora/scripts/cli.mjs http --run-id proof-20270102-skill3 --method GET --path '/api/dsh-mind/memory?view=health' --save f4-health`. Exit code is `0`, HTTP status is `200`, and `body.ok` is `true`.
- **Wait all raw embeddings.** Poll until no live raw row lacks `embedding` and at least one row is embedded. Run `node .cursor/skills/verify-dsh-memora/scripts/cli.mjs wait-db --run-id proof-20270102-skill3 --sql "SELECT CASE WHEN (SELECT count(*) FROM raw WHERE deleted_at IS NULL AND embedding IS NULL) = 0 THEN (SELECT count(*) FROM raw WHERE deleted_at IS NULL) ELSE 0 END AS n" --min 1 --timeout-ms 20000 --save f4-wait-raw-embeddings`. Exit code is `0`, `reached` is `true`, and `n` is at least `1`.
- **Wait fact aux vectors.** Poll until fact rows have entries in `aux_vec`. Run `node .cursor/skills/verify-dsh-memora/scripts/cli.mjs wait-db --run-id proof-20270102-skill3 --sql "SELECT count(*) AS n FROM aux_vec WHERE ref_type = 'fact'" --min 1 --timeout-ms 20000 --save f4-wait-fact-aux`. Exit code is `0`, `reached` is `true`, and `n` is at least `1`.
- **Verify raw embedding counts.** Cross-check raw row totals against embedded totals via an independent `db` query. Run `node .cursor/skills/verify-dsh-memora/scripts/cli.mjs db --run-id proof-20270102-skill3 --sql "SELECT count(*) AS total, sum(CASE WHEN embedding IS NOT NULL THEN 1 ELSE 0 END) AS embedded FROM raw WHERE deleted_at IS NULL" --save f4-raw-embed-counts`. Exit code is `0` and `total` is greater than `0` and equal to `embedded`.
- **Model fingerprint recorded.** Verify the store recorded the active embedder model fingerprint after worker negotiation. Run `node .cursor/skills/verify-dsh-memora/scripts/cli.mjs db --run-id proof-20270102-skill3 --sql "SELECT key, value FROM meta WHERE key = 'embed_model_fingerprint'" --save f4-fingerprint`. Exit code is `0` and `rows` has one row whose `value` is a non-empty string.
- **Search seeded fact.** Search memory for the fact key and confirm the structured fact entry carries the seeded value. Run `node .cursor/skills/verify-dsh-memora/scripts/cli.mjs tool --run-id proof-20270102-skill3 --name mind_memory_search --json '{"query":"向量标识","scope":"all"}' --session verify-vec-fact-search --save f4-search-fact`. Exit code is `0`, `result.ok` is `true`, and `result.facts` contains `云杉向量柜-704`.
- **Search seeded raw.** Search exact keywords for the token inside the ingested user turn. Run `node .cursor/skills/verify-dsh-memora/scripts/cli.mjs tool --run-id proof-20270102-skill3 --name mind_memory_search --json '{"query":"NebulaBackfill7391","mode":"exact","scope":"all"}' --session verify-vec-raw-search --save f4-search-raw`. Exit code is `0`, `result.ok` is `true`, and at least one entry in `result.rows` contains `NebulaBackfill7391` in its text.

## Gotchas

- Deterministic stub vectors (`[text.length, 0]`) prove worker transport, batching, and database vector population only. They do NOT prove ONNX semantic similarity or ranking quality; real-model vector quality is separately gated by `npm run verify:recall-precision` and unit tests.
- When `SOUL_EMBED_WORKER` is set, plugin startup skips auto-warm (`index.js` only auto-warms when that variable is absent). Trigger a panel GET such as `?view=health` so `embeddingStatus()` calls `embedder.warm()` before expecting backfill.
- `mind_memory_search` in default `auto` mode can route short CJK queries to hybrid retrieval with many weak stub-vector hits; for seeded raw assertions use `mode: 'exact'` on a distinctive token and for facts assert against `result.facts` content rather than raw `rows`.
- Do not use `--sql` to write embeddings or update `meta`; `db` and `wait-db` reject non-`SELECT` statements and open SQLite with `{ readOnly: true }`.
- Searching identical arguments with the same `--session` within 30 seconds returns a cached duplicate response; keep the distinct `--session` values from the recipe.
