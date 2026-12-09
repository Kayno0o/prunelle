// Regression & feature tests for @prunellejs/analytics (#388):
// - plausible() custom-host consent via isOwnHost + clean check(ctx) recomputation
// - Sec-GPC: 1 respect & no-JS opt-back-in via POST /_pru/analytics/opt-out
// - Non-blocking bounded fire-and-forget dispatch in event & vitals handlers
// - Umami url: item.url (includeQueryParams), prerender beacon document.referrer,
//   LCP stop on first input/hide, INP <40ms & interactionCount p98, and consent-gated dynamic vitals tag.

import type { AnalyticsEvent, AnalyticsPageview, WebVitalMetric } from '@prunellejs/analytics'
import { afterAll, describe, expect, spyOn, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  analytics,
  buildWebVitalsScript,
  custom,
  isGpcEnabled,
  plausible,
  umami,
} from '@prunellejs/analytics'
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

const FIREFOX = 'Mozilla/5.0 (X11; Linux x86_64) Gecko/20100101 Firefox/128.0'

function makeApp(prefix: string): string {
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
  writeFileSync(join(dir, 'src/routes/cached.tsx'), `
export const cache = '60s'
export default function Cached() {
  return <main><h1>Cached</h1></main>
}
`)
  return dir
}

describe('#388 plausible() consent & clean check(ctx) recomputation', () => {
  test('plausible() leaves requiresConsent undefined for non-plausible.io hosts so isOwnHost governs consent', async () => {
    expect(plausible({ domain: 'example.com' }).requiresConsent).toBe(true)
    expect(plausible({ domain: 'example.com', host: 'https://eu.plausible.io' }).requiresConsent).toBe(true)
    expect(plausible({ domain: 'example.com', host: 'https://stats.vendor.example' }).requiresConsent).toBeUndefined()
    expect(plausible({ domain: 'example.com', host: 'https://stats.example.com' }).requiresConsent).toBeUndefined()
    expect(plausible({ domain: 'example.com', host: 'https://stats.vendor.example', requiresConsent: false }).requiresConsent).toBe(false)

    const requiresFor = (host: string, site: string | undefined) =>
      analytics({ provider: plausible({ domain: 'example.com', host }) }).requires!({ root: '/app', site, consentCategories: [] })

    // Third-party custom host waits for consent, matching umami() and matomo()
    expect((await requiresFor('https://stats.vendor.example', 'https://example.com'))[0]).toStartWith('counting waits for consent to "analytics"')
    // Missing site cannot prove ownership -> waits for consent
    expect((await requiresFor('https://stats.example.com', undefined))[0]).toStartWith('counting waits for consent to "analytics"')
    // Own subdomain and loopback waive consent
    expect(await requiresFor('https://stats.example.com', 'https://example.com')).toEqual([])
    expect(await requiresFor('http://localhost:8000', undefined)).toEqual([])

    // End-to-end runtime: third-party custom Plausible host blocks pageviews without consent
    const calls: string[] = []
    const app = await testApp({
      root: makeApp('prunelle-analytics-388-plausible-'),
      site: 'https://example.com',
      consent: { categories: ['analytics'] },
      plugins: [
        analytics({
          provider: plausible({
            domain: 'example.com',
            host: 'https://stats.vendor.example',
            fetch: async (input) => {
              calls.push(String(input))
              return new Response('ok', { status: 202 })
            },
          }),
        }),
      ],
    })
    try {
      await app.get('/', { 'user-agent': FIREFOX })
      expect(calls).toHaveLength(0)

      await app.post('/_pru/consent', { categories: ['analytics'] })
      await app.get('/', { 'user-agent': FIREFOX })
      expect(calls).toEqual(['https://stats.vendor.example/api/event'])
    }
    finally {
      await app.app.dispose?.()
    }
  })

  test('check(ctx) recomputes consent category from ctx.site without relying on requires() mutating cfg', async () => {
    const plugin = analytics({
      provider: plausible({ domain: 'example.com', host: 'https://stats.example.com' }),
      sendIp: true,
      requiresConsent: undefined,
    })
    // Wait: sendIp: true already requires consent; test a provider whose consent depends purely on site!
    const siteDependent = analytics({
      provider: umami({ websiteId: 'w', host: 'https://stats.example.com' }),
    })

    const runCheck = async (p: ReturnType<typeof analytics>, site: string | undefined): Promise<string[]> => {
      const warnings: string[] = []
      await p.check!({ root: '/app', routesDir: '/app/src/routes', site, error() {}, warn: m => warnings.push(m) })
      return warnings
    }

    // Call requires() with one site, then check() with a different site -> check() must not read stale cfg from requires()
    expect(await siteDependent.requires!({ root: '/app', site: 'https://example.com', consentCategories: [] })).toEqual([])
    expect(await runCheck(siteDependent, 'https://other.example')).toEqual([])

    // Now test explicit requiresConsent: false on a host where site decides whether check() warns
    const waived = analytics({
      provider: plausible({ domain: 'example.com', host: 'https://stats.example.com', requiresConsent: false }),
    })
    // First call requires() with matching site (no issue)
    expect(await waived.requires!({ root: '/app', site: 'https://example.com', consentCategories: [] })).toEqual([])
    // Direct check() with mismatched site must warn, and with matching site must not
    expect(await runCheck(waived, 'https://other.example')).toHaveLength(1)
    expect(await runCheck(waived, 'https://example.com')).toEqual([])

    // And check() without ever calling requires() first still computes consent accurately
    expect(await runCheck(plugin, 'https://example.com')).toEqual([])
  })
})

