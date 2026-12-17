/**
 * Client-half tests for the dsh-mind workbench.
 *
 * The browser half cannot be rendered without the harness React tree, so the
 * panel is driven through a tiny synchronous React and a fake DOM: enough hooks
 * to mount, enough selectors for the focus helpers, enough of `fetch` to watch
 * which of the fourteen panel operations the UI actually speaks.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const clientPath = fileURLToPath(new URL('../client.js', import.meta.url))
const localeZh = JSON.parse(readFileSync(fileURLToPath(new URL('../locale/zh.json', import.meta.url)), 'utf8'))
const localeEn = JSON.parse(readFileSync(fileURLToPath(new URL('../locale/en.json', import.meta.url)), 'utf8'))

/** The panel operations the client speaks. */
const PANEL_OPS = [
  'muse-save',
  'muse-delete',
  'topic-save',
  'topic-delete',
  'consolidate',
  'fact-upsert',
  'fact-pin',
  'set-enabled',
  'set-proactive-recall',
  'set-raw-slim',
  'set-raw-keep-days',
  'set-trash-days',
  'forget-raw',
  'restore-raw',
  'undo-forget',
  'cleanup-raws',
  'purge-trash',
  'export-markdown',
  'export-json',
  'export-backup',
  'import-json',
  'quick-note',
  'revert-activity',
]

/**
 * Load the browser half the way the harness does, without a DOM.
 *
 * `options.timeout` captures scheduled timers instead of running them, so a
 * test decides when a debounce or a toast countdown happens.
 */
function loadClient(ReactOverride, options) {
  const source = readFileSync(clientPath, 'utf8')
  let loaded
  const window = Object.assign(
    { __ModuleLoader__: { load(definition) { loaded = definition } } },
    (options && options.window) || {},
  )
  const doc = (options && options.document) || {
    getElementById() { return null },
    createElement() { return { style: {}, setAttribute() {}, remove() {}, textContent: '' } },
    head: { appendChild() {} },
  }
  const React = ReactOverride || { createElement() { return {} }, useState() {}, useEffect() {}, useRef() {} }
  const requireStub = (name) => {
    if (name === 'react') return React
    throw new Error('unexpected require: ' + name)
  }
  const schedule = (options && options.timeout) || ((fn, ms) => setTimeout(fn, ms))
  new Function('window', 'document', 'fetch', 'setTimeout', source)(window, doc, (input, init) => globalThis.fetch(input, init), schedule)
  assert.ok(loaded, 'the module loader received a definition')
  const plugin = loaded.factory(requireStub)
  return { plugin, definition: loaded }
}

/** A tiny DOM facade: enough nodes/focus/selector matching for the focus helpers. */
function createFakeDocument() {
  const doc = {
    activeElement: null,
    _byId: {},
    head: { appendChild(node) { if (node && node.id) doc._byId[node.id] = node } },
    body: { appendChild() {}, removeChild() {} },
    getElementById(id) { return doc._byId[id] || null },
    createElement(type) { return createFakeElement(doc, type, {}) },
    querySelectorAll() { return [] },
    querySelector() { return null },
  }
  return doc
}

function flattenChildren(value, out) {
  out = out || []
  if (Array.isArray(value)) value.forEach((child) => flattenChildren(child, out))
  else if (value !== null && value !== undefined && value !== false && value !== true) out.push(value)
  return out
}

function matchOneFakeSelector(el, selector) {
  let s = selector
  const tag = /^([a-zA-Z][\w-]*)/.exec(s)
  if (tag) {
    if (String(el.type).toLowerCase() !== tag[1].toLowerCase()) return false
    s = s.slice(tag[0].length)
  }
  while (s.length > 0) {
    if (s.charAt(0) === '.') {
      const m = /^\.([\w-]+)/.exec(s)
      if (!m) return false
      if (String(el.className || '').split(/\s+/).indexOf(m[1]) < 0) return false
      s = s.slice(m[0].length)
    } else if (s.charAt(0) === '[') {
      const m = /^\[([\w-]+)(?:="([^"]*)")?\]/.exec(s)
      if (!m) return false
      const value = el.getAttribute(m[1])
      if (m[2] === undefined) { if (value === null || value === undefined) return false }
      else if (String(value) !== m[2]) return false
      s = s.slice(m[0].length)
    } else if (s.indexOf(':not(') === 0) {
      const m = /^:not\(([^)]*)\)/.exec(s)
      if (!m) return false
      if (matchOneFakeSelector(el, m[1])) return false
      s = s.slice(m[0].length)
    } else {
      return false
    }
  }
  return true
}

function matchesFakeSelector(el, selector) {
  return String(selector || '').split(',').some((part) => matchOneFakeSelector(el, part.trim()))
}

function descendantsOf(el, out, seen) {
  out = out || []
  seen = seen || new Set()
  for (const child of el.childNodes) {
    if (seen.has(child)) continue
    seen.add(child)
    out.push(child)
    descendantsOf(child, out, seen)
  }
  return out
}

