/** Shared Node-builtin helpers for the verify-dsh-memora harness (no domain logic). */

import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir, homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

export const PANEL_ROUTE_PATH = '/api/dsh-mind/memory'
export const RUN_ID_RE = /^[A-Za-z0-9_-]{1,64}$/
export const LABEL_RE = /^[A-Za-z0-9_-]+$/
export const EXPECTED_TOOLS = Object.freeze([
  'mind_global_note_write',
  'mind_identity_write',
  'mind_memory_manage',
  'mind_memory_search',
  'mind_project_note_write',
  'mind_soul_write',
])

export function assertRunId(runId) {
  if (typeof runId !== 'string' || !RUN_ID_RE.test(runId)) {
    throw new Error('Invalid --run-id (expected /^[A-Za-z0-9_-]{1,64}$/)')
  }
  return runId
}

export function assertLabel(label) {
  if (typeof label !== 'string' || !LABEL_RE.test(label)) {
    throw new Error('Invalid --save label (expected /^[A-Za-z0-9_-]+$/)')
  }
  return label
}

export function isSubpath(child, parent, allowEqual = true) {
  const rel = path.relative(path.resolve(parent), path.resolve(child))
  if (rel === '') return allowEqual
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel)
}

function packageName(dir) {
  try {
    return JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')).name
  } catch {
    return undefined
  }
}

export function findRepoRoot() {
  const override = process.env.DSH_MEMORA_REPO_ROOT
  if (typeof override === 'string' && override.trim() !== '') {
    const resolved = path.resolve(override)
    if (packageName(resolved) !== 'dsh-memora') {
      throw new Error('DSH_MEMORA_REPO_ROOT does not point to a dsh-memora package: ' + resolved)
    }
    return resolved
  }
  let dir = path.dirname(fileURLToPath(import.meta.url))
  while (true) {
    if (packageName(dir) === 'dsh-memora') return dir
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  throw new Error('Could not find dsh-memora package.json walking up from ' + import.meta.url)
}

export function evidenceRoot() {
  return path.resolve(process.env.DSH_MEMORA_VERIFY_EVIDENCE || path.join(tmpdir(), 'dsh-memora-verify-evidence'))
}

export function scratchRoot() {
  return path.resolve(path.join(tmpdir(), 'dsh-memora-verify-runs'))
}

export function runPaths(runId) {
  assertRunId(runId)
  const scratchDir = path.join(scratchRoot(), runId)
  return {
    runId,
    scratchDir,
    homeDir: path.join(scratchDir, 'home'),
    readyFile: path.join(scratchDir, 'ready.json'),
    evidenceDir: path.join(evidenceRoot(), runId),
    transcriptFile: path.join(evidenceRoot(), runId, 'transcript.jsonl'),
    serverLog: path.join(evidenceRoot(), runId, 'server.log'),
  }
}

export function assertRealHomeSafe(homeDir) {
  const abs = path.resolve(homeDir)
  const realDsh = path.resolve(homedir(), '.dsh')
  if (!isSubpath(abs, path.resolve(tmpdir()), false)) {
    throw new Error('Refusing home outside os.tmpdir(): ' + abs)
  }
  if (isSubpath(abs, realDsh, true) || isSubpath(realDsh, abs, true)) {
    throw new Error('Refusing home overlapping real ~/.dsh: ' + abs)
  }
  return abs
}

export function removeScratchSafely(runId) {
  assertRunId(runId)
  const target = path.resolve(path.join(scratchRoot(), runId))
  const root = path.resolve(scratchRoot())
  if (path.dirname(target) !== root || path.basename(target) !== runId || !target.endsWith(runId)) {
    throw new Error('Refusing unsafe scratch removal: ' + target)
  }
  rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}

export function writeJsonFile(file, data) {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(data, jsonReplacer, 2) + '\n', 'utf8')
}

