/** CLI driver for the verify-dsh-memora isolated harness. */

import { createHash } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { homedir } from 'node:os'

import {
  EXPECTED_TOOLS,
  PANEL_ROUTE_PATH,
  appendTranscript,
  assertLabel,
  assertRealHomeSafe,
  assertRunId,
  fetchJson,
  findRepoRoot,
  isPidAlive,
  isSubpath,
  parseArgv,
  removeScratchSafely,
  resolveEvidenceRefs,
  runPaths,
  runSelectSql,
  saveLabel,
  sleep,
  writeJsonFile,
} from './lib.mjs'

function readJsonBodyFlag(opts) {
  if (opts.json !== undefined && opts.file !== undefined) throw new Error('Pass either --json or --file, not both')
  let raw
  if (opts.json !== undefined) raw = String(opts.json)
  else if (opts.file !== undefined) raw = readFileSync(path.resolve(String(opts.file)), 'utf8')
  else return undefined
  return JSON.parse(raw)
}

function readReadyOrThrow(paths) {
  if (!existsSync(paths.readyFile)) throw new Error('ready.json not found; run start first: ' + paths.readyFile)
  return JSON.parse(readFileSync(paths.readyFile, 'utf8'))
}

async function cmdStart(opts, paths) {
  if (existsSync(paths.readyFile)) {
    let prior = null
    try { prior = JSON.parse(readFileSync(paths.readyFile, 'utf8')) } catch {}
    if (prior && isPidAlive(prior.pid)) {
      return { exitCode: 1, out: { ok: false, error: 'An instance for runId ' + paths.runId + ' is already running (pid ' + prior.pid + ')' } }
    }
  }
  if (existsSync(paths.scratchDir)) removeScratchSafely(paths.runId)
  mkdirSync(paths.homeDir, { recursive: true })
  mkdirSync(paths.evidenceDir, { recursive: true })
  const repoRoot = findRepoRoot()
  const serverPath = fileURLToPath(new URL('./server.mjs', import.meta.url))
  const logFd = openSync(paths.serverLog, 'a')
  let child
  let earlyExit = null
  try {
    child = spawn(process.execPath, [serverPath, '--run-id', paths.runId, '--home', paths.homeDir], {
      cwd: paths.homeDir,
      env: { ...process.env, DSH_HOME: paths.homeDir, DSH_MEMORA_REPO_ROOT: repoRoot },
      detached: true,
      windowsHide: true,
      stdio: ['ignore', logFd, logFd],
    })
    child.on('exit', (code, signal) => { earlyExit = { code, signal } })
    child.on('error', (error) => { earlyExit = { error: String(error && error.message ? error.message : error) } })
    child.unref()
  } finally {
    closeSync(logFd)
  }

  const deadline = Date.now() + 30_000
  let ready = null
  while (Date.now() < deadline) {
    if (existsSync(paths.readyFile)) {
      try {
        const parsed = JSON.parse(readFileSync(paths.readyFile, 'utf8'))
        if (parsed && Number.isInteger(parsed.pid) && parsed.baseUrl && isPidAlive(parsed.pid)) {
          ready = parsed
          break
        }
      } catch {}
    }
    if (earlyExit) break
    await sleep(150)
  }

  if (!ready) {
    try { process.kill(child.pid, 'SIGTERM') } catch {}
    try { child.kill() } catch {}
    await sleep(300)
    try { removeScratchSafely(paths.runId) } catch {}
    let logTail = ''
    try { logTail = readFileSync(paths.serverLog, 'utf8').slice(-4000) } catch {}
    return { exitCode: 1, out: { ok: false, error: 'Server did not become ready within 30s', earlyExit, logTail } }
  }

  const launch = {
    ok: true,
    runId: paths.runId,
    pid: ready.pid,
    port: ready.port,
    baseUrl: ready.baseUrl,
    startedAt: ready.startedAt,
    scratchDir: paths.scratchDir,
    homeDir: paths.homeDir,
    evidenceDir: paths.evidenceDir,
  }
  writeJsonFile(path.join(paths.evidenceDir, 'launch.json'), launch)
  return { exitCode: 0, out: launch, saveData: launch }
}