function createFakeElement(doc, type, props) {
  const el = {
    type,
    props: props || {},
    parentNode: null,
    childNodes: [],
    style: {},
    scrollHeight: 0,
    offsetWidth: 1,
    offsetHeight: 1,
    textContent: '',
    focus() { doc.activeElement = el; return el },
    getAttribute(name) {
      if (name === 'disabled') return props.disabled === true ? '' : null
      if (name === 'tabindex') return props.tabIndex === undefined || props.tabIndex === null ? null : String(props.tabIndex)
      if (name === 'class') return typeof props.className === 'string' ? props.className : null
      if (name === 'id') return typeof props.id === 'string' ? props.id : null
      if (name === 'role') return props.role === undefined || props.role === null ? null : String(props.role)
      if (name === 'href') return props.href === undefined || props.href === null ? null : String(props.href)
      const value = props[name]
      return value === undefined || value === null || value === false ? null : String(value)
    },
    setAttribute(name, value) { props[name] = value },
    removeAttribute(name) { delete props[name] },
    contains(node) {
      let walk = node
      while (walk) { if (walk === el) return true; walk = walk.parentNode }
      return false
    },
    closest(selector) {
      let walk = el
      while (walk) { if (matchesFakeSelector(walk, selector)) return walk; walk = walk.parentNode }
      return null
    },
    querySelectorAll(selector) { return descendantsOf(el).filter((node) => matchesFakeSelector(node, selector)) },
    querySelector(selector) { return el.querySelectorAll(selector)[0] || null },
    appendChild(node) { if (node) { node.parentNode = el; el.childNodes.push(node) } },
    remove() { if (el.parentNode) el.parentNode.childNodes = el.parentNode.childNodes.filter((node) => node !== el); el.parentNode = null },
    addEventListener() {},
    removeEventListener() {},
    click() { if (typeof props.onClick === 'function') props.onClick({ currentTarget: el, target: el, preventDefault() {}, stopPropagation() {} }) },
  }
  Object.defineProperty(el, 'className', { get() { return typeof props.className === 'string' ? props.className : '' } })
  Object.defineProperty(el, 'id', { get() { return typeof props.id === 'string' ? props.id : '' } })
  Object.defineProperty(el, 'disabled', { get() { return props.disabled === true } })
  Object.defineProperty(el, 'isConnected', { get() { return true } })
  if (el.id) doc._byId[el.id] = el
  return el
}

/** A small synchronous React reconciler: supports nested function components, memo, useMemo, useCallback, and per-instance hooks. */
function createMiniReact() {
  const doc = createFakeDocument()
  const instances = new Map()
  let active = null
  let pending = []
  let dirty = false
  let unmounted = false

  const getInstance = (path, comp) => {
    let inst = instances.get(path)
    if (!inst || inst.comp !== comp) {
      if (inst) {
        inst.cleanups.forEach((fn) => { if (typeof fn === 'function') { try { fn() } catch {} } })
      }
      inst = { comp, states: [], refs: [], deps: [], cleanups: [], memos: [], cursor: 0 }
      instances.set(path, inst)
    }
    return inst
  }

  const runCleanup = (inst, index) => {
    const fn = inst.cleanups[index]
    if (typeof fn !== 'function') return
    inst.cleanups[index] = undefined
    try { fn() } catch { /* a cleanup must not break the probe */ }
  }

  const React = {
    createElement(type, props) {
      const children = Array.prototype.slice.call(arguments, 2)
      const next = Object.assign({}, props || {})
      if (children.length > 0) next.children = children
      return { type, props: next }
    },
    memo(Comp) { return Comp },
    useState(initial) {
      const inst = active
      const index = inst.cursor++
      if (!(index in inst.states)) inst.states[index] = typeof initial === 'function' ? initial() : initial
      return [inst.states[index], (value) => {
        inst.states[index] = typeof value === 'function' ? value(inst.states[index]) : value
        dirty = true
      }]
    },
    useEffect(fn, list) {
      const inst = active
      const index = inst.cursor++
      const key = list === undefined ? null : JSON.stringify(list)
      if (inst.deps[index] !== key) { inst.deps[index] = key; pending.push({ inst, index, fn }) }
    },
    useRef(initial) {
      const inst = active
      const index = inst.cursor++
      if (!(index in inst.refs)) inst.refs[index] = { current: initial }
      return inst.refs[index]
    },
    useMemo(fn, list) {
      const inst = active
      const index = inst.cursor++
      const prev = inst.memos[index]
      const same = prev && Array.isArray(list) && Array.isArray(prev.list) &&
        list.length === prev.list.length && list.every((v, i) => Object.is(v, prev.list[i]))
      if (same) return prev.value
      const value = fn()
      inst.memos[index] = { list: Array.isArray(list) ? list.slice() : null, value }
      return value
    },
    useCallback(fn, list) {
      return React.useMemo(() => fn, list)
    },
  }

  function expand(node, path, seen) {
    if (node === null || node === undefined || typeof node !== 'object') return node
    if (Array.isArray(node)) return node.map((child, idx) => expand(child, path + '[' + idx + ']', seen))
    if (typeof node.type === 'function') {
      const keyPart = node.props && node.props.key !== undefined ? String(node.props.key) : '0'
      const compPath = path + '/' + (node.type.name || 'fn') + '#' + keyPart
      seen.add(compPath)
      const inst = getInstance(compPath, node.type)
      inst.cursor = 0
      const prev = active
      active = inst
      let rendered
      try { rendered = node.type(node.props || {}) } finally { active = prev }
      return expand(rendered, compPath, seen)
    }
    if (typeof node.type === 'string') {
      const props = node.props || {}
      const expandedKids = props.children ? expand(props.children, path + '/' + node.type, seen) : undefined
      const outProps = expandedKids !== undefined ? Object.assign({}, props, { children: expandedKids }) : props
      const dom = createFakeElement(doc, node.type, outProps)
      for (const child of flattenChildren(expandedKids)) {
        if (child && typeof child === 'object' && child.dom) { child.dom.parentNode = dom; dom.childNodes.push(child.dom) }
      }
      if (typeof outProps.ref === 'function') outProps.ref(dom)
      else if (outProps.ref && typeof outProps.ref === 'object') outProps.ref.current = dom
      return { type: node.type, props: outProps, dom }
    }
    return node
  }

  async function render(Component, props) {
    if (unmounted) throw new Error('render after unmount')
    let tree = null
    for (let pass = 0; pass < 30; pass += 1) {
      dirty = false
      pending = []
      const seen = new Set()
      tree = expand({ type: Component, props: props || {} }, 'root', seen)
      for (const [path, inst] of [...instances.entries()]) {
        if (!seen.has(path)) {
          inst.cleanups.forEach((fn, idx) => runCleanup(inst, idx))
          instances.delete(path)
        }
      }
      const effects = pending
      pending = []
      for (const effect of effects) {
        runCleanup(effect.inst, effect.index)
        try {
          const cleanup = effect.fn()
          if (typeof cleanup === 'function') effect.inst.cleanups[effect.index] = cleanup
        } catch { /* ignored for the render probe */ }
      }
      await new Promise((resolve) => setTimeout(resolve, 0))
      await new Promise((resolve) => setTimeout(resolve, 0))
      if (!dirty) return tree
    }
    return tree
  }

  function unmount() {
    unmounted = true
    for (const inst of instances.values()) {
      inst.cleanups.forEach((fn, idx) => runCleanup(inst, idx))
    }
    instances.clear()
  }
  return { React, render, unmount, document: doc }
}

