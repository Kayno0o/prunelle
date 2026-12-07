// In-process WebSocket client for `prunelle/test` — zero port binding, runs the full upgrade pipeline (origin, cookies, middlewares, auth).

import type { PrunelleApp, WebSocketConnection } from '../server/index'

const DEFAULT_NEXT_TIMEOUT_MS = 5_000
const ABSOLUTE_URL_RE = /^https?:\/\//i

export class WebSocketUpgradeError extends Error {
  readonly status: number
  readonly response: Response

  constructor(path: string, response: Response) {
    super(`prunelle: WebSocket upgrade to ${path} refused with HTTP ${response.status}`)
    this.name = 'WebSocketUpgradeError'
    this.status = response.status
    this.response = response
  }
}

export interface TestWebSocketOptions {
  headers?: HeadersInit | undefined
  /** Override the cookie jar: `false` connects as a visitor with no cookies, a record or map sends those cookies, omitted uses `app.cookies`. */
  cookies?: false | Readonly<Record<string, string>> | ReadonlyMap<string, string> | undefined
  /** Override the `Origin` header (`null` omits it; defaults to the target URL's origin, like `post()`). */
  origin?: string | null | undefined
  /** Remote IP passed to the server (e.g. for testing per-client caps). */
  ip?: string | undefined
}

export interface TestWebSocket {
  readonly readyState: number
  readonly closed: Promise<{ code: number, reason: string }>
  send(data: string | Uint8Array): void
  sendJson(value: unknown): void
  next(timeoutMs?: number): Promise<string | Uint8Array>
  nextJson<T = unknown>(timeoutMs?: number): Promise<T>
  close(code?: number, reason?: string): void
  [Symbol.dispose](): void
}

function serializeCookieMap(source: Readonly<Record<string, string>> | ReadonlyMap<string, string>): string | undefined {
  const entries = source instanceof Map ? [...source.entries()] : Object.entries(source)
  if (entries.length === 0)
    return undefined
  return entries.map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('; ')
}

function defaultOriginFor(target: string): string {
  if (ABSOLUTE_URL_RE.test(target)) {
    try {
      return new URL(target).origin
    }
    catch {
      return 'http://localhost'
    }
  }
  return 'http://localhost'
}

function buildUpgradeRequest(
  path: string,
  jarHeader: () => string | undefined,
  options?: TestWebSocketOptions,
): { req: Request, usingJar: boolean } {
  const url = ABSOLUTE_URL_RE.test(path) ? path : `http://localhost${path}`
  const headers = new Headers(options?.headers)
  headers.set('upgrade', 'websocket')
  headers.set('connection', 'Upgrade')

  if (options?.origin === null)
    headers.delete('origin')
  else if (options?.origin !== undefined)
    headers.set('origin', options.origin)
  else if (!headers.has('origin'))
    headers.set('origin', defaultOriginFor(path))

  let usingJar = false
  if (options?.cookies === false) {
    headers.delete('cookie')
  }
  else if (options?.cookies !== undefined) {
    const serialized = serializeCookieMap(options.cookies)
    if (serialized !== undefined)
      headers.set('cookie', serialized)
    else
      headers.delete('cookie')
  }
  else if (!headers.has('cookie')) {
    usingJar = true
    const existing = jarHeader()
    if (existing !== undefined)
      headers.set('cookie', existing)
  }

  return { req: new Request(url, { method: 'GET', headers }), usingJar }
}