describe('#388 Sec-GPC: 1 privacy & no-JS opt-back-in', () => {
  test('isGpcEnabled detects Sec-GPC: 1 only', () => {
    expect(isGpcEnabled(new Request('http://localhost/', { headers: { 'sec-gpc': '1' } }))).toBe(true)
    expect(isGpcEnabled(new Request('http://localhost/', { headers: { 'Sec-GPC': ' 1 ' } }))).toBe(true)
    expect(isGpcEnabled(new Request('http://localhost/', { headers: { 'sec-gpc': '0' } }))).toBe(false)
    expect(isGpcEnabled(new Request('http://localhost/'))).toBe(false)
  })

  test('Sec-GPC: 1 suppresses pageviews, prerender beacons, events, vitals, and vitals.js', async () => {
    const views: AnalyticsPageview[] = []
    const events: AnalyticsEvent[] = []
    const vitals: WebVitalMetric[] = []
    const warn = spyOn(console, 'warn').mockImplementation(() => undefined)
    const app = await testApp({
      root: makeApp('prunelle-analytics-388-gpc-'),
      site: 'https://example.com',
      dev: true,
      consent: { categories: ['analytics'] },
      plugins: [
        analytics({
          provider: custom({
            requiresConsent: true,
            sendPageview: pv => { views.push(pv) },
            sendEvent: ev => { events.push(ev) },
          }),
          webVitals: { onVital: v => { vitals.push(v) } },
        }),
      ],
    })
    try {
      // Grant consent so only Sec-GPC could suppress counting
      await app.post('/_pru/consent', { categories: ['analytics'] })
      const cookie = `pru_consent=${encodeURIComponent(app.cookies.get('pru_consent')!)}`
      const gpc = { 'user-agent': FIREFOX, 'sec-gpc': '1', 'origin': 'http://localhost', cookie }

      // Dynamic & prerendered pageviews skipped
      const dynRes = await app.get('/', gpc)
      expect(dynRes.status).toBe(200)
      expect(await dynRes.text()).not.toContain('/_pru/analytics/vitals.js')
      expect((await app.get('/about', gpc)).status).toBe(200)

      // Speculation-rules prefetch/prerender gets no x-pru-view and no beacon script
      const preRes = await app.get('/about', { ...gpc, 'sec-purpose': 'prefetch;prerender' })
      expect(preRes.headers.get('x-pru-view')).toBeNull()
      expect(await preRes.text()).not.toContain('sendBeacon')

      // View beacon dropped with 204
      const viewRes = await app.fetch(new Request('http://localhost/_pru/analytics/view', {
        method: 'POST',
        headers: gpc,
        body: '/about',
      }))
      expect(viewRes.status).toBe(204)

      // Event & vitals dropped before JSON parsing with dev log
      const evRes = await app.fetch(new Request('http://localhost/_pru/analytics/event', {
        method: 'POST',
        headers: { ...gpc, 'content-type': 'application/json' },
        body: '{invalid',
      }))
      expect(evRes.status).toBe(204)

      const vitRes = await app.fetch(new Request('http://localhost/_pru/analytics/vitals', {
        method: 'POST',
        headers: { ...gpc, 'content-type': 'application/json' },
        body: '{invalid',
      }))
      expect(vitRes.status).toBe(204)

      // Consent-gated vitals.js returns empty script under Sec-GPC: 1
      const jsRes = await app.get('/_pru/analytics/vitals.js', gpc)
      expect(jsRes.status).toBe(200)
      expect(jsRes.headers.get('etag')).toBe('"off"')
      expect(await jsRes.text()).toBe('')

      expect(views).toHaveLength(0)
      expect(events).toHaveLength(0)
      expect(vitals).toHaveLength(0)
      const lines = warn.mock.calls.map(c => String(c[0]))
      expect(lines).toContain('@prunellejs/analytics: dropped event: Sec-GPC enabled')
      expect(lines).toContain('@prunellejs/analytics: dropped vital: Sec-GPC enabled')

      // Sec-GPC: 0 still counts normally
      const okRes = await app.get('/', { 'user-agent': FIREFOX, 'sec-gpc': '0', cookie })
      expect(okRes.status).toBe(200)
      expect(views).toHaveLength(1)
    }
    finally {
      warn.mockRestore()
      await app.app.dispose?.()
    }
  })

  test('supports no-JS opt-back-in via POST /_pru/analytics/opt-out (_action=opt-in, opt=in, multipart, JSON, query) while keeping DELETE', async () => {
    const views: AnalyticsPageview[] = []
    const app = await testApp({
      root: makeApp('prunelle-analytics-388-optin-'),
      site: 'https://example.com',
      plugins: [
        analytics({
          provider: custom({ requiresConsent: false, sendPageview: pv => { views.push(pv) } }),
        }),
      ],
    })
    try {
      const csrf = { origin: 'http://localhost' }

      // Cross-origin POST still blocked by CSRF
      const crossOrigin = await app.fetch(new Request('http://localhost/_pru/analytics/opt-out', {
        method: 'POST',
        headers: { 'origin': 'https://evil.example', 'content-type': 'application/x-www-form-urlencoded' },
        body: '_action=opt-in',
      }))
      expect(crossOrigin.status).toBe(403)

      // 1. Plain form POST opts out
      const optOut = await app.fetch(new Request('http://localhost/_pru/analytics/opt-out', {
        method: 'POST',
        headers: { ...csrf, 'content-type': 'application/x-www-form-urlencoded', 'accept': 'text/html', 'referer': 'http://localhost/privacy' },
        body: '',
      }))
      expect(optOut.status).toBe(303)
      expect(optOut.headers.get('location')).toBe('/privacy')
      const outCookie = optOut.headers.get('set-cookie')!
      expect(outCookie).toContain('pru_no_count=1')

      // 2. No-JS form POST with _action=opt-in clears cookie and redirects back
      const optInAction = await app.fetch(new Request('http://localhost/_pru/analytics/opt-out', {
        method: 'POST',
        headers: { ...csrf, 'content-type': 'application/x-www-form-urlencoded', 'accept': 'text/html', 'referer': 'http://localhost/privacy?ok=1', 'cookie': outCookie.split(';')[0]! },
        body: '_action=opt-in',
      }))
      expect(optInAction.status).toBe(303)
      expect(optInAction.headers.get('location')).toBe('/privacy?ok=1')
      expect(optInAction.headers.get('set-cookie')).toContain('pru_no_count=;')

      // 3. No-JS form POST with opt=in clears cookie
      const optInShort = await app.fetch(new Request('http://localhost/_pru/analytics/opt-out', {
        method: 'POST',
        headers: { ...csrf, 'content-type': 'application/x-www-form-urlencoded', 'accept': 'text/html', 'referer': 'http://localhost/settings' },
        body: 'opt=in',
      }))
      expect(optInShort.status).toBe(303)
      expect(optInShort.headers.get('location')).toBe('/settings')
      expect(optInShort.headers.get('set-cookie')).toContain('pru_no_count=;')

      // 4. Multipart form POST with _action=opt-in clears cookie
      const fd = new FormData()
      fd.set('_action', 'opt-in')
      const optInMulti = await app.fetch(new Request('http://localhost/_pru/analytics/opt-out', {
        method: 'POST',
        headers: csrf,
        body: fd,
      }))
      expect(optInMulti.status).toBe(204)
      expect(optInMulti.headers.get('set-cookie')).toContain('pru_no_count=;')

      // 5. JSON POST with { _action: 'opt-in' } and { opt: 'in' } clears cookie
      const optInJson = await app.post('/_pru/analytics/opt-out', { _action: 'opt-in' }, csrf)
      expect(optInJson.status).toBe(204)
      expect(optInJson.headers.get('set-cookie')).toContain('pru_no_count=;')

      const optInJsonShort = await app.post('/_pru/analytics/opt-out', { opt: 'in' }, csrf)
      expect(optInJsonShort.status).toBe(204)
      expect(optInJsonShort.headers.get('set-cookie')).toContain('pru_no_count=;')

      // 6. Query param POST /_pru/analytics/opt-out?opt=in clears cookie
      const optInQuery = await app.fetch(new Request('http://localhost/_pru/analytics/opt-out?opt=in', {
        method: 'POST',
        headers: csrf,
      }))
      expect(optInQuery.status).toBe(204)
      expect(optInQuery.headers.get('set-cookie')).toContain('pru_no_count=;')

      // 7. DELETE continues to clear cookie
      const del = await app.fetch(new Request('http://localhost/_pru/analytics/opt-out', {
        method: 'DELETE',
        headers: csrf,
      }))
      expect(del.status).toBe(204)
      expect(del.headers.get('set-cookie')).toContain('pru_no_count=;')
    }
    finally {
      await app.app.dispose?.()
    }
  })
})

