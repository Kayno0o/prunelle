import type { Browser, BrowserContext, BrowserContextOptions, Page } from 'playwright-core'
import { existsSync } from 'node:fs'
import { chromium } from 'playwright-core'

const SHARED_BROWSERS_KEY = Symbol.for('pru.test.browsers')

const defaultCandidates = (env: Record<string, string | undefined>): Array<string | undefined> =>
  [env.BUN_CHROME_PATH, chromium.executablePath(), '/usr/bin/chromium', '/usr/bin/google-chrome']

/**
 * The Chrome or Chromium a browser test drives, or `undefined` so the test skips on a machine without one.
 * Under CI (`CI` set) a missing browser throws: a green run that skipped every browser test guards nothing.
 */
export function findChrome(
  env: Record<string, string | undefined> = process.env,
  candidates: Array<string | undefined> = defaultCandidates(env),
): string | undefined {
  const found = candidates.find((path): path is string => typeof path === 'string' && path.length > 0 && existsSync(path))
  if (found === undefined && env.CI !== undefined && env.CI !== '' && env.CI !== 'false')
    throw new Error('prunelle tests: no Chrome or Chromium found under CI, so the browser tests would skip: install one and set BUN_CHROME_PATH.')
  return found
}

export interface SharedBrowserLease {
  newContext(options?: BrowserContextOptions): Promise<BrowserContext>
  newPage(options?: BrowserContextOptions): Promise<Page>
  close(): Promise<void>
}

async function getSharedBrowser(executablePath: string): Promise<Browser> {
  const g = globalThis as Record<symbol, Map<string, Promise<Browser>> | undefined>
  const pool = (g[SHARED_BROWSERS_KEY] ??= new Map())
  const existing = pool.get(executablePath)
  if (existing !== undefined) {
    const browser = await existing
    if (browser.isConnected())
      return browser
    if (pool.get(executablePath) === existing)
      pool.delete(executablePath)
  }
  const launching = chromium.launch({ headless: true, executablePath, handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false })
  pool.set(executablePath, launching)
  try {
    const browser = await launching
    browser.on('disconnected', () => {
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

/**
 * Acquires a lease on the process-wide Chromium shared with `testBrowser()`.
 * Every context/page opened through the lease is isolated and closed by `lease.close()` without restarting Chromium.
 */
export async function sharedBrowser(executablePath: string): Promise<SharedBrowserLease> {
  const browser = await getSharedBrowser(executablePath)
  const contexts = new Set<BrowserContext>()
  const openContext = async (options?: BrowserContextOptions): Promise<BrowserContext> => {
    const context = await browser.newContext(options)
    contexts.add(context)
    context.on('close', () => { contexts.delete(context) })
    return context
  }
  return {
    newContext: openContext,
    async newPage(options) {
      const context = await openContext(options)
      const page = await context.newPage()
      page.on('close', () => {
        if (contexts.delete(context))
          void context.close().catch((err: unknown) => { void err })
      })
      return page
    },
    async close() {
      const open = [...contexts]
      contexts.clear()
      await Promise.allSettled(open.map(context => context.close()))
    },
  }
}
