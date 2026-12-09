import { afterAll, describe, expect, it, spyOn } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { otel, parseTraceparent, spansOf } from '@prunellejs/otel'
import { build } from '../src/build/index'
import { createServer, definePlugin } from '../src/server/index'
import { until } from './helpers/until'

interface Span { traceId: string, spanId: string, parentSpanId?: string, name: string, kind: number, startTimeUnixNano: string, endTimeUnixNano: string, attributes: { key: string, value: Record<string, string> }[], status?: { code: number } }
interface Export { resourceSpans: { resource: { attributes: { key: string, value: { stringValue: string } }[] }, scopeSpans: { spans: Span[] }[] }[] }

const tempDirs: string[] = []
afterAll(() => {
  for (const d of tempDirs)
    rmSync(d, { recursive: true, force: true })
})

let appDir: string | undefined
async function builtApp(): Promise<string> {
  if (appDir !== undefined)
    return appDir
  const dir = mkdtempSync(join(tmpdir(), 'prunelle-otel-'))
  tempDirs.push(dir)
  mkdirSync(join(dir, 'node_modules'))
  symlinkSync(join(import.meta.dir, '..'), join(dir, 'node_modules/prunelle'), 'dir')
  const files: Record<string, string> = {
    'src/routes/admin/_middleware.ts': `export default async function mw(_ctx: unknown, next: () => Promise<Response>) { return next() }\n`,
    'src/routes/admin/index.tsx': `export async function load(ctx: { url: URL }) { if (ctx.url.searchParams.has('q')) await Bun.sleep(1); return { ok: true } }\nexport default function Admin({ data }: { data: { ok: boolean } }) { return <p>{String(data.ok)}</p> }\n`,
    'src/routes/boom.tsx': `export default function Boom() { throw new Error('otel boom') }\n`,
    'src/routes/plain.tsx': `export default function Plain({ url }: { url: URL }) { return <p>{url.pathname}</p> }\n`,
    'src/routes/reset/[token].tsx': `export default function Reset() { return <p>reset</p> }\n`,
  }
  for (const [file, body] of Object.entries(files)) {
    mkdirSync(join(dir, file, '..'), { recursive: true })
    writeFileSync(join(dir, file), body)
  }
  await build({ root: dir })
  appDir = dir
  return dir
}

/** A collector on a free port that keeps what it receives, answering `status`, or never with `hang`. */
function collector(status: number | number[] = 200, hang = false) {
  const received: { body: Export, headers: Headers }[] = []
  const statuses = [status].flat()
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const raw = new Uint8Array(await req.arrayBuffer())
      const json = req.headers.get('content-encoding') === 'gzip' ? Bun.gunzipSync(raw) : raw
      received.push({ body: JSON.parse(new TextDecoder().decode(json)) as Export, headers: req.headers })
      return hang ? new Promise<Response>(() => {}) : new Response(null, { status: statuses[Math.min(received.length, statuses.length) - 1]! })
    },
  })
  return { received, endpoint: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) }
}

const spansIn = (exports: { body: Export }[]): Span[] => exports.flatMap(e => e.body.resourceSpans.flatMap(r => r.scopeSpans.flatMap(s => s.spans)))
const attr = (span: Span, key: string): string | undefined => {
  const value = span.attributes.find(a => a.key === key)?.value
  return value?.stringValue ?? value?.intValue
}

