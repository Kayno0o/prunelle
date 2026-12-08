// `prunelle dev`: keeps the port and the browsers' reload stream, and runs the app in a child process it replaces when prunelle.config.ts or what it imports changes, or past a memory limit.

import type { FSWatcher } from 'node:fs'
import type { Subprocess } from 'bun'
import type { DevChildMessage, DevChildOptions, DevParentMessage } from './protocol'
import { existsSync, mkdtempSync, rmSync, watch } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { isWebSocketUpgrade } from '../server/websocket'
import { recordDevCrashError } from './error-log'
import { createDevHostCheck } from './host-check'
import { DEV_CHILD_ENV, DEV_CLIENT_IP_HEADER } from './protocol'
import { buildErrorResponse, createReloadHub, makeDevReloadAssets } from './reload'
import { createSupervisorWsBridge } from './ws-bridge'

export interface DevSupervisorOptions {
  root: string
  port?: number | undefined
  hostname?: string | undefined
  routesDir?: string | undefined
  maxRequestBodySize?: number | undefined
  /** The app process is replaced once its RSS passes this after a rebuild. */
  maxRssMb?: number | undefined
  /** Origins besides loopback and IP addresses the server answers under: the config's `site` and `trustedOrigins`. */
  allowedOrigins?: readonly (string | undefined)[] | undefined
}

interface Child {
  proc: Subprocess<'ignore', 'inherit', 'pipe'>
  socket: string
  stopping: boolean
  crashHandled: Promise<void>
}

const CHILD_ENTRY = join(import.meta.dir, 'child.ts')
const STOP_GRACE_MS = 5000
const KEPT_STDERR = 8192
const DEFAULT_MAX_RSS_MB = 2048
// When no CLI/API limit is set, let the child process enforce `prunelle.config.ts`'s `maxRequestBodySize` (including updates across recycles).
const DEFAULT_SUPERVISOR_MAX_BODY = 1024 * 1024 * 1024

async function drainStderr(stream: ReadableStream<Uint8Array>): Promise<string> {
  let tail = ''
  const decoder = new TextDecoder()
  for await (const chunk of stream) {
    process.stderr.write(chunk)
    tail = (tail + decoder.decode(chunk, { stream: true })).slice(-KEPT_STDERR)
  }
  const rest = decoder.decode()
  return rest !== '' ? (tail + rest).slice(-KEPT_STDERR) : tail
}

async function stopChild(child: Child): Promise<void> {
  child.stopping = true
  if (child.proc.exitCode === null && child.proc.signalCode === null)
    child.proc.send({ t: 'stop' })
  const kill = setTimeout(() => child.proc.kill('SIGKILL'), STOP_GRACE_MS)
  await child.proc.exited
  clearTimeout(kill)
}

function restartDirs(root: string, routesDir: string | undefined): readonly (readonly [string, boolean])[] {
  return [[root, false], [join(root, 'src'), true], ...(routesDir !== undefined ? [[resolve(root, routesDir), true] as const] : [])]
}

async function proxyToChild(
  request: Request,
  srv: Bun.Server<unknown>,
  url: URL,
  child: Child,
  getCrashed: () => string | undefined,
  reloadAssets: { script: string, hash: string },
): Promise<Response> {
  // The app process keeps its own idle timeout, which a stream or a route's `export const idleTimeout` sets, so this hop waits on it alone.
  srv.timeout(request, 0)
  const headers = new Headers(request.headers)
  headers.set(DEV_CLIENT_IP_HEADER, srv.requestIP(request)?.address ?? '')
  try {
    return await fetch(`http://localhost${url.pathname}${url.search}`, {
      unix: child.socket,
      method: request.method,
      headers,
      body: request.body,
      redirect: 'manual',
      signal: request.signal,
    })
  }
  catch (err) {
    if (request.signal.aborted)
      return new Response(null, { status: 499 })
    // A refused connection is most often the child dying: wait for its exit and drained stderr before answering.
    await Promise.race([child.crashHandled, Bun.sleep(1000)])
    return buildErrorResponse(request, getCrashed() ?? `prunelle dev: the app process did not answer: ${err instanceof Error ? err.message : String(err)}`, reloadAssets, undefined, 'The app stopped')
  }
}

