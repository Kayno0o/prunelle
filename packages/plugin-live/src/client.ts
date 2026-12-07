// Browser client helper for @prunellejs/live SSE and WebSocket rooms (zero dependencies).

import type { ReadonlySignal } from 'prunelle'
import type { WsTransportHandle } from './client-ws'
import { batch, effect, onMount, signal, untrack } from 'prunelle'
import { discoveredWsPaths, openWsTransport, parseLiveUrl, shouldUseWebSocket } from './client-ws'

export type LiveStatus = 'connecting' | 'open' | 'closed'

type LiveMessageOf<T> = T extends { readonly __liveTypes?: { readonly message: infer M } | undefined } ? M : T
type LiveClientOf<T, TClient extends Record<string, unknown>> = [TClient] extends [never]
  ? (T extends { readonly __liveTypes?: { readonly client: infer C extends Record<string, unknown> } | undefined } ? C : never)
  : TClient

export type LiveSendFn<TClient extends Record<string, unknown>> = [TClient] extends [never]
  ? (type: never, payload?: never) => boolean
  : <K extends keyof TClient & string>(
      ...args: undefined extends TClient[K] ? [type: K, payload?: TClient[K]] : [type: K, payload: TClient[K]]
    ) => boolean

export interface LiveConnection<TMessage, TClient extends Record<string, unknown> = never> {
  readonly status: ReadonlySignal<LiveStatus>
  readonly last: ReadonlySignal<TMessage | undefined>
  /** Set when the server rejects the stream or upgrade with 401 or 403 and reconnects stop; cleared on open. */
  readonly error: ReadonlySignal<Error | undefined>
  /** Sends a typed message to a WebSocket room (queued while connecting; returns false if closed or full). */
  send: LiveSendFn<TClient>
  close(): void
}

export interface UseLiveOptions {
  /** Base reconnect delay in milliseconds after disconnect (default: 1000). */
  baseDelayMs?: number | undefined
  /** Cap of the exponential backoff in milliseconds; each delay is a random value up to it (default: 30000). */
  maxDelayMs?: number | undefined
  /** Consecutive failed reconnects before staying closed (default: unlimited once opened, 2 before; resets on open). */
  maxRetries?: number | undefined
  /** Named `event:` types to listen for in addition to default unnamed `message` events. */
  events?: readonly string[] | undefined
  /** Send cookies / credentials on cross-origin EventSource connections. */
  withCredentials?: boolean | undefined
}

const DEFAULT_BASE_DELAY_MS = 1_000
const DEFAULT_MAX_DELAY_MS = 30_000
const DEFAULT_INITIAL_MAX_RETRIES = 2
const MAX_PENDING_SENDS = 64

function withLastEventId(url: string, lastEventId: string | undefined): string {
  if (lastEventId === undefined)
    return url
  const parsed = parseLiveUrl(url)
  parsed.searchParams.set('lastEventId', lastEventId)
  return /^[a-z][a-z0-9+.-]*:|^\/\//i.test(url)
    ? parsed.href
    : `${parsed.pathname}${parsed.search}${parsed.hash}`
}

function authStatusOf(ev: Event | undefined): number | undefined {
  const code = ev !== undefined && 'status' in ev ? (ev as { status?: unknown }).status : undefined
  return code === 401 || code === 403 ? code : undefined
}

