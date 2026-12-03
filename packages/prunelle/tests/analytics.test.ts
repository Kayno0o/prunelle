// Tests for @prunellejs/analytics (#11):
// - Server-side page view forwarding for Plausible, Umami, Matomo, and custom providers with 0 B client JS
// - Daily-rotating SHA-256 visitor ID (same day = same hash, next day = different hash, no Set-Cookie, IP opt-in only)
// - First-party CSRF-protected custom events endpoint + trackEvent() client helper respecting ctx.consent
// - Optional Web Vitals (<1.5 KB script emitted ONLY when enabled, 0 B when omitted)
// - rgpd/third-party-url stays silent in checkProject()

import { afterAll, describe, expect, spyOn, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const PRUNELLE_PKG_DIR = join(import.meta.dir, '..')
const ANALYTICS_PKG_DIR = join(import.meta.dir, '../../plugin-analytics')

function linkAnalyticsPackages(dir: string): void {
  mkdirSync(join(dir, 'node_modules/@prunellejs'), { recursive: true })
  symlinkSync(PRUNELLE_PKG_DIR, join(dir, 'node_modules/prunelle'), 'dir')
  symlinkSync(ANALYTICS_PKG_DIR, join(dir, 'node_modules/@prunellejs/analytics'), 'dir')
}

const EXEC_SCRIPT_RE = /<script\b(?![^>]*type="speculationrules")/i
import {
  analytics,
  buildWebVitalsScript,
  coarseUserAgent,
  computeVisitorId,
  custom,
  isBotUserAgent,
  matomo,
  plausible,
  umami,
} from '@prunellejs/analytics'
import type { AnalyticsEvent, AnalyticsPageview, WebVitalMetric } from '@prunellejs/analytics'
import { trackEvent } from '@prunellejs/analytics/client'
import { checkProject } from '../src/cli/check'
import { testApp } from '../src/test/index'

const tempDirs: string[] = []
function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterAll(() => {
  for (const d of tempDirs)
    rmSync(d, { recursive: true, force: true })
})

interface RecordedFetch {
  url: string
  method: string
  headers: Record<string, string>
  body: string
}

function mockFetchTransport(): { calls: RecordedFetch[], fetch: (input: string | URL | Request, init?: RequestInit) => Promise<Response> } {
  const calls: RecordedFetch[] = []
  return {
    calls,
    async fetch(input, init) {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      const headers: Record<string, string> = {}
      const raw = new Headers(init?.headers)
      raw.forEach((v, k) => {
        headers[k.toLowerCase()] = v
      })
      calls.push({
        url,
        method: init?.method ?? 'GET',
        headers,
        body: typeof init?.body === 'string' ? init.body : '',
      })
      return new Response('ok', { status: 202 })
    },
  }
}

function makeBasicApp(prefix: string): string {
  const dir = makeTemp(prefix)
  mkdirSync(join(dir, 'src/routes'), { recursive: true })
  writeFileSync(join(dir, 'src/routes/index.tsx'), `
export default function Home() {
  return <main><h1>Home</h1></main>
}
`)
  writeFileSync(join(dir, 'src/routes/about.tsx'), `
export const prerender = true
export default function About() {
  return <main><h1>About</h1></main>
}
`)
  writeFileSync(join(dir, 'src/routes/api.ts'), `
export function GET() {
  return Response.json({ ok: true })
}
export function POST() {
  return new Response('<p>posted</p>', { headers: { 'content-type': 'text/html; charset=utf-8' } })
}
`)
  return dir
}

describe('@prunellejs/analytics server-side page views & providers (#11)', () => {
  test('Plausible forwards dynamic and prerendered page views with 0 B client JS and skips non-page requests', async () => {
    const dir = makeBasicApp('prunelle-analytics-plausible-')
    const transport = mockFetchTransport()
    const plugin = analytics({
      provider: plausible({
        domain: 'example.com',
        host: 'https://stats.example.com',
        fetch: transport.fetch,
      }),
      secret: 'test-secret-plausible',
    })

    const app = await testApp({
      root: dir,
      site: 'https://example.com',
      plugins: [plugin],
    })

    // 0 B of JS emitted for page views: no runtime script, no clientEntry, no vitals asset
    expect(plugin.clientEntry).toBeUndefined()
    expect(app.manifest!.runtimeScript).toBeUndefined()
    expect(app.manifest!.assets.filter(a => a.endsWith('.js'))).toEqual([])

    const homeRes = await app.get('/', {
      'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) Gecko/20100101 Firefox/128.0',
      'referer': 'https://search.example/q',
    })
    expect(homeRes.status).toBe(200)
    expect(homeRes.headers.get('set-cookie')).toBeNull()
    const homeHtml = await homeRes.text()
    expect(homeHtml).not.toMatch(EXEC_SCRIPT_RE)

    // Prerendered page is ALSO counted via scope: 'all'
    const aboutRes = await app.get('/about', {
      'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) Gecko/20100101 Firefox/128.0',
    })
    expect(aboutRes.status).toBe(200)
    expect(aboutRes.headers.get('set-cookie')).toBeNull()
    expect(await aboutRes.text()).not.toMatch(EXEC_SCRIPT_RE)

    // Exclusions: non-GET, non-HTML JSON, 404, bot UAs, prefetch headers
    await app.post('/api', {})
    await app.get('/api')
    await app.get('/does-not-exist')
    await app.get('/', { 'user-agent': 'Googlebot/2.1 (+http://www.google.com/bot.html)' })
    await app.get('/', { 'user-agent': 'curl/8.7.1' })
    await app.get('/', { 'sec-purpose': 'prefetch' })
    await app.get('/', { 'purpose': 'prefetch' })
    await app.get('/', { 'x-moz': 'prefetch' })

    expect(transport.calls).toHaveLength(2)

    const first = transport.calls[0]!
    expect(first.url).toBe('https://stats.example.com/api/event')
    expect(first.method).toBe('POST')
    expect(first.headers['x-forwarded-for']).toBeUndefined()
    expect(first.headers['x-visitor-id']).toMatch(/^[0-9a-f]{64}$/)
    expect(JSON.parse(first.body)).toEqual({
      name: 'pageview',
      url: 'https://example.com/',
      domain: 'example.com',
      referrer: 'https://search.example/q',
    })

    const second = transport.calls[1]!
    expect(JSON.parse(second.body)).toEqual({
      name: 'pageview',
      url: 'https://example.com/about',
      domain: 'example.com',
      referrer: null,
    })

    await app.app.dispose?.()
  })

  test('#321 Plausible without an IP tells two visitors with the same coarse user agent apart', async () => {
    const transport = mockFetchTransport()
    const provider = plausible({ domain: 'example.com', host: 'https://stats.example.com', fetch: transport.fetch })
    const base = { url: 'https://example.com/', hostname: 'example.com', path: '/', status: 200, timestamp: new Date(), userAgent: 'Mozilla/5.0 Firefox/128.0' }
    await provider.sendPageview({ ...base, visitorId: 'a'.repeat(64) })
    await provider.sendPageview({ ...base, visitorId: 'b'.repeat(64) })
    await provider.sendPageview({ ...base, visitorId: 'a'.repeat(64) })
    await provider.sendPageview({ ...base, visitorId: 'c'.repeat(64), ip: '203.0.113.9' })
    const agents = transport.calls.map(c => c.headers['user-agent'])
    expect(agents[0]).not.toBe(agents[1])
    expect(agents[0]).toBe(agents[2])
    expect(agents[0]).toStartWith('Mozilla/5.0 Firefox/128.0')
    expect(agents[0]).not.toContain('a'.repeat(64))
    expect(transport.calls[0]!.headers['x-forwarded-for']).toBeUndefined()
    // With the IP sent, Plausible already tells visitors apart: the user agent stays as it was.
    expect(agents[3]).toBe('Mozilla/5.0 Firefox/128.0')
  })

  test('Umami forwards page views and custom events without raw IP by default', async () => {
    const dir = makeBasicApp('prunelle-analytics-umami-')
    const transport = mockFetchTransport()
    const app = await testApp({
      root: dir,
      site: 'https://example.com',
      plugins: [
        analytics({
          provider: umami({ requiresConsent: false,
            websiteId: 'site-uuid-123',
            host: 'https://umami.example.com/',
            fetch: transport.fetch,
          }),
          secret: 'test-secret-umami',
          eventProps: ['tier', 'seats'],
        }),
      ],
    })

    expect(app.manifest!.runtimeScript).toBeUndefined()

    const res = await app.get('/', {
      'user-agent': 'Mozilla/5.0 Firefox/128.0',
      'accept-language': 'fr-FR,fr;q=0.9,en;q=0.8',
    })
    expect(res.status).toBe(200)
    expect(res.headers.get('set-cookie')).toBeNull()

    const evRes = await app.post('/_pru/analytics/event', {
      name: 'cta_click',
      url: 'https://example.com/pricing',
      props: { tier: 'pro', seats: 5 },
    })
    expect(evRes.status).toBe(202)
    expect(evRes.headers.get('set-cookie')).toBeNull()

    expect(transport.calls).toHaveLength(2)
    const pvCall = transport.calls[0]!
    expect(pvCall.url).toBe('https://umami.example.com/api/send')
    expect(pvCall.headers['x-forwarded-for']).toBeUndefined()
    const pvBody = JSON.parse(pvCall.body) as { type: string, payload: Record<string, unknown> }
    expect(pvBody.type).toBe('event')
    expect(pvBody.payload.website).toBe('site-uuid-123')
    expect(pvBody.payload.hostname).toBe('example.com')
    expect(pvBody.payload.url).toBe('https://example.com/')
    expect(pvBody.payload.language).toBe('fr-FR')
    expect(pvBody.payload.id).toMatch(/^[0-9a-f]{64}$/)

    const evCall = transport.calls[1]!
    const evBody = JSON.parse(evCall.body) as { type: string, payload: Record<string, unknown> }
    expect(evBody.payload.name).toBe('cta_click')
    expect(evBody.payload.url).toBe('https://example.com/pricing')
    expect(evBody.payload.data).toEqual({ tier: 'pro', seats: 5 })

    await app.app.dispose?.()
  })

  test('Matomo forwards form-encoded hits with 16-hex _id and never sends cip unless sendIp: true', async () => {
    const dir = makeBasicApp('prunelle-analytics-matomo-')
    const transport = mockFetchTransport()
    const app = await testApp({
      root: dir,
      site: 'https://example.com',
      plugins: [
        analytics({
          provider: matomo({ requiresConsent: false,
            url: 'https://matomo.example.com',
            siteId: 42,
            tokenAuth: 'tok-secret',
            fetch: transport.fetch,
          }),
          secret: 'test-secret-matomo',
        }),
      ],
    })

    const res = await app.app.handle(
      new Request('http://localhost/about', { headers: { 'user-agent': 'Mozilla/5.0 Safari/605.1' } }),
      '203.0.113.10',
    )
    expect(res.status).toBe(200)
    expect(res.headers.get('set-cookie')).toBeNull()

    expect(transport.calls).toHaveLength(1)
    const call = transport.calls[0]!
    expect(call.url).toBe('https://matomo.example.com/matomo.php')
    expect(call.headers['content-type']).toBe('application/x-www-form-urlencoded')
    expect(call.headers['x-forwarded-for']).toBeUndefined()

    const params = new URLSearchParams(call.body)
    expect(params.get('idsite')).toBe('42')
    expect(params.get('rec')).toBe('1')
    expect(params.get('send_image')).toBe('0')
    expect(params.get('url')).toBe('https://example.com/about')
    expect(params.get('action_name')).toBe('/about')
    expect(params.get('_id')).toMatch(/^[0-9a-f]{16}$/)
    expect(params.get('cip')).toBeNull()
    expect(params.get('token_auth')).toBeNull()

    await app.app.dispose?.()
  })
})

describe('@prunellejs/analytics daily-rotating visitor hash & IP privacy (#11)', () => {
  test('computeVisitorId stays identical within a UTC day and rotates on the next day', () => {
    const day1a = computeVisitorId({
      date: '2026-05-01',
      secret: 'salt-1',
      ip: '198.51.100.7',
      userAgent: 'Mozilla/5.0',
      hostname: 'example.com',
    })
    const day1b = computeVisitorId({
      date: '2026-05-01',
      secret: 'salt-1',
      ip: '198.51.100.7',
      userAgent: 'Mozilla/5.0',
      hostname: 'example.com',
    })
    const day2 = computeVisitorId({
      date: '2026-05-02',
      secret: 'salt-1',
      ip: '198.51.100.7',
      userAgent: 'Mozilla/5.0',
      hostname: 'example.com',
    })
    const otherIp = computeVisitorId({
      date: '2026-05-01',
      secret: 'salt-1',
      ip: '198.51.100.8',
      userAgent: 'Mozilla/5.0',
      hostname: 'example.com',
    })

    expect(day1a).toMatch(/^[0-9a-f]{64}$/)
    expect(day1a).toBe(day1b)
    expect(day1a).not.toBe(day2)
    expect(day1a).not.toBe(otherIp)
  })

  test('server-side visitorId rotates across UTC midnight, emits no cookies, and gates raw IP behind sendIp: true', async () => {
    const dir = makeBasicApp('prunelle-analytics-rotation-')
    const pageviews: AnalyticsPageview[] = []
    let currentTime = new Date('2026-05-01T23:55:00Z')

    const app = await testApp({
      root: dir,
      site: 'https://example.com',
      plugins: [
        analytics({
          provider: custom({ requiresConsent: false,
            sendPageview(pv) {
              pageviews.push(pv)
            },
          }),
          secret: 'fixed-test-secret',
          now: () => currentTime,
        }),
      ],
    })

    const hit = async (path: string) => {
      const res = await app.app.handle(
        new Request(`http://localhost${path}`, { headers: { 'user-agent': 'Mozilla/5.0' } }),
        '203.0.113.42',
      )
      expect(res.headers.get('set-cookie')).toBeNull()
      return res
    }

    await hit('/')
    await hit('/about')

    // Advance past UTC midnight
    currentTime = new Date('2026-05-02T00:05:00Z')
    await hit('/')

    expect(pageviews).toHaveLength(3)
    expect(pageviews[0]!.visitorId).toBe(pageviews[1]!.visitorId)
    expect(pageviews[0]!.visitorId).not.toBe(pageviews[2]!.visitorId)
    // IP is NEVER forwarded by default
    expect(pageviews[0]!.ip).toBeUndefined()
    expect(pageviews[1]!.ip).toBeUndefined()
    expect(pageviews[2]!.ip).toBeUndefined()

    await app.app.dispose?.()
  })

  test('sendIp: true forwards client IP and automatically requires consent', async () => {
    const dir = makeBasicApp('prunelle-analytics-sendip-')
    const transport = mockFetchTransport()
    const app = await testApp({
      root: dir,
      site: 'https://example.com',
      consent: { categories: ['analytics'] },
      plugins: [
        analytics({
          provider: matomo({ requiresConsent: false,
            url: 'https://matomo.example.com',
            siteId: 7,
            tokenAuth: 'matomo-token',
            fetch: transport.fetch,
          }),
          sendIp: true,
        }),
      ],
    })

    // Without consent, sendIp: true automatically blocks forwarding
    const before = await app.app.handle(
      new Request('http://localhost/', { headers: { 'user-agent': 'Mozilla/5.0' } }),
      '203.0.113.99',
    )
    expect(before.status).toBe(200)
    expect(transport.calls).toHaveLength(0)

    // Grant analytics consent via Prunelle's built-in consent endpoint
    const consentRes = await app.post('/_pru/consent', { categories: ['analytics'] })
    expect(consentRes.status).toBe(200)
    const consentCookie = `pru_consent=${encodeURIComponent(app.cookies.get('pru_consent')!)}`

    const after = await app.app.handle(
      new Request('http://localhost/', {
        headers: { 'user-agent': 'Mozilla/5.0', 'cookie': consentCookie },
      }),
      '203.0.113.99',
    )
    expect(after.status).toBe(200)
    expect(transport.calls).toHaveLength(1)
    expect(transport.calls[0]!.headers['x-forwarded-for']).toBe('203.0.113.99')
    const params = new URLSearchParams(transport.calls[0]!.body)
    expect(params.get('cip')).toBe('203.0.113.99')
    expect(params.get('token_auth')).toBe('matomo-token')

    await app.app.dispose?.()
  })
})

describe('@prunellejs/analytics first-party events & consent (#11)', () => {
  test('event endpoint respects ctx.consent, enforces CSRF, validates payloads, and forwards after consent', async () => {
    const dir = makeBasicApp('prunelle-analytics-events-')
    const events: AnalyticsEvent[] = []
    const app = await testApp({
      root: dir,
      site: 'https://example.com',
      consent: { categories: ['analytics'] },
      plugins: [
        analytics({
          provider: custom({
            requiresConsent: true,
            sendPageview() {},
            sendEvent(ev) {
              events.push(ev)
            },
          }),
          eventProps: ['plan', 'annual'],
        }),
      ],
    })

    // Cross-origin POST rejected by CSRF guard
    const csrfRes = await app.fetch(new Request('http://localhost/_pru/analytics/event', {
      method: 'POST',
      headers: { 'origin': 'https://evil.example', 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'signup' }),
    }))
    expect(csrfRes.status).toBe(403)

    // Malformed payload rejected with 400
    const badRes = await app.post('/_pru/analytics/event', { name: '' })
    expect(badRes.status).toBe(400)

    // Without consent: dropped silently with 204, nothing forwarded
    const dropped = await app.post('/_pru/analytics/event', {
      name: 'signup',
      props: { plan: 'pro' },
    })
    expect(dropped.status).toBe(204)
    expect(dropped.headers.get('set-cookie')).toBeNull()
    expect(events).toHaveLength(0)

    // Grant analytics consent -> subsequent events are forwarded with 202
    const grant = await app.post('/_pru/consent', { categories: ['analytics'] })
    expect(grant.status).toBe(200)

    const accepted = await app.post('/_pru/analytics/event', {
      name: 'signup',
      url: 'https://example.com/signup',
      props: { plan: 'pro', annual: true },
    })
    expect(accepted.status).toBe(202)
    expect(events).toHaveLength(1)
    expect(events[0]!.name).toBe('signup')
    expect(events[0]!.path).toBe('/signup')
    expect(events[0]!.props).toEqual({ plan: 'pro', annual: true })
    expect(events[0]!.ip).toBeUndefined()

    await app.app.dispose?.()
  })

  test('trackEvent() browser helper posts to first-party endpoint via fetch and sendBeacon', async () => {
    const origWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
    const origLocation = Object.getOwnPropertyDescriptor(globalThis, 'location')
    const origNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
    const origFetch = globalThis.fetch
    const sentFetch: { url: string, init?: RequestInit | undefined }[] = []
    const sentBeacons: { url: string, payload: string }[] = []
    const restoreProp = (key: 'window' | 'location' | 'navigator', desc: PropertyDescriptor | undefined): void => {
      if (desc !== undefined)
        Object.defineProperty(globalThis, key, desc)
      else
        Reflect.deleteProperty(globalThis, key)
    }

    try {
      Object.defineProperty(globalThis, 'window', { value: {}, writable: true, configurable: true })
      Object.defineProperty(globalThis, 'location', { value: { href: 'https://example.com/docs' }, writable: true, configurable: true })
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        sentFetch.push({ url: String(input), init })
        return new Response(null, { status: 202 })
      }) as typeof fetch

      const okFetch = await trackEvent('docs_copy', { lang: 'ts' })
      expect(okFetch).toBe(true)
      expect(sentFetch).toHaveLength(1)
      expect(sentFetch[0]!.url).toBe('/_pru/analytics/event')
      expect(sentFetch[0]!.init?.method).toBe('POST')
      expect(sentFetch[0]!.init?.keepalive).toBe(true)
      expect(JSON.parse(String(sentFetch[0]!.init?.body))).toEqual({
        name: 'docs_copy',
        url: 'https://example.com/docs',
        props: { lang: 'ts' },
      })

      Object.defineProperty(globalThis, 'navigator', {
        value: {
          sendBeacon(url: string, data?: BodyInit | null) {
            sentBeacons.push({ url, payload: data instanceof Blob ? 'blob' : String(data) })
            return true
          },
        },
        writable: true,
        configurable: true,
      })

      const okBeacon = await trackEvent('outbound', undefined, { beacon: true, endpoint: '/_pru/custom-ev' })
      expect(okBeacon).toBe(true)
      expect(sentBeacons).toEqual([{ url: '/_pru/custom-ev', payload: 'blob' }])

      // A beacon the browser refuses (over its queue quota) goes by fetch keepalive (#129)
      Object.defineProperty(globalThis, 'navigator', { value: { sendBeacon: () => false }, writable: true, configurable: true })
      sentFetch.length = 0
      expect(await trackEvent('outbound', undefined, { beacon: true, endpoint: '/_pru/custom-ev' })).toBe(true)
      expect(sentFetch.map(s => [s.url, s.init?.keepalive])).toEqual([['/_pru/custom-ev', true]])
    }
    finally {
      restoreProp('window', origWindow)
      restoreProp('location', origLocation)
      globalThis.fetch = origFetch
      restoreProp('navigator', origNavigator)
    }
  })
})

