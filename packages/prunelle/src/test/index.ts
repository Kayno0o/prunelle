// prunelle/test: in-process testing for pages, middleware, cookies, and actions — zero port binding.

import type { BuildManifest, BuildOptions } from '../build/index'
import type { PrunelleApp, ServerAction, ServerRuntimeConfig } from '../server/index'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { build, createBuildCache } from '../build/index'
import { relPosix } from '../build/files'
import { processSuffix, removeDeadProcessDirs } from '../build/output'
import { ensureCacheGitignore } from '../build/precompress'
import { resolveServerConfig } from '../server/index'
import { FORM_TIMESTAMP_FIELD, honeypotFieldName, signFormTimestamp } from '../server/action-protect'
import { startBuiltApp } from '../server/loader'
import { POSTGRES_RE } from '../server/shared-store'
import { isPlainObject } from '../server/page'
import { hasBuildHooks, hasPrerenderedRoutes, rememberBuild, reusableBuild, type TestBuild } from './build-reuse'
import type { StubAnswer, TestClock } from './outside'
import { appOutside } from './outside'
import type { TestWebSocket, TestWebSocketOptions } from './websocket'
import { openTestWebSocket } from './websocket'

const TEST_DIR_PREFIX = 'test-'
const STORE_DIR_PREFIX = 'prunelle-test-db-'
const ABSOLUTE_URL_RE = /^https?:\/\//i
const INTEGER_RE = /^-?\d+$/

function safeDecodeCookieValue(val: string): string {
  try {
    return decodeURIComponent(val)
  }
  catch {
    return val
  }
}

function isExpiredSetCookie(raw: string): boolean {
  const parts = raw.split(';')
  let hasMaxAge = false
  let maxAgeExpired = false
  let expiresExpired = false
  for (let i = 1; i < parts.length; i++) {
    const seg = parts[i]!.trim()
    const eq = seg.indexOf('=')
    if (eq <= 0)
      continue
    const attrName = seg.slice(0, eq).trim().toLowerCase()
    const attrVal = seg.slice(eq + 1).trim()
    if (attrName === 'max-age' && INTEGER_RE.test(attrVal)) {
      hasMaxAge = true
      maxAgeExpired = Number(attrVal) <= 0
    }
    else if (attrName === 'expires') {
      const ts = Date.parse(attrVal)
      if (Number.isFinite(ts))
        expiresExpired = ts <= Date.now()
    }
  }
  return hasMaxAge ? maxAgeExpired : expiresExpired
}

function defaultOriginFor(target: string): string {
  if (ABSOLUTE_URL_RE.test(target)) {
    try {
      return new URL(target).origin
    }
    catch {
      return 'http://localhost'
    }
  }
  return 'http://localhost'
}

const ISLAND_JSON_HEADERS = [['accept', 'application/json'], ['x-pru-action', '1'], ['content-type', 'application/json']] as const

// A form when every value of `input` is a string, else the JSON body and headers island code sends; either carries the honeypot and aged timestamp a `protect`ed action asks for.
function actionRequest(action: ServerAction<never, unknown> | string, actionUrl: string, input: unknown, headers: HeadersInit | undefined): RequestInit {
  if (actionUrl === '')
    throw new Error('prunelle: testApp().submit() got an action with no URL. Pass one from `await app.import(path)`, not one the test file imported itself.')
  const fields: Record<string, unknown> = isPlainObject(input) ? { ...input } : {}
  if (typeof action !== 'string' && action.protect !== undefined && isPlainObject(input)) {
    const hp = honeypotFieldName(action.protect)
    if (hp !== undefined && !Object.hasOwn(fields, hp))
      fields[hp] = ''
    if (action.protect.minTime !== undefined && !Object.hasOwn(fields, FORM_TIMESTAMP_FIELD))
      fields[FORM_TIMESTAMP_FIELD] = signFormTimestamp(Date.now() - Math.max(0, action.protect.minTime) - 1000, actionUrl)
  }
  const h = new Headers(headers)
  if (!h.has('origin'))
    h.set('origin', defaultOriginFor(actionUrl))
  if (isPlainObject(input) && Object.values(input).every(value => typeof value === 'string')) {
    const fd = new FormData()
    for (const [k, v] of Object.entries(fields))
      fd.append(k, v as string)
    return { method: 'POST', body: fd, headers: h }
  }
  for (const [name, value] of ISLAND_JSON_HEADERS) {
    if (!h.has(name))
      h.set(name, value)
  }
  return { method: 'POST', body: input === undefined ? '{}' : JSON.stringify(isPlainObject(input) ? fields : input), headers: h }
}

