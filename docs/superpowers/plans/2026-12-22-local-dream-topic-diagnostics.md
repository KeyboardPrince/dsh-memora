# Local Dream Topic Diagnostics Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add read-only topic diagnostics to Local Dream and expose them in the workbench health section.

**Architecture:** Put link parsing in `src/muse-files.js`, pure topic analysis in a new `src/topic-health.js`, and filesystem/store orchestration in `computeHealthReminders()`. The panel forwards diagnostics unchanged, and the client renders them as read-only health information.

**Tech Stack:** Node.js 22, native `node:test`, SQLite-backed existing store APIs, existing Markdown helpers, existing vanilla-client module loader.

**Spec:** Inline in this document (`Scope Contract`, `Definitions`, and `Read-only Contract` below).

## Scope Contract

Add read-only topic diagnostics so Local Dream can show broken topic links, old unused topics, likely topic fragmentation, and oversized or internally duplicated topic files without calling a model or modifying user data.

Non-goals:

- No automatic link repair, topic merge, deletion, or rewriting.
- No LLM call, Dream Packet, model selection, or proposal pipeline.
- No database schema change or migration.
- No changes to proactive recall behavior.

## Definitions

- Broken topic link: a Markdown link in global or workspace `MEMORY.md` or a non-archival `topics/*.md` file whose target is `topics/<slug>.md` or `./topics/<slug>.md`, with an optional `#fragment`, and whose target topic file does not exist in the same scope. The `.md` suffix is optional only when the target slug contains no dot. Query strings and image links are not topic links. Archival topics are skipped as link-scanning sources, but they remain valid existing-link targets.
- Orphan topic: a non-archival topic that satisfies all three conditions:
  1. The same-scope `MEMORY.md` body has no explicit link to that topic.
  2. The topic file is at least 7 days old.
  3. The topic has zero recorded topic-heat hits in the last 30 days.
  When topic heat is unavailable, orphan detection is skipped rather than guessed. Global heat lookup checks compatible historical prefixes `person`, empty string, and `global`, and checks both the raw topic name and its slug.
- Workspace diagnostics include workspaces that contain `topics/*.md` even when their root `MEMORY.md` does not exist.
- Similar topics: two non-archival topics in the same scope whose normalized names are equal, or whose normalized names have character-bigram Jaccard similarity of at least 0.6. Names are lowercased and separators such as whitespace, `-`, and `_` are removed. Names with fewer than two distinct bigrams are not compared after exact normalized-name equality fails.
- Bloated topic: a non-archival topic containing more than 8,000 effective characters, or containing at least one exact duplicate bullet block within the same section. Duplicate blocks mean two or more non-pointer bullet blocks in the same section whose trimmed block text is identical after HTML comments are removed.

## Read-only Contract

`computeHealthReminders()` must not write Markdown, mutate SQLite, or create new budget reminders while computing these diagnostics. Existing reminder, metric, and diagnostic fields remain backward compatible.

## Presentation

The workbench Settings > Advanced & Diagnostics > Health check area shows only the four topic diagnostic kinds. Other health diagnostics are not shown under the topic heading. It provides no repair actions in this phase.

## Global Constraints

- Add no dependencies.
- Keep `computeHealthReminders()` strictly read-only.
- Keep existing `reminders`, `metrics`, and `diagnostics` fields backward compatible.
- All new diagnostics use `severity: 'info'`.
- Skip archival topics for link-source, orphan, similarity, and bloat diagnostics.
- Global topic-heat lookup checks `person`, empty string, and `global` prefixes with both raw and slug topic names; workspace keys use `<scopeKey>`.
- Use constants: orphan cooldown 7 days, heat window 30 days, similarity threshold 0.6, topic bloat limit 8,000 effective characters.
- Do not add automatic repair actions.
- Run `node scripts/sync-locale.mjs` after locale edits.

## Review Focus