describe('@prunellejs/analytics optional Web Vitals (#11)', () => {
  test('emits 0 B of JS and mounts no vitals endpoint when webVitals is omitted', async () => {
    const dir = makeBasicApp('prunelle-analytics-novitals-')
    const app = await testApp({
      root: dir,
      plugins: [
        analytics({
          provider: custom({ requiresConsent: false, sendPageview() {} }),
        }),
      ],
    })

    expect(app.manifest!.assets.filter(a => a.includes('vitals'))).toEqual([])
    expect(app.manifest!.headTags ?? []).toEqual([])
    const html = await (await app.get('/')).text()
    expect(html).not.toMatch(EXEC_SCRIPT_RE)

    const vitalsRes = await app.post('/_pru/analytics/vitals', { name: 'LCP', value: 1200 })
    expect(vitalsRes.status).toBe(404)

    await app.app.dispose?.()
  })

  test('emits <1.5 KB standalone script via emitAsset + addHead and handles vitals beacons when enabled', async () => {
    const script = buildWebVitalsScript('/_pru/analytics/vitals')
    expect(Buffer.byteLength(script, 'utf8')).toBeLessThan(1500)
    // Verify valid JS syntax
    expect(() => new Function(script)).not.toThrow()

    const dir = makeBasicApp('prunelle-analytics-vitals-')
    const received: WebVitalMetric[] = []
    const app = await testApp({
      root: dir,
      plugins: [
        analytics({
          provider: custom({ requiresConsent: false, sendPageview() {} }),
          webVitals: {
            onVital(vital) {
              received.push(vital)
            },
          },
        }),
      ],
    })

    const vitalsAssets = app.manifest!.assets.filter(a => a.startsWith('analytics-vitals-') && a.endsWith('.js'))
    expect(vitalsAssets).toHaveLength(1)

    const html = await (await app.get('/')).text()
    const expectedSrc = `/_pru/${vitalsAssets[0]}`
    expect(html).toContain(`<script defer src="${expectedSrc}"></script>`)

    // Served as a first-party JS asset under /_pru/
    const assetRes = await app.get(expectedSrc)
    expect(assetRes.status).toBe(200)
    const assetText = await assetRes.text()
    expect(Buffer.byteLength(assetText, 'utf8')).toBeLessThan(1500)
    expect(assetText).toContain('largest-contentful-paint')
    expect(assetText).toContain('layout-shift')
    expect(assetText).toContain('sendBeacon')

    // CSRF protection on vitals endpoint
    const csrfRes = await app.fetch(new Request('http://localhost/_pru/analytics/vitals', {
      method: 'POST',
      headers: { 'origin': 'https://evil.example', 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'LCP', value: 1800, path: '/' }),
    }))
    expect(csrfRes.status).toBe(403)

    // Invalid vital rejected
    const badRes = await app.post('/_pru/analytics/vitals', { name: 'UNKNOWN', value: 10 })
    expect(badRes.status).toBe(400)

    // Valid vital accepted and rated
    const okRes = await app.post('/_pru/analytics/vitals', { name: 'LCP', value: 1850, path: '/about' })
    expect(okRes.status).toBe(202)
    expect(received).toEqual([
      { name: 'LCP', value: 1850, rating: 'good', path: '/about' },
    ])

    // One beacon carries a page view's metrics; the entries that fail validation are dropped (#129)
    received.length = 0
    const batchRes = await app.post('/_pru/analytics/vitals', [{ name: 'CLS', value: 0.3, path: '/a' }, { name: 'UNKNOWN', value: 1 }, { name: 'FCP', value: 900, path: '/a' }])
    expect(batchRes.status).toBe(202)
    expect(received).toEqual([
      { name: 'CLS', value: 0.3, rating: 'poor', path: '/a' },
      { name: 'FCP', value: 900, rating: 'good', path: '/a' },
    ])
    expect((await app.post('/_pru/analytics/vitals', [{ name: 'UNKNOWN', value: 1 }])).status).toBe(400)
    expect(() => analytics({ provider: custom({ requiresConsent: false, sendPageview() {} }), webVitals: { sampleRate: 0 } })).toThrow('prunelle: @prunellejs/analytics webVitals.sampleRate must be above 0 and at most 1, got 0')
    expect(() => analytics({ provider: custom({ requiresConsent: false, sendPageview() {} }), webVitals: { sampleRate: 1.5 } })).toThrow('got 1.5')
    expect(() => analytics({ provider: custom({ requiresConsent: false, sendPageview() {} }), webVitals: { sampleRate: 1 } })).not.toThrow()
    expect((await app.post('/_pru/analytics/vitals', Array.from({ length: 6 }, () => ({ name: 'LCP', value: 1, path: '/' })))).status).toBe(400)

    await app.app.dispose?.()
  })
})