function toHtml(node) {
  if (node === null || node === undefined || node === false || node === true) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(toHtml).join('')
  if (typeof node === 'object' && node.type) {
    const props = node.props || {}
    const cls = typeof props.className === 'string' ? ' class="' + props.className + '"' : ''
    const checked = typeof props['aria-checked'] === 'string' ? ' aria-checked="' + props['aria-checked'] + '"' : ''
    const kids = (props.children || []).map(toHtml).join('')
    return '<' + node.type + cls + checked + '>' + kids + '</' + node.type + '>'
  }
  // An object that is neither a primitive nor a vdom node must never reach the
  // tree: real React throws "Objects are not valid as a React child".
  let shown
  try { shown = JSON.stringify(node) } catch { shown = String(node) }
  throw new Error('toHtml: refusing a child that is neither a primitive nor a vdom node: ' + shown)
}

function textOf(node) { return toHtml(node).replace(/<[^>]*>/g, '') }

function findAll(node, pred, state) {
  const context = state || { out: [], seen: new Set() }
  if (node === null || node === undefined || typeof node !== 'object') return context.out
  if (context.seen.has(node)) return context.out
  context.seen.add(node)
  if (Array.isArray(node)) { node.forEach((child) => findAll(child, pred, context)); return context.out }
  if (node.type) {
    if (pred(node)) context.out.push(node)
    findAll(node.props && node.props.children, pred, context)
  }
  return context.out
}

function tOf(plugin) {
  return (key, params) => {
    const template = plugin.i18n.zh[key]
    if (template === undefined) return key
    if (params === undefined) return template
    return template.replace(/\{(\w+)\}/g, (whole, name) => (name in params ? String(params[name]) : whole))
  }
}

const NOW = 1_700_000_000_000

/** A payload shaped like the panel route's GET answer. */
function fullState(overrides) {
  const muse = {
    dataDir: '/home/user/.dsh/mind',
    budgets: { globalMemory: 3000, workspaceMemory: 2000 },
    soul: { exists: true, path: '/home/user/.dsh/mind/SOUL.md', content: '# 核心原则\n先给结论。\n', updatedAt: NOW - 3000 },
    identity: { exists: true, path: '/home/user/.dsh/mind/IDENTITY.md', content: '# IDENTITY\n- **Name**: 明日香\n', updatedAt: NOW - 2000, card: { name: '明日香', callUser: '你' } },
    globalMemory: { exists: true, path: '/home/user/.dsh/mind/MEMORY.md', content: '# 全体记忆\n喜欢极简。\n- 详见：[topics/部署规范.md](topics/部署规范.md)\n', updatedAt: NOW - 1000 },
    globalTopics: [
      { topic: '部署规范', path: '/home/user/.dsh/mind/topics/部署规范.md', updatedAt: NOW - 800, chars: 24 },
    ],
    workspaceMemory: {
      exists: true,
      path: '/home/user/.dsh/mind/workspaces/demo-abc/MEMORY.md',
      scopeKey: 'demo-abc',
      workspaceName: 'demo',
      content: '# 本项目记忆\n用 node --test。\n',
      template: '',
      updatedAt: NOW - 500,
      active: true,
      readonly: false,
      topics: [],
    },
    workspaces: [
      {
        scopeKey: 'demo-abc',
        workspaceName: 'demo',
        path: '/home/user/.dsh/mind/workspaces/demo-abc/MEMORY.md',
        updatedAt: NOW - 500,
        content: '# 本项目记忆\n用 node --test。\n',
        template: '',
        exists: true,
        active: true,
        topics: [
          { topic: '踩坑记录', path: '/home/user/.dsh/mind/workspaces/demo-abc/topics/踩坑记录.md', updatedAt: NOW - 400, chars: 18 },
        ],
      },
      {
        scopeKey: 'empty-xyz',
        workspaceName: 'empty',
        path: '/home/user/.dsh/mind/workspaces/empty-xyz/MEMORY.md',
        updatedAt: NOW - 900,
        content: '',
        template: '',
        exists: true,
        active: false,
        topics: [],
      },
    ],
    legacyProjectSoul: null,
    activity: [
      {
        id: 3,
        ts: Date.now() - 30_000,
        actor: 'model',
        kind: 'doc_write',
        title: '记住目标统一用中文',
        subtitle: '局部替换',
        target: 'global-memory',
        reverted: false,
        detail: {
          mode: 'replace',
          file: 'MEMORY.md',
          scopeKey: '',
          section: '',
          oldText: '喜欢简洁。',
          newText: '喜欢极简。',
          appendText: '',
          charCount: 12,
          prevCharCount: 12,
          truncatedInPrompt: false,
        },
      },
      {
        id: 2,
        ts: NOW - 90_000,
        actor: 'model',
        kind: 'search',
        title: '检索原话「下拉菜单」',
        subtitle: '命中 1 条 · 最近 7 天',
        target: '',
        reverted: false,
        detail: {
          query: '下拉菜单',
          scope: 'auto',
          days: 7,
          hits: 1,
          rows: [{ id: 'r1', role: 'user', text: '把下拉菜单宽度固定成 240px', date: '2026-12-08' }],
        },
      },
      {
        id: 1,
        ts: NOW - 200_000,
        actor: 'guard',
        kind: 'secret_blocked',
        title: '拦截了敏感密钥',
        subtitle: 'OpenAI 密钥',
        target: 'global-memory',
        reverted: false,
        detail: { target: 'global-memory', rule: 'OpenAI 密钥' },
      },
      {
        id: 4,
        ts: NOW - 400_000,
        actor: 'user',
        kind: 'quick_note',
        title: '速记：用 pnpm test',
        subtitle: '本项目记忆',
        target: 'ws:demo-abc',
        reverted: true,
        detail: {
          mode: 'append',
          file: 'MEMORY.md',
          scopeKey: 'demo-abc',
          section: '',
          oldText: '',
          newText: '',
          appendText: '- 用 pnpm test',
          charCount: 20,
          prevCharCount: 6,
          truncatedInPrompt: false,
        },
      },
    ],
  }
  return Object.assign({
    ok: true,
    enabled: true,
    settings: { enabled: true, rawSlim: true, rawKeepDays: 7, trashDays: 30 },
    muse,
    vector: { state: 'ready' },
    status: {
      vector: 'on',
      db: 'ok',
      tools: { live: true, okCount: 5, total: 5, globalError: null, failures: {} },
    },
    stats: { total: 2, raws: 2, trash: 0 },
    engine: { raws: 12, embeddedRaws: 12, chunks: 18, digests: 4, activeFacts: 5, supersededFacts: 2, totalFacts: 7, nodes: 9, edges: 14, topics: 2 },
    identity: { persona: '', card: { name: '明日香' } },
  }, overrides || {})
}