async function cmdDoctor(opts, paths) {
  const pkg = JSON.parse(readFileSync(path.join(findRepoRoot(), 'package.json'), 'utf8'))
  const realDsh = path.resolve(homedir(), '.dsh')
  const checks = {
    infoResponds: false,
    pidMatches: false,
    homeIsolated: false,
    versionMatches: false,
    allSixToolsRegistered: false,
    panelRouteRegistered: false,
    panelTcpHttp200: false,
  }
  let ready = null
  let info = null
  let panelStatus = null
  let panelOk = false
  try { ready = readReadyOrThrow(paths) } catch {}
  if (ready) {
    try {
      const r = await fetchJson(ready.baseUrl + '/__verify/info', { timeoutMs: 3000 })
      if (r.status === 200 && r.body && r.body.ok === true) {
        checks.infoResponds = true
        info = r.body
      }
    } catch {}
  }
  if (info && ready) {
    checks.pidMatches = info.pid === ready.pid
    try {
      assertRealHomeSafe(info.dshHome)
      checks.homeIsolated =
        path.resolve(info.dshHome) === path.resolve(paths.homeDir) &&
        !isSubpath(info.dshHome, realDsh, true)
    } catch {}
    checks.versionMatches = info.version === pkg.version
    checks.allSixToolsRegistered = EXPECTED_TOOLS.every((name) => Array.isArray(info.toolNames) && info.toolNames.includes(name))
    checks.panelRouteRegistered = Array.isArray(info.panelPaths) && info.panelPaths.includes(PANEL_ROUTE_PATH)
  }
  if (ready && checks.infoResponds) {
    try {
      const pr = await fetchJson(ready.baseUrl + PANEL_ROUTE_PATH, { method: 'GET', timeoutMs: 5000 })
      panelStatus = pr.status
      panelOk = Boolean(pr.body && typeof pr.body === 'object' && pr.body.ok === true)
      checks.panelTcpHttp200 = pr.status === 200
    } catch {}
  }
  const ok = Object.values(checks).every(Boolean)
  const result = {
    ok,
    checks,
    readyPid: ready ? ready.pid : null,
    baseUrl: ready ? ready.baseUrl : null,
    expectedHome: paths.homeDir,
    expectedVersion: pkg.version,
    panelStatus,
    panelBodyOk: panelOk,
    info,
  }
  writeJsonFile(path.join(paths.evidenceDir, 'doctor.json'), result)
  return { exitCode: ok ? 0 : 1, out: result, saveData: result }
}

async function cmdTool(opts, paths) {
  if (!opts.name) throw new Error('tool requires --name')
  const ready = readReadyOrThrow(paths)
  const rawArgs = readJsonBodyFlag(opts)
  const resolvedArgs = rawArgs === undefined ? {} : resolveEvidenceRefs(rawArgs, paths.evidenceDir)
  const reqPayload = {
    name: String(opts.name),
    args: resolvedArgs,
    sessionId: opts.session !== undefined ? String(opts.session) : 'verify-session',
  }
  const r = await fetchJson(ready.baseUrl + '/__verify/tool', { method: 'POST', body: reqPayload, timeoutMs: 30_000 })
  const bodyObj = r.body && typeof r.body === 'object' ? r.body : { body: r.body }
  return {
    exitCode: r.status === 200 ? 0 : 1,
    out: { status: r.status, ...bodyObj },
    saveData: { command: 'tool', request: reqPayload, status: r.status, response: r.body },
  }
}

async function cmdHttp(opts, paths) {
  const ready = readReadyOrThrow(paths)
  const method = String(opts.method || '').toUpperCase()
  if (method !== 'GET' && method !== 'POST') throw new Error('http requires --method GET or --method POST')
  const pathWithQuery = typeof opts.path === 'string' ? opts.path : ''
  if (!pathWithQuery.startsWith('/')) throw new Error('http requires --path starting with /')
  if (pathWithQuery.startsWith('/__verify/') || new URL(pathWithQuery, 'http://127.0.0.1').pathname.startsWith('/__verify/')) {
    throw new Error('http refuses /__verify/ bridge paths; use tool/session-event commands for bridge calls')
  }
  const rawBody = readJsonBodyFlag(opts)
  const bodyObj = rawBody === undefined ? undefined : resolveEvidenceRefs(rawBody, paths.evidenceDir)
  const r = await fetchJson(ready.baseUrl + pathWithQuery, {
    method,
    body: method === 'POST' && bodyObj !== undefined ? bodyObj : undefined,
    timeoutMs: 30_000,
  })
  return {
    exitCode: 0,
    out: { status: r.status, body: r.body },
    saveData: { command: 'http', request: { method, path: pathWithQuery, body: bodyObj ?? null }, status: r.status, body: r.body },
  }
}