- Topic-like text inside fenced code, inline code, or HTML comments is not treated as a real topic link.
- Relative links, URL-encoded Chinese slugs, query strings, fragments, image links, and dot-containing non-Markdown targets are classified predictably.
- New topics, archival topics, linked topics, and topics with recent heat do not become false orphan warnings.
- Global `person:` heat keys and workspace `scopeKey:` heat keys are read consistently.
- Diagnostics never change Markdown contents or mtimes, SQLite records, or budget reminders.
- Similar-topic matching uses normalized topic names only, so shared generic headings do not create false positives.

---

### Task 1: Extract Real Topic Links From Markdown

**Files:**
- Modify: `src/muse-files.js`
- Test: `test/muse-files.test.js`

**Interfaces:**
- Produces: `extractTopicLinks(markdown) -> Array<{ href: string, slug: string, line: number }>`
- `href` is the original link target, `slug` is the safely decoded filename stem, and `line` is 1-based.

- [ ] **Step 1: Add the failing parser test**

Append to `test/muse-files.test.js` and import `extractTopicLinks`:

```js
test('extractTopicLinks returns only prose topic links with decoded slugs and line numbers', () => {
  const markdown = [
    '# Memory',
    '<!--',
    '[hidden-comment](topics/hidden-comment.md)',
    '-->',
    '- [Deploy](topics/deploy.md)',
    '- [发布](./topics/%E5%8F%91%E5%B8%83.md)',
    '- [Fragment](topics/fragment.md#section)',
    '- [NoExt](topics/deploy)',
    '- `[inline](topics/inline.md)`',
    '- ``[double-inline](topics/double-inline.md)``',
    '<!-- [comment](topics/comment.md) -->',
    '```md',
    '[fenced](topics/fenced.md)',
    '```',
    '~~~md',
    '[tilde-fenced](topics/tilde-fenced.md)',
    '~~~',
    '- ![image](topics/image.md)',
    '- [asset](topics/arch.png)',
    '- [query](topics/query.md?x=1)',
    '- [bad-escape](topics/%E0%A4%A.md)',
  ].join('\n')

  assert.deepEqual(extractTopicLinks(markdown), [
    { href: 'topics/deploy.md', slug: 'deploy', line: 5 },
    { href: './topics/%E5%8F%91%E5%B8%83.md', slug: '发布', line: 6 },
    { href: 'topics/fragment.md#section', slug: 'fragment', line: 7 },
    { href: 'topics/deploy', slug: 'deploy', line: 8 },
  ])
})
```

- [ ] **Step 2: Run the focused test and confirm it fails**

Run: `node --test test/muse-files.test.js`

Expected: FAIL because `extractTopicLinks` is not exported.

- [ ] **Step 3: Implement `extractTopicLinks(markdown)` in `src/muse-files.js`**

Mask fenced code blocks (` ``` ` and `~~~`), HTML comments, inline code spans (including multi-backtick spans), and image links. Replace masked characters with spaces while preserving every newline; do not call `stripHtmlComments()` because it removes lines and shifts reported line numbers.

Scan the remaining Markdown links case-insensitively. Accept `topics/<slug>.md`, `./topics/<slug>.md`, and the optional-`.md` form only when the decoded slug contains no dot. Strip an optional `#fragment` from the target, reject query strings, and decode valid percent escapes; malformed escapes are skipped.

- [ ] **Step 4: Run the focused test and confirm it passes**

Run: `node --test test/muse-files.test.js`

Expected: PASS.

- [ ] **Step 5: Commit**

```powershell
git add src/muse-files.js test/muse-files.test.js
git commit -m "feat(topics): extract topic links from markdown"
```

---

### Task 2: Build the Pure Topic Diagnostic Engine

**Files:**
- Create: `src/topic-health.js`
- Create: `test/topic-health.test.js`

**Interfaces:**
- Produces:

```js
export const TOPIC_ORPHAN_COOLDOWN_MS = 7 * 86_400_000
export const TOPIC_HEAT_WINDOW_MS = 30 * 86_400_000
export const TOPIC_SIMILARITY_THRESHOLD = 0.6
export const TOPIC_BLOAT_MAX_CHARS = 8000

export function inspectTopicScope(input) // -> { diagnostics, metrics }
```

