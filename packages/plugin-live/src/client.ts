// Browser client helper for @prunellejs/live SSE rooms (zero dependencies).

import type { ReadonlySignal } from 'prunelle'
import { batch, effect, onMount, signal, untrack } from 'prunelle'

export type LiveStatus = 'connecting' | 'open' | 'closed'

export interface LiveConnection<TMessage> {
  readonly status: ReadonlySignal<LiveStatus>
  readonly last: ReadonlySignal<TMessage | undefined>
  /** Set when the server rejects the stream with 401 or 403 and reconnects stop; cleared on open. */
  readonly error: ReadonlySignal<Error | undefined>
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

function parseJsonMessage<TMessage>(data: string): { ok: true, value: TMessage } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(data) as TMessage }
  }
  catch {
    return { ok: false } // a frame that is not JSON carries no message
  }
}

function attachEventTypes(es: EventSource, events: readonly string[] | undefined, handler: (ev: Event) => void): void {
  es.onmessage = handler
  if (events === undefined)
    return
  const seen = new Set(events)
  seen.delete('message')
  for (const name of seen)
    es.addEventListener(name, handler)
}

function createWakeListener(onWake: () => void) {
  let attached = false
  return {
    attach() {
      if (attached)
        return
      attached = true
      addEventListener('online', onWake)
      document.addEventListener('visibilitychange', onWake)
    },
    detach() {
      if (!attached)
        return
      attached = false
      removeEventListener('online', onWake)
      document.removeEventListener('visibilitychange', onWake)
    },
  }
}

function createReconnectTimer() {
  let timer: ReturnType<typeof setTimeout> | undefined
  return {
    clear() {
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
    },
    schedule(delayMs: number, fn: () => void) {
      timer = setTimeout(() => {
        timer = undefined
        fn()
      }, delayMs)
    },
  }
}

function backoffDelayMs(attempt: number, options: UseLiveOptions | undefined): number {
  const exp = Math.min(attempt, 30)
  const cap = Math.min(options?.maxDelayMs ?? DEFAULT_MAX_DELAY_MS, (options?.baseDelayMs ?? DEFAULT_BASE_DELAY_MS) * 2 ** exp)
  return Math.random() * cap
}

interface StreamHandlers<TMessage> {
  isCurrent: (es: EventSource) => boolean
  onOpen: () => void
  onError: (es: EventSource, ev: Event) => void
  onEventId: (id: string) => void
  onMessage: (value: TMessage, type: string) => void
}

function openStream<TMessage>(
  target: string,
  options: UseLiveOptions | undefined,
  handlers: StreamHandlers<TMessage>,
): EventSource {
  const es = options?.withCredentials !== undefined
    ? new EventSource(target, { withCredentials: options.withCredentials })
    : new EventSource(target)
  es.onopen = () => {
    if (handlers.isCurrent(es))
      handlers.onOpen()
  }
  es.onerror = (ev) => {
    if (handlers.isCurrent(es))
      handlers.onError(es, ev)
  }
  attachEventTypes(es, options?.events, (ev) => {
    if (!handlers.isCurrent(es))
      return
    const msg = ev as MessageEvent<unknown>
    if (typeof msg.data !== 'string')
      return
    if (msg.lastEventId)
      handlers.onEventId(msg.lastEventId)
    const parsed = parseJsonMessage<TMessage>(msg.data)
    if (parsed.ok)
      handlers.onMessage(parsed.value, ev.type)
  })
  return es
}

export function useLive<TMessage>(
  url: string | (() => string | undefined | null),
  onMessage?: (message: TMessage, type: string) => void,
  options?: UseLiveOptions,
): LiveConnection<TMessage> {
  const status = signal<LiveStatus>(typeof url === 'string' && url.length > 0 ? 'connecting' : 'closed')
  const last = signal<TMessage | undefined>(undefined)
  const error = signal<Error | undefined>(undefined)
  let currentUrl: string | undefined
  let urlInitialized = false
  let source: EventSource | undefined
  const reconnect = createReconnectTimer()
  let lastEventId: string | undefined
  let attempt = 0
  let hasOpened = false
  let manuallyClosed = false
  let exhausted = false
  let stopUrlEffect: (() => void) | undefined

  // A closed connection the app did not close reconnects now; a hidden page waits until it is shown.
  const wake = () => {
    if (source !== undefined || currentUrl === undefined || document.hidden || manuallyClosed || exhausted)
      return
    connect()
  }
  const wakeListener = createWakeListener(wake)

  const disconnect = (markClosed = true) => {
    reconnect.clear()
    probe.abort()
    source?.close()
    source = undefined
    wakeListener.detach()
    if (markClosed)
      status.value = 'closed'
  }

  const failAuth = (code: number) => {
    if (manuallyClosed)
      return
    exhausted = true
    batch(() => {
      error.value = new Error(`@prunellejs/live: HTTP ${code}`)
      disconnect()
    })
  }

  const probe = createAuthProbe(
    options?.withCredentials,
    () => !manuallyClosed && !exhausted && source === undefined && currentUrl !== undefined,
    failAuth,
  )

  const close = () => {
    manuallyClosed = true
    currentUrl = undefined
    stopUrlEffect?.()
    stopUrlEffect = undefined
    disconnect()
  }

  const scheduleReconnect = () => {
    const maxRetries = options?.maxRetries ?? (hasOpened ? Infinity : DEFAULT_INITIAL_MAX_RETRIES)
    if (attempt >= maxRetries) {
      exhausted = true
      wakeListener.detach()
      return
    }
    reconnect.schedule(backoffDelayMs(attempt++, options), wake)
  }

  const connect = () => {
    if (currentUrl === undefined)
      return
    reconnect.clear()
    status.value = 'connecting'
    // A new EventSource cannot send Last-Event-ID, so the last id seen goes in the query for the server's replay.
    const target = withLastEventId(currentUrl, lastEventId)
    source = openStream<TMessage>(target, options, {
      isCurrent: es => source === es && !manuallyClosed,
      onOpen: () => {
        probe.abort()
        hasOpened = true
        attempt = 0
        batch(() => {
          error.value = undefined
          status.value = 'open'
        })
      },
      onError: (es, ev) => {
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
      },
      onEventId: (id) => {
        lastEventId = id
      },
      onMessage: (value, type) => {
        last.value = value
        onMessage?.(value, type)
      },
    })
  }

  const switchUrl = (raw: string | undefined | null) => {
    if (manuallyClosed)
      return
    const next = raw ? raw : undefined
    if (urlInitialized && next === currentUrl)
      return
    urlInitialized = true
    currentUrl = next
    lastEventId = undefined
    attempt = 0
    hasOpened = false
    exhausted = false
    batch(() => {
      disconnect(next === undefined)
      error.value = undefined
      if (next !== undefined) {
        wakeListener.attach()
        connect()
      }
    })
  }

  onMount(() => {
    if (manuallyClosed)
      return
    if (typeof url === 'function') {
      stopUrlEffect = effect(() => {
        const next = url()
        untrack(() => switchUrl(next))
      })
    }
    else {
      switchUrl(url)
    }
    return close
  })

  return { status, last, error, close }
}