describe('@prunellejs/analytics RGPD compliance (#11)', () => {
  test('rgpd/third-party-url stays silent in checkProject() for an app using analytics()', async () => {
    const dir = makeTemp('prunelle-analytics-check-')
    linkAnalyticsPackages(dir)
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    writeFileSync(join(dir, 'prunelle.config.ts'), `
import { analytics, plausible } from '@prunellejs/analytics'
import { defineConfig } from 'prunelle/config'

export default defineConfig({
  site: 'https://example.com',
  compliance: { legalNotice: false },
  plugins: [
    analytics({
      provider: plausible({ domain: 'example.com', host: 'https://stats.example.com' }),
      webVitals: true,
    }),
  ],
})
`)
    writeFileSync(join(dir, 'src/routes/index.tsx'), `
import { trackEvent } from '@prunellejs/analytics/client'

export default function Home() {
  return (
    <main>
      <h1>Welcome</h1>
      <button type="button" onClick={() => trackEvent('cta_click')}>Start</button>
    </main>
  )
}
`)

    const result = await checkProject(dir, { skipTypecheck: true })
    expect(result.errors).toEqual([])
    expect(result.ok).toBe(true)
    const thirdPartyWarnings = result.warnings.filter(w => w.includes('rgpd/third-party-url'))
    expect(thirdPartyWarnings).toEqual([])
  })
})