export async function devSupervisor(options: DevSupervisorOptions): Promise<{ url: string, stop: () => Promise<void> }> {
  const root = resolve(options.root)
  const socketDir = mkdtempSync(join(tmpdir(), 'prunelle-dev-sockets-'))
  const hub = createReloadHub()
  const wsBridge = createSupervisorWsBridge()
  let reloadAssets = makeDevReloadAssets('/_pru')
  let checkHost = createDevHostCheck(options.hostname, options.allowedOrigins ?? [])
  let spawned = 0
  let live: Child | undefined
  let crashed: string | undefined
  let stopped = false
  let saveWatchers: FSWatcher[] = []
  // Requests wait on this while a child starts.
  let ready: Promise<Child | undefined>

  function spawnChild(): Promise<Child | undefined> {
    if (stopped)
      return Promise.resolve(undefined)
    const socket = join(socketDir, `${++spawned}.sock`)
    const childOptions: DevChildOptions = {
      root,
      routesDir: options.routesDir,
      unix: socket,
      hostname: options.hostname,
      ...(options.maxRequestBodySize !== undefined ? { maxRequestBodySize: options.maxRequestBodySize } : {}),
      maxRssMb: options.maxRssMb ?? DEFAULT_MAX_RSS_MB,
    }
    let onReady: (child: Child | undefined) => void = () => {}
    const started = new Promise<Child | undefined>((res) => { onReady = res })
    const proc = Bun.spawn({
      cmd: [process.execPath, CHILD_ENTRY],
      cwd: root,
      env: { ...process.env, [DEV_CHILD_ENV]: JSON.stringify(childOptions) },
      stdio: ['ignore', 'inherit', 'pipe'],
      serialization: 'json',
      ipc(message: DevChildMessage) {
        if (wsBridge.onChildMessage(message))
          return
        if (message.t === 'event')
          hub.broadcast(message.payload)
        else if (message.t === 'ready') {
          reloadAssets = makeDevReloadAssets(message.assetPrefix)
          if (message.allowedOrigins !== undefined)
            checkHost = createDevHostCheck(options.hostname, [...options.allowedOrigins ?? [], ...message.allowedOrigins])
          crashed = undefined
          recordDevCrashError(root, undefined)
          onReady(child)
        }
        else if (message.t === 'recycle' && child === live && !child.stopping && !stopped) {
          console.log(`[prunelle dev] ${message.reason === 'config' ? 'prunelle.config.ts or a file it imports changed' : `the app passed ${childOptions.maxRssMb} MB`}: starting a new app process`)
          ready = stopChild(child).then(spawnChild)
        }
      },
    })
    const stderrDone = drainStderr(proc.stderr)
    const crashHandled = proc.exited.then(async (code) => {
      rmSync(socket, { force: true })
      wsBridge.resetForChildExit()
      if (child.stopping || stopped)
        return
      const stderrTail = await stderrDone
      const how = proc.signalCode !== null ? `was killed by ${proc.signalCode}` : `exited with code ${code}`
      crashed = [`prunelle dev: the app process ${how}.`, stderrTail.trim(), 'Save a file to start it again.'].filter(Boolean).join('\n\n')
      recordDevCrashError(root, crashed)
      if (live === child)
        live = undefined
      onReady(undefined)
      hub.broadcast('reload')
      restartOnSave()
    })
    const child: Child = { proc, socket, stopping: false, crashHandled }
    live = child
    return started
  }

  // A crashed app restarts on the next edit under the root (not recursively) or its source folders.
  function restartOnSave(): void {
    for (const [dir, recursive] of restartDirs(root, options.routesDir)) {
      if (!existsSync(dir))
        continue
      saveWatchers.push(watch(dir, { recursive }, () => {
        for (const w of saveWatchers)
          w.close()
        saveWatchers = []
        if (!stopped)
          ready = spawnChild()
      }))
    }
  }

  ready = spawnChild()
  await ready

  const server = Bun.serve({
    port: options.port ?? 3000,
    hostname: options.hostname ?? '127.0.0.1',
    idleTimeout: 30,
    maxRequestBodySize: options.maxRequestBodySize ?? DEFAULT_SUPERVISOR_MAX_BODY,
    async fetch(request, srv) {
      const refused = checkHost(request)
      if (refused !== undefined)
        return refused
      const url = new URL(request.url)
      if (url.pathname === reloadAssets.eventsPath) {
        srv.timeout(request, 0)
        return hub.events(request)
      }
      const child = await ready
      if (child === undefined)
        return buildErrorResponse(request, crashed ?? 'prunelle dev: the app process is not running.', reloadAssets, undefined, 'The app stopped')
      if (isWebSocketUpgrade(request))
        return wsBridge.upgrade(request, srv, srv.requestIP(request)?.address, (msg: DevParentMessage) => { child.proc.send(msg) })
      return proxyToChild(request, srv, url, child, () => crashed, reloadAssets)
    },
    websocket: wsBridge.websocket,
  })

  const host = options.hostname === undefined || options.hostname === '0.0.0.0' ? '127.0.0.1' : options.hostname
  const url = `http://${host}:${server.port}`
  console.log(`[prunelle dev] listening on ${url}`)
  let stopPromise: Promise<void> | undefined

  return {
    url,
    stop() {
      stopPromise ??= (async () => {
        stopped = true
        for (const w of saveWatchers)
          w.close()
        server.stop(true)
        hub.close()
        if (live !== undefined)
          await stopChild(live)
        rmSync(join(root, '.prunelle-dev'), { recursive: true, force: true })
        rmSync(socketDir, { recursive: true, force: true })
      })()
      return stopPromise
    },
  }
}
