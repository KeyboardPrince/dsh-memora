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

## Release & README Sync (`README.md`, `README.en.md`, `CHANGELOG.md`)
- Before tagging any release, audit **both** `README.md` and `README.en.md` (keeping headings and structure symmetric) against `CHANGELOG.md`, `package.json` (`version`, `engines.dsh`, `files`), and actual code — never update only benchmarks/changelog while leaving architecture or feature descriptions stale:
  - **Top intro & 3-bullet pitch**: reflect current headline capabilities and local models.
  - **How It Works / 工作原理**: keep the `01–04` turn lifecycle aligned with `docs/media/architecture*.webp`, and sync Markdown/topic sharding, SQLite features, all 6 `mind_*` tool behaviors, and atomic write / guardrail rules.
  - **Interface Preview / 界面预览**: refresh affected `docs/screenshots/*` captures when visible UI changes.
  - **Installation / 安装**: sync `engines.dsh` compatibility range and local model IDs/sizes.
  - **Core Features / 核心特性**: sync both **Memory Engine** and **Native DSH UI** (including read-only health diagnostics and sidebar/workbench UX).
  - **Benchmarks & Dev Commands / 实测基准与本地开发验证**: sync benchmark tables and `npm run verify:*` gate commands.
- Store README looping animations in `docs/media/` as seamless-loop Animated WebP (<5 MB, integer frame divisor of source FPS) rather than raw `.mp4` (GitHub strips relative `<video>` and disables autoplay) or `docs/screenshots/*` (which would bloat `npm pack`).