describe('@prunellejs/analytics consent it waits on (#105)', () => {
  const noop = custom({ requiresConsent: false, sendPageview() {} })
  const requiresFor = (plugin: ReturnType<typeof analytics>, consentCategories: readonly string[]) =>
    plugin.requires!({ root: '/app', site: undefined, consentCategories })
  const checkWarnings = async (plugin: ReturnType<typeof analytics>): Promise<string[]> => {
    const warnings: string[] = []
    await plugin.check!({ root: '/app', routesDir: '/app/src/routes', error() {}, warn: message => warnings.push(message) })
    return warnings
  }
  const undeclared = (category: string) => `counting waits for consent to "${category}", which consent.categories in prunelle.config.ts does not declare, so no visitor can grant it and nothing is counted: declare it, such as consent: { categories: { ${category}: 'Audience measurement' } }`
  const ipWarning = "@prunellejs/analytics: sendIp: true forwards each visitor's IP address to the provider without their consent: drop sendIp, or remove requiresConsent: false and consentCategory: false so counting waits for consent."

  test('requires() names a consent category the app does not declare', async () => {
    expect(await requiresFor(analytics({ provider: noop, sendIp: true }), [])).toEqual([undeclared('analytics')])
    expect(await requiresFor(analytics({ provider: noop, sendIp: true }), ['analytics'])).toEqual([])
    expect(await requiresFor(analytics({ provider: noop, consentCategory: 'stats' }), ['analytics'])).toEqual([undeclared('stats')])
    expect(await requiresFor(analytics({ provider: noop }), [])).toEqual([])
  })

  test('a production start refuses analytics waiting on an undeclared category, and starts once it is declared', async () => {
    const dir = makeBasicApp('prunelle-analytics-requires-')
    await expect(testApp({ root: dir, nodeEnv: 'production', plugins: [analytics({ provider: noop, sendIp: true })] }))
      .rejects.toThrow(`@prunellejs/analytics: ${undeclared('analytics')}`)
    const app = await testApp({ root: dir, nodeEnv: 'production', consent: { categories: ['analytics'] }, plugins: [analytics({ provider: noop, sendIp: true })] })
    expect((await app.get('/')).status).toBe(200)
    await app.app.dispose?.()
  })

  test('check() warns about an IP address forwarded without consent', async () => {
    expect(await checkWarnings(analytics({ provider: noop, sendIp: true, requiresConsent: false }))).toEqual([ipWarning])
    expect(await checkWarnings(analytics({ provider: noop, sendIp: true, consentCategory: false }))).toEqual([ipWarning])
    expect(await checkWarnings(analytics({ provider: noop, sendIp: true }))).toEqual([])
    expect(await checkWarnings(analytics({ provider: noop, requiresConsent: false }))).toEqual([])
  })

  test('check() warns when counting without consent goes to a host that is not provably the site\'s own', async () => {
    const warningFor = (host: string, site: string | undefined) => `@prunellejs/analytics: views are counted without consent and sent to ${host}, which is not provably the site's own host (site: ${site ?? 'not set'}): the CNIL audience-measurement exemption covers a tool the publisher runs alone, so serve the collector from the site's host or a subdomain of it, set site in prunelle.config.ts, or drop requiresConsent: false so counting waits for consent.`
    const warningsAt = async (plugin: ReturnType<typeof analytics>, site: string | undefined): Promise<string[]> => {
      const warnings: string[] = []
      await plugin.check!({ root: '/app', routesDir: '/app/src/routes', site, error() {}, warn: message => warnings.push(message) })
      return warnings
    }
    const vendor = umami({ websiteId: 'w', host: 'https://stats.vendor.example', requiresConsent: false })
    expect(await warningsAt(analytics({ provider: vendor }), 'https://example.com')).toEqual([warningFor('stats.vendor.example', 'https://example.com')])
    expect(await warningsAt(analytics({ provider: plausible({ domain: 'example.com', host: 'https://stats.vendor.example', requiresConsent: false }) }), 'https://example.com')).toEqual([warningFor('stats.vendor.example', 'https://example.com')])
    expect(await warningsAt(analytics({ provider: plausible({ domain: 'example.com', host: 'https://stats.vendor.example' }) }), 'https://example.com')).toEqual([])
    expect(await warningsAt(analytics({ provider: plausible({ domain: 'example.com', host: 'https://stats.example.com', requiresConsent: false }) }), undefined)).toEqual([warningFor('stats.example.com', undefined)])
    expect(await warningsAt(analytics({ provider: plausible({ domain: 'example.com', host: 'https://stats.example.com' }) }), 'https://example.com')).toEqual([])
    expect(await warningsAt(analytics({ provider: umami({ websiteId: 'w', host: 'http://localhost:3000', requiresConsent: false }) }), undefined)).toEqual([])
    expect(await warningsAt(analytics({ provider: umami({ websiteId: 'w', host: 'https://stats.vendor.example' }) }), 'https://example.com')).toEqual([])
    expect(await warningsAt(analytics({ provider: noop }), 'https://example.com')).toEqual([])
  })

  test('prunelle check reads the declared categories and warns about the IP', async () => {
    const dir = makeTemp('prunelle-analytics-check-consent-')
    linkAnalyticsPackages(dir)
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    writeFileSync(join(dir, 'src/routes/index.tsx'), 'export default function Home() {\n  return <main><h1>Home</h1></main>\n}\n')
    const config = (rest: string) => `import { analytics, custom } from '@prunellejs/analytics'\nimport { defineConfig } from 'prunelle/config'\n\nexport default defineConfig({\n  compliance: { legalNotice: false },\n  ${rest}\n})\n`
    writeFileSync(join(dir, 'prunelle.config.ts'), config(`consent: { categories: { analytics: 'Audience measurement' } },\n  plugins: [analytics({ provider: custom({ requiresConsent: false, sendPageview() {} }), sendIp: true })],`))
    const declared = await checkProject(dir, { skipTypecheck: true })
    expect(declared.warnings.filter(w => w.includes('@prunellejs/analytics'))).toEqual([])
    writeFileSync(join(dir, 'prunelle.config.ts'), config(`plugins: [analytics({ provider: custom({ requiresConsent: false, sendPageview() {} }), sendIp: true, requiresConsent: false })],`))
    const forwarded = await checkProject(dir, { skipTypecheck: true })
    expect(forwarded.warnings.filter(w => w.includes('@prunellejs/analytics'))).toEqual([`prunelle.config.ts:1:1: warning: ${ipWarning}`])
  })

  test('under consent, the vitals script comes from a route that answers it only to a visitor who granted the category', async () => {
    const dir = makeBasicApp('prunelle-analytics-vitals-consent-')
    const app = await testApp({
      root: dir,
      consent: { categories: ['analytics'] },
      plugins: [analytics({ provider: custom({ sendPageview() {}, requiresConsent: true }), webVitals: true })],
    })
    expect(app.manifest!.assets.filter(a => a.includes('vitals'))).toEqual([])
    expect(await (await app.get('/')).text()).not.toContain('<script defer src="/_pru/analytics/vitals.js"></script>')
    expect(await (await app.get('/about')).text()).toContain('<script defer src="/_pru/analytics/vitals.js"></script>')

    const refused = await app.get('/_pru/analytics/vitals.js')
    expect(refused.status).toBe(200)
    expect(refused.headers.get('content-type')).toBe('text/javascript; charset=utf-8')
    expect(refused.headers.get('cache-control')).toBe('private, no-cache')
    expect(refused.headers.get('etag')).toBe('"off"')
    expect(await refused.text()).toBe('')

    await app.post('/_pru/consent', { categories: ['analytics'] })
    const cookie = `pru_consent=${encodeURIComponent(app.cookies.get('pru_consent')!)}`
    const script = buildWebVitalsScript('/_pru/analytics/vitals')
    const granted = await app.fetch(new Request('http://localhost/_pru/analytics/vitals.js', { headers: { cookie, 'if-none-match': '"off"' } }))
    expect(granted.status).toBe(200)
    expect(await granted.text()).toBe(script)
    const etag = granted.headers.get('etag')!
    expect(etag).not.toBe('"off"')

    const unchanged = await app.fetch(new Request('http://localhost/_pru/analytics/vitals.js', { headers: { cookie, 'if-none-match': etag } }))
    expect(unchanged.status).toBe(304)
    await app.app.dispose?.()
  })
})

