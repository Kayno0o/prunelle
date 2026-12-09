// `prunelle start`, in the process that serves: the built app on its port. A new build is not loaded here, as Bun never unloads a module: the primary starts new workers on it (`superviseWorkers().roll()`) and tells this one to stop.

import type { PrunelleApp, PrunelleServer } from './http'
import { markHandled } from './discard'
import { startBuiltApp } from './loader'
import { reportServing, RESUME_MESSAGE, RETIRE_MESSAGE, SWAPPING_MESSAGE, workerOf } from './workers'

/** How long a retired worker keeps listening, answering what reaches it with its own build, before it stops: the kernel resets a connection still queued on a socket that closes. */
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
// Once they listen, what is held and what reaches this process in the grace before it stops is answered by this build, never with a redirect, which a client that follows none (a webhook, curl) takes as an empty answer; this process then stops as SIGTERM does.
function holdDuringSwaps(current: PrunelleApp, server: PrunelleServer): void {
  let held: PromiseWithResolvers<void> | undefined
  const release = (): void => {
    held?.resolve()
    held = undefined
  }
  process.on('message', (message) => {
    if (message === SWAPPING_MESSAGE && held === undefined) {
      const pending = Promise.withResolvers<void>()
      markHandled(pending.promise)
      held = pending
      server.reload({
        routes: {},
        fetch: async (request: Request) => {
          await pending.promise
          const response = await current.handle(request, server.requestIP(request)?.address, seconds => server.timeout(request, seconds))
          // A client on this connection opens a new one, which the kernel may give to a new worker, before this process stops and closes it.
          const closing = new Response(response.body, response)
          closing.headers.set('connection', 'close')
          return closing
        },
      })
    }
    else if (message === RESUME_MESSAGE && held !== undefined) {
      current.reloadInto!(server)
      release()
    }
    else if (message === RETIRE_MESSAGE) {
      release()
      setTimeout(() => process.kill(process.pid, 'SIGTERM'), RETIRE_GRACE_MS)
    }
  })
  process.once('SIGTERM', release)
}
