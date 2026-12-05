// What a server tells about each request it answered: the access log `log.access` prints and the `onRequestEnd` hooks plugins register. With neither, no handler is wrapped and nothing is measured.

import type { LogConfig, RequestPhase, RequestRecord, ServerErrorInfo } from '../plugins/types'
import type { PhaseTiming, RequestPhaseName } from './health'
import { observeTiming, unobserveTiming } from './health'

export interface RequestHook {
  owner: string
  hook: (record: RequestRecord) => void
}

/** Wraps a handler so the hooks hear each request it answers. */
export type ObserveHandler = <A extends unknown[]>(handler: (request: Request, ...args: A) => Response | Promise<Response>) => (request: Request, ...args: A) => Promise<Response>

// The order they begin in.
const PHASES: readonly RequestPhaseName[] = ['middleware', 'load', 'render', 'stream']

function phasesOf(timing: PhaseTiming): RequestPhase[] {
  const phases: RequestPhase[] = []
  for (const name of PHASES) {
    const start = timing.starts?.[name]
    const duration = timing[name]
    if (start !== undefined && duration !== undefined)
      phases.push({ name, start: performance.timeOrigin + start, duration })
  }
  return phases
}

const pathOf = (url: string): string => URL.parse(url)?.pathname ?? url

/** The access log: the query is left out, as it can carry a token or an address. */
export function accessLog(format: LogConfig['format']): (record: RequestRecord) => void {
  if (format === 'json') {
    return ({ request, requestId, status, start, duration }) => console.log(JSON.stringify({
      time: new Date(start).toISOString(),
      level: 'info',
      msg: 'request',
      method: request.method,
      path: pathOf(request.url),
      status,
      duration: Math.round(duration * 100) / 100,
      requestId,
    }))
  }
  return ({ request, requestId, status, duration }) =>
    console.log(`${request.method} ${pathOf(request.url)} ${status} ${duration.toFixed(1)}ms${requestId !== undefined ? ` [${requestId}]` : ''}`)
}

/** An unhandled error as one JSON line, for `log.format: 'json'`. */
export function errorJsonLine(error: unknown, request: Request, source: ServerErrorInfo['source'], requestId: string | undefined): string {
  return JSON.stringify({
    time: new Date().toISOString(),
    level: 'error',
    msg: `unhandled error in ${source}`,
    source,
    method: request.method,
    path: pathOf(request.url),
    requestId,
    error: error instanceof Error ? error.message : String(error),
    stack: error instanceof Error ? error.stack : undefined,
  })
}

/** The wrapper that measures each request for the access log and the plugins' `onRequestEnd` hooks, or nothing when none listens. */
export function createRequestObserver(log: LogConfig | undefined, pluginHooks: readonly RequestHook[], isDev: boolean): ObserveHandler | undefined {
  const hooks = log?.access === true ? [{ owner: 'prunelle.config.ts', hook: accessLog(log.format) }, ...pluginHooks] : pluginHooks
  if (hooks.length === 0)
    return undefined
  const tell = (record: RequestRecord): void => {
    for (const { owner, hook } of hooks) {
      try {
        hook(record)
      }
      catch (error) {
        console.error(`prunelle: the onRequestEnd hook of ${owner} threw; the other hooks still run.`, error)
      }
    }
  }
  return handler => async (request, ...args) => {
    const start = performance.now()
    const timing = observeTiming(request, isDev)
    let status = 500
    let requestId: string | null = null
    try {
      const res = await handler(request, ...args)
      status = res.status
      requestId = res.headers.get('x-request-id')
      return res
    }
    finally {
      unobserveTiming(request)
      tell({ request, requestId: requestId ?? undefined, status, start: performance.timeOrigin + start, duration: performance.now() - start, phases: phasesOf(timing), route: timing.route })
    }
  }
}