- Input shape:

```js
{
  scope: 'person' | 'project',
  scopeKey: string,
  label: string,
  memory: { content: string, updatedAt: number | null },
  topics: Array<{ topic: string, content: string, updatedAt: number | null }>,
  heat: Record<string, number[]> | null,
  nowMs: number
}
```

- Every diagnostic has `{ id, kind, severity: 'info', scope, scopeKey, label, message, detail }`.
- Produces metric keys `brokenTopicLinks`, `orphanTopics`, `similarTopics`, and `bloatedTopics`.

- [ ] **Step 1: Write the failing engine tests**

Create `test/topic-health.test.js`:

```js
import test from 'node:test'
import assert from 'node:assert/strict'
import { inspectTopicScope } from '../src/topic-health.js'

const NOW = Date.UTC(2026, 11, 22)
const DAY = 86_400_000

test('inspectTopicScope reports broken links, old unlinked topics, similar names, and bloat', () => {
  const result = inspectTopicScope({
    scope: 'person',
    scopeKey: '',
    label: '全体记忆',
    nowMs: NOW,
    memory: { content: '- [Missing](topics/missing.md)\n- [History](topics/历史状态.md)', updatedAt: NOW },
    topics: [
      { topic: 'alpha', content: '## Same\n- duplicate\n- duplicate', updatedAt: NOW - 8 * DAY },
      { topic: '发布规范', content: '## A\n- a\n[Missing](topics/nested-missing.md)', updatedAt: NOW - 8 * DAY },
      { topic: '发布-规范', content: '## B\n- b', updatedAt: NOW - 8 * DAY },
      { topic: 'frontend', content: '## 注意事项\n- a', updatedAt: NOW - 8 * DAY },
      { topic: 'backend', content: '## 注意事项\n- b', updatedAt: NOW - 8 * DAY },
      { topic: '历史状态', content: '- old'.repeat(2000), updatedAt: NOW - 30 * DAY },
    ],
    heat: {},
  })

  assert.equal(result.metrics.brokenTopicLinks, 2)
  assert.equal(
    result.diagnostics.some((item) => item.kind === 'broken_topic_link' && item.detail?.targetSlug === '历史状态'),
    false,
  )
  assert.equal(result.metrics.similarTopics, 1)
  assert.equal(result.metrics.bloatedTopics, 1)
  assert.ok(result.metrics.orphanTopics >= 1)
  assert.ok(result.diagnostics.filter((item) => item.kind === 'broken_topic_link').every((item) => item.id))
  assert.equal(new Set(result.diagnostics.map((item) => item.id)).size, result.diagnostics.length)
  assert.equal(
    result.diagnostics.some((item) => item.kind === 'similar_topic' && item.detail?.topics?.includes('frontend')),
    false,
  )
  assert.equal(result.diagnostics.some((item) => item.detail?.topic === '历史状态'), false)
})

test('inspectTopicScope requires cooldown, no main link, known heat, and absence of heat hits for orphan topics', () => {
  const topic = { topic: 'old', content: '## Notes\n- value', updatedAt: NOW - 8 * DAY }
  const base = {
    scope: 'person',
    scopeKey: '',
    label: '全体记忆',
    nowMs: NOW,
    memory: { content: '', updatedAt: NOW },
    topics: [topic],
    heat: {},
  }

  assert.equal(inspectTopicScope(base).metrics.orphanTopics, 1)
  assert.equal(inspectTopicScope({ ...base, memory: { content: '[Old](topics/old.md)', updatedAt: NOW } }).metrics.orphanTopics, 0)
  assert.equal(
    inspectTopicScope({ ...base, memory: { content: '[Old](topics/old.md#notes)', updatedAt: NOW } }).metrics.orphanTopics,
    0,
  )
  assert.equal(inspectTopicScope({ ...base, heat: { 'person:old': [NOW - 1000] } }).metrics.orphanTopics, 0)
  assert.equal(inspectTopicScope({ ...base, heat: { 'global:old': [NOW - 1000] } }).metrics.orphanTopics, 0)
  assert.equal(inspectTopicScope({ ...base, heat: { ':old': [NOW - 1000] } }).metrics.orphanTopics, 0)
  assert.equal(
    inspectTopicScope({ ...base, scope: 'project', scopeKey: 'abc', heat: { 'abc:old': [NOW - 1000] } }).metrics.orphanTopics,
    0,
  )
  assert.equal(inspectTopicScope({ ...base, heat: null }).metrics.orphanTopics, 0)
  assert.equal(
    inspectTopicScope({ ...base, topics: [{ ...topic, updatedAt: NOW - 6 * DAY }] }).metrics.orphanTopics,
    0,
  )
})
```

