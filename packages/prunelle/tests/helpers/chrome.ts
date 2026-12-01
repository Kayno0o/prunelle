import { existsSync } from 'node:fs'
import { chromium } from 'playwright-core'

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