describe('#388 non-blocking event & vitals handlers', () => {
  test('event and vitals endpoints return 202 immediately without awaiting slow providers, honor maxPending, and flush on shutdown', async () => {
    const eventResolvers: Array<() => void> = []
    const vitalResolvers: Array<() => void> = []
    let eventsCompleted = 0
    let vitalsCompleted = 0
    const errors: Array<{ kind: string, message: string }> = []

    const app = await testApp({
      root: makeApp('prunelle-analytics-388-nonblocking-'),
      site: 'https://example.com',
      plugins: [
        analytics({
          provider: custom({
            requiresConsent: false,
            sendPageview() {},
            sendEvent(ev) {
              if (ev.name === 'fail_ev')
                return Promise.reject(new Error('upstream event down'))
              return new Promise<void>((resolve) => {
                eventResolvers.push(() => {
                  eventsCompleted++
                  resolve()
                })
              })
            },
            sendVital() {
              return new Promise<void>((resolve) => {
                vitalResolvers.push(() => {
                  vitalsCompleted++
                  resolve()
                })
              })
            },
          }),
          webVitals: {
            onVital() {
              return new Promise<void>((resolve) => {
                vitalResolvers.push(() => {
                  vitalsCompleted++
                  resolve()
                })
              })
            },
          },
          maxPending: 4,
          onError: (err, kind) => {
            errors.push({ kind, message: err instanceof Error ? err.message : String(err) })
          },
        }),
      ],
    })

    // Event endpoint returns 202 immediately even though sendEvent is still pending!
    const evRes = await app.post('/_pru/analytics/event', { name: 'slow_event' })
    expect(evRes.status).toBe(202)
    expect(eventResolvers).toHaveLength(1)
    expect(eventsCompleted).toBe(0)

    // Vitals endpoint with 3 metrics dispatches concurrently up to maxPending (1 event + 3 vitals = 4 slots) and returns 202 immediately!
    const vitRes = await app.post('/_pru/analytics/vitals', [
      { name: 'LCP', value: 1200, path: '/' },
      { name: 'CLS', value: 0.02, path: '/' },
      { name: 'FCP', value: 800, path: '/' },
    ])
    expect(vitRes.status).toBe(202)
    // 1 slot used by slow_event, 3 slots remaining out of maxPending=4 -> excess dropped cleanly
    expect(vitalResolvers).toHaveLength(3)
    expect(vitalsCompleted).toBe(0)

    // Release all pending tasks so slots free up
    for (const r of eventResolvers.splice(0))
      r()
    for (const r of vitalResolvers.splice(0))
      r()
    await Promise.resolve()
    await Promise.resolve()
    expect(eventsCompleted).toBe(1)
    expect(vitalsCompleted).toBe(3)

    // Async provider error is forwarded to onError without failing the 202 response
    const failRes = await app.post('/_pru/analytics/event', { name: 'fail_ev' })
    expect(failRes.status).toBe(202)
    await Promise.resolve()
    await Promise.resolve()
    expect(errors).toEqual([{ kind: 'event', message: 'upstream event down' }])

    // In-flight event is flushed cleanly on dispose() (api.onShutdown)
    const finalRes = await app.post('/_pru/analytics/event', { name: 'flush_me' })
    expect(finalRes.status).toBe(202)
    expect(eventResolvers).toHaveLength(1)
    let disposed = false
    const disposePromise = Promise.resolve(app.app.dispose?.()).then(() => { disposed = true })
    await Promise.resolve()
    expect(disposed).toBe(false)
    eventResolvers.shift()!()
    await disposePromise
    expect(disposed).toBe(true)
    expect(eventsCompleted).toBe(2)
  })
})