async function cmdDb(opts, paths) {
  const rows = runSelectSql(paths.homeDir, opts.sql)
  return { exitCode: 0, out: { ok: true, rows }, saveData: { sql: String(opts.sql), rows } }
}

async function cmdFile(opts, paths) {
  if (typeof opts.rel !== 'string' || opts.rel.trim() === '') throw new Error('file requires --rel')
  const homeAbs = path.resolve(paths.homeDir)
  const target = path.resolve(homeAbs, opts.rel)
  if (!isSubpath(target, homeAbs, false)) throw new Error('--rel escapes home directory')
  const exists = existsSync(target) && statSync(target).isFile()
  let content = ''
  let sha256 = null
  if (exists) {
    const realHome = realpathSync(homeAbs)
    if (!isSubpath(realpathSync(target), realHome, false)) throw new Error('--rel symlink escapes home directory')
    const buf = readFileSync(target)
    sha256 = createHash('sha256').update(buf).digest('hex')
    content = buf.toString('utf8')
  }
  const summary = { exists, sha256, chars: content.length, preview: content.slice(0, 300) }
  return {
    exitCode: 0,
    out: summary,
    saveData: { rel: opts.rel, path: target, ...summary, content: exists ? content : null },
  }
}

async function cmdSessionEvent(opts, paths) {
  if (!opts.file) throw new Error('session-event requires --file <jsonArrayPath>')
  const filePath = path.resolve(String(opts.file))
  const events = JSON.parse(readFileSync(filePath, 'utf8'))
  if (!Array.isArray(events)) throw new Error('session-event --file must contain a JSON array of events')
  const ready = readReadyOrThrow(paths)
  const sessionId = opts.session !== undefined ? String(opts.session) : 'verify-session'
  const r = await fetchJson(ready.baseUrl + '/__verify/session-event', {
    method: 'POST',
    body: { sessionId, events },
    timeoutMs: 30_000,
  })
  const bodyObj = r.body && typeof r.body === 'object' ? r.body : { body: r.body }
  return {
    exitCode: r.status === 200 ? 0 : 1,
    out: { status: r.status, ...bodyObj },
    saveData: { sessionId, eventCount: events.length, status: r.status, response: r.body },
  }
}

async function cmdWaitDb(opts, paths) {
  if (opts.min === undefined) throw new Error('wait-db requires --min <n>')
  const min = Number(opts.min)
  if (!Number.isFinite(min)) throw new Error('--min must be a number')
  const timeoutMs = opts['timeout-ms'] !== undefined ? Number(opts['timeout-ms']) : 20_000
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) throw new Error('--timeout-ms must be a non-negative number')
  const started = Date.now()
  const attemptLog = []
  let lastRows = []
  let reached = false
  while (true) {
    const now = Date.now()
    let rows = []
    let errorText
    try {
      rows = runSelectSql(paths.homeDir, opts.sql)
    } catch (error) {
      errorText = String(error && error.message ? error.message : error)
    }
    const n = Number(rows && rows[0] && rows[0].n !== undefined ? rows[0].n : 0)
    if (!errorText && n >= min) {
      lastRows = rows
      reached = true
      attemptLog.push({ at: new Date(now).toISOString(), elapsedMs: now - started, n, reached: true, rows })
      break
    }
    lastRows = rows
    attemptLog.push({ at: new Date(now).toISOString(), elapsedMs: now - started, n, reached: false, ...(errorText ? { error: errorText } : { rows }) })
    if (now - started >= timeoutMs) break
    await sleep(200)
  }
  const outN = Number(lastRows && lastRows[0] && lastRows[0].n !== undefined ? lastRows[0].n : 0)
  return {
    exitCode: reached ? 0 : 1,
    out: { ok: reached, reached, n: outN, rows: lastRows, attempts: attemptLog.length },
    saveData: { sql: String(opts.sql), min, timeoutMs, reached, attempts: attemptLog.length, finalRows: lastRows, attemptLog },
  }
}