// EventSource and WebSocket hide HTTP status codes, so a failed connection probes with HEAD to detect 401/403 (or 426 WebSocket upgrade).
function createAuthProbe(
  withCredentials: boolean | undefined,
  canRun: () => boolean,
  onAuthError: (code: number) => void,
  onUpgradeRequired: (pathname: string) => void,
) {
  let controller: AbortController | undefined
  let queued = false

  return {
    abort() {
      queued = false
      controller?.abort()
      controller = undefined
    },
    check(target: string, allowSwitch: boolean) {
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
        void fetch(target.replace(/^ws/i, 'http'), {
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
          else if (allowSwitch && (res.status === 426 || res.headers.get('upgrade')?.toLowerCase() === 'websocket'))
            onUpgradeRequired(parseLiveUrl(target).pathname)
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

type ActiveTransport = { readonly kind: 'sse', close(): void } | WsTransportHandle

interface StreamHandlers<TMessage> {
  isCurrent: (transport: ActiveTransport) => boolean
  onOpen: () => void
  onError: (es: EventSource, ev: Event) => void
  onEventId: (id: string) => void
  onMessage: (value: TMessage, type: string) => void
}

function openStream<TMessage>(
  target: string,
  options: UseLiveOptions | undefined,
  handlers: StreamHandlers<TMessage>,
): ActiveTransport {
  const es = options?.withCredentials !== undefined
    ? new EventSource(target, { withCredentials: options.withCredentials })
    : new EventSource(target)
  const transport: ActiveTransport = { kind: 'sse', close: () => es.close() }
  es.onopen = () => {
    if (handlers.isCurrent(transport))
      handlers.onOpen()
  }
  es.onerror = (ev) => {
    if (handlers.isCurrent(transport))
      handlers.onError(es, ev)
  }
  attachEventTypes(es, options?.events, (ev) => {
    if (!handlers.isCurrent(transport))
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
  return transport
}

function flushQueue(active: ActiveTransport | undefined, queue: string[]): void {
  if (active?.kind !== 'ws')
    return
  while (queue.length > 0 && active.send(queue[0]!))
    queue.shift()
}

function enqueueOrSend(active: ActiveTransport | undefined, statusPeek: () => LiveStatus, queue: string[], type: string, payload: unknown): boolean {
  if (active?.kind === 'sse' && statusPeek() === 'open')
    throw new Error('@prunellejs/live: send() requires a WebSocket room')
  const frame = JSON.stringify(payload === undefined ? [type] : [type, payload])
  if (active?.kind === 'ws' && active.send(frame))
    return true
  if (queue.length >= MAX_PENDING_SENDS)
    return false
  queue.push(frame)
  return true
}

function openLiveTransport<TMessage>(
  target: string,
  options: UseLiveOptions | undefined,
  cbs: {
    isCurrent: (transport: ActiveTransport) => boolean
    onOpen: () => void
    onConnecting: () => void
    onAuthError: (code: number) => void
    onDrop: (allowSwitch: boolean) => void
    onEventId: (id: string) => void
    onMessage: (value: TMessage, type: string) => void
  },
): ActiveTransport {
  if (shouldUseWebSocket(target)) {
    return openWsTransport<TMessage>(target, options?.events, {
      isCurrent: cbs.isCurrent,
      onOpen: cbs.onOpen,
      onClosed: () => cbs.onDrop(false),
      onEventId: cbs.onEventId,
      onMessage: cbs.onMessage,
    })
  }
  return openStream<TMessage>(target, options, {
    isCurrent: cbs.isCurrent,
    onOpen: cbs.onOpen,
    onError: (es, ev) => {
      const authStatus = authStatusOf(ev)
      if (authStatus !== undefined)
        return cbs.onAuthError(authStatus)
      if (es.readyState !== EventSource.CLOSED)
        return cbs.onConnecting()
      es.close()
      cbs.onDrop(true)
    },
    onEventId: cbs.onEventId,
    onMessage: cbs.onMessage,
  })
}

export function useLive<TMessageOrRooms, TClient extends Record<string, unknown> = never>(
  url: string | (() => string | undefined | null),
  onMessage?: (message: LiveMessageOf<TMessageOrRooms>, type: string) => void,
  options?: UseLiveOptions,
): LiveConnection<LiveMessageOf<TMessageOrRooms>, LiveClientOf<TMessageOrRooms, TClient>> {
  type TMessage = LiveMessageOf<TMessageOrRooms>
  const status = signal<LiveStatus>(typeof url === 'string' && url.length > 0 ? 'connecting' : 'closed')
  const last = signal<TMessage | undefined>(undefined)
  const error = signal<Error | undefined>(undefined)
  let currentUrl: string | undefined
  let urlInitialized = false
  let active: ActiveTransport | undefined
  const reconnect = createReconnectTimer()
  const pendingSends: string[] = []
  let lastEventId: string | undefined
  let attempt = 0
  let hasOpened = false
  let manuallyClosed = false
  let exhausted = false
  let stopUrlEffect: (() => void) | undefined

  const wake = () => {
    if (active === undefined && currentUrl !== undefined && !document.hidden && !manuallyClosed && !exhausted)
      connect()
  }
  const wakeListener = createWakeListener(wake)

  const disconnect = (markClosed = true) => {
    reconnect.clear()
    probe.abort()
    active?.close()
    active = undefined
    wakeListener.detach()
    if (markClosed)
      status.value = 'closed'
  }

  const failAuth = (code: number) => {
    if (manuallyClosed)
      return
    exhausted = true
    pendingSends.length = 0
    batch(() => {
      error.value = new Error(`@prunellejs/live: HTTP ${code}`)
      disconnect()
    })
  }

  const probe = createAuthProbe(
    options?.withCredentials,
    () => !manuallyClosed && !exhausted && active === undefined && currentUrl !== undefined,
    failAuth,
    (pathname) => {
      if (manuallyClosed || currentUrl === undefined)
        return
      discoveredWsPaths.add(pathname)
      attempt = 0
      exhausted = false
      disconnect(false)
      wakeListener.attach()
      connect()
    },
  )

  const close = () => {
    manuallyClosed = true
    currentUrl = undefined
    pendingSends.length = 0
    stopUrlEffect?.()
    stopUrlEffect = undefined
    disconnect()
  }

  const onDrop = (target: string, allowSwitch: boolean) => {
    status.value = 'closed'
    active = undefined
    const maxRetries = options?.maxRetries ?? (hasOpened ? Infinity : DEFAULT_INITIAL_MAX_RETRIES)
    if (attempt >= maxRetries) {
      exhausted = true
      wakeListener.detach()
    }
    else {
      reconnect.schedule(backoffDelayMs(attempt++, options), wake)
      probe.check(target, allowSwitch)
    }
  }

  const onOpen = () => {
    probe.abort()
    hasOpened = true
    attempt = 0
    batch(() => {
      error.value = undefined
      status.value = 'open'
    })
    flushQueue(active, pendingSends)
  }

  const connect = () => {
    if (currentUrl === undefined)
      return
    reconnect.clear()
    status.value = 'connecting'
    const target = withLastEventId(currentUrl, lastEventId)
    active = openLiveTransport<TMessage>(target, options, {
      isCurrent: t => active === t && !manuallyClosed,
      onOpen,
      onConnecting: () => { status.value = 'connecting' },
      onAuthError: failAuth,
      onDrop: allowSwitch => onDrop(target, allowSwitch),
      onEventId: (id) => { lastEventId = id },
      onMessage: (value, type) => {
        last.value = value
        onMessage?.(value, type)
      },
    })
  }

  const send = ((type: string, payload?: unknown): boolean =>
    manuallyClosed || exhausted ? false : enqueueOrSend(active, () => status.peek(), pendingSends, type, payload)
  ) as LiveSendFn<LiveClientOf<TMessageOrRooms, TClient>>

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
    pendingSends.length = 0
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

  return { status, last, error, send, close }
}
