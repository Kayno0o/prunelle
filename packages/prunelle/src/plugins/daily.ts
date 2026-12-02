// A plugin's daily chore (a retention purge): on `@prunellejs/jobs` when the app has it, else in each process.

import type { ServerPluginAPI } from './types'
import { JOBS_SERVICE } from './services'

const DAY_MS = 86_400_000
// `prunelle check` and `prunelle inspect` start each plugin's server to list its routes and stop it at once: a chore waiting a minute never runs there.
const FIRST_RUN_MS = 60_000

/** Runs `chore` daily at `cron` on `@prunellejs/jobs` when the app has it; without it, a minute after start then every day in this process, logging `failure` when it throws. */
export function scheduleDaily(api: ServerPluginAPI, name: string, cron: string, chore: () => Promise<unknown>, failure: string): void {
  const jobs = api.inject(JOBS_SERVICE)
  if (jobs?.schedule !== undefined) {
    jobs.schedule(name, cron, async () => {
      await chore()
    })
    return
  }
  const run = (): void => void chore().catch((error: unknown) => console.error(failure, error))
  let timer = setTimeout(() => {
    run()
    timer = setInterval(run, DAY_MS)
    timer.unref()
  }, FIRST_RUN_MS)
  timer.unref()
  api.onShutdown(() => clearTimeout(timer))
}
