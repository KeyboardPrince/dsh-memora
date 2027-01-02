/** Isolated child server booting the real dsh-memora apply() on a temporary DSH_HOME. */

import http from 'node:http'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import {
  assertRealHomeSafe,
  assertRunId,
  findRepoRoot,
  isSubpath,
  parseArgv,
  runPaths,
  writeJsonFile,
} from './lib.mjs'

function sendJson(res, status, payload) {
  const text = JSON.stringify(payload)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text) })
  res.end(text)
}

async function readBody(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(Buffer.from(chunk))
  return Buffer.concat(chunks)
}

async function main() {
  const opts = parseArgv(process.argv.slice(2))
  const runId = assertRunId(String(opts['run-id'] || ''))
  const homeArg = typeof opts.home === 'string' ? opts.home : ''
  if (!homeArg || !path.isAbsolute(homeArg)) throw new Error('--home must be an absolute path')
  const homeAbs = assertRealHomeSafe(path.resolve(homeArg))
  const paths = runPaths(runId)
  if (!isSubpath(homeAbs, paths.scratchDir, false)) {
    throw new Error('--home must be inside the run scratch directory ' + paths.scratchDir)
  }

  const repoRoot = findRepoRoot()
  // Set isolation env BEFORE dynamically importing index.js or any src module.
  process.env.DSH_HOME = homeAbs
  process.env.SOUL_EMBED_WORKER = path.join(repoRoot, 'test', 'fixtures', 'embed-stub.js')

  const pkg = JSON.parse((await import('node:fs')).readFileSync(path.join(repoRoot, 'package.json'), 'utf8'))
  const { apply } = await import(pathToFileURL(path.join(repoRoot, 'index.js')).href)
  const { PANEL_ROUTE } = await import(pathToFileURL(path.join(repoRoot, 'src', 'panel.js')).href)

  const toolsMap = new Map()
  const routeSpecs = new Map()
  const listeners = new Map()
  const disposers = []

  const pushEffect = (fn, label) => {
    const result = fn()
    const dispose = typeof result === 'function' ? result : () => {}
    disposers.push({ label: label || 'effect', dispose })
    return dispose
  }

  const connectionScope = {
    connection: {
      fetch: {
        register(spec) {
          routeSpecs.set(spec.path, spec)
          return () => {
            if (routeSpecs.get(spec.path) === spec) routeSpecs.delete(spec.path)
          }
        },
      },
    },
    effect(fn, label) {
      return pushEffect(fn, label)
    },
  }

  const fakeCtx = {
    logger: {
      info: () => {},
      debug: () => {},
      warn: (m) => process.stderr.write('[dsh-memora warn] ' + String(m) + '\n'),
      error: (m) => process.stderr.write('[dsh-memora error] ' + String(m) + '\n'),
    },
    systemPrompt: {
      section(def) {
        return () => {}
      },
    },
    on(event, fn) {
      const list = listeners.get(event) || []
      list.push(fn)
      listeners.set(event, list)
      return () => {
        const cur = listeners.get(event) || []
        const idx = cur.indexOf(fn)
        if (idx >= 0) cur.splice(idx, 1)
      }
    },
    effect(fn, label) {
      return pushEffect(fn, label)
    },
    inject(deps, callback) {
      if (Array.isArray(deps) && deps.includes('connection')) {
        callback(connectionScope)
      }
      return () => {}
    },
    get() {
      return undefined
    },
    tools: {
      guard() {
        return () => {}
      },
      register(def) {
        toolsMap.set(def.name, def)
        return () => {
          if (toolsMap.get(def.name) === def) toolsMap.delete(def.name)
        }
      },
    },
  }

  apply(fakeCtx, {})

  const panelSpec = routeSpecs.get(PANEL_ROUTE)
  if (!panelSpec || typeof panelSpec.fetch !== 'function') {
    throw new Error('Real panel route was not registered at ' + PANEL_ROUTE)
  }

  let server
  let closing = false
  const shutdown = async (code) => {
    if (closing) return
    closing = true
    const forceTimer = setTimeout(() => process.exit(code), 5000)
    forceTimer.unref()
    try { if (server) await new Promise((resolve) => server.close(() => resolve())) } catch {}
    for (let i = disposers.length - 1; i >= 0; i--) {
      try { await disposers[i].dispose() } catch {}
    }
    clearTimeout(forceTimer)
    process.exit(code)
  }
  process.on('SIGTERM', () => { void shutdown(0) })
  process.on('SIGINT', () => { void shutdown(0) })

  server = http.createServer(async (req, res) => {
    try {
      const port = server.address().port
      const url = new URL(req.url || '/', 'http://127.0.0.1:' + port)
      if (url.pathname === '/__verify/info' && req.method === 'GET') {
        return sendJson(res, 200, {
          ok: true,
          pid: process.pid,
          version: pkg.version,
          dshHome: path.resolve(process.env.DSH_HOME),
          toolNames: [...toolsMap.keys()].sort(),
          panelPaths: [...routeSpecs.keys()].sort(),
        })
      }
      if (url.pathname === '/__verify/tool' && req.method === 'POST') {
        let body
        try { body = JSON.parse((await readBody(req)).toString('utf8') || '{}') } catch {
          return sendJson(res, 400, { ok: false, error: 'Invalid JSON body' })
        }
        const def = toolsMap.get(body.name)
        if (!def) return sendJson(res, 404, { ok: false, error: 'Unknown tool: ' + String(body.name) })
        try {
          const sessionId = typeof body.sessionId === 'string' && body.sessionId !== '' ? body.sessionId : 'verify-session'
          const result = await def.execute(body.args ?? {}, { agent: { session: { id: sessionId, header: {} } } })
          return sendJson(res, 200, { ok: true, result: result ?? null })
        } catch (error) {
          return sendJson(res, 500, { ok: false, error: String(error && error.stack ? error.stack : error) })
        }
      }
      if (url.pathname === '/__verify/session-event' && req.method === 'POST') {
        let body
        try { body = JSON.parse((await readBody(req)).toString('utf8') || '{}') } catch {
          return sendJson(res, 400, { ok: false, error: 'Invalid JSON body' })
        }
        if (!Array.isArray(body.events)) return sendJson(res, 400, { ok: false, error: 'events must be an array' })
        const fns = listeners.get('session/event') || []
        if (fns.length === 0) return sendJson(res, 500, { ok: false, error: 'No session/event listener captured' })
        const sessionId = typeof body.sessionId === 'string' && body.sessionId !== '' ? body.sessionId : 'verify-session'
        const session = { id: sessionId, header: {} }
        try {
          for (const event of body.events) {
            for (const fn of fns) {
              await fn({ session, event })
            }
          }
          return sendJson(res, 200, { ok: true, delivered: body.events.length, listenerCount: fns.length })
        } catch (error) {
          return sendJson(res, 500, { ok: false, error: String(error && error.stack ? error.stack : error) })
        }
      }
      const realSpec = routeSpecs.get(url.pathname)
      if (realSpec && typeof realSpec.fetch === 'function') {
        const raw = await readBody(req)
        const headers = new Headers()
        for (const [key, value] of Object.entries(req.headers)) {
          if (value === undefined || ['host', 'content-length', 'connection'].includes(key.toLowerCase())) continue
          headers.set(key, Array.isArray(value) ? value.join(', ') : String(value))
        }
        const init = { method: req.method || 'GET', headers }
        if (raw.length > 0 && req.method !== 'GET' && req.method !== 'HEAD') init.body = raw
        const response = await realSpec.fetch(new Request('http://127.0.0.1:' + port + (req.url || '/'), init))
        const outBuf = Buffer.from(await response.arrayBuffer())
        const outHeaders = {}
        response.headers.forEach((value, key) => {
          if (!['content-encoding', 'content-length', 'transfer-encoding'].includes(key.toLowerCase())) outHeaders[key] = value
        })
        outHeaders['content-length'] = String(outBuf.length)
        res.writeHead(response.status, outHeaders)
        res.end(outBuf)
        return
      }
      return sendJson(res, 404, { ok: false, error: 'Not a registered plugin route: ' + url.pathname })
    } catch (error) {
      return sendJson(res, 500, { ok: false, error: String(error && error.stack ? error.stack : error) })
    }
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const baseUrl = 'http://127.0.0.1:' + server.address().port
  // Initialize schema/migrations + seed templates through the real TCP panel route on empty home.
  const warm = await fetch(baseUrl + PANEL_ROUTE)
  if (warm.status !== 200) throw new Error('Initial panel warm GET returned HTTP ' + warm.status)
  await warm.arrayBuffer()
  const dbFile = path.join(homeAbs, 'mind', 'mind.db')
  const memoryFile = path.join(homeAbs, 'mind', 'MEMORY.md')
  if (!existsSync(dbFile) || !existsSync(memoryFile)) {
    throw new Error('Expected isolated mind.db and MEMORY.md after initial boot')
  }

  const ready = { pid: process.pid, port: server.address().port, baseUrl, startedAt: new Date().toISOString() }
  writeJsonFile(paths.readyFile, ready)
  process.stdout.write('READY ' + baseUrl + '\n')
}

main().catch((error) => {
  process.stderr.write('server.mjs failed: ' + String(error && error.stack ? error.stack : error) + '\n')
  process.exit(1)
})
