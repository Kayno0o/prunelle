// @prunellejs/otel: each request as an OpenTelemetry trace, its middleware, load, render and stream phases as child spans, sent over OTLP/HTTP JSON with no dependency.

import type { PrunellePlugin, RequestRecord } from 'prunelle/config'
import { definePlugin } from 'prunelle/config'

export interface OtelOptions {
  /** The collector's base URL, `/v1/traces` appended (default: `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` as is, else `OTEL_EXPORTER_OTLP_ENDPOINT`). */
  endpoint?: string | undefined
  /** `service.name` on every span (default: `OTEL_SERVICE_NAME`, else `'prunelle'`). */
  serviceName?: string | undefined
  /** Headers sent with each export, such as an API key (default: `OTEL_EXPORTER_OTLP_HEADERS`, `key=value` pairs split by commas). */
  headers?: Record<string, string> | undefined
  /** Milliseconds between exports (default 5000); a batch of 512 spans goes out at once. */
  interval?: number | undefined
  /** Also export the raw request path as `url.path` (default `false`: only the route template, as `http.route`, since a path can carry a token such as `/reset/<token>`). */
  rawPath?: boolean | undefined
  /** Milliseconds to wait for pending spans to flush on shutdown before dropping them (default 2000). */
  shutdownFlushMs?: number | undefined
}

interface OtlpAttribute {
  key: string
  value: { stringValue: string } | { intValue: string }
}

interface OtlpSpan {
  traceId: string
  spanId: string
  parentSpanId?: string
  name: string
  kind: number
  startTimeUnixNano: string
  endTimeUnixNano: string
  attributes: OtlpAttribute[]
  status?: { code: number }
}

const NAME = '@prunellejs/otel'
const SPAN_KIND_INTERNAL = 1
const SPAN_KIND_SERVER = 2
const STATUS_ERROR = 2
const BATCH = 512
// Past this many spans waiting, a collector that is down costs no more memory: newer spans are dropped and counted.
const MAX_QUEUED = 8192
const EXPORT_TIMEOUT_MS = 10_000
// A worker has 10 s after a signal before it is forced out, and a collector that is down would hold each batch for EXPORT_TIMEOUT_MS.
const SHUTDOWN_FLUSH_MS = 2000
const TRACEPARENT_RE = /^00-([\da-f]{32})-([\da-f]{16})-([\da-f]{2})$/
const ZERO_TRACE = '0'.repeat(32)
const ZERO_SPAN = '0'.repeat(16)

function randomHex(bytes: number): string {
  const buf = crypto.getRandomValues(new Uint8Array(bytes))
  let hex = ''
  for (const byte of buf)
    hex += byte.toString(16).padStart(2, '0')
  return hex
}

const nanos = (ms: number): string => (BigInt(Math.round(ms * 1000)) * 1000n).toString()
const text = (key: string, value: string): OtlpAttribute => ({ key, value: { stringValue: value } })

/** The trace a request continues, from a W3C `traceparent` header; undefined when it has none or a malformed one. */
export function parseTraceparent(header: string | null): { traceId: string, parentSpanId: string, sampled: boolean } | undefined {
  const match = header === null ? null : TRACEPARENT_RE.exec(header.trim().toLowerCase())
  if (match === null || match[1] === ZERO_TRACE || match[2] === ZERO_SPAN)
    return undefined
  return { traceId: match[1]!, parentSpanId: match[2]!, sampled: (Number.parseInt(match[3]!, 16) & 1) === 1 }
}

/** A request's spans: the server span, then one child per phase. Empty when an upstream service chose not to sample the trace. */
export function spansOf(record: RequestRecord, options: Pick<OtelOptions, 'rawPath'> = {}): OtlpSpan[] {
  const parent = parseTraceparent(record.request.headers.get('traceparent'))
  if (parent?.sampled === false)
    return []
  const traceId = parent?.traceId ?? randomHex(16)
  const spanId = randomHex(8)
  const attributes = [
    text('http.request.method', record.request.method),
    { key: 'http.response.status_code', value: { intValue: String(record.status) } },
  ]
  if (record.route !== undefined)
    attributes.push(text('http.route', record.route))
  if (options.rawPath === true)
    attributes.push(text('url.path', URL.parse(record.request.url)?.pathname ?? '/'))
  if (record.requestId !== undefined)
    attributes.push(text('prunelle.request_id', record.requestId))
  const server: OtlpSpan = {
    traceId,
    spanId,
    name: record.request.method,
    kind: SPAN_KIND_SERVER,
    startTimeUnixNano: nanos(record.start),
    endTimeUnixNano: nanos(record.start + record.duration),
    attributes,
    ...(parent !== undefined ? { parentSpanId: parent.parentSpanId } : {}),
    ...(record.status >= 500 ? { status: { code: STATUS_ERROR } } : {}),
  }
  const phases = record.phases.map((phase): OtlpSpan => ({
    traceId,
    spanId: randomHex(8),
    parentSpanId: spanId,
    name: phase.name,
    kind: SPAN_KIND_INTERNAL,
    startTimeUnixNano: nanos(phase.start),
    endTimeUnixNano: nanos(phase.start + phase.duration),
    attributes: [],
  }))
  return [server, ...phases]
}


