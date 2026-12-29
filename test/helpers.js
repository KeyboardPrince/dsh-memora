/** Shared fixtures for the identity tests. */

import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Every temporary directory a suite created, removed by {@link cleanupTemporaryRoots}. */
export const temporaryRoots = []

/** The `DSH_HOME` value to restore when a suite ends. */
export const originalHome = process.env.DSH_HOME

/** Create a throwaway harness home and point `DSH_HOME` at it. */
export function useTemporaryHome(prefix, resetCache) {
	const root = mkdtempSync(join(tmpdir(), prefix))
	temporaryRoots.push(root)
	process.env.DSH_HOME = root
	resetCache()
	return root
}

/** Create a throwaway directory that is not a harness home. */
export function useTemporaryDir(prefix) {
	const root = mkdtempSync(join(tmpdir(), prefix))
	temporaryRoots.push(root)
	return root
}

/** Build a database path inside a throwaway directory. */
export function temporaryDbPath(prefix = 'dsh-mind-db-') {
	return join(useTemporaryDir(prefix), 'mind', 'mind.db')
}

/** Write the person identity file under a harness home. */
export function writeIdentity(home, text) {
	mkdirSync(join(home, 'mind'), { recursive: true })
	writeFileSync(join(home, 'mind', 'IDENTITY.md'), text, 'utf8')
}

/** Close every handle a suite opened, then delete its temporary directories. */
export function closeHandles(handles) {
	for (const handle of handles) {
		try {
			handle.close()
		} catch {
			// Already closed by the test that owned it.
		}
	}
	cleanupTemporaryRoots()
}

/** Restore `DSH_HOME` and delete every temporary directory this suite made. */
export function cleanupTemporaryRoots() {
	if (originalHome === undefined) delete process.env.DSH_HOME
	else process.env.DSH_HOME = originalHome
	for (const root of temporaryRoots) rmSync(root, { recursive: true, force: true })
}

/** Build a `user/message` event. */
export function userMessageEvent(seq, text, options = {}) {
	return {
		type: 'user/message',
		seq,
		time: 1_000 + seq,
		data: { id: options.id ?? 'u' + seq, source: { kind: options.kind ?? 'user' }, content: Array.isArray(text) ? text : [{ type: 'text', text }], },
	}
}

/** Build an `assistant/message` event. */
export function assistantMessageEvent(seq, content) {
	return {
		type: 'assistant/message',
		seq,
		time: 2_000 + seq,
		data: {
			turn: 1,
			step: 0,
			message: { id: 'a' + seq, source: { kind: 'model' }, content },
			stream: [],
		},
	}
}

/** Build an `agent/inbox/spliced` event carrying user prompts. */
export function inboxSpliceEvent(seq, messages) {
	return {
		type: 'agent/inbox/spliced',
		seq,
		time: 3_000 + seq,
		data: { target: 'next-turn', start: 0, inserted: messages },
	}
}

/** Build a `turn/end` event. */
export function turnEndEvent(seq) {
	return {
		type: 'turn/end',
		seq,
		time: 4_000 + seq,
		data: { turn: 1, reason: { kind: 'completed' } },
	}
}

/** Build the session shape a plugin listener sees. */
export function fakeSession(id, options = {}) {
	return { id, header: options.header ?? {} }
}

/** The name rule \`@deepseek-ai/dsh-commands\` enforces, copied verbatim. */
const COMMAND_NAME = /^[a-z][a-z0-9_-]*$/u