function rawRow(overrides) {
  return Object.assign({
    id: 'r1',
    text: '请帮我把下拉菜单的宽度固定成 240px',
    role: 'user',
    ts: NOW - 60_000,
    deletedAt: null,
    scopeKind: 'person',
    scopeKey: 'person',
    refCount: 0,
    citingTexts: [],
    trace: null,
  }, overrides || {})
}

/** A payload shaped like the panel route's 原话 page answer. */
function rawPage(overrides) {
  const rows = [rawRow(), rawRow({ id: 'r2', role: 'assistant', text: '已将下拉菜单宽度固定为 240px。', ts: NOW - 30_000 })]
  return Object.assign({
    ok: true,
    rows,
    raws: rows,
    total: rows.length,
    limit: 50,
    offset: 0,
    hasMore: false,
    counts: { user: 1, all: 2, deleted: 0 },
    cleanup: [],
  }, overrides || {})
}

function trashPage() {
  const rows = [rawRow({ id: 'r3', text: '已经删掉的一句话', deletedAt: NOW - 10_000 })]
  return rawPage({ rows, raws: rows, total: 1, counts: { user: 1, all: 2, deleted: 1 } })
}

/** What the panel route answers for each of the seventeen operations. */
function postAnswer(body) {
  const op = body && body.op
  const settings = { enabled: true, rawSlim: true, rawKeepDays: 7, trashDays: 30 }
  switch (op) {
    case 'muse-save': return { ok: true, muse: fullState().muse }
    case 'muse-delete': return { ok: true, deleted: true, muse: fullState().muse }
    case 'topic-save': return { ok: true, topic: { scope: body.scope || 'global', scopeKey: body.scopeKey || '', topic: body.topic, content: body.content, updatedAt: NOW, chars: String(body.content || '').length }, muse: fullState().muse }
    case 'topic-delete': return { ok: true, deleted: true, muse: fullState().muse }
    case 'consolidate': return {
      ok: true,
      report: {
        dryRun: body.dryRun === true,
        deduplicated: 2,
        shardedTopics: ['部署规范'],
        retiredPreview: [{ label: 'MEMORY.md', section: '工具', oldLine: '- 测试：jest', keptLine: '- 测试：node --test' }],
        shardPreviews: [{ slug: '部署规范', heading: '部署规范', chars: 420 }],
        factsSynced: 3,
        global: { charsBefore: 3200, charsAfter: 2100 },
        workspaces: [],
      },
      muse: fullState().muse,
    }
    case 'fact-upsert': return {
      ok: true,
      result: { id: 'f_new', supersededId: 'f_old', unchanged: false },
      history: [
        { id: 'f_old', scopeKind: body.scopeKind || 'person', scopeKey: body.scopeKey || 'person', subject: body.subject, predicate: body.predicate, object: 'PostgreSQL', validFrom: NOW - 86_400_000, validTo: NOW, active: false, pinned: false, sourceRawIds: ['r1'] },
        { id: 'f_new', scopeKind: body.scopeKind || 'person', scopeKey: body.scopeKey || 'person', subject: body.subject, predicate: body.predicate, object: body.object, validFrom: NOW, validTo: null, active: true, pinned: Boolean(body.pinned), sourceRawIds: ['r1'] },
      ],
    }
    case 'fact-pin': return { ok: true, fact: { id: body.id, pinned: Boolean(body.pinned) } }
    case 'set-enabled': return { ok: true, enabled: body.enabled, settings: Object.assign({}, settings, { enabled: body.enabled }) }
    case 'set-proactive-recall': return { ok: true, settings: Object.assign({}, settings, { proactiveRecall: body.proactiveRecall }) }
    case 'set-raw-slim': return { ok: true, settings: Object.assign({}, settings, { rawSlim: body.rawSlim }) }
    case 'set-raw-keep-days': return { ok: true, settings: Object.assign({}, settings, { rawKeepDays: body.rawKeepDays }), cleaned: { counts: { softDeleted: 2 } } }
    case 'set-trash-days': return { ok: true, settings: Object.assign({}, settings, { trashDays: body.trashDays }), purged: 0 }
    case 'forget-raw': return { ok: true, handle: 'undo-1', undo: { handle: 'undo-1' }, raw: rawPage() }
    case 'restore-raw': return { ok: true, raw: rawPage() }
    case 'undo-forget': return { ok: true, undo: { at: NOW, memoryId: null, restored: { memory: false, raws: ['r1'] }, already: { memory: false, raws: [] }, failed: [], complete: true } }
    case 'cleanup-raws': return { ok: true, removed: 3, noiseRemoved: 1, expiredRemoved: 2, raw: rawPage() }
    case 'purge-trash': return { ok: true, purged: 2, raw: trashPage() }
    case 'export-markdown': return { ok: true, filename: 'dsh-mind-export.md', markdown: '# 备份\n' }
    case 'export-json': return { ok: true, filename: 'dsh-mind-export.json', export: { raws: [] } }
    case 'import-json': return { ok: true, imported: { identity: true, soul: true, globalMemory: true, workspaces: 1 }, muse: fullState().muse }
    case 'quick-note': return { ok: true, muse: fullState().muse }
    case 'revert-activity': return { ok: true, muse: fullState().muse }
    default: return { ok: false, error: '不支持的操作：' + String(op) }
  }
}

