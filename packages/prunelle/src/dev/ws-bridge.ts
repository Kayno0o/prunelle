// IPC WebSocket bridge between `prunelle dev` supervisor and its child app process.

import type { Server, ServerWebSocket, WebSocketHandler } from 'bun'
import type { PrunelleApp, WebSocketConnection, WebSocketHandlers } from '../server/index'
import type { DevChildMessage, DevParentMessage } from './protocol'

const UPGRADE_TIMEOUT_MS = 10_000

function encodePayload(data: string | Uint8Array): { text?: string, bin?: string } {
  if (typeof data === 'string')
    return { text: data }
  return { bin: Buffer.from(data).toString('base64') }
}

function decodePayload(msg: { text?: string | undefined, bin?: string | undefined }): string | Uint8Array {
  if (msg.bin !== undefined)
    return new Uint8Array(Buffer.from(msg.bin, 'base64'))
  return msg.text ?? ''
}

function serializeHeaders(headers: Headers): [string, string][] {
  const out: [string, string][] = []
  headers.forEach((value, key) => {
    out.push([key, value])
  })
  return out
}

export interface SupervisorWsData {
  readonly id: number
  readonly sendToChild: (message: DevParentMessage) => void
}

/** Supervisor side: bridges browser WebSockets to the current child process over IPC. */
export function createSupervisorWsBridge() {
  let nextId = 0
  const pending = new Map<number, { resolve: (res: Response | undefined) => void, request: Request, srv: Server<SupervisorWsData>, sendToChild: (msg: DevParentMessage) => void, timer: ReturnType<typeof setTimeout> }>()
  const sockets = new Map<number, ServerWebSocket<SupervisorWsData>>()

  const rejectPending = (id: number, response: Response): void => {
    const entry = pending.get(id)
    if (entry === undefined)
      return
    pending.delete(id)
    clearTimeout(entry.timer)
    entry.resolve(response)
  }

  return {
    upgrade(request: Request, srv: Server<SupervisorWsData>, remoteIp: string | undefined, sendToChild: (msg: DevParentMessage) => void): Promise<Response | undefined> {
      const id = ++nextId
      return new Promise<Response | undefined>((resolve) => {
        const timer = setTimeout(() => {
          rejectPending(id, new Response('Gateway Timeout', { status: 504 }))
        }, UPGRADE_TIMEOUT_MS)
        pending.set(id, { resolve, request, srv, sendToChild, timer })
        sendToChild({ t: 'ws:open', id, url: request.url, headers: serializeHeaders(request.headers), remoteIp })
      })
    },
    onChildMessage(msg: DevChildMessage): boolean {
      if (msg.t === 'ws:reject') {
        rejectPending(msg.id, new Response(msg.body, { status: msg.status, headers: msg.headers }))
        return true
      }
      if (msg.t === 'ws:accept') {
        const entry = pending.get(msg.id)
        if (entry === undefined)
          return true
        pending.delete(msg.id)
        clearTimeout(entry.timer)
        const data = { id: msg.id, sendToChild: entry.sendToChild }
        const ok = entry.srv.upgrade(entry.request, msg.headers !== undefined ? { data, headers: new Headers(msg.headers) } : { data })
        entry.resolve(ok ? undefined : new Response('Upgrade Required', { status: 426, headers: { upgrade: 'websocket' } }))
        return true
      }
      if (msg.t === 'ws:send') {
        sockets.get(msg.id)?.send(decodePayload(msg))
        return true
      }
      if (msg.t === 'ws:close') {
        sockets.get(msg.id)?.close(msg.code, msg.reason)
        return true
      }
      return false
    },
    resetForChildExit(): void {
      for (const id of [...pending.keys()])
        rejectPending(id, new Response('Service Unavailable', { status: 503 }))
      for (const [id, ws] of [...sockets]) {
        sockets.delete(id)
        ws.close(1012, 'Reloading')
      }
    },
    websocket: {
      open(ws) {
        sockets.set(ws.data.id, ws)
        ws.data.sendToChild({ t: 'ws:ready', id: ws.data.id })
      },
      message(ws, data) {
        ws.data.sendToChild({ t: 'ws:msg', id: ws.data.id, ...encodePayload(data) })
      },
      close(ws, code, reason) {
        sockets.delete(ws.data.id)
        ws.data.sendToChild({ t: 'ws:closed', id: ws.data.id, code, reason })
      },
    } satisfies WebSocketHandler<SupervisorWsData>,
  }
}

