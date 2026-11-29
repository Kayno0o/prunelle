// `prunelle render <url>`: render a route or API endpoint in-process via `testApp()` without binding a port or touching `dist/`.

import type { PrunellePlugin } from '../plugins/types'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { isNotSourceDir, relPosix, walkFiles } from '../build/files'
import { processSuffix } from '../build/output'
import { ensureCacheGitignore } from '../build/precompress'
import { SERVER_ENTRY_FILE } from '../build/server-entry'
import { loadConfig } from '../plugins/load'
import { testApp } from '../test/index'

const ABSOLUTE_URL_RE = /^https?:\/\//i
const CONFIG_FILES = ['prunelle.config.ts', 'prunelle.config.js', 'prunelle.config.mjs'] as const
const CUSTOM_ROUTES_DIR_RE = /\broutesDir\s*:\s*['"]([^'"]+)['"]/
const CUSTOM_PUBLIC_DIR_RE = /\bpublicDir\s*:\s*['"]([^'"]+)['"]/
const SAFE_ORIGIN_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])
const RENDER_LOCK_STALE_MS = 120_000
const RENDER_LOCK_TIMEOUT_MS = 60_000
const RENDER_LOCK_POLL_MS = 25

const STATUS_TEXT: Record<number, string> = {
  200: 'OK',
  201: 'Created',
  202: 'Accepted',
  204: 'No Content',
  301: 'Moved Permanently',
  302: 'Found',
  303: 'See Other',
  304: 'Not Modified',
  307: 'Temporary Redirect',
  308: 'Permanent Redirect',
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  405: 'Method Not Allowed',
  409: 'Conflict',
  413: 'Payload Too Large',
  422: 'Unprocessable Content',
  429: 'Too Many Requests',
  500: 'Internal Server Error',
  502: 'Bad Gateway',
  503: 'Service Unavailable',
}

export interface RenderUrlOptions {
  root: string
  url: string
  method?: string | undefined
  body?: string | undefined
  headers?: readonly string[] | undefined
  cookies?: readonly string[] | undefined
  includeHeaders?: boolean | undefined
  fresh?: boolean | undefined
}

export interface RenderUrlResult {
  status: number
  statusText: string
  headers: Record<string, string>
  setCookies: string[]
  body: string
  /** Lossless raw response bytes (for binary responses, `body` holds base64 instead of UTF-8-corrupted text). */
  bodyBytes?: Uint8Array | undefined
  /** True when the response content-type is binary (non-text, non-JSON, non-XML, non-SVG). */
  isBinary?: boolean | undefined
  ok: boolean
  reusedBuild: boolean
  errors: string[]
}

function normalizeTargetUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim()
  if (trimmed.length === 0)
    throw new Error('prunelle render: URL cannot be empty')

  if (ABSOLUTE_URL_RE.test(trimmed)) {
    try {
      return new URL(trimmed).href
    }
    catch {
      throw new Error(`prunelle render: invalid URL "${rawUrl}"`)
    }
  }

  const normalized = trimmed.startsWith('/') ? trimmed : `/${trimmed}`
  try {
    void new URL(normalized, 'http://localhost')
  }
  catch {
    throw new Error(`prunelle render: invalid URL "${rawUrl}"`)
  }
  return normalized
}

function buildRequestHeaders(
  rawHeaders: readonly string[] | undefined,
  rawCookies: readonly string[] | undefined,
  method: string,
  targetUrl: string,
): Headers {
  const headers = new Headers()

  for (const raw of rawHeaders ?? []) {
    const colon = raw.indexOf(':')
    if (colon <= 0)
      throw new Error(`prunelle render: invalid header "${raw}" (expected "Name: Value")`)
    const name = raw.slice(0, colon).trim()
    if (name.length === 0)
      throw new Error(`prunelle render: invalid header "${raw}" (expected "Name: Value")`)
    const value = raw.slice(colon + 1).trim()
    headers.append(name, value)
  }

  if (rawCookies !== undefined && rawCookies.length > 0) {
    const joined = rawCookies.join('; ')
    const existing = headers.get('cookie')
    headers.set('cookie', existing !== null && existing.length > 0 ? `${existing}; ${joined}` : joined)
  }

  if (!SAFE_ORIGIN_METHODS.has(method) && !headers.has('origin')) {
    const origin = ABSOLUTE_URL_RE.test(targetUrl) ? new URL(targetUrl).origin : 'http://localhost'
    headers.set('origin', origin)
  }

  return headers
}

function isBinaryContentType(contentType: string | null): boolean {
  if (contentType === null)
    return false
  const mime = (contentType.split(';')[0] ?? '').trim().toLowerCase()
  if (mime === '' || mime.startsWith('text/'))
    return false
  if (mime === 'application/json' || mime.endsWith('+json'))
    return false
  if (mime === 'application/xml' || mime.endsWith('+xml'))
    return false
  if (mime === 'application/javascript' || mime === 'application/ecmascript' || mime === 'application/x-www-form-urlencoded')
    return false
  return true
}