function jsonReplacer(_key, value) {
  return typeof value === 'bigint' ? Number(value) : value
}

export function saveLabel(paths, label, data) {
  assertLabel(label)
  const file = path.join(paths.evidenceDir, label + '.json')
  writeJsonFile(file, data)
  return file
}

export function appendTranscript(paths, entry) {
  mkdirSync(paths.evidenceDir, { recursive: true })
  appendFileSync(paths.transcriptFile, JSON.stringify({ at: new Date().toISOString(), runId: paths.runId, ...entry }, jsonReplacer) + '\n', 'utf8')
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error && error.code === 'EPERM'
  }
}

export async function fetchJson(url, { method = 'GET', body, headers = {}, timeoutMs = 5000 } = {}) {
  const init = { method, headers: { ...headers }, signal: AbortSignal.timeout(timeoutMs) }
  if (body !== undefined) {
    init.headers['content-type'] = init.headers['content-type'] || 'application/json'
    init.body = typeof body === 'string' ? body : JSON.stringify(body)
  }
  const res = await fetch(url, init)
  const text = await res.text()
  let parsed = text
  try { parsed = JSON.parse(text) } catch {}
  return { status: res.status, ok: res.ok, body: parsed, text }
}

export function runSelectSql(homeDir, sql) {
  if (typeof sql !== 'string') throw new Error('--sql is required')
  let trimmed = sql.trim()
  if (!/^SELECT\b/i.test(trimmed)) throw new Error('Only read-only SELECT statements are allowed')
  if (trimmed.endsWith(';')) trimmed = trimmed.slice(0, -1).trim()
  if (trimmed.includes(';')) throw new Error('Internal semicolons are forbidden in --sql')
  const dbPath = path.resolve(homeDir, 'mind', 'mind.db')
  if (!isSubpath(dbPath, path.resolve(homeDir), false) || !existsSync(dbPath)) {
    throw new Error('Isolated mind.db not found: ' + dbPath)
  }
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    return db.prepare(trimmed).all()
  } finally {
    db.close()
  }
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor'])

function lookupPath(root, pathSpec, label) {
  const parts = Array.isArray(pathSpec) ? pathSpec.map(String) : String(pathSpec).split('.').filter(Boolean)
  let cur = root
  for (const part of parts) {
    if (FORBIDDEN_KEYS.has(part) || cur === null || typeof cur !== 'object' || !(part in cur)) {
      throw new Error('Evidence ref path not found for label ' + label + ': ' + String(pathSpec))
    }
    cur = cur[part]
  }
  if (cur === undefined) throw new Error('Evidence ref resolved to undefined for label ' + label)
  return structuredClone(cur)
}

export function resolveEvidenceRefs(value, evidenceDir) {
  if (Array.isArray(value)) return value.map((item) => resolveEvidenceRefs(item, evidenceDir))
  if (value !== null && typeof value === 'object') {
    if (typeof value.$from === 'string') {
      assertLabel(value.$from)
      const file = path.join(evidenceDir, value.$from + '.json')
      if (!existsSync(file)) throw new Error('Evidence ref file does not exist: ' + file)
      const saved = JSON.parse(readFileSync(file, 'utf8'))
      return lookupPath(saved, value.path, value.$from)
    }
    const out = {}
    for (const [k, v] of Object.entries(value)) out[k] = resolveEvidenceRefs(v, evidenceDir)
    return out
  }
  return value
}

export function parseArgv(argv) {
  const out = { _: [] }
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]
    if (token.startsWith('--')) {
      const eq = token.indexOf('=')
      if (eq !== -1) {
        out[token.slice(2, eq)] = token.slice(eq + 1)
      } else {
        const key = token.slice(2)
        const next = argv[i + 1]
        if (next !== undefined && !next.startsWith('--')) {
          out[key] = next
          i++
        } else {
          out[key] = true
        }
      }
    } else {
      out._.push(token)
    }
  }
  return out
}