export interface TestAppOptions extends Omit<BuildOptions, 'compile' | 'static'>, Partial<ServerRuntimeConfig> {
  prebuilt?: boolean | undefined
}

/** The modules `import()` answers, by path from the root, filled in by the `prunelle-routes.d.ts` that `prunelle dev`, `build` and `check` write beside the routes folder. */
export interface PrunelleModules {}

/** The module at `P` when the app's route types list it, so its actions pass to `submit()` with no cast. */
type TestModule<P extends string> = P extends keyof PrunelleModules ? PrunelleModules[P] : Record<string, unknown>

export interface TestApp {
  readonly app: PrunelleApp
  readonly manifest: BuildManifest | undefined
  readonly cookies: Map<string, string>
  /** The unhandled route, action and plugin errors seen since the app started, as `route GET /path: message`; a response that is a 500 has one here. */
  readonly errors: string[]
  fetch(pathOrReq: string | Request, init?: RequestInit): Promise<Response>
  get(path: string, headers?: HeadersInit): Promise<Response>
  post(path: string, body?: unknown, headers?: HeadersInit): Promise<Response>
  /** Opens an in-process WebSocket through the app's upgrade pipeline (origin check, cookies/session, middlewares, plugin handler). */
  ws(path: string, options?: TestWebSocketOptions): Promise<TestWebSocket>
  /** The app's own bundled copy of a route, layout, middleware, action file or `prunelle.config.ts`, by path from the root. */
  import<P extends string>(path: P): Promise<TestModule<P>>
  /** Posts to an action, given as one from `import()` or as its URL: `input` goes as a form when every value is a string, else as JSON with the headers island code sends. */
  submit<Input>(action: ServerAction<Input, unknown> | string, input: Input | Record<string, string>, headers?: HeadersInit): Promise<Response>
  /** Submits as a browser without JS on the page at `from`: posts the form, follows the action's redirect with the cookies it set, and answers the page it lands on, the form showing its field errors after a refusal. */
  submitForm(action: ServerAction<never, unknown> | string, fields: Record<string, string>, from?: string): Promise<Response>
  clearCookies(): void
  /** The time the app reads, set and advanced by the test. */
  readonly clock: TestClock
  /** Answers the app's requests to `url` (its origin and path, any query) or to the URLs a RegExp matches. A request leaving the machine that no stub answers is refused, and fails `dispose()`; one to a loopback server of the test goes through. */
  stub(url: string | RegExp, answer: StubAnswer): void
  /** Runs plugin shutdown hooks and cleans up app resources (idempotent), restores the clock and `fetch`, and throws if the app sent a request no stub answered. */
  dispose(): Promise<void>
  [Symbol.asyncDispose](): Promise<void>
}

/** The folder of the latest testApp() build of each app root in this process, which `prebuilt: true` reuses. */
const latestOutDirs = new Map<string, string>()
const ownOutDirs: string[] = []

/** A folder under `.prunelle-cache/` for one testApp() build, removed when the process exits, so tests never replace the app's deployable dist/. */
function ownOutDir(root: string): string {
  const cacheDir = join(root, '.prunelle-cache')
  removeDeadProcessDirs(cacheDir, TEST_DIR_PREFIX)
  ensureCacheGitignore(cacheDir)
  if (ownOutDirs.length === 0) {
    process.once('exit', () => {
      for (const dir of ownOutDirs) {
        rmSync(dir, { recursive: true, force: true })
        const parent = dirname(dir)
        if (!existsSync(parent))
          continue
        const remaining = readdirSync(parent)
        if (remaining.length === 0 || (remaining.length === 1 && remaining[0] === '.gitignore'))
          rmSync(parent, { recursive: true, force: true })
      }
    })
  }
  const dir = join(cacheDir, `${TEST_DIR_PREFIX}${processSuffix()}`)
  ownOutDirs.push(dir)
  latestOutDirs.set(root, dir)
  return dir
}

