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
  const listeners = {}
  const doc = {
    activeElement: null,
    _byId: {},
    head: { appendChild(node) { if (node && node.id) doc._byId[node.id] = node } },
    body: { appendChild() {}, removeChild() {} },
    getElementById(id) { return doc._byId[id] || null },
    createElement(type) { return createFakeElement(doc, type, {}) },
    querySelectorAll() { return [] },
    querySelector() { return null },
    addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn) },
    removeEventListener(type, fn) { listeners[type] = (listeners[type] || []).filter((item) => item !== fn) },
    _listeners: listeners,
    _emit(type, event) { (listeners[type] || []).slice().forEach((fn) => fn(event || {})) },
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
        revision: 'r1',
        detail: { id: 'd_1', turnRaws: [] },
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
  click(byText(session.tree, t('mind_raw_filter_retired'), (n) => n.props.role === 'tab'))
  session.tree = await rerender(session)
  assert.ok(session.calls.some((c) => c.body === null && c.url.indexOf('status=retired') >= 0), 'retired filter sends status=retired')
  assert.match(toHtml(session.tree), /旧句子已经过时/)
  click(byText(session.tree, t('raw_unretire_btn')))
  session.tree = await rerender(session)
  const unretire = session.calls.find((c) => c.body && c.body.op === 'unretire-raw')
  assert.equal(unretire.body.id, 'r9')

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
  click(byText(session.tree, t('mind_digest_scope_current')))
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
  assert.ok(textOf(session.tree).indexOf('修复') >= 0, 'graph relation is humanised')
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

test('phase3 settings: four blocks, idle switch, AI slim days, health cleanup/repair, reminders bar', async () => {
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
      if (body.op === 'maintenance-run') return { ok: true, report: {}, reminders: [], health: state.health, muse: state.muse }
      return postAnswer(body)
    },
  })
  click(byText(session.tree, t('muse_tab_settings'), (n) => n.props.role === 'tab'))
  session.tree = await rerender(session)
  let html = toHtml(session.tree)
  let text = textOf(session.tree)
  for (const key of ['mind_set_basic_title', 'mind_set_maintenance_title', 'mind_set_archive_title', 'mind_set_advanced_title']) {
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
  assert.equal(switches.length, 5)
  const idleSwitch = switches.find((n) => n.props['aria-label'] === t('mind_set_idle_label'))
  assert.ok(idleSwitch)
  assert.equal(idleSwitch.props['aria-checked'], 'true')
  click(idleSwitch)
  session.tree = await rerender(session)
  assert.equal(session.calls.find((c) => c.body && c.body.op === 'set-idle-maintenance').body.idleMaintenance, false)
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
  assert.ok(statusTabs, 'retired and trash live in a compact secondary status switcher')
  const statusBtns = findAll(statusTabs, (n) => n.type === 'button' && n.props.role === 'tab')
  assert.equal(statusBtns.length, 2)
  assert.equal(findAll(tabs, (n) => clsOf(n).indexOf('soul-raws-top-action') >= 0).length, 0, 'action button is not crowded into the tab row')
  assert.equal(findAll(head, (n) => clsOf(n).indexOf('soul-seg') >= 0).length, 0, 'no equal-width segmented control in raw head')

  // Trash view: the top-row action switches to the dangerous purge button; time dropdown disappears.
  const trashTab = statusBtns.find((b) => textOf(b).indexOf(t('mind_raw_filter_trash')) >= 0)
  click(trashTab)
  session.tree = await rerender(session)
  const trashTopRow = byClass(session.tree, 'soul-raws-top-row')
  const purge = findAll(trashTopRow, (n) => n.type === 'button' && clsOf(n).indexOf('soul-raws-top-action') >= 0)[0]
  assert.ok(purge, 'purge button takes the top-row action slot in trash view')
  assert.ok(textOf(purge).indexOf(t('purge_trash')) >= 0)
  assert.ok(clsOf(purge).indexOf('danger') >= 0, 'purge keeps its dangerous styling')
  const trashSubbar = byClass(session.tree, 'soul-raws-subbar')
  assert.ok(trashSubbar)
  assert.equal(findAll(trashSubbar, (n) => clsOf(n).indexOf('raw-days-trigger') >= 0).length, 0, 'trash view hides the time window')
  assert.equal(findAll(trashTopRow, (n) => clsOf(n).indexOf('soul-raws-top-action') >= 0).length, 1, 'only one action button in row 1')

  // Digests view: project scope joins row 3 as a compact dropdown; the old separate scope bar is gone.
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
  assert.equal(findAll(digestTopRow, (n) => clsOf(n).indexOf('soul-raws-top-action') >= 0).length, 1, 'cleanup button stays in row 1 on digests view')
  click(scopeTrigger)
  session.tree = await rerender(session)
  const scopeMenu = byClass(session.tree, 'soul-raws-dd-menu')
  assert.ok(scopeMenu, 'scope options open in a popup listbox')
  const scopeOpts = findAll(scopeMenu, (n) => n.type === 'button' && n.props.role === 'option')
  assert.deepEqual(scopeOpts.map((o) => textOf(o)), [t('mind_digest_scope_all'), t('mind_digest_scope_current')])
  assert.notEqual(scopeOpts[1].props.disabled, true, 'current project is selectable when a workspace is active')
  click(scopeOpts[1])
  session.tree = await rerender(session)
  assert.ok(session.calls.some((c) => c.body === null && c.url.indexOf('view=digests') >= 0 && c.url.indexOf('scope=workspace') >= 0), 'picking the current project reloads digests scoped to it')
  session.mini.unmount()
})