describe('@prunellejs/otel sends each request as a trace whose spans are its phases (#341)', () => {
  it('exports a server span and one child per phase, continuing the trace a traceparent names, on shutdown', async () => {
    const sink = collector()
    const app = await createServer({ root: await builtApp(), plugins: [otel({ endpoint: `${sink.endpoint}/`, serviceName: 'shop', headers: { authorization: 'Bearer k' } })] })
    const sent = spyOn(globalThis, 'fetch')
    try {
      const res = await app.handle(new Request('http://localhost/admin?q=secret', { headers: { traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01' } }))
      await res.text()
      expect(sink.received).toHaveLength(0)
      await app.dispose?.()
      expect(sink.received).toHaveLength(1)
      expect(sent.mock.calls.map(call => String(call[0]))).toEqual([`${sink.endpoint}/v1/traces`])
      const [received] = sink.received
      expect(received!.headers.get('authorization')).toBe('Bearer k')
      expect(received!.body.resourceSpans[0]!.resource.attributes).toEqual([{ key: 'service.name', value: { stringValue: 'shop' } }])
      const [server, ...phases] = spansIn(sink.received)
      expect(server!.traceId).toBe('0af7651916cd43dd8448eb211c80319c')
      expect(server!.parentSpanId).toBe('b7ad6b7169203331')
      expect(server!.kind).toBe(2)
      expect(server!.name).toBe('GET')
      expect(server!.status).toBeUndefined()
      expect(attr(server!, 'url.path')).toBeUndefined()
      expect(attr(server!, 'http.response.status_code')).toBe('200')
      expect(attr(server!, 'prunelle.request_id')).toBe(res.headers.get('x-request-id')!)
      expect(phases.map(p => p.name)).toEqual(['middleware', 'load', 'render'])
      for (const phase of phases) {
        expect(phase.traceId).toBe(server!.traceId)
        expect(phase.parentSpanId).toBe(server!.spanId)
        expect(phase.kind).toBe(1)
        expect(BigInt(phase.startTimeUnixNano)).toBeGreaterThanOrEqual(BigInt(server!.startTimeUnixNano))
      }
      expect(BigInt(phases[1]!.endTimeUnixNano) - BigInt(phases[1]!.startTimeUnixNano)).toBeGreaterThan(500_000n)
    }
    finally {
      sent.mockRestore()
      sink.stop()
    }
  })

  it('names the route template a page or a plugin route answered, never the token in the path (#428)', async () => {
    const sink = collector()
    const hook = definePlugin({ name: 'hook', server(api) { api.route('GET', '/hook/:id', () => new Response('ok')) } })
    const app = await createServer({ root: await builtApp(), plugins: [otel({ endpoint: sink.endpoint }), hook] })
    try {
      for (const path of ['/reset/SECRET1', '/hook/SECRET2', '/nowhere/SECRET3'])
        await (await app.handle(new Request(`http://localhost${path}`))).text()
      await app.dispose?.()
      const servers = spansIn(sink.received).filter(span => span.kind === 2)
      expect(servers.map(span => attr(span, 'http.route'))).toEqual(['/reset/:token', '/hook/:id', undefined])
      expect(JSON.stringify(sink.received.map(r => r.body))).not.toContain('SECRET')
    }
    finally {
      sink.stop()
    }
  })

  it('marks a 5xx as an error, starts a new trace without traceparent, and sends nothing for an unsampled one', async () => {
    const sink = collector()
    const app = await createServer({ root: await builtApp(), plugins: [otel({ endpoint: sink.endpoint })] })
    const error = spyOn(console, 'error').mockImplementation(() => {})
    try {
      await (await app.handle(new Request('http://localhost/boom'))).text()
      await (await app.handle(new Request('http://localhost/admin', { headers: { traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-00' } }))).text()
      await app.dispose?.()
      const spans = spansIn(sink.received)
      expect(spans).toHaveLength(1)
      expect(spans[0]!.status).toEqual({ code: 2 })
      expect(attr(spans[0]!, 'http.response.status_code')).toBe('500')
      expect(spans[0]!.parentSpanId).toBeUndefined()
      expect(spans[0]!.traceId).toMatch(/^[\da-f]{32}$/)
    }
    finally {
      error.mockRestore()
      sink.stop()
    }
  })

  it('sends a full batch without waiting for the interval, and says when the collector refuses it', async () => {
    const sink = collector(503)
    const app = await createServer({ root: await builtApp(), plugins: [otel({ endpoint: sink.endpoint, interval: 60_000 })] })
    const error = spyOn(console, 'error').mockImplementation(() => {})
    try {
      for (let i = 0; i < 128; i++)
        await (await app.handle(new Request('http://localhost/admin'))).text()
      // The refusal is logged once the 503 is read, a moment after the collector got the batch: wait for both, as a loaded machine stretches that moment (#512).
      await until(() => sink.received.length > 0 && error.mock.calls.length > 0)
      expect(spansIn(sink.received.slice(0, 1))).toHaveLength(512)
      expect(String(error.mock.calls[0]?.[0])).toContain('answered 503 to 512 spans')
    }
    finally {
      await app.dispose?.()
      error.mockRestore()
      sink.stop()
    }
  })

  it('gzips each batch and retries a refused one a bounded number of times, warning once when it drops it (#433)', async () => {
    const flaky = collector([503, 200])
    const down = collector(503)
    const error = spyOn(console, 'error').mockImplementation(() => {})
    try {
      for (const [sink, tries] of [[flaky, 2], [down, 3]] as const) {
        const app = await createServer({ root: await builtApp(), plugins: [otel({ endpoint: sink.endpoint })] })
        await (await app.handle(new Request('http://localhost/plain'))).text()
        await app.dispose?.()
        expect(sink.received).toHaveLength(tries)
        expect(sink.received[0]!.headers.get('content-encoding')).toBe('gzip')
      }
      expect(error.mock.calls).toHaveLength(1)
      expect(String(error.mock.calls[0]?.[0])).toContain('answered 503 to 2 spans')
    }
    finally {
      error.mockRestore()
      flaky.stop()
      down.stop()
    }
  })

  it('does not retry a batch the collector refuses as malformed', async () => {
    const sink = collector(400)
    const error = spyOn(console, 'error').mockImplementation(() => {})
    try {
      const app = await createServer({ root: await builtApp(), plugins: [otel({ endpoint: sink.endpoint })] })
      await (await app.handle(new Request('http://localhost/plain'))).text()
      await app.dispose?.()
      expect(sink.received).toHaveLength(1)
      expect(error.mock.calls).toHaveLength(1)
    }
    finally {
      error.mockRestore()
      sink.stop()
    }
  })

  it('keeps at most 8192 spans waiting for a collector that does not answer, and says how many it dropped', async () => {
    const sink = collector(200, true)
    const app = await createServer({ root: await builtApp(), plugins: [otel({ endpoint: sink.endpoint, interval: 60_000 })] })
    const error = spyOn(console, 'error').mockImplementation(() => {})
    try {
      for (let i = 0; i < 4400; i++)
        await (await app.handle(new Request('http://localhost/plain'))).text()
      sink.stop()
      await app.dispose?.()
      const messages = error.mock.calls.map(call => String(call[0]))
      expect(messages).toContain('@prunellejs/otel: 96 spans were dropped while 8192 waited for the collector.')
    }
    finally {
      error.mockRestore()
      sink.stop()
    }
  })

  it('gives up on a collector that does not answer within about 2 s of shutdown, so a signal handler is not outlasted', async () => {
    const sink = collector(200, true)
    const app = await createServer({ root: await builtApp(), plugins: [otel({ endpoint: sink.endpoint, interval: 60_000, shutdownFlushMs: 120 })] })
    const error = spyOn(console, 'error').mockImplementation(() => {})
    try {
      for (let i = 0; i < 10; i++)
        await (await app.handle(new Request('http://localhost/admin'))).text()
      const started = performance.now()
      await app.dispose?.()
      expect(performance.now() - started).toBeLessThan(1000)
      expect(error.mock.calls.map(call => String(call[0])).some(message => message.includes('did not take'))).toBe(true)
    }
    finally {
      error.mockRestore()
      sink.stop()
    }
  }, 20_000)

  it('names OTEL_EXPORTER_OTLP_HEADERS when it holds a bad percent escape', async () => {
    const before = process.env.OTEL_EXPORTER_OTLP_HEADERS
    process.env.OTEL_EXPORTER_OTLP_HEADERS = 'x-key=%E0%A4%A'
    try {
      await expect(createServer({ root: await builtApp(), plugins: [otel({ endpoint: 'http://127.0.0.1:1' })] })).rejects.toThrow(/^prunelle: @prunellejs\/otel OTEL_EXPORTER_OTLP_HEADERS .*percent/)
    }
    finally {
      if (before === undefined)
        delete process.env.OTEL_EXPORTER_OTLP_HEADERS
      else
        process.env.OTEL_EXPORTER_OTLP_HEADERS = before
    }
  })

  it('takes its collector, headers and service name from the OTEL_ variables', async () => {
    const sink = collector()
    const keys = ['OTEL_EXPORTER_OTLP_ENDPOINT', 'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT', 'OTEL_EXPORTER_OTLP_HEADERS', 'OTEL_SERVICE_NAME'] as const
    const before = keys.map(key => process.env[key])
    const sent = spyOn(globalThis, 'fetch')
    const exportOnce = async (): Promise<void> => {
      const app = await createServer({ root: await builtApp(), plugins: [otel()] })
      await (await app.handle(new Request('http://localhost/plain'))).text()
      await app.dispose?.()
    }
    try {
      process.env.OTEL_EXPORTER_OTLP_ENDPOINT = `${sink.endpoint}/`
      process.env.OTEL_EXPORTER_OTLP_HEADERS = 'x-api-key=a%20b, x-team = web'
      process.env.OTEL_SERVICE_NAME = 'shop'
      await exportOnce()
      process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT = `${sink.endpoint}/custom`
      await exportOnce()
      expect(sent.mock.calls.map(call => String(call[0]))).toEqual([`${sink.endpoint}/v1/traces`, `${sink.endpoint}/custom`])
      expect(sink.received[0]!.headers.get('x-api-key')).toBe('a b')
      expect(sink.received[0]!.headers.get('x-team')).toBe('web')
      expect(sink.received[0]!.body.resourceSpans[0]!.resource.attributes[0]!.value.stringValue).toBe('shop')
    }
    finally {
      sent.mockRestore()
      sink.stop()
      keys.forEach((key, i) => {
        if (before[i] === undefined)
          delete process.env[key]
        else
          process.env[key] = before[i]
      })
    }
  })

  it('exports the route template, never the raw path unless rawPath is set, so a token in a path stays out (#428)', () => {
    const record = (path: string, route?: string) => ({ request: new Request(`http://localhost${path}?token=abc`), requestId: undefined, status: 200, start: 0, duration: 1, phases: [], ...(route === undefined ? {} : { route }) })
    const exported = (path: string, route?: string, rawPath?: boolean) => JSON.stringify(spansOf(record(path, route), { rawPath })[0]!.attributes)
    for (const [path, route] of [['/reset/SECRETTOKEN', '/reset/:token'], ['/files/a/SECRETTOKEN', '/files/*'], ['/about', '/about']] as const) {
      const out = exported(path, route)
      expect(out).toContain(`"http.route","value":{"stringValue":"${route}"}`)
      expect(out).not.toContain('url.path')
      expect(out).not.toContain('SECRETTOKEN')
      expect(out).not.toContain('abc')
    }
    const unmatched = exported('/nothing/SECRETTOKEN')
    expect(unmatched).not.toContain('SECRETTOKEN')
    expect(unmatched).not.toContain('http.route')
    expect(exported('/reset/SECRETTOKEN', '/reset/:token', true)).toContain('"url.path","value":{"stringValue":"/reset/SECRETTOKEN"}')
  })

  it('reads a W3C traceparent and refuses a malformed or all-zero one', () => {
    expect(parseTraceparent('00-0AF7651916CD43DD8448EB211C80319C-B7AD6B7169203331-03')).toEqual({ traceId: '0af7651916cd43dd8448eb211c80319c', parentSpanId: 'b7ad6b7169203331', sampled: true })
    expect(parseTraceparent('00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-02')?.sampled).toBe(false)
    expect(parseTraceparent('00-00000000000000000000000000000000-b7ad6b7169203331-01')).toBeUndefined()
    expect(parseTraceparent('00-0af7651916cd43dd8448eb211c80319c-0000000000000000-01')).toBeUndefined()
    expect(parseTraceparent('ff-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01')).toBeUndefined()
    expect(parseTraceparent('00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01-extra')).toBeUndefined()
    expect(parseTraceparent(null)).toBeUndefined()
  })

  it('continues a trace of a later traceparent version and keeps its tracestate (#433)', () => {
    expect(parseTraceparent('01-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01')).toEqual({ traceId: '0af7651916cd43dd8448eb211c80319c', parentSpanId: 'b7ad6b7169203331', sampled: true })
    expect(parseTraceparent('fe-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01-more')?.traceId).toBe('0af7651916cd43dd8448eb211c80319c')
    const record = { request: new Request('http://localhost/x', { headers: { traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01', tracestate: 'vendor=a,other=b' } }), requestId: undefined, status: 200, start: 0, duration: 1, phases: [{ name: 'render' as const, start: 0, duration: 1 }] }
    expect(spansOf(record).map(span => span.traceState)).toEqual(['vendor=a,other=b', 'vendor=a,other=b'])
    expect(spansOf({ ...record, request: new Request('http://localhost/x') })[0]!.traceState).toBeUndefined()
  })

  it('records an exception event on a 5xx span (#433)', () => {
    const record = { request: new Request('http://localhost/x'), requestId: undefined, status: 502, start: 0, duration: 1, phases: [] }
    const [span] = spansOf(record)
    expect(span!.events).toEqual([expect.objectContaining({ name: 'exception', attributes: expect.arrayContaining([{ key: 'exception.type', value: { stringValue: 'HTTP 502' } }]) })])
    expect(spansOf({ ...record, status: 404 })[0]!.events).toBeUndefined()
  })

  it('reports a missing collector in prunelle check and production, naming the variable to set', async () => {
    const before = process.env.OTEL_EXPORTER_OTLP_ENDPOINT
    delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT
    try {
      const unmet = await otel().requires!({} as never)
      expect(unmet).toEqual([expect.stringContaining('set `OTEL_EXPORTER_OTLP_ENDPOINT`')])
      process.env.OTEL_EXPORTER_OTLP_ENDPOINT = 'http://collector:4318'
      expect(await otel().requires!({} as never)).toEqual([])
    }
    finally {
      if (before === undefined)
        delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT
      else
        process.env.OTEL_EXPORTER_OTLP_ENDPOINT = before
    }
  })
})