describe('#225 analytics caps, bots on every path, dev drop log, bounded errors, timeoutMs', () => {
  const JSON_HEADERS = { 'origin': 'http://localhost', 'content-type': 'application/json' }
  const EVENT = '/_pru/analytics/event'
  const BOT = { 'user-agent': 'Googlebot/2.1 (+http://www.google.com/bot.html)' }

  async function eventApp(prefix: string, extra: { ignoreBots?: boolean, dev?: boolean, webVitals?: boolean, consent?: boolean } = {}) {
    const events: AnalyticsEvent[] = []
    const vitals: WebVitalMetric[] = []
    const app = await testApp({
      root: makeBasicApp(prefix),
      site: 'https://example.com',
      ...(extra.dev !== undefined ? { dev: extra.dev } : {}),
      ...(extra.consent === true ? { consent: { categories: ['analytics'] } } : {}),
      plugins: [
        analytics({
          provider: custom({ requiresConsent: false, sendPageview() {}, sendEvent: (ev) => { events.push(ev) } }),
          eventProps: ['s', ...Array.from({ length: 31 }, (_, i) => `k${i}`)],
          ...(extra.ignoreBots !== undefined ? { ignoreBots: extra.ignoreBots } : {}),
          ...(extra.consent === true ? { requiresConsent: true } : {}),
          ...(extra.webVitals === true ? { webVitals: { onVital: (v: WebVitalMetric) => { vitals.push(v) } } } : {}),
        }),
      ],
    })
    return { app, events, vitals }
  }

  test('refuses a body over 16 KiB by declared length and by stream, and accepts one at the limit', async () => {
    const { app, events } = await eventApp('prunelle-analytics-body-')
    const base = '{"name":"ok"}'
    const atLimit = base + ' '.repeat(16 * 1024 - base.length)
    const over = base + ' '.repeat(16 * 1024 - base.length + 1)

    expect((await app.fetch(EVENT, { method: 'POST', headers: JSON_HEADERS, body: atLimit })).status).toBe(202)
    expect((await app.fetch(EVENT, { method: 'POST', headers: JSON_HEADERS, body: over })).status).toBe(413)

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(base))
        controller.enqueue(new TextEncoder().encode(' '.repeat(20 * 1024)))
        controller.close()
      },
    })
    const streamed = await app.fetch(new Request(`http://localhost${EVENT}`, { method: 'POST', headers: JSON_HEADERS, body: stream, duplex: 'half' } as RequestInit))
    expect(streamed.status).toBe(413)
    expect(events.map(e => e.name)).toEqual(['ok'])

    // A declared length over the cap is refused before the body is read.
    const refused = await app.fetch(new Request(`http://localhost${EVENT}`, { method: 'POST', headers: { ...JSON_HEADERS, 'content-length': '30000' }, body: base }))
    expect(refused.status).toBe(413)
    await app.app.dispose?.()
  })

  test('refuses a url or path over 2000 characters and props past the key and string caps', async () => {
    const { app, events } = await eventApp('prunelle-analytics-caps-')
    const post = (body: unknown): Promise<Response> => app.post(EVENT, body)
    const props = (n: number): Record<string, number> => Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, i]))

    expect((await post({ name: 'a', url: `https://example.com/${'a'.repeat(1980)}` })).status).toBe(202)
    expect((await post({ name: 'a', url: `https://example.com/${'a'.repeat(1981)}` })).status).toBe(400)
    expect((await post({ name: 'a', path: `/${'a'.repeat(1999)}` })).status).toBe(202)
    expect((await post({ name: 'a', path: `/${'a'.repeat(2000)}` })).status).toBe(400)
    expect((await post({ name: 'a', props: props(30) })).status).toBe(202)
    expect((await post({ name: 'a', props: props(31) })).status).toBe(400)
    expect((await post({ name: 'a', props: { s: 'x'.repeat(100) } })).status).toBe(202)
    expect((await post({ name: 'a', props: { s: 'x'.repeat(101) } })).status).toBe(400)
    expect(events).toHaveLength(4)
    await app.app.dispose?.()
  })

  test('drops bot user agents on events and vitals, and forwards them with ignoreBots: false', async () => {
    const strict = await eventApp('prunelle-analytics-bots-', { webVitals: true })
    const bodyVital = { name: 'LCP', value: 1200 }
    const ev = await strict.app.post(EVENT, { name: 'a' }, BOT)
    const vt = await strict.app.post('/_pru/analytics/vitals', bodyVital, BOT)
    expect([ev.status, vt.status]).toEqual([204, 204])
    expect(strict.events).toHaveLength(0)
    expect(strict.vitals).toHaveLength(0)
    await strict.app.app.dispose?.()

    const open = await eventApp('prunelle-analytics-bots-off-', { ignoreBots: false, webVitals: true })
    expect((await open.app.post(EVENT, { name: 'a' }, BOT)).status).toBe(202)
    expect((await open.app.post('/_pru/analytics/vitals', bodyVital, BOT)).status).toBe(202)
    expect(open.events).toHaveLength(1)
    expect(open.vitals).toHaveLength(1)
    await open.app.app.dispose?.()
  })

  test('logs why an event was dropped in dev only', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const dev = await eventApp('prunelle-analytics-log-dev-', { dev: true })
      await dev.app.post(EVENT, { name: 'a' }, BOT)
      await dev.app.post(EVENT, { name: 'a', props: { s: 'x'.repeat(101) } })
      const lines = warn.mock.calls.map(c => String(c[0]))
      expect(lines).toContain('@prunellejs/analytics: dropped event: bot user agent')
      expect(lines.some(l => l.startsWith('@prunellejs/analytics: dropped event: props invalid or past the caps'))).toBe(true)
      await dev.app.app.dispose?.()

      const consent = await eventApp('prunelle-analytics-log-consent-', { dev: true, consent: true })
      await consent.app.post(EVENT, { name: 'a' })
      expect(warn.mock.calls.map(c => String(c[0]))).toContain('@prunellejs/analytics: dropped event: no consent to "analytics"')
      await consent.app.app.dispose?.()

      warn.mockClear()
      const prod = await eventApp('prunelle-analytics-log-prod-', { dev: false })
      await prod.app.post(EVENT, { name: 'a' }, BOT)
      expect(warn.mock.calls.filter(c => String(c[0]).startsWith('@prunellejs/analytics'))).toEqual([])
      await prod.app.app.dispose?.()
    }
    finally {
      warn.mockRestore()
    }
  })

  test('a provider error carries at most 300 characters of the response body and stops reading it', async () => {
    let pulls = 0
    const page = async (): Promise<Response> => new Response(new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls++
        if (pulls > 1000)
          controller.close()
        else
          controller.enqueue(new TextEncoder().encode('<html>'.repeat(1000)))
      },
    }), { status: 502 })
    const provider = plausible({ domain: 'example.com', host: 'https://stats.example.com', fetch: page })
    const error = await (provider.sendPageview({ url: 'https://example.com/', path: '/', hostname: 'example.com', visitorId: 'v', status: 200, timestamp: new Date() }) as Promise<void>).catch((e: Error) => e)
    expect(error).toBeInstanceOf(Error)
    const message = (error as Error).message
    expect(message.startsWith('prunelle: @prunellejs/analytics (plausible): HTTP 502: <html>')).toBe(true)
    expect(message.length).toBe('prunelle: @prunellejs/analytics (plausible): HTTP 502: '.length + 300)
    expect(pulls).toBeLessThan(10)
  })

  test('refuses a timeoutMs that is not a positive finite number, naming the option', () => {
    const makers = {
      plausible: (timeoutMs: number) => plausible({ domain: 'example.com', timeoutMs }),
      umami: (timeoutMs: number) => umami({ requiresConsent: false, websiteId: 'w', host: 'https://u.example.com', timeoutMs }),
      matomo: (timeoutMs: number) => matomo({ requiresConsent: false, url: 'https://m.example.com', siteId: 1, timeoutMs }),
    }
    for (const make of Object.values(makers)) {
      for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY])
        expect(() => make(bad)).toThrow(`prunelle: @prunellejs/analytics timeoutMs must be a positive finite number, got ${String(bad)}`)
      expect(() => make(1)).not.toThrow()
    }
  })
})

