// prunelle/test browser tests: the built app served on a loopback port of its own, its pages opened in Chromium with islands hydrated.

import type { TestApp, TestAppOptions } from './index'
import type { MountedApp } from './mount'
import { existsSync } from 'node:fs'
import { testApp } from './index'
import { serveMount } from './mount'

export interface BrowserTestOptions extends TestAppOptions {
  /** Chrome or Chromium executable; defaults to `BUN_CHROME_PATH`, Playwright's own, then the system's. */
  browserPath?: string | undefined
  /** Milliseconds `open`, `waitFor` and `click` wait before they throw. Default 10000. */
  timeout?: number | undefined
}

export interface BrowserScreenshotOptions {
  /** Writes the PNG bytes to this file path in addition to returning them. */
  path?: string | undefined
  /** Captures the full scrollable page instead of only the current viewport. */
  fullPage?: boolean | undefined
}

export interface BrowserFilePayload {
  name: string
  mimeType: string
  buffer: Buffer
}

export type BrowserInputFiles = string | readonly string[] | BrowserFilePayload | readonly BrowserFilePayload[]

export type BrowserAriaRole =
  | 'alert' | 'alertdialog' | 'article' | 'banner' | 'button' | 'cell' | 'checkbox'
  | 'combobox' | 'complementary' | 'contentinfo' | 'dialog' | 'figure' | 'form'
  | 'grid' | 'gridcell' | 'group' | 'heading' | 'img' | 'link' | 'list' | 'listbox'
  | 'listitem' | 'main' | 'menu' | 'menubar' | 'menuitem' | 'navigation' | 'option'
  | 'progressbar' | 'radio' | 'radiogroup' | 'region' | 'row' | 'search' | 'searchbox'
  | 'separator' | 'slider' | 'spinbutton' | 'status' | 'switch' | 'tab' | 'table'
  | 'tablist' | 'tabpanel' | 'textbox' | 'toolbar' | 'tooltip' | 'tree' | 'treeitem'
  | (string & {})

export interface BrowserRoleOptions {
  checked?: boolean | undefined
  disabled?: boolean | undefined
  exact?: boolean | undefined
  expanded?: boolean | undefined
  includeHidden?: boolean | undefined
  level?: number | undefined
  name?: string | RegExp | undefined
  pressed?: boolean | undefined
  selected?: boolean | undefined
}

export interface BrowserNavigateOptions {
  timeout?: number | undefined
  waitUntil?: 'load' | 'domcontentloaded' | 'networkidle' | 'commit' | undefined
}

export interface BrowserRequest {
  url(): string
  method(): string
  headers(): Record<string, string>
  postData(): string | null
  resourceType(): string
}

export interface BrowserResponse {
  url(): string
  status(): number
  statusText(): string
  ok(): boolean
  headers(): Record<string, string>
  text(): Promise<string>
  json(): Promise<unknown>
  body(): Promise<Buffer>
  request(): BrowserRequest
}

export interface BrowserRoute {
  abort(errorCode?: string): Promise<void>
  continue(options?: {
    headers?: Record<string, string> | undefined
    method?: string | undefined
    postData?: string | Buffer | undefined
    url?: string | undefined
  }): Promise<void>
  fallback(options?: {
    headers?: Record<string, string> | undefined
    method?: string | undefined
    postData?: string | Buffer | undefined
    url?: string | undefined
  }): Promise<void>
  fulfill(options?: {
    body?: string | Buffer | undefined
    contentType?: string | undefined
    headers?: Record<string, string> | undefined
    json?: unknown
    path?: string | undefined
    status?: number | undefined
  }): Promise<void>
  request(): BrowserRequest
}

