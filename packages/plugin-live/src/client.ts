// Browser client helper for @prunellejs/live SSE rooms (zero dependencies).

import type { Signal } from 'prunelle'
import { onMount, signal } from 'prunelle'

export type LiveStatus = 'connecting' | 'open' | 'closed'

export interface LiveConnection<TMessage> {
  readonly status: Signal<LiveStatus>
  readonly last: Signal<TMessage | undefined>
  /** Set when the server rejects the stream with 401 or 403 and reconnects stop; cleared on open. */
  readonly error: Signal<Error | undefined>
  close(): void
}

export interface UseLiveOptions {
  /** Base reconnect delay in milliseconds after EventSource enters CLOSED state (default: 1000). */
  baseDelayMs?: number | undefined
  /** Cap of the exponential backoff in milliseconds; each delay is a random value up to it (default: 30000). */
  maxDelayMs?: number | undefined
  /** Consecutive failed reconnects before staying closed (default: unlimited once opened, 2 before; resets on open). */
  maxRetries?: number | undefined
  /** Named SSE `event:` types to listen for in addition to default unnamed `message` events. */
  events?: readonly string[] | undefined
  /** Send cookies / credentials on cross-origin EventSource connections. */
  withCredentials?: boolean | undefined
}

const DEFAULT_BASE_DELAY_MS = 1_000
const DEFAULT_MAX_DELAY_MS = 30_000
const DEFAULT_INITIAL_MAX_RETRIES = 2

function withLastEventId(url: string, lastEventId: string | undefined): string {
  if (lastEventId === undefined)
    return url
  const href = globalThis.location?.href
  const parsed = new URL(url, href?.startsWith('http') ? href : 'http://localhost/')
  parsed.searchParams.set('lastEventId', lastEventId)
  return /^[a-z][a-z0-9+.-]*:|^\/\//i.test(url)
    ? parsed.href
    : `${parsed.pathname}${parsed.search}${parsed.hash}`
}

function authStatusOf(ev: Event | undefined): number | undefined {
  const code = ev !== undefined && 'status' in ev ? (ev as { status?: unknown }).status : undefined
  return code === 401 || code === 403 ? code : undefined
}

// EventSource hides HTTP status codes, so a failed stream probes with HEAD to detect 401/403 and stop reconnecting.
function createAuthProbe(
  withCredentials: boolean | undefined,
  canRun: () => boolean,
  onAuthError: (code: number) => void,
) {
  let controller: AbortController | undefined
  let queued = false

  return {
    abort() {
      queued = false
      controller?.abort()
      controller = undefined
    },
    check(target: string) {
      if (queued || controller !== undefined || typeof fetch !== 'function')
        return
      queued = true
      queueMicrotask(() => {
        if (!queued || !canRun()) {
          queued = false
          return
        }
        queued = false
        const ac = new AbortController()
        controller = ac
        void fetch(target, {
          method: 'HEAD',
          cache: 'no-store',
          credentials: withCredentials ? 'include' : 'same-origin',
          signal: ac.signal,
        }).then((res) => {
          if (controller !== ac)
            return
          controller = undefined
          if (res.status === 401 || res.status === 403)
            onAuthError(res.status)
        }, () => {
          if (controller === ac)
            controller = undefined
        })
      })
    },
  }
}

export function useLive<TMessage>(
  url: string,
  onMessage?: (message: TMessage, type: string) => void,
  options?: UseLiveOptions,
): LiveConnection<TMessage> {
  const status = signal<LiveStatus>('connecting')
  const last = signal<TMessage | undefined>(undefined)
  const error = signal<Error | undefined>(undefined)
  let source: EventSource | undefined
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined
  let lastEventId: string | undefined
  let attempt = 0
  let hasOpened = false
  let manuallyClosed = false
  let exhausted = false

  const clearReconnectTimer = () => {
    if (reconnectTimer !== undefined) {
      clearTimeout(reconnectTimer)
      reconnectTimer = undefined
    }
  }

  const detachWake = () => {
    removeEventListener('online', wake)
    document.removeEventListener('visibilitychange', wake)
  }

  // A closed connection the app did not close reconnects now; a hidden page waits until it is shown.
  const wake = () => {
    if (source !== undefined || document.hidden || manuallyClosed || exhausted)
      return
    connect()
  }

  const failAuth = (code: number) => {
    if (manuallyClosed)
      return
    exhausted = true
    clearReconnectTimer()
    probe.abort()
    detachWake()
    source?.close()
    source = undefined
    error.value = new Error(`@prunellejs/live: HTTP ${code}`)
    status.value = 'closed'
  }

  const probe = createAuthProbe(
    options?.withCredentials,
    () => !manuallyClosed && !exhausted && source === undefined,
    failAuth,
  )

  const close = () => {
    manuallyClosed = true
    clearReconnectTimer()
    probe.abort()
    source?.close()
    source = undefined
    status.value = 'closed'
    detachWake()
  }

  const scheduleReconnect = () => {
    const maxRetries = options?.maxRetries ?? (hasOpened ? Infinity : DEFAULT_INITIAL_MAX_RETRIES)
    if (attempt >= maxRetries) {
      exhausted = true
      detachWake()
      return
    }
    const exp = Math.min(attempt++, 30)
    const cap = Math.min(options?.maxDelayMs ?? DEFAULT_MAX_DELAY_MS, (options?.baseDelayMs ?? DEFAULT_BASE_DELAY_MS) * 2 ** exp)
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined
      wake()
    }, Math.random() * cap)
  }

  const connect = () => {
    clearReconnectTimer()
    status.value = 'connecting'
    // A new EventSource cannot send Last-Event-ID, so the last id seen goes in the query for the server's replay.
    const target = withLastEventId(url, lastEventId)
    const es = options?.withCredentials !== undefined
      ? new EventSource(target, { withCredentials: options.withCredentials })
      : new EventSource(target)
    source = es

    es.onopen = () => {
      if (source !== es || manuallyClosed)
        return
      probe.abort()
      hasOpened = true
      attempt = 0
      error.value = undefined
      status.value = 'open'
    }

    es.onerror = (ev) => {
      if (source !== es || manuallyClosed)
        return
      const authStatus = authStatusOf(ev)
      if (authStatus !== undefined) {
        failAuth(authStatus)
        return
      }
      if (es.readyState !== EventSource.CLOSED) {
        status.value = 'connecting'
        return
      }
      es.close()
      status.value = 'closed'
      source = undefined
      scheduleReconnect()
      if (!exhausted)
        probe.check(target)
    }

    const handleEvent = (ev: Event) => {
      if (source !== es || manuallyClosed)
        return
      const data = (ev as MessageEvent<unknown>).data
      if (typeof data !== 'string')
        return
      const id = (ev as MessageEvent<unknown>).lastEventId
      if (id)
        lastEventId = id
      let parsed: TMessage
      try {
        parsed = JSON.parse(data) as TMessage
      }
      catch {
        return // a frame that is not JSON carries no message
      }
      last.value = parsed
      onMessage?.(parsed, ev.type)
    }

    es.onmessage = handleEvent
    if (options?.events !== undefined) {
      const seen = new Set(options.events)
      seen.delete('message')
      for (const name of seen)
        es.addEventListener(name, handleEvent)
    }
  }

  onMount(() => {
    manuallyClosed = false
    exhausted = false
    error.value = undefined
    addEventListener('online', wake)
    document.addEventListener('visibilitychange', wake)
    connect()
    return close
  })

  return { status, last, error, close }
}