function resolvePluginWatchPaths(plugin: PrunellePlugin, root: string): string[] {
  if (plugin.watchPaths === undefined)
    return []
  try {
    return typeof plugin.watchPaths === 'function' ? plugin.watchPaths(root) : plugin.watchPaths
  }
  catch {
    return []
  }
}

async function collectSourceInputs(root: string): Promise<{ dirs: string[], files: string[] }> {
  const dirs = new Set<string>([
    resolve(root, 'src'),
    resolve(root, 'public'),
    resolve(root, 'content'),
    resolve(root, 'messages'),
  ])
  const files = new Set<string>()
  for (const file of CONFIG_FILES) {
    const full = join(root, file)
    if (!existsSync(full))
      continue
    const text = readFileSync(full, 'utf8')
    const routesMatch = CUSTOM_ROUTES_DIR_RE.exec(text)
    if (routesMatch?.[1] !== undefined)
      dirs.add(resolve(root, routesMatch[1]))
    const publicMatch = CUSTOM_PUBLIC_DIR_RE.exec(text)
    if (publicMatch?.[1] !== undefined)
      dirs.add(resolve(root, publicMatch[1]))
  }

  try {
    const config = await loadConfig(root)
    if (config.routesDir !== undefined)
      dirs.add(resolve(root, config.routesDir))
    if (config.publicDir !== undefined)
      dirs.add(resolve(root, config.publicDir))
    for (const plugin of config.plugins ?? []) {
      for (const watchPath of resolvePluginWatchPaths(plugin, root)) {
        const full = resolve(root, watchPath)
        const st = statSync(full, { throwIfNoEntry: false })
        if (st?.isFile())
          files.add(full)
        else if (st?.isDirectory())
          dirs.add(full)
      }
    }
  }
  catch {
    // Broken configs will be surfaced cleanly by build(); fall back to static directory scan for the stamp.
    return { dirs: [...dirs], files: [...files] }
  }

  return { dirs: [...dirs], files: [...files] }
}

async function computeSourceStamp(root: string): Promise<string> {
  const { dirs, files: watchedFiles } = await collectSourceInputs(root)
  const files = new Set<string>(watchedFiles)

  for (const name of [...CONFIG_FILES, 'package.json']) {
    const full = join(root, name)
    const st = statSync(full, { throwIfNoEntry: false })
    if (st !== undefined && st.isFile())
      files.add(full)
  }

  for (const dir of dirs) {
    for (const file of walkFiles(dir, { skipDir: isNotSourceDir, keep: entry => entry.isFile() }))
      files.add(file)
  }

  const entries: string[] = []
  for (const file of files) {
    const st = statSync(file, { throwIfNoEntry: false })
    if (st !== undefined)
      entries.push(`${relPosix(root, file)}:${st.mtimeMs}:${st.size}`)
  }
  entries.sort()
  return entries.join('\n')
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  }
  catch (err) {
    return err instanceof Error && 'code' in err && err.code === 'EPERM'
  }
}

function tryClearStaleLock(lockFile: string): void {
  const st = statSync(lockFile, { throwIfNoEntry: false })
  if (st === undefined)
    return
  let pid = Number.NaN
  try {
    pid = Number.parseInt(readFileSync(lockFile, 'utf8').trim(), 10)
  }
  catch {
    return
  }
  const deadForeignPid = Number.isInteger(pid) && pid > 0 && pid !== process.pid && !isProcessAlive(pid)
  const expired = Date.now() - st.mtimeMs > RENDER_LOCK_STALE_MS
  if (deadForeignPid || expired)
    rmSync(lockFile, { force: true })
}

async function acquireRenderLock(cacheRoot: string): Promise<() => void> {
  mkdirSync(cacheRoot, { recursive: true })
  const lockFile = join(cacheRoot, 'render-build.lock')
  const deadline = Date.now() + RENDER_LOCK_TIMEOUT_MS
  while (true) {
    try {
      writeFileSync(lockFile, String(process.pid), { flag: 'wx' })
      return () => {
        rmSync(lockFile, { force: true })
      }
    }
    catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST')
        throw err
      tryClearStaleLock(lockFile)
      if (Date.now() >= deadline)
        throw new Error(`prunelle render: timed out waiting for ${lockFile}: remove the lock file if no other render is running.`)
      await Bun.sleep(RENDER_LOCK_POLL_MS)
    }
  }
}

function writeStampAtomic(stampFile: string, content: string): void {
  const tmpFile = `${stampFile}.${processSuffix()}.tmp`
  writeFileSync(tmpFile, content, 'utf8')
  renameSync(tmpFile, stampFile)
}

function readStamp(stampFile: string): string | undefined {
  if (!existsSync(stampFile))
    return undefined
  try {
    return readFileSync(stampFile, 'utf8')
  }
  catch {
    return undefined
  }
}

function extractResponseHeaders(res: Response): { headers: Record<string, string>, setCookies: string[] } {
  const setCookies = res.headers.getSetCookie?.() ?? []
  const headers: Record<string, string> = {}
  for (const [key, value] of res.headers.entries()) {
    if (key.toLowerCase() === 'set-cookie')
      continue
    headers[key] = value
  }
  return { headers, setCookies }
}