export interface BrowserLocator {
  click(options?: { timeout?: number | undefined }): Promise<void>
  hover(options?: { timeout?: number | undefined }): Promise<void>
  fill(value: string, options?: { timeout?: number | undefined }): Promise<void>
  press(key: string, options?: { timeout?: number | undefined }): Promise<void>
  check(options?: { timeout?: number | undefined }): Promise<void>
  uncheck(options?: { timeout?: number | undefined }): Promise<void>
  selectOption(
    values: string | readonly string[] | { value?: string | undefined, label?: string | undefined, index?: number | undefined },
    options?: { timeout?: number | undefined },
  ): Promise<string[]>
  setInputFiles(files: BrowserInputFiles, options?: { timeout?: number | undefined }): Promise<void>
  focus(options?: { timeout?: number | undefined }): Promise<void>
  innerText(options?: { timeout?: number | undefined }): Promise<string>
  textContent(options?: { timeout?: number | undefined }): Promise<string | null>
  inputValue(options?: { timeout?: number | undefined }): Promise<string>
  getAttribute(name: string, options?: { timeout?: number | undefined }): Promise<string | null>
  isVisible(): Promise<boolean>
  isHidden(): Promise<boolean>
  isEnabled(options?: { timeout?: number | undefined }): Promise<boolean>
  isDisabled(options?: { timeout?: number | undefined }): Promise<boolean>
  isChecked(options?: { timeout?: number | undefined }): Promise<boolean>
  count(): Promise<number>
  first(): BrowserLocator
  last(): BrowserLocator
  nth(index: number): BrowserLocator
  locator(selector: string): BrowserLocator
  getByRole(role: BrowserAriaRole, options?: BrowserRoleOptions): BrowserLocator
  getByLabel(text: string | RegExp, options?: { exact?: boolean | undefined }): BrowserLocator
  getByText(text: string | RegExp, options?: { exact?: boolean | undefined }): BrowserLocator
  waitFor(options?: { state?: 'attached' | 'detached' | 'visible' | 'hidden' | undefined, timeout?: number | undefined }): Promise<void>
  screenshot(options?: BrowserScreenshotOptions & { timeout?: number | undefined }): Promise<Buffer>
  allInnerTexts(): Promise<string[]>
  allTextContents(): Promise<string[]>
  evaluate<T>(fn: (el: Element) => T | Promise<T>): Promise<T>
}

/** Narrow structural slice of Playwright's `Page`, avoiding a compile-time `playwright-core` dependency (#445, #591). */
export interface RawBrowserPage {
  url(): string
  title(): Promise<string>
  content(): Promise<string>
  on(event: 'pageerror', listener: (error: Error) => void): void
  on(event: 'response', listener: (response: BrowserResponse) => void): void
  on(event: 'console', listener: (message: { type: () => string, text: () => string }) => void): void
  on(event: string, listener: (...args: never[]) => void): void
  off(event: string, listener: (...args: never[]) => void): void
  goto(url: string, options?: BrowserNavigateOptions): Promise<BrowserResponse | null>
  reload(options?: BrowserNavigateOptions): Promise<BrowserResponse | null>
  goBack(options?: BrowserNavigateOptions): Promise<BrowserResponse | null>
  goForward(options?: BrowserNavigateOptions): Promise<BrowserResponse | null>
  evaluate<T, Arg = undefined>(fn: string | ((arg: Arg) => T | Promise<T>), arg?: Arg): Promise<T>
  waitForSelector(selector: string, options?: { state?: 'attached' | 'detached' | 'visible' | 'hidden' | undefined, timeout?: number | undefined }): Promise<unknown>
  waitForFunction<Arg = undefined>(fn: string | ((arg: Arg) => unknown), arg?: Arg, options?: { polling?: number | 'raf' | undefined, timeout?: number | undefined }): Promise<unknown>
  waitForURL(url: string | RegExp | ((url: URL) => boolean), options?: BrowserNavigateOptions): Promise<void>
  waitForLoadState(state?: 'load' | 'domcontentloaded' | 'networkidle', options?: { timeout?: number | undefined }): Promise<void>
  waitForResponse(
    urlOrPredicate: string | RegExp | ((response: BrowserResponse) => boolean | Promise<boolean>),
    options?: { timeout?: number | undefined },
  ): Promise<BrowserResponse>
  click(selector: string, options?: { timeout?: number | undefined }): Promise<void>
  hover(selector: string, options?: { timeout?: number | undefined }): Promise<void>
  fill(selector: string, value: string, options?: { timeout?: number | undefined }): Promise<void>
  setInputFiles(selector: string, files: BrowserInputFiles, options?: { timeout?: number | undefined }): Promise<void>
  screenshot(options?: BrowserScreenshotOptions & { timeout?: number | undefined }): Promise<Buffer>
  route(
    url: string | RegExp | ((url: URL) => boolean),
    handler: (route: BrowserRoute, request: BrowserRequest) => unknown,
  ): Promise<void>
  unroute(
    url: string | RegExp | ((url: URL) => boolean),
    handler?: (route: BrowserRoute, request: BrowserRequest) => unknown,
  ): Promise<void>
  locator(selector: string): BrowserLocator
  getByRole(role: BrowserAriaRole, options?: BrowserRoleOptions): BrowserLocator
  getByLabel(text: string | RegExp, options?: { exact?: boolean | undefined }): BrowserLocator
  getByText(text: string | RegExp, options?: { exact?: boolean | undefined }): BrowserLocator
  setViewportSize(viewportSize: { width: number, height: number }): Promise<void>
  emulateMedia(params?: {
    colorScheme?: 'light' | 'dark' | 'no-preference' | null | undefined
    media?: 'screen' | 'print' | null | undefined
    reducedMotion?: 'reduce' | 'no-preference' | null | undefined
  }): Promise<void>
  setDefaultTimeout(timeout: number): void
  keyboard: {
    press(key: string): Promise<void>
    type(text: string): Promise<void>
    down(key: string): Promise<void>
    up(key: string): Promise<void>
  }
  mouse: {
    move(x: number, y: number): Promise<void>
    click(x: number, y: number): Promise<void>
    down(): Promise<void>
    up(): Promise<void>
    wheel(deltaX: number, deltaY: number): Promise<void>
  }
  close(): Promise<void>
}

