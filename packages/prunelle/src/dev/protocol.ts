// What `prunelle dev` and its app process share, kept apart so the parent never loads the build to read it.

export type RecycleReason = 'config' | 'memory'

/** The header the parent sets to the browser's address on each request it passes to the app process. */
export const DEV_CLIENT_IP_HEADER = 'x-pru-dev-client-ip'

/** The environment variable holding the app process's {@link DevChildOptions}, as JSON. */
export const DEV_CHILD_ENV = 'PRUNELLE_DEV_CHILD'

/** What Bun accepts of a body in dev: the app enforces its own caps, the global one and each action's, so a raised action cap is not cut short here. */
export const DEV_SERVER_MAX_BODY = 1024 * 1024 * 1024

export interface DevChildOptions {
  root: string
  routesDir?: string | undefined
  unix: string
  /** The address the parent binds, which the app's plugins see as `api.devExposed`. */
  hostname?: string | undefined
  maxRequestBodySize?: number | undefined
  maxRssMb?: number | undefined
}

export type DevChildMessage =
  | { t: 'ready', assetPrefix: string, allowedOrigins?: readonly string[] | undefined }
  | { t: 'event', payload: string }
  | { t: 'recycle', reason: RecycleReason }
  | { t: 'ws:accept', id: number, headers?: [string, string][] | undefined }
  | { t: 'ws:reject', id: number, status: number, headers: [string, string][], body: string }
  | { t: 'ws:send', id: number, text?: string | undefined, bin?: string | undefined }
  | { t: 'ws:close', id: number, code?: number | undefined, reason?: string | undefined }

export type DevParentMessage =
  | { t: 'stop' }
  | { t: 'ws:open', id: number, url: string, headers: [string, string][], remoteIp?: string | undefined }
  | { t: 'ws:ready', id: number }
  | { t: 'ws:msg', id: number, text?: string | undefined, bin?: string | undefined }
  | { t: 'ws:closed', id: number, code: number, reason: string }
