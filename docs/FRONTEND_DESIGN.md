# dsh-memora Frontend Design Contract

> Living specification for any model or contributor editing `client.js`, `locale/*.json`, or `docs/screenshots/*`.
> Follow these rules strictly so new features preserve visual coherence, DSH host compatibility, and test parity.

## 1. Visual Direction & Core Principles

**Aesthetic**: Restrained, refined native editorial studio (Linear / Craft / Raycast feel), strictly native to DeepSeek Harness (DSH) light and dark host themes.

1. **Surface layering over border cages**: Separate regions by tonal contrast (`--soul-bg` sidebar/recessed vs `--soul-panel` reading canvas vs `--soul-layer2` modals vs `--soul-layer3` inputs) and whitespace—never wrap list rows or sections in nested card-in-card borders.
2. **Zero non-interactive badge/pill clutter**: Do not put filled blue or grey capsule boxes on static metadata (e.g., version counts `共 N 版`, recall categories `长期结论`/`专题`, or repeated project names in lists). Use typographic weight, semantic text color, and subtle `·` separators instead. Reserve bordered/filled pill shapes for interactive controls or genuine semantic status indicators.
3. **Mode-aware action restraint**:
   - Destructive controls in calm reading views use `.soul-btn.danger-quiet` (muted at rest, red tint on hover), not bright red outlines.
   - Save buttons stay quiet (`.soul-btn.small.ghost`) while clean/disabled and elevate to `.primary` only when `isDirty` is true.
4. **Direct content opening**: Every tab opens directly into live workspace content—never add marketing headers, decorative eyebrows, or synthetic status telemetry.

## 2. Theme Tokens & Semantic Colors

All CSS variables are scoped strictly to `.soul-root, .soul-insp-root` (never `:root`) and map directly to verified `--dsw-alias-*` host tokens so light/dark switching is automatic.

| Role | Text / Foreground Token | Surface / Wash Token | Usage |
| :--- | :--- | :--- | :--- |
| Primary Accent | `--soul-accent` (`--dsw-alias-state-business-primary`) | `--soul-accent-soft` (`rgba(65,118,230,.12)`) | Active indicators, focus rings, pinned stripes, switch ON track |
| Success / Added | `--soul-ok` (`--dsw-alias-state-success-primary`) | `--soul-ok-bg` (`rgba(19,121,91,.13)`) | Healthy chips, pass badges, timeline diff additions |
| Warning / Stale | `--soul-warn` (`--dsw-alias-state-warn-primary`) | `--soul-warn-bg` (`rgba(224,169,74,.14)`) | Budget warnings, stale/retired labels, search `<mark>` |
| Danger / Deleted | `--soul-danger` (`--dsw-alias-state-error-primary`) | `--soul-danger-bg` (`rgba(200,63,73,.12)`) | Error alerts, timeline diff deletions, danger hover |

**Color rules**:
- **Never** pair `--soul-ok` green text with `--soul-accent-soft` blue background—always use `--soul-ok-bg`.
- **Never** reference nonexistent legacy `--dsw-*` tokens (`--dsw-surface`, `--dsw-text`, `--dsw-border`, etc.).
- **R2 bidirectional registry**: Every color literal in `client.js` CSS must appear in `/* R2-REGISTRY-START */ ... /* R2-REGISTRY-END */`, and unused literals must be removed.
- **Switches**: `.soul-switch.on` uses `background: var(--soul-accent)` with `#ffffff` thumb for balanced contrast in both light and dark modes.

## 3. Typography, Layout & Motion

- **3-step body scale** (with safe host fallbacks):
  - Body prose: `var(--dsw-font-s-14, 400 14px/22px var(--soul-font))` (`line-height: 1.78–1.85` in reading sheets)
  - UI & list items: `var(--dsw-font-xs-13, 400 13px/20px var(--soul-font))`
  - Metadata & captions: `var(--dsw-font-xxs-12, 400 12px/16px var(--soul-font))`
  - Page/sheet headings (`<h1>`): `var(--dsw-font-l-20, 600 20px/28px var(--soul-font))`, tight tracking `-0.025em`.
- **Tabular numbers**: Apply `font-variant-numeric: tabular-nums` to counts, dates, timestamps, and character budgets.
- **Calibrated motion**: Use `--soul-motion` (`150ms`) and `--soul-ease` (`cubic-bezier(.22,1,.36,1)`). Always transition explicit properties (e.g., `background-color`, `color`, `border-color`, `transform`, `opacity`). **Never** use `transition: all`.

## 4. Per-Surface Design Rules

### Workbench Chrome
- Top bar (`48px`): Single-line tabs with rounded bottom active bar, recessed `Ctrl K` palette trigger (`.soul-cmdk-btn`), and soft-tinted status pill (`.soul-muse-status-pill`).