- [ ] **Step 2: Run the new test file and confirm it fails**

Run: `node --test test/topic-health.test.js`

Expected: FAIL because `src/topic-health.js` does not exist.

- [ ] **Step 3: Implement `src/topic-health.js`**

Reuse `extractTopicLinks`, `topicSlug`, `effectiveCharCount`, `isArchivalSectionName`, `splitIntoSections`, and `parseSectionBlocks`. Build the existing-target set from every topic before filtering archival topics, and include both raw names and `topicSlug(topic)` spellings.

For similarity, lowercase topic names and remove whitespace, `-`, and `_`. First check exact normalized-name equality, so short names such as `部_署` and `部署` still match. Only when equality fails, compare distinct character bigrams, requiring at least two bigrams on each side before applying Jaccard 0.6. Do not include headings, because generic headings such as `## 注意事项` would create false positives.

For heat compatibility, check global prefixes `person`, empty string, and `global`, against both the raw topic name and `topicSlug(topic)`. Workspace heat uses `<scopeKey>`. Treat a missing `getTopicHeat` result as `null` by passing `heat: null` from the caller.

For duplicate blocks, remove HTML comments, split by section, count only `block.type === 'bullet' && !block.pointer`, and compare trimmed `block.text` only within the same section. Broken-link ids include scope, scopeKey, source file, line, and target slug so repeated links cannot collide.

- [ ] **Step 4: Run the focused tests and confirm they pass**

Run: `node --test test/topic-health.test.js test/muse-files.test.js`

Expected: PASS.

- [ ] **Step 5: Commit**

```powershell
git add src/topic-health.js test/topic-health.test.js
git commit -m "feat(topics): add read-only topic diagnostics"
```

---

### Task 3: Integrate Diagnostics Into Health Reminders

**Files:**
- Modify: `src/maintenance.js`
- Modify: `src/muse-files.js`
- Modify: `test/maintenance.test.js`
- Modify: `test/l0-governance.test.js`

**Interfaces:**
- Consumes: `inspectTopicScope`, `TOPIC_HEAT_WINDOW_MS`
- Produces: `listWorkspaceTopicScopes(home) -> Array<{ scopeKey, workspaceName, memoryPath }>` in `src/muse-files.js`, including workspaces that have `topics/*.md` but no root `MEMORY.md`.
- Produces: `computeHealthReminders({ ..., now?: number })` with the same existing return shape plus four new metric keys and diagnostic kinds `broken_topic_link`, `orphan_topic`, `similar_topic`, and `topic_bloat`.

- [ ] **Step 1: Add a failing integration test**

Append to `test/maintenance.test.js`:

Import `utimesSync` from `node:fs` for the fixture timestamps.