export interface WaitForIslandsPage {
  waitForFunction(fn: () => boolean, arg?: undefined, options?: { timeout?: number }): Promise<unknown>
}

export interface BrowserPage {
  readonly url: string
  /** Page errors, `console.error` messages and failed requests (status 400 and up, but the favicon) seen since the page opened. */
  readonly errors: string[]
  /** Underlying Playwright `Page`, structurally typed so apps without `playwright-core` still typecheck (#591). */
  readonly raw: RawBrowserPage
  /** Runs `fn` (or the expression string) in the page and returns its JSON-serializable result. */
  evaluate<T>(fn: string | (() => T | Promise<T>)): Promise<T>
  /** Waits for a CSS selector to match, or for `fn` to return a truthy value in the page. */
  waitFor(selectorOrFn: string | (() => unknown)): Promise<void>
  click(selector: string): Promise<void>
  /** Moves the pointer over the first element matching `selector`, as a visitor hovering a link does. */
  hover(selector: string): Promise<void>
  fill(selector: string, value: string): Promise<void>
  /** Presses a key (`'Escape'`, `'ArrowRight'`, `'Tab'`) through the browser's keyboard input pipeline. */
  press(key: string): Promise<void>
  /** The text content of the first element matching `selector`. */
  text(selector: string): Promise<string>
  /** Captures a PNG screenshot of the page (or the full scrollable page when `fullPage: true`), optionally writing it to `path`. */
  screenshot(options?: BrowserScreenshotOptions): Promise<Buffer>
  locator(selector: string): BrowserLocator
  getByRole(role: BrowserAriaRole, options?: BrowserRoleOptions): BrowserLocator
  getByLabel(text: string | RegExp, options?: { exact?: boolean | undefined }): BrowserLocator
  getByText(text: string | RegExp, options?: { exact?: boolean | undefined }): BrowserLocator
  /** Intercepts matching network requests made by the page (fulfill, continue, abort or fallback). */
  route(
    url: string | RegExp | ((url: URL) => boolean),
    handler: (route: BrowserRoute, request: BrowserRequest) => unknown,
  ): Promise<void>
  /** Navigates back in session history and waits for eager islands to hydrate. */
  goBack(options?: BrowserNavigateOptions): Promise<BrowserResponse | null>
  /** Navigates forward in session history and waits for eager islands to hydrate. */
  goForward(options?: BrowserNavigateOptions): Promise<BrowserResponse | null>
  /** Sets the files selected by a file `<input>` matching `selector`. */
  setInputFiles(selector: string, files: BrowserInputFiles): Promise<void>
  /** Waits for a network response matching a URL string, RegExp or predicate. */
  waitForResponse(
    urlOrPredicate: string | RegExp | ((response: BrowserResponse) => boolean | Promise<boolean>),
    options?: { timeout?: number | undefined },
  ): Promise<BrowserResponse>
  close(): Promise<void>
}

