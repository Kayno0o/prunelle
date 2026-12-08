// `prunelle start`: serves the built app, and reloads it in-process when a `prunelle build` swaps a new outDir in, so a deploy needs no restart.

import type { PrunelleApp, PrunelleServer } from './http'
import { existsSync, readdirSync, statSync, watch } from 'node:fs'
import { basename, dirname, join, relative } from 'node:path'
import { markHandled } from './discard'
import { startBuiltApp } from './loader'

/** How long a swap may leave the outDir missing before the server goes back to the build it had. */
const SWAP_TIMEOUT_MS = 2000

export interface StartOptions {
  root: string
  port: number
  hostname: string
  /** Shares the port with the other workers of a `prunelle start --workers`. */
  reusePort?: boolean | undefined
  /** Says nothing when a new build loads, the first worker saying it for the others; a build that fails to load is still logged. */
  quietReload?: boolean | undefined
}

async function disposeApp(app: PrunelleApp): Promise<void> {
  try {
    await app.closeStreams?.()
    await app.dispose?.()
  }
  catch (err) {
    console.error('prunelle start: failed to dispose previous build:', err)
  }
}

/** The server, and an app that forwards to whichever build it serves, for `handleSignals()`. */
export async function startServer(options: StartOptions): Promise<{ app: PrunelleApp, server: PrunelleServer }> {
  const first = await startBuiltApp({ root: options.root })
  let current = first.app
  const server = current.serve(options.port, options.hostname, { reusePort: options.reusePort })
  const app: PrunelleApp = {
    handle: async (request, remoteIp, setIdleTimeout) => current.handle(request, remoteIp, setIdleTimeout),
    upgrade: async (request, remoteIp) => current.upgrade!(request, remoteIp),
    serve: () => server,
    perProcessState: () => current.perProcessState?.() ?? [],
    closeStreams: async () => current.closeStreams?.(),
    dispose: async () => {
      watcher?.stop()
      await current.dispose?.()
    },
  }
  const watcher = current.reloadInto !== undefined
    ? watchSwaps(first.outDir, first.entry === undefined, () => current, next => current = next, options.root, server, options.quietReload !== true)
    : undefined
  return { app, server }
}

/** Watches the folder holding `outDir` for the rename a build's swap makes, then loads the new build and swaps its handlers in. */
function watchSwaps(outDir: string, isStatic: boolean, current: () => PrunelleApp, setCurrent: (app: PrunelleApp) => void, root: string, server: PrunelleServer, announce: boolean): { stop: () => void } {
  const name = basename(outDir)
  const shown = relative(root, outDir) || '.'
  // A `--static` export has no manifest: the folder being back with files in it is the sign.
  const landed = (): boolean => existsSync(join(outDir, 'manifest.json')) || (isStatic && existsSync(outDir) && readdirSync(outDir).length > 0)
  // Each build lands as a new folder, so its inode and birth time tell a new build from the one served: the two events of one swap, read late on a loaded machine, load it once, and a folder given the inode of a deleted one is still new.
  const folderId = (): string | undefined => {
    const stat = statSync(outDir, { throwIfNoEntry: false })
    return stat === undefined ? undefined : `${stat.ino}:${stat.birthtimeMs}`
  }
  let servedId = folderId()
  let held: { promise: Promise<PrunelleApp>, resolve: (app: PrunelleApp) => void, reject: (err: unknown) => void } | undefined
  let loading = false
  let again = false
  let disposed = false
  let timer: ReturnType<typeof setTimeout> | undefined

  // From the first rename until the new build answers, requests wait for it: no page of the old build links an asset the new one dropped.
  const hold = (): void => {
    if (held !== undefined || disposed)
      return
    const { promise, resolve, reject } = Promise.withResolvers<PrunelleApp>()
    markHandled(promise)
    held = { promise, resolve, reject }
    server.reload({
      routes: {},
      fetch: async (request: Request) => {
        let target: PrunelleApp
        try {
          target = await promise
        }
        catch {
          return new Response('Service Unavailable', { status: 503, headers: { ...current().securityHeaders, 'content-type': 'text/plain; charset=utf-8' } })
        }
        return target.handle(request, server.requestIP(request)?.address, seconds => server.timeout(request, seconds))
      },
    })
  }

  const swapIn = async (): Promise<void> => {
    if (disposed)
      return
    if (loading) {
      again = true
      return
    }
    loading = true
    const prev = current()
    let loaded: PrunelleApp | undefined
    try {
      if (!landed()) {
        servedId = undefined
        throw new Error(isStatic ? `${shown}/ is missing or empty` : `${shown}/manifest.json is missing`)
      }
      const id = folderId()
      if (id !== servedId) {
        loaded = (await startBuiltApp({ root, outDir })).app
        if (disposed) {
          await disposeApp(loaded)
          loading = false
          return
        }
        setCurrent(loaded)
        servedId = id
        if (announce)
          console.log(`prunelle start: serving the new build in ${shown}/`)
      }
    }
    catch (err) {
      console.error(`prunelle start: the build in ${shown}/ failed to load, so the previous one keeps answering: ${err instanceof Error ? err.message : String(err)}`)
    }
    loading = false
    const swapped = loaded !== undefined && current() !== prev
    if (again) {
      again = false
      if (swapped)
        void disposeApp(prev)
      void swapIn()
      return
    }
    current().reloadInto!(server)
    held?.resolve(current())
    held = undefined
    if (swapped)
      await disposeApp(prev)
  }

  const watcher = watch(dirname(outDir), (_event, file) => {
    if (file !== name || disposed)
      return
    hold()
    clearTimeout(timer)
    // The swap renames the old folder away, then the stage in: the second rename brings the manifest back.
    timer = setTimeout(() => void swapIn(), landed() ? 0 : SWAP_TIMEOUT_MS)
  })
  watcher.on('error', err => console.error(`prunelle start: stopped watching ${shown}/ for new builds: ${err.message}`))
  return {
    stop() {
      disposed = true
      clearTimeout(timer)
      timer = undefined
      watcher.close()
      if (held !== undefined) {
        held.reject(new Error('prunelle start: server disposed while reloading build'))
        held = undefined
      }
    },
  }
}