/** `export-backup` streams the database instead of answering JSON. */
function backupResponse(overrides) {
  return Object.assign({
    ok: true,
    status: 200,
    headers: { get: (name) => (String(name).toLowerCase() === 'content-type' ? 'application/octet-stream' : null) },
    blob: async () => new Blob([new Uint8Array([83, 81, 76, 105, 116, 101])], { type: 'application/octet-stream' }),
    json: async () => ({ ok: false, error: 'not json' }),
  }, overrides || {})
}

/**
 * Mount the panel against the fake route.
 *
 * `options.get` replaces the GET answer; every POST is recorded in `calls`.
 */
async function mount(options) {
  const opts = options || {}
  const mini = createMiniReact()
  const timers = []
  const { plugin } = loadClient(mini.React, {
    document: mini.document,
    window: opts.window,
    timeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length },
  })
  const calls = []
  globalThis.fetch = async (input, init) => {
    const url = String(input)
    const body = init && init.body ? JSON.parse(init.body) : null
    calls.push({ url, body })
    if (body !== null && body.op === 'export-backup') return opts.backup ? opts.backup() : backupResponse()
    if (body !== null) return { ok: true, json: async () => (opts.post ? opts.post(body) : postAnswer(body)) }
    if (opts.get) return { json: async () => opts.get(url) }
    if (url.indexOf('view=topic') >= 0) return { json: async () => ({ ok: true, scope: 'global', topic: '部署规范', exists: true, content: '# 部署规范\n\n- 先跑检查脚本\n', updatedAt: NOW - 800, chars: 20 }) }
    if (url.indexOf('view=timeline') >= 0) return {
      json: async () => ({
        ok: true,
        rows: [
          { id: 'f_2', scopeKind: 'project', scopeKey: 'demo-abc', subject: '存储架构', predicate: '数据库', object: 'SQLite WAL', validFrom: NOW - 1000, validTo: null, active: true, pinned: true, versionCount: 2, sourceRawIds: ['r1'] },
        ],
        total: 1,
        counts: { active: 1, superseded: 1, all: 2 },
        hasMore: false,
      }),
    }
    if (url.indexOf('view=fact-history') >= 0) return {
      json: async () => ({
        ok: true,
        history: [
          { id: 'f_1', scopeKind: 'project', scopeKey: 'demo-abc', subject: '存储架构', predicate: '数据库', object: 'PostgreSQL', validFrom: NOW - 86_400_000, validTo: NOW - 1000, active: false, pinned: false, sourceRawIds: ['r1'] },
          { id: 'f_2', scopeKind: 'project', scopeKey: 'demo-abc', subject: '存储架构', predicate: '数据库', object: 'SQLite WAL', validFrom: NOW - 1000, validTo: null, active: true, pinned: true, sourceRawIds: ['r1'] },
        ],
        entities: [{ name: 'SQLite', normName: 'sqlite', kind: 'tech', degree: 3 }],
        neighbors: [{ name: 'src/db.js', normName: 'src/db.js', kind: 'file', relation: 'fixes' }],
        sourceRaws: [rawRow()],
      }),
    }
    if (url.indexOf('view=digests') >= 0) return {
      json: async () => ({
        ok: true,
        rows: [{ id: 'd_1', ts: NOW - 1200, summary: '修改了 src/db.js，解决 SQLITE_BUSY', entities: ['src/db.js', 'SQLITE_BUSY'] }],
        total: 1,
        hasMore: false,
      }),
    }
    if (url.indexOf('raws=1') >= 0) return { json: async () => (url.indexOf('role=deleted') >= 0 ? trashPage() : rawPage()) }
    return { json: async () => fullState() }
  }
  const props = { t: tOf(plugin) }
  const tree = await mini.render(plugin.panel, props)
  return { mini, plugin, props, calls, timers, tree }
}