/** Builds the app, or reuses the folder of this process's last build when its inputs match: the server modules load under a fresh `?v=`, so two apps never share module state. */
async function buildForTest(root: string, options: TestAppOptions): Promise<TestBuild> {
  const runtimeOnlyPlugins = options.plugins === undefined || options.plugins.every(plugin => !hasBuildHooks(plugin))
  const reusable = options.outDir === undefined && runtimeOnlyPlugins && options.analyze === undefined && options.analyzeJson === undefined && options.onAnalyze === undefined
  const precompress = options.precompress ?? false
  const inputs = { routesDir: options.routesDir, publicDir: options.publicDir, minify: options.minify, assetPrefix: options.assetPrefix, site: options.site, cache: options.cache, maxJs: options.maxJs, prerender: options.prerender, autoPrerender: options.autoPrerender, copyPublic: options.copyPublic, dev: options.dev, precompress, nodeEnv: options.nodeEnv, pluginsOverridden: options.plugins !== undefined }
  const reused = reusable ? reusableBuild(root, inputs) : undefined
  if (reused !== undefined && existsSync(reused.outDir)) {
    latestOutDirs.set(root, reused.outDir)
    return reused
  }
  const outDir = options.outDir ?? ownOutDir(root)
  // The build cache records every file the bundles read, which a reused build is checked against.
  const cache = options.cache ?? createBuildCache()
  const manifest = await build({
    root: options.root,
    routesDir: options.routesDir,
    outDir,
    publicDir: options.publicDir,
    minify: options.minify ?? false,
    assetPrefix: options.assetPrefix,
    site: options.site,
    plugins: options.plugins,
    cache,
    analyze: options.analyze,
    analyzeJson: options.analyzeJson,
    onAnalyze: options.onAnalyze,
    maxJs: options.maxJs,
    prerender: options.prerender,
    autoPrerender: options.autoPrerender,
    copyPublic: options.copyPublic,
    dev: options.dev,
    precompress,
    splitServer: false,
    nodeEnv: options.nodeEnv,
    warnings: false,
  })
  // Runtime-only plugin overrides can reuse the build only when nothing was prerendered (prerendering invokes `server`/`head`/`transformHtml`).
  if (reusable && (options.plugins === undefined || !hasPrerenderedRoutes(manifest)))
    rememberBuild(root, inputs, { outDir, manifest }, cache)
  return { outDir, manifest }
}