describe('#249 a spa prefetch is not a page view, and the visit that opens it from the cache is counted by a beacon', () => {
  const FIREFOX = 'Mozilla/5.0 (X11; Linux x86_64) Gecko/20100101 Firefox/128.0'
  const VIEW = '/_pru/analytics/view'

  async function setup(options: { ignoreBots?: boolean, viewEndpoint?: string | false, consent?: boolean, exclude?: readonly string[] } = {}) {
    const views: AnalyticsPageview[] = []
    const app = await testApp({
      root: makeBasicApp('prunelle-analytics-view-'),
      site: 'https://example.com',
      ...(options.consent === true ? { consent: { categories: ['analytics'] } } : {}),
      plugins: [analytics({
        provider: custom({ requiresConsent: options.consent === true, sendPageview(pv) { views.push(pv) } }),
        secret: 'view-secret',
        ...(options.viewEndpoint !== undefined ? { viewEndpoint: options.viewEndpoint } : {}),
        ...(options.exclude !== undefined ? { exclude: options.exclude } : {}),
      })],
    })
    const beacon = (body: string, headers: Record<string, string> = {}) => app.fetch(new Request(`http://localhost${options.viewEndpoint === undefined || options.viewEndpoint === false ? VIEW : options.viewEndpoint}`, {
      method: 'POST',
      headers: { 'origin': 'http://localhost', 'content-type': 'text/plain;charset=UTF-8', 'user-agent': FIREFOX, ...headers },
      body,
    }))
    return { app, views, beacon }
  }

  test('a prefetch is not counted and carries x-pru-view; the same page without the header is counted', async () => {
    const { app, views } = await setup()
    const prefetched = await app.get('/', { 'user-agent': FIREFOX, 'purpose': 'prefetch', 'x-pru-spa': '1' })
    expect(prefetched.status).toBe(200)
    expect(prefetched.headers.get('x-pru-view')).toBe(VIEW)
    expect(views).toHaveLength(0)
    const navigated = await app.get('/', { 'user-agent': FIREFOX, 'x-pru-spa': '1' })
    expect(navigated.headers.get('x-pru-view')).toBeNull()
    expect(views).toHaveLength(1)
    await app.app.dispose?.()
  })

  test('a prefetch that would not be counted gets no header: bot, excluded path, not HTML, 404', async () => {
    const { app, views } = await setup({ exclude: ['/about'] })
    expect((await app.get('/', { 'user-agent': 'Googlebot/2.1 (+http://www.google.com/bot.html)', 'purpose': 'prefetch' })).headers.get('x-pru-view')).toBeNull()
    expect((await app.get('/about', { 'user-agent': FIREFOX, 'purpose': 'prefetch' })).headers.get('x-pru-view')).toBeNull()
    expect((await app.get('/api', { 'user-agent': FIREFOX, 'purpose': 'prefetch' })).headers.get('x-pru-view')).toBeNull()
    expect((await app.get('/nope', { 'user-agent': FIREFOX, 'purpose': 'prefetch' })).headers.get('x-pru-view')).toBeNull()
    expect(views).toHaveLength(0)
    await app.app.dispose?.()
  })

  test('without consent a prefetch gets no header, and with it the header', async () => {
    const { app, views } = await setup({ consent: true })
    const before = await app.get('/', { 'user-agent': FIREFOX, 'purpose': 'prefetch' })
    expect(before.headers.get('x-pru-view')).toBeNull()
    await app.post('/_pru/consent', { categories: ['analytics'] })
    const cookie = `pru_consent=${encodeURIComponent(app.cookies.get('pru_consent')!)}`
    const after = await app.get('/', { 'user-agent': FIREFOX, 'purpose': 'prefetch', cookie })
    expect(after.headers.get('x-pru-view')).toBe(VIEW)
    expect(views).toHaveLength(0)
    await app.app.dispose?.()
  })

  test('viewEndpoint: false counts no prefetch and sends no header', async () => {
    const { app, views } = await setup({ viewEndpoint: false })
    const res = await app.get('/', { 'user-agent': FIREFOX, 'purpose': 'prefetch' })
    expect(res.headers.get('x-pru-view')).toBeNull()
    expect((await app.fetch(new Request(`http://localhost${VIEW}`, { method: 'POST', headers: { origin: 'http://localhost' }, body: '/' }))).status).toBe(404)
    expect(views).toHaveLength(0)
    await app.app.dispose?.()
  })

  test('a custom viewEndpoint is the header value and the route', async () => {
    const { app, views, beacon } = await setup({ viewEndpoint: '/stats/view/' })
    expect((await app.get('/', { 'user-agent': FIREFOX, 'purpose': 'prefetch' })).headers.get('x-pru-view')).toBe('/stats/view')
    expect((await beacon('/about')).status).toBe(204)
    expect(views).toHaveLength(1)
    await app.app.dispose?.()
  })

  test('the beacon counts one page view for the path in its body, with the referrer of the page left and the query stripped', async () => {
    const { app, views, beacon } = await setup()
    const res = await beacon('/about?token=secret', { referer: 'https://example.com/?from=1' })
    expect(res.status).toBe(204)
    expect(views).toHaveLength(1)
    expect(views[0]!.url).toBe('https://example.com/about')
    expect(views[0]!.path).toBe('/about')
    expect(views[0]!.referrer).toBe('https://example.com/')
    expect(views[0]!.visitorId).toMatch(/^[0-9a-f]{64}$/)
    await app.app.dispose?.()
  })

  test('the beacon and the middleware give one visitor the same id', async () => {
    const { app, views, beacon } = await setup()
    await app.get('/', { 'user-agent': FIREFOX })
    await beacon('/about')
    expect(views).toHaveLength(2)
    expect(views[1]!.visitorId).toBe(views[0]!.visitorId)
    await app.app.dispose?.()
  })

  test('the beacon refuses anything but a same-origin path with a 400, and counts nothing', async () => {
    const { app, views, beacon } = await setup()
    for (const bad of ['', '//evil.example/x', '/\\evil.example', '//localhost/about', '/\\localhost/about', '/\t/evil.example/x', 'https://example.com/about', 'about', `/${'a'.repeat(2000)}`])
      expect([bad.slice(0, 20), (await beacon(bad)).status]).toEqual([bad.slice(0, 20), 400])
    expect(views).toHaveLength(0)
    await app.app.dispose?.()
  })

  test('the beacon is rate limited like the event endpoint', async () => {
    const { app, views, beacon } = await setup()
    const statuses: number[] = []
    for (let i = 0; i < 61; i++)
      statuses.push((await beacon('/about')).status)
    expect(statuses.filter(s => s === 204)).toHaveLength(60)
    expect(statuses.at(-1)).toBe(429)
    expect(views).toHaveLength(60)
    await app.app.dispose?.()
  })

  test('the beacon is behind the CSRF check', async () => {
    const { app, views, beacon } = await setup()
    expect((await beacon('/about', { origin: 'https://evil.example' })).status).toBe(403)
    expect(views).toHaveLength(0)
    await app.app.dispose?.()
  })

  test('the beacon drops a bot, an excluded path and a visitor without consent, with 204', async () => {
    const bot = await setup()
    expect((await bot.beacon('/about', { 'user-agent': 'Googlebot/2.1 (+http://www.google.com/bot.html)' })).status).toBe(204)
    expect(bot.views).toHaveLength(0)
    await bot.app.app.dispose?.()

    const excluded = await setup({ exclude: ['/about'] })
    expect((await excluded.beacon('/about/team')).status).toBe(204)
    expect((await excluded.beacon('/auth/login')).status).toBe(204)
    expect(excluded.views).toHaveLength(0)
    expect((await excluded.beacon('/')).status).toBe(204)
    expect(excluded.views).toHaveLength(1)
    await excluded.app.app.dispose?.()

    const consent = await setup({ consent: true })
    expect((await consent.beacon('/about')).status).toBe(204)
    expect(consent.views).toHaveLength(0)
    await consent.app.post('/_pru/consent', { categories: ['analytics'] })
    const cookie = `pru_consent=${encodeURIComponent(consent.app.cookies.get('pru_consent')!)}`
    expect((await consent.beacon('/about', { cookie })).status).toBe(204)
    expect(consent.views).toHaveLength(1)
    await consent.app.app.dispose?.()
  })
})

