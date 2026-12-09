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

export interface BrowserPage {
  readonly url: string
  /** Page errors, `console.error` messages and failed requests (status 400 and up, but the favicon) seen since the page opened. */
  readonly errors: string[]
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

// The few playwright-core types used here, so an app's typecheck never needs playwright-core installed.
interface Page {
  url(): string
  on(event: 'pageerror', listener: (error: Error) => void): void
  on(event: 'response', listener: (response: { status: () => number, url: () => string }) => void): void
  on(event: 'console', listener: (message: { type: () => string, text: () => string }) => void): void
  goto(url: string, options: { waitUntil: 'load', timeout: number }): Promise<unknown>
  evaluate<T>(fn: string | (() => T | Promise<T>)): Promise<T>
  waitForSelector(selector: string, options: { timeout: number }): Promise<unknown>
  waitForFunction(fn: string | (() => unknown), arg: undefined, options: { timeout: number }): Promise<unknown>
  click(selector: string, options: { timeout: number }): Promise<void>
  hover(selector: string, options: { timeout: number }): Promise<void>
  fill(selector: string, value: string, options: { timeout: number }): Promise<void>
  keyboard: { press(key: string): Promise<void> }
  locator(selector: string): { first: () => { innerText: (options: { timeout: number }) => Promise<string> } }
}
interface BrowserContext {
  newPage(): Promise<Page>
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
    return h === 'visible' || h === 'idle' || h === 'interaction' || (h !== null && h.startsWith('media(')) || (el as Element & { _d?: unknown })._d !== undefined
  })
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

function wrapPage(page: Page, context: BrowserContext, timeout: number, onClose: () => void): BrowserPage {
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
    async evaluate(fn) {
      return await page.evaluate(fn as () => never)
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
      const url = new URL(path, at).href
      const wrapped = wrapPage(page, context, timeout, () => { contexts.delete(context) })
      // Not `networkidle`: a page that polls or streams never goes idle.
      await page.goto(url, { waitUntil: 'load', timeout })
      try {
        await page.waitForFunction(islandsHydrated, undefined, { timeout })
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