```js
test('computeHealthReminders reports read-only topic diagnostics across a scope', () => {
  const home = makeHome()
  const now = Date.UTC(2025, 5, 15)
  let store = null
  try {
    const paths = resolveMusePaths(home)
    const topicsDir = join(paths.root, 'topics')
    mkdirSync(topicsDir, { recursive: true })
    writeMuseFile(paths.globalMemory, '- [Missing](topics/missing.md)\n')
    const oldFiles = [
      join(topicsDir, 'old.md'),
      join(topicsDir, '发布规范.md'),
      join(topicsDir, '发布-规范.md'),
      join(topicsDir, 'warm.md'),
    ]
    writeMuseFile(oldFiles[0], '## Same\n- duplicate\n- duplicate\n')
    writeMuseFile(oldFiles[1], '## 发布\n- a\n')
    writeMuseFile(oldFiles[2], '## 发布\n- b\n')
    writeMuseFile(oldFiles[3], '## Warm\n- used\n')
    for (const file of oldFiles) {
      const oldSeconds = (now - 8 * 86_400_000) / 1000
      utimesSync(file, oldSeconds, oldSeconds)
    }
    store = openStore(join(home, 'mind', 'mind.db'))
    store.recordTopicHit({ scopeKey: 'person', topic: 'warm', now: now - 10 * 86_400_000 })

    const result = computeHealthReminders({ home, store, now })
    assert.equal(result.metrics.brokenTopicLinks, 1)
    assert.equal(result.metrics.orphanTopics, 3)
    assert.equal(result.metrics.similarTopics, 1)
    assert.equal(result.metrics.bloatedTopics, 1)
    assert.equal(result.diagnostics.every((item) => item.severity === 'info'), true)
  } finally {
    store?.close()
    rmSync(home, { recursive: true, force: true })
  }
})
```

Also add a topics-only workspace test:

```js
test('computeHealthReminders inspects a workspace that only contains topics', () => {
  const home = makeHome()
  const now = Date.UTC(2025, 5, 15)
  let store = null
  try {
    const topicsDir = join(home, 'mind', 'workspaces', 'solo-abcdef123456', 'topics')
    mkdirSync(topicsDir, { recursive: true })
    const file = join(topicsDir, 'orphan.md')
    writeMuseFile(file, '## Orphan\n- value\n')
    const oldSeconds = (now - 8 * 86_400_000) / 1000
    utimesSync(file, oldSeconds, oldSeconds)
    store = openStore(join(home, 'mind', 'mind.db'))
    const result = computeHealthReminders({ home, store, now })
    assert.equal(result.metrics.orphanTopics, 1)
  } finally {
    store?.close()
    rmSync(home, { recursive: true, force: true })
  }
})
```

Add to the existing `l0-governance.test.js` assertions:

```js
assert.equal(result.metrics.brokenTopicLinks, 0)
assert.equal(result.metrics.orphanTopics, 0)
assert.equal(result.metrics.similarTopics, 0)
assert.equal(result.metrics.bloatedTopics, 0)
assert.equal(cleanRes.metrics.brokenTopicLinks, 0)
assert.equal(cleanRes.metrics.orphanTopics, 0)
assert.equal(cleanRes.metrics.similarTopics, 0)
assert.equal(cleanRes.metrics.bloatedTopics, 0)
```

- [ ] **Step 2: Run the focused tests and confirm the new assertions fail**

Run: `node --test test/maintenance.test.js test/l0-governance.test.js test/muse-files.test.js`

Expected: FAIL because the new metrics are undefined.

- [ ] **Step 3: Wire topic inspection into `computeHealthReminders()`**

Add `nowMs = Number.isFinite(options.now) ? options.now : Date.now()`. Load heat once with `store.getTopicHeat({ windowMs: TOPIC_HEAT_WINDOW_MS, now: nowMs })`; keep `null` when the method is unavailable. Add `listWorkspaceTopicScopes(home)` in `src/muse-files.js` by combining `listWorkspaceMemories(home)` with workspace directories whose trailing scope key is valid and that contain either `MEMORY.md` or at least one `topics/*.md`. For global and every workspace scope, reuse the topic list already needed by `topic_overlap`, pass it to `inspectTopicScope()`, merge its diagnostics, and add its four metrics. Initialize all four counters to zero.

Call `inspectTopicScope()` even when the scope's `MEMORY.md` is absent or not substantive; the topic files themselves are still inspectable.

- [ ] **Step 4: Run the focused tests and confirm they pass**

