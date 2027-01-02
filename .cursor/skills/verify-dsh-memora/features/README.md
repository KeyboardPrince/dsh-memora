# dsh-memora verification map

This directory maps user-visible dsh-memora memory workflows to literal commands in the verify-dsh-memora harness. Read `../SKILL.md` and this index before driving; run commands from the repo root in PowerShell 7 after launching and passing `doctor`.

## Baseline preconditions

- Start an isolated instance with `node .cursor/skills/verify-dsh-memora/scripts/cli.mjs start --run-id proof-20270102-skill3` (use another fresh id for concurrent runs and substitute it consistently across every command).
- Pass `node .cursor/skills/verify-dsh-memora/scripts/cli.mjs doctor --run-id proof-20270102-skill3` with exit code `0` before driving.
- Confirm isolated `DSH_HOME` is `<os.tmpdir()>\dsh-memora-verify-runs\proof-20270102-skill3\home`, never the real `~/.dsh`.
- Session-event recipes read their JSON event array from the OS-temp fixture path stated in Preconditions; write the fixture JSON shown in that recipe to that exact path before running the command.
- Never drive an instance that was not started by this verification run.

## Driving conventions

- Treat every backticked command in `Driving it with dsh-memora-verify` as literal. Keep quoting, `--save` labels, and `$from` evidence references unchanged.
- Run commands in PowerShell 7 from the repository root using `node .cursor/skills/verify-dsh-memora/scripts/cli.mjs`.
- Model tools are driven through `tool`; the workbench panel is driven through real TCP `http` requests to `/api/dsh-mind/memory`; raw turns are ingested through real `session-event` listeners.
- Never issue SQL writes or call internal plugin setters. `db` only runs `SELECT` in read-only mode.
- A recipe that writes a fixture file in OS temp does not create or modify tracked repo files.
- Cleanup is `node .cursor/skills/verify-dsh-memora/scripts/cli.mjs stop --run-id proof-20270102-skill3`; it deletes scratch only and preserves evidence.

## Proof and skip reporting

- Capture the action (`tool`/`http`/`session-event` response), database state (`db`), and file bytes/hash (`file`) as appropriate for the mutation.
- A CLI exit code of `0` alone is not proof of domain success: check `result.ok` or `body.ok` and the stated observable rows/fields.
- Record the feature id, bullet label, literal command, exit code, and assertion outcomes for every command (including each repetition of a repeated save).
- If a precondition is unreachable on real paths, report the attempted command and unmet precondition in Gotchas; do not mark a skipped path verified through a different entry point.

## Feature entry contract

Each feature file starts with an H1 title and one user-facing paragraph. It then uses exactly four H2 sections in this order:

1. `Sub-features` lists short IDs with one line for each behavior.
2. `How to get to it (user POV)` lists every user entry point.
3. `Driving it with dsh-memora-verify` starts with `Preconditions:` and uses labeled bullets that pair each user action with an exact command and observable result.
4. `Gotchas` lists traps that can waste or invalidate a verification run.

## Features

- [Note write and search](./note-write-and-search.md) covers global `MEMORY.md` writes via model tool, readback, `mind_memory_search`, and real panel timeline search with `q`.
- [Fact retract and restore](./fact-retract-and-restore.md) covers model `retract_fact` removing Markdown + deactivating SQLite, panel `fact-restore` restoring both under the original heading, and durable receipt recovery after >50 later activity writes.
- [Raw trash and undo](./trash-and-undo.md) covers real session-event ingestion, model `trash_raw` returning an undo handle, and panel `undo-forget` clearing `deleted_at`.
- [Vector index backfill](./vector-index-backfill.md) covers embed-stub worker vector population for facts and session raws plus keyword-exact search verification.