export interface BrowserTest {
  /** The built app, for requests that need no browser. */
  readonly app: TestApp
  /** `http://127.0.0.1:<port>`, a port the test owns. */
  readonly origin: string
  /** Opens `path` and resolves once the page has loaded and the islands that hydrate on load have hydrated; `reducedMotion` opens it for a visitor asking for less motion, `viewport` at a window size such as a phone's. */
  open(path: string, options?: OpenOptions): Promise<BrowserPage>
  /** Opens the component `file` exports (its default export, or `export`) alone on an empty page with `props` (JSON values), built and hydrated as the app's pages are; the app is built once per component. */
  mount(file: string, props?: Record<string, unknown>, options?: OpenOptions & { export?: string | undefined }): Promise<BrowserPage>
  /** Closes the browser and the server. */
  close(): Promise<void>
}

interface OpenOptions {
  reducedMotion?: boolean | undefined
  /** The window's size in CSS pixels, such as `{ width: 360, height: 800 }` for a phone; Playwright's default is 1280 by 720. */
  viewport?: { width: number, height: number } | undefined
}

interface ContextOptions {
  reducedMotion?: 'reduce'
  viewport?: { width: number, height: number }
}

function contextOptions(options: OpenOptions | undefined): ContextOptions | undefined {
  if (options?.reducedMotion !== true && options?.viewport === undefined)
    return undefined
  return {
    ...(options.reducedMotion === true ? { reducedMotion: 'reduce' as const } : {}),
    ...(options.viewport !== undefined ? { viewport: options.viewport } : {}),
  }
}

const DEFAULT_TIMEOUT_MS = 10_000
// A specifier tsc does not resolve, so an app that never calls testBrowser() typechecks without playwright-core (#445).
const PLAYWRIGHT_SPECIFIER = 'playwright-core'

interface BrowserContext {
  newPage(): Promise<RawBrowserPage>
  close(): Promise<void>
}
interface Browser {
  newContext(options?: ContextOptions): Promise<BrowserContext>
  isConnected?(): boolean
  on?(event: 'disconnected', listener: () => void): void
  close(): Promise<void>
}

const SHARED_BROWSERS_KEY = Symbol.for('pru.test.browsers')

function sharedBrowserPool(): Map<string, Promise<Browser>> {
  const g = globalThis as Record<symbol, Map<string, Promise<Browser>> | undefined>
  return (g[SHARED_BROWSERS_KEY] ??= new Map())
}

async function acquireBrowser(playwright: PlaywrightCore, executablePath: string, pooled: boolean): Promise<Browser> {
  if (!pooled)
    return await playwright.chromium.launch({ headless: true, executablePath })
  const pool = sharedBrowserPool()
  const existing = pool.get(executablePath)
  if (existing !== undefined) {
    try {
      const browser = await existing
      if (browser.isConnected?.() !== false)
        return browser
    }
    catch (error) {
      if (pool.get(executablePath) === existing)
        pool.delete(executablePath)
      throw error
    }
    if (pool.get(executablePath) === existing)
      pool.delete(executablePath)
  }
  // Disable Playwright's signal traps on the pooled browser so tests that call `process.emit('SIGINT'/'SIGTERM')` do not trigger `process.exit(130)`.
  const launching = playwright.chromium.launch({ headless: true, executablePath, handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false })
  pool.set(executablePath, launching)
  try {
    const browser = await launching
    browser.on?.('disconnected', () => {
      if (pool.get(executablePath) === launching)
        pool.delete(executablePath)
    })
    return browser
  }
  catch (error) {
    if (pool.get(executablePath) === launching)
      pool.delete(executablePath)
    throw error
  }
}

