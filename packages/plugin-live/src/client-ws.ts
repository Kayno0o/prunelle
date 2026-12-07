// WebSocket transport and URL detection for `useLive`.

export interface WsTransportHandle {
  readonly kind: 'ws'
  close(): void
  send(frame: string): boolean
}

export interface WsTransportCallbacks<TMessage> {
  isCurrent: (transport: WsTransportHandle) => boolean
  onOpen: () => void
  onClosed: () => void
  onEventId: (id: string) => void
  onMessage: (value: TMessage, type: string) => void
}

export const discoveredWsPaths = new Set<string>()

export function parseLiveUrl(url: string): URL {
  const href = globalThis.location?.href
  return new URL(url, href?.startsWith('http') ? href : 'http://localhost/')
}

function matchesWsPattern(pattern: string, pathname: string): boolean {
  if (pattern === pathname)
    return true
  const p = pattern.split('/').filter(Boolean)
  const u = pathname.split('/').filter(Boolean)
  for (let i = 0; i < p.length; i++) {
    const seg = p[i]!
    if (seg.startsWith('*'))
      return i < u.length
    if (i >= u.length || (!seg.startsWith(':') && seg !== u[i]))
      return false
  }
  return p.length === u.length
}

export function shouldUseWebSocket(url: string): boolean {
  if (/^wss?:/i.test(url))
    return true
  const pathname = parseLiveUrl(url).pathname
  if (discoveredWsPaths.has(pathname))
    return true
  if (typeof document !== 'undefined' && typeof document.querySelectorAll === 'function') {
    for (const meta of document.querySelectorAll('meta[name="pru-ws"]')) {
      const content = meta.getAttribute('content')
      if (content && matchesWsPattern(content, pathname))
        return true
    }
  }
  return false
}

export function openWsTransport<TMessage>(
  target: string,
  events: readonly string[] | undefined,
  handlers: WsTransportCallbacks<TMessage>,
): WsTransportHandle {
  const parsed = parseLiveUrl(target)
  parsed.protocol = parsed.protocol === 'https:' || parsed.protocol === 'wss:' ? 'wss:' : 'ws:'
  const ws = new WebSocket(parsed.href)
  const allowedEvents = events !== undefined ? new Set(['message', ...events]) : undefined
  const transport: WsTransportHandle = {
    kind: 'ws',
    close: () => ws.close(1000),
    send(frame) {
      if (ws.readyState !== WebSocket.OPEN)
        return false
      ws.send(frame)
      return true
    },
  }
  ws.onopen = () => {
    if (handlers.isCurrent(transport))
      handlers.onOpen()
  }
  ws.onmessage = (ev) => {
    if (!handlers.isCurrent(transport) || typeof ev.data !== 'string')
      return
    let data: unknown
    try {
      data = JSON.parse(ev.data)
    }
    catch {
      return
    }
    if (!Array.isArray(data) || data.length === 0)
      return
    const [value, rawEvent, rawId] = data
    if (typeof rawId === 'string' && rawId.length > 0)
      handlers.onEventId(rawId)
    const type = typeof rawEvent === 'string' && rawEvent.length > 0 ? rawEvent : 'message'
    if (allowedEvents !== undefined && !allowedEvents.has(type))
      return
    handlers.onMessage(value as TMessage, type)
  }
  ws.onclose = () => {
    if (handlers.isCurrent(transport))
      handlers.onClosed()
  }
  return transport
}
