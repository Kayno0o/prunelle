// Standalone `--static` directory server (used when `outDir` holds exported HTML without `manifest.json`): every file is listed once at startup, so a request is a map lookup.

import type { FSWatcher } from 'node:fs'
import type { LogConfig, PrunellePlugin, ServerErrorInfo } from '../plugins/index'
import type { NavigationConfig } from '../ssr/navigation'
import type { CorsConfig } from './cors'
import type { PrunelleApp, PrunelleServer, ServeOptions } from './http'
import type { SecurityHeadersOptions, TrustProxy } from './security'
import type { FileSource, ServedFile } from './served-file'
import { readdirSync, readFileSync, realpathSync, statSync, watch } from 'node:fs'
import { extname, join, resolve } from 'node:path'
import { isInside } from '../build/is-inside'
import { resolvePlugins } from '../plugins/index'
import { createNavigation, cspSha256 } from '../ssr/navigation'
import { staticMime } from './assets'
import { CompressionCache, isCompressibleType } from './compress'
import { withCorsSetting } from './cors'
import { createErrorNotifier } from './errors'
import { applyHstsHeader } from './http'
import { createRequestObserver } from './request-log'
import { decodeRequestPath } from './request-path'
import { fastPathname } from './routing'
import { buildSecurityHeaderEntries, inlineStyleHashes, PRUNELLE_ISLAND_STYLE_HASH, resolveCspPolicy, resolveHstsValue, withCspHashes, withoutCspReports } from './security'
import { createFileServer, servedFile } from './served-file'

// The extensions `prunelle build --static` gives an extension-less API route by its content type (`CONTENT_TYPE_EXT` in `build/prerender.ts`).
const PRERENDERED_API_EXTS = new Set(['.json', '.xml', '.rss', '.atom', '.txt', '.ics', '.csv'])

// An extension-less API route the export wrote as `x.json`, `x.xml` or `x.txt` is also served at `x`.
function aliasApiRoute(table: Map<string, ServedFile>, rel: string, entry: ServedFile): void {
  const ext = extname(rel)
  const bare = rel.slice(0, -ext.length)
  if (PRERENDERED_API_EXTS.has(ext) && extname(bare) === '' && !table.has(bare))
    table.set(bare, entry)
}

const isRead = (request: Request): boolean => request.method === 'GET' || request.method === 'HEAD'

export interface StaticDirExtraOptions {
  navigation?: NavigationConfig | undefined
  plugins?: readonly PrunellePlugin[] | undefined
  /** The app's `onError` hook; plugin `onError` hooks run too. With no hook the error is logged. */
  onError?: ((info: ServerErrorInfo) => void) | undefined
  errorSink?: ((info: ServerErrorInfo) => void) | undefined
  httpsSite?: boolean | undefined
  nodeEnv?: string | undefined
  log?: LogConfig | undefined
  cors?: CorsConfig | undefined
}

function findNotFound(rel: string | undefined, byDir: ReadonlyMap<string, ServedFile>): ServedFile | undefined {
  if (byDir.size === 0)
    return undefined
  if (rel !== undefined && rel !== '') {
    let dir = rel
    while (true) {
      const hit = byDir.get(dir)
      if (hit !== undefined)
        return hit
      const slash = dir.lastIndexOf('/')
      if (slash === -1)
        break
      dir = dir.slice(0, slash)
    }
  }
  return byDir.get('')
}


/** The files under `absRoot` by their path from it, `/`-separated; a symlink counts only when it lands on a file inside `realRoot`. */
function listFiles(absRoot: string, realRoot: string): Map<string, string> {
  const files = new Map<string, string>()
  let entries: string[]
  try {
    entries = readdirSync(absRoot, { recursive: true, encoding: 'utf8' })
  }
  catch (err) {
    console.error(`prunelle start: could not list ${absRoot}: ${err instanceof Error ? err.message : String(err)}`)
    return files
  }
  for (const rel of entries) {
    const abs = join(absRoot, rel)
    try {
      const real = realpathSync(abs)
      if (isInside(realRoot, real, { orSame: true }) && statSync(real).isFile())
        files.set(rel.replaceAll('\\', '/'), real)
    }
    catch {
      continue // a dangling symlink, or a file removed while listing
    }
  }
  return files
}