describe('#388 Umami url, prerender document.referrer, Web Vitals accuracy & dynamic consent tag', () => {
  test('Umami sends the path with its allowed query, not the absolute URL, for pageviews and events', async () => {
    const sent: Array<Record<string, unknown>> = []
    const app = await testApp({
      root: makeApp('prunelle-analytics-388-umami-'),
      site: 'https://example.com',
      plugins: [
        analytics({
          provider: umami({
            websiteId: 'site-388',
            host: 'https://umami.example.com',
            fetch: async (_input, init) => {
              sent.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
              return new Response('ok', { status: 202 })
            },
          }),
          includeQueryParams: ['utm_source', 'utm_campaign'],
        }),
      ],
    })
    try {
      await app.get('/?utm_source=newsletter&secret=drop&utm_campaign=launch', { 'user-agent': FIREFOX })
      await app.post('/_pru/analytics/event', {
        name: 'signup',
        url: 'https://example.com/about?utm_source=blog&token=secret',
      })

      expect(sent).toHaveLength(2)
      expect((sent[0]!.payload as Record<string, unknown>).url).toBe('/?utm_source=newsletter&utm_campaign=launch')
      expect((sent[1]!.payload as Record<string, unknown>).url).toBe('/about?utm_source=blog')
    }
    finally {
      await app.app.dispose?.()
    }
  })

  test('prerender beacon sends document.referrer so countPageview records true referrer instead of target page Referer header', async () => {
    const views: AnalyticsPageview[] = []
    const app = await testApp({
      root: makeApp('prunelle-analytics-388-prerender-ref-'),
      site: 'https://example.com',
      plugins: [
        analytics({
          provider: custom({ requiresConsent: false, sendPageview: pv => { views.push(pv) } }),
        }),
      ],
    })
    try {
      const pre = await app.get('/about', { 'user-agent': FIREFOX, 'sec-purpose': 'prefetch;prerender' })
      const html = await pre.text()
      const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]!).find(s => s.includes('sendBeacon'))!
      expect(script).toBeDefined()

      // Execute beacon script with document.referrer pointing to referring search page
      const beacons: Array<{ url: string, body: string }> = []
      let onActivate: (() => void) | undefined
      const fakeDoc = {
        prerendering: true,
        referrer: 'https://search.example/results?q=private-query',
        addEventListener(type: string, fn: () => void) {
          if (type === 'prerenderingchange')
            onActivate = fn
        },
      }
      // eslint-disable-next-line no-new-func
      new Function('document', 'navigator', 'location', script)(
        fakeDoc,
        { sendBeacon(url: string, body: string) { beacons.push({ url, body }); return true } },
        { pathname: '/about', search: '?utm=1' },
      )
      fakeDoc.prerendering = false
      onActivate!()

      expect(beacons).toHaveLength(1)
      expect(JSON.parse(beacons[0]!.body)).toEqual({
        path: '/about?utm=1',
        referrer: 'https://search.example/results?q=private-query',
      })

      // Browser sends target page URL as HTTP Referer header when firing beacon from /about!
      const res1 = await app.fetch(new Request(`http://localhost${beacons[0]!.url}`, {
        method: 'POST',
        headers: { 'origin': 'http://localhost', 'user-agent': FIREFOX, 'referer': 'https://example.com/about' },
        body: beacons[0]!.body,
      }))
      expect(res1.status).toBe(204)
      expect(views).toHaveLength(1)
      expect(views[0]!.path).toBe('/about')
      // True referring page (query stripped), NOT https://example.com/about!
      expect(views[0]!.referrer).toBe('https://search.example/results')

      // Direct navigation (empty document.referrer) must NOT fall back to target page's HTTP Referer header!
      const resDirect = await app.fetch(new Request('http://localhost/_pru/analytics/view', {
        method: 'POST',
        headers: { 'origin': 'http://localhost', 'user-agent': FIREFOX, 'referer': 'https://example.com/about' },
        body: JSON.stringify({ path: '/about', referrer: '' }),
      }))
      expect(resDirect.status).toBe(204)
      expect(views).toHaveLength(2)
      expect(views[1]!.referrer).toBeUndefined()

      // Invalid JSON view payloads rejected with 400
      for (const bad of ['{bad', '{"path":"//evil.example"}', '{"path":"/about","referrer":123}', `{"path":"/about","referrer":"https://a.example/${'x'.repeat(2000)}"}`]) {
        const badRes = await app.fetch(new Request('http://localhost/_pru/analytics/view', {
          method: 'POST',
          headers: { 'origin': 'http://localhost', 'user-agent': FIREFOX },
          body: bad,
        }))
        expect(badRes.status).toBe(400)
      }
      expect(views).toHaveLength(2)
    }
    finally {
      await app.app.dispose?.()
    }
  })

  test('Web Vitals script stops LCP on first user input (keydown/pointerdown) and measures <40ms INP + interactionCount accurately', async () => {
    const script = buildWebVitalsScript('/_pru/analytics/vitals')
    expect(Buffer.byteLength(script, 'utf8')).toBeLessThan(1500)

    interface MockEntry {
      name?: string
      startTime?: number
      value?: number
      hadRecentInput?: boolean
      interactionId?: number
      duration?: number
    }

    async function runHarness(setup: (h: {
      emit: (type: string, entries: MockEntry[]) => void
      trigger: (event: string) => void
      setTakeRecords: (type: string, entries: MockEntry[]) => void
      disconnected: Set<string>
      observeOpts: Map<string, Record<string, unknown>>
      document: { visibilityState: string }
    }) => void, interactionCount?: number) {
      const observers = new Map<string, (entries: MockEntry[]) => void>()
      const pendingRecords = new Map<string, MockEntry[]>()
      const disconnected = new Set<string>()
      const observeOpts = new Map<string, Record<string, unknown>>()
      const listeners = new Map<string, Array<{ fn: () => void, once: boolean }>>()
      const beacons: Array<{ name: string, value: number, rating: string }> = []

      class MockPerformanceObserver {
        private type = ''
        private cb: (list: { getEntries: () => MockEntry[] }) => void
        constructor(cb: (list: { getEntries: () => MockEntry[] }) => void) {
          this.cb = cb
        }

        observe(opts: Record<string, unknown>): void {
          this.type = String(opts.type)
          observeOpts.set(this.type, opts)
          observers.set(this.type, (entries) => {
            if (!disconnected.has(this.type))
              this.cb({ getEntries: () => entries })
          })
        }

        takeRecords(): MockEntry[] {
          const out = pendingRecords.get(this.type) ?? []
          pendingRecords.set(this.type, [])
          return out
        }

        disconnect(): void {
          disconnected.add(this.type)
        }
      }

      const fakeDocument = { visibilityState: 'visible' }
      const fakePerformance = {
        getEntriesByType: () => [],
        ...(interactionCount !== undefined ? { interactionCount } : {}),
      }
      const fakeAddEventListener = (event: string, fn: () => void, opts?: boolean | { once?: boolean }): void => {
        const list = listeners.get(event) ?? []
        list.push({ fn, once: typeof opts === 'object' && opts !== null && opts.once === true })
        listeners.set(event, list)
      }
      const trigger = (event: string): void => {
        const list = listeners.get(event) ?? []
        const remaining: typeof list = []
        for (const item of list) {
          item.fn()
          if (!item.once)
            remaining.push(item)
        }
        listeners.set(event, remaining)
      }

      // eslint-disable-next-line no-new-func
      new Function(
        'PerformanceObserver',
        'performance',
        'navigator',
        'location',
        'document',
        'addEventListener',
        'fetch',
        'Math',
        script,
      )(
        MockPerformanceObserver,
        fakePerformance,
        {
          sendBeacon(_url: string, blob: Blob) {
            void blob.text().then(txt => beacons.push(...(JSON.parse(txt) as Array<{ name: string, value: number, rating: string }>)))
            return true
          },
        },
        { pathname: '/v' },
        fakeDocument,
        fakeAddEventListener,
        async () => new Response(null, { status: 202 }),
        { random: () => 0.5 },
      )

      setup({
        emit: (type, entries) => observers.get(type)?.(entries),
        trigger,
        setTakeRecords: (type, entries) => pendingRecords.set(type, entries),
        disconnected,
        observeOpts,
        document: fakeDocument,
      })

      fakeDocument.visibilityState = 'hidden'
      trigger('visibilitychange')
      await new Promise(resolve => setTimeout(resolve, 10))
      return Object.fromEntries(beacons.map(b => [b.name, { value: b.value, rating: b.rating }]))
    }

    // 1. LCP stops on pointerdown (flushing pending takeRecords first) and ignores late LCP entries
    let lcpDisconnectedOnPointer = false
    const pointerRes = await runHarness((h) => {
      h.emit('largest-contentful-paint', [{ startTime: 900 }])
      h.setTakeRecords('largest-contentful-paint', [{ startTime: 1150 }])
      h.trigger('pointerdown')
      lcpDisconnectedOnPointer = h.disconnected.has('largest-contentful-paint')
      // Late LCP entry after user interaction must be ignored
      h.emit('largest-contentful-paint', [{ startTime: 4500 }])
    })
    expect(lcpDisconnectedOnPointer).toBe(true)
    expect(pointerRes.LCP).toEqual({ value: 1150, rating: 'good' })

    // 2. LCP also stops on keydown
    let lcpDisconnectedOnKey = false
    const keyRes = await runHarness((h) => {
      h.emit('largest-contentful-paint', [{ startTime: 1300 }])
      h.trigger('keydown')
      lcpDisconnectedOnKey = h.disconnected.has('largest-contentful-paint')
      h.emit('largest-contentful-paint', [{ startTime: 3900 }])
    })
    expect(lcpDisconnectedOnKey).toBe(true)
    expect(keyRes.LCP).toEqual({ value: 1300, rating: 'good' })

    // 3. INP does NOT filter out <40ms interactions (durationThreshold is 0, not 40)
    let eventThreshold: unknown
    const fastInpRes = await runHarness((h) => {
      eventThreshold = h.observeOpts.get('event')?.durationThreshold
      // 49 fast 16ms interactions + 1 slow 600ms outlier -> p98 = 16ms (good)
      const events: MockEntry[] = [{ interactionId: 1, duration: 600 }]
      for (let id = 2; id <= 50; id++)
        events.push({ interactionId: id, duration: 16 })
      h.emit('event', events)
    })
    expect(eventThreshold).toBe(0)
    expect(fastInpRes.INP).toEqual({ value: 16, rating: 'good' })

    // 4. INP uses performance.interactionCount when larger than observed entries
    const countInpRes = await runHarness((h) => {
      h.emit('event', [
        { interactionId: 1, duration: 600 },
        { interactionId: 2, duration: 320 },
        { interactionId: 3, duration: 24 },
      ])
    }, 100)
    // With 100 total interactions, floor(100 / 50) = 2 -> picks 3rd slowest (24ms)
    expect(countInpRes.INP).toEqual({ value: 24, rating: 'good' })
  })

  test('under consent, dynamic pages omit /_pru/analytics/vitals.js until consent is granted while prerendered and cached pages keep it', async () => {
    const app = await testApp({
      root: makeApp('prunelle-analytics-388-dynamic-vitals-'),
      consent: { categories: ['analytics'] },
      plugins: [
        analytics({
          provider: custom({ requiresConsent: true, sendPageview() {} }),
          webVitals: true,
        }),
      ],
    })
    try {
      const vitalsTag = '<script defer src="/_pru/analytics/vitals.js"></script>'

      // Before consent: dynamic page omits the vitals tag completely (0 extra requests!)
      const dynBefore = await (await app.get('/')).text()
      expect(dynBefore).not.toContain(vitalsTag)

      // Prerendered and cached pages keep the consent-gated script route so shared HTML works for everyone
      const preBefore = await (await app.get('/about')).text()
      expect(preBefore).toContain(vitalsTag)
      const cachedBefore = await (await app.get('/cached')).text()
      expect(cachedBefore).toContain(vitalsTag)

      // After consent is granted: dynamic page includes the vitals tag (once, not duplicated on cached pages)
      await app.post('/_pru/consent', { categories: ['analytics'] })
      const cookie = `pru_consent=${encodeURIComponent(app.cookies.get('pru_consent')!)}`

      const dynAfter = await (await app.get('/', { cookie })).text()
      expect(dynAfter).toContain(vitalsTag)

      // Cached page does not get a duplicate script tag when visited with consent
      const cachedAfter = await (await app.get('/cached', { cookie })).text()
      expect(cachedAfter.split(vitalsTag)).toHaveLength(2)

      // If the visitor has opted out, dynamic page omits the vitals tag even with consent
      const optOut = await app.post('/_pru/analytics/opt-out', {}, { origin: 'http://localhost' })
      const optOutCookie = optOut.headers.get('set-cookie')!.split(';')[0]!
      const dynOptedOut = await (await app.get('/', { cookie: `${cookie}; ${optOutCookie}` })).text()
      expect(dynOptedOut).not.toContain(vitalsTag)
    }
    finally {
      await app.app.dispose?.()
    }
  })
})

describe('#443 vitals tag in a static export', () => {
  type BuildCtx = Parameters<NonNullable<ReturnType<typeof analytics>['build']>>[0]

  async function tagsAdded(isStatic: boolean): Promise<string[]> {
    const tags: string[] = []
    const ctx = {
      isStatic,
      site: undefined,
      routes: [{ path: '/about', prerender: true }],
      addRouteHead: (_path: string, tag: string) => tags.push(tag),
      addHead: (tag: string) => tags.push(tag),
      emitAsset: () => '/x.js',
    } as unknown as BuildCtx
    await analytics({ provider: custom({ requiresConsent: true, sendPageview() {} }), webVitals: true }).build?.(ctx)
    return tags
  }

  test('a consent-gated tag pointing at the server-answered vitals.js is not injected when there is no server', async () => {
    expect(await tagsAdded(false)).toEqual(['<script defer src="/_pru/analytics/vitals.js"></script>'])
    expect(await tagsAdded(true)).toEqual([])
  })
})
