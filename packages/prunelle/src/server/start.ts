// `prunelle start`, in the process that serves: the built app on its port. A new build is not loaded here, as Bun never unloads a module: the primary starts new workers on it (`superviseWorkers().roll()`) and tells this one to stop.

import type { PrunelleApp, PrunelleServer } from './http'
import { markHandled } from './discard'
import { clientAddress, forwardRequest, localOrigin } from './forward'
import { startBuiltApp } from './loader'
import { FORWARD_TOKEN_ENV, reportServing, RESUME_MESSAGE, RETIRE_MESSAGE, SWAPPING_MESSAGE, workerOf } from './workers'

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
    await reportServing({ root: options.root, outDir, isStatic })
  const server = app.serve(options.port, options.hostname, { reusePort: options.reusePort })
  if (app.reloadInto !== undefined)
    holdDuringSwaps(app, server)
  return { app, server }
}

type Outcome = 'resume' | 'retire'

// From the first rename of a swap until the new workers listen, requests wait: the files of this build are going, so a page it answered now would miss its assets.
// Once they listen, this process stops listening, which lets the requests it took finish, and sends each request it holds to the new workers on this port over loopback, answering with theirs unchanged, never with a redirect, which a client that follows none (a webhook, curl) takes as an empty answer; the client address travels in a header only the workers of this run believe. It then stops as SIGTERM does.
// If the new build fails to load instead, this build answers what it holds.
function holdDuringSwaps(current: PrunelleApp, server: PrunelleServer): void {
  const token = process.env[FORWARD_TOKEN_ENV]
  const origin = localOrigin(server)
  let held: PromiseWithResolvers<Outcome> | undefined
  const hold = (): PromiseWithResolvers<Outcome> => {
    const pending = Promise.withResolvers<Outcome>()
    markHandled(pending.promise)
    held = pending
    server.reload({
      routes: {},
      fetch: async (request: Request) => {
        const address = clientAddress(request, server, token)
        if (await pending.promise === 'retire' && token !== undefined) {
          server.timeout(request, 0)
          return forwardRequest(request, origin, token, address)
        }
        return current.handle(request, address, seconds => server.timeout(request, seconds))
      },
    })
    return pending
  }
  const release = (outcome: Outcome): void => {
    held?.resolve(outcome)
    held = undefined
  }
  process.on('message', (message) => {
    if (message === SWAPPING_MESSAGE && held === undefined)
      hold()
    else if (message === RESUME_MESSAGE && held !== undefined) {
      current.reloadInto!(server)
      release('resume')
    }
    else if (message === RETIRE_MESSAGE) {
      held ??= hold()
      // With no listener of this process left on the port, the kernel gives new connections to the new workers; what was taken finishes here.
      void server.stop()
      release('retire')
      process.kill(process.pid, 'SIGTERM')
    }
  })
  process.once('SIGTERM', () => release('resume'))
}