describe('#277 consent by host, opt-out, coarse user agent and event props allowlist', () => {
  const requiresFor = (plugin: ReturnType<typeof analytics>, site: string | undefined) =>
    plugin.requires!({ root: '/app', site, consentCategories: [] })
  const waits = (list: readonly string[]) => list.length === 1 && list[0]!.startsWith('counting waits for consent to "analytics"')
  const send = () => undefined

  test('umami and matomo need consent unless their host is the site, a subdomain of it, or loopback; custom always does', async () => {
    const umamiOn = (host: string) => analytics({ provider: umami({ websiteId: 'w', host }) })
    expect(waits(await requiresFor(umamiOn('https://stats.vendor.example'), 'https://example.com'))).toBe(true)
    expect(waits(await requiresFor(umamiOn('https://stats.example.com'), undefined))).toBe(true)
    expect(await requiresFor(umamiOn('https://stats.example.com'), 'https://www.example.com')).toEqual([])
    expect(await requiresFor(umamiOn('https://example.com'), 'https://example.com')).toEqual([])
    expect(waits(await requiresFor(umamiOn('https://notexample.com'), 'https://example.com'))).toBe(true)
    expect(await requiresFor(umamiOn('http://localhost:3000'), undefined)).toEqual([])
    expect(waits(await requiresFor(analytics({ provider: matomo({ url: 'https://m.vendor.example', siteId: 1 }) }), 'https://example.com'))).toBe(true)
    expect(await requiresFor(analytics({ provider: matomo({ url: 'https://m.example.com', siteId: 1 }) }), 'https://example.com')).toEqual([])
    expect(waits(await requiresFor(analytics({ provider: custom({ sendPageview: send }) }), 'https://example.com'))).toBe(true)
    expect(await requiresFor(analytics({ provider: custom({ sendPageview: send, requiresConsent: false }) }), 'https://example.com')).toEqual([])
    expect(await requiresFor(analytics({ provider: umami({ websiteId: 'w', host: 'https://stats.vendor.example', requiresConsent: false }) }), 'https://example.com')).toEqual([])
  })

  test('cuts a user agent to major versions and 160 characters', () => {
    expect(coarseUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/126.0.6478.127 Safari/537.36')).toBe('Mozilla/5 (Windows NT 10; Win64; x64) Chrome/126 Safari/537')
    expect(coarseUserAgent('a'.repeat(400))).toHaveLength(160)
  })

  test('hands a provider the coarse user agent, and only the props the app lists', async () => {
    const views: AnalyticsPageview[] = []
    const events: AnalyticsEvent[] = []
    const app = await testApp({
      root: makeBasicApp('prunelle-analytics-coarse-'),
      plugins: [analytics({ provider: custom({ requiresConsent: false, sendPageview: (pv) => { views.push(pv) }, sendEvent: (ev) => { events.push(ev) } }), eventProps: ['plan'] })],
    })
    await app.get('/', { 'user-agent': 'Mozilla/5.0 (X11; Linux x86_64; rv:128.0) Gecko/20100101 Firefox/128.0.2' })
    expect(views[0]!.userAgent).toBe('Mozilla/5 (X11; Linux x86_64; rv:128) Gecko/20100101 Firefox/128')
    const csrf = { origin: 'http://localhost' }
    await app.post('/_pru/analytics/event', { name: 'a', props: { plan: 'pro', email: 'x@example.com' } }, csrf)
    await app.post('/_pru/analytics/event', { name: 'b', props: { email: 'x@example.com' } }, csrf)
    expect(events.map(ev => ev.props)).toEqual([{ plan: 'pro' }, undefined])
    await app.app.dispose?.()
  })

  test('stops counting a visitor who posts to the opt-out route, until they delete it', async () => {
    const views: AnalyticsPageview[] = []
    const events: AnalyticsEvent[] = []
    const app = await testApp({
      root: makeBasicApp('prunelle-analytics-optout-'),
      plugins: [analytics({ provider: custom({ requiresConsent: false, sendPageview: (pv) => { views.push(pv) }, sendEvent: (ev) => { events.push(ev) } }) })],
    })
    const csrf = { origin: 'http://localhost' }
    const out = await app.post('/_pru/analytics/opt-out', {}, csrf)
    expect(out.status).toBe(204)
    const cookie = out.headers.get('set-cookie')!
    expect(cookie).toContain('pru_no_count=1')
    const header = cookie.split(';')[0]!
    const browser = { 'user-agent': 'Mozilla/5.0 Firefox/128.0' }
    await app.get('/', { ...browser, cookie: header })
    await app.post('/_pru/analytics/event', { name: 'a' }, { ...csrf, ...browser, cookie: header })
    expect(views).toHaveLength(0)
    expect(events).toHaveLength(0)

    const form = await app.post('/_pru/analytics/opt-out', {}, { ...csrf, accept: 'text/html', referer: 'http://localhost/privacy?x=1' })
    expect(form.status).toBe(303)
    expect(form.headers.get('location')).toBe('/privacy?x=1')

    const back = await app.fetch(new Request('http://localhost/_pru/analytics/opt-out', { method: 'DELETE', headers: csrf }))
    expect(back.status).toBe(204)
    expect(back.headers.get('set-cookie')).toContain('pru_no_count=;')
    await app.get('/', browser)
    expect(views).toHaveLength(1)
    await app.app.dispose?.()
  })

  test('opt-out redirect refuses protocol-relative Referer paths and honors site behind proxies (#284)', async () => {
    const app = await testApp({
      root: makeBasicApp('prunelle-analytics-optout-redirect-'),
      site: 'https://example.com',
      plugins: [analytics({ provider: custom({ requiresConsent: false, sendPageview: send }) })],
    })
    const csrf = { origin: 'http://localhost', accept: 'text/html' }

    const evil = await app.post('/_pru/analytics/opt-out', {}, { ...csrf, referer: 'http://localhost//evil.com/phish' })
    expect(evil.status).toBe(303)
    expect(evil.headers.get('location')).toBe('/')

    const behindProxy = await app.post('/_pru/analytics/opt-out', {}, { ...csrf, referer: 'https://example.com/pricing?plan=pro' })
    expect(behindProxy.status).toBe(303)
    expect(behindProxy.headers.get('location')).toBe('/pricing?plan=pro')

    const crossSite = await app.post('/_pru/analytics/opt-out', {}, { ...csrf, referer: 'https://evil.com/phish' })
    expect(crossSite.status).toBe(303)
    expect(crossSite.headers.get('location')).toBe('/')

    await app.app.dispose?.()
  })

  test('skips custom viewEndpoint as internal and drops opted-out events/vitals before JSON parsing with dev log (#304)', async () => {
    const views: AnalyticsPageview[] = []
    const app = await testApp({
      root: makeBasicApp('prunelle-analytics-304-'),
      dev: true,
      plugins: [
        analytics({
          provider: custom({ requiresConsent: false, sendPageview: (pv) => { views.push(pv) } }),
          viewEndpoint: '/stats/view',
          webVitals: true,
        }),
      ],
    })
    const warnings: string[] = []
    const origWarn = console.warn
    console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')) }
    try {
      const csrf = { origin: 'http://localhost' }
      const browser = { 'user-agent': 'Mozilla/5.0 Firefox/128.0' }
      // Custom viewEndpoint must be treated as an internal path (beacon targeting it counts nothing).
      const selfBeacon = await app.fetch(new Request('http://localhost/stats/view', {
        method: 'POST',
        headers: { ...csrf, ...browser },
        body: '/stats/view',
      }))
      expect(selfBeacon.status).toBe(204)
      expect(views).toHaveLength(0)

      // Opted-out event & vital requests skip JSON parsing (even malformed JSON returns 204, not 400) and log in dev.
      const optOut = await app.post('/_pru/analytics/opt-out', {}, csrf)
      const cookie = optOut.headers.get('set-cookie')!.split(';')[0]!

      const evRes = await app.fetch(new Request('http://localhost/_pru/analytics/event', {
        method: 'POST',
        headers: { ...csrf, ...browser, cookie, 'content-type': 'application/json' },
        body: '{not-valid-json',
      }))
      expect(evRes.status).toBe(204)

      const vitRes = await app.fetch(new Request('http://localhost/_pru/analytics/vitals', {
        method: 'POST',
        headers: { ...csrf, ...browser, cookie, 'content-type': 'application/json' },
        body: '{not-valid-json',
      }))
      expect(vitRes.status).toBe(204)

      expect(warnings).toContain('@prunellejs/analytics: dropped event: visitor opted out')
      expect(warnings).toContain('@prunellejs/analytics: dropped vital: visitor opted out')
    }
    finally {
      console.warn = origWarn
      await app.app.dispose?.()
    }
  })
})

describe('#256 browser prerender activation beacon and Vary: Purpose', () => {
  const FIREFOX = 'Mozilla/5.0 (X11; Linux x86_64) Gecko/20100101 Firefox/128.0'
  const hash = (text: string): string => `'sha256-${new Bun.CryptoHasher('sha256').update(text).digest('base64')}'`

  function varyTokens(res: Response): string[] {
    return (res.headers.get('vary') ?? '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean)
  }

  function extractInlineBeaconScript(html: string): string | undefined {
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]!)
    return scripts.find(s => s.includes('sendBeacon'))
  }

  test('counts a speculation-rules prerender once upon activation, with CSP hash and 0 B JS on plain visits', async () => {
    const views: AnalyticsPageview[] = []
    const app = await testApp({
      root: makeBasicApp('prunelle-analytics-256-'),
      site: 'https://example.com',
      plugins: [
        analytics({
          provider: custom({ requiresConsent: false, sendPageview: (pv) => { views.push(pv) } }),
          secret: 'prerender-secret',
        }),
      ],
    })
    try {
      // Plain visit: counted immediately, 0 B JS from analytics, carries Vary: Purpose + Sec-Purpose.
      const plain = await app.get('/about', { 'user-agent': FIREFOX })
      const plainHtml = await plain.text()
      expect(plain.status).toBe(200)
      expect(views).toHaveLength(1)
      expect(plain.headers.get('x-pru-view')).toBeNull()
      expect(extractInlineBeaconScript(plainHtml)).toBeUndefined()
      expect(varyTokens(plain)).toContain('purpose')
      expect(varyTokens(plain)).toContain('sec-purpose')

      // Speculation-rules prerender: NOT counted yet, injects tiny activation script allowed by CSP hash.
      const pre = await app.get('/about', { 'user-agent': FIREFOX, 'sec-purpose': 'prefetch;prerender' })
      const preHtml = await pre.text()
      expect(pre.status).toBe(200)
      expect(views).toHaveLength(1)
      expect(pre.headers.get('x-pru-view')).toBe('/_pru/analytics/view')
      expect(varyTokens(pre)).toContain('purpose')
      expect(varyTokens(pre)).toContain('sec-purpose')

      const script = extractInlineBeaconScript(preHtml)
      expect(script).toBeDefined()
      expect(pre.headers.get('content-security-policy')).toContain(hash(script!))

      // Run script while document.prerendering === true -> no beacon yet; activate -> counted once!
      const beacons: Array<{ url: string, body: string }> = []
      const listeners: Array<() => void> = []
      let prerendering = true
      const fakeDoc = {
        get prerendering() { return prerendering },
        addEventListener(type: string, fn: () => void, opts?: { once?: boolean }) {
          if (type === 'prerenderingchange') {
            let called = false
            listeners.push(() => {
              if (opts?.once && called)
                return
              called = true
              fn()
            })
          }
        },
      }
      const fakeNav = {
        sendBeacon(url: string, body: string) {
          beacons.push({ url, body })
          return true
        },
      }
      const fakeLoc = { pathname: '/about', search: '?ref=home' }
      // eslint-disable-next-line no-new-func
      new Function('document', 'navigator', 'location', script!)(fakeDoc, fakeNav, fakeLoc)

      expect(beacons).toHaveLength(0)
      expect(views).toHaveLength(1)

      // Activate prerender -> fires once, even if event dispatched twice.
      prerendering = false
      for (const fn of listeners)
        fn()
      for (const fn of listeners)
        fn()
      expect(beacons).toEqual([{ url: '/_pru/analytics/view', body: JSON.stringify({ path: '/about?ref=home', referrer: '' }) }])

      // Deliver beacon to server -> counted once!
      const beaconRes = await app.fetch(new Request(`http://localhost${beacons[0]!.url}`, {
        method: 'POST',
        headers: { 'origin': 'http://localhost', 'user-agent': FIREFOX, 'referer': 'https://example.com/' },
        body: beacons[0]!.body,
      }))
      expect(beaconRes.status).toBe(204)
      expect(views).toHaveLength(2)
      expect(views[1]!.path).toBe('/about')
      expect(views[1]!.visitorId).toBe(views[0]!.visitorId)
    }
    finally {
      await app.app.dispose?.()
    }
  })

  test('counts a browser speculation-rules prefetch when opened, keeps spa prefetch script-free, and omits Vary: Purpose when viewEndpoint: false', async () => {
    const views: AnalyticsPageview[] = []
    const app = await testApp({
      root: makeBasicApp('prunelle-analytics-256-prefetch-'),
      site: 'https://example.com',
      plugins: [
        analytics({
          provider: custom({ requiresConsent: false, sendPageview: (pv) => { views.push(pv) } }),
        }),
      ],
    })
    try {
      // Browser Sec-Purpose: prefetch -> script sends immediately once the cached HTML opens (document.prerendering is false).
      const prefetched = await app.get('/about', { 'user-agent': FIREFOX, 'sec-purpose': 'prefetch' })
      expect(views).toHaveLength(0)
      expect(varyTokens(prefetched)).toContain('purpose')
      expect(varyTokens(prefetched)).toContain('sec-purpose')
      const script = extractInlineBeaconScript(await prefetched.text())
      expect(script).toBeDefined()

      const beacons: Array<{ url: string, body: string }> = []
      // eslint-disable-next-line no-new-func
      new Function('document', 'navigator', 'location', script!)(
        { prerendering: false, addEventListener() {} },
        { sendBeacon(url: string, body: string) { beacons.push({ url, body }); return true } },
        { pathname: '/about', search: '' },
      )
      expect(beacons).toEqual([{ url: '/_pru/analytics/view', body: JSON.stringify({ path: '/about', referrer: '' }) }])

      // @prunellejs/spa prefetch gets x-pru-view + Vary without injecting the inline script.
      const spaPrefetch = await app.get('/about', { 'user-agent': FIREFOX, 'purpose': 'prefetch', 'x-pru-spa': '1' })
      expect(spaPrefetch.headers.get('x-pru-view')).toBe('/_pru/analytics/view')
      expect(varyTokens(spaPrefetch)).toContain('purpose')
      expect(varyTokens(spaPrefetch)).toContain('sec-purpose')
      expect(extractInlineBeaconScript(await spaPrefetch.text())).toBeUndefined()
    }
    finally {
      await app.app.dispose?.()
    }

    // viewEndpoint: false -> no Vary: Purpose and no injected script.
    const disabled = await testApp({
      root: makeBasicApp('prunelle-analytics-256-off-'),
      plugins: [
        analytics({
          provider: custom({ requiresConsent: false, sendPageview() {} }),
          viewEndpoint: false,
        }),
      ],
    })
    try {
      const plain = await disabled.get('/about', { 'user-agent': FIREFOX })
      expect(varyTokens(plain)).not.toContain('purpose')
      expect(varyTokens(plain)).not.toContain('sec-purpose')
      const pre = await disabled.get('/about', { 'user-agent': FIREFOX, 'sec-purpose': 'prefetch;prerender' })
      expect(extractInlineBeaconScript(await pre.text())).toBeUndefined()
    }
    finally {
      await disabled.app.dispose?.()
    }
  })

  test('injects the prerender beacon cleanly on a gzip-compressed prerendered HTML page', async () => {
    const dir = makeBasicApp('prunelle-analytics-256-gzip-')
    writeFileSync(join(dir, 'src/routes/long.tsx'), `
      export const prerender = true
      export default function LongPage() {
        return <main><h1>Long</h1><p>${'Prerendered content for gzip compression. '.repeat(40)}</p></main>
      }
    `)
    const views: AnalyticsPageview[] = []
    const plugin = analytics({
      provider: custom({ requiresConsent: false, sendPageview: (pv) => { views.push(pv) } }),
    })
    const app = await testApp({ root: dir, plugins: [plugin] })
    try {
      const pre = await app.get('/long', { 'user-agent': FIREFOX, 'sec-purpose': 'prefetch;prerender', 'accept-encoding': 'gzip' })
      expect(pre.status).toBe(200)
      expect(views).toHaveLength(0)
      expect(varyTokens(pre)).toContain('purpose')
      expect(varyTokens(pre)).toContain('sec-purpose')
      const enc = pre.headers.get('content-encoding')
      const html = enc === 'gzip'
        ? new TextDecoder().decode(Bun.gunzipSync(new Uint8Array(await pre.arrayBuffer())))
        : await pre.text()
      const script = extractInlineBeaconScript(html)
      expect(script).toBeDefined()
      expect(pre.headers.get('content-security-policy')).toContain(hash(script!))
    }
    finally {
      await app.app.dispose?.()
    }
  })
})