/** Child side: runs `app.upgrade()` for each supervisor upgrade request and relays frames over IPC. */
export function createChildWsBridge(getApp: () => PrunelleApp | undefined, sendToParent: (msg: DevChildMessage) => void) {
  const active = new Map<number, { handlers: WebSocketHandlers, conn: WebSocketConnection, closed: boolean }>()

  return {
    async onParentMessage(msg: DevParentMessage): Promise<boolean> {
      if (msg.t === 'ws:open') {
        const app = getApp()
        if (app?.upgrade === undefined) {
          sendToParent({ t: 'ws:reject', id: msg.id, status: 503, headers: [], body: 'Service Unavailable' })
          return true
        }
        const req = new Request(msg.url, { headers: msg.headers })
        const outcome = await app.upgrade(req, msg.remoteIp)
        if (!outcome.upgraded) {
          const body = await outcome.response.text()
          sendToParent({ t: 'ws:reject', id: msg.id, status: outcome.response.status, headers: serializeHeaders(outcome.response.headers), body })
          return true
        }
        let state: { handlers: WebSocketHandlers, conn: WebSocketConnection, closed: boolean }
        const conn: WebSocketConnection = {
          get readyState() {
            return state.closed ? 3 : 1
          },
          getBufferedAmount: () => 0,
          send(data) {
            if (state.closed)
              return 0
            sendToParent({ t: 'ws:send', id: msg.id, ...encodePayload(data) })
            return typeof data === 'string' ? Buffer.byteLength(data) : data.byteLength
          },
          close(code = 1000, reason = '') {
            if (state.closed)
              return
            state.closed = true
            active.delete(msg.id)
            sendToParent({ t: 'ws:close', id: msg.id, code, reason })
            state.handlers.close?.(conn, code, reason)
          },
        }
        state = { handlers: outcome.handlers, conn, closed: false }
        active.set(msg.id, state)
        sendToParent({ t: 'ws:accept', id: msg.id, headers: outcome.headers !== undefined ? serializeHeaders(outcome.headers) : undefined })
        return true
      }
      if (msg.t === 'ws:ready') {
        const entry = active.get(msg.id)
        if (entry !== undefined && !entry.closed) {
          try {
            entry.handlers.open?.(entry.conn)
          }
          catch (error) {
            console.error('prunelle dev: WebSocket open handler threw:', error)
            entry.conn.close(1011, 'Internal error')
          }
        }
        return true
      }
      if (msg.t === 'ws:msg') {
        const entry = active.get(msg.id)
        if (entry !== undefined && !entry.closed) {
          try {
            await entry.handlers.message?.(entry.conn, decodePayload(msg))
          }
          catch (error) {
            console.error('prunelle dev: WebSocket message handler threw:', error)
          }
        }
        return true
      }
      if (msg.t === 'ws:closed') {
        const entry = active.get(msg.id)
        if (entry !== undefined && !entry.closed) {
          entry.closed = true
          active.delete(msg.id)
          try {
            entry.handlers.close?.(entry.conn, msg.code, msg.reason)
          }
          catch (error) {
            console.error('prunelle dev: WebSocket close handler threw:', error)
          }
        }
        return true
      }
      return false
    },
    closeAll(): void {
      for (const entry of [...active.values()])
        entry.conn.close(1001, 'Reloading')
    },
  }
}