// True once every island that hydrates on load has hydrated; the ones waiting to be seen, idle, touched or matching a media query are left to the test.
// Passed as a function (not a string) so Playwright evaluates it via CDP rather than `eval()`, which strict CSP + Trusted Types blocks.
function islandsHydrated(): boolean {
  return [...document.querySelectorAll('pru-island')].every((el) => {
    const h = el.getAttribute('h')
    return h === 'visible' || h === 'idle' || h === 'interaction' || (h !== null && h.startsWith('media(')) || el.hasAttribute('data-hydrated')
  })
}

/** Waits until every eager `<pru-island>` on the page carries `data-hydrated`; deferred `visible`, `idle`, `interaction` and `media(...)` islands are left to the test. */
export async function waitForIslands(
  page: WaitForIslandsPage | BrowserPage,
  options?: { timeout?: number | undefined },
): Promise<void> {
  const target = 'waitForFunction' in page ? page : page.raw
  const opts = options?.timeout !== undefined ? { timeout: options.timeout } : undefined
  await target.waitForFunction(islandsHydrated, undefined, opts)
}

interface PlaywrightCore {
  chromium: {
    launch: (options: {
      headless: boolean
      executablePath: string
      handleSIGINT?: boolean
      handleSIGTERM?: boolean
      handleSIGHUP?: boolean
    }) => Promise<Browser>
    executablePath: () => string
  }
}

async function loadPlaywright(): Promise<PlaywrightCore> {
  try {
    return await import(PLAYWRIGHT_SPECIFIER) as PlaywrightCore
  }
  catch {
    throw new Error('prunelle: browser tests need playwright-core, and it is not installed: run `bun add -d playwright-core`.')
  }
}

function findBrowser(playwright: PlaywrightCore, given: string | undefined): string {
  if (given !== undefined) {
    if (!existsSync(given))
      throw new Error(`prunelle: no browser at ${given}: give the path of Chrome or Chromium as \`browserPath\`, or set BUN_CHROME_PATH.`)
    return given
  }
  const found = [process.env.BUN_CHROME_PATH, playwright.chromium.executablePath(), '/usr/bin/chromium', '/usr/bin/google-chrome']
    .find((path): path is string => typeof path === 'string' && path.length > 0 && existsSync(path))
  if (found === undefined)
    throw new Error('prunelle: browser tests found no Chrome or Chromium: install one, run `bunx playwright install chromium`, or give its path as `browserPath` or BUN_CHROME_PATH.')
  return found
}

function navigateOptions(timeout: number, options: BrowserNavigateOptions | undefined): { timeout: number, waitUntil?: 'load' | 'domcontentloaded' | 'networkidle' | 'commit' } {
  return options?.waitUntil !== undefined
    ? { timeout: options.timeout ?? timeout, waitUntil: options.waitUntil }
    : { timeout: options?.timeout ?? timeout }
}

function wrapPage(page: RawBrowserPage, context: BrowserContext, timeout: number, onClose: () => void): BrowserPage {
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  // A failed load logs a console error without its URL, so the response names it instead; the favicon browsers ask for unprompted is no mistake of the app.
  page.on('response', (response) => {
    if (response.status() >= 400 && !response.url().endsWith('/favicon.ico'))
      errors.push(`${response.status()} ${response.url()}`)
  })
  page.on('console', (message) => {
    if (message.type() === 'error' && !message.text().startsWith('Failed to load resource'))
      errors.push(message.text())
  })
  return {
    get url() {
      return page.url()
    },
    errors,
    raw: page,
    async evaluate(fn) {
      return await page.evaluate(fn)
    },
    async waitFor(selectorOrFn) {
      if (typeof selectorOrFn === 'string')
        await page.waitForSelector(selectorOrFn, { timeout })
      else
        await page.waitForFunction(selectorOrFn, undefined, { timeout })
    },
    async click(selector) {
      await page.click(selector, { timeout })
    },
    async hover(selector) {
      await page.hover(selector, { timeout })
    },
    async fill(selector, value) {
      await page.fill(selector, value, { timeout })
    },
    async press(key) {
      await page.keyboard.press(key)
    },
    async text(selector) {
      return await page.locator(selector).first().innerText({ timeout })
    },
    async screenshot(options) {
      const opts: { timeout: number, path?: string, fullPage?: boolean } = { timeout }
      if (options?.path !== undefined)
        opts.path = options.path
      if (options?.fullPage !== undefined)
        opts.fullPage = options.fullPage
      return await page.screenshot(opts)
    },
    locator(selector) {
      return page.locator(selector)
    },
    getByRole(role, options) {
      return page.getByRole(role, options)
    },
    getByLabel(text, options) {
      return page.getByLabel(text, options)
    },
    getByText(text, options) {
      return page.getByText(text, options)
    },
    async route(url, handler) {
      await page.route(url, handler)
    },
    async goBack(options) {
      const opts = navigateOptions(timeout, options)
      const res = await page.goBack(opts)
      await waitForIslands(page, { timeout: opts.timeout })
      return res
    },
    async goForward(options) {
      const opts = navigateOptions(timeout, options)
      const res = await page.goForward(opts)
      await waitForIslands(page, { timeout: opts.timeout })
      return res
    },
    async setInputFiles(selector, files) {
      await page.setInputFiles(selector, files, { timeout })
    },
    async waitForResponse(urlOrPredicate, options) {
      return await page.waitForResponse(urlOrPredicate, { timeout: options?.timeout ?? timeout })
    },
    async close() {
      onClose()
      await context.close()
    },
  }
}

