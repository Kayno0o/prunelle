// prunelle dev: incremental cached rebuilds, serialized rebuild queue, CSS hot-swap, streaming reload injection,
// SSE error push, and live config reload.

import type { Server, WebSocketHandler } from 'bun'
import type { BuildCacheStats } from '../build/graph'

import type { PrunelleApp, WebSocketHandlers } from '../server/index'
import type { TrustProxy } from '../server/security'
import type { RecycleReason } from './protocol'
import type { PendingBuild } from './queue'
import { existsSync, readdirSync, rmSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { clearBuildCache } from '../build/graph'
import { build, createBuildCache } from '../build/index'
import { loadConfig } from '../plugins/index'
import { createServer } from '../server/index'
import { DEFAULT_WS_IDLE_TIMEOUT, DEFAULT_WS_MAX_PAYLOAD_LENGTH, isWebSocketUpgrade } from '../server/websocket'
import { createDevRuntimeErrorSink, recordDevBuildError } from './error-log'
import { createModuleStore } from './modules'
import { createDevHostCheck } from './host-check'
import { createHotSwaps } from './hot-islands'
import { handleOpenEditorRequest } from './open-editor'
import { DEV_CLIENT_IP_HEADER, DEV_SERVER_MAX_BODY } from './protocol'
import { createRebuildQueue } from './queue'
import { createDevTypecheck, reportTypeErrors } from './typecheck'
import { devErrorText, devErrorView } from '../server/dev-error'
import { buildErrorResponse, createReloadHub, makeDevReloadAssets, withReloadScript } from './reload'
import { createDevWatchers } from './watchers'


export interface DevServerOptions {
  root: string
  port?: number | undefined
  hostname?: string | undefined
  routesDir?: string | undefined
  maxRequestBodySize?: number | undefined
  /** Listens on this Unix socket instead of a port, behind a parent that keeps the port and sets {@link DEV_CLIENT_IP_HEADER}. */
  unix?: string | undefined
  /** Receives each reload event instead of a stream this server serves. */
  broadcast?: ((payload: string) => void) | undefined
  /** Called instead of reloading `prunelle.config.ts` in place, on an edit to it or to a file it imports, and once the RSS passes `maxRssMb` after a build. */
  recycle?: ((reason: RecycleReason) => void) | undefined
  maxRssMb?: number | undefined
}

const errorText = (err: unknown): string => err instanceof Error ? err.stack ?? err.message : String(err)

function allowedOriginsOf(cfg: { site?: string | undefined, trustedOrigins?: readonly string[] | undefined }): string[] {
  return [cfg.site, ...cfg.trustedOrigins ?? []].filter((o): o is string => typeof o === 'string' && o !== '')
}

async function finishDevStop(queue: { stop: () => Promise<void> }, app: PrunelleApp | undefined, modules: { dispose: () => void }, devRoot: string, recycled: boolean): Promise<void> {
  await queue.stop()
  try {
    await app?.dispose?.()
  }
  catch (err) {
    console.warn(`[prunelle dev] the app failed to dispose: ${errorText(err)}`)
  }
  modules.dispose()
  if (recycled)
    cleanDevArtifacts(devRoot)
  else
    rmSync(devRoot, { recursive: true, force: true })
}

/** Removes stale dev build folders (`b*`, `server/`) while keeping `.prunelle-dev/last-errors.jsonl` intact across child recycles. */
function cleanDevArtifacts(devRoot: string): void {
  if (!existsSync(devRoot))
    return
  for (const entry of readdirSync(devRoot)) {
    if (entry !== 'last-errors.jsonl')
      rmSync(join(devRoot, entry), { recursive: true, force: true })
  }
}

const DEV_WEBSOCKET: WebSocketHandler<WebSocketHandlers> = {
  maxPayloadLength: DEFAULT_WS_MAX_PAYLOAD_LENGTH,
  idleTimeout: DEFAULT_WS_IDLE_TIMEOUT,
  sendPings: true,
  open(ws) {
    try {
      ws.data.open?.(ws)
    }
    catch (err) {
      console.error('[prunelle dev] WebSocket open handler threw:', err)
      ws.close(1011, 'Internal error')
    }
  },
  message(ws, data) {
    const fn = ws.data.message
    if (fn === undefined)
      return
    try {
      const out = fn(ws, data)
      if (out instanceof Promise)
        out.catch((err: unknown) => console.error('[prunelle dev] WebSocket message handler rejected:', err))
    }
    catch (err) {
      console.error('[prunelle dev] WebSocket message handler threw:', err)
    }
  },
  close(ws, code, reason) {
    try {
      ws.data.close?.(ws, code, reason)
    }
    catch (err) {
      console.error('[prunelle dev] WebSocket close handler threw:', err)
    }
  },
  drain(ws) {
    try {
      ws.data.drain?.(ws)
    }
    catch (err) {
      console.error('[prunelle dev] WebSocket drain handler threw:', err)
    }
  },
}

function startDevHttpServer(
  options: DevServerOptions,
  configPort: number | undefined,
  serveBodyCap: number | undefined,
  onFetch: (request: Request, srv: Server<WebSocketHandlers>) => Promise<Response | undefined>,
): { server: Server<WebSocketHandlers>, url: string } {
  const hostname = options.hostname ?? '127.0.0.1'
  const serveOptions = { maxRequestBodySize: Math.max(DEV_SERVER_MAX_BODY, options.maxRequestBodySize ?? 0, serveBodyCap ?? 0), fetch: onFetch, websocket: DEV_WEBSOCKET }
  const server = options.unix !== undefined
    ? Bun.serve({ ...serveOptions, unix: options.unix })
    : Bun.serve({ ...serveOptions, port: options.port ?? configPort ?? 3000, hostname, idleTimeout: 30 })
  // `0.0.0.0` is printed as the loopback address a browser on this machine opens.
  const url = options.unix !== undefined ? `unix:${options.unix}` : `http://${hostname === '0.0.0.0' ? '127.0.0.1' : hostname}:${server.port}`
  if (options.unix === undefined)
    console.log(`[prunelle dev] listening on ${url}`)
  return { server, url }
}

async function handleAppFetch(
  request: Request,
  srv: Server<WebSocketHandlers>,
  state: {
    root: string
    unix: string | undefined
    checkHost: ((request: Request) => Response | undefined) | undefined
    hub: ReturnType<typeof createReloadHub> | undefined
    reloadAssets: ReturnType<typeof makeDevReloadAssets>
    lastError: string | undefined
    app: PrunelleApp | undefined
    trustedOrigins: readonly string[] | undefined
    trustProxy: TrustProxy | undefined
  },
): Promise<Response | undefined> {
  const refused = state.checkHost?.(request)
  if (refused !== undefined)
    return refused
  const { pathname } = new URL(request.url)
  if (state.hub !== undefined && pathname === state.reloadAssets.eventsPath) {
    srv.timeout(request, 0)
    return state.hub.events(request)
  }
  const remoteIp = state.unix !== undefined ? request.headers.get(DEV_CLIENT_IP_HEADER) ?? undefined : srv.requestIP(request)?.address
  if (pathname === state.reloadAssets.openEditorPath)
    return handleOpenEditorRequest(request, state.root, { trustedOrigins: state.trustedOrigins, trustProxy: state.trustProxy, remoteIp: remoteIp ?? '' })
  if (state.lastError !== undefined)
    return buildErrorResponse(request, state.lastError, state.reloadAssets, state.root)

  if (isWebSocketUpgrade(request) && state.app?.upgrade !== undefined) {
    const outcome = await state.app.upgrade(request, remoteIp)
    if (!outcome.upgraded)
      return outcome.response
    const upgradeOpts = outcome.headers !== undefined ? { data: outcome.handlers, headers: outcome.headers } : { data: outcome.handlers }
    if (srv.upgrade(request, upgradeOpts))
      return undefined
    return new Response('Upgrade Required', { status: 426, headers: { upgrade: 'websocket' } })
  }

  const res = await state.app!.handle(request, remoteIp, seconds => srv.timeout(request, seconds))
  const ct = res.headers.get('content-type') ?? ''
  const isStreamedHtml = ct.includes('text/html') && request.method !== 'HEAD' && res.body !== null && !res.headers.has('content-length')
  if (ct.includes('text/event-stream') || isStreamedHtml)
    srv.timeout(request, 0)
  return withReloadScript(request, res, state.reloadAssets)
}

function refreshAppPublicFiles(root: string, publicDir: string | undefined, outDir: string, publicFiles: readonly string[], app: PrunelleApp): boolean {
  if (app.refreshPublic === undefined)
    return false
  const srcPublicDir = resolve(root, publicDir ?? 'public')
  const outPublicDir = join(root, outDir, 'public')
  const publicAssets: Record<string, string> = {}
  const publicEtags: Record<string, string> = {}
  for (const rel of publicFiles) {
    const outAbs = join(outPublicDir, rel)
    const abs = existsSync(outAbs) ? outAbs : join(srcPublicDir, rel)
    if (existsSync(abs)) {
      publicAssets[rel] = abs
      const st = statSync(abs)
      publicEtags[rel] = `W/"${st.size.toString(36)}-${Math.floor(st.mtimeMs).toString(36)}"`
    }
  }
  app.refreshPublic(publicAssets, publicEtags)
  return true
}

export async function devServer(options: DevServerOptions): Promise<{
  url: string
  assetPrefix: string
  allowedOrigins: readonly string[]
  currentApp: () => PrunelleApp | undefined
  stop: () => Promise<void>
  rebuild: () => Promise<void>
  stats: () => BuildCacheStats
}> {
  const root = resolve(options.root)
  const devRoot = join(root, '.prunelle-dev')
  const initialCfg = await loadConfig(root, { dev: true })
  // Clean stale build folders left behind by a previously killed or recycled dev process, preserving last-errors.jsonl.
  cleanDevArtifacts(devRoot)
  let activeCfg = initialCfg
  let activeAssetPrefix = (initialCfg.assetPrefix ?? '/_pru').replace(/\/$/, '')
  let reloadAssets = makeDevReloadAssets(activeAssetPrefix)
  const buildCache = createBuildCache()
  const modules = createModuleStore(join(devRoot, 'server'))
  const hub = options.broadcast === undefined ? createReloadHub() : undefined
  const broadcast = options.broadcast ?? hub!.broadcast
  let recycled = false
  const recycle = options.recycle === undefined
    ? undefined
    : (reason: RecycleReason) => {
        recycled = true
        options.recycle!(reason)
      }
  const queue = createRebuildQueue(runSingleBuild)
  const watchers = createDevWatchers({
    root,
    devRoot,
    srcDir: resolve(root, 'src'),
    routesDir: options.routesDir,
    schedule: kind => kind === 'config' && recycle !== undefined ? recycle('config') : queue.schedule(kind),
  })
  const serverOptions = { root, dev: true, devHost: options.hostname ?? '127.0.0.1', compress: false, errorSink: createDevRuntimeErrorSink(root), ...(options.maxRequestBodySize !== undefined ? { maxRequestBodySize: options.maxRequestBodySize } : {}) }

  let buildNum = 0
  let current: { app: PrunelleApp, outDir: string } | undefined
  let lastPublicFiles: readonly string[] = []
  const hotSwaps = createHotSwaps(buildCache)
  const types = createDevTypecheck(root, reportTypeErrors(broadcast))
  let lastError: string | undefined
  let stopped = false

  async function swapApp(outDir: string): Promise<void> {
    const nextApp = await createServer({ ...serverOptions, outDir, importModule: modules.importFrom(join(root, outDir, 'server')) })
    if (stopped) {
      await nextApp.dispose?.()
      return
    }
    const prev = current?.app
    current = { app: nextApp, outDir }
    await prev?.dispose?.()
    modules.flushDisposed()
  }

  async function runSingleBuild({ cssOnly, publicOnly, resetCache, reloadAll }: PendingBuild): Promise<void> {
    if (stopped)
      return
    const hadApp = current !== undefined && lastError === undefined
    const n = buildNum + 1
    const outDir = `.prunelle-dev/b${n}`
    const t0 = performance.now()
    hotSwaps.start()
    try {
      // An edited `public/` file refreshes `publicMap` + ETags in place without restarting plugins or re-importing modules.
      if (publicOnly && current !== undefined && hadApp) {
        if (!refreshAppPublicFiles(root, activeCfg.publicDir, current.outDir, lastPublicFiles, current.app))
          await swapApp(current.outDir)
        broadcast('reload')
        return
      }
      buildNum = n
      if (resetCache) {
        clearBuildCache(buildCache)
        activeCfg = await loadConfig(root, { fresh: true, dev: true })
        activeAssetPrefix = (activeCfg.assetPrefix ?? '/_pru').replace(/\/$/, '')
        reloadAssets = makeDevReloadAssets(activeAssetPrefix)
        watchers.syncStatic(activeCfg)
        watchers.refreshPlugins(activeCfg, activeAssetPrefix)
      }
      if (reloadAll)
        modules.reloadAll()
      const serverSkipsBefore = buildCache.stats.serverSkips
      const manifest = await build({ root, routesDir: options.routesDir, outDir, minify: false, prerender: false, copyPublic: false, dev: true, cache: buildCache })
      lastPublicFiles = manifest.publicFiles ?? []
      if (!stopped) {
        modules.sync(join(root, outDir, 'server'), { skipped: buildCache.stats.serverSkips > serverSkipsBefore })
        await swapApp(outDir)
      }
      if (stopped) {
        rmSync(join(root, outDir), { recursive: true, force: true })
        return
      }
      lastError = undefined
      recordDevBuildError(root, undefined)
      watchers.syncBuild(buildCache.watchedFiles, manifest.publicFiles)
      if (n > 2)
        rmSync(join(devRoot, `b${n - 2}`), { recursive: true, force: true })
      console.log(`[prunelle dev] rebuilt in ${(performance.now() - t0).toFixed(1)} ms`)
      types.schedule()
      const swaps = hotSwaps.land(manifest, hadApp && !resetCache && !reloadAll)
      broadcast(cssOnly && hadApp && manifest.styles.length > 0 ? `css:${JSON.stringify(manifest.styles)}` : swaps !== undefined ? `island:${JSON.stringify(swaps)}` : 'reload')
      if (n > 1 && recycle !== undefined && options.maxRssMb !== undefined && process.memoryUsage().rss > options.maxRssMb * 1024 * 1024)
        recycle('memory')
    }
    catch (err) {
      if (stopped)
        return
      lastError = errorText(err)
      recordDevBuildError(root, lastError)
      console.error(`[prunelle dev] build error:\n${devErrorText(devErrorView(lastError, root))}`)
      // Push reload over SSE so open browser tabs immediately display the error overlay
      broadcast('reload')
    }
  }

  await queue.now()

  watchers.syncStatic(initialCfg)
  watchers.watchRoot(() => activeCfg, recycle !== undefined)
  // Plugin-declared extra paths (e.g. content/ or messages/ directories); refreshed on prunelle.config.ts edits.
  try {
    watchers.refreshPlugins(initialCfg, activeAssetPrefix)
  }
  catch (err) {
    console.warn(`[prunelle dev] could not attach plugin watchers: ${err instanceof Error ? err.message : String(err)}`)
  }

  const allowedOrigins = allowedOriginsOf(activeCfg)
  // Behind the supervisor's socket, the supervisor has checked the Host already.
  const checkHost = options.unix === undefined ? createDevHostCheck(options.hostname, allowedOrigins) : undefined
  const { server, url } = startDevHttpServer(
    options,
    initialCfg.port,
    current?.app.serveBodyCap,
    (request, srv) => handleAppFetch(request, srv, { root, unix: options.unix, checkHost, hub, reloadAssets, lastError, app: current?.app, trustedOrigins: activeCfg.trustedOrigins, trustProxy: activeCfg.trustProxy }),
  )
  let stopPromise: Promise<void> | undefined

  return {
    url,
    assetPrefix: activeAssetPrefix,
    allowedOrigins,
    currentApp: () => current?.app,
    rebuild: () => queue.now(),
    stats: () => ({ ...buildCache.stats }),
    stop() {
      if (stopPromise !== undefined)
        return stopPromise
      stopped = true
      types.stop()
      hub?.close()
      watchers.close()
      server.stop(true)
      stopPromise = finishDevStop(queue, current?.app, modules, devRoot, recycled)
      return stopPromise
    },
  }
}