/** The command contract the real registry enforces at registration. */
export function assertRegisterableDefinition(definition) {
	const name = definition?.name
	if (!COMMAND_NAME.test(name)) throw new TypeError(`command name "${name}" must match ${String(COMMAND_NAME)}`)
	if (typeof definition.description !== 'string') {
		throw new TypeError(`command "${name}" description must be a string`)
	}
	if (definition.description.trim().length === 0) {
		throw new TypeError(`command "${name}" description must not be empty`)
	}
	if (typeof definition.handler !== 'function') {
		throw new TypeError(`command "${name}" handler must be a function`)
	}
	const input = definition.input
	if (input === undefined) return
	if (typeof input !== 'object' || input === null || !('hint' in input) || typeof input.hint !== 'string') {
		throw new TypeError(`command "${name}" input hint must be a string`)
	}
	if (input.hint.trim().length === 0) {
		throw new TypeError(`command "${name}" input hint must not be empty`)
	}
	if ('attachments' in input && input.attachments !== undefined && typeof input.attachments !== 'boolean') {
		throw new TypeError(`command "${name}" input attachments flag must be a boolean`)
	}
}

/** Create a handle-safe throwaway mind environment for tests. */
export function createTempMindEnv(prefix = 'dsh-mind-') {
	const dir = mkdtempSync(join(tmpdir(), prefix))
	mkdirSync(join(dir, 'mind'), { recursive: true })
	const dbPath = join(dir, 'mind', 'mind.db')
	const handles = []
	return {
		dir,
		home: dir,
		dbPath,
		trackHandle(handle) { if (handle) handles.push(handle); return handle },
		cleanup() {
			for (const handle of handles) { try { handle.close() } catch {} }
			handles.length = 0
			rmSync(dir, { recursive: true, force: true })
		},
	}
}

/** Convenience wrapper for the mock React runtime. */
export function createMockReactRuntime() {
	const mini = createMiniReact()
	return {
		React: mini.React,
		document: mini.document,
		render: mini.render,
		rerender: async (Component, props) => { await flush(); return mini.render(Component, props) },
		unmount: mini.unmount,
		flushEffects: flush,
		query: (tree, selector) => (tree && tree.dom ? tree.dom.querySelector(selector) : null),
		queryAll: (tree, selector) => (tree && tree.dom ? tree.dom.querySelectorAll(selector) : []),
		click,
		input: (node, value) => { if (node && node.props && typeof node.props.onChange === 'function') node.props.onChange({ target: { value } }) },
	}
}

/** Convenience wrapper for loading client.js with a mock React runtime. */
export function loadClientBundle(opts = {}) {
	const runtime = createMockReactRuntime()
	const calls = []
	const prevFetch = globalThis.fetch
	if (opts.fetchImpl) {
		globalThis.fetch = async (input, init) => {
			calls.push({ url: String(input), body: init && init.body ? JSON.parse(init.body) : null })
			return opts.fetchImpl(input, init)
		}
	}
	const loaded = loadClient(runtime.React, { document: runtime.document, window: opts.window })
	globalThis.fetch = prevFetch
	return { moduleExports: loaded.plugin, plugin: loaded.plugin, definition: loaded.definition, runtime, calls }
}

// ---------- Shared UI test harness (client.js) ----------

export const clientPath = fileURLToPath(new URL('../client.js', import.meta.url))
export const localeZh = JSON.parse(readFileSync(fileURLToPath(new URL('../locale/zh.json', import.meta.url)), 'utf8'))
export const localeEn = JSON.parse(readFileSync(fileURLToPath(new URL('../locale/en.json', import.meta.url)), 'utf8'))

/** The panel operations the client speaks. */
export const PANEL_OPS = [
  'muse-save', 'muse-delete', 'topic-save', 'topic-delete', 'consolidate', 'fact-upsert',
  'fact-pin', 'set-enabled', 'set-proactive-recall', 'set-proactive-rerank', 'set-raw-slim', 'set-raw-keep-days', 'set-trash-days',
  'forget-raw', 'restore-raw', 'undo-forget', 'cleanup-raws', 'purge-trash', 'export-markdown',
  'export-json', 'export-backup', 'export-archive', 'import-json', 'import-archive', 'set-auto-consolidate', 'set-auto-record',
  'quick-note', 'revert-activity',
]