async function flush() {
  for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

/**
 * Mount only the right-sidebar inspector on its own React instance, so its hook
 * slots never collide with the workbench panel's.
 */
async function mountSidebar(options) {
  const opts = options || {}
  const mini = createMiniReact()
  const { plugin } = loadClient(mini.React, { document: mini.document, window: opts.window })
  const calls = []
  globalThis.fetch = async (input, init) => {
    const url = String(input)
    const body = init && init.body ? JSON.parse(init.body) : null
    calls.push({ url, body })
    if (body !== null) return { json: async () => (opts.post ? opts.post(body) : postAnswer(body)) }
    return { json: async () => (opts.get ? opts.get(url) : fullState()) }
  }
  const props = { t: tOf(plugin), sessionId: 's1' }
  const tree = await mini.render(plugin.rightTab, props)
  return { mini, plugin, props, calls, tree }
}

async function rerenderSidebar(session) {
  await flush()
  session.tree = await session.mini.render(session.plugin.rightTab, session.props)
  await flush()
  session.tree = await session.mini.render(session.plugin.rightTab, session.props)
  return session.tree
}

async function rerender(session) {
  await flush()
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  await flush()
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  return session.tree
}

function click(node) {
  assert.ok(node, 'the control exists')
  assert.notEqual(node.props.disabled, true, 'the control is enabled')
  node.props.onClick({ preventDefault() {}, stopPropagation() {}, target: node, currentTarget: node })
}

function byText(tree, text, filter) {
  return findAll(tree, (node) => node.type === 'button' && textOf(node).indexOf(text) >= 0 && (!filter || filter(node)))[0]
}

function byClass(tree, className) {
  return findAll(tree, (node) => typeof node.props.className === 'string' && node.props.className.split(/\s+/).indexOf(className) >= 0)[0]
}

function opsOf(calls) {
  return calls.filter((call) => call.body !== null).map((call) => call.body.op)
}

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
  assert.match(rawsGet.url, /role=user/)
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
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  assert.match(toHtml(session.tree), /soul-raws-confirm/, 'deleting a quote warns first')
  assert.equal(opsOf(session.calls).indexOf('forget-raw') < 0, true, 'nothing is deleted before the confirmation')
  click(byText(session.tree, t('raw_delete'), (node) => typeof node.props.className === 'string' && node.props.className.indexOf('danger') >= 0))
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

test('quote search defaults to exact hits and keeps semantic matches in a separate switchable group', async () => {
  const literalRow = {
    id: 'r_literal', text: '很长很长但真正的词在末尾：下拉菜单', snippet: '真正的词在末尾：下拉菜单',
    role: 'user', ts: NOW - 1000, scopeKind: 'person', scopeKey: 'person', matchKind: 'keyword',
  }
  const semanticRow = {
    id: 'r_related', text: '字面上没有那个词，但意思相近', snippet: '意思相近的相关原话',
    role: 'user', ts: NOW - 2000, scopeKind: 'person', scopeKey: 'person', matchKind: 'semantic', related: true,
  }
  const page = (rows) => ({
    ok: true, rows, raws: rows, total: rows.length, hasMore: false, approximateTotal: true,
    counts: { user: 2, all: 2, retired: 0, deleted: 0 },
  })
  const session = await mount({
    get: (url) => {
      if (url.indexOf('semanticOnly=1') >= 0) return Object.assign(page([semanticRow]), { hasMore: true })
      if (url.indexOf('raws=1') >= 0 && url.indexOf('q=') >= 0) {
        if (url.indexOf('semantic=0') < 0) return { ok: false, error: 'literal request must opt out of embedding' }
        return page([literalRow])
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

  const literalIndex = session.calls.findIndex((call) => call.url.indexOf('semantic=0') >= 0)
  const relatedIndex = session.calls.findIndex((call) => call.url.indexOf('semanticOnly=1') >= 0)
  assert.ok(literalIndex >= 0 && relatedIndex > literalIndex, 'literal results are requested before semantic supplementation')
  const snippets = findAll(session.tree, (node) => node.props && node.props.className === 'soul-raws-snippet')
  assert.ok(snippets.some((node) => textOf(node).indexOf('真正的词在末尾') >= 0), 'the list shows the match-centered snippet')
  const html = toHtml(session.tree)
  assert.equal(html.indexOf('意思相近的相关原话'), -1, 'semantic matches stay out of the default exact view')
  assert.match(html, new RegExp(t('mind_raw_scope_exact')))
  assert.match(html, new RegExp(t('mind_raw_scope_related')))
  const scopeTab = (label) => byText(session.tree, label, (node) =>
    node.props.role === 'tab' && String(node.props.className || '').indexOf('soul-seg-btn') >= 0)
  const exactTab = scopeTab(t('mind_raw_scope_exact'))
  assert.equal(exactTab.props['aria-selected'], 'true', 'exact matches are selected by default')

  click(scopeTab(t('mind_raw_scope_related')))
  session.tree = await rerender(session)
  assert.match(toHtml(session.tree), /意思相近的相关原话/)
  assert.match(toHtml(session.tree), new RegExp(t('mind_raw_match_semantic')))
  click(findAll(session.tree, (node) => node.type === 'button' && textOf(node).indexOf('意思相近的相关原话') >= 0)[0])
  session.tree = await rerender(session)
  assert.match(textOf(session.tree), /字面上没有那个词，但意思相近/, 'the selected semantic row is open')
  click(byClass(session.tree, 'soul-raws-more'))
  session.tree = await rerender(session)
  assert.ok(session.calls.some((call) => call.url.indexOf('limit=100') >= 0))
  assert.match(textOf(session.tree), /字面上没有那个词，但意思相近/, 'load-more keeps the selected semantic row anchored')

  click(scopeTab(t('mind_raw_scope_all')))
  session.tree = await rerender(session)
  const allHtml = toHtml(session.tree)
  assert.match(allHtml, /真正的词在末尾/)
  assert.match(allHtml, /意思相近的相关原话/)
  assert.match(allHtml, /soul-raws-section/, 'the combined view separates semantic matches with a section header')

  click(scopeTab(t('mind_raw_scope_exact')))
  session.tree = await rerender(session)
  assert.equal(toHtml(session.tree).indexOf('意思相近的相关原话'), -1, 'switching back keeps exact-only results')
})

test('exact-only search offers a direct switch when semantic matches exist but no literal hit does', async () => {
  const semanticRow = {
    id: 'r_related_only', text: '意思相近但没有字面命中', snippet: '意思相近的相关原话',
    role: 'user', ts: NOW - 2000, scopeKind: 'person', scopeKey: 'person', matchKind: 'semantic', related: true,
  }
  const page = (rows) => ({
    ok: true, rows, raws: rows, total: rows.length, hasMore: false, approximateTotal: true,
    counts: { user: 1, all: 1, retired: 0, deleted: 0 },
  })
  const session = await mount({
    get: (url) => {
      if (url.indexOf('semanticOnly=1') >= 0) return page([semanticRow])
      if (url.indexOf('raws=1') >= 0 && url.indexOf('q=') >= 0) return page([])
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
  assert.match(html, new RegExp(t('mind_raw_scope_exact_empty')))
  assert.equal(html.indexOf('意思相近的相关原话'), -1, 'semantic results remain behind the explicit switch')
  click(byText(session.tree, t('mind_raw_show_related', { 0: 1 })))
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

test('the recycle bin restores one quote and empties only after its own confirmation', async () => {
  const session = await mount()
  const t = session.props.t
  click(byText(session.tree, t('muse_tab_raws'), (node) => node.props.role === 'tab'))
  session.tree = await rerender(session)
  click(byText(session.tree, t('mind_raw_filter_trash')))
  session.tree = await rerender(session)
  assert.ok(session.calls.some((call) => call.body === null && call.url.indexOf('role=deleted') >= 0), 'the bin reads deleted quotes')
  assert.match(toHtml(session.tree), /已经删掉的一句话/)

  click(byText(session.tree, t('raw_restore')))
  session.tree = await rerender(session)
  const restore = session.calls.find((call) => call.body && call.body.op === 'restore-raw')
  assert.equal(restore.body.id, 'r3')

  click(byText(session.tree, t('purge_trash')))
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  assert.equal(opsOf(session.calls).indexOf('purge-trash') < 0, true, 'emptying the bin needs its confirmation')
  click(byText(session.tree, t('trash_clear_btn')))
  session.tree = await rerender(session)
  assert.ok(opsOf(session.calls).indexOf('purge-trash') >= 0)
})

test('quote cleanup asks first, then posts cleanup-raws and explains restore availability', async () => {
  const session = await mount()
  const t = session.props.t
  click(byText(session.tree, t('muse_tab_raws'), (node) => node.props.role === 'tab'))
  session.tree = await rerender(session)
  click(byText(session.tree, t('raw_cleanup_action')))
  session.tree = await rerender(session)
  assert.equal(session.calls.some((call) => call.body && call.body.op === 'cleanup-raws'), false, 'opening the confirmation does not clean anything')
  assert.match(toHtml(session.tree), /soul-raws-confirm/)
  click(byText(session.tree, t('raw_cleanup_confirm_action')))
  session.tree = await rerender(session)
  assert.ok(session.calls.some((call) => call.body && call.body.op === 'cleanup-raws'), 'confirmation posts cleanup-raws')
  assert.match(textOf(session.tree), /可在「已删除」里恢复/)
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
  const html = toHtml(session.tree)
  assert.match(html, /soul-wb-settings/)
  // Only controls the route still honours are offered.
  for (const gone of ['soul-evo', '自动反思', '抽取', '信任']) {
    assert.equal(html.indexOf(gone) < 0, true, 'no ' + gone + ' control survives')
  }

  const switches = findAll(session.tree, (node) => node.type === 'button' && node.props.role === 'switch')
  assert.equal(switches.length, 4, 'memory switch, proactive recall, idle maintenance, and quote slimming')
  click(switches[0])
  await rerender(session)
  assert.deepEqual(session.calls.find((call) => call.body && call.body.op === 'set-enabled').body, { op: 'set-enabled', enabled: false })
  click(switches[1])
  await rerender(session)
  assert.deepEqual(session.calls.find((call) => call.body && call.body.op === 'set-proactive-recall').body, { op: 'set-proactive-recall', proactiveRecall: false })
  assert.match(toHtml(session.tree), /原话 12 · 分块 18 · 专题 2 · 现行事实 5 · 图谱 9\/14/, 'engine overview renders')

  const keepInput = findAll(session.tree, (node) => node.type === 'input' && node.props.type === 'number')[0]
  keepInput.props.onChange({ target: { value: '14' } })
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  const saves = findAll(session.tree, (node) => node.type === 'button' && textOf(node) === t('save'))
  click(saves[0])
  await rerender(session)
  assert.equal(session.calls.find((call) => call.body && call.body.op === 'set-ai-slim-days').body.aiSlimDays, 14)

  const trashInput = findAll(session.tree, (node) => node.type === 'input' && node.props.type === 'number')[1]
  trashInput.props.onChange({ target: { value: '60' } })
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  click(findAll(session.tree, (node) => node.type === 'button' && textOf(node) === t('save'))[1])
  await rerender(session)
  assert.equal(session.calls.find((call) => call.body && call.body.op === 'set-trash-days').body.trashDays, 60)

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
  const switches = findAll(session.tree, (node) => node.type === 'button' && node.props.role === 'switch')
  assert.equal(switches.length, 4)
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
  assert.ok(opsOf(session.calls).indexOf('set-enabled') >= 0, 'the inspector writes the same switch as the workbench')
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
  assert.equal(input.props.placeholder, t('mind_quick_placeholder'))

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
  assert.equal(call.body.target, 'global', 'the workspace capsule is locked to 全体 without an active workspace target')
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

test('importing a JSON export asks first, then posts the parsed document set', async () => {
  const session = await mount()
  const t = session.props.t
  click(byText(session.tree, t('muse_tab_settings'), (node) => node.props.role === 'tab'))
  session.tree = await session.mini.render(session.plugin.panel, session.props)

  const picker = findAll(session.tree, (node) => node.type === 'input' && node.props.type === 'file')[0]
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

  const dialog = byClass(session.tree, 'soul-modal')
  assert.ok(dialog, 'importing never writes before the confirmation')
  assert.match(textOf(dialog), new RegExp(t('mind_import_confirm').slice(0, 8)))
  assert.equal(opsOf(session.calls).indexOf('import-json') < 0, true, 'nothing is imported before the confirmation')

  click(findAll(dialog, (node) => node.type === 'button' && node.props.className === 'soul-btn right danger')[0])
  session.tree = await rerender(session)
  const call = session.calls.find((entry) => entry.body && entry.body.op === 'import-json')
  assert.ok(call, 'the confirmation imports the file')
  assert.deepEqual(call.body.data, data)
  assert.match(toHtml(session.tree), new RegExp(t('mind_import_done', { 0: 4 })))

  // A file that is not a JSON export never reaches the route.
  const callsBefore = session.calls.length
  picker.props.onChange({ target: { files: [{ text: async () => 'not json at all' }] } })
  session.tree = await rerender(session)
  assert.equal(session.calls.length, callsBefore, 'an unparseable file posts nothing')
  assert.match(toHtml(session.tree), new RegExp(t('mind_import_invalid')))
})

test('the client speaks only the seventeen panel operations and carries no legacy dsh-soul code', () => {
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
})

test('the topic rows read as sub-items: bare topic name, no hash and no .md suffix, path on hover', async () => {
  const session = await mount()
  const caret = findAll(session.tree, (n) => n.type === 'button' && typeof n.props.className === 'string' && n.props.className.indexOf('soul-wb-ws-caret') >= 0)[0]
  click(caret)
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  const rows = findAll(session.tree, (n) => n.type === 'button' && typeof n.props.className === 'string' && n.props.className.indexOf('soul-wb-nav-item topic') >= 0)
  assert.equal(rows.length, 2, 'global + workspace topic rows')
  for (const row of rows) {
    assert.equal(textOf(row).indexOf('#') < 0, true, 'no hash prefix')
    assert.equal(textOf(row).indexOf('.md') < 0, true, 'no .md suffix')
    assert.match(textOf(row), /专题分片/, 'meta row still says 专题分片')
    assert.match(String(row.props.title), /\.md$/, 'the full path sits on the title attribute')
  }
})

test('workspace topic shards start collapsed and the caret expands them', async () => {
  const session = await mount()
  const topicRows = () => findAll(session.tree, (n) => n.type === 'button' && typeof n.props.className === 'string' && n.props.className.indexOf('soul-wb-nav-item topic') >= 0)
  const carets = () => findAll(session.tree, (n) => n.type === 'button' && typeof n.props.className === 'string' && n.props.className.indexOf('soul-wb-ws-caret') >= 0)
  assert.equal(topicRows().length, 1, 'only the global shard row shows while the workspace group is collapsed')
  const caret = carets()[0]
  assert.ok(caret, 'the workspace row carries a caret')
  assert.equal(caret.props['aria-expanded'], 'false', 'the group starts collapsed')
  click(caret)
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  assert.equal(topicRows().length, 2, 'the caret expands the workspace shards')
  assert.equal(carets()[0].props['aria-expanded'], 'true', 'the caret reports the expanded state')
})

test('a group holding the open shard starts expanded and collapsing it selects the workspace MEMORY.md', async () => {
  const session = await mount()
  const carets = () => findAll(session.tree, (n) => n.type === 'button' && typeof n.props.className === 'string' && n.props.className.indexOf('soul-wb-ws-caret') >= 0)
  const shardRows = () => findAll(session.tree, (n) => n.type === 'button' && typeof n.props.className === 'string' && n.props.className.indexOf('soul-wb-nav-item topic') >= 0 && textOf(n).indexOf('踩坑记录') >= 0)
  click(carets()[0])
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  click(shardRows()[0])
  session.tree = await rerender(session)
  assert.equal(carets()[0].props['aria-expanded'], 'true', 'the group holding the open shard is expanded')
  click(carets()[0])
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
  click(carets()[0])
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  click(carets()[0])
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  assert.equal(carets()[0].props['aria-expanded'], 'false', 'the group is manually collapsed')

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
  assert.equal(carets()[0].props['aria-expanded'], 'true')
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
  assert.equal(carets.length, 1, 'only the workspace that owns shards gets a caret')
})

test('a collapsed group with an unsaved shard keeps a dirty dot on the workspace row', async () => {
  const session = await mount()
  const t = session.props.t
  const carets = () => findAll(session.tree, (n) => n.type === 'button' && typeof n.props.className === 'string' && n.props.className.indexOf('soul-wb-ws-caret') >= 0)
  const shardRows = () => findAll(session.tree, (n) => n.type === 'button' && typeof n.props.className === 'string' && n.props.className.indexOf('soul-wb-nav-item topic') >= 0 && textOf(n).indexOf('踩坑记录') >= 0)
  click(carets()[0])
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  click(shardRows()[0])
  session.tree = await rerender(session)
  click(byText(session.tree, t('mind_mode_edit')))
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  const editor = findAll(session.tree, (n) => n.type === 'textarea')[0]
  assert.ok(editor, 'the shard editor is a textarea in edit mode')
  editor.props.onChange({ target: { value: '# 踩坑记录\n改过\n' } })
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  click(carets()[0])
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
  assert.match(html, /src\/db\.js/, '1-hop graph neighbor renders')

  // Toggle pin
  click(byText(session.tree, t('mind_tl_unpin_btn')))
  session.tree = await rerender(session)
  assert.ok(session.calls.some((c) => c.body && c.body.op === 'fact-pin' && c.body.id === 'f_2' && c.body.pinned === false))
  assert.equal(fullReads(), fullReadsBefore, 'pinning a fact does not reload the whole panel')

  // Inline revise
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
  const text = textOf(off.tree)
  assert.ok(text.includes(t('mind_set_tools_off', { 0: 0, 1: 5 })), 'a missing tools service is reported')
  assert.ok(text.includes('ctx.tools.register 不可用'), 'the reason reaches the settings page')
})

test('the settings page mirrors a saved rawSlim of false, and one click turns slimming back on', async () => {
  const session = await mount({ get: () => fullState({ settings: { enabled: true, rawSlim: false, rawKeepDays: 7, trashDays: 30 } }) })
  const t = session.props.t
  click(byText(session.tree, t('muse_tab_settings'), (node) => node.props.role === 'tab'))
  session.tree = await rerender(session)

  const slim = findAll(session.tree, (node) => node.type === 'button' && node.props.role === 'switch')[3]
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

  click(byText(session.tree, t('purge_trash')))
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  const dialog = byClass(session.tree, 'soul-modal')
  assert.ok(dialog, 'a confirmation dialog opens before anything is purged')
  assert.match(textOf(dialog), new RegExp(t('trash_confirm_text')))
  assert.equal(opsOf(session.calls).indexOf('purge-trash') < 0, true, 'nothing is purged before the confirmation')

  click(findAll(dialog, (node) => node.type === 'button' && node.props.className === 'soul-btn right danger')[0])
  session.tree = await rerender(session)
  assert.ok(opsOf(session.calls).indexOf('purge-trash') >= 0, 'the confirmation empties the bin')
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
  session.tree = await rerender(session)
  const applyCall = session.calls.find((c) => c.body && c.body.op === 'consolidate' && c.body.dryRun === false)
  assert.ok(applyCall, 'apply consolidate triggered')
  assert.equal(applyCall.body.scopeKey, 'demo-abc', 'viewed workspace scopeKey is passed on confirm')
})