/** Builds the app for production, serves it on 127.0.0.1 on a free port and opens its pages in Chromium. */
export async function testBrowser(options: BrowserTestOptions): Promise<BrowserTest> {
  const playwright = await loadPlaywright()
  const executablePath = findBrowser(playwright, options.browserPath)
  const timeout = options.timeout ?? DEFAULT_TIMEOUT_MS
  const app = await testApp({ ...options, minify: options.minify ?? true })
  const server = app.app.serve(0, '127.0.0.1')
  const origin = `http://127.0.0.1:${server.port}`
  const stop = async () => {
    server.stop(true)
    await app.app.dispose?.()
  }
  const pooled = process.env.NODE_ENV === 'test'
  let browser: Browser
  try {
    browser = await acquireBrowser(playwright, executablePath, pooled)
  }
  catch (error) {
    await stop()
    throw error
  }
  const contexts = new Set<BrowserContext>()
  const mounts = new Map<string, Promise<MountedApp>>()
  const openAt = async (at: string, path: string, openOptions: OpenOptions | undefined): Promise<BrowserPage> => {
    const context = await browser.newContext(contextOptions(openOptions))
    contexts.add(context)
    try {
      const page = await context.newPage()
      page.setDefaultTimeout?.(timeout)
      const url = new URL(path, at).href
      const wrapped = wrapPage(page, context, timeout, () => { contexts.delete(context) })
      // Not `networkidle`: a page that polls or streams never goes idle.
      await page.goto(url, { waitUntil: 'load', timeout })
      try {
        await waitForIslands(page, { timeout })
      }
      catch (error) {
        const seen = wrapped.errors.length > 0 ? `; the page reported: ${wrapped.errors.join('; ')}` : ''
        throw new Error(`prunelle: the islands of ${url} did not hydrate within ${timeout} ms${seen}.`, { cause: error })
      }
      return wrapped
    }
    catch (error) {
      contexts.delete(context)
      await context.close().catch(() => undefined)
      throw error
    }
  }
  return {
    app,
    origin,
    open: async (path, openOptions) => openAt(origin, path, openOptions),
    async mount(file, props = {}, mountOptions) {
      const exportName = mountOptions?.export ?? 'default'
      const key = `${file}#${exportName}`
      let mounted = mounts.get(key)
      if (mounted === undefined) {
        mounted = serveMount(options, file, exportName)
        mounts.set(key, mounted)
        // A mount that failed to build is tried again by the next call rather than failing it too.
        mounted.catch(() => mounts.delete(key))
      }
      return openAt((await mounted).origin, `/?props=${encodeURIComponent(JSON.stringify(props))}`, mountOptions)
    },
    async close() {
      try {
        if (pooled) {
          const open = [...contexts]
          contexts.clear()
          await Promise.allSettled(open.map(context => context.close()))
        }
        else {
          await browser.close()
        }
      }
      finally {
        const built = await Promise.allSettled(mounts.values())
        await Promise.all(built.map(async result => result.status === 'fulfilled' ? result.value.close() : undefined))
        await stop()
      }
    },
  }
}
