---
name: verify-dsh-memora
description: Verify the dsh-memora Cordis plugin through its six real model tools and workbench HTTP panel route in an isolated DSH_HOME. Use when proving memory note writes, search, fact retract/restore, raw trash/undo, or vector backfill behavior without touching real user memory or installing into a desktop profile.
---

# Verify dsh-memora

dsh-memora is a Cordis/DSH plugin, not a standalone server. This skill boots the plugin's real `apply(ctx, {})` inside a child Node process with a simulated Cordis context, a disposable `DSH_HOME` under the OS temp directory, and the repo's deterministic embedder worker fixture, then exposes the real registered model tools and real workbench HTTP handler over loopback TCP. Run all commands below from the repository root on Windows PowerShell 7 (`pwsh`).

The scripts resolve the repo root by walking up from their own file location until they find `package.json` with `"name": "dsh-memora"`. When running a staged or mirrored copy outside the repo tree, set `DSH_MEMORA_REPO_ROOT` to the repository root (for example `$env:DSH_MEMORA_REPO_ROOT = 'C:/Users/Administrator/Desktop/plugin/dsh-memora'`).

## Launch

Start a fresh isolated instance with a run id matching `/^[A-Za-z0-9_-]{1,64}$/`. Use a new run id for each proof run:

```powershell
node .cursor/skills/verify-dsh-memora/scripts/cli.mjs start --run-id proof-20270102-skill3
```

`start` creates `<os.tmpdir()>\dsh-memora-verify-runs\<runId>\home` as the isolated `DSH_HOME` (never `~/.dsh`), spawns a detached `node server.mjs --run-id <id> --home <abs>` child with stdout/stderr appended to `<evidenceDir>\server.log`, and polls `ready.json` every 150 ms up to 30 s. Before writing `ready.json` and printing `READY <baseUrl>`, the child sets `DSH_HOME` and `SOUL_EMBED_WORKER` to the absolute `test/fixtures/embed-stub.js` path, imports and runs real `apply(fakeCtx, {})`, starts a `node:http` server on `127.0.0.1` port `0`, and performs a real TCP `GET /api/dsh-mind/memory` that runs SQLite schema creation/migrations, opens `mind.db`, and seeds the Markdown templates (`MEMORY.md`, `IDENTITY.md`, `SOUL.md`, topics) from an empty data dir.

If that run id is already running, `start` refuses and exits `1` without killing it. On launch failure it kills its own child and removes only the scratch directory. On success it writes `launch.json` (`pid`, `port`, `baseUrl`, `scratchDir`, `homeDir`, `evidenceDir`) and prints it as JSON. Every command appends a line to `transcript.jsonl` in the run's evidence directory.

## Doctor

Always run `doctor` after `start` and before driving, and re-run it whenever behavior looks off:

```powershell
node .cursor/skills/verify-dsh-memora/scripts/cli.mjs doctor --run-id proof-20270102-skill3
```

`doctor` is read-only with respect to scratch and user data. It checks: `/__verify/info` responds with `ok: true`; live `info.pid` equals `ready.json` `pid`; `info.dshHome` resolves to this run's isolated `<scratch>\home` and never overlaps real `~/.dsh`; plugin version matches `package.json`; all six `mind_*` tools (`mind_project_note_write`, `mind_global_note_write`, `mind_identity_write`, `mind_soul_write`, `mind_memory_search`, `mind_memory_manage`) are registered; `PANEL_ROUTE` (`/api/dsh-mind/memory`) is registered; and a real TCP `GET` on `PANEL_ROUTE` returns HTTP 200. It saves `doctor.json` and exits `0` only when every check passes, otherwise `1`.

## Drive

Drive only real user surfaces; never write SQL, call internal setters, or fake domain logic in the harness:

- **Model tools**: `tool` calls the real `def.execute(args, { agent: { session: { id, header: {} } } })` captured from `ctx.tools.register` (including the plugin's real memory-enabled and write gates). It exits `0` on bridge HTTP 200 (inspect `result.ok` for domain success) and `1` otherwise.
- **Workbench HTTP panel**: `http` makes a real TCP request to `baseUrl + --path`; the child converts it to a real `Request` and calls the real route's `routeSpec.fetch(request)` and returns its real status, headers, and body. `http` refuses any `--path` starting with `/__verify/` so panel proofs never hit harness bridge endpoints. It exits `0` whenever an HTTP response arrives (check `status` and `body.ok` for domain success).
- **Session events**: `session-event --file <jsonArrayPath>` posts a JSON array of real session event objects (`user/message`, `assistant/message`, `turn/end`) to `/__verify/session-event`, which invokes the captured `session/event` listeners with the exact `{ session, event }` object shape used by `test/plugin.test.js`. Raw rows are persisted by the real ingestion pipeline on `turn/end`.
- **Evidence chaining without placeholders**: to keep recipes literal and free of shell-quoting tricks, values inside `tool --json` and `http --json`/`--file` may contain `{"$from":"<savedLabel>","path":"dot.path"}`. Before sending the request, the CLI reads `<evidenceDir>/<savedLabel>.json` and substitutes the referenced JSON value. Labels match `/^[A-Za-z0-9_-]+$/`; missing paths fail before any request is sent. Saved paths are documented in Helpers.
- **Independent state proof**: pair every mutation with a second read-only view — `db` (read-only `SELECT` via `node:sqlite` opened with `{ readOnly: true }`), `file` (bytes + SHA-256), `mind_memory_search`, or a panel GET. Capture action + response + DB rows + file hash/content together with `--save <label>`.
- **Mocks only at pre-existing seams**: the simulated Cordis context captures real registrations and disposers; the embed worker is substituted at `SOUL_EMBED_WORKER`, which production `createEmbedder` already supports. No store, lifecycle, tool, or panel handler code is mocked or bypassed.

### Stand-ins versus running inside the real DSH desktop app

This skill proves plugin behavior inside a harness process, which is not identical to running inside the installed DSH desktop host. The differences (and therefore what remains unproven here until a desktop run) are:

1. **Simulated Cordis host context**: `apply(ctx, {})` and the store, lifecycle, tool definitions, and `PANEL_ROUTE` `fetch` handler are real; the surrounding Cordis container (`ctx.inject` scope, `ctx.systemPrompt.section`, `ctx.tools.register`, `ctx.on`) is a recording fake modeled on `test/plugin.test.js`. Real DSH service injection ordering, host permission middleware, and Cordis teardown semantics are not exercised.
2. **Deterministic embed worker instead of ONNX**: `SOUL_EMBED_WORKER` points to `test/fixtures/embed-stub.js`, which speaks the real worker protocol but returns tiny deterministic length-based vectors (`[text.length, 0]`). This proves worker handshake, batching, fingerprint write, and vector column/`aux_vec` population — NOT ONNX semantic embedding quality. Real semantic vector quality is covered separately by the repo's unit suite and real-model gate (`npm run verify:recall-precision`).
3. **No LLM judge or tool-calling model**: no model chooses which tools to call, judges answers, or runs Deep Dream consolidation. Tool calls and panel ops are issued directly by this harness; LLM-driven extraction or dream behavior is not proven.
4. **No browser DOM clicks**: the workbench UI is exercised through its real HTTP handler over TCP. Browser rendering, React/DOM state, `client.js` event handlers, and desktop chrome clicks are not exercised here.

## Evidence

Evidence root is `process.env.DSH_MEMORA_VERIFY_EVIDENCE` when set, otherwise `path.join(os.tmpdir(), 'dsh-memora-verify-evidence')`. On this Windows machine the default per-run directory is:

`C:\Users\Administrator\AppData\Local\Temp\dsh-memora-verify-evidence\<runId>\`

Scratch and evidence never overlap. Scratch lives under `<os.tmpdir()>\dsh-memora-verify-runs\<runId>\` (with plugin data under its `home\mind\` subdirectory: `mind.db`, `MEMORY.md`, `topics\`, `panel-settings.json`), so `--rel mind/MEMORY.md` is the global Markdown document relative to `DSH_HOME` and `db` queries `<homeDir>\mind\mind.db`.

Every run preserves:

- `transcript.jsonl`: one JSON line per CLI invocation (command, full argv, exit code, compact summary).
- `server.log`: child stdout/stderr, including `READY <baseUrl>` and plugin warnings.
- `launch.json`, `doctor.json`, and `cleanup.json`: mandatory lifecycle snapshots.
- `<label>.json` files written by `--save <label>` containing both the request (or SQL/relative path) and the full response/rows/file content. Stdout is intentionally compact for some commands (for example `file` prints only `preview`); read the saved `<label>.json` for full text.
- Runner-produced summaries such as `feature-run-results.json` or `PROOF-SUMMARY.json` when a proof script writes them.

## Cleanup

Stop and clean the run with the documented `stop` command:

```powershell
node .cursor/skills/verify-dsh-memora/scripts/cli.mjs stop --run-id proof-20270102-skill3
```

`stop` never kills by image or process name (`taskkill /IM`, `Get-Process node | Stop-Process`, etc. are forbidden). It reads `ready.json`, fetches live `/__verify/info`, and only if the live `pid` equals `ready.pid` and live `dshHome` equals the expected isolated home does it call `process.kill(ready.pid, 'SIGTERM')` and poll until the PID is gone (up to 8 s). If the PID is already gone, it skips killing; if a live PID cannot be verified, it refuses to kill and exits `1`.

After the process is gone, `stop` deletes ONLY `<scratchRoot>\<runId>` after verifying its parent is the scratch root and its basename equals `runId`. It never deletes `evidenceDir`. It writes `cleanup.json` with `ok`, `scratchExistedAfter` (`false`), and `evidencePreserved` (`true`) and exits `0` on success. After `stop`, re-check that `<scratchRoot>\<runId>` is absent and `launch.json`, `doctor.json`, saved artifacts, `transcript.jsonl`, and non-empty `server.log` are still present. On POSIX-like signal hosts the child handles `SIGTERM`/`SIGINT` by running captured Cordis disposers best-effort and closing its HTTP server and store before exiting; on Windows, `process.kill` terminates the child process directly.

## Helpers

All helpers are Node ES modules using Node built-ins only (`node >= 22`). Paths resolve relative to each script's own location, not the current working directory.

- `node .cursor/skills/verify-dsh-memora/scripts/cli.mjs start --run-id <id>`
  - No required extra flags. Creates isolated scratch/home/evidence directories and writes `launch.json`. Optional `--save <label>` also writes `<evidenceDir>/<label>.json`. Exit `0` on ready, `1` on failure/already running.
- `node .cursor/skills/verify-dsh-memora/scripts/cli.mjs doctor --run-id <id>`
  - Writes `doctor.json`. Stdout and saved object: `{ ok, checks, readyPid, baseUrl, expectedHome, expectedVersion, panelStatus, panelBodyOk, info }`. Exit `0` iff `ok === true`.
- `node .cursor/skills/verify-dsh-memora/scripts/cli.mjs tool --run-id <id> --name <toolName> [--json '<jsonObject>'|--file <jsonFilePath>] [--session <sessionId>] [--save <label>]`
  - `--json` and `--file` are mutually exclusive; default args are `{}`. Optional `--session` defaults to `verify-session` (use a distinct session id per search to avoid the 30-second identical-search cache). Stdout: `{ status, ok, result, ... }` where `status` is bridge HTTP status and `result` is the raw tool return value. Saved `--save` shape: `{ command: 'tool', request, status, response: { ok, result } }`. Exit `0` iff bridge HTTP status is 200.
- `node .cursor/skills/verify-dsh-memora/scripts/cli.mjs http --run-id <id> --method <GET|POST> --path '<pathWithQuery>' [--json '<jsonObject>'|--file <jsonFilePath>] [--save <label>]`
  - `--path` must start with `/` and must not start with `/__verify/`. Quote `--path` in PowerShell when it contains `&` or `?`. Stdout: `{ status, body }` (`body` is parsed JSON or text). Saved `--save` shape: `{ command: 'http', request: { method, path, body }, status, body }`. Exit `0` when an HTTP response was received, `1` on harness/network error.
- `node .cursor/skills/verify-dsh-memora/scripts/cli.mjs db --run-id <id> --sql "<SELECT ...>" [--save <label>]`
  - SQL must start with `SELECT` (case-insensitive) and contain no internal semicolons (one trailing `;` is tolerated). Runs via `DatabaseSync(..., { readOnly: true })` on `<home>/mind/mind.db` and closes immediately. Stdout: `{ ok: true, rows }`; saved `--save` shape: `{ sql, rows }`. Column names are SQLite column names (`mem_fact.valid_to`, `raw.deleted_at`, etc.). Exit `0` on success, `1` on rejected SQL or query error.
- `node .cursor/skills/verify-dsh-memora/scripts/cli.mjs file --run-id <id> --rel <relPathUnderHome> [--save <label>]`
  - Resolves `--rel` strictly inside `DSH_HOME` (rejects `..` escapes and symlinks escaping home). Stdout summary: `{ exists, sha256, chars, preview }` (`sha256` is of raw file bytes or `null` when absent; `preview` is first 300 chars). Saved `--save` shape adds full `content` (or `null`). Exit `0` on successful read/check.
- `node .cursor/skills/verify-dsh-memora/scripts/cli.mjs session-event --run-id <id> --file <jsonArrayPath> [--session <sessionId>] [--save <label>]`
  - File must contain a JSON array of event objects. Posts to bridge `/__verify/session-event` and invokes real `session/event` listeners with `{ session, event }`. Stdout: `{ status, ok, delivered, listenerCount }`. Saved `--save` shape: `{ sessionId, eventCount, status, response }`. Exit `0` iff HTTP status is 200.
- `node .cursor/skills/verify-dsh-memora/scripts/cli.mjs wait-db --run-id <id> --sql "<SELECT count(*) AS n ...>" --min <n> [--timeout-ms 20000] [--save <label>]`
  - Runs the same read-only SELECT validation every 200 ms until `Number(rows[0].n) >= min` or timeout. Stdout: `{ ok: reached, reached, n, rows: finalRows, attempts: <count> }`. Saved `--save` shape: `{ sql, min, timeoutMs, reached, attempts: <count>, finalRows, attemptLog }`. Exit `0` iff `reached === true`, otherwise `1`.
- `node .cursor/skills/verify-dsh-memora/scripts/cli.mjs stop --run-id <id>`
  - Verified PID kill and scratch-only cleanup as described in Cleanup. Writes `cleanup.json`; stdout: `{ ok, runId, killed, alreadyStopped, processGone, scratchExistedAfter, evidencePreserved, evidenceDir }`. Exit `0` iff `ok === true`.

Supporting scripts (not driven directly for normal proofs):

- `scripts/server.mjs`: internal child entry started by `start` as `node server.mjs --run-id <id> --home <abs>`. Refuses non-absolute `--home`, any `--home` not strictly under `os.tmpdir()`, any `--home` overlapping real `~/.dsh`, and any `--home` outside the run scratch dir. Never run it by hand without those guards.
- `scripts/lib.mjs`: shared pure helper module imported by `cli.mjs` and `server.mjs` (run id/label validation, repo root resolution, safe scratch removal, read-only SQL execution, evidence `$from` resolution, argv parsing). It registers no server endpoints by itself.

### Feature recipes

Maintained feature journeys and their literal commands live in [`features/README.md`](./features/README.md) and the four linked feature files. Drive each feature from its documented commands, capture `--save` labels, and never weaken an assertion to hide a failed precondition.
