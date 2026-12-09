// `prunelle start`, in the process that serves: the built app on its port. A new build is not loaded here, as Bun never unloads a module: the primary starts new workers on it (`superviseWorkers().roll()`) and tells this one to stop.

import type { PrunelleApp, PrunelleServer } from './http'
import { markHandled } from './discard'
import { startBuiltApp } from './loader'
import { reportServing, RESUME_MESSAGE, RETIRE_MESSAGE, SWAPPING_MESSAGE, workerOf } from './workers'

/** How long a retired worker keeps listening, sending what reaches it to the new workers, before it stops: the kernel resets a connection still queued on a socket that closes. */
const RETIRE_GRACE_MS = 500

export interface StartOptions {
  root: string
  port: number
  hostname: string
  /** Shares the port with the other workers, and the next generation of them, of a `prunelle start`. */
  reusePort?: boolean | undefined
}

/** The server, and an app for `handleSignals()`; `outDir` is the folder it serves from, which the primary watches for the next build. */
export async function startServer(options: StartOptions): Promise<{ app: PrunelleApp, server: PrunelleServer }> {
  const built = await startBuiltApp({ root: options.root })
  const app = built.app
  const outDir = built.outDir
  const isStatic = built.entry === undefined
  if (workerOf() !== undefined)
    reportServing({ root: options.root, outDir, isStatic })
  const server = app.serve(options.port, options.hostname, { reusePort: options.reusePort })
  if (app.reloadInto !== undefined)
    holdDuringSwaps(app, server)
  return { app, server }
}

// From the first rename of a swap until the new workers listen, requests wait: the files of this build are going, so a page it answered now would miss its assets.
// Once they listen, a request held is sent to the same address, which the kernel gives to a new worker; this process then stops as SIGTERM does.
function holdDuringSwaps(current: PrunelleApp, server: PrunelleServer): void {
  let held: PromiseWithResolvers<'resume' | 'retire'> | undefined
  const release = (outcome: 'resume' | 'retire'): void => {
    held?.resolve(outcome)
    held = undefined
  }
  process.on('message', (message) => {
    if (message === SWAPPING_MESSAGE && held === undefined) {
      const pending = Promise.withResolvers<'resume' | 'retire'>()
      markHandled(pending.promise)
      held = pending
      server.reload({
        routes: {},
        fetch: async (request: Request) => {
          if (await pending.promise === 'resume')
            return current.handle(request, server.requestIP(request)?.address, seconds => server.timeout(request, seconds))
          const url = new URL(request.url)
          // `connection: close` makes the client open a new connection, which the kernel may give to a new worker; on the same connection it would reach this one again.
          return new Response(null, { status: 307, headers: { ...current.securityHeaders, location: `${url.pathname}${url.search}`, connection: 'close' } })
        },
      })
    }
    else if (message === RESUME_MESSAGE && held !== undefined) {
      current.reloadInto!(server)
      release('resume')
    }
    else if (message === RETIRE_MESSAGE) {
      release('retire')
      setTimeout(() => process.kill(process.pid, 'SIGTERM'), RETIRE_GRACE_MS)
    }
  })
  process.once('SIGTERM', () => release('retire'))
}
