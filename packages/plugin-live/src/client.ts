// Browser client helper for @prunellejs/live SSE rooms (zero dependencies).

import type { Signal } from 'prunelle'
import { onMount, signal } from 'prunelle'

export type LiveStatus = 'connecting' | 'open' | 'closed'

export interface LiveConnection<TMessage> {
  readonly status: Signal<LiveStatus>
  readonly last: Signal<TMessage | undefined>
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

export function useLive<TMessage>(
  url: string,
  onMessage?: (message: TMessage, type: string) => void,
  options?: UseLiveOptions,
): LiveConnection<TMessage> {
  const status = signal<LiveStatus>('connecting')
  const last = signal<TMessage | undefined>(undefined)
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

  const close = () => {
    manuallyClosed = true
    clearReconnectTimer()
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
    const target = lastEventId === undefined ? url : `${url}${url.includes('?') ? '&' : '?'}lastEventId=${encodeURIComponent(lastEventId)}`
    const es = options?.withCredentials !== undefined
      ? new EventSource(target, { withCredentials: options.withCredentials })
      : new EventSource(target)
    source = es

    es.onopen = () => {
      if (source !== es || manuallyClosed)
        return
      hasOpened = true
      attempt = 0
      status.value = 'open'
    }

    es.onerror = () => {
      if (source !== es || manuallyClosed)
        return
      if (es.readyState !== EventSource.CLOSED) {
        status.value = 'connecting'
        return
      }
      es.close()
      status.value = 'closed'
      source = undefined
      scheduleReconnect()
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
    addEventListener('online', wake)
    document.addEventListener('visibilitychange', wake)
    connect()
    return close
  })

  return { status, last, close }
}