/** Load the browser half the way the harness does, without a DOM. */
export function loadClient(ReactOverride, options) {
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
export function createFakeDocument() {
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
export function createMiniReact() {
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

export function toHtml(node) {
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

export function textOf(node) { return toHtml(node).replace(/<[^>]*>/g, '') }

export function findAll(node, pred, state) {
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

export function tOf(plugin) {
  return (key, params) => {
    const template = plugin.i18n.zh[key]
    if (template === undefined) return key
    if (params === undefined) return template
    return template.replace(/\{(\w+)\}/g, (whole, name) => (name in params ? String(params[name]) : whole))
  }
}

export const NOW = 1_700_000_000_000

/** A payload shaped like the panel route's GET answer. */
export function fullState(overrides) {
  const muse = {
    dataDir: '/home/user/.dsh/mind',
    budgets: { globalMemory: 3000, workspaceMemory: 2000 },
    soul: { exists: true, path: '/home/user/.dsh/mind/SOUL.md', content: '# 核心原则\n先给结论。\n', updatedAt: NOW - 3000 },
    identity: { exists: true, path: '/home/user/.dsh/mind/IDENTITY.md', content: '# IDENTITY\n- **Name**: 明日香\n', updatedAt: NOW - 2000, card: { name: '明日香', callUser: '你' } },
    globalMemory: { exists: true, path: '/home/user/.dsh/mind/MEMORY.md', content: '# 全体记忆\n喜欢极简。\n- 详见：[topics/部署规范.md](topics/部署规范.md)\n', updatedAt: NOW - 1000 },
    globalTopics: [{ topic: '部署规范', path: '/home/user/.dsh/mind/topics/部署规范.md', updatedAt: NOW - 800, chars: 24 }],
    workspaceMemory: { exists: true, path: '/home/user/.dsh/mind/workspaces/demo-abc/MEMORY.md', scopeKey: 'demo-abc', workspaceName: 'demo', content: '# 本项目记忆\n用 node --test。\n', template: '', updatedAt: NOW - 500, active: true, readonly: false, topics: [], },
    workspaces: [
      { scopeKey: 'demo-abc', workspaceName: 'demo', path: '/home/user/.dsh/mind/workspaces/demo-abc/MEMORY.md', updatedAt: NOW - 500, content: '# 本项目记忆\n用 node --test。\n', template: '', exists: true, active: true, topics: [ { topic: '踩坑记录', path: '/home/user/.dsh/mind/workspaces/demo-abc/topics/踩坑记录.md', updatedAt: NOW - 400, chars: 18 }, ], },
      { scopeKey: 'empty-xyz', workspaceName: 'empty', path: '/home/user/.dsh/mind/workspaces/empty-xyz/MEMORY.md', updatedAt: NOW - 900, content: '', template: '', exists: true, active: false, topics: [], },
    ],
    legacyProjectSoul: null,
    activity: [
      { id: 3, ts: Date.now() - 30_000, actor: 'model', kind: 'doc_write', title: '记住目标统一用中文', subtitle: '局部替换', target: 'global-memory', reverted: false, detail: { mode: 'replace', file: 'MEMORY.md', scopeKey: '', section: '', oldText: '喜欢简洁。', newText: '喜欢极简。', appendText: '', charCount: 12, prevCharCount: 12, truncatedInPrompt: false, }, },
      {
        id: 2,
        ts: NOW - 90_000,
        actor: 'model',
        kind: 'search',
        title: '检索原话「下拉菜单」',
        subtitle: '命中 1 条 · 最近 7 天',
        target: '',
        reverted: false,
        detail: { query: '下拉菜单', scope: 'auto', days: 7, hits: 1, rows: [{ id: 'r1', role: 'user', text: '把下拉菜单宽度固定成 240px', date: '2026-12-08' }], },
      },
      { id: 1, ts: NOW - 200_000, actor: 'guard', kind: 'secret_blocked', title: '拦截了敏感密钥', subtitle: 'OpenAI 密钥', target: 'global-memory', reverted: false, detail: { target: 'global-memory', rule: 'OpenAI 密钥' }, },
      { id: 4, ts: NOW - 400_000, actor: 'user', kind: 'quick_note', title: '速记：用 pnpm test', subtitle: '本项目记忆', target: 'ws:demo-abc', reverted: true, detail: { mode: 'append', file: 'MEMORY.md', scopeKey: 'demo-abc', section: '', oldText: '', newText: '', appendText: '- 用 pnpm test', charCount: 20, prevCharCount: 6, truncatedInPrompt: false, }, },
    ],
  }
  return Object.assign({
    ok: true,
    enabled: true,
    settings: { enabled: true, autoRecord: true, rawSlim: true, rawKeepDays: 7, trashDays: 30, autoConsolidate: true, proactiveRecall: true, recallPreset: 'balanced', recallMutedRefs: [] },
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

export function rawRow(overrides) {
  return Object.assign({ id: 'r1', text: '请帮我把下拉菜单的宽度固定成 240px', role: 'user', ts: NOW - 60_000, deletedAt: null, scopeKind: 'person', scopeKey: 'person', refCount: 0, citingTexts: [], trace: null, }, overrides || {})
}

/** A payload shaped like the panel route's 原话 page answer. */
export function rawPage(overrides) {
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

export function trashPage() {
  const rows = [rawRow({ id: 'r3', text: '已经删掉的一句话', deletedAt: NOW - 10_000 })]
  return rawPage({ rows, raws: rows, total: 1, counts: { user: 1, all: 2, deleted: 1 } })
}

/** What the panel route answers for each supported UI operation. */
export function postAnswer(body) {
  const op = body && body.op
  const settings = { enabled: true, autoRecord: true, rawSlim: true, rawKeepDays: 7, trashDays: 30, autoConsolidate: true, proactiveRecall: true, recallPreset: 'balanced', recallMutedRefs: [] }
  switch (op) {
    case 'muse-save': return { ok: true, muse: fullState().muse }
    case 'muse-delete': return { ok: true, deleted: true, muse: fullState().muse }
    case 'topic-save': return { ok: true, topic: { scope: body.scope || 'global', scopeKey: body.scopeKey || '', topic: body.topic, content: body.content, updatedAt: NOW, chars: String(body.content || '').length }, muse: fullState().muse }
    case 'topic-delete': return { ok: true, deleted: true, muse: fullState().muse }
    case 'consolidate': return { ok: true, report: { dryRun: body.dryRun === true, deduplicated: 2, shardedTopics: ['部署规范'], retiredPreview: [{ label: 'MEMORY.md', section: '工具', oldLine: '- 测试：jest', keptLine: '- 测试：node --test' }], shardPreviews: [{ slug: '部署规范', heading: '部署规范', chars: 420 }], factsSynced: 3, global: { charsBefore: 3200, charsAfter: 2100 }, workspaces: [], }, muse: fullState().muse, }
    case 'fact-upsert': return { ok: true, result: { id: 'f_new', supersededId: 'f_old', unchanged: false }, history: [ { id: 'f_old', scopeKind: body.scopeKind || 'person', scopeKey: body.scopeKey || 'person', subject: body.subject, predicate: body.predicate, object: 'PostgreSQL', validFrom: NOW - 86_400_000, validTo: NOW, active: false, pinned: false, sourceRawIds: ['r1'] }, { id: 'f_new', scopeKind: body.scopeKind || 'person', scopeKey: body.scopeKey || 'person', subject: body.subject, predicate: body.predicate, object: body.object, validFrom: NOW, validTo: null, active: true, pinned: Boolean(body.pinned), sourceRawIds: ['r1'] }, ], }
    case 'fact-pin': return { ok: true, fact: { id: body.id, pinned: Boolean(body.pinned) } }
    case 'set-enabled': return { ok: true, enabled: body.enabled, settings: Object.assign({}, settings, { enabled: body.enabled }) }
    case 'set-auto-record': return { ok: true, autoRecord: body.autoRecord, settings: Object.assign({}, settings, { autoRecord: body.autoRecord }) }
    case 'set-auto-consolidate': return { ok: true, settings: Object.assign({}, settings, { autoConsolidate: body.autoConsolidate, idleMaintenance: body.autoConsolidate }) }
    case 'set-session-mode': return { ok: true, sessionId: body.sessionId, mode: body.mode }
    case 'set-proactive-recall': return { ok: true, settings: Object.assign({}, settings, { proactiveRecall: body.proactiveRecall }) }
    case 'set-proactive-rerank': return { ok: true, settings: Object.assign({}, settings, { proactiveRerankEnabled: body.proactiveRerankEnabled }) }
    case 'set-recall-preset': return { ok: true, settings: Object.assign({}, settings, { recallPreset: body.recallPreset }) }
    case 'mute-recall-ref': return { ok: true, ref: body.ref, settings: Object.assign({}, settings, { recallMutedRefs: settings.recallMutedRefs.concat([body.ref]) }) }
    case 'clear-recall-mutes': return { ok: true, settings: Object.assign({}, settings, { recallMutedRefs: [] }) }
    case 'set-raw-slim': return { ok: true, settings: Object.assign({}, settings, { rawSlim: body.rawSlim }) }
    case 'set-raw-keep-days': return { ok: true, settings: Object.assign({}, settings, { rawKeepDays: body.rawKeepDays }), cleaned: { counts: { softDeleted: 2 } } }
    case 'set-trash-days': return { ok: true, settings: Object.assign({}, settings, { trashDays: body.trashDays }), purged: 0 }
    case 'forget-raw': return { ok: true, handle: 'undo-1', undo: { handle: 'undo-1' }, raw: rawPage() }
    case 'restore-raw': return { ok: true, restored: body.all ? 1 : (Array.isArray(body.ids) ? body.ids.length : 1), raw: rawPage() }
    case 'undo-forget': return { ok: true, undo: { at: NOW, memoryId: null, restored: { memory: false, raws: ['r1'] }, already: { memory: false, raws: [] }, failed: [], complete: true } }
    case 'cleanup-raws':
      if (body.dryRun === true) return { ok: true, dryRun: true, days: 30, rawsCleaned: 1, digestsCleaned: 0, expiredRemoved: 2, total: 3 }
      return { ok: true, removed: 3, noiseRemoved: 1, expiredRemoved: 2, rawsCleaned: 1, digestsCleaned: 0, raw: rawPage() }
    case 'purge-trash':
      if (body && body.dryRun === true) {
        const ids = Array.isArray(body.ids) ? body.ids : null
        const total = ids ? ids.length : 1
        return { ok: true, dryRun: true, total, purgeable: total, citedCount: 0, trashDays: settings.trashDays, settingsBroken: false }
      }
      return { ok: true, purged: 1, skippedCited: 0, detachedDigests: 0, raw: trashPage() }
    case 'export-markdown': return { ok: true, filename: 'dsh-mind-export.md', markdown: '# 备份\n' }
    case 'export-json': return { ok: true, filename: 'dsh-mind-export.json', export: { raws: [] } }
    case 'import-json': return { ok: true, imported: { identity: true, soul: true, globalMemory: true, workspaces: 1 }, muse: fullState().muse }
    case 'quick-note': return { ok: true, topic: null, target: body.target || 'global', targetKey: body.target === 'workspace' ? 'ws:demo-abc' : 'global-memory', activityId: 77, muse: fullState().muse }
    case 'revert-activity': return { ok: true, muse: fullState().muse }
    default: return { ok: false, error: '不支持的操作：' + String(op) }
  }
}

/** `export-backup` streams the database instead of answering JSON. */
export function backupResponse(overrides) {
  return Object.assign({
    ok: true,
    status: 200,
    headers: { get: (name) => (String(name).toLowerCase() === 'content-type' ? 'application/octet-stream' : null) },
    blob: async () => new Blob([new Uint8Array([83, 81, 76, 105, 116, 101])], { type: 'application/octet-stream' }),
    json: async () => ({ ok: false, error: 'not json' }),
  }, overrides || {})
}

/** Mount the panel against the fake route. */
export async function mount(options) {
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
        if (url.indexOf('view=timeline') >= 0) return { json: async () => ({ ok: true, rows: [ { id: 'f_2', scopeKind: 'project', scopeKey: 'demo-abc', subject: '存储架构', predicate: '数据库', object: 'SQLite WAL', validFrom: NOW - 1000, validTo: null, active: true, pinned: true, versionCount: 2, sourceRawIds: ['r1'] }, ], total: 1, counts: { active: 1, superseded: 1, all: 2 }, hasMore: false, }), }
        if (url.indexOf('view=fact-history') >= 0) return { json: async () => ({ ok: true, history: [ { id: 'f_1', scopeKind: 'project', scopeKey: 'demo-abc', subject: '存储架构', predicate: '数据库', object: 'PostgreSQL', validFrom: NOW - 86_400_000, validTo: NOW - 1000, active: false, pinned: false, sourceRawIds: ['r1'] }, { id: 'f_2', scopeKind: 'project', scopeKey: 'demo-abc', subject: '存储架构', predicate: '数据库', object: 'SQLite WAL', validFrom: NOW - 1000, validTo: null, active: true, pinned: true, sourceRawIds: ['r1'] }, ], entities: [{ name: 'SQLite', normName: 'sqlite', kind: 'tech', degree: 3 }], neighbors: [{ name: 'src/db.js', normName: 'src/db.js', kind: 'file', relation: 'fixes' }], sourceRaws: [rawRow()], }), }
        if (url.indexOf('view=digests') >= 0) return { json: async () => ({ ok: true, rows: [{ id: 'd_1', ts: NOW - 1200, summary: '修改了 src/db.js，解决 SQLITE_BUSY', entities: ['src/db.js', 'SQLITE_BUSY'] }], total: 1, hasMore: false, revision: 'r1', detail: { id: 'd_1', turnRaws: [] }, }), }
    if (url.indexOf('raws=1') >= 0) return { json: async () => ((url.indexOf('role=deleted') >= 0 || url.indexOf('status=deleted') >= 0) ? trashPage() : rawPage()) }
    return { json: async () => fullState() }
  }
  const props = Object.assign({ t: tOf(plugin) }, opts.props || {})
  const tree = await mini.render(plugin.panel, props)
  return { mini, plugin, props, calls, timers, tree }
}

export async function flush() {
  for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

/** Mount only the right-sidebar inspector on its own React instance, so its hook */
export async function mountSidebar(options) {
  const opts = options || {}
  const mini = createMiniReact()
  const timers = []
  const { plugin } = loadClient(mini.React, { document: mini.document, window: opts.window, timeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length } })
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
  return { mini, plugin, props, calls, timers, tree }
}

export async function rerenderSidebar(session) {
  await flush()
  session.tree = await session.mini.render(session.plugin.rightTab, session.props)
  await flush()
  session.tree = await session.mini.render(session.plugin.rightTab, session.props)
  return session.tree
}

export async function rerender(session) {
  await flush()
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  await flush()
  session.tree = await session.mini.render(session.plugin.panel, session.props)
  return session.tree
}

export function click(node) {
  assert.ok(node, 'the control exists')
  assert.notEqual(node.props.disabled, true, 'the control is enabled')
  node.props.onClick({ preventDefault() {}, stopPropagation() {}, target: node, currentTarget: node })
}

export function byText(tree, text, filter) {
  return findAll(tree, (node) => node.type === 'button' && textOf(node).indexOf(text) >= 0 && (!filter || filter(node)))[0]
}

export function byClass(tree, className) {
  return findAll(tree, (node) => typeof node.props.className === 'string' && node.props.className.split(/\s+/).indexOf(className) >= 0)[0]
}

export function opsOf(calls) {
  return calls.filter((call) => call.body !== null).map((call) => call.body.op)
}