test('digests view: project scope dropdown lives in row 3 and disables the current-project option without an active workspace', async () => {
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
  click(byText(session.tree, t('mind_raw_filter_digests')))
  session.tree = await rerender(session)
  const clsOf = (n) => String(n.props.className || '').split(/\s+/)
  assert.equal(byClass(session.tree, 'soul-digest-scope'), undefined, 'no standalone digest scope row')
  const subbar = byClass(session.tree, 'soul-raws-subbar')
  assert.ok(subbar, 'row 3 exists')
  const trigger = findAll(subbar, (n) => n.type === 'button' && clsOf(n).indexOf('digest-scope-trigger') >= 0)[0]
  assert.ok(trigger, 'project scope dropdown is rendered inside the row-3 subbar')
  assert.equal(trigger.props['aria-haspopup'], 'listbox')
  assert.equal(textOf(trigger), t('mind_digest_scope_all'))
  const timeTrigger = findAll(subbar, (n) => n.type === 'button' && clsOf(n).indexOf('raw-days-trigger') >= 0)[0]
  assert.ok(timeTrigger, 'time dropdown shares the same row')
  const topRow = byClass(session.tree, 'soul-raws-top-row')
  assert.ok(findAll(topRow, (n) => n.type === 'input' && n.props.id === 'soul-raw-search').length === 1, 'search stays in row 1')
  assert.ok(findAll(topRow, (n) => n.type === 'button' && clsOf(n).indexOf('soul-raws-top-action') >= 0).length === 1, 'action button stays in row 1')
  click(trigger)
  session.tree = await rerender(session)
  const menu = byClass(session.tree, 'soul-raws-dd-menu')
  assert.ok(menu, 'scope listbox opens')
  const opts = findAll(menu, (n) => n.type === 'button' && n.props.role === 'option')
  assert.deepEqual(opts.map((o) => textOf(o)), [t('mind_digest_scope_all'), t('mind_digest_scope_current')])
  assert.equal(opts[0].props['aria-selected'], 'true')
  assert.equal(opts[1].props.disabled, true, 'current project is disabled without an active workspace')
  const callsBefore = session.calls.length
  // The disabled option cannot be clicked by the user; even a direct onClick is a guarded no-op.
  opts[1].props.onClick({ preventDefault() {}, stopPropagation() {}, target: opts[1], currentTarget: opts[1] })
  session.tree = await rerender(session)
  assert.equal(session.calls.slice(callsBefore).some((c) => c.body === null && c.url.indexOf('view=digests') >= 0 && c.url.indexOf('scope=workspace') >= 0), false, 'a disabled option never triggers a scoped reload')
  assert.equal(textOf(byClass(session.tree, 'digest-scope-trigger')), t('mind_digest_scope_all'), 'selection stays on all projects')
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
  assert.equal(findAll(filterRow, (n) => String(n.props.className || '').includes('soul-tl-scope-trigger')).length, 1)
  assert.equal(findAll(filterRow, (n) => String(n.props.className || '').includes('soul-tl-month-trigger')).length, 1)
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

test('audit UI layout: timeline dropdowns handle 8+ projects and multiple months, filter by month, and close on Escape/outside click', async () => {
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
  const monthKeys = ['2026-12', '2026-11', '2026-10', '2026-09', '2026-08', '2026-07']
  const rows = monthKeys.map((m, i) => ({
    id: 'f_' + i, scopeKind: 'person', scopeKey: 'person', workspaceName: '全体记忆',
    subject: '主题' + m, predicate: '结论', object: '内容' + m,
    validFrom: Date.UTC(2026, Number(m.slice(5)) - 1, 10, 12), validTo: null, active: true, pinned: false, versionCount: 1, sourceRawIds: [],
  }))
  const get = (url) => {
    if (url.indexOf('view=timeline') >= 0) {
      const monthMatch = /[?&]month=([^&]+)/.exec(url)
      const month = monthMatch ? decodeURIComponent(monthMatch[1]) : ''
      const selected = month === '' ? rows : rows.filter((row) => row.subject === '主题' + month)
      return {
        ok: true,
        rows: selected,
        total: selected.length,
        counts: { active: selected.length, superseded: 0, all: selected.length },
        months: monthKeys,
        hasMore: false,
        nextCursor: null,
        revision: 'r1',
      }
    }
    if (url.indexOf('view=fact-history') >= 0) return { ok: true, history: [rows[2]], entities: [], neighbors: [], sourceRaws: [] }
    return state
  }
  const session = await mount({ get })
  click(byText(session.tree, t('muse_tab_timeline'), (n) => n.props.role === 'tab'))
  session.tree = await rerender(session)
  const filterRow = byClass(session.tree, 'soul-tl-filter-row')
  assert.ok(filterRow, 'scope, month, and changed-only share one filter row')
  assert.equal(findAll(session.tree, (n) => String(n.props.className || '').includes('soul-tl-scope-btn')).length, 0, 'projects are not flattened into the pane before opening the menu')
  assert.equal(findAll(session.tree, (n) => String(n.props.className || '').includes('soul-tl-dd-menu')).length, 0)
  assert.equal(byClass(session.tree, 'soul-tl-scope-list'), undefined)
  assert.equal(byClass(session.tree, 'soul-tl-month-row'), undefined)
  const scopeTrigger = byClass(session.tree, 'soul-tl-scope-trigger')
  assert.ok(scopeTrigger)
  assert.equal(scopeTrigger.props['aria-haspopup'], 'listbox')
  assert.equal(scopeTrigger.props.title, t('mind_tl_scope_all'))
  assert.ok(textOf(scopeTrigger).indexOf(t('mind_tl_scope_all')) >= 0)
  const monthTrigger = byClass(session.tree, 'soul-tl-month-trigger')
  assert.ok(monthTrigger)
  assert.equal(monthTrigger.props['aria-haspopup'], 'listbox')
  assert.equal(monthTrigger.props.title, t('mind_tl_month_all'))
  assert.ok(textOf(monthTrigger).indexOf(t('mind_tl_month_all')) >= 0)
  assert.equal(findAll(filterRow, (n) => n.type === 'button' && String(n.props.className || '').includes('soul-tl-chip')).length, 1, 'changed-only chip stays on the same row')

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

  click(monthTrigger)
  session.tree = await rerender(session)
  assert.equal(findAll(session.tree, (n) => String(n.props.className || '').includes('soul-tl-scope-btn')).length, 0, 'opening month menu closes scope menu')
  menu = byClass(session.tree, 'soul-tl-dd-menu')
  assert.ok(menu, 'month menu opens')
  assert.equal(menu.props.role, 'listbox')
  const monthItems = findAll(menu, (n) => n.type === 'button' && String(n.props.className || '').includes('soul-tl-month-option'))
  assert.equal(monthItems.length, monthKeys.length + 1, 'all months plus all-months option are in the month menu')
  const oct = monthItems.find((b) => textOf(b) === '2026-10')
  assert.ok(oct, 'month option present')
  click(oct)
  session.tree = await rerender(session)
  assert.equal(byClass(session.tree, 'soul-tl-dd-menu'), undefined, 'month menu closes after selection')
  assert.equal(byClass(session.tree, 'soul-tl-month-trigger').props['aria-expanded'], 'false')
  assert.equal(byClass(session.tree, 'soul-tl-month-trigger').props.title, '2026-10')
  assert.ok(textOf(byClass(session.tree, 'soul-tl-month-trigger')).indexOf('2026-10') >= 0)
  assert.ok(session.calls.some((call) => call.body === null && call.url.indexOf('view=timeline') >= 0 && call.url.indexOf('month=2026-10') >= 0), 'month filtering is requested from the server')
  let text = textOf(session.tree)
  assert.ok(text.indexOf('主题2026-10') >= 0, 'selected month row stays visible')
  assert.equal(text.indexOf('主题2026-12'), -1, 'other month rows are filtered out')
  assert.equal(text.indexOf('主题2026-11'), -1)

  const doc = session.mini.document
  click(byClass(session.tree, 'soul-tl-month-trigger'))
  session.tree = await rerender(session)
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
