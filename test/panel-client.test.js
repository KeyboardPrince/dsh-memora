/**
 * Client-half tests for the dsh-mind workbench.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { clientPath, localeZh, localeEn, PANEL_OPS, loadClient, createFakeDocument, createMiniReact, toHtml, textOf, findAll, tOf, NOW, fullState, rawRow, rawPage, trashPage, postAnswer, backupResponse, mount, flush, mountSidebar, rerenderSidebar, rerender, click, byText, byClass, opsOf } from './helpers.js'

test('the panel theme maps soul tokens to the host alias variables that switch light/dark', () => {
  const source = readFileSync(clientPath, 'utf8')
  // The real host tokens (verified in @deepseek-ai/dsh-client-ui-theme).
  for (const token of ['--dsw-alias-bg-base', '--dsw-alias-bg-layer-1', '--dsw-alias-bg-layer-2', '--dsw-alias-border-l2', '--dsw-alias-border-l3', '--dsw-alias-label-primary', '--dsw-alias-label-secondary', '--dsw-alias-label-tertiary', '--dsw-alias-state-error-primary', '--dsw-alias-state-success-primary', '--dsw-alias-state-warn-primary', '--dsw-alias-interactive-bg-hover']) {
    assert.ok(source.indexOf(token) >= 0, 'client.js references ' + token)
  }
  // The old, nonexistent host variables must be gone — they were the root cause.
  for (const bogus of ['--dsw-surface', '--dsw-surface-raised', '--dsw-surface-sunken', '--dsw-text', '--dsw-text-secondary', '--dsw-text-tertiary', '--dsw-border', '--dsw-border-strong', '--dsw-danger', '--dsw-accent']) {
    assert.equal(source.indexOf(bogus + ')') < 0 && source.indexOf(bogus + ',') < 0, true, 'no reference to nonexistent ' + bogus)
  }
})

test('the inline dictionaries match locale/*.json and carry every key the client asks for', () => {
  const { plugin } = loadClient()
  assert.deepEqual(Object.keys(plugin.i18n.zh).sort(), Object.keys(localeZh.messages).sort())
  assert.deepEqual(Object.keys(plugin.i18n.en).sort(), Object.keys(localeEn.messages).sort())
  assert.deepEqual(Object.keys(localeZh.messages).sort(), Object.keys(localeEn.messages).sort(), 'zh and en carry the same keys')
  const source = readFileSync(clientPath, 'utf8')
  const asked = new Set()
  for (const m of source.matchAll(/\b(?:t|localT|boundT)\(\s*'([A-Za-z0-9_]+)'/g)) asked.add(m[1])
  for (const key of asked) {
    assert.ok(key in plugin.i18n.zh, 'zh carries ' + key)
    assert.ok(key in plugin.i18n.en, 'en carries ' + key)
  }
  // The typed failures the route can answer with must have a translation, or
  // errorTextOf silently degrades to the generic database message.
  for (const code of ['secret_refused', 'settings_corrupt']) {
    assert.ok('err_' + code in plugin.i18n.zh, 'err_' + code + ' is translated')
  }
})

test('the workbench opens on the document directory with the four v3 dsh-mind tabs', async () => {
  const session = await mount()
  const html = toHtml(session.tree)
  const tabs = findAll(session.tree, (node) => node.type === 'button' && typeof node.props.className === 'string' && node.props.className.indexOf('soul-wb-tab') >= 0)
  assert.equal(tabs.length, 4, 'documents / timeline / quotes / settings')
  assert.match(html, /IDENTITY\.md/)
  assert.match(html, /SOUL\.md/)
  assert.match(html, /MEMORY\.md/)
  assert.match(html, /soul-wb-split/, 'the two-column document browser renders')
  assert.match(html, /soul-muse-sheet/, 'the document sheet renders')
  assert.match(html, /soul-muse-status-pill/, 'the memory switch sits in the top bar')
  // The legacy dsh-soul surfaces are gone, not merely hidden.
  for (const gone of ['soul-nav-btn', 'soul-memory-page', 'soul-search-band', 'soul-detail-pane', 'soul-feed', 'soul-note-entry', 'soul-topbar']) {
    assert.equal(html.indexOf(gone) < 0, true, 'no ' + gone + ' in the workbench')
  }
})

test('editing IDENTITY.md posts muse-save with the whole document and re-syncs the inspector', async () => {
  const session = await mount()
  const t = session.props.t
  click(byText(session.tree, t('mind_mode_edit')))
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  const editor = findAll(session.tree, (node) => node.type === 'textarea')[0]
  assert.ok(editor, 'the editor is a textarea in edit mode')
  editor.props.onChange({ target: { value: '# IDENTITY\n- **Name**: 改过的名字\n' } })
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  assert.match(toHtml(session.tree), /soul-muse-dirty/, 'the unsaved marker appears')
  click(byText(session.tree, t('save')))
  await rerender(session)
  const save = session.calls.find((call) => call.body && call.body.op === 'muse-save')
  assert.ok(save, 'the save reached the route')
  assert.equal(save.body.file, 'identity')
  assert.equal(save.body.content, '# IDENTITY\n- **Name**: 改过的名字\n')
  assert.match(toHtml(session.tree), new RegExp(t('muse_saved')))
  assert.equal(findAll(session.tree, (node) => typeof node.props.className === 'string' && node.props.className.indexOf('soul-muse-dirty') >= 0).length, 0, 'the document is clean again')
})

test('the global MEMORY.md saves through muse-save with the workbench document key', async () => {
  const session = await mount()
  const t = session.props.t
  click(byText(session.tree, 'MEMORY.md'))
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  click(byText(session.tree, t('mind_mode_edit')))
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  const editor = findAll(session.tree, (node) => node.type === 'textarea')[0]
  assert.ok(editor, 'the editor is a textarea in edit mode')
  editor.props.onChange({ target: { value: '# 全体记忆\n改成极简。\n' } })
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  click(byText(session.tree, t('save')))
  await rerender(session)
  const save = session.calls.find((call) => call.body && call.body.op === 'muse-save')
  assert.ok(save, 'the save reached the route')
  // The route is the only other party to this string: it must keep accepting
  // the workbench key, or the global document cannot be saved at all.
  assert.equal(save.body.file, 'global-memory')
  assert.equal(save.body.content, '# 全体记忆\n改成极简。\n')
  assert.equal(findAll(session.tree, (node) => typeof node.props.className === 'string' && node.props.className.indexOf('soul-muse-dirty') >= 0).length, 0, 'the document is clean again')
})

test('a workspace document saves through muse-save with its scope key, and deleting it asks first', async () => {
  const session = await mount()
  const t = session.props.t
  const wsItem = findAll(session.tree, (node) => node.type === 'button' && typeof node.props.className === 'string' && node.props.className.indexOf('soul-wb-nav-item') >= 0 && textOf(node).indexOf('demo') >= 0)[0]
  assert.ok(wsItem, 'the workspace document is listed')
  click(wsItem)
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  click(byText(session.tree, t('mind_mode_edit')))
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  const editor = findAll(session.tree, (node) => node.type === 'textarea')[0]
  editor.props.onChange({ target: { value: '# 本项目记忆\n改成 pnpm test。\n' } })
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  click(byText(session.tree, t('save')))
  await rerender(session)
  const save = session.calls.find((call) => call.body && call.body.op === 'muse-save')
  assert.equal(save.body.file, 'workspace')
  assert.equal(save.body.scopeKey, 'demo-abc')
  assert.equal(save.body.workspaceName, 'demo')

  // Deleting is a two-step: the dialog names the workspace, and only its own
  // confirm button reaches muse-delete.
  click(byText(session.tree, t('mind_ws_delete')))
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  const dialog = byClass(session.tree, 'soul-modal')
  assert.ok(dialog, 'a confirmation dialog opens')
  assert.match(textOf(dialog), new RegExp('demo'), 'the dialog names the workspace it deletes')
  assert.equal(opsOf(session.calls).indexOf('muse-delete') < 0, true, 'nothing is deleted before the confirmation')
  click(findAll(dialog, (node) => node.type === 'button' && node.props.className === 'soul-btn right danger')[0])
  await rerender(session)
  assert.ok(opsOf(session.calls).indexOf('muse-delete') >= 0, 'the confirmation deletes the workspace memory')
})

test('the quotes page searches, deletes with an undo handle, and undoes through the same handle', async () => {
  const session = await mount()
  const t = session.props.t
  click(byText(session.tree, t('muse_tab_raws'), (node) => node.props.role === 'tab'))
  session.tree = await rerender(session)
  const rawsGet = session.calls.find((call) => call.body === null && call.url.indexOf('raws=1') >= 0)
  assert.ok(rawsGet, 'opening the page reads the quotes')
  assert.match(rawsGet.url, /role=all/)
  assert.match(toHtml(session.tree), /240px/)

  // Typing debounces into one query, not one request per key.
  const search = findAll(session.tree, (node) => node.type === 'input' && node.props.id === 'soul-raw-search')[0]
  search.props.onChange({ target: { value: '下拉菜单' } })
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  const debounce = session.timers.filter((timer) => timer.ms === 250)
  assert.equal(debounce.length, 1, 'one debounced search')
  debounce[0].fn()
  session.tree = await rerender(session)
  assert.ok(session.calls.some((call) => call.body === null && call.url.indexOf('q=') >= 0), 'the query reaches the route')

  click(byClass(session.tree, 'soul-raws-del-btn'))
  session.tree = await rerender(session)
  const forget = session.calls.find((call) => call.body && call.body.op === 'forget-raw')
  assert.equal(forget.body.id, 'r1')
  const toast = findAll(session.tree, (node) => typeof node.props.className === 'string' && node.props.className.indexOf('soul-toast') >= 0)[0]
  assert.ok(toast, 'the deletion is announced')
  click(byText(session.tree, t('undo')))
  session.tree = await rerender(session)
  const undo = session.calls.find((call) => call.body && call.body.op === 'undo-forget')
  assert.equal(undo.body.handle, 'undo-1', 'the undo posts the handle the deletion handed back')
})

test('viewing the recycle bin opens a clean trash view without an auto-open clipped status menu', async () => {
  const emptyTrash = rawPage({
    rows: [], raws: [], total: 0, hasMore: false,
    counts: { user: 0, all: 0, retired: 0, deleted: 0 },
  })
  const session = await mount({
    get: (url) => url.indexOf('raws=1') >= 0 ? emptyTrash : fullState(),
  })
  const t = session.props.t
  click(byText(session.tree, t('muse_tab_raws'), (node) => node.props.role === 'tab'))
  session.tree = await rerender(session)
  click(byClass(session.tree, 'soul-raws-status-toggle'))
  session.tree = await rerender(session)
  click(byText(session.tree, t('mind_raw_filter_trash'), (node) => node.type === 'button'))
  session.tree = await rerender(session)

  const rawRequest = session.calls.filter((call) => call.body === null && call.url.indexOf('raws=1') >= 0).pop()
  assert.match(rawRequest.url, /status=deleted/)
  assert.equal(byClass(session.tree, 'soul-raws-status-tabs'), undefined, 'the status menu stays closed on navigation')
  const statusButton = byClass(session.tree, 'soul-raws-status-toggle')
  assert.ok(textOf(statusButton).includes(t('mind_raw_filter_trash')), 'the active filter names the recycle bin')
  assert.equal(byClass(session.tree, 'soul-raws-trash-policy'), undefined, 'the recycle bin no longer shows inline retention policy')
  assert.equal(findAll(session.tree, (n) => n.type === 'input' && n.props.type === 'number').length, 0, 'retention is edited in Settings, not in the recycle bin')
  assert.ok(byClass(session.tree, 'raw-days-trigger'), 'time filter stays in place in recycle bin')
  assert.ok(byClass(session.tree, 'digest-scope-trigger'), 'project filter stays in place in recycle bin')
  const activePrimaryTabs = findAll(byClass(session.tree, 'soul-raws-tabs'), (n) => n.type === 'button' && n.props.role === 'tab' && n.props['aria-selected'] === 'true')
  assert.equal(activePrimaryTabs.length, 1, 'a primary tab stays highlighted when filtering by status')
  const search = findAll(session.tree, (node) => node.type === 'input' && node.props.id === 'soul-raw-search')[0]
  assert.equal(search.props.placeholder, t('raw_search_placeholder_trash'))
  assert.equal(toHtml(session.tree).split(t('raw_deleted_empty')).length - 1, 1, 'the empty trash message is not duplicated')

  click(statusButton)
  session.tree = await rerender(session)
  const statusMenu = byClass(session.tree, 'soul-raws-status-tabs')
  assert.ok(statusMenu)
  assert.ok(textOf(statusMenu).includes(t('mind_raw_filter_active')))
  assert.ok(textOf(statusMenu).includes(t('mind_raw_filter_retired')))
  assert.ok(textOf(statusMenu).includes(t('mind_raw_filter_trash')))

  const digestsTab = findAll(session.tree, (node) => node.type === 'button' && node.props.role === 'tab' && textOf(node) === t('mind_raw_filter_digests'))[0]
  click(digestsTab)
  session.tree = await rerender(session)
  click(byClass(session.tree, 'soul-raws-status-toggle'))
  session.tree = await rerender(session)
  const digestMenu = byClass(session.tree, 'soul-raws-status-tabs')
  assert.ok(digestMenu)
  assert.ok(textOf(digestMenu).includes(t('mind_raw_filter_active')))
  assert.ok(textOf(digestMenu).includes(t('mind_raw_filter_retired')))
  assert.equal(textOf(digestMenu).includes(t('mind_raw_filter_trash')), false, 'digests status filter excludes quote recycle bin')
  click(byText(digestMenu, t('mind_raw_filter_retired')))
  session.tree = await rerender(session)
  assert.equal(byClass(session.tree, 'soul-raws-status-tabs'), undefined, 'choosing a status closes the menu')
  assert.ok(textOf(byClass(session.tree, 'soul-raws-status-toggle')).includes(t('mind_raw_filter_retired')))
  const digestRetiredReq = session.calls.filter((call) => call.body === null && call.url.indexOf('view=digests') >= 0).pop()
  assert.match(digestRetiredReq.url, /status=retired/, 'digests tab filters its own retired items')
  const retiredTopActions = findAll(session.tree, (node) => node.type === 'button' && String(node.props.className || '').indexOf('soul-raws-top-action') >= 0)
  assert.equal(retiredTopActions.length, 0, 'the filler-cleanup action is not shown on digests/outdated')
  assert.equal(byClass(session.tree, 'soul-raws-trash-policy'), undefined, 'the retention row stays out of digests and outdated views')
  const source = readFileSync(clientPath, 'utf8')
  assert.match(source, /\.soul-raws-status-tabs\{[^}]*right:0/)
})

test('quote search defaults to strict mode=exact and switches cleanly to unified mode=hybrid with offset paging', async () => {
  const literalRow = {
    id: 'r_literal', text: '很长很长但真正的词在末尾：下拉菜单', snippet: '真正的词在末尾：下拉菜单',
    role: 'user', ts: NOW - 1000, scopeKind: 'person', scopeKey: 'person', matchKind: 'keyword',
  }
  const semanticRow = {
    id: 'r_related', text: '字面上没有那个词，但意思相近', snippet: '意思相近的相关原话',
    role: 'user', ts: NOW - 2000, scopeKind: 'person', scopeKey: 'person', matchKind: 'semantic',
  }
  const hybridPage2Row = {
    id: 'r_hybrid_2', text: '混合分页第二页原话', snippet: '混合分页第二页原话',
    role: 'user', ts: NOW - 3000, scopeKind: 'person', scopeKey: 'person', matchKind: 'hybrid',
  }
  const exactPage = (rows) => ({
    ok: true, rows, raws: rows, total: rows.length, hasMore: false, approximateTotal: false, paginationMode: 'cursor',
    counts: { user: 3, all: 3, retired: 0, deleted: 0 },
  })
  const hybridPage = (rows, hasMore, nextOffset) => ({
    ok: true, rows, raws: rows, total: rows.length + (hasMore ? 1 : 0), hasMore, nextOffset, nextCursor: null,
    approximateTotal: true, paginationMode: 'pool',
    counts: { user: 3, all: 3, retired: 0, deleted: 0 },
  })
  const session = await mount({
    get: (url) => {
      if (url.indexOf('semanticOnly=1') >= 0) return { ok: false, error: 'UI must never call semanticOnly=1' }
      if (url.indexOf('raws=1') >= 0 && url.indexOf('q=') >= 0) {
        if (url.indexOf('mode=hybrid') >= 0) {
          if (url.indexOf('offset=2') >= 0) return hybridPage([hybridPage2Row], false, null)
          return hybridPage([literalRow, semanticRow], true, 2)
        }
        if (url.indexOf('mode=exact') < 0) return { ok: false, error: 'default search must send mode=exact' }
        return exactPage([literalRow])
      }
      return fullState()
    },
  })
  const t = session.props.t
  click(byText(session.tree, t('muse_tab_raws'), (node) => node.props.role === 'tab'))
  session.tree = await rerender(session)
  const input = findAll(session.tree, (node) => node.type === 'input' && node.props.id === 'soul-raw-search')[0]
  input.props.onChange({ target: { value: '下拉菜单' } })
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  session.timers.filter((timer) => timer.ms === 250).pop().fn()
  session.tree = await rerender(session)

  assert.equal(session.calls.some((call) => call.url.indexOf('semanticOnly=1') >= 0), false, 'never calls semanticOnly=1')
  assert.ok(session.calls.some((call) => call.url.indexOf('mode=exact') >= 0), 'default search issues single mode=exact request')
  const snippets = findAll(session.tree, (node) => node.props && node.props.className === 'soul-raws-snippet')
  assert.ok(snippets.some((node) => textOf(node).indexOf('真正的词在末尾') >= 0), 'the list shows the match-centered snippet')
  const html = toHtml(session.tree)
  assert.equal(html.indexOf('意思相近的相关原话'), -1, 'semantic matches stay out of the default exact view')
  const modeTab = (label) => byText(session.tree, label, (node) =>
    node.props.role === 'tab' && String(node.props.className || '').indexOf('soul-seg-btn') >= 0)
  assert.equal(modeTab(t('mind_raw_mode_exact')).props['aria-selected'], 'true', 'exact mode is selected by default')

  click(modeTab(t('mind_raw_mode_hybrid')))
  session.tree = await rerender(session)
  const hybridHtml = toHtml(session.tree)
  assert.match(hybridHtml, /真正的词在末尾/)
  assert.match(hybridHtml, /意思相近的相关原话/)
  assert.match(hybridHtml, new RegExp(t('mind_raw_hybrid_pool_hint').replace(/[()（）]/g, '.')), 'hybrid mode shows candidate-pool hint')

  click(byClass(session.tree, 'soul-raws-more'))
  session.tree = await rerender(session)
  assert.ok(session.calls.some((call) => call.url.indexOf('mode=hybrid') >= 0 && call.url.indexOf('offset=2') >= 0), 'hybrid load-more sends offset instead of enlarging limit')
  assert.match(toHtml(session.tree), /混合分页第二页原话/)

  click(modeTab(t('mind_raw_mode_exact')))
  session.tree = await rerender(session)
  assert.equal(toHtml(session.tree).indexOf('意思相近的相关原话'), -1, 'switching back keeps exact-only results')
})

test('exact-only search offers a direct switch to hybrid mode when no exact hit exists', async () => {
  const semanticRow = {
    id: 'r_related_only', text: '意思相近但没有字面命中', snippet: '意思相近的相关原话',
    role: 'user', ts: NOW - 2000, scopeKind: 'person', scopeKey: 'person', matchKind: 'semantic',
  }
  const page = (rows, approx) => ({
    ok: true, rows, raws: rows, total: rows.length, hasMore: false, approximateTotal: approx,
    paginationMode: approx ? 'pool' : 'cursor',
    counts: { user: 1, all: 1, retired: 0, deleted: 0 },
  })
  const session = await mount({
    get: (url) => {
      if (url.indexOf('raws=1') >= 0 && url.indexOf('q=') >= 0) {
        if (url.indexOf('mode=hybrid') >= 0) return page([semanticRow], true)
        return page([], false)
      }
      return fullState()
    },
  })
  const t = session.props.t
  click(byText(session.tree, t('muse_tab_raws'), (node) => node.props.role === 'tab'))
  session.tree = await rerender(session)
  const input = findAll(session.tree, (node) => node.type === 'input' && node.props.id === 'soul-raw-search')[0]
  input.props.onChange({ target: { value: '意思' } })
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  session.timers.filter((timer) => timer.ms === 250).pop().fn()
  session.tree = await rerender(session)

  const html = toHtml(session.tree)
  assert.equal(html.indexOf('意思相近的相关原话'), -1, 'semantic results remain behind the explicit hybrid switch')
  click(byText(session.tree, t('mind_raw_try_hybrid')))
  session.tree = await rerender(session)
  assert.ok(textOf(session.tree).includes('意思相近的相关原话'))
})

test('compact quote lists use cursor pages and fetch full text only for the selected row', async () => {
  const row = (id, snippet, ts) => ({
    id, snippet, textChars: 80, role: 'user', ts, scopeKind: 'person', scopeKey: '',
    deletedAt: null, retiredAt: null, refCount: 0, citingTexts: [], trace: null,
  })
  const first = row('r_c1', '第一条命中片段', NOW - 1000)
  const second = row('r_c2', '第二条命中片段', NOW - 2000)
  const third = row('r_c3', '第三条命中片段', NOW - 3000)
  const page = (rows, extra) => Object.assign({
    ok: true, rows, raws: rows, total: 3, hasMore: false, nextCursor: null, revision: 'raw-rev-1',
    compact: true, approximateTotal: false, counts: { user: 3, all: 3, retired: 0, deleted: 0 },
  }, extra || {})
  const session = await mount({
    get: (url) => {
      if (url.indexOf('raws=1') >= 0) {
        if (url.indexOf('cursor=raw-cur-1') >= 0) return page([third])
        return page([first, second], {
          hasMore: true,
          nextCursor: 'raw-cur-1',
          detail: { id: first.id, text: '第一条完整原文', snippet: first.snippet, role: 'user', ts: first.ts, scopeKind: 'person', scopeKey: '' },
        })
      }
      if (url.indexOf('view=raw-detail') >= 0) {
        const id = /[?&]id=([^&]+)/.exec(url)?.[1] || ''
        const fullText = id === 'r_c2' ? '第二条完整原文' : '第三条完整原文'
        return { ok: true, row: { id: decodeURIComponent(id), text: fullText, snippet: '', role: 'user', ts: NOW, scopeKind: 'person', scopeKey: '' } }
      }
      return fullState()
    },
  })
  const t = session.props.t
  click(byText(session.tree, t('muse_tab_raws'), (node) => node.props.role === 'tab'))
  session.tree = await rerender(session)
  const initial = session.calls.find((call) => call.url.indexOf('raws=1') >= 0)
  assert.match(initial.url, /paged=1/)
  assert.match(initial.url, /compact=1/)
  assert.match(initial.url, /includeDetail=1/)
  assert.equal(session.calls.some((call) => call.url.indexOf('view=raw-detail') >= 0), false)
  assert.match(textOf(session.tree), /第一条完整原文/)

  const secondButton = findAll(session.tree, (node) => node.type === 'button' && textOf(node).indexOf('第二条命中片段') >= 0 && String(node.props.className || '').includes('soul-raws-item'))[0]
  click(secondButton)
  session.tree = await rerender(session)
  assert.ok(session.calls.some((call) => call.url.indexOf('view=raw-detail') >= 0 && call.url.indexOf('id=r_c2') >= 0))
  assert.match(textOf(session.tree), /第二条完整原文/)

  click(byClass(session.tree, 'soul-raws-more'))
  session.tree = await rerender(session)
  const append = session.calls.filter((call) => call.url.indexOf('raws=1') >= 0).pop()
  assert.match(append.url, /cursor=raw-cur-1/)
  assert.match(append.url, /revision=raw-rev-1/)
  assert.match(append.url, /limit=50/)
  assert.equal(append.url.indexOf('limit=100'), -1)
  assert.match(textOf(session.tree), /第三条命中片段/)
})

test('digest search uses exact cursor pages and keeps its selected row while appending', async () => {
  const first = { id: 'd_g1', ts: NOW - 1000, summary: '第一页工程摘要', entities: [], scopeKind: 'person', scopeKey: '' }
  const second = { id: 'd_g2', ts: NOW - 2000, summary: '第二页工程摘要', entities: [], scopeKind: 'person', scopeKey: '' }
  const page = (rows, extra) => Object.assign({
    ok: true, rows, total: 2, hasMore: false, nextCursor: null, revision: 'digest-r1',
    detail: { id: first.id, turnRaws: [] },
  }, extra || {})
  const session = await mount({
    get: (url) => {
      if (url.indexOf('view=digests') >= 0) {
        if (url.indexOf('cursor=digest-cur-1') >= 0) return page([second])
        return page([first], { hasMore: true, nextCursor: 'digest-cur-1' })
      }
      return fullState()
    },
  })
  const t = session.props.t
  click(byText(session.tree, t('muse_tab_raws'), (node) => node.props.role === 'tab'))
  session.tree = await rerender(session)
  click(byText(session.tree, t('mind_raw_filter_digests')))
  session.tree = await rerender(session)
  const firstRead = session.calls.find((call) => call.url.indexOf('view=digests') >= 0)
  assert.match(firstRead.url, /paged=1/)
  assert.match(firstRead.url, /includeDetail=1/)
  click(byClass(session.tree, 'soul-raws-more'))
  session.tree = await rerender(session)
  const append = session.calls.filter((call) => call.url.indexOf('view=digests') >= 0).pop()
  assert.match(append.url, /cursor=digest-cur-1/)
  assert.match(append.url, /revision=digest-r1/)
  assert.equal(append.url.indexOf('limit=100'), -1)
  const html = toHtml(session.tree)
  assert.match(html, /第一页工程摘要/)
  assert.match(html, /第二页工程摘要/)
})

test('digest rows beyond the first fetch their linked turns only when selected', async () => {
  const rows = [
    {
      id: 'd_first', ts: NOW - 1000, summary: '首条已经附带对话', entities: [],
      turnRaws: [{ id: 'r_first', text: '首条触发对话', role: 'user', ts: NOW - 1100 }],
    },
    {
      id: 'd_second', ts: NOW - 2000, summary: '第二条点开才取对话', entities: [],
    },
  ]
  const session = await mount({
    get: (url) => {
      if (url.indexOf('view=digest-detail') >= 0) {
        return { ok: true, id: 'd_second', turnRaws: [{ id: 'r_second', text: '第二条触发对话', role: 'user', ts: NOW - 2100 }] }
      }
      if (url.indexOf('view=digests') >= 0) return { ok: true, rows, total: 2, hasMore: false }
      return fullState()
    },
  })
  const t = session.props.t
  click(byText(session.tree, t('muse_tab_raws'), (node) => node.props.role === 'tab'))
  session.tree = await rerender(session)
  click(byText(session.tree, t('mind_raw_filter_digests')))
  session.tree = await rerender(session)
  assert.equal(session.calls.some((call) => call.url.indexOf('view=digest-detail') >= 0), false)
  click(byText(session.tree, '第二条点开才取对话'))
  session.tree = await rerender(session)
  assert.ok(session.calls.some((call) => call.url.indexOf('view=digest-detail&id=d_second') >= 0))
  assert.match(toHtml(session.tree), /第二条触发对话/)
})

test('consolidate modal collapses snapshot history behind one disclosure line and hides it at zero snapshots', async () => {
  const snapshots = Array.from({ length: 7 }, (_, i) => ({
    snapshotId: 'consolidate-17000000000' + i + '-abcdef12',
    createdAtMs: NOW - i * 1000,
    size: 100 + i,
    summary: { kind: 'consolidate', deduplicated: i, shardedTopics: [], factsSynced: 0, fileCount: 1 },
  }))
  let snapshotRows = snapshots
  const session = await mount({
    post: (body) => (body.op === 'consolidate-snapshots' ? { ok: true, snapshots: snapshotRows } : postAnswer(body)),
  })
  const t = session.props.t
  const globalBtn = findAll(session.tree, (node) => node.type === 'button' && typeof node.props.className === 'string' && node.props.className.indexOf('soul-wb-nav-item') >= 0 && textOf(node).indexOf('MEMORY.md') >= 0)[0]
  click(globalBtn)
  session.tree = await rerender(session)
  click(byText(session.tree, t('mind_consolidate_btn')))
  session.tree = await rerender(session)

  let modal = byClass(session.tree, 'soul-modal')
  assert.ok(modal)
  const toggleText = t('mind_consolidate_snapshots_toggle', { 0: 7 })
  const toggle = byText(modal, toggleText)
  assert.ok(toggle, 'the snapshot disclosure line renders')
  assert.ok(textOf(toggle).includes('▸'), 'the disclosure is collapsed by default')
  assert.equal(findAll(modal, (node) => node.type === 'button' && textOf(node) === t('mind_dream_undo_btn')).length, 0, 'individual undo buttons stay hidden until expanded')

  click(toggle)
  session.tree = await rerender(session)
  modal = byClass(session.tree, 'soul-modal')
  assert.equal(findAll(modal, (node) => node.type === 'button' && textOf(node) === t('mind_dream_undo_btn')).length, 7, 'expanding reveals all seven snapshot rows')

  snapshotRows = []
  const zero = await mount({
    post: (body) => (body.op === 'consolidate-snapshots' ? { ok: true, snapshots: snapshotRows } : postAnswer(body)),
  })
  const zt = zero.props.t
  const zGlobal = findAll(zero.tree, (node) => node.type === 'button' && typeof node.props.className === 'string' && node.props.className.indexOf('soul-wb-nav-item') >= 0 && textOf(node).indexOf('MEMORY.md') >= 0)[0]
  click(zGlobal)
  zero.tree = await rerender(zero)
  click(byText(zero.tree, zt('mind_consolidate_btn')))
  zero.tree = await rerender(zero)
  const zeroModal = byClass(zero.tree, 'soul-modal')
  assert.ok(zeroModal)
  assert.equal(findAll(zeroModal, (node) => typeof node.props.className === 'string' && node.props.className.indexOf('soul-cons-snapshots-toggle') >= 0).length, 0, 'zero snapshots omits the disclosure entirely')
  assert.equal(textOf(zeroModal).includes(zt('mind_consolidate_snapshots_toggle', { 0: 0 })), false)
})

test('quotes primary tabs stay focused and status filters expand from a secondary toggle', async () => {
  const session = await mount()
  const t = session.props.t
  click(byText(session.tree, t('muse_tab_raws'), (node) => node.props.role === 'tab'))
  session.tree = await rerender(session)

  const primary = byClass(session.tree, 'soul-raws-tabs')
  const primaryText = textOf(primary)
  assert.ok(primaryText.includes(t('mind_raw_filter_all')))
  assert.ok(primaryText.includes(t('mind_raw_filter_user')))
  assert.ok(primaryText.includes(t('mind_raw_filter_digests')))
  assert.equal(primaryText.includes(t('mind_raw_filter_retired')), false, 'outdated stays out of the primary tabs')
  assert.equal(primaryText.includes(t('mind_raw_filter_trash')), false, 'trash stays out of the primary tabs')
  assert.equal(byClass(session.tree, 'soul-raws-status-tabs'), undefined, 'status filters start collapsed')

  const toggle = byClass(session.tree, 'soul-raws-status-toggle')
  assert.ok(toggle, 'the secondary status filter toggle exists next to the time window')
  assert.ok(textOf(toggle).includes(t('mind_raw_status_filter')))
  assert.equal(toggle.props['aria-expanded'], 'false')
  click(toggle)
  session.tree = await rerender(session)
  const status = byClass(session.tree, 'soul-raws-status-tabs')
  assert.ok(status, 'expanding reveals the status filter options')
  assert.ok(textOf(status).includes(t('mind_raw_filter_active')))
  assert.ok(textOf(status).includes(t('mind_raw_filter_retired')))
  assert.ok(textOf(status).includes(t('mind_raw_filter_trash')))
  click(byText(status, t('mind_raw_filter_trash'), (node) => node.props.role === 'option'))
  session.tree = await rerender(session)
  assert.ok(session.calls.some((call) => call.body === null && call.url.indexOf('status=deleted') >= 0), 'the trash filter loads recycled quotes')
})

test('timeline retract without matching docs explains timeline-only and sends syncDocs false', async () => {
  const session = await mount({
    post: (body) => {
      if (body.op === 'fact-retract') {
        if (body.dryRun === true) return { ok: true, preview: true, fact: { id: body.id }, affectedDocs: [] }
        return { ok: true, fact: { id: body.id }, docSynced: false, affectedDocs: [] }
      }
      return postAnswer(body)
    },
  })
  const t = session.props.t
  click(byText(session.tree, t('muse_tab_timeline'), (node) => node.props.role === 'tab'))
  session.tree = await rerender(session)
  click(byClass(session.tree, 'soul-tl-more-btn'))
  session.tree = await rerender(session)
  click(byText(session.tree, t('mind_tl_retract_btn')))
  session.tree = await rerender(session)
  const dialog = byClass(session.tree, 'soul-modal')
  assert.ok(dialog)
  assert.ok(textOf(dialog).includes(t('mind_tl_retract_confirm_no_docs')), 'it states the timeline-only effect')
  assert.equal(findAll(dialog, (node) => node.type === 'input' && node.props.type === 'checkbox').length, 0, 'no opt-out checkbox is offered')
  click(byText(dialog, t('confirm')))
  session.tree = await rerender(session)
  const executed = session.calls.filter((call) => call.body && call.body.op === 'fact-retract' && call.body.dryRun !== true)
  assert.equal(executed.length, 1)
  assert.equal(executed[0].body.syncDocs, false)
})

test('the recycle bin restores one quote and empties only after its own confirmation', async () => {
  const session = await mount()
  const t = session.props.t
  click(byText(session.tree, t('muse_tab_raws'), (node) => node.props.role === 'tab'))
  session.tree = await rerender(session)
  click(byClass(session.tree, 'soul-raws-status-toggle'))
  session.tree = await rerender(session)
  click(byText(session.tree, t('mind_raw_filter_trash'), (node) => node.props.role === 'option'))
  session.tree = await rerender(session)
  assert.ok(session.calls.some((call) => call.body === null && call.url.indexOf('status=deleted') >= 0), 'the bin reads deleted quotes')
  assert.match(toHtml(session.tree), /已经删掉的一句话/)

  click(byText(byClass(session.tree, 'soul-raws-reader-head'), t('raw_restore')))
  session.tree = await rerender(session)
  const restore = session.calls.find((call) => call.body && call.body.op === 'restore-raw')
  assert.equal(restore.body.id, 'r3')

  click(byClass(session.tree, 'soul-raws-top-action'))
  session.tree = await rerender(session)
  const dryRunCalls = session.calls.filter((call) => call.body && call.body.op === 'purge-trash' && call.body.dryRun === true)
  const execCalls = session.calls.filter((call) => call.body && call.body.op === 'purge-trash' && call.body.dryRun !== true)
  assert.equal(dryRunCalls.length, 1, 'clicking purge opens modal via dryRun first')
  assert.equal(execCalls.length, 0, 'nothing is purged before modal confirmation')
  const modal = byClass(session.tree, 'soul-modal')
  assert.ok(modal, 'shared TrashActionModal opens')
  click(findAll(modal, (node) => node.type === 'button' && String((node.props && node.props.className) || '').indexOf('danger') >= 0)[0])
  session.tree = await rerender(session)
  assert.equal(session.calls.filter((call) => call.body && call.body.op === 'purge-trash' && call.body.dryRun !== true).length, 1, 'confirming executes purge-trash')
})

test('quote cleanup asks first, then posts cleanup-raws and explains restore availability', async () => {
  const session = await mount()
  const t = session.props.t
  click(byText(session.tree, t('muse_tab_raws'), (node) => node.props.role === 'tab'))
  session.tree = await rerender(session)
  click(byText(session.tree, t('raw_cleanup')))
  session.tree = await rerender(session)
  assert.equal(session.calls.some((call) => call.body && call.body.op === 'cleanup-raws' && call.body.dryRun !== true), false, 'opening the confirmation does not clean anything')
  assert.ok(session.calls.some((call) => call.body && call.body.op === 'cleanup-raws' && call.body.dryRun === true), 'opening the confirmation fetches a preview first')
  assert.match(toHtml(session.tree), /soul-modal/)
  click(byText(byClass(session.tree, 'soul-modal'), t('raw_cleanup_confirm_action')))
  session.tree = await rerender(session)
  assert.ok(session.calls.some((call) => call.body && call.body.op === 'cleanup-raws'), 'confirmation posts cleanup-raws')
  assert.match(textOf(session.tree), /可在「回收站」里恢复/)
})

test('a quote detail shows its project and session, and the all-projects list tags project rows', async () => {
  const scoped = rawRow({
    id: 'r_scoped', text: '项目里的一条原话', role: 'user', scopeKind: 'project', scopeKey: 'demo-abc',
    workspaceName: 'demo', sessionId: 'session-1234',
  })
  const session = await mount({
    get: (url) => {
      if (url.indexOf('raws=1') >= 0) return rawPage({ rows: [scoped], raws: [scoped], total: 1, counts: { user: 1, all: 1, retired: 0, deleted: 0 } })
      if (url.indexOf('view=raw-detail') >= 0) return { ok: true, row: scoped }
      return fullState()
    },
  })
  const t = session.props.t
  click(byText(session.tree, t('muse_tab_raws'), (node) => node.props.role === 'tab'))
  session.tree = await rerender(session)
  assert.match(toHtml(session.tree), /soul-raws-project-tag/, 'project rows carry a project tag on the default role tab too')
  click(byText(session.tree, t('mind_raw_filter_all')))
  session.tree = await rerender(session)
  assert.match(toHtml(session.tree), /soul-raws-project-tag/, 'project rows carry a visible project tag when viewing all projects')
  assert.ok(textOf(session.tree).includes('demo'))
  assert.ok(textOf(session.tree).includes(t('mind_raw_meta_project')), 'the detail names the project')
  assert.ok(textOf(session.tree).includes(t('mind_raw_meta_session')), 'the detail names the session')
  assert.ok(textOf(session.tree).includes('session-1234'))
})

test('the settings page writes each live control and exports Markdown, JSON and a database backup', async () => {
  const session = await mount()
  const t = session.props.t
  click(byText(session.tree, t('muse_tab_settings'), (node) => node.props.role === 'tab'))
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  click(byText(session.tree, t('mind_set_advanced_title')))
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  const html = toHtml(session.tree)
  assert.match(html, /soul-wb-settings/)
  // Only controls the route still honours are offered.
  for (const gone of ['soul-evo', '自动反思', '抽取', '信任']) {
    assert.equal(html.indexOf(gone) < 0, true, 'no ' + gone + ' control survives')
  }

  const switches = findAll(session.tree, (node) => node.type === 'button' && node.props.role === 'switch')
  assert.equal(switches.length, 7, 'memory, auto-record, proactive recall, proactive reranker, auto-consolidation, quote slimming, and auto Deep Dream')
  function settingSwitch(label) {
    return findAll(session.tree, (node) => node.type === 'button' && node.props.role === 'switch' && node.props['aria-label'] === t(label))[0]
  }
  click(settingSwitch('mind_set_auto_record_label'))
  await rerender(session)
  assert.deepEqual(session.calls.find((call) => call.body && call.body.op === 'set-auto-record').body, { op: 'set-auto-record', autoRecord: false })
  click(settingSwitch('mind_set_proactive_label'))
  await rerender(session)
  assert.deepEqual(session.calls.find((call) => call.body && call.body.op === 'set-proactive-recall').body, { op: 'set-proactive-recall', proactiveRecall: false })
  click(settingSwitch('mind_set_auto_consolidate_label'))
  await rerender(session)
  assert.deepEqual(session.calls.find((call) => call.body && call.body.op === 'set-auto-consolidate').body, { op: 'set-auto-consolidate', autoConsolidate: false })
  click(settingSwitch('enable_memory'))
  await rerender(session)
  assert.equal(byClass(session.tree, 'soul-modal'), undefined, 'reversible global pause does not open a blocking confirmation')
  const enableCall = session.calls.find((call) => call.body && call.body.op === 'set-enabled')
  assert.ok(enableCall, 'the master switch posts immediately')
  assert.equal(enableCall.body.enabled, false)

  const keepInput = findAll(session.tree, (node) => node.type === 'input' && node.props.type === 'number')[0]
  keepInput.props.onChange({ target: { value: '14' } })
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  const saves = findAll(session.tree, (node) => node.type === 'button' && textOf(node) === t('save'))
  click(saves[0])
  await rerender(session)
  assert.equal(session.calls.find((call) => call.body && call.body.op === 'set-ai-slim-days').body.aiSlimDays, 14)

  const numInputs = findAll(session.tree, (node) => node.type === 'input' && node.props.type === 'number')
  assert.equal(numInputs.length, 2, 'AI slimming and recycle bin retention inputs are both in advanced settings')
  const trashInput = numInputs[1]
  trashInput.props.onChange({ target: { value: '60' } })
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  const savesAfter = findAll(session.tree, (node) => node.type === 'button' && textOf(node) === t('save'))
  click(savesAfter[1])
  await rerender(session)
  assert.equal(session.calls.find((call) => call.body && call.body.op === 'set-trash-days').body.trashDays, 60, 'saving recycle bin retention posts set-trash-days')

  const exportButtons = findAll(session.tree, (node) => node.type === 'button' && textOf(node) === t('mind_export_btn'))
  assert.equal(exportButtons.length, 2, 'Markdown and JSON')
  click(exportButtons[0])
  click(exportButtons[1])
  click(byText(session.tree, t('mind_backup_btn')))
  await rerender(session)
  const ops = opsOf(session.calls)
  for (const op of ['export-markdown', 'export-json', 'export-backup']) assert.ok(ops.indexOf(op) >= 0, op + ' was requested')
  // Three downloads race for one toast slot; the last one to land is the JSON export.
  assert.match(toHtml(session.tree), new RegExp(t('export_done')))
})

test('backing up opens the system save dialog first and writes the streamed database there', async () => {
  const order = []
  const pickerCalls = []
  const written = []
  let closed = false
  const session = await mount({
    window: {
      showSaveFilePicker(options) {
        order.push('picker')
        pickerCalls.push(options)
        return Promise.resolve({
          name: 'mind-1.db',
          createWritable: async () => ({
            write: async (chunk) => { written.push(chunk) },
            close: async () => { closed = true },
            abort: async () => {},
          }),
        })
      },
    },
    backup: () => { order.push('fetch'); return backupResponse() },
  })
  const t = session.props.t
  click(byText(session.tree, t('muse_tab_settings'), (node) => node.props.role === 'tab'))
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  click(byText(session.tree, t('mind_set_advanced_title')))
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  click(byText(session.tree, t('mind_backup_btn')))
  session.tree = await rerender(session)

  assert.deepEqual(order, ['picker', 'fetch'], 'the dialog opens first, so a cancelled one costs no snapshot')
  assert.match(pickerCalls[0].suggestedName, /^mind-\d{8}-\d{6}\.db$/)
  assert.deepEqual(pickerCalls[0].types[0].accept, { 'application/octet-stream': ['.db'] })
  assert.equal(written.length, 1, 'the bytes reach the chosen file')
  assert.equal(closed, true, 'the file is committed')
  assert.match(toHtml(session.tree), new RegExp(t('backup_done')))
})

test('cancelling the save dialog asks the host for nothing and stays silent', async () => {
  const abort = new Error('The user aborted a request.')
  abort.name = 'AbortError'
  const session = await mount({ window: { showSaveFilePicker: () => Promise.reject(abort) } })
  const t = session.props.t
  click(byText(session.tree, t('muse_tab_settings'), (node) => node.props.role === 'tab'))
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  click(byText(session.tree, t('mind_set_advanced_title')))
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  click(byText(session.tree, t('mind_backup_btn')))
  session.tree = await rerender(session)

  assert.equal(opsOf(session.calls).indexOf('export-backup'), -1, 'no snapshot is produced for a cancelled dialog')
  const toasts = findAll(session.tree, (node) => typeof node.props.className === 'string' && node.props.className.indexOf('soul-toast') >= 0)
  assert.equal(toasts.length, 0, 'cancelling is not an error')
})

test('without showSaveFilePicker the backup falls back to a browser download', async () => {
  const session = await mount()
  const t = session.props.t
  click(byText(session.tree, t('muse_tab_settings'), (node) => node.props.role === 'tab'))
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  click(byText(session.tree, t('mind_set_advanced_title')))
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  const created = []
  const realCreateElement = session.mini.document.createElement
  session.mini.document.createElement = (type) => { const el = realCreateElement(type); created.push(el); return el }
  click(byText(session.tree, t('mind_backup_btn')))
  session.tree = await rerender(session)

  assert.ok(opsOf(session.calls).indexOf('export-backup') >= 0, 'the download still asks the host for the snapshot')
  const anchor = created.filter((el) => el.type === 'a')[0]
  assert.ok(anchor, 'a download link is created')
  assert.match(String(anchor.href), /^blob:/)
  assert.match(String(anchor.download), /^mind-\d{8}-\d{6}\.db$/)
  assert.match(toHtml(session.tree), new RegExp(t('backup_done')))
})

test('a backup the host refuses is reported as its own error instead of a download', async () => {
  const session = await mount({
    backup: () => ({
      ok: false,
      status: 500,
      headers: { get: () => 'application/json; charset=utf-8' },
      json: async () => ({ ok: false, error: '操作失败：数据库备份写入失败' }),
      blob: async () => new Blob([]),
    }),
  })
  const t = session.props.t
  click(byText(session.tree, t('muse_tab_settings'), (node) => node.props.role === 'tab'))
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  click(byText(session.tree, t('mind_set_advanced_title')))
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  click(byText(session.tree, t('mind_backup_btn')))
  session.tree = await rerender(session)

  assert.match(toHtml(session.tree), /数据库备份写入失败/)
  assert.equal(toHtml(session.tree).indexOf(t('backup_done')) < 0, true, 'a refused backup is not announced as saved')
})

test('a corrupt settings file leaves every switch read-only and says why', async () => {
  const session = await mount({
    get: () => ({ ok: false, code: 'settings_corrupt', error: '设置文件已损坏，请检查 panel-settings.json' }),
  })
  const t = session.props.t
  assert.match(toHtml(session.tree), new RegExp(t('err_settings_corrupt')))
  click(byText(session.tree, t('muse_tab_settings'), (node) => node.props.role === 'tab'))
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  click(byText(session.tree, t('mind_set_advanced_title')))
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  const switches = findAll(session.tree, (node) => node.type === 'button' && node.props.role === 'switch')
  assert.equal(switches.length, 7)
  for (const control of switches) assert.equal(control.props.disabled, true, 'a corrupt file cannot be written through')
  assert.match(toHtml(session.tree), /soul-errbox/)
  // Pressing a read-only switch anyway must not reach the route either.
  switches[0].props.onClick({ preventDefault() {}, stopPropagation() {}, target: switches[0], currentTarget: switches[0] })
  await rerender(session)
  assert.equal(opsOf(session.calls).length, 0, 'no write is attempted while the file is unreadable')
})

test('a vector leg that is off is announced in the status bar instead of failing silently', async () => {
  const session = await mount({ get: () => fullState({ status: { vector: 'off', db: 'ok' } }) })
  const t = session.props.t
  assert.match(toHtml(session.tree), new RegExp(t('status_vector_off')))
  const healthy = await mount({ get: () => fullState() })
  assert.equal(findAll(healthy.tree, (node) => typeof node.props.className === 'string' && node.props.className.indexOf('soul-statusbar') >= 0).length, 0, 'a healthy install shows no status bar')
})

test('the right-sidebar inspector lists the four documents and jumps into the workbench editor', async () => {
  const session = await mountSidebar()
  const t = session.props.t
  const ctx = {
    effects: [],
    effect(fn) { const dispose = fn(); if (typeof dispose === 'function') this.effects.push(dispose); return dispose },
    locale: { register() {}, bind() { return (key) => key } },
    slots: { inject(name, fn) { return fn() }, register() { return () => {} } },
    scopes: [],
    inject(deps, cb) { this.scopes.push({ deps, cb }) },
  }
  session.plugin.apply(ctx)
  assert.deepEqual(ctx.scopes.map((scope) => scope.deps.join('+')), ['layout', 'sidebarRightTabs'])

  const selected = []
  ctx.scopes[0].cb({ layout: { selectPanel(key) { selected.push(key); return true } } })

  let tree = session.tree
  const html = toHtml(tree)
  for (const name of ['IDENTITY.md', 'SOUL.md', 'MEMORY.md']) assert.match(html, new RegExp(name.replace('.', '\\.')))
  assert.match(html, /记住目标统一用中文/, 'the memory action stream renders')
  assert.match(html, new RegExp(t('mind_fresh_badge')), 'a document written seconds ago carries the fresh badge')
  assert.match(html, /soul-insp-quick-input/, 'the fixed quick-note bar sits under the stream')

  const editButtons = findAll(tree, (node) => node.type === 'button' && typeof node.props.className === 'string' && node.props.className.indexOf('soul-insp-edit-btn') >= 0)
  assert.equal(editButtons.length, 4)
  click(editButtons[1])
  assert.deepEqual(selected, ['dsh-mind'], 'the inspector asks the layout to open the workbench')

  tree = await session.mini.render(session.plugin.rightTab, session.props)
  const switchPill = findAll(tree, (node) => node.type === 'button' && node.props.role === 'switch')[0]
  click(switchPill)
  await flush()
  tree = await session.mini.render(session.plugin.rightTab, session.props)
  assert.ok(opsOf(session.calls).indexOf('set-enabled') >= 0, 'the inspector writes the same switch as the workbench')
  assert.match(textOf(tree), new RegExp(t('mind_global_paused_toast')))
})

test('the injected-document header folds, and folding hides the four rows', async () => {
  const session = await mountSidebar()
  const header = findAll(session.tree, (node) => node.props.className === 'soul-insp-sec-head toggle')[0]
  assert.ok(header, 'the injected-document title row is a button')
  assert.equal(header.props['aria-expanded'], 'true', 'it starts expanded')
  click(header)
  const folded = await session.mini.render(session.plugin.rightTab, session.props)
  assert.equal(findAll(folded, (node) => node.props.className === 'soul-insp-sec-head toggle')[0].props['aria-expanded'], 'false')
  assert.equal(findAll(folded, (node) => node.type === 'button' && typeof node.props.className === 'string' && node.props.className.indexOf('soul-insp-edit-btn') >= 0).length, 0)
  // The stream and the quick-note bar stay on the same screen.
  assert.match(toHtml(folded), /soul-insp-quick-input/)
})

test('the sidebar quick-note bar writes through op quick-note and never fires during IME composition', async () => {
  const session = await mountSidebar()
  const t = session.props.t
  const input = byClass(session.tree, 'soul-insp-quick-input')
  assert.equal(input.props.placeholder, t('mind_quick_placeholder_target', { 0: t('mind_quick_target_ws') }))

  input.props.onChange({ target: { value: '  用 pnpm test  ' } })
  const typed = await session.mini.render(session.plugin.rightTab, session.props)
  const live = byClass(typed, 'soul-insp-quick-input')

  live.props.onKeyDown({ key: 'Enter', isComposing: true, preventDefault() { throw new Error('composing must not submit') } })
  await flush()
  assert.equal(opsOf(session.calls).indexOf('quick-note'), -1, 'IME composition never submits')

  live.props.onKeyDown({ key: 'Enter', preventDefault() {} })
  await flush()
  const call = session.calls.find((entry) => entry.body && entry.body.op === 'quick-note')
  assert.ok(call, 'Enter posts the note')
  assert.equal(call.body.target, 'workspace', 'a note written inside a project defaults to project memory')
  assert.equal(call.body.text, '用 pnpm test')

  const after = await rerenderSidebar(session)
  assert.equal(byClass(after, 'soul-insp-quick-input').props.value, '', 'a successful write clears the input')
})

test('a quick note the secret guardrail refuses is reported in the sidebar itself', async () => {
  const session = await mountSidebar({
    post: () => ({ ok: false, code: 'secret_refused', error: '检测到密钥' }),
  })
  const t = session.props.t
  byClass(session.tree, 'soul-insp-quick-input').props.onChange({ target: { value: 'key sk-1234567890abcdefghijklmnop' } })
  const typed = await session.mini.render(session.plugin.rightTab, session.props)
  byClass(typed, 'soul-insp-quick-input').props.onKeyDown({ key: 'Enter', preventDefault() {} })
  await flush()
  const after = await session.mini.render(session.plugin.rightTab, session.props)
  assert.match(toHtml(after), new RegExp(t('err_secret_refused')))
  assert.equal(byClass(after, 'soul-insp-quick-input').props.value, 'key sk-1234567890abcdefghijklmnop', 'a refused note is not silently dropped')
})

test('an action expands in place and reverts through op revert-activity', async () => {
  const session = await mountSidebar()
  const t = session.props.t
  const rows = findAll(session.tree, (node) => node.type === 'button' && typeof node.props.className === 'string' && node.props.className.indexOf('soul-insp-act-btn') >= 0)
  assert.equal(rows.length, 4, 'every recorded memory action is listed')

  click(rows[0])
  const expanded = await session.mini.render(session.plugin.rightTab, session.props)
  const html = toHtml(expanded)
  assert.match(html, new RegExp(t('mind_act_before')))
  assert.match(html, /喜欢简洁。/, 'the replaced fragment shows the before text')
  assert.match(html, /喜欢极简。/, 'and the after text')

  click(byClass(expanded, 'soul-insp-act-revert'))
  await flush()
  const call = session.calls.find((entry) => entry.body && entry.body.op === 'revert-activity')
  assert.ok(call, 'the revert reaches the route')
  assert.equal(call.body.id, 3)

  // An already-reverted entry carries the weak marker and offers no second revert.
  const revertedRow = findAll(session.tree, (node) => typeof node.props.className === 'string' && node.props.className.split(/\s+/).indexOf('reverted') >= 0)[0]
  assert.ok(revertedRow, 'a reverted action is marked')
  assert.match(toHtml(revertedRow), new RegExp(t('mind_act_reverted')))
  click(findAll(revertedRow, (node) => node.type === 'button' && typeof node.props.className === 'string' && node.props.className.indexOf('soul-insp-act-btn') >= 0)[0])
  const reopened = await session.mini.render(session.plugin.rightTab, session.props)
  const body = findAll(reopened, (node) => typeof node.props.className === 'string' && node.props.className.indexOf('soul-insp-act-body') >= 0)
  assert.equal(body.length, 1, 'only the clicked action is open')
  assert.equal(findAll(reopened, (node) => typeof node.props.className === 'string' && node.props.className.indexOf('soul-insp-act-revert') >= 0).length, 0, 'a reverted action cannot be reverted twice')
})

test('the search and guard entries expand into their own evidence without any extra model call', async () => {
  const session = await mountSidebar()
  const t = session.props.t
  const rows = findAll(session.tree, (node) => node.type === 'button' && typeof node.props.className === 'string' && node.props.className.indexOf('soul-insp-act-btn') >= 0)
  click(rows[1])
  const searched = toHtml(await session.mini.render(session.plugin.rightTab, session.props))
  assert.match(searched, new RegExp(t('mind_act_query')))
  assert.match(searched, /下拉菜单/)
  assert.match(searched, /把下拉菜单宽度固定成 240px/, 'the hit preview renders')

  click(rows[2])
  const guarded = toHtml(await session.mini.render(session.plugin.rightTab, session.props))
  assert.match(guarded, new RegExp(t('mind_act_guard_rule')))
  assert.match(guarded, /OpenAI 密钥/)
  assert.equal(guarded.indexOf('sk-') < 0, true, 'a guard entry never echoes the secret itself')

  assert.deepEqual(opsOf(session.calls), [], 'expanding an action asks the host for nothing')
})

test('importing a reversible JSON export posts directly and keeps its undo toast', async () => {
  const session = await mount()
  const t = session.props.t
  click(byText(session.tree, t('muse_tab_settings'), (node) => node.props.role === 'tab'))
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  click(byText(session.tree, t('mind_set_advanced_title')))
  session.tree = await session.mini.render(session.plugin.panel, session.props)

  const picker = findAll(session.tree, (node) => node.type === 'input' && node.props.type === 'file' && String(node.props.accept || '').indexOf('json') >= 0)[0]
  assert.ok(picker, 'the settings page offers a hidden JSON file input')
  assert.equal(picker.props.accept, 'application/json,.json')

  const data = {
    version: 2,
    documents: {
      identity: '# IDENTITY\n- **Name**: 导入的\n',
      soul: '# 核心原则\n导入的原则。\n',
      globalMemory: '# 全体记忆\n导入的记忆。\n',
      workspaces: [{ scopeKey: 'demo-abc', workspaceName: 'demo', content: '# 本项目记忆\n导入的项目记忆。\n' }],
    },
  }
  picker.props.onChange({ target: { files: [{ text: async () => JSON.stringify(data) }] } })
  session.tree = await rerender(session)

  const call = session.calls.find((entry) => entry.body && entry.body.op === 'import-json')
  assert.ok(call, 'selecting the file imports it directly')
  assert.deepEqual(call.body.data, data)
  assert.match(toHtml(session.tree), new RegExp(t('mind_import_done', { 0: 4 })))

  // A file that is not a JSON export never reaches the route.
  const callsBefore = session.calls.length
  picker.props.onChange({ target: { files: [{ text: async () => 'not json at all' }] } })
  session.tree = await rerender(session)
  assert.equal(session.calls.length, callsBefore, 'an unparseable file posts nothing')
  assert.match(toHtml(session.tree), new RegExp(t('mind_import_invalid')))
})

test('the client speaks only declared panel operations and carries no legacy dsh-soul code', () => {
  const source = readFileSync(clientPath, 'utf8')
  const ops = new Set()
  for (const m of source.matchAll(/op: *'([a-z-]+)'/g)) ops.add(m[1])
  assert.deepEqual([...ops].sort(), [...PANEL_OPS].sort())
  for (const gone of [
    'renderMemoryPage', 'renderIdentityPage', 'renderFeedPage', 'renderRawsPage', 'renderSettingsPage',
    'renderTopbar', 'renderInjectView', 'renderCheckupSection', 'renderEvoModal', 'renderNoteModal',
    'renderAddModal', 'renderMatrixSection', 'TopBarView', 'healthChips', 'EXTRACT_LAG_MS', 'rawJump',
    'appendPage', 'pagedGroupOf', 'sortEntries', 'evoErrorTextOf', 'menuNextIndex', 'matchesFilters',
    'B_CSS', 'DETAIL_CSS', 'DETAIL_ACTION_CSS', 'DETAIL_EDITOR_CSS', 'DETAIL_SOURCE_CSS', 'SELECT_OPTION_CSS',
  ]) {
    assert.equal(new RegExp('\\b' + gone + '\\b').test(source), false, gone + ' is gone')
  }
})

test('L1 topic shards load on demand, navigate via internal links, create and delete cleanly', async () => {
  const session = await mount()
  const t = session.props.t
  // Click global MEMORY.md and follow its inline [topics/部署规范.md](topics/部署规范.md) link
  const globalBtn = findAll(session.tree, (node) => node.type === 'button' && typeof node.props.className === 'string' && node.props.className.indexOf('soul-wb-nav-item') >= 0 && textOf(node).indexOf('MEMORY.md') >= 0)[0]
  click(globalBtn)
  session.tree = await rerender(session)
  const topicLink = byClass(session.tree, 'soul-md-topic-link')
  assert.ok(topicLink, 'inline [topics/xxx.md] link renders as interactive button')
  click(topicLink)
  session.tree = await rerender(session)
  assert.ok(session.calls.some((c) => c.body === null && c.url.indexOf('view=topic') >= 0), 'topic content loads lazily on demand')
  assert.match(toHtml(session.tree), /先跑检查脚本/)

  // Delete topic goes through confirm dialog first
  click(byText(session.tree, t('mind_topic_delete')))
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  const dialog = byClass(session.tree, 'soul-modal')
  assert.ok(dialog)
  click(findAll(dialog, (node) => node.type === 'button' && node.props.className === 'soul-btn right danger')[0])
  session.tree = await rerender(session)
  assert.ok(opsOf(session.calls).indexOf('topic-delete') >= 0)
  const healthCallsBeforeCreate = session.calls.filter((c) => c.url.indexOf('view=health') >= 0).length

  // Create a new topic via modal
  click(byText(session.tree, t('mind_topic_new')))
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  const nameInput = findAll(session.tree, (node) => node.type === 'input' && node.props.id === 'soul-new-topic-name')[0]
  assert.ok(nameInput)
  nameInput.props.onChange({ target: { value: '数据库选型' } })
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  click(byText(session.tree, t('mind_topic_create_btn')))
  session.tree = await rerender(session)
  const created = session.calls.find((c) => c.body && c.body.op === 'topic-save')
  assert.ok(created)
  assert.equal(created.body.topic, '数据库选型')
  assert.ok(
    session.calls.filter((c) => c.url.indexOf('view=health') >= 0).length > healthCallsBeforeCreate,
    'creating a topic refreshes health diagnostics',
  )
})

test('the topic rows read as compact single-row sub-items: bare topic name, no hash and no .md suffix, path on hover', async () => {
  const session = await mount()
  const carets = findAll(session.tree, (n) => n.type === 'button' && typeof n.props.className === 'string' && n.props.className.indexOf('soul-wb-ws-caret') >= 0)
  for (const caret of carets) click(caret)
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  const rows = findAll(session.tree, (n) => n.type === 'button' && typeof n.props.className === 'string' && n.props.className.indexOf('soul-wb-nav-item topic') >= 0)
  assert.equal(rows.length, 2, 'global + workspace topic rows')
  for (const row of rows) {
    assert.equal(textOf(row).indexOf('#') < 0, true, 'no hash prefix')
    assert.equal(textOf(row).indexOf('.md') < 0, true, 'no .md suffix')
    assert.equal(textOf(row).indexOf('专题分片') < 0, true, 'no redundant 专题分片 subtitle on compact topic row')
    assert.match(String(row.props.title), /\.md$/, 'the full path sits on the title attribute')
  }
})

test('global and workspace topic shards start collapsed and their carets expand/collapse them', async () => {
  const session = await mount()
  const topicRows = () => findAll(session.tree, (n) => n.type === 'button' && typeof n.props.className === 'string' && n.props.className.indexOf('soul-wb-nav-item topic') >= 0)
  const carets = () => findAll(session.tree, (n) => n.type === 'button' && typeof n.props.className === 'string' && n.props.className.indexOf('soul-wb-ws-caret') >= 0)
  assert.equal(topicRows().length, 0, 'both global and workspace shard groups start collapsed')
  assert.equal(carets().length, 2, 'global MEMORY.md and the workspace with shards each carry a caret')
  assert.equal(carets()[0].props['aria-expanded'], 'false', 'global group starts collapsed')
  assert.equal(carets()[1].props['aria-expanded'], 'false', 'workspace group starts collapsed')
  click(carets()[0])
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  assert.equal(topicRows().length, 1, 'global caret expands the global shards')
  assert.equal(carets()[0].props['aria-expanded'], 'true', 'global caret reports expanded state')
  click(carets()[1])
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  assert.equal(topicRows().length, 2, 'workspace caret expands the workspace shards')
  assert.equal(carets()[1].props['aria-expanded'], 'true', 'workspace caret reports expanded state')
  click(carets()[0])
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  assert.equal(topicRows().length, 1, 'global caret collapses the global shards back')
  assert.equal(carets()[0].props['aria-expanded'], 'false')
})

test('a group holding the open shard starts expanded and collapsing it selects the workspace MEMORY.md', async () => {
  const session = await mount()
  const carets = () => findAll(session.tree, (n) => n.type === 'button' && typeof n.props.className === 'string' && n.props.className.indexOf('soul-wb-ws-caret') >= 0)
  const shardRows = () => findAll(session.tree, (n) => n.type === 'button' && typeof n.props.className === 'string' && n.props.className.indexOf('soul-wb-nav-item topic') >= 0 && textOf(n).indexOf('踩坑记录') >= 0)
  click(carets()[1])
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  click(shardRows()[0])
  session.tree = await rerender(session)
  assert.equal(carets()[1].props['aria-expanded'], 'true', 'the group holding the open shard is expanded')
  click(carets()[1])
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  assert.equal(shardRows().length, 0, 'collapsing hides the shard rows')
  const active = findAll(session.tree, (n) => n.type === 'button' && typeof n.props.className === 'string' && n.props.className.indexOf('soul-wb-nav-item') >= 0 && n.props.className.indexOf('active') >= 0)[0]
  assert.ok(active, 'something stays selected')
  assert.match(textOf(active), /demo/, 'the selection moved to the workspace MEMORY.md')
})

test('a manually collapsed group reopens when one of its shards is opened from the command palette', async () => {
  const session = await mount()
  const carets = () => findAll(session.tree, (n) => n.type === 'button' && typeof n.props.className === 'string' && n.props.className.indexOf('soul-wb-ws-caret') >= 0)
  const shardRows = () => findAll(session.tree, (n) => n.type === 'button' && typeof n.props.className === 'string' && n.props.className.indexOf('soul-wb-nav-item topic') >= 0 && textOf(n).indexOf('踩坑记录') >= 0)
  click(carets()[1])
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  click(carets()[1])
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  assert.equal(carets()[1].props['aria-expanded'], 'false', 'the group is manually collapsed')

  click(byClass(session.tree, 'soul-cmdk-btn'))
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  const cmdInput = findAll(session.tree, (n) => n.type === 'input' && n.props.id === 'soul-cmdk-input')[0]
  assert.ok(cmdInput, 'command palette input mounts')
  cmdInput.props.onChange({ target: { value: '踩坑记录' } })
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  const option = findAll(session.tree, (n) => n.type === 'button' && n.props.role === 'option' && textOf(n).indexOf('踩坑记录') >= 0)[0]
  assert.ok(option, 'the palette lists the workspace shard')
  click(option)
  session.tree = await rerender(session)
  assert.equal(shardRows().length, 1, 'the collapsed group reopens for the shard opened from outside')
  assert.equal(carets()[1].props['aria-expanded'], 'true')
})

test('filtering forces every topic group open and hides the caret', async () => {
  const session = await mount()
  const t = session.props.t
  const filterInput = findAll(session.tree, (n) => n.type === 'input' && n.props.placeholder === t('mind_doc_filter_placeholder'))[0]
  assert.ok(filterInput, 'the filter box mounts')
  filterInput.props.onChange({ target: { value: '踩坑记录' } })
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  const shardRows = findAll(session.tree, (n) => n.type === 'button' && typeof n.props.className === 'string' && n.props.className.indexOf('soul-wb-nav-item topic') >= 0 && textOf(n).indexOf('踩坑记录') >= 0)
  assert.equal(shardRows.length, 1, 'the matching shard shows without expanding anything by hand')
  assert.equal(findAll(session.tree, (n) => n.type === 'button' && typeof n.props.className === 'string' && n.props.className.indexOf('soul-wb-ws-caret') >= 0).length, 0, 'no caret while filtering')
})

test('a workspace without topic shards renders no caret', async () => {
  const session = await mount()
  const carets = findAll(session.tree, (n) => n.type === 'button' && typeof n.props.className === 'string' && n.props.className.indexOf('soul-wb-ws-caret') >= 0)
  assert.equal(carets.length, 2, 'only global MEMORY.md and the workspace that owns shards get carets')
})

test('a collapsed group with an unsaved shard keeps a dirty dot on the workspace row', async () => {
  const session = await mount()
  const t = session.props.t
  const carets = () => findAll(session.tree, (n) => n.type === 'button' && typeof n.props.className === 'string' && n.props.className.indexOf('soul-wb-ws-caret') >= 0)
  const shardRows = () => findAll(session.tree, (n) => n.type === 'button' && typeof n.props.className === 'string' && n.props.className.indexOf('soul-wb-nav-item topic') >= 0 && textOf(n).indexOf('踩坑记录') >= 0)
  click(carets()[1])
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  click(shardRows()[0])
  session.tree = await rerender(session)
  click(byText(session.tree, t('mind_mode_edit')))
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  const editor = findAll(session.tree, (n) => n.type === 'textarea')[0]
  assert.ok(editor, 'the shard editor is a textarea in edit mode')
  editor.props.onChange({ target: { value: '# 踩坑记录\n改过\n' } })
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  click(carets()[1])
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  const wsRow = findAll(session.tree, (n) => n.type === 'button' && typeof n.props.className === 'string' && n.props.className.indexOf('soul-wb-nav-item') >= 0 && textOf(n).indexOf('demo') >= 0)[0]
  assert.ok(wsRow, 'the workspace row is listed')
  assert.ok(findAll(wsRow, (n) => typeof n.props.className === 'string' && n.props.className.indexOf('soul-wb-dot-dirty') >= 0).length > 0, 'the collapsed group still advertises the unsaved shard')
})

test('one-click consolidation opens dry-run preview first and applies only on confirmation', async () => {
  const session = await mount()
  const t = session.props.t
  const globalBtn = findAll(session.tree, (node) => node.type === 'button' && typeof node.props.className === 'string' && node.props.className.indexOf('soul-wb-nav-item') >= 0 && textOf(node).indexOf('MEMORY.md') >= 0)[0]
  click(globalBtn)
  session.tree = await rerender(session)

  click(byText(session.tree, t('mind_consolidate_btn')))
  session.tree = await rerender(session)
  const dryCall = session.calls.find((c) => c.body && c.body.op === 'consolidate' && c.body.dryRun === true)
  assert.ok(dryCall, 'opening consolidate triggers dryRun preview')
  assert.equal(session.calls.some((c) => c.body && c.body.op === 'consolidate' && c.body.dryRun === false), false, 'does not mutate before confirmation')
  const html = toHtml(session.tree)
  assert.match(html, /3200 → 2100/)
  assert.match(html, /jest/)

  click(byText(session.tree, t('mind_consolidate_confirm')))
  session.tree = await rerender(session)
  const applyCall = session.calls.find((c) => c.body && c.body.op === 'consolidate' && c.body.dryRun === false)
  assert.ok(applyCall, 'confirmation executes real consolidation')
  assert.match(toHtml(session.tree), /去重 2 条/)
})

test('timeline view shows bi-temporal evolution rail, entity links, source quote jump, pin, and revision', async () => {
  const session = await mount()
  const t = session.props.t
  click(byText(session.tree, t('muse_tab_timeline'), (node) => node.props.role === 'tab'))
  session.tree = await rerender(session)
  const fullReads = () => session.calls.filter((call) => call.body === null && call.url === '/api/dsh-mind/memory').length
  const fullReadsBefore = fullReads()
  const html = toHtml(session.tree)
  assert.match(html, /存储架构 · 数据库/)
  assert.match(html, /PostgreSQL/, 'superseded historical value renders on the evolution rail')
  assert.match(html, /SQLite WAL/, 'active value renders on the evolution rail')

  // Toggle pin (via overflow menu)
  click(byClass(session.tree, 'soul-tl-more-btn'))
  session.tree = await rerender(session)
  click(byText(session.tree, t('mind_tl_unpin_btn')))
  session.tree = await rerender(session)
  assert.ok(session.calls.some((c) => c.body && c.body.op === 'fact-pin' && c.body.id === 'f_2' && c.body.pinned === false))
  assert.equal(fullReads(), fullReadsBefore, 'pinning a fact does not reload the whole panel')

  // Inline revise (via overflow menu)
  click(byClass(session.tree, 'soul-tl-more-btn'))
  session.tree = await rerender(session)
  click(byText(session.tree, t('mind_tl_revise_btn')))
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  const revInput = findAll(session.tree, (node) => node.type === 'textarea' && node.props.placeholder === t('mind_tl_revise_placeholder'))[0]
  assert.ok(revInput)
  revInput.props.onChange({ target: { value: 'SQLite WAL + mmap 128MB' } })
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  click(byText(session.tree, t('save')))
  session.tree = await rerender(session)
  const upsert = session.calls.find((c) => c.body && c.body.op === 'fact-upsert')
  assert.ok(upsert)
  assert.equal(upsert.body.object, 'SQLite WAL + mmap 128MB')
  assert.equal(fullReads(), fullReadsBefore, 'revising a fact does not reload the whole panel')

  // Jump from source raw into Quotes tab
  click(byText(session.tree, t('mind_tl_jump_raw')))
  session.tree = await rerender(session)
  assert.ok(session.calls.some((c) => c.body === null && c.url.indexOf('raws=1') >= 0))
})

test('timeline opens with inline detail and appends cursor pages without refetching the first page', async () => {
  const first = {
    id: 'f_page_1', scopeKind: 'person', scopeKey: '', workspaceName: '全体记忆',
    subject: '第一主题', predicate: '结论', object: '第一页结论', validFrom: NOW - 2000, validTo: null,
    active: true, pinned: false, versionCount: 1, sourceRawIds: [],
  }
  const second = {
    id: 'f_page_2', scopeKind: 'person', scopeKey: '', workspaceName: '全体记忆',
    subject: '第二主题', predicate: '结论', object: '第二页结论', validFrom: NOW - 1000, validTo: null,
    active: true, pinned: false, versionCount: 1, sourceRawIds: [],
  }
  const timelinePage = (rows, extra) => Object.assign({
    ok: true, rows, total: 2, counts: { active: 2, superseded: 0, all: 2 },
    months: ['2026-12'], hasMore: false, nextCursor: null, revision: 'rev-1',
  }, extra || {})
  const session = await mount({
    get: (url) => {
      if (url.indexOf('view=timeline') >= 0) {
        if (url.indexOf('cursor=cur-1') >= 0) return timelinePage([second])
        return timelinePage([first], {
          hasMore: true,
          nextCursor: 'cur-1',
          detail: { rowId: first.id, history: [first], entities: [], neighbors: [], sourceRaws: [] },
        })
      }
      if (url.indexOf('view=fact-history') >= 0) {
        if (url.indexOf(encodeURIComponent('第二主题')) >= 0) {
          return { ok: true, history: [second], entities: [], neighbors: [], sourceRaws: [] }
        }
        return { ok: true, history: [first], entities: [], neighbors: [], sourceRaws: [] }
      }
      return fullState()
    },
  })
  const t = session.props.t
  click(byText(session.tree, t('muse_tab_timeline'), (node) => node.props.role === 'tab'))
  session.tree = await rerender(session)
  const firstLoad = session.calls.find((call) => call.url.indexOf('view=timeline') >= 0)
  assert.match(firstLoad.url, /includeDetail=1/)
  assert.equal(session.calls.some((call) => call.url.indexOf('view=fact-history') >= 0), false, 'the first detail arrives with the list')
  assert.match(toHtml(session.tree), /第一页结论/)

  click(byClass(session.tree, 'soul-raws-more'))
  session.tree = await rerender(session)
  const appendCall = session.calls.filter((call) => call.url.indexOf('view=timeline') >= 0).pop()
  assert.match(appendCall.url, /cursor=cur-1/)
  assert.match(appendCall.url, /revision=rev-1/)
  assert.match(appendCall.url, /limit=50/)
  assert.equal(appendCall.url.indexOf('limit=100'), -1, 'load-more keeps the page size fixed')
  const html = toHtml(session.tree)
  assert.match(html, /第一页结论/)
  assert.match(html, /第二页结论/)

  const secondButton = findAll(session.tree, (node) => node.type === 'button' && textOf(node).indexOf('第二页结论') >= 0)[0]
  click(secondButton)
  session.tree = await rerender(session)
  assert.ok(session.calls.some((call) => call.url.indexOf('view=fact-history') >= 0 && call.url.indexOf(encodeURIComponent('第二主题')) >= 0))
})

test('a stale timeline cursor restarts from page one instead of concatenating snapshots', async () => {
  const oldRow = {
    id: 'f_old', scopeKind: 'person', scopeKey: '', subject: '旧主题', predicate: '结论', object: '旧快照',
    validFrom: NOW - 2000, validTo: null, active: true, pinned: false, versionCount: 1, sourceRawIds: [],
  }
  const newRow = {
    id: 'f_new', scopeKind: 'person', scopeKey: '', subject: '新主题', predicate: '结论', object: '新快照',
    validFrom: NOW - 1000, validTo: null, active: true, pinned: false, versionCount: 1, sourceRawIds: [],
  }
  let staleServed = false
  const session = await mount({
    get: (url) => {
      if (url.indexOf('view=timeline') >= 0) {
        if (url.indexOf('cursor=cursor-old') >= 0 && !staleServed) {
          staleServed = true
          return { ok: false, code: 'timeline_stale', error: 'changed' }
        }
        if (staleServed) {
          return { ok: true, rows: [newRow], total: 1, counts: { active: 1, superseded: 0, all: 1 }, months: ['2026-12'], hasMore: false, nextCursor: null, revision: 'rev-2' }
        }
        return { ok: true, rows: [oldRow], total: 2, counts: { active: 2, superseded: 0, all: 2 }, months: ['2026-12'], hasMore: true, nextCursor: 'cursor-old', revision: 'rev-1' }
      }
      return fullState()
    },
  })
  const t = session.props.t
  click(byText(session.tree, t('muse_tab_timeline'), (node) => node.props.role === 'tab'))
  session.tree = await rerender(session)
  click(byClass(session.tree, 'soul-raws-more'))
  session.tree = await rerender(session)
  const timelineCalls = session.calls.filter((call) => call.url.indexOf('view=timeline') >= 0)
  assert.equal(timelineCalls.some((call) => call.url.indexOf('cursor=cursor-old') >= 0), true)
  assert.equal(timelineCalls.some((call) => call.url.indexOf('cursor=') < 0 && call.url.indexOf('includeDetail=1') >= 0), true)
  const html = toHtml(session.tree)
  assert.match(html, /新快照/)
  assert.equal(html.indexOf('旧快照'), -1, 'rows from the old snapshot are not mixed with the restarted page')
})

test('quotes page supports time windows, engineering digests, and Ctrl+K command palette', async () => {
  const session = await mount()
  const t = session.props.t
  click(byText(session.tree, t('muse_tab_raws'), (node) => node.props.role === 'tab'))
  session.tree = await rerender(session)

  click(byClass(session.tree, 'raw-days-trigger'))
  session.tree = await rerender(session)
  click(byText(session.tree, t('mind_raw_days_7')))
  session.tree = await rerender(session)
  assert.ok(session.calls.some((c) => c.body === null && c.url.indexOf('days=7') >= 0), '7-day filter passes days=7')

  click(byText(session.tree, t('mind_raw_filter_digests')))
  session.tree = await rerender(session)
  assert.ok(session.calls.some((c) => c.body === null && c.url.indexOf('view=digests') >= 0))
  assert.match(toHtml(session.tree), /SQLITE_BUSY/)
  const digestInput = findAll(session.tree, (node) => node.type === 'input' && node.props.id === 'soul-raw-search')[0]
  assert.equal(digestInput.props.placeholder, t('mind_raw_search_placeholder_digest'), 'digest search advertises what it searches')

  // Open Command Palette and jump to Consolidate
  click(byClass(session.tree, 'soul-cmdk-btn'))
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  const cmdInput = findAll(session.tree, (node) => node.type === 'input' && node.props.id === 'soul-cmdk-input')[0]
  assert.ok(cmdInput, 'command palette input mounts')
  cmdInput.props.onChange({ target: { value: '整理' } })
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  const firstOpt = findAll(session.tree, (node) => node.type === 'button' && node.props.role === 'option')[0]
  assert.ok(firstOpt)
  click(firstOpt)
  session.tree = await rerender(session)
  assert.ok(session.calls.some((c) => c.body && c.body.op === 'consolidate' && c.body.dryRun === true))
})

test('right sidebar uses lightweight view=inspector, shows L1 topics, expands consolidate/fact activities, and surfaces tidy trigger near budget', async () => {
  const richState = fullState()
  richState.muse.globalMemory.content = '# 全体记忆\n' + '很长的一段项目经验积累。'.repeat(240)
  richState.muse.activity.unshift(
    {
      id: 99,
      ts: NOW - 5_000,
      actor: 'system',
      kind: 'consolidate',
      title: '完成了记忆整理',
      subtitle: '去重 2 条 · 拆页 1 个 · 事实 3 条',
      target: 'global-memory',
      reverted: false,
      detail: { deduplicated: 2, shardedTopics: ['部署规范'], factsSynced: 3, edgesRemoved: 4 },
    },
    {
      id: 98,
      ts: NOW - 10_000,
      actor: 'user',
      kind: 'fact_write',
      title: '修订了事实：存储架构 · 数据库',
      subtitle: 'SQLite WAL',
      target: 'global-memory',
      reverted: false,
      detail: { subject: '存储架构', predicate: '数据库', object: 'SQLite WAL' },
    },
  )
  const session = await mountSidebar({ get: () => richState })
  const t = session.props.t
  assert.ok(session.calls.some((c) => c.body === null && c.url.indexOf('view=inspector') >= 0), 'sidebar uses lightweight view=inspector')
  const html = toHtml(session.tree)
  assert.match(html, /#部署规范/, 'active L1 topic shard shows in sidebar')
  assert.match(html, /soul-insp-tidy-btn/, 'over-85% budget surfaces one-click tidy button')

  // Expand consolidate activity
  const actRows = findAll(session.tree, (node) => node.type === 'button' && typeof node.props.className === 'string' && node.props.className.indexOf('soul-insp-act-btn') >= 0)
  click(actRows[0])
  const consHtml = toHtml(await session.mini.render(session.plugin.rightTab, session.props))
  assert.match(consHtml, /去重 2 条，拆片 1 个，同步事实 3 条/)
  assert.match(consHtml, /#部署规范/)

  // Expand fact_write activity
  click(actRows[1])
  const factHtml = toHtml(await session.mini.render(session.plugin.rightTab, session.props))
  assert.match(factHtml, /SQLite WAL/)
  assert.match(factHtml, new RegExp(t('mind_insp_view_timeline')))
})

test('an inline topic link whose slug is not valid percent-encoding still renders as a button', async () => {
  const state = fullState()
  state.muse.globalMemory.content = '# 全体记忆\n- 详见：[进度](topics/100%-done.md)\n'
  const session = await mount({ get: () => state })
  const globalBtn = findAll(session.tree, (node) => node.type === 'button' && typeof node.props.className === 'string' && node.props.className.indexOf('soul-wb-nav-item') >= 0 && textOf(node).indexOf('MEMORY.md') >= 0)[0]
  click(globalBtn)
  session.tree = await rerender(session)
  const topicLink = byClass(session.tree, 'soul-md-topic-link')
  assert.ok(topicLink, 'the link renders as an interactive topic button instead of throwing URIError')
  assert.equal(textOf(topicLink), '进度')
  assert.equal(typeof topicLink.props.onClick, 'function')
})


test('an approximate semantic page keeps a load-more button without a bogus remaining count', async () => {
  const rows = Array.from({ length: 50 }, (_, i) => rawRow({ id: 'r' + i, text: '第 ' + i + ' 条原话' }))
  const page = rawPage({ rows, raws: rows, total: 51, hasMore: true, approximateTotal: true })
  const session = await mount({ get: (url) => (url.indexOf('raws=1') >= 0 ? page : fullState()) })
  const t = session.props.t
  click(byText(session.tree, t('muse_tab_raws'), (node) => node.props.role === 'tab'))
  session.tree = await rerender(session)
  const more = byClass(session.tree, 'soul-raws-more')
  assert.ok(more, 'the load-more button still renders for an approximate total')
  assert.equal(textOf(more), '加载更多')
  assert.equal(textOf(more).indexOf('还有'), -1, 'no bogus remaining count is shown')
})

test('the settings page reports whether the memory tools reached the model', async () => {
  const live = await mount()
  const t = live.props.t
  click(byText(live.tree, t('muse_tab_settings'), (node) => node.props.role === 'tab'))
  live.tree = await rerender(live)
  click(byText(live.tree, t('mind_set_advanced_title')))
  live.tree = await rerender(live)
  assert.ok(
    textOf(live.tree).includes(t('mind_set_tools_ok', { 0: 5, 1: 5 })),
    'a complete mount reads as registered',
  )

  const off = await mount({
    get: () =>
      fullState({
        status: {
          vector: 'on',
          db: 'ok',
          tools: { live: false, okCount: 0, total: 5, globalError: 'ctx.tools.register 不可用', failures: {} },
        },
      }),
  })
  click(byText(off.tree, t('muse_tab_settings'), (node) => node.props.role === 'tab'))
  off.tree = await rerender(off)
  click(byText(off.tree, t('mind_set_advanced_title')))
  off.tree = await rerender(off)
  const text = textOf(off.tree)
  assert.ok(text.includes(t('mind_set_tools_off', { 0: 0, 1: 5 })), 'a missing tools service is reported')
  assert.ok(text.includes('ctx.tools.register 不可用'), 'the reason reaches the settings page')
})

test('the settings page mirrors a saved rawSlim of false, and one click turns slimming back on', async () => {
  const session = await mount({ get: () => fullState({ settings: { enabled: true, rawSlim: false, rawKeepDays: 7, trashDays: 30 } }) })
  const t = session.props.t
  click(byText(session.tree, t('muse_tab_settings'), (node) => node.props.role === 'tab'))
  session.tree = await rerender(session)
  click(byText(session.tree, t('mind_set_advanced_title')))
  session.tree = await rerender(session)

  const slim = findAll(session.tree, (node) => node.type === 'button' && node.props.role === 'switch' && node.props['aria-label'] === t('raw_slim_label'))[0]
  assert.ok(slim, 'the quote-slimming switch is on the settings page')
  assert.equal(slim.props['aria-checked'], 'false', 'the switch mirrors the saved setting instead of defaulting to on')

  click(slim)
  session.tree = await rerender(session)
  const slimCalls = session.calls.filter((call) => call.body && call.body.op === 'set-raw-slim')
  assert.equal(slimCalls.length, 1, 'exactly one write, no wasted duplicate')
  assert.deepEqual(slimCalls[0].body, { op: 'set-raw-slim', rawSlim: true })
})

test('emptying the recycle bin from the settings page asks first, like the quotes page', async () => {
  const session = await mount()
  const t = session.props.t
  click(byText(session.tree, t('muse_tab_settings'), (node) => node.props.role === 'tab'))
  session.tree = await rerender(session)
  click(byText(session.tree, t('mind_set_advanced_title')))
  session.tree = await rerender(session)

  click(byText(session.tree, t('purge_trash')))
  session.tree = await rerender(session)
  const dialog = byClass(session.tree, 'soul-modal')
  assert.ok(dialog, 'a confirmation dialog opens before anything is purged')
  assert.ok(textOf(dialog).includes(t('trash_modal_title_all')), 'uses the shared TrashActionModal')
  assert.equal(session.calls.filter((call) => call.body && call.body.op === 'purge-trash' && call.body.dryRun !== true).length, 0, 'nothing is purged before the confirmation')

  click(findAll(dialog, (node) => node.type === 'button' && node.props.className === 'soul-btn right danger')[0])
  session.tree = await rerender(session)
  assert.equal(session.calls.filter((call) => call.body && call.body.op === 'purge-trash' && call.body.dryRun !== true).length, 1, 'the confirmation empties the bin')
})

test('consolidating from the command palette while the timeline tab is open re-reads the fact list', async () => {
  const session = await mount()
  const t = session.props.t
  click(byText(session.tree, t('muse_tab_timeline'), (node) => node.props.role === 'tab'))
  session.tree = await rerender(session)
  const timelineReads = () => session.calls.filter((call) => call.body === null && call.url.indexOf('view=timeline') >= 0).length
  const before = timelineReads()
  assert.ok(before > 0, 'opening the timeline reads the facts')

  // The user stays on the timeline and runs 整理记忆 through Ctrl+K.
  click(byClass(session.tree, 'soul-cmdk-btn'))
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  const cmdInput = findAll(session.tree, (node) => node.type === 'input' && node.props.id === 'soul-cmdk-input')[0]
  assert.ok(cmdInput, 'command palette input mounts')
  cmdInput.props.onChange({ target: { value: '整理' } })
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  click(findAll(session.tree, (node) => node.type === 'button' && node.props.role === 'option')[0])
  session.tree = await rerender(session)
  assert.ok(session.calls.some((call) => call.body && call.body.op === 'consolidate' && call.body.dryRun === true), 'the palette opens the dry-run preview')

  click(byText(session.tree, t('mind_consolidate_confirm')))
  session.tree = await rerender(session)

  assert.ok(session.calls.some((call) => call.body && call.body.op === 'consolidate' && call.body.dryRun === false), 'consolidation was applied')
  assert.ok(timelineReads() > before, 'the timeline re-reads after consolidation without leaving the tab')
})

test('openConsolidateModal sends the currently viewed workspace scopeKey for dry-run and apply', async () => {
  const session = await mount()
  const t = session.props.t
  const wsBtn = findAll(
    session.tree,
    (node) =>
      node.type === 'button' &&
      typeof node.props.className === 'string' &&
      node.props.className.indexOf('soul-wb-nav-item') >= 0 &&
      textOf(node).indexOf('demo') >= 0,
  )[0]
  assert.ok(wsBtn, 'workspace nav item renders')
  click(wsBtn)
  session.tree = await rerender(session)

  click(byText(session.tree, t('mind_consolidate_btn')))
  session.tree = await rerender(session)
  const dryCall = session.calls.find((c) => c.body && c.body.op === 'consolidate' && c.body.dryRun === true)
  assert.ok(dryCall, 'dry-run consolidate triggered')
  assert.equal(dryCall.body.scopeKey, 'demo-abc', 'viewed workspace scopeKey is passed on dry-run')

  click(byText(session.tree, t('mind_consolidate_confirm')))
  const fullLoadsBeforeApply = session.calls.filter((c) => c.body === null).length
  session.tree = await rerender(session)
  const applyCall = session.calls.find((c) => c.body && c.body.op === 'consolidate' && c.body.dryRun === false)
  assert.ok(applyCall, 'apply consolidate triggered')
  assert.equal(applyCall.body.scopeKey, 'demo-abc', 'viewed workspace scopeKey is passed on confirm')
  assert.ok(
    session.calls.filter((c) => c.body === null).length > fullLoadsBeforeApply,
    'applying consolidation reloads the full workbench state',
  )
})

test('workbench global status pill pauses directly and reassures that local files stay intact', async () => {
  const session = await mount()
  const t = session.props.t
  let tree = session.tree
  let pill = byClass(tree, 'soul-muse-status-pill')
  assert.ok(pill, 'the workbench status pill renders')
  click(pill)
  tree = await rerender(session)
  assert.equal(byClass(tree, 'soul-modal'), undefined, 'a reversible pause does not open a blocking dialog')
  const call = session.calls.find((entry) => entry.body && entry.body.op === 'set-enabled')
  assert.ok(call, 'the switch posts immediately')
  assert.equal(call.body.enabled, false)
  assert.match(toHtml(session.tree), new RegExp(t('mind_global_paused_toast')))
})

test('workbench status pill is disabled no-op when settings are corrupt', async () => {
  const session = await mount({
    get: () => ({ ok: false, code: 'settings_corrupt', error: '设置文件已损坏，请检查 panel-settings.json' }),
  })
  const pill = byClass(session.tree, 'soul-muse-status-pill')
  assert.ok(pill)
  assert.equal(pill.props.disabled, true)
  pill.props.onClick({ preventDefault() {}, stopPropagation() {}, target: pill, currentTarget: pill })
  session.tree = await rerender(session)
  assert.equal(byClass(session.tree, 'soul-modal'), undefined, 'no confirmation opens while settings are unreadable')
  assert.equal(session.calls.filter((call) => call.body && call.body.op === 'set-enabled').length, 0)
})

test('right sidebar renders the four session modes and pauses global memory directly', async () => {
  const session = await mountSidebar()
  const t = session.props.t
  const legend = byClass(session.tree, 'soul-insp-session-legend')
  assert.ok(legend, 'the session mode legend is always visible')
  assert.match(textOf(legend), /只记不翻/)
  assert.match(textOf(legend), /暂停/)
  assert.match(textOf(legend), /只读不写/)

  click(byClass(session.tree, 'soul-muse-status-pill'))
  let tree = await rerenderSidebar(session)
  const call = session.calls.find((entry) => entry.body && entry.body.op === 'set-enabled')
  assert.ok(call)
  assert.equal(call.body.enabled, false)
  assert.match(textOf(tree), new RegExp(t('mind_global_paused_toast')))
})

test('timeline retract preview always syncs matching docs with no split-brain opt-out', async () => {
  const affectedDocs = [{ path: '/home/user/.dsh/mind/MEMORY.md', label: 'MEMORY.md', removedBlocks: ['- **数据库**：SQLite WAL'] }]
  const session = await mount({
    post: (body) => {
      if (body.op === 'fact-retract') {
        if (body.dryRun === true) return { ok: true, preview: true, fact: { id: body.id }, affectedDocs }
        return { ok: true, fact: { id: body.id }, docSynced: body.syncDocs === true, affectedDocs: body.syncDocs === true ? affectedDocs : [] }
      }
      return postAnswer(body)
    },
  })
  const t = session.props.t
  click(byText(session.tree, t('muse_tab_timeline'), (node) => node.props.role === 'tab'))
  session.tree = await rerender(session)

  click(byClass(session.tree, 'soul-tl-more-btn'))
  session.tree = await rerender(session)
  click(byText(session.tree, t('mind_tl_retract_btn')))
  session.tree = await rerender(session)
  const dry = session.calls.find((call) => call.body && call.body.op === 'fact-retract' && call.body.dryRun === true)
  assert.ok(dry, 'retract asks the backend for a dry-run preview first')
  assert.equal(dry.body.id, 'f_2')
  assert.equal(session.calls.some((call) => call.body && call.body.op === 'fact-retract' && call.body.dryRun !== true), false, 'nothing mutates before confirmation')

  const dialog = byClass(session.tree, 'soul-modal')
  assert.ok(dialog, 'a confirmation dialog appears')
  assert.match(textOf(dialog), new RegExp(t('mind_tl_retract_confirm_title')))
  assert.match(textOf(dialog), /MEMORY\.md/)
  assert.equal(findAll(dialog, (node) => node.type === 'input' && node.props.type === 'checkbox').length, 0, 'no opt-out checkbox splits timeline and document state')

  click(byText(dialog, t('confirm')))
  session.tree = await rerender(session)
  const executed = session.calls.filter((call) => call.body && call.body.op === 'fact-retract' && call.body.dryRun !== true)
  assert.equal(executed.length, 1)
  assert.equal(executed[0].body.id, 'f_2')
  assert.equal(executed[0].body.syncDocs, true)
  assert.match(toHtml(session.tree), new RegExp(t('mind_tl_retracted_doc_done', { 0: 1 })))
})

test('import-json success toast offers direct Undo Import action calling consolidate-undo', async () => {
  const sid = 'consolidate-1700000000000-abcdef12'
  const session = await mount({
    post: (body) => {
      if (body.op === 'import-json') return { ok: true, imported: { identity: true }, snapshotId: sid, muse: fullState().muse }
      if (body.op === 'consolidate-undo') return { ok: true, restored: [], removed: [], snapshotId: sid, backupSnapshotId: 'consolidate-1700000000001-bcdef123', snapshots: [], muse: fullState().muse }
      return postAnswer(body)
    },
  })
  const t = session.props.t
  click(byText(session.tree, t('muse_tab_settings'), (node) => node.props.role === 'tab'))
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  click(byText(session.tree, t('mind_set_advanced_title')))
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  const picker = findAll(session.tree, (node) => node.type === 'input' && node.props.type === 'file' && String(node.props.accept || '').indexOf('json') >= 0)[0]
  picker.props.onChange({ target: { files: [{ text: async () => JSON.stringify({ version: 2, documents: { identity: '# IDENTITY\n' } }) }] } })
  session.tree = await rerender(session)

  assert.match(textOf(session.tree), new RegExp(t('mind_import_done', { 0: 1 })))
  const undoButton = byText(session.tree, t('mind_import_undo_btn'))
  assert.ok(undoButton, 'the success toast exposes a direct undo action')
  click(undoButton)
  session.tree = await rerender(session)
  const undo = session.calls.find((call) => call.body && call.body.op === 'consolidate-undo')
  assert.ok(undo, 'the toast action calls consolidate-undo')
  assert.equal(undo.body.snapshotId, sid)
})

test('clicking undo on a snapshot inspects affected files and asks confirmation before calling consolidate-undo', async () => {
  const sid = 'consolidate-1700000000000-abcdef12'
  const snapshots = [{ snapshotId: sid, createdAtMs: NOW - 1000, createdAt: new Date(NOW - 1000).toISOString(), size: 2048, summary: { kind: 'import-json', fileCount: 2 } }]
  const files = [
    { path: '/home/user/.dsh/mind/MEMORY.md', relPath: 'MEMORY.md', action: 'overwrite', existed: true },
    { path: '/home/user/.dsh/mind/topics/new.md', relPath: 'topics/new.md', action: 'delete', existed: false },
  ]
  const session = await mount({
    post: (body) => {
      if (body.op === 'consolidate-snapshots') return { ok: true, snapshots }
      if (body.op === 'consolidate-snapshot-inspect') return { ok: true, snapshotId: body.snapshotId, createdAtMs: NOW - 1000, kind: 'import-json', files }
      if (body.op === 'consolidate-undo') return { ok: true, restored: [], removed: [], snapshotId: body.snapshotId, backupSnapshotId: 'consolidate-1700000000001-bcdef123', snapshots: [], muse: fullState().muse }
      return postAnswer(body)
    },
  })
  const t = session.props.t
  const globalBtn = findAll(session.tree, (node) => node.type === 'button' && typeof node.props.className === 'string' && node.props.className.indexOf('soul-wb-nav-item') >= 0 && textOf(node).indexOf('MEMORY.md') >= 0)[0]
  click(globalBtn)
  session.tree = await rerender(session)
  click(byText(session.tree, t('mind_consolidate_btn')))
  session.tree = await rerender(session)
  let modal = byClass(session.tree, 'soul-modal')
  assert.ok(modal)
  const snapshotToggle = byText(modal, t('mind_consolidate_snapshots_toggle', { 0: 1 }))
  assert.ok(snapshotToggle, 'the snapshot history is collapsed behind one line by default')
  click(snapshotToggle)
  session.tree = await rerender(session)
  modal = byClass(session.tree, 'soul-modal')
  const modalText = textOf(modal)
  assert.match(modalText, new RegExp(t('mind_snapshot_kind_import')))
  assert.equal(modalText.includes(sid), false, 'raw snapshot id is not shown in the list row')

  click(byText(modal, t('mind_dream_undo_btn'), (node) => node.type === 'button' && textOf(node).trim() === t('mind_dream_undo_btn')))
  session.tree = await rerender(session)
  const inspect = session.calls.find((call) => call.body && call.body.op === 'consolidate-snapshot-inspect')
  assert.ok(inspect, 'clicking undo inspects the snapshot first')
  assert.equal(inspect.body.snapshotId, sid)
  assert.equal(session.calls.some((call) => call.body && call.body.op === 'consolidate-undo'), false, 'no restore happens before confirmation')

  const confirmHtml = toHtml(session.tree)
  assert.match(confirmHtml, new RegExp(t('mind_snapshot_undo_confirm_title')))
  assert.match(confirmHtml, new RegExp(t('mind_snapshot_undo_confirm_note')))
  assert.match(confirmHtml, new RegExp(t('mind_snapshot_action_overwrite')))
  assert.match(confirmHtml, new RegExp(t('mind_snapshot_action_delete')))
  assert.match(confirmHtml, /MEMORY\.md/)
  assert.match(confirmHtml, /topics\/new\.md/)

  click(byText(session.tree, t('mind_snapshot_undo_confirm_btn')))
  session.tree = await rerender(session)
  const undo = session.calls.find((call) => call.body && call.body.op === 'consolidate-undo')
  assert.ok(undo, 'confirming calls consolidate-undo')
  assert.equal(undo.body.snapshotId, sid)
})

test('settings backup section separates document JSON import/export from full DB backup with honest scope copy', async () => {
  const session = await mount()
  const t = session.props.t
  click(byText(session.tree, t('muse_tab_settings'), (node) => node.props.role === 'tab'))
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  click(byText(session.tree, t('mind_set_advanced_title')))
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  const html = toHtml(session.tree)
  const text = textOf(session.tree)
  assert.ok(html.includes('导出与恢复文档 (JSON)'), 'the JSON export/import subsection renders')
  assert.ok(html.includes('整库备份 (mind.db)'), 'the full database backup subsection renders')
  assert.equal(text.includes('整库备份 / 导入恢复'), false, 'the misleading combined heading is gone')
  assert.match(localeZh.messages.mind_import_json_desc, /仅覆盖恢复.*不会恢复原话、时间线、工程摘要/)
  assert.match(localeZh.messages.mind_export_json_desc, /原话.*不会导回/)
  assert.match(localeZh.messages.mind_export_backup_desc, /\.memora\.gz/)
  assert.ok(text.includes(localeZh.messages.mind_import_json_desc))
  assert.ok(text.includes(localeZh.messages.mind_export_backup_desc))
})

test('DocsView renders dismissible first-run welcome banner and persists dismissal', async () => {
  const store = {}
  const localStorage = {
    getItem(key) { return Object.prototype.hasOwnProperty.call(store, key) ? store[key] : null },
    setItem(key, value) { store[key] = String(value) },
  }
  const session = await mount({ window: { localStorage } })
  const t = session.props.t
  const banner = byClass(session.tree, 'soul-welcome-banner')
  assert.ok(banner, 'a new user sees the onboarding banner')
  assert.ok(textOf(banner).includes(t('mind_welcome_body')), 'the banner explains automatic memory and starting to chat in plain language')
  click(byText(banner, t('mind_welcome_dismiss')))
  session.tree = await rerender(session)
  assert.equal(byClass(session.tree, 'soul-welcome-banner'), undefined, 'dismissing hides the banner')
  assert.equal(store.dsh_memora_welcome_dismissed, '1', 'dismissal is persisted in localStorage')
})

test('DocsView collapses file technical explanation under a details summary', async () => {
  const session = await mount()
  const t = session.props.t
  const details = byClass(session.tree, 'soul-about-details')
  assert.ok(details, 'file explanation lives in a collapsible details block')
  const summary = findAll(details, (node) => node.type === 'summary')[0]
  assert.ok(summary, 'the details block has a summary')
  assert.equal(textOf(summary), '这是什么')
  assert.ok(textOf(details).includes(t('mind_about_lead')), 'the file explanation is inside the details block')
  assert.ok(textOf(details).includes('每轮对话都会读取'))
})

test('status_vector_off uses reassuring plain-language copy', () => {
  assert.match(localeZh.messages.status_vector_off, /关键词搜索可用/)
  assert.match(localeZh.messages.status_vector_off, /可选.*语义搜索未开启/)
})

test('askCleanup fetches dryRun preview and opens confirm modal with breakdown counts when total > 0', async () => {
  const session = await mount({
    post: (body) => {
      if (body.op === 'cleanup-raws' && body.dryRun === true) return { ok: true, dryRun: true, days: 14, rawsCleaned: 4, digestsCleaned: 2, expiredRemoved: 3, total: 9, samples: [{ kind: 'noise', role: 'user', text: '好的' }, { kind: 'expired', role: 'assistant', text: '一段超过 14 天的 AI 长回复示例' }] }
      return postAnswer(body)
    },
  })
  const t = session.props.t
  click(byText(session.tree, t('muse_tab_raws'), (node) => node.props.role === 'tab'))
  session.tree = await rerender(session)
  click(byText(session.tree, t('raw_cleanup')))
  session.tree = await rerender(session)
  const dry = session.calls.find((call) => call.body && call.body.op === 'cleanup-raws' && call.body.dryRun === true)
  assert.ok(dry, 'cleanup asks the backend for a dry-run preview')
  assert.equal(session.calls.some((call) => call.body && call.body.op === 'cleanup-raws' && call.body.dryRun !== true), false, 'no cleanup executes before confirm')
  assert.equal(byClass(session.tree, 'soul-raws-confirm'), undefined, 'cleanup no longer injects a banner above the quote reader')
  const modal = byClass(session.tree, 'soul-modal')
  assert.ok(modal, 'cleanup opens a centered confirmation modal')
  assert.ok(textOf(modal).includes(t('raw_cleanup_preview_text', { 0: 4, 1: 2, 2: 14, 3: 3 })))
  assert.ok(byClass(modal, 'soul-raws-cleanup-samples'), 'renders sample preview list inside cleanup modal')
  assert.ok(textOf(modal).includes('好的'))
  assert.ok(textOf(modal).includes('一段超过 14 天的 AI 长回复示例'))
  const confirm = byText(modal, t('raw_cleanup_confirm_action'))
  assert.ok(confirm)
  assert.notEqual(confirm.props.disabled, true, 'confirm stays enabled when there are candidates')
})

test('askCleanup shows toast and opens no modal or banner when dryRun preview total is 0', async () => {
  const session = await mount({
    post: (body) => {
      if (body.op === 'cleanup-raws' && body.dryRun === true) return { ok: true, dryRun: true, days: 30, rawsCleaned: 0, digestsCleaned: 0, expiredRemoved: 0, total: 0 }
      return postAnswer(body)
    },
  })
  const t = session.props.t
  click(byText(session.tree, t('muse_tab_raws'), (node) => node.props.role === 'tab'))
  session.tree = await rerender(session)
  click(byText(session.tree, t('raw_cleanup')))
  session.tree = await rerender(session)
  assert.equal(byClass(session.tree, 'soul-raws-confirm'), undefined, 'no banner appears above the quote')
  assert.equal(byClass(session.tree, 'soul-modal'), undefined, 'no modal opens when there is nothing to clean')
  assert.ok(textOf(session.tree).includes(t('raw_cleanup_preview_empty')), 'empty result is shown as a lightweight toast')
})

test('RawsView defaults to all conversations, remembers user choice, and shows scope in placeholder', async () => {
  const store = {}
  const localStorage = {
    getItem(key) { return Object.prototype.hasOwnProperty.call(store, key) ? store[key] : null },
    setItem(key, value) { store[key] = String(value) },
  }
  const session = await mount({ window: { localStorage } })
  const t = session.props.t
  click(byText(session.tree, t('muse_tab_raws'), (node) => node.props.role === 'tab'))
  session.tree = await rerender(session)
  const primarySelected = () => findAll(session.tree, (node) => node.type === 'button' && node.props.role === 'tab' && typeof node.props.className === 'string' && node.props.className.split(/\s+/).indexOf('soul-raws-tab') >= 0 && node.props['aria-selected'] === 'true')
  assert.equal(primarySelected().length, 1)
  assert.ok(textOf(primarySelected()[0]).includes(t('mind_raw_filter_all')), 'all conversations is the default tab')
  let input = findAll(session.tree, (node) => node.type === 'input' && node.props.id === 'soul-raw-search')[0]
  assert.ok(input.props.placeholder.includes('正在搜：') && input.props.placeholder.includes(t('mind_raw_filter_all')), 'placeholder names the active scope')
  assert.ok(session.calls.some((call) => call.body === null && call.url.indexOf('raws=1') >= 0 && call.url.indexOf('role=all') >= 0), 'the first read asks for all roles')

  click(byText(session.tree, t('mind_raw_filter_user'), (node) => node.props.role === 'tab'))
  session.tree = await rerender(session)
  assert.equal(store.dsh_memora_raw_role, 'user', 'choosing user-only is persisted')
  input = findAll(session.tree, (node) => node.type === 'input' && node.props.id === 'soul-raw-search')[0]
  assert.ok(input.props.placeholder.includes(t('mind_raw_filter_user')), 'placeholder follows the selected scope')

  click(byClass(session.tree, 'soul-raws-status-toggle'))
  session.tree = await rerender(session)
  click(byText(session.tree, t('mind_raw_filter_trash'), (node) => node.props.role === 'option'))
  session.tree = await rerender(session)
  click(byClass(session.tree, 'soul-raws-status-toggle'))
  session.tree = await rerender(session)
  click(byText(session.tree, t('mind_raw_filter_retired'), (node) => node.props.role === 'option'))
  session.tree = await rerender(session)
  assert.equal(store.dsh_memora_raw_role, 'user', 'temporary status filters are never persisted as the search role')

  const second = await mount({ window: { localStorage } })
  click(byText(second.tree, t('muse_tab_raws'), (node) => node.props.role === 'tab'))
  second.tree = await rerender(second)
  const selected = findAll(second.tree, (node) => node.type === 'button' && node.props.role === 'tab' && typeof node.props.className === 'string' && node.props.className.split(/\s+/).indexOf('soul-raws-tab') >= 0 && node.props['aria-selected'] === 'true')
  assert.ok(textOf(selected[0]).includes(t('mind_raw_filter_user')), 'a remount remembers the saved choice')
})

test('RawsView empty search state in user-only mode offers button to also search assistant replies', async () => {
  const empty = rawPage({ rows: [], raws: [], total: 0, counts: { user: 0, all: 0, retired: 0, deleted: 0 } })
  const session = await mount({
    get: (url) => (url.indexOf('raws=1') >= 0 ? empty : fullState()),
  })
  const t = session.props.t
  click(byText(session.tree, t('muse_tab_raws'), (node) => node.props.role === 'tab'))
  session.tree = await rerender(session)
  click(byText(session.tree, t('mind_raw_filter_user'), (node) => node.props.role === 'tab'))
  session.tree = await rerender(session)
  const input = findAll(session.tree, (node) => node.type === 'input' && node.props.id === 'soul-raw-search')[0]
  input.props.onChange({ target: { value: '助手给过的步骤' } })
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  const debounces = session.timers.filter((timer) => timer.ms === 250)
  assert.ok(debounces.length > 0)
  debounces.pop().fn()
  session.tree = await rerender(session)

  const action = findAll(session.tree, (node) => node.type === 'button' && typeof node.props.className === 'string' && node.props.className.split(/\s+/).indexOf('soul-raws-empty-action') >= 0 && textOf(node).includes(t('mind_raw_also_search_assistant')))[0]
  assert.ok(action, 'an empty user-only search offers to search assistant replies too')
  click(action)
  session.tree = await rerender(session)
  const selected = findAll(session.tree, (node) => node.type === 'button' && node.props.role === 'tab' && typeof node.props.className === 'string' && node.props.className.split(/\s+/).indexOf('soul-raws-tab') >= 0 && node.props['aria-selected'] === 'true')
  assert.ok(textOf(selected[0]).includes(t('mind_raw_filter_all')), 'clicking it switches the role to all conversations')
})

test('MindRightTab defaults quick-note to workspace when in a project and shows inline target hint', async () => {
  const session = await mountSidebar()
  const t = session.props.t
  const input = byClass(session.tree, 'soul-insp-quick-input')
  const expectedPlaceholder = t('mind_quick_placeholder_target', { 0: t('mind_quick_target_ws') })
  assert.equal(input.props.placeholder, expectedPlaceholder, 'the placeholder states the live destination')
  assert.ok(input.props.placeholder.includes('记到本项目'))
  const targetBtn = byClass(session.tree, 'soul-insp-quick-target')
  assert.equal(textOf(targetBtn), t('mind_quick_target_ws'), 'project memory is active by default inside a project')
  assert.notEqual(targetBtn.props.disabled, true)

  input.props.onChange({ target: { value: '记到项目里的约定' } })
  const typed = await session.mini.render(session.plugin.rightTab, session.props)
  click(byClass(typed, 'soul-insp-quick-send'))
  await flush()
  session.tree = await rerenderSidebar(session)
  const call = session.calls.find((entry) => entry.body && entry.body.op === 'quick-note')
  assert.ok(call)
  assert.equal(call.body.target, 'workspace')
  assert.equal(call.body.text, '记到项目里的约定')
  const banner = byClass(session.tree, 'soul-insp-quick-done')
  assert.ok(banner, 'a success banner is shown after writing')
  const timer = session.timers.filter((entry) => entry.ms === 6000).pop()
  assert.ok(timer, 'the inline banner is scheduled to auto-dismiss after 6 seconds')
  timer.fn()
  session.tree = await rerenderSidebar(session)
  assert.equal(byClass(session.tree, 'soul-insp-quick-done'), undefined)
})

test('MindRightTab falls back to global safely when outside workspace even if saved pref is workspace or localStorage throws', async () => {
  const variants = [
    { name: 'saved workspace preference', localStorage: { getItem: (key) => key === 'dsh_memora_quick_target' ? 'workspace' : null, setItem() {} } },
    { name: 'throwing localStorage', localStorage: { getItem() { throw new Error('storage blocked') }, setItem() { throw new Error('storage blocked') } } },
  ]
  for (const variant of variants) {
    const session = await mountSidebar({
      window: { localStorage: variant.localStorage },
      get: () => {
        const state = fullState()
        state.muse.workspaceMemory = null
        return state
      },
    })
    const t = session.props.t
    const input = byClass(session.tree, 'soul-insp-quick-input')
    assert.equal(input.props.placeholder, t('mind_quick_placeholder_target', { 0: t('mind_quick_target_global') }), variant.name + ': hints the global fallback')
    input.props.onChange({ target: { value: '记到全体' } })
    const typed = await session.mini.render(session.plugin.rightTab, session.props)
    click(byClass(typed, 'soul-insp-quick-send'))
    await flush()
    session.tree = await rerenderSidebar(session)
    const call = session.calls.find((entry) => entry.body && entry.body.op === 'quick-note')
    assert.ok(call, variant.name + ': the note still submits')
    assert.equal(call.body.target, 'global', variant.name + ': no workspace is available, so it safely writes global')
    session.mini.unmount()
  }
})

test('MindRightTab shows inline View and Undo banner after quick-note and Undo calls revert-activity', async () => {
  const session = await mountSidebar()
  const t = session.props.t
  const selected = []
  const ctx = {
    effects: [],
    effect(fn) { const dispose = fn(); if (typeof dispose === 'function') this.effects.push(dispose); return dispose },
    locale: { register() {}, bind() { return (key) => key } },
    slots: { inject(name, fn) { return fn() }, register() { return () => {} } },
    scopes: [],
    inject(deps, cb) { this.scopes.push({ deps, cb }) },
  }
  session.plugin.apply(ctx)
  ctx.scopes[0].cb({ layout: { selectPanel(key) { selected.push(key); return true } } })

  const input = byClass(session.tree, 'soul-insp-quick-input')
  input.props.onChange({ target: { value: '记住先跑测试' } })
  const typed = await session.mini.render(session.plugin.rightTab, session.props)
  click(byClass(typed, 'soul-insp-quick-send'))
  await flush()
  session.tree = await rerenderSidebar(session)
  let banner = byClass(session.tree, 'soul-insp-quick-done')
  assert.ok(banner, 'an inline banner appears after writing')
  assert.ok(textOf(banner).includes(t('mind_quick_saved', { 0: t('mind_quick_target_ws') })))
  assert.ok(byText(banner, t('mind_quick_view')), 'the banner has a View action')
  assert.ok(byText(banner, t('undo')), 'the banner has an Undo action')

  click(byText(banner, t('mind_quick_view')))
  assert.deepEqual(selected, ['dsh-mind'], 'View opens the workbench document that was written')
  session.tree = await rerenderSidebar(session)
  banner = byClass(session.tree, 'soul-insp-quick-done')
  assert.ok(banner)
  click(byText(banner, t('undo')))
  await flush()
  session.tree = await rerenderSidebar(session)
  const revert = session.calls.find((entry) => entry.body && entry.body.op === 'revert-activity')
  assert.ok(revert, 'Undo calls revert-activity')
  assert.equal(revert.body.id, 77, 'Undo uses the activityId returned by quick-note')
  assert.equal(byClass(session.tree, 'soul-insp-quick-done'), undefined, 'the banner clears after Undo')
})

test('settings keeps basic and full-archive controls visible while advanced stays collapsed', async () => {
  const session = await mount()
  const t = session.props.t
  click(byText(session.tree, t('muse_tab_settings'), (node) => node.props.role === 'tab'))
  session.tree = await session.mini.render(session.plugin.panel, session.props)

  const text = textOf(session.tree)
  assert.ok(text.includes(t('mind_set_basic_title')), 'basic settings are visible')
  assert.equal(text.includes('清理与回收'), false, 'redundant maintenance quick card is removed from top-level settings')
  assert.ok(text.includes(t('mind_set_archive_title')), 'full archive backup/restore is visible')
  assert.ok(text.includes(t('mind_archive_export')), 'one-click archive backup is visible')
  assert.ok(text.includes(t('mind_archive_import')), 'archive restore is visible')
  assert.ok(text.includes(t('mind_set_auto_consolidate_label')), 'auto-consolidation is a basic switch')

  assert.equal(text.includes(t('raw_slim_label')), false, 'advanced slimming controls start hidden')
  assert.equal(text.includes(t('mind_set_health_storage')), false, 'advanced health controls start hidden')
  const advanced = byText(session.tree, t('mind_set_advanced_title'))
  assert.ok(advanced, 'advanced section has one disclosure toggle')
  assert.equal(advanced.props['aria-expanded'], 'false')
  click(advanced)
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  const expanded = textOf(session.tree)
  assert.ok(expanded.includes(t('raw_slim_label')), 'toggling advanced shows slimming controls')
  assert.ok(expanded.includes(t('mind_set_health_storage')), 'toggling advanced shows health controls')
})

test('settings auto-consolidation switch persists and locale values carry no legacy muse or dsh-mind copy', async () => {
  const session = await mount()
  const t = session.props.t
  click(byText(session.tree, t('muse_tab_settings'), (node) => node.props.role === 'tab'))
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  const autoSwitch = findAll(session.tree, (node) => node.type === 'button' && node.props.role === 'switch' && node.props['aria-label'] === t('mind_set_auto_consolidate_label'))[0]
  assert.ok(autoSwitch, 'the auto-consolidation switch renders in the basic section')
  click(autoSwitch)
  await flush()
  const call = session.calls.find((entry) => entry.body && entry.body.op === 'set-auto-consolidate')
  assert.ok(call, 'the switch posts set-auto-consolidate')
  assert.equal(call.body.autoConsolidate, false)

  for (const locale of [localeZh.messages, localeEn.messages]) {
    for (const value of Object.values(locale)) {
      if (typeof value !== 'string') continue
      assert.doesNotMatch(value, /\bmuse\b/i)
      assert.doesNotMatch(value, /dsh-mind/i)
    }
  }
})

test('settings shows read-only status, session override, conflict count, and restores the session to global', async () => {
  const state = fullState({
    enabled: true,
    sessionId: 'sess-settings',
    sessionMode: 'read-only',
    settings: {
      enabled: true, autoRecord: false, rawSlim: true, rawKeepDays: 7, trashDays: 30,
      autoConsolidate: true, proactiveRecall: true, recallPreset: 'balanced', recallMutedRefs: [],
    },
    health: {
      docs: [], storage: { dbBytes: 1048576, walBytes: 0, vecBytes: 0, totalBytes: 1048576 },
      engine: null, lastMaintenanceAt: NOW - 1000,
      consolidation: { lastAt: NOW - 5000, conflictCount: 2, safeChanges: 1, protectedSkipped: 1 },
    },
  })
  const session = await mount({ get: () => state })
  const t = session.props.t
  click(byText(session.tree, t('muse_tab_settings'), (node) => node.props.role === 'tab'))
  session.tree = await rerender(session)

  let text = textOf(session.tree)
  assert.ok(text.includes(t('mind_set_status_read_only')), 'the status strip reflects global read-only mode')
  assert.ok(text.includes(t('mind_set_status_session_override', { 0: t('mind_session_mode_read_only') })), 'the session override stays visible in settings')
  assert.ok(text.includes(t('mind_set_consolidation_conflicts', { 0: 2 })), 'conflicts are surfaced without opening the modal')
  assert.ok(text.includes(t('mind_set_consolidation_safe_changes', { 0: 1 })), 'safe pending changes are surfaced')

  click(byText(session.tree, t('mind_set_status_restore_global')))
  await flush()
  const restore = session.calls.find((call) => call.body && call.body.op === 'set-session-mode')
  assert.deepEqual(restore.body, { op: 'set-session-mode', sessionId: 'sess-settings', mode: 'normal' })
})

test('workbench uses the active session key from useSessions when requesting the settings state', async () => {
  let requestedUrl = ''
  const state = fullState({ sessionId: 's-active', sessionMode: 'read-only' })
  const session = await mount({
    props: {
      useSessions(selector) {
        return selector({ byId: { 's-active': { cwd: '/tmp/project', retainedBy: { mainView: 1 } } } })
      },
    },
    get: (url) => { requestedUrl = url; return state },
  })
  const t = session.props.t
  click(byText(session.tree, t('muse_tab_settings'), (node) => node.props.role === 'tab'))
  session.tree = await rerender(session)
  assert.ok(requestedUrl.includes('sessionId=s-active'))
  assert.ok(textOf(session.tree).includes(t('mind_set_status_session_override', { 0: t('mind_session_mode_read_only') })))
})

test('settings freezes subordinate controls when master memory is off and keeps their values', async () => {
  const state = fullState({
    enabled: false,
    settings: {
      enabled: false, autoRecord: true, rawSlim: true, rawKeepDays: 7, trashDays: 30,
      autoConsolidate: true, proactiveRecall: true, recallPreset: 'balanced', recallMutedRefs: [],
    },
  })
  const session = await mount({ get: () => state })
  const t = session.props.t
  click(byText(session.tree, t('muse_tab_settings'), (node) => node.props.role === 'tab'))
  session.tree = await rerender(session)

  assert.ok(textOf(session.tree).includes(t('mind_set_status_paused')))
  const autoRecord = findAll(session.tree, (node) => node.type === 'button' && node.props['aria-label'] === t('mind_set_auto_record_label'))[0]
  assert.ok(autoRecord)
  assert.equal(autoRecord.props.disabled, true, 'the child switch is frozen while memory is off')
  assert.equal(autoRecord.props['aria-checked'], 'true', 'its original checked value is preserved')

  const master = findAll(session.tree, (node) => node.type === 'button' && node.props['aria-label'] === t('enable_memory'))[0]
  click(master)
  await flush()
  assert.equal(session.calls.find((call) => call.body && call.body.op === 'set-enabled').body.enabled, true)
})

test('advanced settings expose three recall presets and restore muted recalls', async () => {
  const state = fullState({
    settings: {
      enabled: true, autoRecord: true, rawSlim: true, rawKeepDays: 7, trashDays: 30,
      autoConsolidate: true, proactiveRecall: true, recallPreset: 'active', recallMutedRefs: ['fact:f1'],
    },
  })
  const session = await mount({ get: () => state })
  const t = session.props.t
  click(byText(session.tree, t('muse_tab_settings'), (node) => node.props.role === 'tab'))
  session.tree = await rerender(session)
  click(byText(session.tree, t('mind_set_advanced_title')))
  session.tree = await rerender(session)

  const restrained = findAll(session.tree, (node) => node.type === 'button' && node.props.role === 'tab' && textOf(node) === t('mind_set_recall_preset_restrained'))[0]
  assert.ok(restrained)
  click(restrained)
  await flush()
  assert.equal(session.calls.find((call) => call.body && call.body.op === 'set-recall-preset').body.recallPreset, 'restrained')

  assert.ok(textOf(session.tree).includes(t('mind_set_recall_muted', { 0: 1 })))
  click(byText(session.tree, t('mind_set_recall_muted_clear')))
  await flush()
  assert.ok(session.calls.some((call) => call.body && call.body.op === 'clear-recall-mutes'))
})

test('settings full-archive restore asks first and shows the pre-restore backup path', async () => {
  const backupDir = '/home/user/.dsh/mind-pre-restore-1700000000000'
  const session = await mount({
    post: (body) => (body.op === 'import-archive'
      ? { ok: true, restoredDocs: 3, backupDir, exportedAt: '2026-12-20T00:00:00.000Z', muse: fullState().muse }
      : postAnswer(body)),
  })
  const t = session.props.t
  click(byText(session.tree, t('muse_tab_settings'), (node) => node.props.role === 'tab'))
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  const archiveInput = findAll(session.tree, (node) => node.type === 'input' && node.props.type === 'file' && String(node.props.accept || '').indexOf('memora.gz') >= 0)[0]
  assert.ok(archiveInput, 'the full-archive file picker is visible without opening advanced settings')
  archiveInput.props.onChange({ target: { files: [{ name: 'backup.memora.gz', arrayBuffer: async () => new Uint8Array([31, 139, 8, 0]).buffer }], value: '' } })
  await flush()
  session.tree = await rerender(session)
  const dialog = byClass(session.tree, 'soul-modal')
  assert.ok(dialog, 'restore asks for confirmation')
  assert.ok(textOf(dialog).includes(t('mind_archive_import_confirm')))
  click(findAll(dialog, (node) => node.type === 'button' && String(node.props.className || '').indexOf('right danger') >= 0)[0])
  session.tree = await rerender(session)
  const call = session.calls.find((entry) => entry.body && entry.body.op === 'import-archive')
  assert.ok(call, 'confirming posts the archive payload')
  assert.ok(typeof call.body.archiveBase64 === 'string' && call.body.archiveBase64.length > 0)
  assert.ok(textOf(session.tree).includes(t('mind_archive_backup_notice', { 0: backupDir })), 'the pre-restore backup path is shown')
  assert.ok(textOf(session.tree).includes(t('mind_archive_import_done', { 0: 3 })), 'archive import completes successfully')
})

test('renderMuseInlineMd renders file-path Markdown links as clean labels with the full path in title', () => {
  const mini = createMiniReact()
  const { plugin } = loadClient(mini.React, { document: mini.document, timeout: () => 0 })
  const href = 'C:/Users/Administrator/Desktop/plugin/dsh-memora/src/panel-export.js#L283'
  const rendered = plugin.helpers.renderMuseInlineMd('[panel-export.js:283](' + href + ') 和 `mind.db`')
  const html = toHtml(rendered)
  assert.match(html, /panel-export\.js:283/)
  assert.match(html, /<code[^>]*>mind\.db<\/code>/)
  assert.equal(html.indexOf('C:/Users/Administrator'), -1, 'the raw absolute path never appears in visible text')
  const link = findAll(rendered, (node) => node.type === 'span' && node.props.className === 'soul-md-link-text')[0]
  assert.ok(link, 'the link renders as a styled text span')
  assert.equal(link.props.title, href, 'the full path stays discoverable through the title attribute')
  assert.ok(textOf(rendered).includes('panel-export.js:283'))
})

test('renderMuseInlineMd opens topic links with fragments and rejects non-Markdown assets', () => {
  const mini = createMiniReact()
  const { plugin } = loadClient(mini.React, { document: mini.document, timeout: () => 0 })
  const opened = []
  const rendered = plugin.helpers.renderMuseInlineMd(
    '[Rollback](topics/deploy.md#rollback) [Asset](topics/arch.png) [AssetFragment](topics/arch.png#note.md)',
    function (slug) { opened.push(slug) },
  )
  const topicLink = findAll(rendered, (node) => node.type === 'button' && node.props.className === 'soul-md-topic-link')[0]
  assert.ok(topicLink, 'fragment link still renders as a topic button')
  click(topicLink)
  assert.deepEqual(opened, ['deploy'])
  const asset = findAll(rendered, (node) => node.type === 'span' && node.props.className === 'soul-md-link-text')
  assert.equal(asset.length, 2, 'non-Markdown assets stay plain text')
})

test('Timeline sourceRaws renders the unified QuotePreviewCard with expand/collapse for long quotes and no toggle for short quotes', async () => {
  const shortRaw = { id: 'r_short', role: 'user', text: '短的来源原话，只占一行。', ts: NOW - 5000 }
  const longRaw = {
    id: 'r_long',
    role: 'assistant',
    text: '很长的来源原话开头。' + '中间细节内容'.repeat(12) + ' **重点结论** 以及 [file.js:1](C:/a/b/file.js#L1) 的说明。' + '补充说明'.repeat(40),
    ts: NOW - 4000,
  }
  const row = {
    id: 'f_src_1', scopeKind: 'person', scopeKey: '', workspaceName: '全体记忆',
    subject: '来源卡片', predicate: '结论', object: '统一原话卡片',
    validFrom: NOW - 2000, validTo: null, active: true, pinned: false, versionCount: 1,
    sourceRawIds: ['r_short', 'r_long'],
  }
  const detail = { rowId: row.id, history: [row], entities: [], neighbors: [], sourceRaws: [shortRaw, longRaw] }
  const session = await mount({
    get: (url) => {
      if (url.indexOf('view=timeline') >= 0) {
        return { ok: true, rows: [row], total: 1, counts: { active: 1, superseded: 0, all: 1 }, months: ['2026-12'], hasMore: false, nextCursor: null, revision: 'rev-src', detail }
      }
      if (url.indexOf('view=fact-history') >= 0) return { ok: true, history: [row], entities: [], neighbors: [], sourceRaws: [shortRaw, longRaw] }
      if (url.indexOf('raws=1') >= 0) return rawPage()
      return fullState()
    },
  })
  const t = session.props.t
  click(byText(session.tree, t('muse_tab_timeline'), (node) => node.props.role === 'tab'))
  session.tree = await rerender(session)
  const quoteCards = () => findAll(session.tree, (node) => node.type === 'div' && typeof node.props.className === 'string' && node.props.className.split(/\s+/).indexOf('soul-quote-card') >= 0)
  const cards = quoteCards()
  assert.equal(cards.length, 2, 'both source quotes render as unified quote cards')
  const shortCard = cards.find((c) => textOf(c).indexOf('短的来源原话') >= 0)
  const longCard = cards.find((c) => textOf(c).indexOf('很长的来源原话开头') >= 0)
  assert.ok(shortCard && longCard)
  assert.equal(findAll(shortCard, (n) => n.type === 'button' && String(n.props.className || '').indexOf('soul-quote-toggle') >= 0).length, 0, 'short quotes show no expand toggle')
  assert.ok(textOf(shortCard).includes(t('mind_role_user')))
  const toggle = findAll(longCard, (n) => n.type === 'button' && String(n.props.className || '').indexOf('soul-quote-toggle') >= 0)[0]
  assert.ok(toggle, 'long quotes render an expand toggle')
  assert.equal(textOf(toggle), t('mind_tl_src_expand'))
  assert.equal(findAll(longCard, (n) => typeof n.props.className === 'string' && n.props.className.split(/\s+/).indexOf('soul-quote-clamped') >= 0).length, 1, 'long quotes start collapsed')
  assert.ok(textOf(longCard).includes(t('mind_role_assistant')))

  let stopped = false
  const rawReads = () => session.calls.filter((c) => c.body === null && c.url.indexOf('raws=1') >= 0).length
  const readsBefore = rawReads()
  toggle.props.onClick({ stopPropagation: function () { stopped = true } })
  assert.equal(stopped, true, 'the toggle stops its click from bubbling')
  session.tree = await rerender(session)
  assert.equal(rawReads(), readsBefore, 'expanding the card never triggers onJumpRaw')
  const longAfter = quoteCards().find((c) => textOf(c).indexOf('很长的来源原话开头') >= 0)
  assert.equal(findAll(longAfter, (n) => typeof n.props.className === 'string' && n.props.className.split(/\s+/).indexOf('soul-quote-clamped') >= 0).length, 0, 'expanding removes the clamp')
  const toggleAfter = findAll(longAfter, (n) => n.type === 'button' && String(n.props.className || '').indexOf('soul-quote-toggle') >= 0)[0]
  assert.equal(textOf(toggleAfter), t('mind_tl_src_collapse'))
  assert.match(toHtml(longAfter), /<strong>重点结论<\/strong>/)
  assert.equal(textOf(longAfter).indexOf('C:/a/b/file.js'), -1, 'markdown link URLs stay out of visible quote text')

  const jump = findAll(longAfter, (n) => n.type === 'button' && textOf(n).indexOf(t('mind_tl_jump_raw')) >= 0)[0]
  assert.ok(jump, 'the card keeps the jump-to-quote action')
  click(jump)
  session.tree = await rerender(session)
  assert.ok(rawReads() > readsBefore, 'clicking the jump action invokes onJumpRaw')
})

test('Engineering Digest turns render inline Markdown cleanly instead of raw backticks', async () => {
  const row = { id: 'd_md', ts: NOW - 1000, summary: '提交了改动', entities: [], scopeKind: 'person', scopeKey: 'person', status: 'active', meta: {} }
  const turns = [{ id: 'r_t1', role: 'user', text: '已提交 `ac49f1d` 并更新 `panel.js`', ts: NOW - 900 }]
  const session = await mount({
    get: (url) => {
      if (url.indexOf('view=digests') >= 0) return { ok: true, rows: [row], total: 1, hasMore: false, revision: 'r1', detail: { id: row.id, turnRaws: turns } }
      if (url.indexOf('raws=1') >= 0) return rawPage()
      return fullState()
    },
  })
  const t = session.props.t
  click(byText(session.tree, t('muse_tab_raws'), (node) => node.props.role === 'tab'))
  session.tree = await rerender(session)
  click(byText(session.tree, t('mind_raw_filter_digests')))
  session.tree = await rerender(session)
  const turnBtn = byClass(session.tree, 'soul-digest-turn')
  assert.ok(turnBtn, 'digest turns stay clickable buttons')
  const html = toHtml(turnBtn)
  assert.match(html, /<code[^>]*>ac49f1d<\/code>/)
  assert.match(html, /<code[^>]*>panel\.js<\/code>/)
  assert.equal(html.indexOf('`'), -1, 'raw backticks never appear in digest turns')
})

test('focusQuoteExcerpt centers on the paragraph matching Timeline conclusion keywords', () => {
  const mini = createMiniReact()
  const { plugin } = loadClient(mini.React, { document: mini.document, timeout: () => 0 })
  const intro = '开场白：这里记录一些与主题无关的日常流水，用来填充第一段的长度。'.repeat(12)
  const middle = '中段内容：描述项目背景、团队协作方式以及一些历史遗留问题的处理经过。'.repeat(10)
  const target = '关键约定与踩坑：2026-12-20 Phase 2 计划已全部落地，autonomous-memory 相关条目归档在专题分片里，后续按计划推进。'
  const tail = '结尾：补充一些零散备注，确保整段原文足够长，超过折叠阈值。'.repeat(8)
  const raw = [intro, middle, target, tail].join('\n\n')
  assert.ok(raw.length > 900, 'fixture is long enough to need focusing')
  const excerpt = plugin.helpers.focusQuoteExcerpt(raw, '关键约定与踩坑 Phase 2 计划', 220)
  assert.ok(excerpt.charAt(0) === '…', 'excerpt from a later paragraph is prefixed with an ellipsis')
  assert.ok(excerpt.indexOf('关键约定与踩坑：2026-12-20') === 1, 'the window starts at the matching paragraph, not mid-sentence')
  assert.ok(excerpt.indexOf('Phase 2 计划') >= 0, 'excerpt contains the matching phrase')
  assert.equal(excerpt.indexOf('开场白'), -1, 'unrelated intro is skipped')
  assert.ok(Array.from(excerpt).length <= 224, 'excerpt stays near the requested window')
})

test('focusQuoteExcerpt falls back to leading text when no keyword matches and keeps inline Markdown balanced', () => {
  const mini = createMiniReact()
  const { plugin } = loadClient(mini.React, { document: mini.document, timeout: () => 0 })
  const raw = '没有任何匹配词的普通说明文字，'.repeat(8) + '这里出现 `very_long_identifier_that_straddles_the_cutoff_point_for_sure` 以及 **加粗片段也很长需要被截断处理** 后续还有更多文字。'.repeat(2)
  const excerpt = plugin.helpers.focusQuoteExcerpt(raw, '完全不相干的关键词', 220)
  assert.notEqual(excerpt.charAt(0), '…', 'fallback starts at the beginning of the text')
  assert.ok(excerpt.charAt(excerpt.length - 1) === '…', 'fallback marks the truncated tail')
  const ticks = excerpt.split('`').length - 1
  assert.equal(ticks % 2, 0, 'backtick count is balanced: ' + JSON.stringify(excerpt))
  const bolds = excerpt.split('**').length - 1
  assert.equal(bolds % 2, 0, 'bold marker count is balanced: ' + JSON.stringify(excerpt))
  const plain = plugin.helpers.focusQuoteExcerpt('短文本无需截断', '任意关键词', 220)
  assert.equal(plain, '短文本无需截断')
  // A long unmarked paragraph keeps the leading window plus an ellipsis.
  const longPlain = plugin.helpers.focusQuoteExcerpt('甲'.repeat(500), '关键词', 100)
  assert.equal(longPlain, '甲'.repeat(100) + '…')
  // A focused window that starts inside a `code` span must not leak a dangling close marker.
  const mid = '前文说明 '.repeat(30) + '这里是 `a_very_long_code_identifier_that_starts_early_and_runs_past_the_window_edge` 以及命中关键词『关键结论』的段落内容。' + '后文补充 '.repeat(20)
  const focused = plugin.helpers.focusQuoteExcerpt(mid, '关键结论', 60)
  assert.ok(focused.indexOf('关键结论') >= 0, 'focused window still contains the matching phrase')
  assert.equal((focused.split('`').length - 1) % 2, 0, 'mid-span slice keeps backticks balanced: ' + JSON.stringify(focused))
  assert.equal((focused.split('**').length - 1) % 2, 0, 'mid-span slice keeps bold markers balanced')
})

test('formatDigestCardTitle cleans legacy trivial and @path digest rows at render time', async () => {
  const legacyRows = [
    { id: 'd_legacy_path', ts: NOW - 1000, taskHint: '@C:\\Users\\Administrator\\Desktop\\plan.md 执行吧', summary: '执行了计划', entities: [], meta: {} },
    { id: 'd_legacy_cont', ts: NOW - 2000, taskHint: '继续', summary: '改了 6 个文件', entities: [], meta: { files: ['src/panel.js', 'src/panel-export.js'], fileCount: 6 } },
  ]
  const session = await mount({
    get: (url) => {
      if (url.indexOf('view=digests') >= 0) return { ok: true, rows: legacyRows, total: 2, hasMore: false, revision: 'r1', detail: { id: legacyRows[0].id, turnRaws: [] } }
      if (url.indexOf('raws=1') >= 0) return rawPage()
      return fullState()
    },
  })
  const t = session.props.t
  click(byText(session.tree, t('muse_tab_raws'), (node) => node.props.role === 'tab'))
  session.tree = await rerender(session)
  click(byText(session.tree, t('mind_raw_filter_digests')))
  session.tree = await rerender(session)
  const titles = findAll(session.tree, (n) => typeof n.props.className === 'string' && n.props.className.split(/\s+/).indexOf('soul-digest-task') >= 0).map(textOf)
  assert.ok(titles.includes('执行 plan.md'), 'legacy @path row renders a compact title: ' + JSON.stringify(titles))
  assert.ok(titles.includes('修改 src/panel.js、src/panel-export.js 等 6 个文件'), 'legacy continuation row uses edited files: ' + JSON.stringify(titles))
  assert.equal(titles.some((x) => x.indexOf('C:\\Users') >= 0), false, 'no raw absolute path leaks into list titles')
  assert.equal(titles.includes('继续'), false)
  const direct = session.plugin.helpers.formatDigestCardTitle({ taskHint: '好的', meta: { commands: [{ description: 'Lint and commit Task 2', cmd: 'npm run lint' }] } })
  assert.equal(direct, 'Lint and commit Task 2')
  assert.equal(session.plugin.helpers.formatDigestCardTitle({ taskHint: '继续', meta: {} }), '继续', 'empty context keeps the original title')
  assert.equal(session.plugin.helpers.formatDigestCardTitle({ taskHint: '查一下：代码审查风险', meta: { files: ['src/panel.js'] } }), '查一下：代码审查风险')
  assert.equal(session.plugin.helpers.formatDigestCardTitle({ taskHint: '好的', meta: { deliverables: ['reports/summary.md'] } }), '交付 reports/summary.md')
  assert.equal(
    session.plugin.helpers.formatDigestCardTitle({ taskHint: '@docs/plans/2026-12-21-raw-slimming-redesign.md 审查这份 plan', meta: {} }),
    '2026-12-21-raw-slimming-redesign.md 审查这份 plan',
    'relative @path compresses to basename and preserves the trailing action',
  )
  assert.equal(
    session.plugin.helpers.formatDigestCardTitle({ taskHint: '旧截断…', taskHintDisplay: '2026-12-21-raw-slimming-redesign.md 审查这份 plan', meta: {} }),
    '2026-12-21-raw-slimming-redesign.md 审查这份 plan',
    'prefers backend projected taskHintDisplay when provided',
  )
})

test('quotes filter row: time dropdown switches 0/7/30 and the compact cleanup action keeps its full label', async () => {
  const session = await mount()
  const t = session.props.t
  click(byText(session.tree, t('muse_tab_raws'), (node) => node.props.role === 'tab'))
  session.tree = await rerender(session)
  const clsOf = (n) => String(n.props.className || '').split(/\s+/)
  const rawReads = () => session.calls.filter((c) => c.body === null && c.url.indexOf('raws=1') >= 0)
  const lastRawRead = () => rawReads().pop().url
  const topRow = byClass(session.tree, 'soul-raws-top-row')
  const cleanup = findAll(topRow, (n) => n.type === 'button' && clsOf(n).indexOf('soul-raws-top-action') >= 0)[0]
  assert.ok(cleanup, 'the compact cleanup action sits beside the search box')
  assert.equal(textOf(cleanup), t('raw_cleanup'))
  assert.equal(cleanup.props.title, t('raw_cleanup_action'), 'the full explanation stays in title')
  assert.equal(cleanup.props['aria-label'], t('raw_cleanup_action'), 'and in aria-label')
  click(cleanup)
  session.tree = await rerender(session)
  assert.ok(session.calls.some((c) => c.body && c.body.op === 'cleanup-raws' && c.body.dryRun === true), 'clicking still opens the cleanup preview')
  click(byText(byClass(session.tree, 'soul-modal'), t('cancel')))
  session.tree = await rerender(session)

  const pickDays = async (label) => {
    click(byClass(session.tree, 'raw-days-trigger'))
    session.tree = await rerender(session)
    const option = findAll(byClass(session.tree, 'soul-raws-dd-menu'), (n) => n.type === 'button' && n.props.role === 'option' && textOf(n) === label)[0]
    assert.ok(option, 'option ' + label + ' is listed')
    click(option)
    session.tree = await rerender(session)
  }
  const base = rawReads().length
  await pickDays(t('mind_raw_days_7'))
  assert.ok(rawReads().length > base && lastRawRead().indexOf('days=7') >= 0, 'picking 7 days reloads with days=7')
  assert.equal(textOf(byClass(session.tree, 'raw-days-trigger')), t('mind_raw_days_7'))
  await pickDays(t('mind_raw_days_30'))
  assert.ok(lastRawRead().indexOf('days=30') >= 0, 'picking 30 days reloads with days=30')
  assert.equal(textOf(byClass(session.tree, 'raw-days-trigger')), t('mind_raw_days_30'))
  await pickDays(t('mind_raw_days_all'))
  assert.equal(lastRawRead().indexOf('days='), -1, 'picking Any time drops the days filter')
  assert.equal(textOf(byClass(session.tree, 'raw-days-trigger')), t('mind_raw_days_all'))

  // Filler cleanup is a global action, so it stays out of the digests sub-view.
  click(byText(session.tree, t('mind_raw_filter_digests')))
  session.tree = await rerender(session)
  const digestTopRow = byClass(session.tree, 'soul-raws-top-row')
  assert.ok(digestTopRow, 'top row container stays the same on digests')
  const digestActions = findAll(digestTopRow, (n) => n.type === 'button' && clsOf(n).indexOf('soul-raws-top-action') >= 0)
  assert.equal(digestActions.length, 0, 'the filler cleanup action is hidden on the digests view')
})

test('focusQuoteExcerpt never slices through a long Markdown link at either window edge', () => {
  const mini = createMiniReact()
  const { plugin } = loadClient(mini.React, { document: mini.document, timeout: () => 0 })
  const link = '[panel-export.js:283](C:/Users/Administrator/Desktop/plugin/dsh-memora/src/panel-export.js#L283)'
  const limit = 220

  // Case 1: the window start would land inside the link; it must move past the link.
  const head = '前置说明'.repeat(24)
  const mid = '中间过渡'.repeat(8)
  const hitAt = head.length + link.length + mid.length
  const rawStart = head + link + mid + '关键结论：窗口从这里开始读取。' + '补充尾部'.repeat(20)
  const naiveStart = hitAt - Math.floor(limit * 0.3)
  assert.ok(naiveStart > head.length && naiveStart < head.length + link.length, 'fixture puts the naive window start inside the link')
  const focused = plugin.helpers.focusQuoteExcerpt(rawStart, '关键结论', limit)
  assert.ok(focused.indexOf('关键结论') >= 0, 'the focused excerpt keeps the matching phrase')
  assert.equal(focused.indexOf('C:/Users/'), -1, 'no broken path fragment: ' + JSON.stringify(focused))
  assert.equal(focused.indexOf('#L283)'), -1, 'no dangling link tail: ' + JSON.stringify(focused))
  assert.ok(focused.charAt(0) === '…', 'a focused excerpt is marked with a leading ellipsis')

  // Case 2: the window end would land inside the link; it must pull back before the link.
  const para1 = '开头段落只谈背景，与结论无关。'.repeat(4)
  const lead = '结论段落的开头说明文字'.repeat(14)
  const rawEnd = para1 + '\n\n' + lead + link + '后面的补充说明文字'.repeat(10)
  const naiveEnd = para1.length + 2 + limit
  const linkStart = para1.length + 2 + lead.length
  assert.ok(naiveEnd > linkStart && naiveEnd < linkStart + link.length, 'fixture puts the naive window end inside the link')
  const focusedEnd = plugin.helpers.focusQuoteExcerpt(rawEnd, '开头说明文字', limit)
  assert.equal(focusedEnd.indexOf('C:/Users/'), -1, 'truncated end never leaks a partial path: ' + JSON.stringify(focusedEnd))
  assert.equal(focusedEnd.indexOf('#L283)'), -1, 'truncated end never leaves a dangling link tail')
  assert.ok(focusedEnd.indexOf('开头说明文字') >= 0, 'the matching paragraph is still shown')
})

test('focusQuoteExcerpt never starts or ends inside an inline code span', () => {
  const mini = createMiniReact()
  const { plugin } = loadClient(mini.React, { document: mini.document, timeout: () => 0 })
  const code = '`a_very_long_inline_code_identifier_that_spans_past_the_window_boundary`'
  const marker = '命中关键词'

  // Start alignment: the naive window start lands inside the code span; the hit right
  // after it still fits, so the window must jump past the whole span.
  const limit = 80
  const head = '背景铺垫'.repeat(25)
  const raw = head + code + marker + '出现在这里。' + '后续说明'.repeat(30)
  const hitAt = raw.indexOf(marker)
  const codeStart = raw.indexOf(code)
  const naiveStart = hitAt - Math.floor(limit * 0.3)
  assert.ok(naiveStart > codeStart && naiveStart < codeStart + code.length, 'fixture puts the naive start inside the code span')
  const focused = plugin.helpers.focusQuoteExcerpt(raw, marker, limit)
  assert.ok(focused.indexOf(marker) >= 0, 'the matching phrase survives the realignment')
  assert.equal(focused.indexOf('a_very_long_inline_code_identifier'), -1, 'no code span is cut in half: ' + JSON.stringify(focused))
  assert.equal(focused.indexOf('`'), -1, 'no dangling backtick: ' + JSON.stringify(focused))

  // End alignment: the naive window end lands inside a later code span; it must pull back.
  const tailCode = '`tail_identifier_that_would_be_cut_by_the_window_end_marker`'
  const rawEnd = marker + '出现在最前面。' + '铺垫文字'.repeat(4) + tailCode + '结尾说明'.repeat(20)
  const limitEnd = 80
  const endCodeStart = rawEnd.indexOf(tailCode)
  const naiveEnd = limitEnd
  assert.ok(naiveEnd > endCodeStart && naiveEnd < endCodeStart + tailCode.length, 'fixture puts the naive end inside the code span')
  const focusedEnd = plugin.helpers.focusQuoteExcerpt(rawEnd, marker, limitEnd)
  assert.ok(focusedEnd.indexOf(marker) >= 0)
  assert.equal(focusedEnd.indexOf('tail_identifier'), -1, 'truncated end never leaves half a code span: ' + JSON.stringify(focusedEnd))
  assert.equal((focusedEnd.split('`').length - 1) % 2, 0, 'backticks stay balanced')
})

test('renderQuoteParagraphs hides code fences and heading hashes while keeping fenced code literal', () => {
  const mini = createMiniReact()
  const { plugin } = loadClient(mini.React, { document: mini.document, timeout: () => 0 })
  const quote = [
    '## 结论',
    '修复了渲染问题。',
    '```package.json:73',
    '"name": "**demo**"',
    '"link": "[x](C:/a/b.js)"',
    '# not a heading',
    '```',
    '### 后续',
    '完成。',
  ].join('\n')
  const html = toHtml(plugin.helpers.renderQuoteParagraphs(quote, 'q'))
  assert.equal(html.indexOf('```'), -1, 'no raw fence markers remain: ' + html)
  assert.equal(html.indexOf('##'), -1, 'no raw heading hashes remain: ' + html)
  assert.match(html, /<strong>结论<\/strong>/)
  assert.match(html, /<strong>后续<\/strong>/)
  assert.ok(html.indexOf('package.json:73') >= 0, 'the fence label is shown without backticks')
  assert.ok(html.indexOf('"name": "**demo**"') >= 0, 'fenced code keeps its asterisks literally')
  assert.ok(html.indexOf('"link": "[x](C:/a/b.js)"') >= 0, 'fenced code keeps its link syntax literally')
  assert.equal(html.indexOf('<strong>demo</strong>'), -1, 'no inline bold inside fenced code')
  assert.equal(html.indexOf('soul-md-link-text'), -1, 'no inline links inside fenced code')
  assert.equal(html.indexOf('<strong>not a heading</strong>'), -1, 'a heading marker inside fenced code stays literal')
})

test('RawsView renders inline alert and clears stale rows when a non-append raw query fails', async () => {
  let failNext = false
  const initialRow = rawRow({ id: 'r_stale', text: '旧列表里的原话' })
  const session = await mount({
    get: (url) => {
      if (url.indexOf('raws=1') >= 0) {
        if (failNext) return { ok: false, code: 'invalid_time_range', error: 'Invalid time range: since is after until' }
        return rawPage({ rows: [initialRow], raws: [initialRow], total: 1 })
      }
      return fullState()
    },
  })
  const t = session.props.t
  click(byText(session.tree, t('muse_tab_raws'), (node) => node.props.role === 'tab'))
  session.tree = await rerender(session)
  assert.match(toHtml(session.tree), /旧列表里的原话/)

  failNext = true
  click(byClass(session.tree, 'raw-days-trigger'))
  session.tree = await rerender(session)
  const calDays = findAll(session.tree, (n) => n.type === 'button' && n.props && typeof n.props['data-date'] === 'string')
  assert.ok(calDays.length >= 28, 'inline calendar mounts inside the time-range popover')
  click(calDays[10])
  session.tree = await rerender(session)

  const errBox = byClass(session.tree, 'soul-errbox')
  assert.ok(errBox, 'failed non-append raw query renders an inline error box')
  assert.equal(errBox.props.role, 'alert')
  assert.match(textOf(errBox), /Invalid time range: since is after until/)
  assert.equal(toHtml(session.tree).indexOf('旧列表里的原话'), -1, 'stale rows are cleared when the query fails')
})

test('RawsView merges time presets and custom date range into one dropdown popover without crowding the filter bar', async () => {
  const session = await mount()
  const t = session.props.t
  click(byText(session.tree, t('muse_tab_raws'), (node) => node.props.role === 'tab'))
  session.tree = await rerender(session)

  // Collapsed filter bar: no native date inputs and calendar stays inside the popover
  assert.equal(findAll(session.tree, (n) => n.type === 'input' && n.props.type === 'date').length, 0, 'no native date inputs rendered')
  assert.equal(findAll(session.tree, (n) => n.props && typeof n.props.className === 'string' && n.props.className.includes('soul-raws-cal-grid')).length, 0, 'calendar stays inside the popover when collapsed')
  assert.equal(textOf(byClass(session.tree, 'raw-days-trigger')), t('mind_raw_days_all'))

  // Open the unified time-range popover
  click(byClass(session.tree, 'raw-days-trigger'))
  session.tree = await rerender(session)
  const menu = byClass(session.tree, 'soul-raws-dd-menu')
  assert.ok(menu, 'time-range popover opens')
  assert.ok(String(menu.props.className).includes('has-dates'))
  assert.equal(findAll(menu, (n) => n.type === 'input' && n.props.type === 'date').length, 0, 'uses custom inline calendar instead of native date input')
  const dayBtns = findAll(menu, (n) => n.type === 'button' && n.props && typeof n.props['data-date'] === 'string')
  assert.ok(dayBtns.length >= 28, 'inline calendar renders full month grid')

  // Setting custom range by clicking start and end days updates trigger label cleanly
  const firstInMonth = dayBtns.find((n) => !String(n.props.className || '').includes('muted') && n.props['data-date'].endsWith('-01'))
  const tenthInMonth = dayBtns.find((n) => !String(n.props.className || '').includes('muted') && n.props['data-date'].endsWith('-10'))
  assert.ok(firstInMonth && tenthInMonth)
  const startIso = firstInMonth.props['data-date']
  const endIso = tenthInMonth.props['data-date']
  click(firstInMonth)
  session.tree = await rerender(session)
  const tenthAfter = findAll(byClass(session.tree, 'soul-raws-dd-menu'), (n) => n.type === 'button' && n.props && n.props['data-date'] === endIso)[0]
  click(tenthAfter)
  session.tree = await rerender(session)
  const triggerAfter = byClass(session.tree, 'raw-days-trigger')
  assert.equal(textOf(triggerAfter), startIso.slice(5).replace('-', '/') + ' – ' + endIso.slice(5).replace('-', '/'))
  assert.equal(triggerAfter.props.title, startIso + ' ~ ' + endIso)
  assert.ok(String(triggerAfter.props.className).includes('active'))

  // Clear button resets back to default preset label
  const clearBtn = byClass(session.tree, 'soul-raws-date-clear')
  assert.ok(clearBtn, 'clear button appears when custom dates are active')
  click(clearBtn)
  session.tree = await rerender(session)
  assert.equal(textOf(byClass(session.tree, 'raw-days-trigger')), t('mind_raw_days_all'))
})

test('renderMuseInlineMd renders CommonMark double-backtick code once and never emits empty code pills', () => {
  const mini = createMiniReact()
  const { plugin } = loadClient(mini.React, { document: mini.document, timeout: () => 0 })
  const rendered = plugin.helpers.renderMuseInlineMd('（`` `代码` ``、**加粗**）')
  const html = toHtml(rendered)
  const codes = findAll(rendered, (node) => node.type === 'code')
  assert.equal(codes.length, 1, 'exactly one code element is produced: ' + html)
  assert.equal(textOf(codes[0]), '`代码`', 'the symmetric padding spaces are removed, inner backticks stay')
  assert.equal(codes[0].props.className, 'soul-muse-code')
  assert.match(html, /<strong>加粗<\/strong>/)
  assert.equal(html.indexOf('> <'), -1, 'no whitespace-only code pill')

  const spaced = plugin.helpers.renderMuseInlineMd('前 ` ` 后')
  assert.equal(findAll(spaced, (node) => node.type === 'code').length, 0, 'a whitespace-only single-backtick span is not a code pill')
  const plain = toHtml(plugin.helpers.renderMuseInlineMd('看 `x` 和 `` a ` b `` 即可'))
  assert.match(plain, /<code[^>]*>x<\/code>/)
  assert.match(plain, /<code[^>]*>a ` b<\/code>/)
  assert.equal(findAll(plugin.helpers.renderMuseInlineMd('看 `x` 和 `` a ` b `` 即可'), (node) => node.type === 'code').length, 2)
})

test('createTempMindEnv closes tracked SQLite handles before removing the temp dir', async () => {
  const { existsSync } = await import('node:fs')
  const { DatabaseSync } = await import('node:sqlite')
  const { createTempMindEnv } = await import('./helpers.js')
  const env = createTempMindEnv('dsh-mind-env-test-')
  const db = new DatabaseSync(env.dbPath)
  env.trackHandle(db)
  db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY)')
  assert.ok(existsSync(env.dir), 'temp dir exists before cleanup')
  env.cleanup()
  assert.equal(existsSync(env.dir), false, 'temp dir removed cleanly without EBUSY/EPERM')
})

// ---------- Phase 3 UI upgrade regression tests ----------

test('phase3 sidebar: session modes post set-session-mode, polling is guarded, and recalled card retires old memories', async () => {
  const t = (key, params) => {
    const template = localeZh.messages[key] === undefined ? key : localeZh.messages[key]
    if (params === undefined) return template
    return template.replace(/\{(\w+)\}/g, (whole, name) => (name in params ? String(params[name]) : whole))
  }
  let recalled = [
    { ref: 'raw:r1', kind: 'raw', id: 'r1', line: '第一行', summary: '旧习惯', ts: NOW, scopeKind: 'person', retired: false },
    { ref: 'fact:f1', kind: 'fact', id: 'f1', line: '', summary: '旧结论', ts: NOW, scopeKind: 'person', retired: false },
    { ref: 'digest:d1', kind: 'digest', id: 'd1', line: '', summary: '旧摘要', ts: NOW, scopeKind: 'person', retired: true },
  ]
  const poll = { fn: null, ms: 0, cleared: false }
  const session = await mountSidebar({
    window: {
      setInterval(fn, ms) { poll.fn = fn; poll.ms = ms; return 99 },
      clearInterval(id) { if (id === 99) poll.cleared = true },
    },
    get: () => Object.assign(fullState(), { sessionId: 's1', sessionMode: 'normal', recalled: recalled.slice() }),
    post: (body) => {
      if (body.op === 'set-session-mode') return { ok: true, sessionId: body.sessionId, mode: body.mode }
      if (body.op === 'retire-raw') { recalled = recalled.filter((x) => x.id !== body.id); return { ok: true, id: body.id, retired: true } }
      return postAnswer(body)
    },
  })
  assert.equal(poll.ms, 10000, 'sidebar polls every ~10s when a browser timer exists')
  assert.equal(typeof poll.fn, 'function')
  let html = toHtml(session.tree)
  assert.match(html, new RegExp(t('mind_insp_recalled_title')))
  for (const txt of ['旧习惯', '旧结论', '旧摘要', t('mind_insp_recall_kind_raw'), t('mind_insp_recall_kind_fact'), t('mind_insp_recalled_retired')]) {
    assert.ok(html.indexOf(txt) >= 0, 'recalled card shows ' + txt)
  }
  const modeButtons = findAll(session.tree, (n) => n.type === 'button' && n.props.role === 'tab' && textOf(n) === t('mind_session_mode_no_recall'))
  assert.equal(modeButtons.length, 1)
  click(modeButtons[0])
  await flush()
  const modeCall = session.calls.find((c) => c.body && c.body.op === 'set-session-mode')
  assert.deepEqual(modeCall.body, { op: 'set-session-mode', sessionId: 's1', mode: 'no-recall' })

  const retireBtns = findAll(session.tree, (n) => n.type === 'button' && String(n.props.className || '').indexOf('soul-insp-recall-btn') >= 0)
  assert.equal(retireBtns.length, 2, 'only non-retired raw/fact items get the outdated button')
  click(retireBtns[0])
  await flush()
  const retireCall = session.calls.find((c) => c.body && c.body.op === 'retire-raw')
  assert.ok(retireCall)
  assert.equal(retireCall.body.id, 'r1')
  const after = await rerenderSidebar(session)
  assert.equal(toHtml(after).indexOf('旧习惯'), -1, 'retired recalled item disappears after refresh')
  assert.ok(toHtml(after).indexOf('旧结论') >= 0)

  const recallHeader = findAll(session.tree, (n) => n.type === 'button' && n.props.className === 'soul-insp-sec-head toggle')
  click(recallHeader[1])
  const folded = await session.mini.render(session.plugin.rightTab, session.props)
  assert.equal(findAll(folded, (n) => n.type === 'button' && n.props.className === 'soul-insp-sec-head toggle')[1].props['aria-expanded'], 'false')

  session.mini.unmount()
  assert.equal(poll.cleared, true, 'polling interval is cleaned up on unmount')
})

test('sidebar explains a proactive recall and can mute that item from future recalls', async () => {
  let recalled = [{
    ref: 'fact:f-mute', kind: 'fact', id: 'f-mute', line: '', summary: '数据库偏好',
    ts: NOW, scopeKind: 'person', retired: false, reasonKind: 'keyword', reasonTerms: ['SQLite', 'busy_timeout'],
  }]
  const session = await mountSidebar({
    get: () => Object.assign(fullState(), { sessionId: 's-mute', sessionMode: 'normal', recalled: recalled.slice() }),
    post: (body) => {
      if (body.op === 'mute-recall-ref') {
        recalled = recalled.filter((item) => item.ref !== body.ref)
        return { ok: true, ref: body.ref }
      }
      return postAnswer(body)
    },
  })
  const t = session.props.t
  let text = textOf(session.tree)
  assert.ok(text.includes(t('mind_insp_recall_reason_keyword', { 0: 'SQLite、busy_timeout' })), 'the reason stays human-readable')
  const mute = byClass(session.tree, 'soul-insp-recall-mute-btn')
  assert.ok(mute, 'each recall offers a future-mute action')
  click(mute)
  await flush()
  assert.deepEqual(session.calls.find((call) => call.body && call.body.op === 'mute-recall-ref').body, {
    op: 'mute-recall-ref',
    ref: 'fact:f-mute',
  })
  const after = await rerenderSidebar(session)
  text = textOf(after)
  assert.equal(text.includes('数据库偏好'), false, 'the muted item disappears immediately')
})

test('P2-4 sidebar recall reason shows rerank and deduplicated section title with safe keyword fallback', async () => {
  const longSection = '超长小节标题用于验证前端二十四字截断边界不溢出'.repeat(2)
  const recalled = [
    {
      ref: 'topic:global:ops', kind: 'topic', id: 'global:ops', line: '[专题:ops > 构建约定] 使用 pnpm',
      summary: '[专题:ops > 构建约定] 使用 pnpm', ts: NOW, scopeKind: 'person', retired: false,
      reasonKind: 'hybrid', reasonTerms: ['pnpm'], rerankConfirmed: true, sectionTitle: '构建约定',
    },
    {
      ref: 'fact:f-sec', kind: 'fact', id: 'f-sec', line: '独立事实正文',
      summary: '独立事实正文', ts: NOW, scopeKind: 'project', retired: false,
      reasonKind: 'rerank', reasonTerms: [], rerankConfirmed: false, sectionTitle: '  ' + longSection + '  ',
    },
    {
      ref: 'fact:f-kw', kind: 'fact', id: 'f-kw', line: '只有关键词通道但词表为空',
      summary: '只有关键词通道但词表为空', ts: NOW, scopeKind: 'project', retired: false,
      reasonKind: 'keyword', reasonTerms: ['', 123], rerankConfirmed: false, sectionTitle: '',
    },
  ]
  const session = await mountSidebar({
    get: () => Object.assign(fullState(), { sessionId: 's-p2-attr', sessionMode: 'normal', recalled }),
    post: postAnswer,
  })
  const t = session.props.t
  const text = textOf(session.tree)
  assert.ok(text.includes(t('mind_insp_recall_reason_hybrid')), 'shows base hybrid channel')
  assert.ok(text.includes(t('mind_insp_recall_reason_rerank_confirmed')), 'shows rerank confirmation')
  assert.equal(text.includes(t('mind_insp_recall_reason_section', { 0: '构建约定' })), false, 'skips section title already present in main text')
  assert.ok(text.includes(t('mind_insp_recall_reason_rerank')), 'shows cross-language rerank channel')
  const expectedSection = Array.from(longSection).slice(0, 24).join('') + '…'
  assert.ok(text.includes(t('mind_insp_recall_reason_section', { 0: expectedSection })), 'truncates long section title to 24 code points')
  assert.ok(text.includes(t('mind_raw_match_keyword')), 'falls back to generic keyword label when reasonTerms is empty')
  assert.equal(text.includes(t('mind_insp_recall_reason_keyword', { 0: '' })), false, 'never renders an empty keyword suffix')
})

async function mountDigestDetail(row) {
  const session = await mount({
    get: (url) => {
      if (url.indexOf('view=digest-detail') >= 0) return { ok: true, id: row.id, row, turnRaws: [] }
      if (url.indexOf('view=digests') >= 0) return { ok: true, rows: [row], total: 1, hasMore: false, revision: 'r1', detail: { id: row.id, row, turnRaws: [] } }
      if (url.indexOf('raws=1') >= 0) return rawPage()
      return fullState()
    },
  })
  const t = session.props.t
  click(byText(session.tree, t('muse_tab_raws'), (node) => node.props.role === 'tab'))
  session.tree = await rerender(session)
  click(byText(session.tree, t('mind_raw_filter_digests')))
  session.tree = await rerender(session)
  await flush()
  session.tree = await rerender(session)
  return session
}

test('digest detail shows codeDrifted warn badge with changed-file title while list rows stay clean', async () => {
  const base = { id: 'd_drift', ts: NOW - 1000, summary: '调整缓存实现', entities: [], scopeKind: 'project', scopeKey: 'ws-1', status: 'ok', meta: { files: ['src/a.js'] } }
  const drifted = Object.assign({}, base, { codeDrifted: true, changedFiles: ['src/a.js', 'lib/sub/b.js', 'src/c.js', 'src/d.js'] })
  const session = await mountDigestDetail(drifted)
  const t = session.props.t
  const article = byClass(session.tree, 'soul-raws-article')
  assert.ok(article, 'reader article renders')
  const warnBadges = findAll(article, (n) => typeof n.props.className === 'string' && n.props.className.split(/\s+/).indexOf('warn') >= 0 && n.props.className.indexOf('soul-digest-badge') >= 0)
  assert.equal(warnBadges.length, 1, 'exactly one drift badge in detail badges')
  assert.equal(textOf(warnBadges[0]), t('mind_digest_badge_code_drifted'))
  assert.equal(warnBadges[0].props.title, t('mind_digest_code_' + 'drifted_title', { 0: 'a.js, b.js, c.js' }))
  const listItem = findAll(session.tree, (n) => typeof n.props.className === 'string' && n.props.className.split(/\s+/).indexOf('soul-digest-item') >= 0)[0]
  assert.ok(listItem, 'left list row renders')
  assert.equal(textOf(listItem).includes(t('mind_digest_badge_code_drifted')), false, 'left 128px list row does not show drift pill')
  assert.equal(findAll(listItem, (n) => typeof n.props.className === 'string' && n.props.className.indexOf('soul-digest-badge') >= 0 && n.props.className.split(/\s+/).indexOf('warn') >= 0).length, 0)

  for (const value of [false, null, undefined]) {
    const cleanRow = Object.assign({}, base, { codeDrifted: value })
    const cleanSession = await mountDigestDetail(cleanRow)
    const cleanArticle = byClass(cleanSession.tree, 'soul-raws-article')
    assert.equal(textOf(cleanArticle).includes(t('mind_digest_badge_code_drifted')), false, 'codeDrifted=' + String(value) + ' renders no drift badge')
  }
})

test('digest detail renders compact fixPairs, hides duplicate fixed red errors, and degrades safely', async () => {
  const longErr = 'Error: ' + '😀'.repeat(45) + ' tail'
  const longCmd = 'npm run verify -- ' + 'x'.repeat(70)
  const row = {
    id: 'd_fix', ts: NOW - 1000, summary: '修复了单测报错', entities: [], scopeKind: 'project', scopeKey: 'ws-1', status: 'fixed',
    meta: {
      errors: ['Error: stale unresolved copy that is already fixed'],
      fixPairs: [
        { error: longErr, fixCmd: longCmd, files: ['src/deep/alpha.js', 'lib/beta.js', 'src/gamma.js'] },
        { error: 'Build failed', fixCmd: null, files: ['src/patch.js'] },
        { error: 'Third error', fixCmd: 'pnpm test', files: [] },
        { error: 'Fourth should be capped', fixCmd: 'pnpm test 4', files: [] },
        null,
        { error: '   ', fixCmd: 'npm test', files: [] },
        { error: 'only error without fix', fixCmd: '', files: [] },
      ],
    },
  }
  const session = await mountDigestDetail(row)
  const t = session.props.t
  const article = byClass(session.tree, 'soul-raws-article')
  const text = textOf(article)
  assert.ok(text.includes(t('mind_digest_fix_pairs_title')), 'fix pairs section renders')
  assert.equal(text.includes(t('mind_digest_errors_title')), false, 'status=fixed with fixPairs hides contradictory red errors section')
  assert.equal(findAll(article, (n) => typeof n.props.className === 'string' && n.props.className.indexOf('soul-digest-err-box') >= 0).length, 0)

  const sections = findAll(article, (n) => typeof n.props.className === 'string' && n.props.className.split(/\s+/).indexOf('soul-digest-section') >= 0)
  const fixSection = sections.find((s) => textOf(s).includes(t('mind_digest_fix_pairs_title')))
  assert.ok(fixSection)
  const fixRows = findAll(fixSection, (n) => typeof n.props.className === 'string' && n.props.className.split(/\s+/).indexOf('soul-digest-cmd-row') >= 0)
  assert.equal(fixRows.length, 3, 'caps at 3 fix pairs and drops invalid entries')
  assert.equal(findAll(fixSection, (n) => n.props.className === 'soul-digest-cmd-ok' && textOf(n) === '✓').length, 3, 'reuses green check mark class')

  const firstLabel = findAll(fixRows[0], (n) => n.type === 'span' && n.props.title)[0]
  assert.ok(firstLabel, 'first pair has title with full details')
  const expectedErrShort = Array.from(longErr.replace(/\s+/g, ' ').trim()).slice(0, 40).join('') + '…'
  const expectedCmdShort = Array.from(longCmd.replace(/\s+/g, ' ').trim()).slice(0, 60).join('') + '…'
  assert.equal(textOf(firstLabel), expectedErrShort + ' → ' + expectedCmdShort + ' (alpha.js、beta.js)')
  assert.ok(firstLabel.props.title.includes(longErr), 'full untruncated error stays in title')
  assert.ok(firstLabel.props.title.includes(longCmd), 'full untruncated command stays in title')
  assert.ok(firstLabel.props.title.includes('src/gamma.js'), 'full file list stays in title')
  assert.ok(textOf(fixRows[1]).includes(t('mind_digest_fix_pair_files', { 0: 'patch.js' })), 'null fixCmd falls back to modified files wording')

  for (const badMeta of [{}, { fixPairs: null }, { fixPairs: 'oops' }, { fixPairs: [null, { error: '' }, { error: 'err only' }] }]) {
    const legacy = Object.assign({}, row, { status: 'error', meta: Object.assign({ errors: ['Still broken'] }, badMeta) })
    const legacySession = await mountDigestDetail(legacy)
    const legacyArticle = byClass(legacySession.tree, 'soul-raws-article')
    assert.equal(textOf(legacyArticle).includes(t('mind_digest_fix_pairs_title')), false, 'invalid/absent fixPairs silently renders nothing')
    assert.equal(textOf(legacyArticle).includes('Still broken'), true, 'unresolved errors still show when status is not fixed')
  }
})

test('phase3 quotes: retired group, retire/unretire ops and promote-raw modal targets', async () => {
  const t = tOf({ i18n: { zh: localeZh.messages } })
  const retiredRow = rawRow({ id: 'r9', text: '旧句子已经过时', retiredAt: NOW - 5000 })
  const session = await mount({
    get: (url) => {
      if (url.indexOf('raws=1') >= 0) {
        if (url.indexOf('status=retired') >= 0) {
          return rawPage({ rows: [retiredRow], raws: [retiredRow], total: 1, counts: { user: 2, all: 3, retired: 1, deleted: 0 } })
        }
        return rawPage({ counts: { user: 1, all: 3, retired: 1, deleted: 0 } })
      }
      return fullState()
    },
    post: (body) => {
      if (body.op === 'retire-raw') return { ok: true, id: body.id, retired: true }
      if (body.op === 'unretire-raw') return { ok: true, id: body.id, retired: false }
      if (body.op === 'promote-raw') return { ok: true, target: body.target, muse: fullState().muse }
      return postAnswer(body)
    },
  })
  click(byText(session.tree, t('muse_tab_raws'), (n) => n.props.role === 'tab'))
  session.tree = await rerender(session)
  click(byClass(session.tree, 'soul-raws-status-toggle'))
  session.tree = await rerender(session)
  click(byText(session.tree, t('mind_raw_filter_retired'), (n) => n.props.role === 'option'))
  session.tree = await rerender(session)
  assert.ok(session.calls.some((c) => c.body === null && c.url.indexOf('status=retired') >= 0), 'retired filter sends status=retired')
  assert.match(toHtml(session.tree), /旧句子已经过时/)
  click(byText(session.tree, t('raw_unretire_btn')))
  session.tree = await rerender(session)
  const unretire = session.calls.find((c) => c.body && c.body.op === 'unretire-raw')
  assert.equal(unretire.body.id, 'r9')

  click(byClass(session.tree, 'soul-raws-status-toggle'))
  session.tree = await rerender(session)
  click(byText(session.tree, t('mind_raw_filter_active'), (n) => n.props.role === 'option'))
  session.tree = await rerender(session)
  click(byText(session.tree, t('mind_raw_filter_user')))
  session.tree = await rerender(session)
  click(byClass(session.tree, 'soul-raw-more-btn'))
  session.tree = await rerender(session)
  click(byText(session.tree, t('raw_retire_btn')))
  session.tree = await rerender(session)
  const retire = session.calls.find((c) => c.body && c.body.op === 'retire-raw')
  assert.equal(retire.body.id, 'r1')

  click(byClass(session.tree, 'soul-raw-more-btn'))
  session.tree = await rerender(session)
  click(byText(session.tree, t('raw_promote_btn')))
  session.tree = await rerender(session)
  let modal = byClass(session.tree, 'soul-modal')
  assert.ok(modal)
  click(findAll(modal, (n) => n.type === 'button' && n.props.role === 'tab' && textOf(n) === t('raw_promote_target_timeline'))[0])
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  modal = byClass(session.tree, 'soul-modal')
  const subj = findAll(modal, (n) => n.type === 'input' && n.props.id === 'soul-promote-subject')[0]
  subj.props.onChange({ target: { value: '部署规范' } })
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  const pred = findAll(session.tree, (n) => n.type === 'input' && n.props.id === 'soul-promote-predicate')[0]
  pred.props.onChange({ target: { value: '发布流程' } })
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  click(findAll(byClass(session.tree, 'soul-modal'), (n) => n.type === 'button' && textOf(n) === t('raw_promote_submit'))[0])
  session.tree = await rerender(session)
  const promo = session.calls.find((c) => c.body && c.body.op === 'promote-raw')
  assert.equal(promo.body.rawId, 'r1')
  assert.equal(promo.body.target, 'timeline')
  assert.equal(promo.body.subject, '部署规范')
  assert.equal(promo.body.predicate, '发布流程')

  click(byClass(session.tree, 'soul-raw-more-btn'))
  session.tree = await rerender(session)
  click(byText(session.tree, t('raw_promote_btn')))
  session.tree = await rerender(session)
  modal = byClass(session.tree, 'soul-modal')
  click(findAll(modal, (n) => n.type === 'button' && n.props.role === 'tab' && textOf(n) === t('raw_promote_target_topic'))[0])
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  const topicInput = findAll(session.tree, (n) => n.type === 'input' && n.props.id === 'soul-promote-topic')[0]
  topicInput.props.onChange({ target: { value: '部署笔记' } })
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  click(findAll(byClass(session.tree, 'soul-modal'), (n) => n.type === 'button' && textOf(n) === t('raw_promote_submit'))[0])
  session.tree = await rerender(session)
  const promo2 = session.calls.filter((c) => c.body && c.body.op === 'promote-raw')[1]
  assert.equal(promo2.body.target, 'topic')
  assert.equal(promo2.body.topic, '部署笔记')
})

test('phase3 digests: project cards, scope filter, turn jump, save to memory, retire and delete', async () => {
  const t = tOf({ i18n: { zh: localeZh.messages } })
  const row = {
    id: 'd_1', ts: NOW - 1200, taskHint: '重构下拉菜单', summary: '修改了 src/db.js，解决 SQLITE_BUSY',
    entities: ['src/db.js', 'SQLITE_BUSY'], scopeKind: 'project', scopeKey: 'demo-abc', workspaceName: 'demo', status: 'active',
    meta: { files: ['src/a.js', 'src/b.js'], tests: [{ ok: true }], commands: [{ cmd: 'npm test', description: '单元测试', ok: true }], status: 'ok' },
    turnRaws: [
      { id: 'r1', role: 'user', text: '请帮我重构下拉菜单', ts: NOW - 5000 },
      { id: 'r2', role: 'assistant', text: '已完成重构。', ts: NOW - 4000 },
    ],
  }
  const globalRow = { id: 'd_2', ts: NOW - 2000, summary: '全局摘要', entities: [], scopeKind: 'person', scopeKey: 'person', workspaceName: '全体记忆', status: 'active', meta: {} }
  const get = (url) => {
    if (url.indexOf('view=digests') >= 0) {
      if (url.indexOf('scope=workspace') >= 0) {
        return { ok: true, rows: [row], total: 1, hasMore: false, revision: 'r1', detail: { id: row.id, turnRaws: row.turnRaws } }
      }
      return {
        ok: true,
        rows: [row, globalRow],
        total: 2,
        hasMore: false,
        revision: 'r1',
        detail: { id: row.id, turnRaws: row.turnRaws },
      }
    }
    if (url.indexOf('raws=1') >= 0) return rawPage()
    return fullState()
  }
  const session = await mount({
    get,
    post: (body) => {
      if (body.op === 'quick-note') return { ok: true, muse: fullState().muse }
      if (body.op === 'digest-retire') return { ok: true, id: body.id, retired: true }
      if (body.op === 'digest-delete') return { ok: true, id: body.id, deleted: true }
      return postAnswer(body)
    },
  })
  click(byText(session.tree, t('muse_tab_raws'), (n) => n.props.role === 'tab'))
  session.tree = await rerender(session)
  click(byText(session.tree, t('mind_raw_filter_digests')))
  session.tree = await rerender(session)
  const html = toHtml(session.tree)
  assert.equal(session.calls.some((call) => call.url.indexOf('view=digests') >= 0), true, 'digest request was made')
  assert.match(html, /demo/)
  assert.match(html, /重构下拉菜单/)
  assert.match(html, /2 个文件/)
  assert.match(html, new RegExp(t('mind_digest_badge_tests_ok')))
  click(byClass(session.tree, 'digest-scope-trigger'))
  session.tree = await rerender(session)
  const demoOpt = findAll(byClass(session.tree, 'soul-raws-dd-menu'), (n) => n.type === 'button' && n.props.role === 'option' && textOf(n) === 'demo')[0]
  assert.ok(demoOpt, 'workspace project demo is listed in the scope dropdown')
  click(demoOpt)
  session.tree = await rerender(session)
  const scoped = session.calls.filter((c) => c.body === null && c.url.indexOf('view=digests') >= 0).pop()
  assert.match(scoped.url, /scope=workspace/)
  assert.match(scoped.url, /scopeKey=demo-abc/)

  const turnBtn = byClass(session.tree, 'soul-digest-turn')
  click(turnBtn)
  session.tree = await rerender(session)
  assert.ok(session.calls.some((c) => c.body === null && c.url.indexOf('raws=1') >= 0 && c.url.indexOf('id=r1') >= 0), 'turn click jumps to that raw quote')

  // fresh mount for reader actions
  const s2 = await mount({
    get,
    post: (body) => {
      if (body.op === 'quick-note') return { ok: true, muse: fullState().muse }
      if (body.op === 'digest-retire') return { ok: true, id: body.id, retired: true }
      if (body.op === 'digest-delete') return { ok: true, id: body.id, deleted: true }
      return postAnswer(body)
    },
  })
  click(byText(s2.tree, t('muse_tab_raws'), (n) => n.props.role === 'tab'))
  s2.tree = await rerender(s2)
  click(byText(s2.tree, t('mind_raw_filter_digests')))
  s2.tree = await rerender(s2)
  click(byClass(s2.tree, 'soul-digest-more-btn'))
  s2.tree = await rerender(s2)
  click(byText(s2.tree, t('mind_digest_save_memory')))
  s2.tree = await rerender(s2)
  const note = s2.calls.find((c) => c.body && c.body.op === 'quick-note')
  assert.equal(note.body.target, 'workspace')
  assert.equal(note.body.text, '- [工程摘要] ' + row.summary)
  click(byClass(s2.tree, 'soul-digest-more-btn'))
  s2.tree = await rerender(s2)
  click(byText(s2.tree, t('mind_digest_retire_btn')))
  s2.tree = await rerender(s2)
  assert.equal(s2.calls.find((c) => c.body && c.body.op === 'digest-retire').body.id, 'd_1')
  click(byText(s2.tree, t('raw_delete')))
  s2.tree = await s2.mini.render(s2.plugin.panel, s2.props)
  const dialog = byClass(s2.tree, 'soul-modal')
  assert.ok(dialog, 'digest delete asks for confirmation')
  assert.equal(s2.calls.some((c) => c.body && c.body.op === 'digest-delete'), false)
  click(findAll(dialog, (n) => n.type === 'button' && String(n.props.className || '').indexOf('soul-btn right danger') >= 0)[0])
  s2.tree = await rerender(s2)
  assert.equal(s2.calls.find((c) => c.body && c.body.op === 'digest-delete').body.id, 'd_1')
})

test('phase3 timeline: real project names, project filter, one-row grouping, folded versions, diff, retract/open doc', async () => {
  const t = tOf({ i18n: { zh: localeZh.messages } })
  const history = [
    { id: 'f_1', scopeKind: 'project', scopeKey: 'demo-abc', subject: '存储架构', predicate: '数据库', object: 'PostgreSQL', validFrom: NOW - 9000, validTo: NOW - 5000, active: false, pinned: false, sourceRawIds: ['r1'] },
    { id: 'f_2', scopeKind: 'project', scopeKey: 'demo-abc', subject: '存储架构', predicate: '数据库', object: 'SQLite 普通模式', validFrom: NOW - 5000, validTo: NOW - 3000, active: false, pinned: false, sourceRawIds: ['r1'], duplicateCount: 2 },
    { id: 'f_3', scopeKind: 'project', scopeKey: 'demo-abc', subject: '存储架构', predicate: '数据库', object: 'SQLite WAL', validFrom: NOW - 3000, validTo: NOW - 1000, active: false, pinned: false, sourceRawIds: ['r1'] },
    { id: 'f_4', scopeKind: 'project', scopeKey: 'demo-abc', subject: '存储架构', predicate: '数据库', object: '使用 **SQLite WAL** 与 `mmap`', validFrom: NOW - 1000, validTo: null, active: true, pinned: true, sourceRawIds: ['r1'] },
  ]
  const rawHistory = [
    ...history,
    { id: 'f_2b', scopeKind: 'project', scopeKey: 'demo-abc', subject: '存储架构', predicate: '数据库', object: 'SQLite 普通模式（重复审计）', validFrom: NOW - 4500, validTo: NOW - 4000, active: false, pinned: false, sourceRawIds: [] },
  ]
  const activeRow = { id: 'f_4', scopeKind: 'project', scopeKey: 'demo-abc', workspaceName: 'demo', subject: '存储架构', predicate: '数据库', object: '使用 **SQLite WAL** 与 `mmap`', validFrom: NOW - 1000, validTo: null, active: true, pinned: true, versionCount: 4, sourceRawIds: ['r1'] }
  const get = (url) => {
    if (url.indexOf('view=timeline') >= 0) return { ok: true, rows: [activeRow], total: 1, counts: { active: 1, superseded: 3, all: 4 }, hasMore: false }
    if (url.indexOf('view=fact-history') >= 0) {
      return { ok: true, history: history, rawHistory: rawHistory, rawHistoryCount: rawHistory.length, entities: [{ name: 'SQLite', normName: 'sqlite' }], neighbors: [{ name: 'src/db.js', normName: 'src/db.js', relation: 'fixes' }], sourceRaws: [rawRow({ id: 'r1' })] }
    }
    return fullState()
  }
  const session = await mount({
    get,
    post: (body) => {
      if (body.op === 'fact-retract') return { ok: true, fact: { id: body.id } }
      return postAnswer(body)
    },
  })
  click(byText(session.tree, t('muse_tab_timeline'), (n) => n.props.role === 'tab'))
  session.tree = await rerender(session)
  let html = toHtml(session.tree)
  let text = textOf(session.tree)
  assert.equal(text.indexOf('本项目'), -1, 'timeline never uses the vague placeholder')
  assert.match(text, /存储架构 · 数据库/)
  assert.match(text, /共 4 版/)
  assert.match(text, /使用 /)
  assert.equal(text.indexOf('**'), -1, 'markdown bold markers are rendered, not exposed')
  assert.equal(text.indexOf('`'), -1, 'backticks are rendered, not exposed')
  assert.ok(html.indexOf('soul-tl-diff-add') >= 0, 'new version highlights added text')
  assert.equal(text.indexOf('PostgreSQL'), -1, 'only current and previous versions show by default')
  click(byText(session.tree, t('mind_tl_show_older', { 0: 2 })))
  session.tree = await rerender(session)
  assert.ok(textOf(session.tree).indexOf('PostgreSQL') >= 0, 'expanding reveals older versions')
  assert.equal(textOf(session.tree).indexOf('重复审计'), -1, 'raw duplicate audit rows are not shown as extra versions')
  assert.ok(textOf(session.tree).indexOf(t('mind_tl_merged_versions', { 0: 1 })) >= 0, 'a folded version states how many duplicate records were merged')
  click(byText(session.tree, t('mind_tl_show_raw_history', { 0: 5 }), (node) => String(node.props.className || '').indexOf('soul-tl-hist-more') >= 0))
  session.tree = await rerender(session)
  assert.ok(textOf(session.tree).indexOf('重复审计') >= 0, 'the raw audit trail can be opened explicitly')

  // arbitrary workspace filter
  const scopeTrigger = byClass(session.tree, 'soul-tl-scope-trigger')
  assert.ok(scopeTrigger, 'project scope is a custom dropdown trigger')
  assert.equal(scopeTrigger.props['aria-expanded'], 'false')
  click(scopeTrigger)
  session.tree = await rerender(session)
  assert.equal(byClass(session.tree, 'soul-tl-scope-trigger').props['aria-expanded'], 'true')
  const scopeMenu = byClass(session.tree, 'soul-tl-dd-menu')
  assert.ok(scopeMenu, 'clicking the scope trigger opens the listbox menu')
  assert.equal(scopeMenu.props.role, 'listbox')
  const emptyBtn = findAll(scopeMenu, (n) => n.type === 'button' && String(n.props.className || '').indexOf('soul-tl-scope-btn') >= 0 && textOf(n) === 'empty')[0]
  assert.ok(emptyBtn, 'all real projects are available as scope filters')
  click(emptyBtn)
  session.tree = await rerender(session)
  assert.ok(session.calls.some((c) => c.body === null && c.url.indexOf('view=timeline') >= 0 && c.url.indexOf('scope=workspace') >= 0 && c.url.indexOf('scopeKey=empty-xyz') >= 0), 'project filter sends scopeKey')
  assert.equal(byClass(session.tree, 'soul-tl-dd-menu'), undefined, 'scope menu closes after choosing a project')

  click(byClass(session.tree, 'soul-tl-more-btn'))
  session.tree = await rerender(session)
  click(byText(session.tree, t('mind_tl_retract_btn')))
  session.tree = await rerender(session)
  const retract = session.calls.find((c) => c.body && c.body.op === 'fact-retract')
  assert.equal(retract.body.id, 'f_4')

  click(byText(session.tree, t('mind_tl_open_doc_btn')))
  session.tree = await rerender(session)
  assert.match(toHtml(session.tree), /用 node --test/, 'open source document lands on that workspace document')
})

test('phase3 timeline restore: superseded latest row offers fact-restore', async () => {
  const t = tOf({ i18n: { zh: localeZh.messages } })
  const superseded = { id: 'f_9', scopeKind: 'person', scopeKey: 'person', workspaceName: '全体记忆', subject: '偏好', predicate: '风格', object: '极简', validFrom: NOW - 2000, validTo: NOW - 1000, active: false, pinned: false, versionCount: 2, sourceRawIds: [] }
  const session = await mount({
    get: (url) => {
      if (url.indexOf('view=timeline') >= 0) return { ok: true, rows: [superseded], total: 1, counts: { active: 0, superseded: 1, all: 1 }, hasMore: false }
      if (url.indexOf('view=fact-history') >= 0) return { ok: true, history: [superseded], entities: [], neighbors: [], sourceRaws: [] }
      return fullState()
    },
    post: (body) => {
      if (body.op === 'fact-restore') return { ok: true, fact: { id: body.id } }
      return postAnswer(body)
    },
  })
  click(byText(session.tree, t('muse_tab_timeline'), (n) => n.props.role === 'tab'))
  session.tree = await rerender(session)
  click(byClass(session.tree, 'soul-tl-more-btn'))
  session.tree = await rerender(session)
  click(byText(session.tree, t('mind_tl_restore_btn')))
  session.tree = await rerender(session)
  assert.equal(session.calls.find((c) => c.body && c.body.op === 'fact-restore').body.id, 'f_9')
})

test('phase3 consolidate: per-item selection, protected/moves/snapshots preview, selectedIds apply and undo', async () => {
  const t = tOf({ i18n: { zh: localeZh.messages } })
  const items = [
    { id: 'i-dup', section: '工具', scope: 'global', scopeKey: '', label: 'MEMORY.md', kind: 'duplicate', oldLine: '- 测试：jest', keptLine: '- 测试：node --test', oldBlock: '- 测试：jest', keptBlock: '- 测试：node --test', similarity: 0.92, defaultSelected: true, selected: true, group: 'k', reason: '意思相同' },
    { id: 'i-conf', section: '规范', scope: 'global', scopeKey: '', label: 'MEMORY.md', kind: 'conflict', oldLine: '- 包管理：npm', keptLine: '- 包管理：pnpm', oldBlock: '- 包管理：npm', keptBlock: '- 包管理：pnpm', similarity: 0.8, defaultSelected: false, selected: false, group: 'k2', reason: '可能冲突' },
  ]
  const report = {
    dryRun: true, deduplicated: 1, shardedTopics: ['部署规范'], retiredPreview: [],
    shardPreviews: [{ slug: '部署规范', heading: '部署规范', chars: 6 }],
    factsSynced: 2, global: { charsBefore: 3200, charsAfter: 2100 }, workspaces: [],
    items: items, radar: items, conflicts: [items[1]],
    protectedSkipped: 1, protectedLabels: ['注意', '避坑'], protectedEntries: [],
    moves: [{ scope: 'global', scopeKey: '', slug: '部署规范', heading: '部署规范', lines: ['- 先跑检查'], text: '- 先跑检查', chars: 6 }],
    snapshotId: null, changedFiles: [],
  }
  const snapshots = [{ snapshotId: 'snap-old', createdAtMs: NOW - 50000, size: 2048 }]
  const session = await mount({
    post: (body) => {
      if (body.op === 'consolidate') {
        return body.dryRun === true
          ? { ok: true, report: report, snapshots: snapshots, muse: fullState().muse }
          : { ok: true, report: Object.assign({}, report, { dryRun: false, snapshotId: 'snap-new' }), snapshots: snapshots.concat([{ snapshotId: 'snap-new', createdAtMs: NOW, size: 1500 }]), muse: fullState().muse }
      }
      if (body.op === 'consolidate-snapshots') return { ok: true, snapshots: snapshots }
      if (body.op === 'consolidate-snapshot-inspect') return { ok: true, snapshotId: body.snapshotId, kind: 'consolidate', files: [{ path: '/home/user/.dsh/mind/MEMORY.md', relPath: 'MEMORY.md', action: 'overwrite', existed: true }] }
      if (body.op === 'consolidate-undo') return { ok: true, restored: ['MEMORY.md'], removed: [], snapshots: snapshots, muse: fullState().muse }
      return postAnswer(body)
    },
  })
  const memNav = findAll(session.tree, (n) => n.type === 'button' && String(n.props.className || '').indexOf('soul-wb-nav-item') >= 0 && textOf(n).indexOf('MEMORY.md') >= 0)[0]
  click(memNav)
  session.tree = await rerender(session)
  click(byText(session.tree, t('mind_consolidate_btn')))
  session.tree = await rerender(session)
  let html = toHtml(session.tree)
  assert.match(html, /包管理：npm/)
  assert.match(html, /包管理：pnpm/)
  assert.match(html, new RegExp(t('mind_consolidate_protected', { 0: 1 }).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  assert.ok(textOf(session.tree).indexOf('避坑') >= 0)
  assert.ok(textOf(session.tree).indexOf('topics/部署规范.md') >= 0)
  const snapshotToggle = byText(session.tree, t('mind_consolidate_snapshots_toggle', { 0: 1 }))
  assert.ok(snapshotToggle, 'snapshot history starts collapsed')
  click(snapshotToggle)
  session.tree = await rerender(session)
  assert.ok(textOf(session.tree).indexOf(t('mind_snapshot_kind_consolidate')) >= 0)
  const checks = findAll(session.tree, (n) => n.type === 'input' && n.props.type === 'checkbox')
  assert.equal(checks.length, 2)
  assert.equal(checks[0].props.checked, true, 'duplicate is checked by default')
  assert.equal(checks[1].props.checked, false, 'conflict is unchecked by default')
  checks[1].props.onChange({ target: { checked: true } })
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  click(byText(session.tree, t('mind_consolidate_confirm')))
  session.tree = await rerender(session)
  const apply = session.calls.find((c) => c.body && c.body.op === 'consolidate' && c.body.dryRun === false)
  assert.ok(apply)
  assert.deepEqual(apply.body.selectedIds.slice().sort(), ['i-conf', 'i-dup'])
  html = toHtml(session.tree)
  assert.match(html, /snap-new/)
  const undoBtn = byText(session.tree, t('mind_consolidate_undo_btn'))
  assert.ok(undoBtn)
  click(undoBtn)
  session.tree = await rerender(session)
  const confirmUndoBtn = byText(session.tree, t('mind_snapshot_undo_confirm_btn'))
  assert.ok(confirmUndoBtn, 'undoing a snapshot asks for confirmation first')
  click(confirmUndoBtn)
  session.tree = await rerender(session)
  const undo = session.calls.find((c) => c.body && c.body.op === 'consolidate-undo')
  assert.equal(undo.body.snapshotId, 'snap-new')
  assert.ok(textOf(session.tree).indexOf(t('mind_consolidate_undo_done')) >= 0)
})

test('phase3 Ctrl+K searches docs content and timeline/raws/digests in parallel, isolating failures', async () => {
  const t = tOf({ i18n: { zh: localeZh.messages } })
  const state = fullState()
  state.muse.globalMemory.content = '# 全体记忆\n喜欢极简。\n- 详见：[topics/部署规范.md](topics/部署规范.md)\n'
  const get = (url) => {
    if (url.indexOf('view=timeline') >= 0 && url.indexOf('q=') >= 0) {
      return { ok: true, rows: [{ id: 'f1', subject: '部署', predicate: '命令', object: 'npm test', active: true, validFrom: NOW }], total: 1, counts: { active: 1, superseded: 0, all: 1 }, hasMore: false }
    }
    if (url.indexOf('view=raws') >= 0 && url.indexOf('q=') >= 0) {
      return rawPage({ rows: [rawRow({ id: 'r7', text: '部署流程要跑检查脚本' })], total: 1 })
    }
    if (url.indexOf('view=digests') >= 0 && url.indexOf('q=') >= 0) {
      throw new Error('digest search down')
    }
    if (url.indexOf('view=topic') >= 0) {
      return { ok: true, scope: 'global', topic: '部署规范', exists: true, content: '# 部署规范\n\n- 先跑检查脚本\n', updatedAt: NOW - 800, chars: 20 }
    }
    if (url.indexOf('view=fact-history') >= 0) return { ok: true, history: [], entities: [], neighbors: [], sourceRaws: [] }
    return state
  }
  const session = await mount({ get })
  click(byClass(session.tree, 'soul-cmdk-btn'))
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  let input = findAll(session.tree, (n) => n.type === 'input' && n.props.id === 'soul-cmdk-input')[0]
  input.props.onChange({ target: { value: '部署' } })
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  const debounce = session.timers.filter((timer) => timer.ms === 250)
  assert.ok(debounce.length >= 1, 'command search is debounced')
  debounce[debounce.length - 1].fn()
  await flush()
  session.tree = await rerender(session)
  const urls = session.calls.filter((c) => c.body === null).map((c) => c.url)
  assert.ok(urls.some((u) => u.indexOf('view=timeline') >= 0 && u.indexOf('q=') >= 0))
  assert.ok(urls.some((u) => u.indexOf('view=raws') >= 0 && u.indexOf('q=') >= 0))
  assert.ok(urls.some((u) => u.indexOf('view=digests') >= 0 && u.indexOf('q=') >= 0))
  const text = textOf(session.tree)
  assert.ok(text.indexOf(t('mind_cmdk_group_timeline')) >= 0)
  assert.ok(text.indexOf(t('mind_cmdk_group_raws')) >= 0)
  assert.ok(text.indexOf(t('mind_cmdk_group_digests')) >= 0)
  assert.ok(text.indexOf('部署 · 命令') >= 0)
  assert.ok(text.indexOf('部署流程要跑检查脚本') >= 0)
  assert.ok(text.indexOf('npm test') >= 0)
  assert.ok(text.indexOf(t('mind_cmdk_empty')) < 0 || text.indexOf(t('mind_cmdk_group_timeline')) >= 0)

  // click timeline result -> route timeline with factQuery
  const opt = findAll(session.tree, (n) => n.type === 'button' && n.props.role === 'option' && textOf(n).indexOf('部署 · 命令') >= 0)[0]
  assert.ok(opt)
  click(opt)
  session.tree = await rerender(session)
  const timelineTab = findAll(session.tree, (n) => n.type === 'button' && n.props.role === 'tab' && textOf(n) === t('muse_tab_timeline'))[0]
  assert.equal(timelineTab.props['aria-selected'], 'true')

  // docs content matching (MEMORY.md content only, not label)
  click(byClass(session.tree, 'soul-cmdk-btn'))
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  input = findAll(session.tree, (n) => n.type === 'input' && n.props.id === 'soul-cmdk-input')[0]
  input.props.onChange({ target: { value: '喜欢极简' } })
  session.tree = await rerender(session)
  const docOpt = findAll(session.tree, (n) => n.type === 'button' && n.props.role === 'option' && textOf(n).indexOf('MEMORY.md') >= 0)
  assert.ok(docOpt.length >= 1, 'documents match by content, not just filenames')

  // topic content matching after lazy preload
  input = findAll(session.tree, (n) => n.type === 'input' && n.props.id === 'soul-cmdk-input')[0]
  input.props.onChange({ target: { value: '先跑检查脚本' } })
  session.tree = await rerender(session)
  const topicOpt = findAll(session.tree, (n) => n.type === 'button' && n.props.role === 'option' && textOf(n).indexOf('部署规范') >= 0)
  assert.ok(topicOpt.length >= 1, 'topic shards match by content')
})

test('phase3 settings: four blocks, merged auto-maintenance, AI slim days, health cleanup/repair, reminders bar', async () => {
  const t = tOf({ i18n: { zh: localeZh.messages } })
  const base = fullState({
    settings: { enabled: true, rawSlim: true, rawKeepDays: 7, trashDays: 30, proactiveRecall: true, idleMaintenance: true, aiSlimDays: 30 },
    health: { docs: [], storage: { dbBytes: 1048576, walBytes: 1048576, vecBytes: 0, totalBytes: 2097152 }, engine: null, lastMaintenanceAt: NOW - 1000 },
    vector: { state: 'ready' },
    reminders: [{ id: 'budget:global', kind: 'budget', severity: 'info', scope: 'person', scopeKey: 'person', label: '全体记忆', chars: 2500, budget: 3000, ratio: 0.8333, message: '全体记忆 已用 83% 预算，可预览后整理' }],
  })
  const reminderSession = await mount({
    get: () => base,
    post: (body) => {
      if (body.op === 'consolidate') return { ok: true, report: { dryRun: true, deduplicated: 0, shardedTopics: [], retiredPreview: [], shardPreviews: [], factsSynced: 0, global: { charsBefore: 100, charsAfter: 100 }, workspaces: [], items: [], moves: [], protectedSkipped: 0, protectedLabels: [] }, snapshots: [], muse: base.muse }
      if (body.op === 'consolidate-snapshots') return { ok: true, snapshots: [] }
      return postAnswer(body)
    },
  })
  assert.ok(textOf(reminderSession.tree).indexOf('全体记忆 已用 83% 预算，可预览后整理') >= 0)
  click(byClass(reminderSession.tree, 'soul-reminder-btn'))
  reminderSession.tree = await rerender(reminderSession)
  assert.ok(reminderSession.calls.some((c) => c.body && c.body.op === 'consolidate' && c.body.dryRun === true), 'reminder tidy button opens preview only')

  const state = fullState({
    settings: { enabled: true, rawSlim: true, rawKeepDays: 7, trashDays: 30, proactiveRecall: true, idleMaintenance: true, aiSlimDays: 30 },
    health: { docs: [], storage: { dbBytes: 1048576, walBytes: 1048576, vecBytes: 0, totalBytes: 2097152 }, engine: null, lastMaintenanceAt: NOW - 1000 },
    vector: { state: 'ready' },
  })
  const session = await mount({
    get: () => state,
    post: (body) => {
      if (body.op === 'set-idle-maintenance') return { ok: true, settings: Object.assign({}, state.settings, { idleMaintenance: body.idleMaintenance }) }
      if (body.op === 'set-ai-slim-days') return { ok: true, settings: Object.assign({}, state.settings, { aiSlimDays: body.aiSlimDays }), preview: { count: 0 } }
      if (body.op === 'cleanup-legacy-tables') return { ok: true, removed: ['legacy_old'], willRemove: [], backupPath: '/tmp/mind-backup.db', bytesBefore: 2097152, bytesAfter: 1048576, reclaimedBytes: 1048576 }
      if (body.op === 'maintenance-run') {
        state.diagnostics = [{
          id: 'broken_topic_link:person::missing',
          kind: 'broken_topic_link',
          severity: 'info',
          scope: 'person',
          detail: { sourceFile: 'MEMORY.md', line: 2, href: 'topics/missing.md' },
          message: 'old message',
        }]
        return {
          ok: true,
          report: {},
          reminders: [],
          health: state.health,
          muse: state.muse,
          diagnostics: state.diagnostics,
        }
      }
      return postAnswer(body)
    },
  })
  click(byText(session.tree, t('muse_tab_settings'), (n) => n.props.role === 'tab'))
  session.tree = await rerender(session)
  let html = toHtml(session.tree)
  let text = textOf(session.tree)
  for (const key of ['mind_set_basic_title', 'mind_set_archive_title', 'mind_set_advanced_title']) {
    assert.ok(text.indexOf(t(key)) >= 0, 'settings block present: ' + key)
  }
  click(byText(session.tree, t('mind_set_advanced_title')))
  session.tree = await rerender(session)
  text = textOf(session.tree)
  for (const key of ['mind_set_slim_title', 'mind_set_health_title', 'mind_set_export_title']) {
    assert.ok(textOf(session.tree).indexOf(t(key)) >= 0, 'advanced block present after expanding: ' + key)
  }
  assert.ok(text.indexOf('备份与迁移') >= 0 || text.indexOf(t('mind_set_export_title')) >= 0)
  assert.equal(text.indexOf('逐字原话保留时长'), -1, 'legacy raw keep days row is gone')
  assert.ok(text.indexOf('2 MB') >= 0, 'disk usage is formatted in MB')
  assert.ok(text.indexOf(t('mind_set_ai_slim_policy')) >= 0, '30-day retention policy is spelled out')
  assert.ok(text.indexOf(t('mind_set_health_search_ready')) >= 0)
  assert.ok(text.indexOf(t('mind_set_tools_ok', { 0: 5, 1: 5 })) >= 0)
  const switches = findAll(session.tree, (n) => n.type === 'button' && n.props.role === 'switch')
  assert.equal(switches.length, 7)
  assert.equal(switches.find((n) => n.props['aria-label'] === t('mind_set_idle_label')), undefined, 'the duplicate idle-maintenance switch is gone')
  const autoRecordSwitch = switches.find((n) => n.props['aria-label'] === t('mind_set_auto_record_label'))
  assert.ok(autoRecordSwitch)
  assert.equal(autoRecordSwitch.props['aria-checked'], 'true')
  click(autoRecordSwitch)
  session.tree = await rerender(session)
  assert.equal(session.calls.find((c) => c.body && c.body.op === 'set-auto-record').body.autoRecord, false)
  const numbers = findAll(session.tree, (n) => n.type === 'input' && n.props.type === 'number')
  numbers[0].props.onChange({ target: { value: '45' } })
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  const saveBtn = findAll(session.tree, (n) => n.type === 'button' && textOf(n) === t('save'))[0]
  click(saveBtn)
  session.tree = await rerender(session)
  assert.equal(session.calls.find((c) => c.body && c.body.op === 'set-ai-slim-days').body.aiSlimDays, 45)

  click(byText(session.tree, t('mind_set_cleanup_legacy_btn')))
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  const dialog = byClass(session.tree, 'soul-modal')
  assert.ok(dialog, 'legacy cleanup asks first')
  click(findAll(dialog, (n) => n.type === 'button' && textOf(n) === t('mind_set_cleanup_legacy_confirm_action'))[0])
  session.tree = await rerender(session)
  const cleanCall = session.calls.find((c) => c.body && c.body.op === 'cleanup-legacy-tables')
  assert.deepEqual(cleanCall.body, { op: 'cleanup-legacy-tables', dryRun: false })
  html = toHtml(session.tree)
  assert.match(html, /\/tmp\/mind-backup\.db/)
  assert.ok(textOf(session.tree).indexOf('1 MB') >= 0, 'cleanup shows reclaimed space')
  click(byText(session.tree, t('mind_set_maintenance_btn')))
  session.tree = await rerender(session)
  assert.ok(session.calls.some((c) => c.body && c.body.op === 'maintenance-run'))
  assert.ok(textOf(session.tree).includes('topics/missing.md'), 'maintenance refreshes diagnostics in state')
})


test('audit UI fix 4: activity shardTargets open exact workspace/global topic links and polling stays silent', async () => {
  const t = tOf({ i18n: { zh: localeZh.messages } })
  const state = fullState()
  state.muse.activity = [{
    id: 77,
    ts: NOW,
    actor: 'system',
    kind: 'consolidate',
    title: '完成了记忆整理',
    subtitle: '拆页 2 个',
    target: 'global-memory',
    reverted: false,
    detail: {
      deduplicated: 0,
      shardedTopics: ['alpha-topic', 'beta-topic'],
      shardTargets: [
        { slug: 'alpha-topic', scope: 'workspace', scopeKey: 'demo-abc' },
        { slug: 'beta-topic', scope: 'global', scopeKey: '' },
      ],
      factsSynced: 0,
      scopeKey: '',
    },
  }]
  const mini = createMiniReact()
  const { plugin } = loadClient(mini.React, { document: mini.document, window: {} })
  const calls = []
  globalThis.fetch = async (input, init) => {
    const url = String(input)
    const body = init && init.body ? JSON.parse(init.body) : null
    calls.push({ url, body })
    if (body !== null) return { json: async () => postAnswer(body) }
    if (url.indexOf('view=inspector') >= 0) return { json: async () => Object.assign({}, state, { sessionId: 's1', sessionMode: 'normal', recalled: [] }) }
    if (url.indexOf('view=topic') >= 0) return { json: async () => ({ ok: true, scope: 'workspace', scopeKey: 'demo-abc', topic: 'alpha-topic', exists: true, content: '# alpha', updatedAt: NOW, chars: 7 }) }
    return { json: async () => state }
  }
  const Wrapper = function (props) {
    return mini.React.createElement('div', null,
      mini.React.createElement(plugin.panel, { t: t }),
      mini.React.createElement(plugin.rightTab, { t: t, sessionId: 's1', tabVisible: true }))
  }
  let tree = await mini.render(Wrapper, {})
  await flush()
  tree = await mini.render(Wrapper, {})
  const actBtn = findAll(tree, (n) => n.type === 'button' && String(n.props.className || '').indexOf('soul-insp-act-btn') >= 0)[0]
  assert.ok(actBtn, 'consolidate activity row exists')
  click(actBtn)
  tree = await mini.render(Wrapper, {})
  const alphaBtn = findAll(tree, (n) => n.type === 'button' && String(n.props.className || '').indexOf('soul-insp-topic-btn') >= 0 && textOf(n) === '#alpha-topic')[0]
  const betaBtn = findAll(tree, (n) => n.type === 'button' && String(n.props.className || '').indexOf('soul-insp-topic-btn') >= 0 && textOf(n) === '#beta-topic')[0]
  assert.ok(alphaBtn && betaBtn)
  click(alphaBtn)
  await flush()
  tree = await mini.render(Wrapper, {})
  const topicCalls = calls.map((c) => decodeURIComponent(c.url)).filter((url) => url.indexOf('view=topic') >= 0)
  assert.ok(topicCalls.some((url) => url.indexOf('scope=workspace') >= 0 && url.indexOf('scopeKey=demo-abc') >= 0 && url.indexOf('topic=alpha-topic') >= 0), 'workspace shard opens topic:ws:demo-abc:alpha-topic')
  assert.equal(topicCalls.some((url) => url.indexOf('topic=global:alpha-topic') >= 0), false, 'workspace shard never falls back to a global topic target')
  // Click global shard too.
  const actBtn2 = findAll(tree, (n) => n.type === 'button' && String(n.props.className || '').indexOf('soul-insp-act-btn') >= 0)[0]
  if (actBtn2 && actBtn2.props['aria-expanded'] === 'false') {
    click(actBtn2)
    tree = await mini.render(Wrapper, {})
  }
  const betaBtn2 = findAll(tree, (n) => n.type === 'button' && String(n.props.className || '').indexOf('soul-insp-topic-btn') >= 0 && textOf(n) === '#beta-topic')[0]
  assert.ok(betaBtn2)
  click(betaBtn2)
  await flush()
  tree = await mini.render(Wrapper, {})
  const topicCalls2 = calls.map((c) => decodeURIComponent(c.url)).filter((url) => url.indexOf('view=topic') >= 0)
  assert.ok(topicCalls2.some((url) => url.indexOf('scope=global') >= 0 && url.indexOf('topic=beta-topic') >= 0 && url.indexOf('scopeKey=demo-abc') < 0))
  mini.unmount()

  // Background polling and focus refresh must never flip the loading indicator.
  const poll = { fn: null, ms: 0 }
  const focus = { fn: null }
  const side = await mountSidebar({
    window: {
      setInterval(fn, ms) { poll.fn = fn; poll.ms = ms; return 5 },
      clearInterval() {},
      addEventListener(name, fn) { if (name === 'focus') focus.fn = fn },
      removeEventListener() {},
    },
    get: () => fullState({ sessionId: 's1', sessionMode: 'normal', recalled: [{ ref: 'raw:r1', kind: 'raw', id: 'r1', line: '旧事', summary: '旧事', ts: NOW, retired: false }] }),
  })
  assert.equal(poll.ms, 10000)
  const realNow = Date.now
  let fakeNow = realNow()
  Date.now = () => fakeNow
  let pendingResolve = null
  globalThis.fetch = () => new Promise((resolve) => { pendingResolve = resolve })
  fakeNow += 5000
  poll.fn()
  await flush()
  side.tree = await side.mini.render(side.plugin.rightTab, side.props)
  assert.equal(textOf(side.tree).includes('…'), false, 'polling keeps the current counts instead of showing a loading ellipsis')
  assert.equal(typeof pendingResolve, 'function')
  pendingResolve({ json: async () => fullState({ sessionId: 's1', sessionMode: 'normal', recalled: [] }) })
  await flush()
  side.tree = await side.mini.render(side.plugin.rightTab, side.props)
  pendingResolve = null
  globalThis.fetch = () => new Promise((resolve) => { pendingResolve = resolve })
  fakeNow += 5000
  focus.fn()
  await flush()
  side.tree = await side.mini.render(side.plugin.rightTab, side.props)
  assert.equal(textOf(side.tree).includes('…'), false, 'focus refresh also stays silent')
  assert.equal(typeof pendingResolve, 'function')
  if (pendingResolve) pendingResolve({ json: async () => fullState() })
  Date.now = realNow
  side.mini.unmount()
})

test('audit UI fix 6+11: consolidate modal live metrics, trashRetiredRaws option and modal open/close hook order', async () => {
  const t = tOf({ i18n: { zh: localeZh.messages } })
  const dupBlock = '- 重复的旧测试条目内容'
  const conflictBlock = '- 冲突条目旧值内容比较长一些'
  const items = [
    { id: 'i-dup', section: '工具', scope: 'global', scopeKey: '', label: 'MEMORY.md', kind: 'duplicate', oldLine: dupBlock, keptLine: '- 保留的新条目', oldBlock: dupBlock, keptBlock: '- 保留的新条目', similarity: 0.92, defaultSelected: true, selected: true, group: 'k', reason: '意思相同' },
    { id: 'i-conf', section: '规范', scope: 'global', scopeKey: '', label: 'MEMORY.md', kind: 'conflict', oldLine: conflictBlock, keptLine: '- 冲突条目的新值', oldBlock: conflictBlock, keptBlock: '- 冲突条目的新值', similarity: 0.8, defaultSelected: false, selected: false, group: 'k2', reason: '可能冲突' },
  ]
  const report = {
    dryRun: true, deduplicated: 1, shardedTopics: [], retiredPreview: [], shardPreviews: [],
    factsSynced: 0, global: { charsBefore: 100, charsAfter: 80 }, workspaces: [],
    items: items, radar: items, conflicts: [items[1]], protectedSkipped: 0, protectedLabels: [], protectedEntries: [],
    moves: [], snapshotId: null, changedFiles: [], retiredRawCount: 2,
  }
  const session = await mount({
    post: (body) => {
      if (body.op === 'consolidate') {
        return body.dryRun === true
          ? { ok: true, report: report, snapshots: [], muse: fullState().muse }
          : { ok: true, report: Object.assign({}, report, { dryRun: false, snapshotId: 'snap-audit', trashedRetiredRaws: 2 }), snapshots: [{ snapshotId: 'snap-audit', createdAtMs: NOW, size: 100 }], muse: fullState().muse }
      }
      if (body.op === 'consolidate-snapshots') return { ok: true, snapshots: [] }
      return postAnswer(body)
    },
  })
  const memNav = findAll(session.tree, (n) => n.type === 'button' && String(n.props.className || '').indexOf('soul-wb-nav-item') >= 0 && textOf(n).indexOf('MEMORY.md') >= 0)[0]
  click(memNav)
  session.tree = await rerender(session)
  click(byText(session.tree, t('mind_consolidate_btn')))
  session.tree = await rerender(session)
  const metricVals = () => findAll(session.tree, (n) => typeof n.props.className === 'string' && n.props.className === 'soul-cons-metric-val').map((n) => textOf(n))
  assert.deepEqual(metricVals().slice(0, 2), ['100 → 80', '1'])
  const checks = () => findAll(session.tree, (n) => n.type === 'input' && n.props.type === 'checkbox')
  assert.equal(checks().length, 3, 'two item checkboxes plus the default-unchecked trash-retired option')
  assert.equal(checks()[0].props.checked, false, 'trash retired raws is unchecked by default')
  assert.match(textOf(session.tree), /已标为过时的 2 条旧原话移入回收站/)
  const dupLen = Array.from(dupBlock.trim()).length
  const conflictLen = Array.from(conflictBlock.trim()).length
  checks()[1].props.onChange({ target: { checked: false } })
  await flush()
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  assert.deepEqual(metricVals().slice(0, 2), ['100 → ' + (80 + dupLen), '0'], 'unchecking a duplicate restores its chars and lowers the merge count')
  checks()[2].props.onChange({ target: { checked: true } })
  await flush()
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  assert.deepEqual(metricVals().slice(0, 2), ['100 → ' + (80 + dupLen - conflictLen), '1'], 'checking a conflict subtracts its chars and raises the merge count')
  checks()[0].props.onChange({ target: { checked: true } })
  await flush()
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  click(byText(session.tree, t('mind_consolidate_confirm')))
  session.tree = await rerender(session)
  const apply = session.calls.find((c) => c.body && c.body.op === 'consolidate' && c.body.dryRun === false)
  assert.ok(apply)
  assert.deepEqual(apply.body.selectedIds, ['i-conf'])
  assert.equal(apply.body.trashRetiredRaws, true)
  assert.match(toHtml(session.tree), /snap-audit/)
  session.mini.unmount()

  // Command palette open -> close -> reopen through the real hook order.
  const palette = await mount({})
  click(byClass(palette.tree, 'soul-cmdk-btn'));
  palette.tree = await rerender(palette)
  assert.ok(byClass(palette.tree, 'soul-cmdk-root'), 'palette opens')
  const cmdkRoot = byClass(palette.tree, 'soul-cmdk-root')
  cmdkRoot.props.onClick({ target: cmdkRoot, currentTarget: cmdkRoot })
  palette.tree = await rerender(palette)
  assert.equal(byClass(palette.tree, 'soul-cmdk-root'), undefined, 'palette closes')
  click(byClass(palette.tree, 'soul-cmdk-btn'))
  palette.tree = await rerender(palette)
  assert.ok(byClass(palette.tree, 'soul-cmdk-root'), 'palette reopens without hook order errors')
  palette.mini.unmount()
})



test('audit UI fix 2+3: multiple reminders collapse into one banner; zero protectedSkipped hides notice; over-budget no-change preview tells the truth', async () => {
  const t = tOf({ i18n: { zh: localeZh.messages } })
  const reminders = [
    { id: 'budget:workspace:a', kind: 'budget', severity: 'warn', scope: 'project', scopeKey: 'ws-a', label: 'dsh-memora', chars: 2137, budget: 2000, ratio: 1.0685, message: 'dsh-memora 已用 107% 预算，可预览后整理' },
    { id: 'budget:workspace:b', kind: 'budget', severity: 'info', scope: 'project', scopeKey: 'ws-b', label: 'dsh-chat-polish', chars: 1780, budget: 2000, ratio: 0.89, message: 'dsh-chat-polish 已用 89% 预算，可预览后整理' },
    { id: 'budget:person:person', kind: 'budget', severity: 'info', scope: 'person', scopeKey: 'person', label: '全体记忆', chars: 2550, budget: 3000, ratio: 0.85, message: '全体记忆 已用 85% 预算，可预览后整理' },
  ]
  const overBudgetReport = {
    dryRun: true, deduplicated: 0, shardedTopics: [], retiredPreview: [], shardPreviews: [],
    factsSynced: 0, global: { charsBefore: 2137, charsAfter: 2137, budget: 2000, label: 'MEMORY.md' }, workspaces: [],
    items: [], radar: [], conflicts: [], moves: [], movePreviews: [],
    protectedSkipped: 0, protectedLabels: ['注意', '避坑'], protectedEntries: [],
    overBudgetDocs: [{ label: 'dsh-memora / MEMORY.md', chars: 2137, budget: 2000, ratio: 1.0685 }],
  }
  const base = fullState({ reminders: reminders })
  const multi = await mount({
    get: () => base,
    post: (body) => {
      if (body.op === 'consolidate') return { ok: true, report: body.allWorkspaces ? overBudgetReport : Object.assign({}, overBudgetReport), snapshots: [], muse: base.muse }
      if (body.op === 'consolidate-snapshots') return { ok: true, snapshots: [] }
      return postAnswer(body)
    },
  })
  const banners = () => findAll(multi.tree, (n) => typeof n.props.className === 'string' && n.props.className.split(/\s+/).indexOf('soul-reminder') >= 0)
  assert.equal(banners().length, 1, 'three reminders merge into one compact banner')
  assert.equal((toHtml(multi.tree).match(/soul-reminder-btn/g) || []).length, 1, 'compact banner keeps one action button')
  const compactText = t('mind_reminders_multi', { 0: 'dsh-memora', 1: 107, 2: 3 })
  assert.ok(textOf(multi.tree).indexOf(compactText) >= 0, 'most urgent document and count are shown')
  click(byClass(multi.tree, 'soul-reminder-btn'))
  multi.tree = await rerender(multi)
  const previewCall = multi.calls.find((c) => c.body && c.body.op === 'consolidate' && c.body.dryRun === true)
  assert.ok(previewCall)
  assert.equal(previewCall.body.allWorkspaces, true, 'compact banner opens the all-workspaces preview')
  assert.equal(byClass(multi.tree, 'soul-cons-protected'), undefined, 'protectedSkipped=0 hides the protected box even when labels are present')
  const modalText = textOf(multi.tree)
  const honest = t('mind_consolidate_over_budget_remaining', { 0: 'dsh-memora / MEMORY.md 107%' })
  assert.ok(modalText.indexOf(honest) >= 0, 'over-budget no-change preview explains why nothing was moved')
  assert.equal(modalText.indexOf(t('mind_consolidate_clean')), -1)
  assert.equal(modalText.indexOf('当前记忆结构很整洁，暂无重复条目或超限章节'), -1)
  multi.mini.unmount()

  const cleanReport = Object.assign({}, overBudgetReport, { overBudgetDocs: [], protectedSkipped: 1, protectedEntries: [{ label: 'MEMORY.md' }] })
  const clean = await mount({
    post: (body) => {
      if (body.op === 'consolidate') return { ok: true, report: cleanReport, snapshots: [], muse: base.muse }
      if (body.op === 'consolidate-snapshots') return { ok: true, snapshots: [] }
      return postAnswer(body)
    },
  })
  const cleanMemNav = findAll(clean.tree, (n) => n.type === 'button' && String(n.props.className || '').indexOf('soul-wb-nav-item') >= 0 && textOf(n).indexOf('MEMORY.md') >= 0)[0]
  click(cleanMemNav)
  clean.tree = await rerender(clean)
  click(byText(clean.tree, t('mind_consolidate_btn')))
  clean.tree = await rerender(clean)
  assert.ok(byClass(clean.tree, 'soul-cons-protected'), 'protectedSkipped>0 still shows the protected box')
  assert.ok(textOf(clean.tree).indexOf(t('mind_consolidate_clean')) >= 0, 'truly clean preview keeps the clean copy')
  assert.equal(textOf(clean.tree).indexOf(t('mind_consolidate_over_budget_remaining', { 0: 'x' })), -1)
  const noChangeConfirm = findAll(clean.tree, (n) => n.type === 'button' && textOf(n) === t('mind_consolidate_confirm_no_changes'))[0]
  assert.ok(noChangeConfirm, 'a no-change preview names the button after what will actually happen')
  clean.mini.unmount()
})

test('audit UI layout: raw search head is three flat rows (search + compact action, role tabs, one-line filters)', async () => {
  const t = tOf({ i18n: { zh: localeZh.messages } })
  const session = await mount({})
  click(byText(session.tree, t('muse_tab_raws'), (n) => n.props.role === 'tab'))
  session.tree = await rerender(session)
  const head = byClass(session.tree, 'soul-raws-head')
  assert.ok(head)
  const clsOf = (n) => String(n.props.className || '').split(/\s+/)
  // Row 1: search box + compact cleanup action on the same row.
  const topRow = byClass(session.tree, 'soul-raws-top-row')
  assert.ok(topRow, 'row 1 wraps the search box and the action button')
  assert.equal(findAll(topRow, (n) => n.type === 'input' && n.props.id === 'soul-raw-search').length, 1)
  const cleanup = findAll(topRow, (n) => n.type === 'button' && clsOf(n).indexOf('soul-raws-top-action') >= 0)[0]
  assert.ok(cleanup, 'cleanup action lives beside the search box')
  assert.equal(textOf(cleanup), t('raw_cleanup'), 'the visible label stays compact')
  assert.equal(cleanup.props.title, t('raw_cleanup_action'))
  assert.equal(cleanup.props['aria-label'], t('raw_cleanup_action'))
  // Row 2: the three primary tabs stay untouched.
  const tabs = byClass(session.tree, 'soul-raws-tabs')
  assert.ok(tabs, 'raw role tabs use a dedicated compact container')
  assert.equal(tabs.props.role, 'tablist')
  const tabBtns = findAll(tabs, (n) => n.type === 'button' && n.props.role === 'tab')
  assert.equal(tabBtns.length, 3, 'three primary role tabs')
  assert.ok(tabBtns.every((b) => String(b.props.className || '').indexOf('soul-raws-tab') >= 0))
  assert.equal(tabBtns.filter((b) => b.props['aria-selected'] === 'true').length, 1)
  // Row 3: compact time dropdown + status toggle; no separate action button, no day-button group.
  assert.equal(byClass(session.tree, 'soul-raws-status-tabs'), undefined, 'secondary status filters start collapsed')
  const subbar = byClass(session.tree, 'soul-raws-subbar')
  assert.ok(subbar, 'filters live in the third row')
  assert.equal(findAll(subbar, (n) => clsOf(n).indexOf('soul-raws-action-btn') >= 0).length, 0, 'no action button left in the filter row')
  assert.equal(findAll(subbar, (n) => clsOf(n).indexOf('soul-raws-days') >= 0 || clsOf(n).indexOf('soul-raws-day-btn') >= 0).length, 0, 'the three-button day group is gone')
  const timeTrigger = byClass(session.tree, 'raw-days-trigger')
  assert.ok(timeTrigger, 'time window is a compact dropdown in row 3')
  assert.equal(timeTrigger.props['aria-haspopup'], 'listbox')
  assert.equal(timeTrigger.props['aria-expanded'], 'false')
  assert.ok(findAll(subbar, (n) => clsOf(n).indexOf('raw-days-trigger') >= 0).length === 1, 'time dropdown sits inside the subbar')
  assert.equal(textOf(timeTrigger), t('mind_raw_days_all'))
  assert.equal(findAll(subbar, (n) => clsOf(n).indexOf('soul-raws-status-toggle') >= 0).length, 1, 'status toggle stays in the same row')
  // Open the time dropdown and pick 7 days.
  click(timeTrigger)
  session.tree = await rerender(session)
  const timeMenu = byClass(session.tree, 'soul-raws-dd-menu')
  assert.ok(timeMenu, 'time options open in a popup listbox')
  assert.equal(timeMenu.props.role, 'listbox')
  const timeOpts = findAll(timeMenu, (n) => n.type === 'button' && n.props.role === 'option')
  assert.deepEqual(timeOpts.map((o) => textOf(o)), [t('mind_raw_days_all'), t('mind_raw_days_7'), t('mind_raw_days_30')])
  assert.equal(timeOpts[0].props['aria-selected'], 'true')
  click(timeOpts[1])
  session.tree = await rerender(session)
  assert.ok(session.calls.some((c) => c.body === null && c.url.indexOf('raws=1') >= 0 && c.url.indexOf('days=7') >= 0), 'picking 7 days reloads with days=7')
  assert.equal(byClass(session.tree, 'soul-raws-dd-menu'), undefined, 'the menu closes after picking')
  assert.equal(textOf(byClass(session.tree, 'raw-days-trigger')), t('mind_raw_days_7'))

  // Status toggle still expands retired/trash tabs inside row 3.
  const statusToggle = byClass(session.tree, 'soul-raws-status-toggle')
  assert.ok(statusToggle, 'the secondary status filter toggle sits in the subbar')
  assert.ok(textOf(statusToggle).indexOf(t('mind_raw_status_filter')) >= 0)
  click(statusToggle)
  session.tree = await rerender(session)
  const statusTabs = byClass(session.tree, 'soul-raws-status-tabs')
  assert.ok(statusTabs, 'active, retired, and trash live in the status filter menu')
  const statusBtns = findAll(statusTabs, (n) => n.type === 'button' && n.props.role === 'option')
  assert.equal(statusBtns.length, 3)
  assert.equal(findAll(tabs, (n) => clsOf(n).indexOf('soul-raws-top-action') >= 0).length, 0, 'action button is not crowded into the tab row')
  assert.equal(findAll(head, (n) => clsOf(n).indexOf('soul-seg') >= 0).length, 0, 'no equal-width segmented control in raw head')

  // Trash status: top-row action switches to dangerous purge button; time & project dropdowns stay in place.
  const trashTab = statusBtns.find((b) => textOf(b).indexOf(t('mind_raw_filter_trash')) >= 0)
  click(trashTab)
  session.tree = await rerender(session)
  const trashTopRow = byClass(session.tree, 'soul-raws-top-row')
  const purge = findAll(trashTopRow, (n) => n.type === 'button' && clsOf(n).indexOf('soul-raws-top-action') >= 0)[0]
  assert.ok(purge, 'purge button takes the top-row action slot in trash status')
  assert.ok(textOf(purge).indexOf(t('purge_trash_all_count', { 0: 1 })) >= 0 || textOf(purge).indexOf(t('purge_trash')) >= 0)
  assert.ok(clsOf(purge).indexOf('danger') >= 0, 'purge keeps its dangerous styling')
  const trashSubbar = byClass(session.tree, 'soul-raws-subbar')
  assert.ok(trashSubbar)
  assert.equal(findAll(trashSubbar, (n) => clsOf(n).indexOf('raw-days-trigger') >= 0).length, 1, 'trash status keeps the time window dropdown in place')
  assert.equal(findAll(trashTopRow, (n) => clsOf(n).indexOf('soul-raws-top-action') >= 0).length, 1, 'only one action button in row 1')

  // Digests view: project scope joins row 3 as a compact dropdown; filler cleanup is hidden.
  const digestTab = findAll(byClass(session.tree, 'soul-raws-tabs'), (n) => n.type === 'button' && n.props.role === 'tab' && textOf(n).indexOf(t('mind_raw_filter_digests')) >= 0)[0]
  click(digestTab)
  session.tree = await rerender(session)
  assert.equal(byClass(session.tree, 'soul-digest-scope'), undefined, 'the standalone digest scope row is removed')
  const digestSubbar = byClass(session.tree, 'soul-raws-subbar')
  assert.ok(digestSubbar)
  const scopeTrigger = byClass(session.tree, 'digest-scope-trigger')
  assert.ok(scopeTrigger, 'digest project scope renders as a compact dropdown')
  assert.equal(findAll(digestSubbar, (n) => clsOf(n).indexOf('digest-scope-trigger') >= 0).length, 1, 'scope dropdown sits inside row 3')
  assert.equal(findAll(digestSubbar, (n) => clsOf(n).indexOf('raw-days-trigger') >= 0).length, 1, 'time dropdown stays in the same row for digests')
  assert.equal(textOf(scopeTrigger), t('mind_digest_scope_all'))
  const digestTopRow = byClass(session.tree, 'soul-raws-top-row')
  assert.equal(findAll(digestTopRow, (n) => clsOf(n).indexOf('soul-raws-top-action') >= 0).length, 0, 'filler cleanup button is hidden on digests view')
  click(scopeTrigger)
  session.tree = await rerender(session)
  const scopeMenu = byClass(session.tree, 'soul-raws-dd-menu')
  assert.ok(scopeMenu, 'scope options open in a popup listbox')
  const scopeOpts = findAll(scopeMenu, (n) => n.type === 'button' && n.props.role === 'option')
  assert.equal(textOf(scopeOpts[0]), t('mind_digest_scope_all'))
  assert.equal(textOf(scopeOpts[1]), t('mind_tl_scope_global'))
  const demoScopeOpt = scopeOpts.find((o) => textOf(o) === 'demo')
  assert.ok(demoScopeOpt, 'workspace project demo is listed dynamically')
  click(demoScopeOpt)
  session.tree = await rerender(session)
  assert.ok(session.calls.some((c) => c.body === null && c.url.indexOf('view=digests') >= 0 && c.url.indexOf('scope=workspace') >= 0 && c.url.indexOf('scopeKey=demo-abc') >= 0), 'picking a project reloads digests scoped to it')
  session.mini.unmount()
})

test('quotes and digests share dynamic multi-project scope dropdown even without an active workspace', async () => {
  const state = fullState()
  state.muse.workspaceMemory = null
  const rows = [{ id: 'd_no_ws', ts: NOW - 1000, summary: '无工作区时的摘要', entities: [], meta: {} }]
  const session = await mount({
    get: (url) => {
      if (url.indexOf('view=digests') >= 0) return { ok: true, rows, total: 1, hasMore: false, revision: 'r1', detail: { id: rows[0].id, turnRaws: [] } }
      if (url.indexOf('raws=1') >= 0) return rawPage()
      return state
    },
  })
  const t = session.props.t
  click(byText(session.tree, t('muse_tab_raws'), (n) => n.props.role === 'tab'))
  session.tree = await rerender(session)
  const clsOf = (n) => String(n.props.className || '').split(/\s+/)
  const subbar = byClass(session.tree, 'soul-raws-subbar')
  assert.ok(subbar, 'row 3 exists on quotes view')
  const trigger = findAll(subbar, (n) => n.type === 'button' && clsOf(n).indexOf('digest-scope-trigger') >= 0)[0]
  assert.ok(trigger, 'project scope dropdown renders on quotes view too')
  assert.equal(trigger.props['aria-haspopup'], 'listbox')
  assert.equal(textOf(trigger), t('mind_digest_scope_all'))

  click(trigger)
  session.tree = await rerender(session)
  const menu = byClass(session.tree, 'soul-raws-dd-menu')
  assert.ok(menu, 'scope listbox opens')
  const opts = findAll(menu, (n) => n.type === 'button' && n.props.role === 'option')
  assert.equal(textOf(opts[0]), t('mind_digest_scope_all'))
  assert.equal(textOf(opts[1]), t('mind_tl_scope_global'))
  const demoOpt = opts.find((o) => textOf(o) === 'demo')
  assert.ok(demoOpt, 'saved workspace demo stays selectable even without an active workspace')
  click(demoOpt)
  session.tree = await rerender(session)
  assert.ok(session.calls.some((c) => c.body === null && c.url.indexOf('raws=1') >= 0 && c.url.indexOf('scope=workspace') >= 0 && c.url.indexOf('scopeKey=demo-abc') >= 0), 'quotes view reloads scoped to selected project')
  assert.equal(textOf(byClass(session.tree, 'digest-scope-trigger')), 'demo')

  // Switching to digests preserves the selected project scope
  click(byText(session.tree, t('mind_raw_filter_digests')))
  session.tree = await rerender(session)
  assert.ok(session.calls.some((c) => c.body === null && c.url.indexOf('view=digests') >= 0 && c.url.indexOf('scope=workspace') >= 0 && c.url.indexOf('scopeKey=demo-abc') >= 0), 'digests view inherits the selected project scope')
})

test('audit UI layout: timeline add button stays beside search in the top row; history and filtered empty states use distinct copy', async () => {
  const t = tOf({ i18n: { zh: localeZh.messages } })
  const activeRow = {
    id: 'f_1', scopeKind: 'person', scopeKey: 'person', workspaceName: '全体记忆', subject: '偏好', predicate: '风格',
    object: '极简', validFrom: Date.UTC(2026, 11, 1), validTo: null, active: true, pinned: false, versionCount: 1, sourceRawIds: [],
  }
  const get = (url) => {
    if (url.indexOf('view=timeline') >= 0) {
      if (url.indexOf('onlyChanged=1') >= 0) return { ok: true, rows: [], total: 0, counts: { active: 0, superseded: 0, all: 0 }, months: ['2026-12'], hasMore: false }
      if (url.indexOf('status=superseded') >= 0) return { ok: true, rows: [], total: 0, counts: { active: 1, superseded: 0, all: 1 }, hasMore: false }
      return { ok: true, rows: [activeRow], total: 1, counts: { active: 1, superseded: 0, all: 1 }, months: ['2026-12'], hasMore: false }
    }
    if (url.indexOf('view=fact-history') >= 0) return { ok: true, history: [], entities: [], neighbors: [], sourceRaws: [] }
    return fullState()
  }
  const session = await mount({ get })
  click(byText(session.tree, t('muse_tab_timeline'), (n) => n.props.role === 'tab'))
  session.tree = await rerender(session)
  const topRow = byClass(session.tree, 'soul-tl-top-row')
  assert.ok(topRow, 'timeline top row exists')
  assert.equal(findAll(topRow, (n) => n.type === 'input' && n.props.id === 'soul-tl-search').length, 1, 'search sits in top row')
  assert.equal(findAll(topRow, (n) => n.type === 'button' && textOf(n).indexOf('记一条结论') >= 0).length, 0, 'add conclusion button is removed')
  const filterRow = byClass(session.tree, 'soul-tl-filter-row')
  assert.ok(filterRow, 'timeline filter row exists')
  assert.equal(findAll(filterRow, (n) => String(n.props.className || '').includes('soul-tl-time-trigger')).length, 1)
  assert.equal(findAll(filterRow, (n) => String(n.props.className || '').includes('soul-tl-scope-trigger')).length, 1)
  assert.equal(findAll(session.tree, (n) => String(n.props.className || '').includes('soul-tl-scope-btn')).length, 0, 'scope options stay inside the closed dropdown instead of overflowing the pane')

  const statusTabs = findAll(byClass(session.tree, 'soul-tl-head'), (n) => n.type === 'button' && n.props.role === 'tab')
  const historyTab = statusTabs.find((b) => textOf(b).indexOf(t('mind_tl_filter_superseded')) >= 0)
  click(historyTab)
  session.tree = await rerender(session)
  let text = textOf(session.tree)
  assert.ok(text.indexOf(t('mind_tl_empty_history')) >= 0, 'history empty state uses its own copy')
  assert.equal(text.indexOf(t('mind_tl_empty')), -1, 'history empty state never uses the generic no-conclusions copy')

  const activeTab = findAll(byClass(session.tree, 'soul-tl-head'), (n) => n.type === 'button' && n.props.role === 'tab').find((b) => textOf(b).indexOf(t('mind_tl_filter_active')) >= 0)
  click(activeTab)
  session.tree = await rerender(session)
  const onlyChanged = findAll(session.tree, (n) => n.type === 'button' && n.props['aria-pressed'] !== undefined && textOf(n).indexOf(t('mind_tl_only_changed')) >= 0)[0]
  assert.ok(onlyChanged)
  click(onlyChanged)
  session.tree = await rerender(session)
  text = textOf(session.tree)
  assert.ok(text.indexOf(t('mind_tl_empty_filtered')) >= 0, 'filtered empty state explains the filters')
  assert.equal(text.indexOf(t('mind_tl_empty')), -1, 'filtered empty state never claims there are no conclusions at all')
  assert.equal(text.indexOf(t('no_match')), -1, 'filtered empty state without a query is not a search no-match')
  session.mini.unmount()
})

test('audit UI layout: timeline dropdowns match quotes order (time -> project -> changed), filter by calendar range, and close on Escape/outside click', async () => {
  const t = tOf({ i18n: { zh: localeZh.messages } })
  const base = fullState()
  const extraWs = Array.from({ length: 8 }, (_, i) => ({
    scopeKey: 'proj-' + i,
    workspaceName: i === 0 ? 'dsh-memora-very-long-project-name' : 'project-' + i,
    path: '/home/user/.dsh/mind/workspaces/proj-' + i + '/MEMORY.md',
    updatedAt: NOW - 1000 - i,
    content: '# 项目 ' + i,
    template: '',
    exists: true,
    active: false,
    topics: [],
  }))
  const muse = Object.assign({}, base.muse, { workspaces: base.muse.workspaces.concat(extraWs) })
  const state = fullState({ muse: muse })
  const rows = [
    {
      id: 'f_dec', scopeKind: 'person', scopeKey: 'person', workspaceName: '全体记忆',
      subject: '主题12月', predicate: '结论', object: '内容12月',
      validFrom: NOW - 2 * 86_400_000, validTo: null, active: true, pinned: false, versionCount: 1, sourceRawIds: [],
    },
    {
      id: 'f_oct', scopeKind: 'person', scopeKey: 'person', workspaceName: '全体记忆',
      subject: '主题10月', predicate: '结论', object: '内容10月',
      validFrom: NOW - 60 * 86_400_000, validTo: null, active: true, pinned: false, versionCount: 1, sourceRawIds: [],
    },
  ]
  const get = (url) => {
    if (url.indexOf('view=timeline') >= 0) {
      const daysMatch = /[?&]days=([^&]+)/.exec(url)
      const sinceMatch = /[?&]since=([^&]+)/.exec(url)
      const selected = (daysMatch || sinceMatch) ? [rows[0]] : rows
      return {
        ok: true,
        rows: selected,
        total: selected.length,
        counts: { active: selected.length, superseded: 0, all: selected.length },
        months: ['2026-12', '2026-10'],
        hasMore: false,
        nextCursor: null,
        revision: 'r1',
      }
    }
    if (url.indexOf('view=fact-history') >= 0) return { ok: true, history: [rows[0]], entities: [], neighbors: [], sourceRaws: [] }
    return state
  }
  const session = await mount({ get })
  click(byText(session.tree, t('muse_tab_timeline'), (n) => n.props.role === 'tab'))
  session.tree = await rerender(session)
  const filterRow = byClass(session.tree, 'soul-tl-filter-row')
  assert.ok(filterRow, 'time, scope, and changed-only share one filter row')
  assert.equal(findAll(session.tree, (n) => String(n.props.className || '').includes('soul-tl-scope-btn')).length, 0, 'projects are not flattened into the pane before opening the menu')
  assert.equal(findAll(session.tree, (n) => String(n.props.className || '').includes('soul-tl-dd-menu')).length, 0)
  const rowButtons = findAll(filterRow, (n) => n.type === 'button')
  assert.ok(String(rowButtons[0].props.className || '').includes('soul-tl-time-trigger'), 'time dropdown comes first matching quotes')
  assert.ok(String(rowButtons[1].props.className || '').includes('soul-tl-scope-trigger'), 'scope dropdown comes second matching quotes')
  assert.ok(String(rowButtons[2].props.className || '').includes('soul-tl-chip'), 'changed-only chip comes third')
  const timeTrigger = byClass(session.tree, 'soul-tl-time-trigger')
  const scopeTrigger = byClass(session.tree, 'soul-tl-scope-trigger')
  assert.equal(timeTrigger.props['aria-haspopup'], 'listbox')
  assert.equal(timeTrigger.props.title, t('mind_raw_days_all'))
  assert.equal(scopeTrigger.props['aria-haspopup'], 'listbox')
  assert.equal(scopeTrigger.props.title, t('mind_tl_scope_all'))

  click(scopeTrigger)
  session.tree = await rerender(session)
  let menu = byClass(session.tree, 'soul-tl-dd-menu')
  assert.ok(menu, 'scope menu opens')
  assert.equal(menu.props.role, 'listbox')
  const scopeItems = findAll(menu, (n) => n.type === 'button' && String(n.props.className || '').includes('soul-tl-scope-btn'))
  assert.ok(scopeItems.length >= 10, '8+ projects plus all/global are in the scope menu')
  assert.ok(scopeItems.some((b) => textOf(b) === 'dsh-memora-very-long-project-name'))
  assert.ok(scopeItems.some((b) => textOf(b) === 'project-7'))
  assert.equal(findAll(menu, (n) => String(n.props.className || '').includes('soul-tl-dd-sep')).length, 1, 'separator divides global scopes from workspace projects')
  assert.ok(findAll(menu, (n) => String(n.props.className || '').includes('soul-tl-dd-check')).length >= 1)

  click(timeTrigger)
  session.tree = await rerender(session)
  assert.equal(findAll(session.tree, (n) => String(n.props.className || '').includes('soul-tl-scope-btn')).length, 0, 'opening time menu closes scope menu')
  menu = byClass(session.tree, 'soul-tl-dd-menu')
  assert.ok(menu, 'time menu opens')
  assert.equal(menu.props.role, 'listbox')
  const calDays = findAll(menu, (n) => n.type === 'button' && n.props && typeof n.props['data-date'] === 'string')
  assert.ok(calDays.length >= 28, 'inline calendar renders inside timeline time menu')
  const dayStart = calDays.find((n) => !String(n.props.className || '').includes('muted') && n.props['data-date'].endsWith('-01'))
  const dayEnd = calDays.find((n) => !String(n.props.className || '').includes('muted') && n.props['data-date'].endsWith('-10'))
  assert.ok(dayStart && dayEnd)
  const startIso = dayStart.props['data-date']
  const endIso = dayEnd.props['data-date']
  click(dayStart)
  session.tree = await rerender(session)
  const dayEndAfter = findAll(byClass(session.tree, 'soul-tl-dd-menu'), (n) => n.type === 'button' && n.props && n.props['data-date'] === endIso)[0]
  click(dayEndAfter)
  session.tree = await rerender(session)
  assert.equal(byClass(session.tree, 'soul-tl-time-trigger').props.title, startIso + ' ~ ' + endIso)
  assert.ok(session.calls.some((call) => call.body === null && call.url.indexOf('view=timeline') >= 0 && call.url.indexOf('since=' + startIso) >= 0 && call.url.indexOf('until=' + endIso) >= 0), 'calendar range filtering is requested from the server')
  let text = textOf(session.tree)
  assert.ok(text.indexOf('主题12月') >= 0, 'in-range row stays visible')
  assert.equal(text.indexOf('主题10月'), -1, 'out-of-range row is filtered out')

  const doc = session.mini.document
  assert.ok(byClass(session.tree, 'soul-tl-dd-menu'))
  doc._emit('keydown', { key: 'Escape' })
  session.tree = await rerender(session)
  assert.equal(byClass(session.tree, 'soul-tl-dd-menu'), undefined, 'Escape closes the open menu')
  assert.equal((doc._listeners.keydown || []).length, 0, 'keydown listener cleaned up')
  click(byClass(session.tree, 'soul-tl-scope-trigger'))
  session.tree = await rerender(session)
  assert.ok(byClass(session.tree, 'soul-tl-dd-menu'))
  doc._emit('mousedown', { target: doc.body })
  session.tree = await rerender(session)
  assert.equal(byClass(session.tree, 'soul-tl-dd-menu'), undefined, 'outside mousedown closes the menu')
  assert.equal((doc._listeners.mousedown || []).length, 0, 'mousedown listener cleaned up')
  session.mini.unmount()
})

test('audit UI fix 2: digest detail deduplicates files and entities while keeping files first', async () => {
  const t = tOf({ i18n: { zh: localeZh.messages } })
  const row = {
    id: 'd_dup', ts: NOW - 1000, taskHint: '修复摘要标签', summary: '修改了 client.js 与测试',
    entities: ['client.js', 'SQLITE_BUSY', 'test/phase3-ui.test.js', 'client.js'],
    scopeKind: 'person', scopeKey: 'person', workspaceName: '全体记忆', status: 'active',
    meta: { files: ['client.js', 'test/phase3-ui.test.js', 'src/a.js'], tests: [{ ok: true }], commands: [], status: 'ok' },
    turnRaws: [],
  }
  const get = (url) => {
    if (url.indexOf('view=digests') >= 0) return { ok: true, rows: [row], total: 1, hasMore: false }
    if (url.indexOf('raws=1') >= 0) return rawPage()
    return fullState()
  }
  const session = await mount({ get })
  click(byText(session.tree, t('muse_tab_raws'), (n) => n.props.role === 'tab'))
  session.tree = await rerender(session)
  click(byText(session.tree, t('mind_raw_filter_digests')))
  session.tree = await rerender(session)
  const tags = findAll(session.tree, (n) => n.type === 'button' && String(n.props.className || '').split(/\s+/).indexOf('soul-ent-btn') >= 0).map((b) => textOf(b))
  assert.deepEqual(tags, ['client.js', 'test/phase3-ui.test.js', 'src/a.js', 'SQLITE_BUSY'], 'file paths come first, then remaining entities, with trimmed duplicates removed')
  assert.equal(tags.filter((name) => name === 'client.js').length, 1, 'client.js appears only once in the detail tags')
  assert.equal(tags.filter((name) => name === 'test/phase3-ui.test.js').length, 1)
  session.mini.unmount()
})

test('phase3 static hygiene: no banned vague/bi-temporal copy, no innerHTML injection, new keys translated', () => {
  const source = readFileSync(clientPath, 'utf8')
  assert.equal(source.indexOf('dangerouslySetInnerHTML') < 0, true)
  assert.equal(/双时态/.test(readFileSync(new URL('../locale/zh.json', import.meta.url), 'utf8')), false, 'zh user copy has no bi-temporal jargon')
  assert.equal(/bi-temporal/i.test(readFileSync(new URL('../locale/en.json', import.meta.url), 'utf8')), false, 'en user copy has no bi-temporal jargon')
  const zh = localeZh.messages
  const en = localeEn.messages
  for (const key of ['mind_session_mode_normal', 'mind_session_mode_no_recall', 'mind_session_mode_paused', 'mind_insp_recalled_title', 'raw_promote_title', 'mind_digest_turns_title', 'mind_tl_show_older', 'mind_tl_write_doc', 'mind_consolidate_undo_btn', 'mind_cmdk_group_timeline', 'mind_set_idle_label', 'mind_set_ai_slim_policy', 'mind_set_cleanup_legacy_btn']) {
    assert.equal(typeof zh[key], 'string', 'zh has ' + key)
    assert.equal(typeof en[key], 'string', 'en has ' + key)
  }
})

function stripJsCommentsAndStrings(src) {
  let out = ''
  let i = 0
  const n = src.length
  let lastNonWs = ''
  const regexAllowedAfter = new Set(['', '(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '\n', '+', '-', '*', '%', '^', '~', '<', '>'])
  while (i < n) {
    const ch = src[i]
    const next = src[i + 1]
    if (ch === '/' && next === '*') {
      i += 2
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) i += 1
      i += 2
      out += ' '
      continue
    }
    if (ch === '/' && next === '/') {
      i += 2
      while (i < n && src[i] !== '\n') i += 1
      continue
    }
    if (ch === '\'' || ch === '"') {
      const quote = ch
      i += 1
      while (i < n && src[i] !== quote) {
        if (src[i] === '\\') i += 2
        else i += 1
      }
      i += 1
      out += '""'
      lastNonWs = '"'
      continue
    }
    if (ch === '/' && regexAllowedAfter.has(lastNonWs)) {
      let j = i + 1
      let inClass = false
      let closed = false
      while (j < n && src[j] !== '\n') {
        if (src[j] === '\\') { j += 2; continue }
        if (src[j] === '[') inClass = true
        else if (src[j] === ']') inClass = false
        else if (src[j] === '/' && !inClass) { closed = true; j += 1; break }
        j += 1
      }
      if (closed) {
        while (j < n && /[a-z]/i.test(src[j])) j += 1
        i = j
        out += '/r/'
        lastNonWs = '/'
        continue
      }
    }
    out += ch
    if (!/\s/.test(ch)) lastNonWs = ch
    else if (ch === '\n') lastNonWs = '\n'
    i += 1
  }
  return out
}

test('client.js stays strict var/function style (no ES6+ syntax beyond async/await) after lexically stripping comments, strings, and regexes', () => {
  // Self-check lexer: strings with // or /* do not swallow trailing ES6 tokens, while comments/strings are ignored.
  assert.match(stripJsCommentsAndStrings("var s = 'a // b'; const x = 1"), /\bconst\b/)
  assert.doesNotMatch(stripJsCommentsAndStrings("var s = 'const let => `a` ?. ??'; /* class Foo */ // for (x of y)"), /\bconst\b|\blet\b|=>|`|\?\.|\?\?|\bclass\b|\bfor\s*\([^;)]*\bof\b/)

  const raw = readFileSync(clientPath, 'utf8')
  const code = stripJsCommentsAndStrings(raw)
  assert.doesNotMatch(code, /=>/, 'no arrow functions in client.js')
  assert.doesNotMatch(code, /\bconst\b/, 'no const in client.js')
  assert.doesNotMatch(code, /\blet\b/, 'no let in client.js')
  assert.doesNotMatch(code, /\bclass\b/, 'no class in client.js')
  assert.doesNotMatch(code, /\.\.\./, 'no rest/spread syntax in client.js')
  assert.doesNotMatch(code, /`/, 'no template literals in client.js')
  assert.doesNotMatch(code, /\?\./, 'no optional chaining in client.js')
  assert.doesNotMatch(code, /\?\?/, 'no nullish coalescing in client.js')
  assert.doesNotMatch(code, /\bfor\s*\([^;)]*\bof\b/, 'no for...of loops in client.js')
})

test('panel tabs cycle cleanly across docs -> timeline -> raws -> digests -> settings -> docs without hook drift', async () => {
  const session = await mount()
  const t = session.props.t
  const tabOf = (key) => byText(session.tree, t(key), (n) => n.props.role === 'tab')
  for (const key of ['muse_tab_timeline', 'muse_tab_raws']) {
    click(tabOf(key))
    session.tree = await rerender(session)
    assert.ok(toHtml(session.tree).length > 0, key + ' renders cleanly')
  }
  click(byText(session.tree, t('mind_raw_filter_digests')))
  session.tree = await rerender(session)
  assert.ok(toHtml(session.tree).length > 0, 'digests renders cleanly')
  for (const key of ['muse_tab_settings', 'muse_tab_docs']) {
    click(tabOf(key))
    session.tree = await rerender(session)
    assert.ok(toHtml(session.tree).length > 0, key + ' renders cleanly')
  }
  session.mini.unmount()
})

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

test('health check truncates topic diagnostics at eight and localizes their detail lines', async () => {
  const diagnostics = Array.from({ length: 9 }, (_, index) => ({
    id: 'broken_' + index,
    kind: 'broken_topic_link',
    severity: 'info',
    scope: 'person',
    detail: { sourceFile: 'MEMORY.md', line: index + 2, href: 'topics/missing-' + index + '.md' },
    message: 'old message ' + index,
  }))
  const session = await mount({ get: () => fullState({ diagnostics }) })
  const t = session.props.t
  click(byText(session.tree, t('muse_tab_settings'), (node) => node.props.role === 'tab'))
  session.tree = await rerender(session)
  click(byText(session.tree, t('mind_set_advanced_title')))
  session.tree = await rerender(session)

  const list = byClass(session.tree, 'soul-topic-health-list')
  assert.equal(findAll(list, (node) => node.type === 'li').length, 8, 'only eight topic diagnostics are shown')
  assert.ok(textOf(session.tree).includes(t('mind_set_health_topics_more', { 0: 1 })))

  const tEn = (key, params) => {
    const template = localeEn.messages[key] ?? key
    if (params === undefined) return template
    return template.replace(/\{(\w+)\}/g, (whole, name) => (name in params ? String(params[name]) : whole))
  }
  const english = await mount({
    get: () => fullState({
      diagnostics: [{
        id: 'english_broken',
        kind: 'broken_topic_link',
        severity: 'info',
        scope: 'person',
        detail: { sourceFile: 'MEMORY.md', line: 2, href: 'topics/missing.md' },
        message: 'old message',
      }],
    }),
    props: { t: tEn },
  })
  click(byText(english.tree, localeEn.messages.muse_tab_settings, (node) => node.props.role === 'tab'))
  english.tree = await rerender(english)
  click(byText(english.tree, localeEn.messages.mind_set_advanced_title))
  english.tree = await rerender(english)
  assert.ok(
    textOf(english.tree).includes('Broken topic link in Global memory: MEMORY.md, line 2: topics/missing.md'),
  )
  assert.equal(textOf(english.tree).includes('old message'), false)
})

test('settings advanced Deep Dream section selects model, runs 6-check selftest, runs now, and undoes snapshot', async () => {
  const calls = []
  let savedSettings = {
    enabled: true,
    autoRecord: true,
    rawSlim: true,
    autoConsolidate: true,
    proactiveRecall: true,
    dreamModel: null,
    dreamEffort: '',
    autoDream: false,
  }
  const snap = {
    snapshotId: 'consolidate-1700000000000-abcd',
    createdAtMs: 1700000000000,
    summary: { kind: 'dream', fileCount: 1 },
  }
  const session = await mount({
    get: () => fullState({ settings: savedSettings }),
    post: (body) => {
      calls.push(body)
      if (body.op === 'dream-models') {
        return {
          ok: true,
          available: true,
          models: [{ value: 'anthropic/claude-3-5-sonnet', label: 'Anthropic / Sonnet 3.5', providerId: 'anthropic', providerName: 'Anthropic', modelId: 'claude-3-5-sonnet' }],
        }
      }
      if (body.op === 'dream-model-efforts') {
        return { ok: true, supported: true, efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'medium' }
      }
      if (body.op === 'set-dream-settings') {
        if ('dreamModel' in body) savedSettings = { ...savedSettings, dreamModel: body.dreamModel }
        if ('dreamEffort' in body) savedSettings = { ...savedSettings, dreamEffort: body.dreamEffort }
        if ('autoDream' in body) savedSettings = { ...savedSettings, autoDream: body.autoDream }
        return { ok: true, settings: savedSettings }
      }
      if (body.op === 'dream-selftest') {
        return {
          ok: true,
          status: 'pass',
          passed: 6,
          total: 6,
          safetyPassed: true,
          results: [{ id: 'json_format', label: 'JSON 格式合规', passed: true, detail: 'ok' }],
        }
      }
      if (body.op === 'dream-run') {
        return { ok: true, summary: '已校对 2 条原话，执行 1 项更新', snapshotId: snap.snapshotId, dreamSnapshots: [snap] }
      }
      if (body.op === 'dream-undo') {
        return { ok: true, restored: ['MEMORY.md'], dreamSnapshots: [] }
      }
      if (body.op === 'consolidate-snapshots') {
        return { ok: true, snapshots: [snap] }
      }
      if (body.op === 'consolidate-snapshot-inspect') {
        return {
          ok: true,
          snapshotId: body.snapshotId,
          kind: 'dream',
          risk: { hasNewerSnapshots: false, newerOverlapCount: 0, newerSnapshotIds: [], hasPostHashes: false, postHashMismatchCount: 0 },
          files: [{ path: '/tmp/MEMORY.md', relPath: 'MEMORY.md', action: 'overwrite', status: 'overwrite', existed: true, unchanged: false, stats: { added: 1, removed: 1 }, hunks: [] }],
        }
      }
      return postAnswer(body)
    },
  })
  const t = session.props.t
  click(byText(session.tree, t('muse_tab_settings'), (node) => node.props.role === 'tab'))
  session.tree = await rerender(session)
  click(byText(session.tree, t('mind_set_advanced_title')))
  session.tree = await rerender(session)
  await flush()
  session.tree = await rerender(session)

  assert.match(toHtml(session.tree), /Deep Dream/)
  // Open custom non-native model dropdown (no <select>)
  assert.equal(findAll(session.tree, (node) => node.type === 'select').length, 0)
  const trigger = byClass(session.tree, 'soul-dream-model-trigger')
  click(trigger)
  session.tree = await rerender(session)
  click(byText(session.tree, 'Anthropic / Sonnet 3.5', (node) => node.props.role === 'option'))
  await flush()
  session.tree = await rerender(session)
  assert.equal(calls.some((c) => c.op === 'set-dream-settings' && c.dreamModel === 'anthropic/claude-3-5-sonnet'), true)

  // Run 6-check selftest and verify green badge
  click(byText(session.tree, t('mind_dream_test_btn')))
  session.tree = await rerender(session)
  await flush()
  session.tree = await rerender(session)
  assert.ok(findAll(session.tree, (n) => n.props && typeof n.props.className === 'string' && n.props.className.includes('soul-dream-badge') && n.props.className.includes('pass')).length >= 1, 'green pass badge renders')

  // Run now and undo snapshot via shared confirmation modal (including non-rewind cursor note)
  click(byText(session.tree, t('mind_dream_run_btn')))
  await flush()
  session.tree = await rerender(session)
  assert.equal(calls.some((c) => c.op === 'dream-run'), true)
  const undoBtns = findAll(session.tree, (node) => node.type === 'button' && textOf(node).trim() === t('mind_dream_undo_btn'))
  assert.ok(undoBtns.length >= 1)
  click(undoBtns[0])
  await flush()
  session.tree = await rerender(session)
  assert.equal(calls.some((c) => c.op === 'dream-undo'), false, 'must confirm before calling dream-undo')
  assert.equal(calls.some((c) => c.op === 'consolidate-snapshot-inspect' && c.snapshotId === snap.snapshotId), true)
  assert.match(toHtml(session.tree), /校对进度水位不会随文件回退/)
  const confirmUndoBtn = byText(session.tree, t('mind_snapshot_undo_confirm_btn'))
  click(confirmUndoBtn)
  await flush()
  session.tree = await rerender(session)
  assert.equal(calls.some((c) => c.op === 'dream-undo' && c.snapshotId === snap.snapshotId), true)
})

test('consolidate modal renders Dream snapshots accurately and toggles inline diff drawer', async () => {
  const snapId = 'consolidate-1700000000000-abcd1234'
  const inspectCalls = []
  const session = await mount({
    post: (body) => {
      if (body.op === 'consolidate-snapshots') {
        return {
          ok: true,
          snapshots: [{
            snapshotId: snapId,
            kind: 'dream',
            createdAtMs: 1700000000000,
            relPaths: ['MEMORY.md', 'topics/build.md'],
            summary: {
              kind: 'dream',
              opsCount: 3,
              fileCount: 2,
              scopeKind: 'project',
              scopeKey: 'proj-alpha',
              workspaceName: 'alpha',
              summaryText: 'Deep Dream 已校对 15 条原话，执行 3 项更新（MEMORY.md、topics/build.md）',
            },
          }],
        }
      }
      if (body.op === 'consolidate') {
        return {
          ok: true,
          report: {
            charsBefore: 100,
            charsAfter: 100,
            deduplicated: 0,
            shardedTopics: [],
            factsSynced: 0,
            items: [],
            moves: [],
          },
        }
      }
      if (body.op === 'consolidate-snapshot-inspect') {
        inspectCalls.push(body.snapshotId)
        return {
          ok: true,
          snapshotId: snapId,
          kind: 'dream',
          createdAtMs: 1700000000000,
          risk: { hasNewerSnapshots: true, newerOverlapCount: 1, newerSnapshotIds: ['s2'], hasPostHashes: true, postHashMismatchCount: 0 },
          truncated: false,
          files: [
            {
              path: '/tmp/MEMORY.md',
              relPath: 'MEMORY.md',
              action: 'overwrite',
              existed: true,
              currentExists: true,
              unchanged: false,
              status: 'overwrite',
              stats: { added: 1, removed: 1 },
              diffSkipped: false,
              truncated: false,
              omittedLines: 0,
              hunks: [{
                oldStart: 1,
                oldLines: 2,
                newStart: 1,
                newLines: 2,
                lines: [
                  { type: 'context', text: '# Memory', oldLineNo: 1, newLineNo: 1 },
                  { type: 'del', text: '- current line', oldLineNo: 2, newLineNo: null },
                  { type: 'add', text: '- snapshot line', oldLineNo: null, newLineNo: 2 },
                ],
              }],
            },
            {
              path: '/tmp/topics/build.md',
              relPath: 'topics/build.md',
              action: 'overwrite',
              existed: true,
              currentExists: true,
              unchanged: true,
              status: 'unchanged',
              stats: { added: 0, removed: 0 },
              diffSkipped: false,
              truncated: false,
              omittedLines: 0,
              hunks: [],
            },
          ],
        }
      }
      return { ok: true }
    },
  })

  // Open Consolidate modal via MEMORY.md -> Consolidate button
  const t = session.props.t
  const globalBtn = findAll(session.tree, (node) => node.type === 'button' && typeof node.props.className === 'string' && node.props.className.indexOf('soul-wb-nav-item') >= 0 && textOf(node).indexOf('MEMORY.md') >= 0)[0]
  click(globalBtn)
  session.tree = await rerender(session)
  click(byText(session.tree, t('mind_consolidate_btn')))
  await flush()
  session.tree = await rerender(session)

  click(byText(session.tree, t('mind_consolidate_snapshots_toggle', { 0: 1 })))
  session.tree = await rerender(session)
  const html = toHtml(session.tree)
  assert.match(html, /Deep Dream/)
  assert.match(html, /alpha/)
  assert.doesNotMatch(html, /soul-cons-snapshot-kind"[^>]*>整理记录/)

  click(byText(session.tree, t('mind_snapshot_inspect_btn')))
  await flush()
  session.tree = await rerender(session)
  assert.deepEqual(inspectCalls, [snapId])
  const drawerHtml = toHtml(session.tree)
  assert.match(drawerHtml, /撤回后将发生的变化/)
  assert.match(drawerHtml, /撤回后删除（当前内容）/)
  assert.match(drawerHtml, /撤回后恢复（快照内容）/)
  assert.match(drawerHtml, /current line/)
  assert.match(drawerHtml, /snapshot line/)
  assert.match(drawerHtml, /内容已与快照一致，撤回不会改动此文件/)
  assert.match(drawerHtml, /相同文件又被修改过/)
})

test('digests view exposes inline calendar date picker and sends since/until', async () => {
  const digestCalls = []
  const session = await mount({
    get: (url) => {
      if (url.includes('view=digests')) {
        digestCalls.push(url)
        return {
          ok: true,
          rows: [{
            id: 'd-cal-1',
            ts: Date.parse('2026-12-20T08:00:00.000Z'),
            scopeKind: 'project',
            scopeKey: 'proj-alpha',
            workspaceName: 'alpha',
            taskHint: '修复日历筛选',
            summary: '修改 client.js',
            entities: ['client.js'],
            status: 'ok',
          }],
          total: 1,
          hasMore: false,
          nextCursor: null,
          revision: 'rev-cal-1',
        }
      }
      return fullState()
    },
  })
  const t = session.props.t
  click(byText(session.tree, t('muse_tab_raws'), (node) => node.props.role === 'tab'))
  session.tree = await rerender(session)
  click(byText(session.tree, t('mind_raw_filter_digests')))
  await flush()
  session.tree = await rerender(session)

  const timeTrigger = byText(session.tree, t('mind_raw_days_all'), (node) => node.type === 'button')
  assert.ok(timeTrigger, 'time filter button renders in digests sub-view')
  click(timeTrigger)
  session.tree = await rerender(session)

  const menu = byClass(session.tree, 'soul-tl-dd-menu')
  assert.ok(menu, 'time dropdown menu opens in digests sub-view')
  const calDays = findAll(menu, (n) => n.type === 'button' && n.props && typeof n.props['data-date'] === 'string')
  assert.ok(calDays.length >= 28, 'inline calendar renders inside digests time menu')
  const dayStart = calDays.find((n) => !String(n.props.className || '').includes('muted') && n.props['data-date'].endsWith('-05'))
  const dayEnd = calDays.find((n) => !String(n.props.className || '').includes('muted') && n.props['data-date'].endsWith('-12'))
  assert.ok(dayStart && dayEnd)
  const startIso = dayStart.props['data-date']
  const endIso = dayEnd.props['data-date']
  click(dayStart)
  await flush()
  session.tree = await rerender(session)
  const dayEndAfter = findAll(byClass(session.tree, 'soul-tl-dd-menu'), (n) => n.type === 'button' && n.props && n.props['data-date'] === endIso)[0]
  click(dayEndAfter)
  await flush()
  session.tree = await rerender(session)

  assert.ok(
    digestCalls.some((u) => u.includes('since=' + startIso) && u.includes('until=' + endIso)),
    'digests request includes since and until from inline calendar',
  )
})

test('raw context panel renders Markdown, current-quote anchor divider, and long-reply clamp toggle', async () => {
  const longAssistantReply = [
    '## 阻断级问题',
    '主人，**dsh `0.3.0-rc.5` 是个小更新**，详情见 [计划 L180](<C:/repo/plan.md>)。',
    '- **第一项**：' + '补充说明内容很长用来触发上下文折叠阈值。'.repeat(6),
    '- **第二项**：继续补充更多细节确保总长度超过 260 字并且换行足够多。',
    '- **第三项**：额外一行。',
    '- **第四项**：额外二行。',
    '- **第五项**：额外三行。',
  ].join('\n')
  const session = await mount({
    get: (url) => {
      if (url.includes('view=raw-context')) {
        return {
          ok: true,
          depth: 2,
          anchor: { id: 'raw-u1', role: 'user', text: '审查一下V2版本', ts: 1700000100000 },
          before: [{ id: 'raw-b1', role: 'user', text: '@docs/plan.md 审查这份 plan', ts: 1700000050000 }],
          after: [{ id: 'raw-a1', role: 'assistant', text: longAssistantReply, ts: 1700000150000 }],
        }
      }
      if (url.includes('raws=1') && url.includes('id=')) {
        return {
          ok: true,
          row: rawRow({ id: 'raw-u1', role: 'user', text: '审查一下V2版本', ts: NOW - 10000, sessionId: 'sess-ctx' }),
        }
      }
      if (url.includes('raws=1')) {
        return rawPage([rawRow({ id: 'raw-u1', role: 'user', text: '审查一下V2版本', ts: NOW - 10000, sessionId: 'sess-ctx' })])
      }
      return fullState()
    },
  })
  const t = session.props.t
  click(byText(session.tree, t('muse_tab_raws'), (node) => node.props.role === 'tab'))
  session.tree = await rerender(session)
  await flush()
  session.tree = await rerender(session)
  const firstItem = byClass(session.tree, 'soul-raws-item')
  if (firstItem) {
    click(firstItem)
    session.tree = await rerender(session)
    await flush()
    session.tree = await rerender(session)
  }

  click(byText(session.tree, t('mind_raw_context_expand'), (node) => node.type === 'button'))
  await flush()
  session.tree = await rerender(session)

  const ctxPanel = byClass(session.tree, 'soul-raws-context-panel')
  assert.ok(ctxPanel, 'context panel opens')
  const ctxHtml = toHtml(ctxPanel)
  assert.ok(ctxHtml.includes(t('mind_raw_context_current')), 'current-quote anchor divider renders between before and after')
  assert.ok(ctxHtml.includes('<strong>') && ctxHtml.includes('<code'), 'Markdown bold and inline code render inside context')
  assert.ok(!ctxHtml.includes('## 阻断级问题'), 'raw markdown heading hash is stripped')
  assert.ok(byClass(ctxPanel, 'soul-raws-context-fade'), 'long assistant reply is clamped with bottom fade by default')

  const moreBtn = byClass(ctxPanel, 'soul-raws-context-more')
  assert.ok(moreBtn, 'expand toggle renders for long context reply')
  assert.equal(moreBtn.props['aria-expanded'], 'false')
  click(moreBtn)
  session.tree = await rerender(session)
  const ctxPanelAfter = byClass(session.tree, 'soul-raws-context-panel')
  assert.equal(byClass(ctxPanelAfter, 'soul-raws-context-fade'), undefined, 'expanding removes clamp fade')
  assert.equal(byClass(ctxPanelAfter, 'soul-raws-context-more').props['aria-expanded'], 'true')
})

test('DocTreeNav collapses >6 global topics with a toggle button and pins hidden active topic into top 6', async () => {
  const manyTopics = Array.from({ length: 8 }, (_, i) => ({
    topic: '专题' + (i + 1),
    path: '/tmp/mind/topics/专题' + (i + 1) + '.md',
    updatedAt: Date.now() - i * 1000,
    content: '> 适用范围：测试\n- 内容 ' + (i + 1),
  }))
  const session = await mount({
    get: () => {
      const base = fullState()
      base.muse.globalTopics = manyTopics
      return base
    },
  })
  const carets = findAll(session.tree, (n) => n.type === 'button' && typeof n.props.className === 'string' && n.props.className.indexOf('soul-wb-ws-caret') >= 0)
  click(carets[0])
  session.tree = await rerender(session)
  const topicRows = () => findAll(session.tree, (n) => n.type === 'button' && typeof n.props.className === 'string' && n.props.className.indexOf('soul-wb-nav-item topic') >= 0)
  assert.equal(topicRows().length, 6, 'collapses >6 topics to 6 visible rows')
  const moreBtn = byClass(session.tree, 'soul-wb-topic-more')
  assert.ok(moreBtn, 'renders expand-more button')
  assert.equal(moreBtn.props['aria-expanded'], 'false')
  assert.match(textOf(moreBtn), /2/)

  click(moreBtn)
  session.tree = await rerender(session)
  assert.equal(topicRows().length, 8, 'clicking more expands all 8 topics')
  assert.equal(byClass(session.tree, 'soul-wb-topic-more').props['aria-expanded'], 'true')
})

test('right sidebar doc preview shows recent line diff and locks reverted item instead of jumping to an older edit', async () => {
  let state = fullState()
  state.muse.activity = [
    {
      id: 201,
      ts: Date.now() - 5000,
      actor: 'model',
      kind: 'doc_write',
      title: '拆出硬件驱动分片',
      subtitle: '整篇覆写',
      target: 'global-memory',
      reverted: false,
      detail: {
        mode: 'text',
        file: 'MEMORY.md',
        existedBefore: true,
        addedLines: ['- 详见专题「本机硬件与驱动」'],
        removedLines: ['- 七彩虹驱动包 1565 个文件明细'],
        addedCount: 1,
        removedCount: 1,
        prevCharCount: 1400,
        charCount: 832,
        prevText: '# 全体记忆\n- 七彩虹驱动包 1565 个文件明细\n',
        postHash: 'abc123',
      },
    },
    {
      id: 200,
      ts: Date.now() - 60000,
      actor: 'user',
      kind: 'doc_write',
      title: '更早的修改',
      subtitle: '整篇覆写',
      target: 'global-memory',
      reverted: false,
      detail: {
        mode: 'text',
        file: 'MEMORY.md',
        existedBefore: true,
        addedLines: ['- 旧条目'],
        removedLines: [],
        addedCount: 1,
        removedCount: 0,
        prevCharCount: 100,
        charCount: 120,
      },
    },
  ]
  const session = await mountSidebar({
    get: () => state,
    post: (body) => {
      if (body && body.op === 'revert-activity' && body.id === 201) {
        state = JSON.parse(JSON.stringify(state))
        state.muse.activity[0].reverted = true
        return { ok: true, muse: state.muse }
      }
      return { ok: true }
    },
  })
  const rerenderSidebar = () => session.mini.render(session.plugin.rightTab, session.props)

  const memBtn = findAll(session.tree, (n) => n.type === 'button' && typeof n.props.className === 'string' && n.props.className.indexOf('soul-insp-doc-main') >= 0)
    .find((n) => textOf(n).includes('MEMORY.md'))
  assert.ok(memBtn, 'global MEMORY.md row exists')
  click(memBtn)
  session.tree = await rerenderSidebar()

  const changeBox = byClass(session.tree, 'soul-insp-change-box')
  assert.ok(changeBox, 'recent change box renders inside expanded doc preview')
  assert.match(textOf(changeBox), /拆出硬件驱动分片/)
  assert.match(textOf(changeBox), /\+ - 详见专题「本机硬件与驱动」/)
  assert.match(textOf(changeBox), /- - 七彩虹驱动包 1565 个文件明细/)

  const revBtn = byClass(changeBox, 'soul-insp-act-revert')
  assert.ok(revBtn, 'text rewrite with prevText+postHash exposes revert button')
  click(revBtn)
  await flush()
  session.tree = await rerenderSidebar()

  const afterBox = byClass(session.tree, 'soul-insp-change-box')
  assert.ok(afterBox, 'reverted change box stays pinned')
  assert.match(String(afterBox.props.className), /reverted/, 'locked in reverted state instead of jumping to #200')
  assert.match(textOf(afterBox), /拆出硬件驱动分片/)
})

test('DocEditorPane shows TOC from 2 headings without verbose label and collapses >6 headings with toggle', async () => {
  const twoHeadingsSoul = '# 核心原则\n\n## 行为边界\n- 边界\n\n## 语言与表达\n- 简体中文\n'
  const eightHeadingsGlobal = '# 全体记忆\n\n' + Array.from({ length: 8 }, (_, i) => '## 章节' + (i + 1) + '\n- 内容 ' + (i + 1)).join('\n\n')
  const session = await mount({
    get: () => {
      const base = fullState()
      base.muse.soul.content = twoHeadingsSoul
      base.muse.globalMemory.content = eightHeadingsGlobal
      return base
    },
  })

  // Switch to SOUL.md (2 headings -> TOC renders, no verbose label text)
  const soulBtn = findAll(session.tree, (n) => n.type === 'button' && typeof n.props.className === 'string' && n.props.className.indexOf('soul-wb-nav-item') >= 0)
    .find((n) => textOf(n).includes('SOUL.md'))
  assert.ok(soulBtn)
  click(soulBtn)
  session.tree = await rerender(session)
  const soulToc = byClass(session.tree, 'soul-toc-bar')
  assert.ok(soulToc, 'SOUL.md with 2 ## headings shows TOC bar')
  assert.equal(textOf(soulToc).includes('章节目录'), false, 'no verbose 章节目录 text label')
  assert.equal(findAll(soulToc, (n) => n.type === 'button' && typeof n.props.className === 'string' && n.props.className.indexOf('soul-toc-btn') >= 0).length, 2)

  // Switch to MEMORY.md (8 headings -> collapses to 6 + toggle)
  const memBtn = findAll(session.tree, (n) => n.type === 'button' && typeof n.props.className === 'string' && n.props.className.indexOf('soul-wb-nav-item') >= 0)
    .find((n) => textOf(n).includes('MEMORY.md'))
  assert.ok(memBtn)
  click(memBtn)
  session.tree = await rerender(session)
  const memToc = byClass(session.tree, 'soul-toc-bar')
  assert.ok(memToc)
  const tocBtns = () => findAll(byClass(session.tree, 'soul-toc-bar'), (n) => n.type === 'button' && typeof n.props.className === 'string' && n.props.className === 'soul-toc-btn')
  assert.equal(tocBtns().length, 6, 'collapses 8 headings to 6 buttons')
  const moreToggle = byClass(memToc, 'more')
  assert.ok(moreToggle, 'renders +N more toggle')
  assert.equal(moreToggle.props['aria-expanded'], 'false')
  click(moreToggle)
  session.tree = await rerender(session)
  assert.equal(tocBtns().length, 8, 'expands all 8 headings on click')

  // Switching away to SOUL.md and back to MEMORY.md resets tocExpanded to collapsed (6)
  const soulBtn2 = findAll(session.tree, (n) => n.type === 'button' && typeof n.props.className === 'string' && n.props.className.indexOf('soul-wb-nav-item') >= 0)
    .find((n) => textOf(n).includes('SOUL.md'))
  click(soulBtn2)
  session.tree = await rerender(session)
  const memBtn2 = findAll(session.tree, (n) => n.type === 'button' && typeof n.props.className === 'string' && n.props.className.indexOf('soul-wb-nav-item') >= 0)
    .find((n) => textOf(n).includes('MEMORY.md'))
  click(memBtn2)
  session.tree = await rerender(session)
  assert.equal(tocBtns().length, 6, 'resets TOC collapse state when switching documents')
})

test('DigestsView syncs live counts via onCountsChange without ReferenceError on load and delete', async () => {
  const session = await mount({
    get: (url) => {
      if (url.includes('view=digests')) {
        return {
          ok: true,
          rows: [{ id: 'dg-1', ts: Date.now() - 1000, scopeKind: 'person', scopeKey: 'default', taskHint: '修复计数', summary: '修改 client.js', entities: ['client.js'], meta: { files: ['client.js'] } }],
          total: 1,
          counts: { user: 10, all: 20, digests: 5, digestsRetired: 2, retired: 0, deleted: 0 },
          hasMore: false,
        }
      }
      return fullState()
    },
    post: (body) => {
      if (body && body.op === 'digest-delete') return { ok: true, deleted: true }
      return { ok: true }
    },
  })
  const t = session.props.t
  click(byText(session.tree, t('muse_tab_raws'), (node) => node.props.role === 'tab'))
  session.tree = await rerender(session)
  await flush()
  session.tree = await rerender(session)

  click(byText(session.tree, t('mind_raw_filter_digests'), (node) => node.type === 'button'))
  await flush()
  session.tree = await rerender(session)

  const digestTabBtn = byText(session.tree, t('mind_raw_filter_digests'), (node) => node.type === 'button')
  assert.ok(digestTabBtn)
  assert.match(textOf(digestTabBtn), /5/, 'engineering digests tab renders live count from view=digests')
  assert.ok(byClass(session.tree, 'soul-digest-item'), 'digest row renders without crashing')
})

test('TrashActionModal handles partial cited, all cited disabled gate, force checkbox, and settingsBroken policy', async () => {
  let dryRunReply = { ok: true, dryRun: true, total: 3, purgeable: 1, citedCount: 2, trashDays: null, settingsBroken: true }
  const session = await mount({
    post: (body) => {
      if (body && body.op === 'purge-trash' && body.dryRun === true) return dryRunReply
      if (body && body.op === 'purge-trash') return { ok: true, purged: body.includeCited ? dryRunReply.total : dryRunReply.purgeable, skippedCited: body.includeCited ? 0 : dryRunReply.citedCount }
      return { ok: true }
    },
  })
  const t = session.props.t
  click(byText(session.tree, t('muse_tab_settings'), (node) => node.props.role === 'tab'))
  session.tree = await rerender(session)
  click(byText(session.tree, t('mind_set_advanced_title')))
  session.tree = await rerender(session)

  // Partial cited + settingsBroken
  click(byText(session.tree, t('purge_trash')))
  session.tree = await rerender(session)
  let modal = byClass(session.tree, 'soul-modal')
  assert.ok(modal)
  assert.ok(textOf(modal).includes(t('trash_modal_policy_broken')), 'settingsBroken policy note shown')
  let okBtn = findAll(modal, (n) => n.type === 'button' && String((n.props && n.props.className) || '').indexOf('danger') >= 0)[0]
  assert.equal(okBtn.props.disabled, false)
  assert.equal(textOf(okBtn), t('trash_modal_confirm_partial', { 0: 1 }))
  let checkbox = findAll(modal, (n) => n.type === 'input' && n.props.type === 'checkbox')[0]
  checkbox.props.onChange({ target: { checked: true } })
  session.tree = await rerender(session)
  modal = byClass(session.tree, 'soul-modal')
  okBtn = findAll(modal, (n) => n.type === 'button' && String((n.props && n.props.className) || '').indexOf('danger') >= 0)[0]
  assert.equal(textOf(okBtn), t('trash_modal_confirm_force_all', { 0: 3 }))
  click(byText(modal, t('cancel')))
  session.tree = await rerender(session)

  // All cited: confirm disabled until checked
  dryRunReply = { ok: true, dryRun: true, total: 2, purgeable: 0, citedCount: 2, trashDays: 0, settingsBroken: false }
  click(byText(session.tree, t('purge_trash')))
  session.tree = await rerender(session)
  modal = byClass(session.tree, 'soul-modal')
  assert.ok(textOf(modal).includes(t('trash_modal_policy_forever')))
  assert.ok(textOf(modal).includes(t('trash_modal_all_cited_hint')))
  okBtn = findAll(modal, (n) => n.type === 'button' && String((n.props && n.props.className) || '').indexOf('danger') >= 0)[0]
  assert.equal(okBtn.props.disabled, true, 'confirm button disabled when all items are cited and force is unchecked')
  checkbox = findAll(modal, (n) => n.type === 'input' && n.props.type === 'checkbox')[0]
  checkbox.props.onChange({ target: { checked: true } })
  session.tree = await rerender(session)
  modal = byClass(session.tree, 'soul-modal')
  okBtn = findAll(modal, (n) => n.type === 'button' && String((n.props && n.props.className) || '').indexOf('danger') >= 0)[0]
  assert.equal(okBtn.props.disabled, false)
  assert.equal(textOf(okBtn), t('trash_modal_confirm_force_only', { 0: 2 }))
  click(okBtn)
  session.tree = await rerender(session)
  const lastPurge = session.calls.filter((c) => c.body && c.body.op === 'purge-trash' && !c.body.dryRun).pop()
  assert.equal(lastPurge.body.includeCited, true)

  // Empty trash directly toasts without modal
  dryRunReply = { ok: true, dryRun: true, total: 0, purgeable: 0, citedCount: 0, trashDays: 30, settingsBroken: false }
  click(byText(session.tree, t('purge_trash')))
  session.tree = await rerender(session)
  assert.equal(byClass(session.tree, 'soul-modal'), undefined, 'empty bin shows toast directly')
  assert.ok(textOf(session.tree).includes(t('raw_deleted_empty')))
})

test('recycle bin toolbar supports multi-select, batch restore/delete, single cited purge, restore-all, and timeline jump', async () => {
  const trashRows = [
    { id: 't1', role: 'user', ts: Date.now() - 1000, deletedAt: Date.now() - 500, scopeKind: 'person', scopeKey: 'default', text: '被引用回收站原话', snippet: '被引用回收站原话', factRefCount: 2 },
    { id: 't2', role: 'user', ts: Date.now() - 2000, deletedAt: Date.now() - 400, scopeKind: 'person', scopeKey: 'default', text: '普通回收站原话', snippet: '普通回收站原话', factRefCount: 0 },
  ]
  const session = await mount({
    get: (url) => {
      if (url.includes('status=deleted')) {
        return {
          ok: true,
          rows: trashRows,
          raws: trashRows,
          total: 2,
          hasMore: false,
          counts: { user: 2, all: 2, retired: 0, deleted: 2 },
          detail: Object.assign({}, trashRows[0], {
            factRefCount: 2,
            citedFacts: [{ id: 'f-jump', summary: '部署目标为生产环境', subject: 'Deploy', predicate: 'target', scopeKind: 'person', scopeKey: 'default' }],
          }),
        }
      }
      if (url.includes('view=raw-detail')) {
        const id = url.includes('id=t2') ? 't2' : 't1'
        const row = trashRows.find((r) => r.id === id)
        return {
          ok: true,
          row: Object.assign({}, row, id === 't1'
            ? { factRefCount: 2, citedFacts: [{ id: 'f-jump', summary: '部署目标为生产环境', subject: 'Deploy', predicate: 'target', scopeKind: 'person', scopeKey: 'default' }] }
            : { factRefCount: 0, citedFacts: [] }),
        }
      }
      if (url.includes('view=timeline')) {
        return { ok: true, rows: [], total: 0, counts: { active: 0, superseded: 0, all: 0 }, months: [], hasMore: false }
      }
      return fullState()
    },
    post: (body) => {
      if (body && body.op === 'purge-trash' && body.dryRun === true) {
        const ids = Array.isArray(body.ids) ? body.ids : ['t1', 't2']
        const citedCount = ids.includes('t1') ? 1 : 0
        return { ok: true, dryRun: true, total: ids.length, purgeable: ids.length - citedCount, citedCount, trashDays: 30, settingsBroken: false }
      }
      if (body && body.op === 'purge-trash') return { ok: true, purged: 1, skippedCited: 0 }
      if (body && body.op === 'restore-raw') return { ok: true, restored: body.all ? 2 : (Array.isArray(body.ids) ? body.ids.length : 1) }
      return { ok: true }
    },
  })
  const t = session.props.t
  click(byText(session.tree, t('muse_tab_raws'), (node) => node.props.role === 'tab'))
  session.tree = await rerender(session)
  click(byClass(session.tree, 'soul-raws-status-toggle'))
  session.tree = await rerender(session)
  click(byText(session.tree, t('mind_raw_filter_trash'), (node) => node.props.role === 'option'))
  session.tree = await rerender(session)

  // Cited tag in left list & cited link in right detail
  assert.ok(byClass(session.tree, 'soul-raws-cited-tag'), 'left list shows subtle cited tag')
  assert.ok(byClass(session.tree, 'soul-raws-cited-link'), 'right detail shows clickable cited fact link')

  // Single purge button on cited row confirms directly with includeCited=true
  const readerHead = byClass(session.tree, 'soul-raws-reader-head')
  const singlePurgeBtn = findAll(readerHead, (n) => n.type === 'button' && textOf(n) === t('trash_purge_selected_btn'))[0]
  assert.ok(singlePurgeBtn)
  click(singlePurgeBtn)
  session.tree = await rerender(session)
  let modal = byClass(session.tree, 'soul-modal')
  assert.ok(modal)
  assert.ok(textOf(modal).includes(t('trash_modal_confirm_single_cited')))
  click(byText(modal, t('trash_modal_confirm_single_cited')))
  session.tree = await rerender(session)
  const singleCall = session.calls.filter((c) => c.body && c.body.op === 'purge-trash' && !c.body.dryRun).pop()
  assert.deepEqual(singleCall.body.ids, ['t1'])
  assert.equal(singleCall.body.includeCited, true)

  // Enter multi-select mode
  const bar = byClass(session.tree, 'soul-raws-trash-bar')
  assert.ok(bar)
  click(byText(bar, t('trash_select_btn')))
  session.tree = await rerender(session)
  assert.ok(byClass(session.tree, 'soul-raws-trash-sel-count'), 'select count X/Y shown')

  // Click first row toggles checkbox
  const rowBtns = findAll(session.tree, (n) => n.type === 'button' && String((n.props && n.props.className) || '').indexOf('soul-raws-item') >= 0)
  assert.equal(rowBtns[0].props.role, 'checkbox')
  click(rowBtns[0])
  session.tree = await rerender(session)
  assert.equal(textOf(byClass(session.tree, 'soul-raws-trash-sel-count')), '1/2')

  // Select all selects only loaded rows
  click(byText(byClass(session.tree, 'soul-raws-trash-bar'), t('trash_select_all')))
  session.tree = await rerender(session)
  assert.equal(textOf(byClass(session.tree, 'soul-raws-trash-sel-count')), '2/2')

  // Typing in search immediately exits select mode
  const search = findAll(session.tree, (node) => node.type === 'input' && node.props.id === 'soul-raw-search')[0]
  search.props.onChange({ target: { value: '普通' } })
  session.tree = await rerender(session)
  assert.equal(byClass(session.tree, 'soul-raws-trash-sel-count'), undefined, 'changing search clears multi-select mode')
  search.props.onChange({ target: { value: '' } })
  session.tree = await rerender(session)

  // Restore all confirmation modal
  click(byText(byClass(session.tree, 'soul-raws-trash-bar'), t('trash_restore_all_btn')))
  session.tree = await rerender(session)
  modal = byClass(session.tree, 'soul-modal')
  assert.ok(modal)
  assert.ok(textOf(modal).includes(t('trash_modal_title_restore_all')))
  click(findAll(modal, (n) => n.type === 'button' && String((n.props && n.props.className) || '').indexOf('primary') >= 0)[0])
  session.tree = await rerender(session)
  assert.ok(session.calls.some((c) => c.body && c.body.op === 'restore-raw' && c.body.all === true))

  // Click cited fact link navigates to timeline with focusId
  const citedLink = byClass(session.tree, 'soul-raws-cited-link')
  assert.ok(citedLink)
  click(citedLink)
  session.tree = await rerender(session)
  assert.ok(session.calls.some((c) => c.body === null && c.url.includes('view=timeline') && c.url.includes('focusId=f-jump')), 'jumping from cited fact passes focusId to timeline')
})