export async function openTestWebSocket(
  app: PrunelleApp,
  path: string,
  jarHeader: () => string | undefined,
  storeSetCookies: (headers: Headers) => void,
  activeSockets: Set<() => void>,
  options?: TestWebSocketOptions,
): Promise<TestWebSocket> {
  if (app.upgrade === undefined)
    throw new Error('prunelle: this app has no WebSocket upgrade support')

  const { req, usingJar } = buildUpgradeRequest(path, jarHeader, options)
  const outcome = await app.upgrade(req, options?.ip)
  if (!outcome.upgraded) {
    if (usingJar)
      storeSetCookies(outcome.response.headers)
    throw new WebSocketUpgradeError(path, outcome.response)
  }
  if (usingJar && outcome.headers !== undefined)
    storeSetCookies(outcome.headers)

  const { handlers } = outcome
  const queue: (string | Uint8Array)[] = []
  const waiters: { resolve: (frame: string | Uint8Array) => void, reject: (err: Error) => void, timer: ReturnType<typeof setTimeout> }[] = []
  let isClosed = false
  let resolveClosed!: (info: { code: number, reason: string }) => void
  const closed = new Promise<{ code: number, reason: string }>((res) => { resolveClosed = res })

  const finalizeClose = (code: number, reason: string): void => {
    if (isClosed)
      return
    isClosed = true
    activeSockets.delete(disposeClose)
    while (waiters.length > 0) {
      const w = waiters.shift()!
      clearTimeout(w.timer)
      w.reject(new Error(`prunelle: test WebSocket closed (${code}${reason ? `: ${reason}` : ''})`))
    }
    resolveClosed({ code, reason })
    try {
      handlers.close?.(serverConn, code, reason)
    }
    catch (error) {
      console.error('prunelle: test WebSocket close handler threw:', error)
    }
  }

  const serverConn: WebSocketConnection = {
    get readyState() {
      return isClosed ? 3 : 1
    },
    getBufferedAmount: () => 0,
    send(data) {
      if (isClosed)
        return 0
      const copy = typeof data === 'string' ? data : new Uint8Array(data)
      if (waiters.length > 0) {
        const w = waiters.shift()!
        clearTimeout(w.timer)
        w.resolve(copy)
      }
      else {
        queue.push(copy)
      }
      return typeof data === 'string' ? Buffer.byteLength(data) : data.byteLength
    },
    close(code = 1000, reason = '') {
      finalizeClose(code, reason)
    },
    ping: () => (isClosed ? 0 : 1),
  }

  const disposeClose = (): void => finalizeClose(1001, 'Test app disposed')
  activeSockets.add(disposeClose)

  try {
    handlers.open?.(serverConn)
  }
  catch (error) {
    finalizeClose(1011, 'Internal error')
    throw error
  }

  const next = (timeoutMs = DEFAULT_NEXT_TIMEOUT_MS): Promise<string | Uint8Array> => {
    if (queue.length > 0)
      return Promise.resolve(queue.shift()!)
    if (isClosed)
      return Promise.reject(new Error('prunelle: test WebSocket is closed'))
    return new Promise<string | Uint8Array>((resolve, reject) => {
      const waiter = {
        resolve,
        reject,
        timer: setTimeout(() => {
          const idx = waiters.indexOf(waiter)
          if (idx >= 0)
            waiters.splice(idx, 1)
          reject(new Error(`prunelle: timed out after ${timeoutMs} ms waiting for WebSocket message`))
        }, timeoutMs),
      }
      waiters.push(waiter)
    })
  }

  const send = (data: string | Uint8Array): void => {
    if (isClosed)
      throw new Error('prunelle: cannot send on a closed test WebSocket')
    const out = handlers.message?.(serverConn, data)
    if (out instanceof Promise) {
      out.catch((error: unknown) => {
        console.error('prunelle: test WebSocket message handler rejected:', error)
      })
    }
  }

  return {
    get readyState() {
      return isClosed ? 3 : 1
    },
    closed,
    send,
    sendJson(value) {
      send(JSON.stringify(value))
    },
    next,
    async nextJson<T = unknown>(timeoutMs?: number): Promise<T> {
      const frame = await next(timeoutMs)
      const text = typeof frame === 'string' ? frame : new TextDecoder().decode(frame)
      return JSON.parse(text) as T
    },
    close(code = 1000, reason = '') {
      finalizeClose(code, reason)
    },
    [Symbol.dispose]() {
      finalizeClose(1000, '')
    },
  }
}