/** The listed path a URL names: decoded like every request path, no leading or trailing slash; undefined when it cannot name a file. */
function requestedRel(pathname: string): string | undefined {
  return decodeRequestPath(pathname)?.staticPath?.replace(/^\/+/, '').replace(/\/+$/, '')
}

export function createStaticDirServer(
  outDir: string,
  assetPrefix: string,
  security: SecurityHeadersOptions | false | undefined,
  compressEnabled: boolean,
  trustProxy: TrustProxy,
  isDev = false,
  extra?: StaticDirExtraOptions,
): PrunelleApp {
  const prefix = assetPrefix.replace(/^\/+/, '').replace(/\/$/, '')
  const absRoot = resolve(outDir)
  let realRoot = absRoot
  try {
    realRoot = realpathSync(absRoot)
  }
  catch {
    realRoot = absRoot // listed as empty below, which answers 404s
  }
  const compressCache = compressEnabled ? new CompressionCache() : undefined
  const securityEntries = buildSecurityHeaderEntries(withoutCspReports(security))
  const securityRecord = Object.fromEntries(securityEntries)
  const baseCsp = resolveCspPolicy(withoutCspReports(security))
  const nav = extra !== undefined ? createNavigation(extra.navigation, assetPrefix) : undefined
  const plugins = extra?.plugins !== undefined ? resolvePlugins(extra.plugins) : []
  const extraStyleHashes = [PRUNELLE_ISLAND_STYLE_HASH, ...(nav?.styleHashes ?? [])]
  const extraScriptHashes = [
    ...(nav?.scriptHashes ?? []),
    ...plugins.flatMap(p => p.inlineScripts ?? []).map(cspSha256),
  ]
  const htmlCsp = baseCsp !== undefined
    ? withCspHashes(baseCsp, { styleHashes: extraStyleHashes, scriptHashes: extraScriptHashes })
    : undefined
  const httpsSite = !isDev && extra?.httpsSite === true
  const hstsValue = resolveHstsValue(security)
  const withHsts = hstsValue === undefined || isDev
    ? (res: Response) => res
    : (res: Response, req: Request) => applyHstsHeader(res, req, hstsValue, trustProxy, isDev, extra?.nodeEnv, httpsSite)
  const serveFileUnguarded = createFileServer({ compressEnabled, compressCache, withHsts })
  const notifyError = createErrorNotifier(extra?.onError, plugins, { dev: isDev, sink: extra?.errorSink, format: extra?.log?.format })
  // A file that fails to open answers here, where the request is known: gone since the listing is a 404, anything else is reported.
  const serveFile = async (req: Request, file: ServedFile, status?: number): Promise<Response> => {
    try {
      return await serveFileUnguarded(req, file, status)
    }
    catch (err) {
      if (err instanceof Error && 'code' in err && err.code === 'ENOENT')
        return withHsts(new Response('Not Found', { status: 404, headers: { 'cache-control': 'no-store', ...securityRecord } }), req)
      notifyError(err, req, 'route')
      return error()
    }
  }

  function entryFor(rel: string, path: string, all: ReadonlyMap<string, string>): ServedFile {
    const ext = extname(rel).toLowerCase()
    const type = staticMime(ext)
    const isHtml = ext === '.html' || ext === '.htm'
    // An exported page's CSP gains the hashes of its own `<style>` blocks.
    const csp = isHtml && htmlCsp !== undefined ? withCspHashes(htmlCsp, { styleHashes: inlineStyleHashes(readFileSync(path, 'utf8')) }) : undefined
    const sidecar = (ext: string): FileSource | undefined => {
      const at = compressEnabled ? all.get(`${rel}.${ext}`) : undefined
      return at === undefined ? undefined : { path: at }
    }
    return servedFile({
      key: `sd:${path}`,
      source: { path },
      headers: {
        ...securityRecord,
        ...(csp !== undefined ? { 'content-security-policy': csp } : {}),
        'content-type': type,
        'cache-control': prefix !== '' && rel.startsWith(`${prefix}/`) ? 'public, max-age=31536000, immutable' : 'public, max-age=0, must-revalidate',
      },
      compressible: compressEnabled && isCompressibleType(type),
      br: sidecar('br'),
      gz: sidecar('gz'),
    })
  }

  // Each file at its own path, then `x.html` at `x`, `x/index.html` at `x` and an exported `x.json` at `x`, a real file always winning.
  function buildTable(): { table: Map<string, ServedFile>, notFoundByDir: Map<string, ServedFile> } {
    const files = listFiles(absRoot, realRoot)
    const table = new Map<string, ServedFile>()
    const notFoundByDir = new Map<string, ServedFile>()
    for (const [rel, path] of files) {
      const entry = entryFor(rel, path, files)
      table.set(rel, entry)
      if (rel === '404.html')
        notFoundByDir.set('', entry)
      else if (rel.endsWith('/404.html'))
        notFoundByDir.set(rel.slice(0, -'/404.html'.length), entry)
    }
    for (const [rel, entry] of [...table]) {
      if (rel.endsWith('.html') && !table.has(rel.slice(0, -5)))
        table.set(rel.slice(0, -5), entry)
    }
    for (const [rel, entry] of [...table]) {
      if (rel === 'index.html' || rel.endsWith('/index.html')) {
        const dir = rel.slice(0, -'index.html'.length).replace(/\/$/, '')
        if (!table.has(dir))
          table.set(dir, entry)
      }
    }
    // Last, so a page (`x.html`, `x/index.html`) keeps `x` over a data file beside it.
    for (const [rel, entry] of [...table])
      aliasApiRoute(table, rel, entry)
    return { table, notFoundByDir }
  }

  let current = buildTable()
  // A file written in place is listed again; a `prunelle build` swap replaces the whole app (`start.ts`).
  let timer: ReturnType<typeof setTimeout> | undefined
  let watcher: FSWatcher | undefined
  try {
    watcher = watch(absRoot, { recursive: true }, () => {
      clearTimeout(timer)
      timer = setTimeout(() => current = buildTable(), 20)
    })
    watcher.unref()
  }
  catch (err) {
    console.warn(`prunelle start: files changed in ${absRoot} will be served only after a restart: ${err instanceof Error ? err.message : String(err)}`)
  }

  // Behind `cors`, a preflight carries the headers the other answers do.
  const answer = withCorsSetting(extra?.cors, (res, req) => withHsts(new Response(null, { status: res.status, headers: { ...securityRecord, ...Object.fromEntries(res.headers) } }), req), async (req: Request): Promise<Response> => {
    if (!isRead(req))
      return withHsts(new Response('Method Not Allowed', { status: 405, headers: { ...securityRecord, allow: 'GET, HEAD' } }), req)
    const rel = requestedRel(fastPathname(req.url))
    const found = rel === undefined ? undefined : current.table.get(rel)
    if (found !== undefined)
      return serveFile(req, found)
    const notFound = findNotFound(rel, current.notFoundByDir)
    if (notFound !== undefined)
      return serveFile(req, notFound, 404)
    return withHsts(new Response('Not Found', { status: 404, headers: securityRecord }), req)
  })
  const observe = createRequestObserver(extra?.log, [], isDev)
  const handle = observe?.(answer) ?? answer

  const error = (): Response => new Response('Internal Server Error', {
    status: 500,
    headers: { 'content-type': 'text/plain; charset=utf-8', ...securityRecord },
  })
  // What escapes `serveFile` (a body stream failing after its headers) reaches `Bun.serve` without a request: logged, never silent.
  const lastResort = (err: Error): Response => {
    console.error('prunelle start: unhandled error while serving a file', err)
    return error()
  }

  return {
    handle,
    securityHeaders: securityRecord,
    serve(port = 3000, hostname = '127.0.0.1', options: ServeOptions = {}) {
      return Bun.serve({ port, hostname, reusePort: options.reusePort === true, idleTimeout: 30, development: false, fetch: handle, error: lastResort })
    },
    reloadInto(server: PrunelleServer) {
      server.reload({ routes: {}, fetch: handle, error: lastResort })
    },
    async dispose() {
      clearTimeout(timer)
      watcher?.close()
    },
  }
}