async function cmdStop(opts, paths) {
  let ready = null
  try { ready = readReadyOrThrow(paths) } catch {}
  let killed = false
  let alreadyStopped = false
  if (ready) {
    if (!isPidAlive(ready.pid)) {
      alreadyStopped = true
    } else {
      let info = null
      try {
        const r = await fetchJson(ready.baseUrl + '/__verify/info', { timeoutMs: 2000 })
        if (r.status === 200 && r.body && r.body.ok === true) info = r.body
      } catch {}
      const verified =
        info &&
        info.pid === ready.pid &&
        typeof info.dshHome === 'string' &&
        path.resolve(info.dshHome) === path.resolve(paths.homeDir)
      if (!verified) {
        const refused = { ok: false, error: 'Refusing to kill pid ' + ready.pid + ': live /__verify/info did not verify pid and home', scratchExistedAfter: true, evidencePreserved: existsSync(paths.evidenceDir) }
        writeJsonFile(path.join(paths.evidenceDir, 'cleanup.json'), refused)
        return { exitCode: 1, out: refused, saveData: refused }
      }
      try { process.kill(ready.pid, 'SIGTERM'); killed = true } catch {}
      const deadline = Date.now() + 8000
      while (Date.now() < deadline && isPidAlive(ready.pid)) await sleep(150)
    }
  }
  const stillAlive = ready ? isPidAlive(ready.pid) : false
  if (!stillAlive) removeScratchSafely(paths.runId)
  const scratchExistedAfter = existsSync(paths.scratchDir)
  const evidencePreserved = existsSync(paths.evidenceDir)
  const result = {
    ok: !stillAlive && !scratchExistedAfter && evidencePreserved,
    runId: paths.runId,
    killed,
    alreadyStopped,
    processGone: !stillAlive,
    scratchExistedAfter,
    evidencePreserved,
    evidenceDir: paths.evidenceDir,
  }
  writeJsonFile(path.join(paths.evidenceDir, 'cleanup.json'), result)
  return { exitCode: result.ok ? 0 : 1, out: result, saveData: result }
}

const HANDLERS = {
  start: cmdStart,
  doctor: cmdDoctor,
  tool: cmdTool,
  http: cmdHttp,
  db: cmdDb,
  file: cmdFile,
  'session-event': cmdSessionEvent,
  'wait-db': cmdWaitDb,
  stop: cmdStop,
}

async function main() {
  const rawArgv = process.argv.slice(2)
  const opts = parseArgv(rawArgv)
  const command = opts._[0]
  if (!command || !Object.hasOwn(HANDLERS, command)) {
    process.stderr.write('Usage: cli.mjs <start|doctor|tool|http|db|file|session-event|wait-db|stop> --run-id <id> [options]\n')
    process.exit(2)
  }
  let paths
  try {
    assertRunId(String(opts['run-id'] || ''))
    paths = runPaths(opts['run-id'])
    if (opts.save !== undefined && opts.save !== true) assertLabel(String(opts.save))
    else if (opts.save === true) throw new Error('--save requires a label')
  } catch (error) {
    process.stderr.write(String(error && error.message ? error.message : error) + '\n')
    process.exit(2)
  }

  let exitCode = 1
  let out
  let saveData
  try {
    const res = await HANDLERS[command](opts, paths)
    exitCode = res.exitCode
    out = res.out
    saveData = res.saveData !== undefined ? res.saveData : res.out
  } catch (error) {
    exitCode = 1
    out = { ok: false, error: String(error && error.message ? error.message : error) }
    saveData = out
  }

  if (opts.save !== undefined) {
    try { saveLabel(paths, String(opts.save), saveData) } catch (error) {
      exitCode = 1
      out = { ...out, saveError: String(error && error.message ? error.message : error) }
    }
  }
  try {
    appendTranscript(paths, {
      command,
      argv: rawArgv,
      exitCode,
      summary: {
        ok: out && typeof out.ok === 'boolean' ? out.ok : exitCode === 0,
        status: out && typeof out.status === 'number' ? out.status : undefined,
        rows: out && Array.isArray(out.rows) ? out.rows.length : undefined,
      },
    })
  } catch {}

  process.stdout.write(JSON.stringify(out, (_k, v) => (typeof v === 'bigint' ? Number(v) : v)) + '\n')
  process.exit(exitCode)
}

void main()