function envHeaders(raw: string | undefined): Record<string, string> {
  const headers: Record<string, string> = {}
  for (const pair of (raw ?? '').split(',')) {
    const eq = pair.indexOf('=')
    if (eq <= 0)
      continue
    try {
      headers[decodeURIComponent(pair.slice(0, eq).trim())] = decodeURIComponent(pair.slice(eq + 1).trim())
    }
    catch {
      throw new Error(`${NAME}: OTEL_EXPORTER_OTLP_HEADERS holds a bad percent escape in "${pair.trim()}": write a literal \`%\` as \`%25\`, or pass \`headers\` to \`otel()\`.`)
    }
  }
  return headers
}

function tracesUrl(options: OtelOptions): string | undefined {
  if (options.endpoint !== undefined)
    return `${options.endpoint.replace(/\/+$/, '')}/v1/traces`
  if (process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT)
    return process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT
  if (process.env.OTEL_EXPORTER_OTLP_ENDPOINT)
    return `${process.env.OTEL_EXPORTER_OTLP_ENDPOINT.replace(/\/+$/, '')}/v1/traces`
  return undefined
}

export function otel(options: OtelOptions = {}): PrunellePlugin {
  return definePlugin({
    name: NAME,
    requires() {
      return tracesUrl(options) === undefined
        ? ['no collector, so no trace is sent: set `OTEL_EXPORTER_OTLP_ENDPOINT` (such as `http://localhost:4318`), or pass `endpoint` to `otel()`.']
        : []
    },
    server(api) {
      const url = tracesUrl(options)
      if (url === undefined)
        return
      const headers = { 'content-type': 'application/json', ...(options.headers ?? envHeaders(process.env.OTEL_EXPORTER_OTLP_HEADERS)) }
      const resource = { attributes: [text('service.name', options.serviceName ?? process.env.OTEL_SERVICE_NAME ?? 'prunelle')] }
      const queue: OtlpSpan[] = []
      let dropped = 0
      let inFlight: Promise<void> | undefined

      const send = async (spans: OtlpSpan[]): Promise<void> => {
        const body = JSON.stringify({ resourceSpans: [{ resource, scopeSpans: [{ scope: { name: NAME }, spans }] }] })
        try {
          const res = await fetch(url, { method: 'POST', headers, body, signal: AbortSignal.timeout(EXPORT_TIMEOUT_MS) })
          await res.body?.cancel()
          if (!res.ok)
            console.error(`${NAME}: the collector at ${url} answered ${res.status} to ${spans.length} spans, which are lost.`)
        }
        catch (error) {
          console.error(`${NAME}: ${spans.length} spans could not reach the collector at ${url}, and are lost:`, error)
        }
      }
      // One batch at a time, so the spans a slow collector has not taken yet wait in `queue`, where MAX_QUEUED bounds them.
      const flush = (): Promise<void> => {
        if (dropped > 0) {
          console.error(`${NAME}: ${dropped} spans were dropped while ${MAX_QUEUED} waited for the collector.`)
          dropped = 0
        }
        if (inFlight === undefined && queue.length > 0) {
          inFlight = send(queue.splice(0, BATCH)).finally(() => {
            inFlight = undefined
            if (queue.length >= BATCH)
              void flush()
          })
        }
        return inFlight ?? Promise.resolve()
      }

      const timer = setInterval(() => void flush(), options.interval ?? 5000)
      timer.unref()
      api.onRequestEnd((record) => {
        const spans = spansOf(record, options)
        if (queue.length + spans.length > MAX_QUEUED) {
          dropped += spans.length
          return
        }
        queue.push(...spans)
        if (queue.length >= BATCH)
          void flush()
      })
      const shutdownFlushMs = Math.max(0, options.shutdownFlushMs ?? SHUTDOWN_FLUSH_MS)
      api.onShutdown(async () => {
        clearInterval(timer)
        const drain = async (): Promise<void> => {
          while (queue.length > 0 || inFlight !== undefined)
            await flush()
        }
        let giveUp: ReturnType<typeof setTimeout> | undefined
        const gaveUp = new Promise<boolean>((resolve) => {
          giveUp = setTimeout(resolve, shutdownFlushMs, true)
        })
        const timedOut = await Promise.race([drain().then(() => false), gaveUp])
        clearTimeout(giveUp)
        if (timedOut) {
          console.error(`${NAME}: the collector at ${url} did not take the last spans within ${shutdownFlushMs / 1000} s of shutdown, so ${queue.length} queued spans are dropped.`)
          queue.length = 0
        }
      })
    },
  })
}
