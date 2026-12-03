// Build-time rendering: routes exporting `prerender = true` (and every route in a static export) are rendered through the real server and written as HTML.

import type { PrunellePlugin } from '../plugins/index'
import type { RouteManifestEntry } from './manifest'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, extname, join, resolve } from 'node:path'
import { FORM_TIMESTAMP_FIELD, MAX_FORM_AGE_MS } from '../server/action-protect'
import { prerenderOrigin } from '../server/prerendered'
import { decodeRequestPath } from '../server/request-path'
import { inlineStyleHashes, injectMetaCsp } from '../server/security'
import { relPosix } from './files'
import { runPluginHook } from './plugin-host'
import { assertPathUrls } from './routes'

const CONCURRENCY = 8
const SLASH_EDGES_RE = /^\/|\/$/g
const TRAILING_SLASHES_RE = /\/+$/

const CONTENT_TYPE_EXT: Record<string, string> = {
  'application/json': '.json',
  'application/xml': '.xml',
  'text/xml': '.xml',
  'application/rss+xml': '.rss',
  'application/atom+xml': '.atom',
  'text/plain': '.txt',
  'image/svg+xml': '.svg',
  'text/calendar': '.ics',
  'text/csv': '.csv',
}

function extForContentType(contentType: string | null): string {
  if (contentType === null)
    return ''
  const semi = contentType.indexOf(';')
  const mime = (semi === -1 ? contentType : contentType.slice(0, semi)).trim().toLowerCase()
  return CONTENT_TYPE_EXT[mime] ?? ''
}

function assertSafePrerenderPath(raw: string, original: string, routeLabel: string): string {
  const decoded = decodeRequestPath(raw)
  if (decoded?.staticPath === undefined)
    throw new Error(`prunelle build: unsafe or malformed prerender path "${original}" from ${routeLabel}.`)
  if (decoded.staticPath.split('/').some(seg => seg === '..' || seg.includes('\\') || seg.includes('\0')))
    throw new Error(`prunelle build: prerender path "${original}" from ${routeLabel} escapes output directory.`)
  return decoded.staticPath
}

function normalizePrerenderUrl(urlStr: string, routeLabel: string): string {
  if (urlStr.includes('?') || urlStr.includes('#'))
    throw new Error(`prunelle build: prerender path "${urlStr}" from ${routeLabel} cannot contain "?" or "#": percent-encode it (e.g. %3F or %23) or remove the query/hash.`)
  assertSafePrerenderPath(urlStr, urlStr, routeLabel)
  let pathname: string
  try {
    pathname = new URL(urlStr, 'http://localhost').pathname
  }
  catch {
    throw new Error(`prunelle build: invalid prerender path "${urlStr}" from ${routeLabel}.`)
  }
  const staticPath = assertSafePrerenderPath(pathname, urlStr, routeLabel)
  return staticPath.length > 1 && staticPath.endsWith('/') ? (staticPath.replace(TRAILING_SLASHES_RE, '') || '/') : staticPath
}

function encodeUrlPath(pathname: string): string {
  return pathname.split('/').map(encodeURIComponent).join('/')
}

function resolvePrerenderPath(prerenderDir: string, pathname: string, isStatic: boolean, contentType: string | null): string {
  const trimmed = pathname.replace(SLASH_EDGES_RE, '')
  if (trimmed.split('/').some(seg => seg === '..' || seg.includes('\\') || seg.includes('\0')))
    throw new Error(`prunelle build: prerender path "${pathname}" escapes output directory.`)
  const lastSeg = trimmed.slice(trimmed.lastIndexOf('/') + 1)
  const ext = extname(lastSeg).toLowerCase()
  const isHtml = (contentType ?? '').toLowerCase().includes('text/html')
  const inferredExt = !isHtml && ext === '' ? extForContentType(contentType) : ''
  const preserveFile = ext !== '' && (ext === '.html' || ext === '.htm' || !isHtml)
  const rel = pathname === '/'
    ? 'index.html'
    : (isStatic && pathname === '/404')
        ? '404.html'
        : preserveFile
            ? trimmed
            : inferredExt !== ''
                ? `${trimmed}${inferredExt}`
                : `${trimmed}/index.html`
  const absRoot = resolve(prerenderDir)
  const abs = resolve(absRoot, rel)
  if (!abs.startsWith(`${absRoot}/`) && !abs.startsWith(`${absRoot}\\`))
    throw new Error(`prunelle build: prerender path "${pathname}" escapes output directory.`)
  return abs
}

export interface PrerenderOptions {
  root: string
  outDir: string
  assetPrefix: string
  site?: string | undefined
  plugins: PrunellePlugin[]
  /** Plugins passed to `build()` itself, which the app runs with in place of its bundled config's. */
  pluginOverride?: PrunellePlugin[] | undefined
  isDev: boolean
  nodeEnv?: string | undefined
  isStatic: boolean
  /** Where the HTML lands: the static stage dir, or `<outDir>/prerendered`. */
  prerenderDir: string
  routes: RouteManifestEntry[]
  /** The app's routes folder, to name a route's source file in messages. */
  routesDir: string
}

