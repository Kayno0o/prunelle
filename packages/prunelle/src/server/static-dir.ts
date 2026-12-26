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
// Bun.serve({ routes }) parses `:` and `*` as route parameters/wildcards; leave paths with special chars on `fetch`.
const STATIC_ROUTE_UNSAFE_RE = /[:*%#?\s]/
// Very large static trees (thousands of files) stay fast on the JS Map lookup without rebuilding a giant Zig route table on every save.
const MAX_NATIVE_STATIC_ROUTES = 2048
// Small incompressible files served by native Bun static Response routes stay in memory (zero syscalls, auto 304/HEAD) up to this budget.
const MAX_STATIC_MEM_FILE_BYTES = 64 * 1024
const MAX_STATIC_MEM_TOTAL_BYTES = 8 * 1024 * 1024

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

interface StaticEntryOptions {
  securityRecord: Record<string, string>
  htmlCsp: string | undefined
  compressEnabled: boolean
  prefix: string
}

function buildStaticEntry(rel: string, path: string, all: ReadonlyMap<string, string>, opts: StaticEntryOptions): ServedFile {
  const ext = extname(rel).toLowerCase()
  const type = staticMime(ext)
  const isHtml = ext === '.html' || ext === '.htm'
  // An exported page's CSP gains the hashes of its own `<style>` blocks.
  const csp = isHtml && opts.htmlCsp !== undefined ? withCspHashes(opts.htmlCsp, { styleHashes: inlineStyleHashes(readFileSync(path, 'utf8')) }) : undefined
  const sidecar = (sExt: string): FileSource | undefined => {
    const at = opts.compressEnabled ? all.get(`${rel}.${sExt}`) : undefined
    return at === undefined ? undefined : { path: at }
  }
  return servedFile({
    key: `sd:${path}`,
    source: { path },
    headers: {
      ...opts.securityRecord,
      ...(csp !== undefined ? { 'content-security-policy': csp } : {}),
      'content-type': type,
      'cache-control': opts.prefix !== '' && rel.startsWith(`${opts.prefix}/`) ? 'public, max-age=31536000, immutable' : 'public, max-age=0, must-revalidate',
    },
    compressible: opts.compressEnabled && isCompressibleType(type),
    br: sidecar('br'),
    gz: sidecar('gz'),
  })
}

// Each file at its own path, then `x.html` at `x`, `x/index.html` at `x` and an exported `x.json` at `x`, a real file always winning.
function buildStaticTable(absRoot: string, realRoot: string, opts: StaticEntryOptions): { table: Map<string, ServedFile>, notFoundByDir: Map<string, ServedFile> } {
  const files = listFiles(absRoot, realRoot)
  const table = new Map<string, ServedFile>()
  const notFoundByDir = new Map<string, ServedFile>()
  for (const [rel, path] of files) {
    const entry = buildStaticEntry(rel, path, files, opts)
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

type StaticRouteEntry = ((req: Request) => Response | Promise<Response>) | { GET: Response, HEAD: Response }

function buildNativeStaticRoutes(
  table: ReadonlyMap<string, ServedFile>,
  canUseNativeStaticResponse: boolean,
  staticHsts: string | undefined,
  wrapRoute: (file: ServedFile) => (req: Request) => Response | Promise<Response>,
): Record<string, StaticRouteEntry> {
  const routes: Record<string, StaticRouteEntry> = {}
  if (table.size > MAX_NATIVE_STATIC_ROUTES)
    return routes
  let memBytes = 0
  for (const [rel, file] of table) {
    if (STATIC_ROUTE_UNSAFE_RE.test(rel))
      continue
    const key = rel === '' ? '/' : `/${rel}`
    if (canUseNativeStaticResponse && file.compressedHeaders === undefined && file.br === undefined && file.gz === undefined) {
      const size = file.size()
      let body: BodyInit = file.body
      if (size <= MAX_STATIC_MEM_FILE_BYTES && memBytes + size <= MAX_STATIC_MEM_TOTAL_BYTES) {
        try {
          const pathEnd = file.etag !== undefined ? file.key.length - file.etag.length - 1 : file.key.length
          body = readFileSync(file.key.slice(3, pathEnd))
          memBytes += size
        }
        catch {
          body = file.body
        }
      }
      const headers = staticHsts !== undefined ? { ...file.headers, 'strict-transport-security': staticHsts } : file.headersObj
      const staticRes = new Response(body, { headers })
      routes[key] = { GET: staticRes, HEAD: staticRes }
      continue
    }
    routes[key] = wrapRoute(file)
  }
  return routes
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
  const notFoundNoStoreHeaders = new Headers({ 'cache-control': 'no-store', ...securityRecord })
  const methodNotAllowedHeaders = new Headers({ ...securityRecord, allow: 'GET, HEAD' })
  const notFoundHeaders = new Headers(securityRecord)
  const errorHeaders = new Headers({ 'content-type': 'text/plain; charset=utf-8', ...securityRecord })
  const error = (): Response => new Response('Internal Server Error', { status: 500, headers: errorHeaders })

  const onFileError = (err: unknown, req: Request): Response => {
    if (err instanceof Error && 'code' in err && err.code === 'ENOENT')
      return withHsts(new Response('Not Found', { status: 404, headers: notFoundNoStoreHeaders }), req)
    notifyError(err, req, 'route')
    return error()
  }
  // A file that fails to open answers here, where the request is known: gone since the listing is a 404, anything else is reported.
  const serveFile = (req: Request, file: ServedFile, status?: number): Response | Promise<Response> => {
    try {
      const res = serveFileUnguarded(req, file, status)
      return res instanceof Promise ? res.catch(err => onFileError(err, req)) : res
    }
    catch (err) {
      return onFileError(err, req)
    }
  }

  const entryOpts: StaticEntryOptions = { securityRecord, htmlCsp, compressEnabled, prefix }
  const buildTable = () => buildStaticTable(absRoot, realRoot, entryOpts)

  const observe = createRequestObserver(extra?.log, [], isDev)
  const preflightCors = (res: Response, req: Request): Response => withHsts(new Response(null, { status: res.status, headers: { ...securityRecord, ...Object.fromEntries(res.headers) } }), req)
  // Behind `cors`, a preflight carries the headers the other answers do.
  const answer = withCorsSetting(extra?.cors, preflightCors, async (req: Request): Promise<Response> => {
    if (!isRead(req))
      return withHsts(new Response('Method Not Allowed', { status: 405, headers: methodNotAllowedHeaders }), req)
    const rel = requestedRel(fastPathname(req.url))
    const found = rel === undefined ? undefined : current.table.get(rel)
    if (found !== undefined)
      return serveFile(req, found)
    const notFound = findNotFound(rel, current.notFoundByDir)
    if (notFound !== undefined)
      return serveFile(req, notFound, 404)
    return withHsts(new Response('Not Found', { status: 404, headers: notFoundHeaders }), req)
  })
  const handle = observe?.(answer) ?? answer

  // What escapes `serveFile` (a body stream failing after its headers) reaches `Bun.serve` without a request: logged, never silent.
  const lastResort = (err: Error): Response => {
    console.error('prunelle start: unhandled error while serving a file', err)
    return error()
  }

  const wrapRoute = (file: ServedFile): ((req: Request) => Response | Promise<Response>) => {
    if (extra?.cors === undefined && observe === undefined) {
      return (req: Request): Response | Promise<Response> => {
        if (!isRead(req))
          return withHsts(new Response('Method Not Allowed', { status: 405, headers: methodNotAllowedHeaders }), req)
        return serveFile(req, file)
      }
    }
    const corsed = withCorsSetting(extra?.cors, preflightCors, async (req: Request): Promise<Response> => {
      if (!isRead(req))
        return withHsts(new Response('Method Not Allowed', { status: 405, headers: methodNotAllowedHeaders }), req)
      return serveFile(req, file)
    })
    return observe?.(corsed) ?? corsed
  }

  // Direct HTTP without trustProxy can never see HTTPS, and an always-HTTPS production site has a fixed HSTS header that bakes into static Responses.
  const hstsDynamic = hstsValue !== undefined && !isDev && !httpsSite && trustProxy !== false
  const staticHsts = hstsValue !== undefined && !isDev && httpsSite && extra?.nodeEnv !== 'development' && extra?.nodeEnv !== 'test' ? hstsValue : undefined
  const canUseNativeStaticResponse = extra?.cors === undefined && observe === undefined && !hstsDynamic
  const buildRoutes = (table: ReadonlyMap<string, ServedFile>): Record<string, StaticRouteEntry> =>
    buildNativeStaticRoutes(table, canUseNativeStaticResponse, staticHsts, wrapRoute)

  let activeServer: PrunelleServer | undefined
  let current = buildTable()
  // A file written in place is listed again; a `prunelle build` swap replaces the whole app (`start.ts`).
  let timer: ReturnType<typeof setTimeout> | undefined
  let watcher: FSWatcher | undefined
  try {
    watcher = watch(absRoot, { recursive: true }, () => {
      clearTimeout(timer)
      timer = setTimeout(() => {
        current = buildTable()
        activeServer?.reload({ routes: buildRoutes(current.table), fetch: handle, error: lastResort })
      }, 20)
    })
    watcher.unref()
  }
  catch (err) {
    console.warn(`prunelle start: files changed in ${absRoot} will be served only after a restart: ${err instanceof Error ? err.message : String(err)}`)
  }

  return {
    handle,
    securityHeaders: securityRecord,
    serve(port = 3000, hostname = '127.0.0.1', options: ServeOptions = {}) {
      activeServer = Bun.serve({ port, hostname, reusePort: options.reusePort === true, idleTimeout: 30, development: false, routes: buildRoutes(current.table), fetch: handle, error: lastResort })
      return activeServer
    },
    reloadInto(server: PrunelleServer) {
      activeServer = server
      server.reload({ routes: buildRoutes(current.table), fetch: handle, error: lastResort })
    },
    async dispose() {
      activeServer = undefined
      clearTimeout(timer)
      watcher?.close()
    },
  }
}