describe('#407 #408 crawlers are not visitors and a 304 revalidation is a view', () => {
  const FIREFOX = 'Mozilla/5.0 (X11; Linux x86_64; rv:128.0) Gecko/20100101 Firefox/128.0'

  test('isBotUserAgent knows crawlers by the name before bot, monitors and http libraries', () => {
    const bots = [
      'Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)',
      'Googlebot-Image/1.0',
      'Mozilla/5.0 (Linux; Android 6.0.1; Nexus 5X) AppleWebKit/537.36 Chrome/120.0 Mobile Safari/537.36 (compatible; Googlebot/2.1)',
      'Mozilla/5.0 (compatible; Amazonbot/0.1; +https://developer.amazon.com/support/amazonbot)',
      'Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)',
      'Mozilla/5.0 (compatible; SeznamBot/4.0)',
      'Mozilla/5.0 (compatible; PerplexityBot/1.0; +https://perplexity.ai/perplexitybot)',
      'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ChatGPT-User/1.0; +https://openai.com/bot',
      'Mozilla/5.0 (compatible; UptimeRobot/2.0; http://www.uptimerobot.com/)',
      'Mozilla/5.0 (compatible; Google-InspectionTool/1.0)',
      'Mozilla/5.0 (compatible; AhrefsBot/7.0)',
      'Mozilla/5.0 (compatible; SemrushBot/7~bl)',
      'Mozilla/5.0 (compatible; YandexBot/3.0)',
      'okhttp/4.9.0',
      'Java/11.0.2',
      'Apache-HttpClient/4.5.13 (Java/11.0.2)',
      'python-urllib3/1.26.5',
      'Scrapy/2.5.1 (+https://scrapy.org)',
    ]
    for (const ua of bots)
      expect(isBotUserAgent(ua), ua).toBe(true)
    const people = [
      'Mozilla/5.0 (X11; Linux x86_64; rv:128.0) Gecko/20100101 Firefox/128.0',
      'Mozilla/5.0 (Linux; Android 11; CUBOT P40) AppleWebKit/537.36 Chrome/120.0 Mobile Safari/537.36',
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1',
    ]
    for (const ua of people)
      expect(isBotUserAgent(ua), ua).toBe(false)
  })

  test('counts a page answered 304 to If-None-Match, but not a bot or a file', async () => {
    const dir = makeBasicApp('prunelle-analytics-304-')
    const seen: string[] = []
    const plugin = analytics({ provider: custom({ requiresConsent: false, sendPageview: (pv) => { seen.push(pv.path) } }), secret: 's' })
    const app = await testApp({ root: dir, plugins: [plugin] })
    try {
      const first = await app.get('/about', { 'user-agent': FIREFOX })
      expect(first.status).toBe(200)
      const etag = first.headers.get('etag')!
      expect(etag).toBeTruthy()
      const again = await app.get('/about', { 'user-agent': FIREFOX, 'if-none-match': etag })
      expect(again.status).toBe(304)
      expect(seen).toEqual(['/about', '/about'])
      await app.get('/about', { 'user-agent': 'Mozilla/5.0 (compatible; bingbot/2.0)', 'if-none-match': etag })
      expect(seen).toHaveLength(2)
    }
    finally {
      await app.app.dispose?.()
    }
  })
})

test('analytics declares its opt-out cookie for <CookieTable>, and none when the opt-out endpoint is off (#333)', () => {
  const provider = custom({ sendPageview: async () => {} })
  expect(analytics({ provider, secret: 'test-secret-cookies' }).cookies).toEqual([{ name: 'pru_no_count', purpose: { en: 'Remembers that you asked not to be counted in the audience measurement.', fr: 'Retient que vous avez demandé à ne pas être compté dans la mesure d\'audience.' }, category: 'essential', maxAge: 31536000 }])
  expect(analytics({ provider, secret: 'test-secret-cookies', optOutEndpoint: false }).cookies).toEqual([])
})

test('analytics declares what it sends for prunelle rgpd --draft, with consent as the basis when counting waits for it (#332)', () => {
  const declared = (options: Parameters<typeof analytics>[0], site?: string) => {
    const processing = analytics(options).processing
    return (typeof processing === 'function' ? processing({ site }) : processing)![0]!
  }
  const hosted = declared({ provider: plausible({ domain: 'exemple.fr' }), secret: 'test-secret-rgpd', sendIp: true, webVitals: true, includeQueryParams: ['ref', 'q'] })
  expect(hosted.data).toEqual(['adresse de la page vue, avec ses seuls paramètres ref, q, et de la page de provenance', 'navigateur, réduit à sa version principale, et langue', 'identifiant de visite calculé sans cookie à partir de l\'adresse IP et du navigateur, renouvelé chaque jour', 'adresse IP', 'mesures de la vitesse d\'affichage des pages'])
  expect(hosted.legalBasis).toBe('Consentement (RGPD art. 6.1.a), demandé dans la catégorie « analytics » du bandeau cookies.')
  expect(hosted.recipients).toEqual(['le service de mesure d\'audience, plausible.io'])

  // umami asks for consent unless its host is the site's own, which only the site tells.
  const own = { provider: umami({ websiteId: 'w', host: 'https://stats.exemple.fr' }), secret: 'test-secret-rgpd' }
  expect(declared(own, 'https://exemple.fr').data).toEqual(['adresse de la page vue, sans ses paramètres, et de la page de provenance', 'navigateur, réduit à sa version principale, et langue', 'identifiant de visite calculé sans cookie à partir de l\'adresse IP et du navigateur, renouvelé chaque jour'])
  expect(declared(own, 'https://exemple.fr').legalBasis).toBeUndefined()
  expect(declared(own, 'https://autre.fr').legalBasis).toStartWith('Consentement')
  expect(declared({ provider: custom({ sendPageview: async () => {} }), secret: 'test-secret-rgpd' }).recipients).toEqual([])
})