const ROUTE_SOURCE_EXTENSIONS = ['.tsx', '.ts', '.jsx', '.js', '.mdx', '.md']

// The source file of a built route module (`server/posts/[slug].js` or `server/src/routes/posts/[slug].js` is `src/routes/posts/[slug].tsx`).
function routeSource(options: PrerenderOptions, route: RouteManifestEntry): string {
  const stripped = route.file.replace(/^server\//, '').replace(/\.js$/, '')
  for (const base of [options.routesDir, options.root]) {
    const source = ROUTE_SOURCE_EXTENSIONS.map(ext => `${join(base, stripped)}${ext}`).find(file => existsSync(file))
    if (source !== undefined)
      return relPosix(options.root, source)
  }
  return route.file
}

// The build fails through the CLI, which prints only the message: the page's own error and its stack go in it.
export function pageFailure(head: string, error: unknown): Error {
  if (error === undefined)
    return new Error(`${head}.`)
  if (!(error instanceof Error))
    return new Error(`${head}: ${String(error)}`, { cause: error })
  const title = `${error.name}: ${error.message}`
  const stack = error.stack ?? ''
  const frames = stack.startsWith(title) ? stack.slice(title.length) : `\n${stack}`
  return new Error(`${head}: ${error.message}${frames}`, { cause: error })
}

const TIMESTAMP_INPUT = `name="${FORM_TIMESTAMP_FIELD}"`

interface RenderTask {
  route: RouteManifestEntry
  url: string
  relOut?: string | undefined
  hashes?: string[] | undefined
  /** The page holds a `protect.minTime` form, whose token must be signed per request. */
  signsTimestamp?: boolean | undefined
}

// A route's paths(), whose throw names the route it came from.
async function namedPathsError(route: RouteManifestEntry, source: string, paths: () => Promise<string[]> | string[]): Promise<unknown> {
  try {
    return await paths()
  }
  catch (error) {
    throw new Error(`prunelle build: paths() of "${route.path}" (${source}) threw: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
  }
}

/** The URLs to render for each route: its own path, or what its `paths()` and the plugins' `prerenderPaths` return. */
async function planRoutes(options: PrerenderOptions, modules: Record<string, unknown> | undefined): Promise<{ route: RouteManifestEntry, tasks: RenderTask[] }[]> {
  const routePlans: { route: RouteManifestEntry, tasks: RenderTask[] }[] = []
  for (const route of options.routes) {
    let urls: string[] = []
    let hasPathsFn = false
    if (!route.path.includes(':') && !route.path.includes('*')) {
      urls = [route.path]
    }
    else {
      const mod = modules?.[route.file] as { paths?: () => Promise<string[]> | string[] } | undefined ?? {}
      if (typeof mod.paths === 'function') {
        hasPathsFn = true
        const source = routeSource(options, route)
        const returned: unknown = await namedPathsError(route, source, mod.paths)
        assertPathUrls(returned, source)
        urls = returned
      }
      else {
        console.warn(`prunelle build${options.isStatic ? ' --static' : ''}: skipping dynamic route "${route.path}" (${routeSource(options, route)}) because it does not export a paths() function.`)
      }
    }

    for (const plugin of options.plugins) {
      if (plugin.prerenderPaths !== undefined && (urls.length > 0 || hasPathsFn))
        urls = await runPluginHook(plugin, 'prerenderPaths', () => plugin.prerenderPaths!(urls, route))
    }

    const routeLabel = `"${route.path}" (${routeSource(options, route)})`
    urls = [...new Set(urls.map(u => normalizePrerenderUrl(u, routeLabel)))]

    if (urls.length === 0) {
      if (hasPathsFn)
        route.prerendered = {}
      continue
    }

    routePlans.push({ route, tasks: urls.map(url => ({ route, url })) })
  }
  return routePlans
}

/** Renders every route to HTML, records `route.prerendered`, and returns the server and entry the pages were rendered with. */
export async function prerender(options: PrerenderOptions) {
  const { root, outDir, prerenderDir, isStatic } = options
  // Pages render with the runtime's own plugin instances, from the bundled config; `options.plugins` are the build's native ones.
  const { startBuiltApp } = await import('../server/loader')
  const pageErrors = new Map<string, unknown>()
  const errorSink = ({ error, request }: { error: unknown, request: Request }): void => {
    if (!pageErrors.has(request.url))
      pageErrors.set(request.url, error)
  }
  const { app, entry } = await startBuiltApp({ root, outDir: relPosix(root, outDir), assetPrefix: options.assetPrefix, site: options.site, plugins: options.pluginOverride, dev: options.isDev, nodeEnv: options.nodeEnv, errorSink, prerender: true, static: isStatic })
  const origin = prerenderOrigin(options.site)
  mkdirSync(prerenderDir, { recursive: true })

  try {
    const routePlans = await planRoutes(options, entry?.modules)
    const allTasks = routePlans.flatMap(plan => plan.tasks)
    const claimedFiles = new Map<string, { url: string, source: string }>()
    let nextIdx = 0
    let failed = false
    const runWorker = async (): Promise<void> => {
      while (!failed) {
        const idx = nextIdx++
        if (idx >= allTasks.length)
          return
        const task = allTasks[idx]!
        const u = task.url
        const request = new Request(`${origin}${encodeUrlPath(u)}`)
        const res = await app.handle(request)
        const isExplicit404 = u === '/404' && res.status === 404
        if (res.status !== 200 && !isExplicit404) {
          // An API route (a module with no default export) answering 204 or 405 to GET has nothing to export; only a page answering non-200 fails the export.
          if (isStatic && res.status < 500 && typeof (entry?.modules?.[task.route.file] as { default?: unknown } | undefined)?.default !== 'function') {
            console.warn(`prunelle build --static: skipping API route "${u}" (${routeSource(options, task.route)}) because its GET answered HTTP ${res.status}, so a static host answers 404 for it: give it a GET that answers 200, or ignore this if it is meant for other methods.`)
            continue
          }
          if (isStatic || res.status >= 500) {
            failed = true
            throw pageFailure(`prunelle build: prerender route "${u}" answered HTTP ${res.status}`, pageErrors.get(request.url))
          }
          // A page prunelle chose to prerender by itself falls back to request time quietly; one the app asked for is told.
          if (task.route.autoPrerender !== true) {
            const isStaticRoute = !task.route.path.includes(':') && !task.route.path.includes('*')
            console.warn(`prunelle build: prerender route "${u}" (${routeSource(options, task.route)}) answered HTTP ${res.status}, ${isStaticRoute ? 'so it renders at request time instead: drop `prerender = true`' : 'so it is not prerendered and answers 404 in production: leave it out of paths()'}, or have it answer 200.`)
          }
          continue
        }
        const ct = res.headers.get('content-type')
        const absOut = resolvePrerenderPath(prerenderDir, u, isStatic, ct)
        const relOut = relPosix(isStatic ? prerenderDir : outDir, absOut)
        const source = routeSource(options, task.route)
        const prev = claimedFiles.get(absOut)
        if (prev !== undefined) {
          failed = true
          throw new Error(`prunelle build: prerendered file "${relOut}" is written by both "${prev.url}" (${prev.source}) and "${u}" (${source}).`)
        }
        claimedFiles.set(absOut, { url: u, source })
        mkdirSync(dirname(absOut), { recursive: true })
        if ((ct ?? '').toLowerCase().includes('text/html')) {
          const html = await res.text()
          if (html.includes(TIMESTAMP_INPUT)) {
            if (task.route.autoPrerender === true) {
              task.signsTimestamp = true
              continue
            }
            failed = true
            throw new Error(`prunelle build${isStatic ? ' --static' : ''}: "${u}" renders a form whose action uses protect.minTime, so its signed timestamp would be fixed at build time: every submit is refused ${MAX_FORM_AGE_MS / 3_600_000} h later and bots pass minTime at once. Serve the page from the server${isStatic ? ' instead of a static export' : ' (drop prerender = true)'}, or drop minTime and keep honeypot and rateLimit.`)
          }
          writeFileSync(absOut, isStatic ? injectMetaCsp(html, res.headers.get('content-security-policy')) : html)
          const hashes = inlineStyleHashes(html)
          if (hashes.length > 0)
            task.hashes = hashes
        }
        else {
          writeFileSync(absOut, new Uint8Array(await res.arrayBuffer()))
        }
        task.relOut = relOut
      }
    }

    const workers = Math.min(CONCURRENCY, allTasks.length)
    await Promise.all(Array.from({ length: workers }, () => runWorker()))

    for (const { route, tasks } of routePlans) {
      if (tasks.some(task => task.signsTimestamp === true)) {
        // A protect.minTime form signs its timestamp on each request: the whole route renders at request time.
        for (const task of tasks) {
          if (task.relOut !== undefined)
            rmSync(join(outDir, task.relOut), { force: true })
        }
        route.prerender = false
        route.autoPrerender = undefined
        continue
      }
      const map: Record<string, string> = {}
      const styleHashes: Record<string, string[]> = {}
      for (const task of tasks) {
        if (task.relOut !== undefined)
          map[task.url] = task.relOut
        if (task.hashes !== undefined)
          styleHashes[task.url] = task.hashes
      }
      route.prerendered = map
      route.prerenderedStyleHashes = Object.keys(styleHashes).length > 0 ? styleHashes : undefined
    }
  }
  catch (err) {
    await app.dispose?.()
    throw err
  }
  return { app, entry, errorFor: (url: string) => pageErrors.get(url) }
}
