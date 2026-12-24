# dsh-memora Agent Guidelines

## Frontend Changes (`client.js`, `locale/*.json`, `docs/screenshots/*`)
- **Read [docs/FRONTEND_DESIGN.md](docs/FRONTEND_DESIGN.md) before making any UI or CSS changes.**
- Keep `client.js` in strict ES5 `var`/`function` style (only `async`/`await` allowed beyond ES5).
- Always run `node scripts/check-ui-spec.mjs`, `npm run lint`, `npm run sync-locale`, and `npm test` after frontend edits, and visually inspect both dark and light renders for notable UI changes.

## Repository Safety & Workflow
- **Never read, modify, or delete the real user data directory `~/.dsh/mind`** (`mind.db`, `panel-settings.json`, Markdown memory files). All tests, evals, and UI renders must run in temporary directories or pure mocks.
- **Do not run `git push` or publish releases** unless explicitly instructed by the user.
- Keep `locale/zh.json` and `locale/en.json` key-identical; sync inline dictionaries in `client.js` via `npm run sync-locale`.
- On Windows PowerShell 5.1, use `;` with `$LASTEXITCODE` checks instead of `&&` and use `npm.cmd` when invoking npm scripts.