### Documents (`DocsView` / `DocTreeNav` / `DocEditorPane`)
- `252px` left tree on `--soul-bg`; active item uses `--soul-panel` + `--soul-elev-soft` + `2.5px` left accent pill (no harsh outer border).
- Keep topic caret/add spacing on `.soul-wb-ws-row-wrap.has-topics .soul-wb-nav-row` (first row only) so dates in `.soul-wb-nav-meta` stay vertically flush-right across all documents.
- Reading sheet: `max-width: 680px` (`1180px` in split mode). Shorten displayed file paths with `compactDisplayPath(meta.path)` while preserving the exact full path in `title`.
- Keep `.soul-welcome-banner` as a compact horizontal callout with left accent bar, stacking cleanly on mobile.

### Bi-Temporal Timeline (`TimelineView` / `TimelineWorkspace`)
- Left pane (`320px–388px`) keeps a cohesive 3-row filter header (`32px` search input, compact sliding `SegmentedControl`, `28px` harmonized dropdowns + `仅看有变更` toggle).
- Version rail: `grid-template-columns: 18px minmax(0,1fr)` with `9px` dots centered cleanly over the `1px` vertical line at `left: 4px`; active node adds a `3.5px` `--soul-accent-soft` halo.
- Diff highlights: `.soul-tl-diff-add` uses `--soul-ok` on `--soul-ok-bg`; `.soul-tl-diff-del` uses `--soul-danger` on `--soul-danger-bg` with strikethrough.

### Quotes & Engineering Digests (`RawsView` / `DigestsView`)
- **Snippet hygiene**: Always pass raw list snippets through `plainSnippetText()` before `highlightText()` so `##`, `**`, and backticks never leak into 2-line list cards. Keep full Markdown rendering in the right-hand reader.
- Flatten `.soul-digest-item` / `.soul-digest-card` into single borderless hoverable list items matching Quotes and Timeline.
- Group quote metadata (`dl.soul-raws-dl`) inside a soft recessed `--soul-bg` block below the message body.

### Settings (`SettingsView`)
- Focused `660px` column (`.soul-wb-settings-inner`) to prevent wide horizontal gaps between copy and controls.
- Indented child settings (`.soul-wb-set-subrow`) float cleanly with a `1.5px` left guide line and vertical breathing room.
- Keep `.soul-set-inline-meta` split into `.soul-set-meta-info` (left status/chips) and `.soul-set-meta-acts` (right action buttons) inside a quiet `--soul-bg` footer strip.
- Style `高级与诊断` (`.soul-set-advanced-toggle`) as a full-width subtle disclosure bar.

### Right Sidebar Inspector (`MindRightTab`)
- **Zero horizontal overflow**: Keep `overflow: hidden` on `.soul-insp-root` and `overflow-x: hidden` on `.soul-insp-scroll`; do not use negative horizontal margins on rows or buttons.
- Use borderless rounded hover rows for injected documents and recent activity rather than `.5px` dividers between every row.
- Recalled memory items use compact stacked `--soul-bg` blocks (`6px 10px` padding, 2-line clamped text), accent text category labels (no solid blue boxes), and inline actions (`opacity: 0` at rest, revealed on `:hover`/`:focus-within`, always visible when retired or under `@media(hover:none)`). Only show `.soul-insp-recall-status` when the semantic index is not ready/idle (no duplicate collapse button).
- Keep the bottom quick-note bar (`.soul-insp-quick-bar`) as a unified `36px` rounded composer with accent focus ring inside a compact `8px 12px` footer row (`.soul-insp-quick-row`) and concise placeholder copy.

## 5. Hard Technical Guardrails

1. **Strict ES5 syntax in `client.js`**: Use `var` and `function` declarations only (no `const`, `let`, arrow functions, template literals, destructuring, or spread). Only `async`/`await` is permitted beyond ES5—enforced by `test/panel-client.test.js`.
2. **DSH UI Spec (`scripts/check-ui-spec.mjs`)**:
   - Every `border-radius: 50%` or `999px` rule must pair with `corner-shape: round`.
   - No `transition: all`.
   - No `:focus { outline: none }` (except `.soul-modal:focus` and `.soul-cmdk:focus`).
   - No `z-index > 1100`.
   - No native `<select>` elements (use custom listbox dropdowns).
   - Keep `@media(hover:none)`, `@media(pointer:coarse)`, and `@media(prefers-reduced-motion:reduce)`.
   - Keep `.soul-raws-status-tabs` anchored with `right:0`.
3. **i18n parity**: Never edit inline `ZH`/`EN` in `client.js` alone. Update `locale/zh.json` and `locale/en.json` with identical keys, then run `npm run sync-locale`.

## 6. Verification Checklist (Before Finishing Any UI Change)

Run in order from the repo root (use mock/temp dirs only—never touch `~/.dsh/mind`):

1. `node scripts/check-ui-spec.mjs` — must report `0 violations`
2. `npm run lint` — syntax, locale sync, UI spec, and atomic write checks
3. `npm run sync-locale` — verify zero drift between `locale/*.json` and `client.js`
4. `npm test` — full suite must pass (`node --test test/panel-client.test.js` for fast UI iteration)
5. **Visual check**: Render and inspect both **Dark** and **Light** themes across affected views (desktop + narrow sidebar width). If layout or visuals changed noticeably, refresh `docs/screenshots/*` (keeping exact filenames referenced by `README.md`).