export async function testApp(options: TestAppOptions): Promise<TestApp> {
  const root = resolve(options.root)
  const { outDir, manifest } = options.prebuilt ? { outDir: options.outDir ?? latestOutDirs.get(root), manifest: undefined } : await buildForTest(root, options)

  const errors: string[] = []
  const outside = appOutside(errors)
  // A SQLite store of the app's config, or `:memory:`, becomes a temp file of this app alone, so a test never touches the database `prunelle dev` uses.
  let storeDir: string | undefined
  const tempStore = (): string => {
    storeDir ??= mkdtempSync(join(tmpdir(), STORE_DIR_PREFIX))
    return join(storeDir, 'app.db')
  }
  const removeStore = (): void => {
    if (storeDir !== undefined)
      rmSync(storeDir, { recursive: true, force: true })
  }
  const { app, entry } = await outside.run(() => startBuiltApp({
    root: options.root,
    outDir,
    dev: options.dev,
    nodeEnv: options.nodeEnv,
    ...resolveServerConfig(undefined, options),
    store: options.store === ':memory:' ? tempStore() : options.store,
    storeFor: configured => configured === undefined || POSTGRES_RE.test(configured) ? undefined : tempStore(),
    errorSink: ({ error, request, source }) => {
      errors.push(`${source} ${request.method} ${new URL(request.url).pathname}: ${error instanceof Error ? error.message : String(error)}`)
    },
  })).catch((error: unknown) => {
    outside.release()
    removeStore()
    throw error
  })

  const cookies = new Map<string, string>()

  function cookieHeader(): string | undefined {
    if (cookies.size === 0)
      return undefined
    return [...cookies.entries()].map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('; ')
  }

  function storeSetCookiesFromHeaders(headers: Headers): void {
    const list = headers.getSetCookie?.() ?? []
    for (const raw of list) {
      const first = raw.split(';')[0] ?? ''
      const eq = first.indexOf('=')
      if (eq <= 0)
        continue
      const name = first.slice(0, eq).trim()
      const val = first.slice(eq + 1).trim()
      if (isExpiredSetCookie(raw) || val === '')
        cookies.delete(name)
      else
        cookies.set(name, safeDecodeCookieValue(val))
    }
  }

  function storeSetCookies(res: Response): void {
    storeSetCookiesFromHeaders(res.headers)
  }

  async function doFetch(pathOrReq: string | Request, init?: RequestInit): Promise<Response> {
    const req = typeof pathOrReq === 'string'
      ? new Request(ABSOLUTE_URL_RE.test(pathOrReq) ? pathOrReq : `http://localhost${pathOrReq}`, init)
      : (init !== undefined ? new Request(pathOrReq, init) : pathOrReq)

    const existing = cookieHeader()
    let withCookies = req
    if (existing !== undefined && !req.headers.has('cookie')) {
      const headers = new Headers(req.headers)
      headers.set('cookie', existing)
      withCookies = new Request(req, { headers })
    }

    const res = await outside.run(() => app.handle(withCookies))
    storeSetCookies(res)
    return res
  }

  const activeSockets = new Set<() => void>()
  let disposed = false
  const disposeApp = app.dispose
  async function dispose(): Promise<void> {
    if (disposed)
      return
    disposed = true
    for (const closeSocket of [...activeSockets])
      closeSocket()
    try {
      await outside.run(async () => disposeApp?.())
    }
    finally {
      removeStore()
      outside.release()
    }
  }
  // A test that disposes `testApp().app` itself restores the clock and fetch too.
  app.dispose = dispose

  const testing: TestApp = {
    app,
    manifest,
    cookies,
    errors,
    fetch: doFetch,
    get(path, headers) {
      return doFetch(path, headers !== undefined ? { method: 'GET', headers } : { method: 'GET' })
    },
    post(path, body, headers) {
      const h = new Headers(headers)
      if (!h.has('origin'))
        h.set('origin', defaultOriginFor(path))
      if (body instanceof FormData)
        return doFetch(path, { method: 'POST', body, headers: h })
      if (!h.has('content-type'))
        h.set('content-type', 'application/json')
      if (!h.has('accept'))
        h.set('accept', 'application/json')
      return doFetch(path, {
        method: 'POST',
        body: body === undefined ? '{}' : JSON.stringify(body),
        headers: h,
      })
    },
    ws(path, wsOptions) {
      return outside.run(() => openTestWebSocket(app, path, cookieHeader, storeSetCookiesFromHeaders, activeSockets, wsOptions))
    },
    async import<P extends string>(path: P) {
      const source = relPosix(options.root, resolve(options.root, path))
      const mod = entry?.sources[source]
      if (mod === undefined)
        throw new Error(`prunelle: testApp().import('${path}') found no bundled module. Only routes, layouts, middlewares, action files and prunelle.config.ts are bundled entries; reach ${source} through one of them.`)
      return mod as TestModule<P>
    },
    submit(action, input, headers) {
      const actionUrl = typeof action === 'string' ? action : action.url
      return doFetch(actionUrl, actionRequest(action, actionUrl, input, headers))
    },
    async submitForm(action, fields, from = '/') {
      const actionUrl = typeof action === 'string' ? action : action.url
      const res = await testing.submit(action, fields, { accept: 'text/html', referer: new URL(from, defaultOriginFor(actionUrl)).href })
      const location = res.headers.get('location')
      return res.status >= 300 && res.status < 400 && location !== null ? doFetch(location, { method: 'GET' }) : res
    },
    clearCookies() {
      cookies.clear()
    },
    clock: outside.clock,
    stub: outside.stub,
    dispose,
    [Symbol.asyncDispose]: dispose,
  }
  return testing
}

export { testBrowser, waitForIslands } from './browser'
export type {
  BrowserAriaRole,
  BrowserFilePayload,
  BrowserInputFiles,
  BrowserLocator,
  BrowserNavigateOptions,
  BrowserPage,
  BrowserRequest,
  BrowserResponse,
  BrowserRoleOptions,
  BrowserRoute,
  BrowserScreenshotOptions,
  BrowserTest,
  BrowserTestOptions,
  RawBrowserPage,
  WaitForIslandsPage,
} from './browser'
export type { StubAnswer, TestClock } from './outside'
export { WebSocketUpgradeError } from './websocket'
export type { TestWebSocket, TestWebSocketOptions } from './websocket'