/** The method `renderUrl` sends: `method` upper-cased, else POST with a body and GET without. */
export function renderMethod(method: string | undefined, body: string | undefined): string {
  if (method !== undefined && method.trim().length > 0)
    return method.trim().toUpperCase()
  return body !== undefined ? 'POST' : 'GET'
}

/** Whether a render with `method` only reads: GET, HEAD or OPTIONS. */
export function isReadOnlyRenderMethod(method: string): boolean {
  return SAFE_ORIGIN_METHODS.has(method)
}

/** Renders a URL against the Prunelle app under `options.root` in-process, reusing a cached build under `.prunelle-cache/render-build` when sources are unchanged. */
export async function renderUrl(options: RenderUrlOptions): Promise<RenderUrlResult> {
  const root = resolve(options.root)
  const targetUrl = normalizeTargetUrl(options.url)
  const method = renderMethod(options.method, options.body)
  const headers = buildRequestHeaders(options.headers, options.cookies, method, targetUrl)

  const cacheRoot = join(root, '.prunelle-cache')
  const renderOutDir = join(cacheRoot, 'render-build')
  const stampFile = join(renderOutDir, '.render-stamp')
  const manifestFile = join(renderOutDir, 'manifest.json')
  const entryFile = join(renderOutDir, 'server', SERVER_ENTRY_FILE)

  const sourceStamp = await computeSourceStamp(root)
  ensureCacheGitignore(cacheRoot)
  const releaseLock = await acquireRenderLock(cacheRoot)

  try {
    const canReuse = options.fresh !== true
      && existsSync(manifestFile)
      && existsSync(entryFile)
      && readStamp(stampFile) === sourceStamp

    const app = await testApp({
      root,
      outDir: renderOutDir,
      prebuilt: canReuse,
      prerender: false,
    })

    try {
      if (!canReuse)
        writeStampAtomic(stampFile, sourceStamp)

      const reqInit: RequestInit = method !== 'GET' && method !== 'HEAD' && options.body !== undefined
        ? { method, headers, body: options.body }
        : { method, headers }
      const res = await app.fetch(targetUrl, reqInit)
      const bodyBytes = new Uint8Array(await res.arrayBuffer())
      const isBinary = isBinaryContentType(res.headers.get('content-type'))
      const body = isBinary ? Buffer.from(bodyBytes).toString('base64') : new TextDecoder().decode(bodyBytes)
      const { headers: resHeaders, setCookies } = extractResponseHeaders(res)
      const statusText = res.statusText.length > 0 ? res.statusText : (STATUS_TEXT[res.status] ?? '')

      return {
        status: res.status,
        statusText,
        headers: resHeaders,
        setCookies,
        body,
        bodyBytes,
        isBinary,
        ok: res.status >= 200 && res.status < 400,
        reusedBuild: canReuse,
        errors: [...app.errors],
      }
    }
    finally {
      await app.dispose()
    }
  }
  finally {
    releaseLock()
  }
}

function formatRenderHeaderBlock(result: RenderUrlResult): string {
  const statusLine = result.statusText.length > 0
    ? `HTTP/1.1 ${result.status} ${result.statusText}`
    : `HTTP/1.1 ${result.status}`
  const lines = [statusLine]

  for (const [name, value] of Object.entries(result.headers)) {
    if (name.toLowerCase() === 'set-cookie')
      continue
    lines.push(`${name}: ${value}`)
  }
  for (const cookie of result.setCookies)
    lines.push(`set-cookie: ${cookie}`)

  return `${lines.join('\n')}\n\n`
}

/** Formats a `RenderUrlResult`, prepending the HTTP status line and headers when `includeHeaders` is true (`-i`). */
export function formatRenderResult(result: RenderUrlResult, includeHeaders: boolean): string {
  if (!includeHeaders)
    return result.body
  return `${formatRenderHeaderBlock(result)}${result.body}`
}

/** Encodes a `RenderUrlResult` as raw bytes so binary payloads (PNG, PDF, WASM, etc.) reach stdout without UTF-8 corruption. */
export function formatRenderResultBytes(result: RenderUrlResult, includeHeaders: boolean): Uint8Array {
  const payload = result.bodyBytes ?? new TextEncoder().encode(result.body)
  if (!includeHeaders)
    return payload
  const headerBytes = new TextEncoder().encode(formatRenderHeaderBlock(result))
  const combined = new Uint8Array(headerBytes.byteLength + payload.byteLength)
  combined.set(headerBytes, 0)
  combined.set(payload, headerBytes.byteLength)
  return combined
}

/** Writes a `RenderUrlResult` to stdout (or a custom writer), emitting raw bytes for binary responses and UTF-8 text otherwise. */
export function writeRenderResult(
  result: RenderUrlResult,
  includeHeaders: boolean,
  write: (chunk: string | Uint8Array) => unknown = chunk => process.stdout.write(chunk),
): void {
  if (result.isBinary === true) {
    write(formatRenderResultBytes(result, includeHeaders))
    return
  }
  const out = formatRenderResult(result, includeHeaders)
  write(out.endsWith('\n') || out.length === 0 ? out : `${out}\n`)
}
