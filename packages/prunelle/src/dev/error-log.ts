// Persists the last dev build error, child crash, and recent runtime errors in an append-only journal, `.prunelle-dev/last-errors.jsonl`,
// so `prunelle mcp` (`dev_errors` tool) can inspect live dev failures without touching `dist/` or tracked files.

import type { ServerErrorInfo } from '../plugins/index'
import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

export interface DevErrorEntry {
  kind: 'build' | 'runtime' | 'crash'
  timestamp: string
  message: string
  source?: string | undefined
  method?: string | undefined
  path?: string | undefined
}

export interface DevErrorLog {
  updatedAt: string
  buildError?: string | undefined
  crashError?: string | undefined
  runtimeErrors: DevErrorEntry[]
}

const MAX_RUNTIME_ERRORS = 20
/** Past this size the journal is folded back to its current state. */
const COMPACT_BYTES = 256 * 1024

/** One line of the journal: a build or crash message (none clears it), or a runtime error. */
type JournalRecord =
  | { op: 'build' | 'crash', at: string, message?: string | undefined }
  | { op: 'runtime', at: string, entry: DevErrorEntry }

function errorLogPath(root: string): string {
  return join(resolve(root), '.prunelle-dev', 'last-errors.jsonl')
}

function isDevErrorEntry(value: unknown): value is DevErrorEntry {
  if (typeof value !== 'object' || value === null)
    return false
  const rec = value as Record<string, unknown>
  return (rec.kind === 'build' || rec.kind === 'runtime' || rec.kind === 'crash')
    && typeof rec.timestamp === 'string'
    && typeof rec.message === 'string'
}

function parseRecord(line: string): JournalRecord | undefined {
  try {
    const rec = JSON.parse(line) as Record<string, unknown>
    if (typeof rec.at !== 'string')
      return undefined
    if ((rec.op === 'build' || rec.op === 'crash') && (rec.message === undefined || typeof rec.message === 'string'))
      return { op: rec.op, at: rec.at, message: rec.message }
    if (rec.op === 'runtime' && isDevErrorEntry(rec.entry))
      return { op: 'runtime', at: rec.at, entry: rec.entry }
  }
  catch {
    // A line cut by a crash is skipped; the rest of the journal still reads.
    return undefined
  }
  return undefined
}

/** Folds the journal lines, in order, into the state they leave. */
function foldJournal(text: string): DevErrorLog | undefined {
  let log: DevErrorLog | undefined
  for (const line of text.split('\n')) {
    const rec = line === '' ? undefined : parseRecord(line)
    if (rec === undefined)
      continue
    log ??= { updatedAt: rec.at, runtimeErrors: [] }
    log.updatedAt = rec.at
    if (rec.op === 'runtime') {
      log.runtimeErrors.push(rec.entry)
      if (log.runtimeErrors.length > MAX_RUNTIME_ERRORS)
        log.runtimeErrors.shift()
      continue
    }
    const key = rec.op === 'build' ? 'buildError' : 'crashError'
    if (rec.message !== undefined && rec.message.length > 0)
      log[key] = rec.message
    else
      delete log[key]
  }
  return log
}

/** Reads `.prunelle-dev/last-errors.jsonl` safely, returning `undefined` when missing or unreadable. */
export function readDevErrorLog(root: string): DevErrorLog | undefined {
  try {
    return foldJournal(readFileSync(errorLogPath(root), 'utf8'))
  }
  catch {
    return undefined
  }
}

/** The records that rebuild `log`, for a compacted journal. */
function recordsOf(log: DevErrorLog): JournalRecord[] {
  return [
    ...(log.buildError !== undefined ? [{ op: 'build', at: log.updatedAt, message: log.buildError } as const] : []),
    ...(log.crashError !== undefined ? [{ op: 'crash', at: log.updatedAt, message: log.crashError } as const] : []),
    ...log.runtimeErrors.map(entry => ({ op: 'runtime', at: entry.timestamp, entry }) as const),
  ]
}

/**
 * Appends one record. A short `O_APPEND` write lands whole, so two processes (the supervisor and its child) never overwrite each other.
 * Only a journal past `COMPACT_BYTES` is rewritten, through a temp file.
 */
function appendRecord(root: string, rec: JournalRecord): void {
  const file = errorLogPath(root)
  try {
    mkdirSync(dirname(file), { recursive: true })
    appendFileSync(file, `${JSON.stringify(rec)}\n`, 'utf8')
    if (statSync(file).size <= COMPACT_BYTES)
      return
    const log = foldJournal(readFileSync(file, 'utf8'))
    if (log === undefined)
      return
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
    writeFileSync(tmp, recordsOf(log).map(r => `${JSON.stringify(r)}\n`).join(''), 'utf8')
    renameSync(tmp, file)
  }
  catch {
    // The log is a convenience for `prunelle mcp`; a read-only folder must not take the dev server down.
    return
  }
}

/** Records or clears the active dev build error (passing `undefined` clears it after a successful build). */
export function recordDevBuildError(root: string, message: string | undefined): void {
  appendRecord(root, { op: 'build', at: new Date().toISOString(), message })
}

/** Records or clears the active dev child crash message (passing `undefined` clears it once the child is ready). */
export function recordDevCrashError(root: string, message: string | undefined): void {
  appendRecord(root, { op: 'crash', at: new Date().toISOString(), message })
}

/** Appends a runtime error to `.prunelle-dev/last-errors.jsonl`; reading keeps the last 20. */
export function recordDevRuntimeError(root: string, entry: Omit<DevErrorEntry, 'kind' | 'timestamp'>): void {
  const at = new Date().toISOString()
  appendRecord(root, {
    op: 'runtime',
    at,
    entry: {
      kind: 'runtime',
      timestamp: at,
      message: entry.message,
      ...(entry.source !== undefined ? { source: entry.source } : {}),
      ...(entry.method !== undefined ? { method: entry.method } : {}),
      ...(entry.path !== undefined ? { path: entry.path } : {}),
    },
  })
}

function safePathname(rawUrl: string): string {
  try {
    return new URL(rawUrl).pathname
  }
  catch {
    return rawUrl
  }
}

/** Builds an `errorSink` callback for `devServer` that records unhandled runtime errors into `.prunelle-dev/last-errors.jsonl`. */
export function createDevRuntimeErrorSink(root: string): (info: ServerErrorInfo) => void {
  return (info) => {
    const message = info.error instanceof Error ? info.error.stack ?? info.error.message : String(info.error)
    recordDevRuntimeError(root, {
      message,
      source: info.source,
      method: info.request.method,
      path: safePathname(info.request.url),
    })
  }
}