Run: `node --test test/maintenance.test.js test/l0-governance.test.js`

Expected: PASS.

- [ ] **Step 5: Commit**

```powershell
git add src/maintenance.js src/muse-files.js test/maintenance.test.js test/l0-governance.test.js
git commit -m "feat(maintenance): include topic diagnostics in health"
```

---

### Task 4: Expose Diagnostics in the Workbench Health Section

**Files:**
- Modify: `src/panel.js`
- Modify: `client.js`
- Modify: `locale/zh.json`
- Modify: `locale/en.json`
- Test: `test/panel.test.js`
- Test: `test/panel-client.test.js`

**Interfaces:**
- Panel GET state and inspector responses expose `diagnostics: Array<Diagnostic>`.
- Client renders up to 8 diagnostics under a `专题体检` heading using existing `diagnostic.message` text and a localized empty state.

- [ ] **Step 1: Add failing panel and client tests**

Add to `test/panel.test.js`:

```js
test('panel state exposes read-only topic diagnostics', async () => {
  const env = makeEnv()
  try {
    const paths = resolveMusePaths(env.home)
    writeMuseFile(paths.globalMemory, '- [Missing](topics/missing.md)\n')
    const { status, body } = await env.get()
    assert.equal(status, 200)
    assert.ok(body.diagnostics.some((item) => item.kind === 'broken_topic_link'))
    const inspector = await env.get('view=inspector')
    assert.ok(inspector.body.diagnostics.some((item) => item.kind === 'broken_topic_link'))
    await env.post({ op: 'muse-save', file: 'global', content: '# 全体记忆\n' })
    const repaired = await env.get()
    assert.equal(repaired.body.diagnostics.some((item) => item.kind === 'broken_topic_link'), false)
  } finally {
    env.cleanup()
  }
})
```

Add to `test/panel-client.test.js`:

```js
test('advanced health check renders read-only topic diagnostics and a clean state', async () => {
  const state = fullState({
    diagnostics: [{
      id: 'broken_topic_link:person::missing',
      kind: 'broken_topic_link',
      severity: 'info',
      message: '全体记忆存在失效专题链接：topics/missing.md',
    }],
  })
  const session = await mount({ get: () => state })
  const t = session.props.t
  click(byText(session.tree, t('muse_tab_settings'), (node) => node.props.role === 'tab'))
  session.tree = await rerender(session)
  click(byText(session.tree, t('mind_set_advanced_title')))
  session.tree = await rerender(session)
  assert.ok(textOf(session.tree).includes(t('mind_set_health_topics')))
  assert.ok(textOf(session.tree).includes('topics/missing.md'))

  const clean = await mount({
    get: () => fullState({
      diagnostics: [{
        id: 'active_facts:person:',
        kind: 'active_facts',
        severity: 'info',
        message: 'person: 当前活跃事实数：3',
      }],
    }),
  })
  click(byText(clean.tree, clean.props.t('muse_tab_settings'), (node) => node.props.role === 'tab'))
  clean.tree = await rerender(clean)
  click(byText(clean.tree, clean.props.t('mind_set_advanced_title')))
  clean.tree = await rerender(clean)
  assert.ok(textOf(clean.tree).includes(clean.props.t('mind_set_health_topics_clean')))
  assert.equal(textOf(clean.tree).includes('当前活跃事实数'), false)
})
```

- [ ] **Step 2: Run the focused tests and confirm they fail**

Run: `node --test test/panel.test.js test/panel-client.test.js`

Expected: FAIL because panel responses omit `diagnostics` and the client has no topic health copy.

- [ ] **Step 3: Implement the panel and client surface**

Forward `healthView.diagnostics` in both full-state and inspector responses. In `client.js`, filter diagnostics through the exact whitelist `broken_topic_link`, `orphan_topic`, `similar_topic`, and `topic_bloat` before counting, slicing, or choosing the clean state. Also copy `payload.diagnostics` into state in `runMaintenance()` when present.

Add locale keys `mind_set_health_topics`, `mind_set_health_topics_clean`, and `mind_set_health_topics_more` to both locale files. In the existing advanced health section, render a read-only wrapper with class `soul-topic-health`: show the heading, either the clean copy or the first 8 filtered topic diagnostic messages, and the overflow count when needed. Do not add buttons or new literal color values; reuse existing `--dsw-*`, `--soul-*`, and existing layout classes so the UI-spec check stays green.

- [ ] **Step 4: Sync locale dictionaries and run the focused tests**

Run:

```powershell
node scripts/sync-locale.mjs
node --test test/panel.test.js test/panel-client.test.js
```

Expected: locale sync succeeds and both test files pass.

- [ ] **Step 5: Commit**

```powershell
git add src/panel.js client.js locale/zh.json locale/en.json test/panel.test.js test/panel-client.test.js
git commit -m "feat(workbench): show read-only topic diagnostics"
```

---

### Task 5: Pin the Read-Only Invariant and Document the Feature

**Files:**
- Modify: `test/maintenance.test.js`
- Modify: `README.md`

**Interfaces:**
- No new production interface.

- [ ] **Step 1: Add the no-mutation regression test**

Append to `test/maintenance.test.js`:

```js
test('topic diagnostics are strictly read-only', () => {
  const home = makeHome()
  const store = openStore(join(home, 'mind', 'mind.db'))
  try {
    const paths = resolveMusePaths(home)
    mkdirSync(join(paths.root, 'topics'), { recursive: true })
    writeMuseFile(paths.globalMemory, '- [Missing](topics/missing.md)\n')
    const topicFile = join(paths.root, 'topics', 'old.md')
    writeMuseFile(topicFile, '## Same\n- duplicate\n- duplicate\n')
    const before = readFileSync(paths.globalMemory, 'utf8')
    const beforeMtime = statSync(paths.globalMemory).mtimeMs
    const beforeTopic = readFileSync(topicFile, 'utf8')
    const beforeTopicMtime = statSync(topicFile).mtimeMs
    const beforeTopicFiles = readdirSync(join(paths.root, 'topics')).sort()
    const beforeFacts = store.listFacts({ status: 'all', limit: 100 }).rows.length

    const result = computeHealthReminders({ home, store })

    assert.equal(readFileSync(paths.globalMemory, 'utf8'), before)
    assert.equal(statSync(paths.globalMemory).mtimeMs, beforeMtime)
    assert.equal(readFileSync(topicFile, 'utf8'), beforeTopic)
    assert.equal(statSync(topicFile).mtimeMs, beforeTopicMtime)
    assert.deepEqual(readdirSync(join(paths.root, 'topics')).sort(), beforeTopicFiles)
    assert.equal(store.listFacts({ status: 'all', limit: 100 }).rows.length, beforeFacts)
    assert.equal(result.reminders.every((item) => item.kind === 'budget'), true)
    assert.ok(result.diagnostics.some((item) => item.kind === 'broken_topic_link'))
    assert.ok(result.diagnostics.some((item) => item.kind === 'topic_bloat'))
  } finally {
    store.close()
    rmSync(home, { recursive: true, force: true })
  }
})
```

Import `readdirSync` and `statSync` in `test/maintenance.test.js`.

- [ ] **Step 2: Run the focused test and confirm it passes before documentation**

Run: `node --test test/maintenance.test.js`

Expected: PASS. This pins an invariant rather than introducing new production behavior.

- [ ] **Step 3: Add one README feature bullet**

Add after the existing workbench/health bullet:

```markdown
- **只读专题体检**：健康检查会提示失效专题链接、长期未使用专题、可能重复的专题，以及过大或同节重复的专题；只做提示，不自动修改任何文件。
```

- [ ] **Step 4: Run the complete verification gate**

Run:

```powershell
npm run lint
npm test
```

Expected: both commands exit 0.

- [ ] **Step 5: Commit**

```powershell
git add test/maintenance.test.js README.md
git commit -m "test(topics): pin read-only diagnostics and document health check"
```
