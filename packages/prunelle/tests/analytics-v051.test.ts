// Security, privacy, resilience, and Web Vitals hardening tests for @prunellejs/analytics (#58).

import type { AnalyticsEvent, AnalyticsPageview, WebVitalMetric } from '@prunellejs/analytics'
import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  analytics,
  buildWebVitalsScript,
  custom,
  DEFAULT_RATE_LIMIT,
  plausible,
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

function makeAppDir(prefix: string): string {
  const dir = makeTemp(prefix)
  mkdirSync(join(dir, 'src/routes/auth'), { recursive: true })
  writeFileSync(join(dir, 'src/routes/index.tsx'), `
export default function Home() {
  return <main><h1>Home</h1></main>
}
`)
  writeFileSync(join(dir, 'src/routes/search.tsx'), `
export default function Search() {
  return <main><h1>Search</h1></main>
}
`)
  writeFileSync(join(dir, 'src/routes/author.tsx'), `
export default function Author() {
  return <main><h1>Author</h1></main>
}
`)
  writeFileSync(join(dir, 'src/routes/auth/verify.tsx'), `
export default function Verify() {
  return <main><h1>Verify</h1></main>
}
`)
  writeFileSync(join(dir, 'src/routes/auth/index.tsx'), `
export default function AuthIndex() {
  return <main><h1>Auth</h1></main>
}
`)
  return dir
}

describe('@prunellejs/analytics query stripping & sensitive path exclusion (#58)', () => {
  test('strips query strings from pageviews, events, and referrers by default, and excludes /auth paths', async () => {
    const dir = makeAppDir('prunelle-analytics-qs-')
    const pageviews: AnalyticsPageview[] = []
    const events: AnalyticsEvent[] = []

    const app = await testApp({
      root: dir,
      site: 'https://example.com',
      plugins: [
        analytics({
          provider: custom({ requiresConsent: false,
            sendPageview: pv => { pageviews.push(pv) },
            sendEvent: ev => { events.push(ev) },
          }),
          exclude: ['/admin'],
        }),
      ],
    })

    const res1 = await app.get('/search?q=medical+condition&token=super-secret-token', {
      'user-agent': 'Mozilla/5.0 Firefox/128.0',
      'referer': 'https://example.com/auth/verify?token=leaked-in-referer',
    })
    expect(res1.status).toBe(200)

    // /auth and /auth/* are excluded by default even when custom `exclude` is supplied
    expect((await app.get('/auth', { 'user-agent': 'Mozilla/5.0' })).status).toBe(200)
    expect((await app.get('/auth/verify?token=magic123', { 'user-agent': 'Mozilla/5.0' })).status).toBe(200)

    // /author is NOT excluded by /auth prefix rule
    expect((await app.get('/author?ref=secret', { 'user-agent': 'Mozilla/5.0' })).status).toBe(200)

    // Events also strip query strings by default
    const evRes = await app.post('/_pru/analytics/event', {
      name: 'click',
      url: 'https://example.com/search?q=private&token=xyz',
    })
    expect(evRes.status).toBe(202)

    expect(pageviews).toHaveLength(2)
    expect(pageviews[0]!.url).toBe('https://example.com/search')
    expect(pageviews[0]!.path).toBe('/search')
    expect(pageviews[0]!.referrer).toBe('https://example.com/auth/verify')
    expect(pageviews[1]!.url).toBe('https://example.com/author')
    expect(pageviews[1]!.path).toBe('/author')

    expect(events).toHaveLength(1)
    expect(events[0]!.url).toBe('https://example.com/search')
    expect(events[0]!.path).toBe('/search')

    await app.app.dispose?.()
  })

  test('includeQueryParams allowlist preserves only named params and strips query strings when site is unset', async () => {
    const dir = makeAppDir('prunelle-analytics-allowqs-')
    const pageviews: AnalyticsPageview[] = []

    const app = await testApp({
      root: dir,
      plugins: [
        analytics({
          provider: custom({ requiresConsent: false,
            sendPageview: pv => { pageviews.push(pv) },
          }),
          includeQueryParams: ['utm_source', 'utm_medium'],
        }),
      ],
    })

    const res = await app.get('/search?utm_source=newsletter&token=secret&q=pii&utm_medium=email', {
      'user-agent': 'Mozilla/5.0 Firefox/128.0',
    })
    expect(res.status).toBe(200)
    expect(pageviews).toHaveLength(1)
    expect(pageviews[0]!.url).toBe('http://localhost/search?utm_source=newsletter&utm_medium=email')
    expect(pageviews[0]!.url).not.toContain('token')
    expect(pageviews[0]!.url).not.toContain('pii')

    await app.app.dispose?.()
  })
})

describe('@prunellejs/analytics consent boundary fixes (#58)', () => {
  test('createVitalsHandler checks ctx.consent before both onVital and provider.sendVital', async () => {
    const dir = makeAppDir('prunelle-analytics-vitals-consent-')
    const onVitalCalls: WebVitalMetric[] = []
    const providerVitalCalls: WebVitalMetric[] = []

    const app = await testApp({
      root: dir,
      consent: { categories: ['analytics'] },
      plugins: [
        analytics({
          provider: custom({
            requiresConsent: true,
            sendPageview() {},
            sendVital: v => { providerVitalCalls.push(v) },
          }),
          webVitals: {
            onVital: v => { onVitalCalls.push(v) },
          },
        }),
      ],
    })

    // Without consent: 204 and NEITHER onVital NOR provider.sendVital is called
    const blocked = await app.post('/_pru/analytics/vitals', {
      name: 'LCP',
      value: 1500,
      path: '/search?token=should-be-stripped',
    })
    expect(blocked.status).toBe(204)
    expect(onVitalCalls).toHaveLength(0)
    expect(providerVitalCalls).toHaveLength(0)

    // Grant analytics consent -> both callbacks run, and path query string is stripped
    const grant = await app.post('/_pru/consent', { categories: ['analytics'] })
    expect(grant.status).toBe(200)

    const allowed = await app.post('/_pru/analytics/vitals', {
      name: 'LCP',
      value: 1500,
      path: '/search?token=should-be-stripped',
    })
    expect(allowed.status).toBe(202)
    expect(onVitalCalls).toHaveLength(1)
    expect(onVitalCalls[0]!.path).toBe('/search')
    expect(providerVitalCalls).toHaveLength(1)
    expect(providerVitalCalls[0]!.path).toBe('/search')

    await app.app.dispose?.()
  })

  test('plausible() defaults requiresConsent to true for third-party plausible.io and undefined for custom hosts', async () => {
    const cloud = plausible({ domain: 'example.com' })
    const cloudExplicitHost = plausible({ domain: 'example.com', host: 'https://plausible.io' })
    const cloudOptOut = plausible({ domain: 'example.com', requiresConsent: false })
    const selfHosted = plausible({ domain: 'example.com', host: 'https://stats.example.com' })

    expect(cloud.requiresConsent).toBe(true)
    expect(cloudExplicitHost.requiresConsent).toBe(true)
    expect(cloudOptOut.requiresConsent).toBe(false)
    expect(selfHosted.requiresConsent).toBeUndefined()

    // Verify cloud plausible actually blocks pageviews without consent
    const dir = makeAppDir('prunelle-analytics-plausible-cloud-')
    const calls: string[] = []
    const app = await testApp({
      root: dir,
      consent: { categories: ['analytics'] },
      plugins: [
        analytics({
          provider: plausible({
            domain: 'example.com',
            fetch: async (input) => {
              calls.push(String(input))
              return new Response('ok', { status: 202 })
            },
          }),
        }),
      ],
    })

    await app.get('/', { 'user-agent': 'Mozilla/5.0' })
    expect(calls).toHaveLength(0)

    await app.post('/_pru/consent', { categories: ['analytics'] })
    await app.get('/', { 'user-agent': 'Mozilla/5.0' })
    expect(calls).toHaveLength(1)
    expect(calls[0]).toBe('https://plausible.io/api/event')

    await app.app.dispose?.()
  })
})

describe('@prunellejs/analytics same-origin event URL confinement (#58)', () => {
  test('confines event location to ctx.url.origin when site is unset', async () => {
    const dir = makeAppDir('prunelle-analytics-origin-')
    const events: AnalyticsEvent[] = []

    const app = await testApp({
      root: dir,
      plugins: [
        analytics({
          provider: custom({ requiresConsent: false,
            sendPageview() {},
            sendEvent: ev => { events.push(ev) },
          }),
        }),
      ],
    })

    // Cross-origin absolute URL cannot hijack hostname or url
    expect((await app.post('/_pru/analytics/event', {
      name: 'spoof_abs',
      url: 'https://evil.com/phish?token=1',
    })).status).toBe(202)

    // Protocol-relative URL cannot hijack hostname or url
    expect((await app.post('/_pru/analytics/event', {
      name: 'spoof_proto_rel',
      url: '//evil.com/phish',
    })).status).toBe(202)

    // Non-HTTP scheme rejected safely
    expect((await app.post('/_pru/analytics/event', {
      name: 'spoof_js',
      url: 'javascript:alert(1)',
    })).status).toBe(202)

    // Same-origin relative path and same-origin absolute URL still work
    expect((await app.post('/_pru/analytics/event', {
      name: 'rel_ok',
      url: '/checkout?secret=1',
    })).status).toBe(202)
    expect((await app.post('/_pru/analytics/event', {
      name: 'same_origin_ok',
      url: 'http://localhost/pricing',
    })).status).toBe(202)

    expect(events).toHaveLength(5)
    for (const ev of events.slice(0, 3)) {
      expect(ev.hostname).toBe('localhost')
      expect(ev.url).toBe('http://localhost/')
      expect(ev.path).toBe('/')
    }
    expect(events[3]!.hostname).toBe('localhost')
    expect(events[3]!.url).toBe('http://localhost/checkout')
    expect(events[3]!.path).toBe('/checkout')
    expect(events[4]!.hostname).toBe('localhost')
    expect(events[4]!.url).toBe('http://localhost/pricing')
    expect(events[4]!.path).toBe('/pricing')

    await app.app.dispose?.()
  })
})

describe('@prunellejs/analytics default rate limiting & bounded outbound concurrency (#58)', () => {
  test('applies default rateLimit on event and vitals endpoints and supports override / false', async () => {
    const dir = makeAppDir('prunelle-analytics-ratelimit-')

    // Default rateLimit rejects once DEFAULT_RATE_LIMIT.max is exceeded
    const appDefault = await testApp({
      root: dir,
      plugins: [
        analytics({
          provider: custom({ requiresConsent: false, sendPageview() {} }),
          webVitals: true,
        }),
      ],
    })
    for (let i = 0; i < DEFAULT_RATE_LIMIT.max; i++) {
      const r = await appDefault.post('/_pru/analytics/event', { name: 'ping' })
      expect(r.status).toBe(202)
    }
    const overLimit = await appDefault.post('/_pru/analytics/event', { name: 'ping' })
    expect(overLimit.status).toBe(429)

    // Vitals endpoint has its own limiter
    const firstVital = await appDefault.post('/_pru/analytics/vitals', { name: 'LCP', value: 1200 })
    expect(firstVital.status).toBe(202)
    await appDefault.app.dispose?.()

    // Explicit rateLimit: false disables rate limiting
    const appUnbounded = await testApp({
      root: dir,
      plugins: [
        analytics({
          provider: custom({ requiresConsent: false, sendPageview() {} }),
          rateLimit: false,
        }),
      ],
    })
    for (let i = 0; i < DEFAULT_RATE_LIMIT.max + 5; i++) {
      const r = await appUnbounded.post('/_pru/analytics/event', { name: 'ping' })
      expect(r.status).toBe(202)
    }
    await appUnbounded.app.dispose?.()
  })

  test('bounds concurrent in-flight provider requests via maxPending and drops excess cleanly', async () => {
    expect(() => analytics({
      provider: custom({ requiresConsent: false, sendPageview() {} }),
      maxPending: 0,
    })).toThrow(/prunelle:/)

    const dir = makeAppDir('prunelle-analytics-concurrency-')
    const resolvers: (() => void)[] = []
    let active = 0
    let maxSeenActive = 0
    let started = 0

    const app = await testApp({
      root: dir,
      plugins: [
        analytics({
          provider: custom({ requiresConsent: false,
            sendPageview() {
              started++
              active++
              if (active > maxSeenActive)
                maxSeenActive = active
              return new Promise<void>((resolve) => {
                resolvers.push(() => {
                  active--
                  resolve()
                })
              })
            },
          }),
          maxPending: 3,
        }),
      ],
    })

    // Fire 10 concurrent pageviews while provider holds promises open
    for (let i = 0; i < 10; i++) {
      const res = await app.get('/', { 'user-agent': 'Mozilla/5.0' })
      expect(res.status).toBe(200)
    }

    expect(started).toBe(3)
    expect(maxSeenActive).toBe(3)
    expect(resolvers).toHaveLength(3)

    // Release all in-flight promises -> new pageview is admitted again
    for (const r of resolvers.splice(0))
      r()
    await Promise.resolve()
    await Promise.resolve()

    const resAfter = await app.get('/', { 'user-agent': 'Mozilla/5.0' })
    expect(resAfter.status).toBe(200)
    expect(started).toBe(4)

    for (const r of resolvers.splice(0))
      r()
    await app.app.dispose?.()
  })
})

describe('@prunellejs/analytics Web Vitals CLS session windows & INP p98 (#58)', () => {
  interface MockEntry {
    name?: string
    startTime: number
    value?: number
    hadRecentInput?: boolean
    interactionId?: number
    duration?: number
  }

  let beaconCount = 0
  let beaconPaths: string[] = []

  async function runVitalsScript(entriesByType: Record<string, MockEntry[]>, sample: { rate?: number, random?: number, navigateTo?: string } = {}): Promise<Record<string, { value: number, rating: string }>> {
    const script = buildWebVitalsScript('/_pru/analytics/vitals', sample.rate)
    expect(Buffer.byteLength(script, 'utf8')).toBeLessThan(1500)

    const observers = new Map<string, (entries: MockEntry[]) => void>()
    const listeners = new Map<string, () => void>()
    const beacons: { name: string, value: number, rating: string, path?: string }[] = []
    beaconCount = 0
    beaconPaths = []

    class FakePerformanceObserver {
      private cb: (list: { getEntries: () => MockEntry[] }) => void
      constructor(cb: (list: { getEntries: () => MockEntry[] }) => void) {
        this.cb = cb
      }

      observe(opts: { type: string }): void {
        observers.set(opts.type, (entries) => {
          this.cb({ getEntries: () => entries })
        })
      }
    }

    const fakeDocument = { visibilityState: 'visible' }
    const fakeLocation = { pathname: '/test' }
    const fakePerformance = {
      getEntriesByType: () => [],
    }
    const fakeNavigator = {
      sendBeacon(_url: string, blob: Blob): boolean {
        beaconCount++
        void blob.text().then((txt) => {
          beacons.push(...[JSON.parse(txt) as { name: string, value: number, rating: string, path?: string }].flat())
        })
        return true
      },
    }
    const fakeAddEventListener = (event: string, fn: () => void): void => {
      listeners.set(event, fn)
    }

    const runner = new Function(
      'PerformanceObserver',
      'performance',
      'navigator',
      'location',
      'document',
      'addEventListener',
      'fetch',
      'Math',
      script,
    )
    runner(
      FakePerformanceObserver,
      fakePerformance,
      fakeNavigator,
      fakeLocation,
      fakeDocument,
      fakeAddEventListener,
      async () => new Response(null, { status: 202 }),
      { random: () => sample.random ?? 0.5 },
    )

    for (const [type, entries] of Object.entries(entriesByType)) {
      observers.get(type)?.(entries)
    }

    if (sample.navigateTo !== undefined)
      fakeLocation.pathname = sample.navigateTo
    fakeDocument.visibilityState = 'hidden'
    listeners.get('visibilitychange')?.()
    listeners.get('pagehide')?.()
    await new Promise(resolve => setTimeout(resolve, 10))

    const out: Record<string, { value: number, rating: string }> = {}
    for (const b of beacons) {
      out[b.name] = { value: b.value, rating: b.rating }
      beaconPaths.push(b.path ?? '')
    }
    return out
  }

  test('keeps the path the page loaded on when the URL changes before the beacon (#443)', async () => {
    await runVitalsScript({ 'largest-contentful-paint': [{ startTime: 1200 }] }, { navigateTo: '/after' })
    expect(beaconPaths.length).toBeGreaterThan(0)
    expect(new Set(beaconPaths)).toEqual(new Set(['/test']))
  })

  test('reports no CLS when no layout shift was observed (#443)', async () => {
    const metrics = await runVitalsScript({ 'largest-contentful-paint': [{ startTime: 1200 }] })
    expect(metrics.CLS).toBeUndefined()
  })

  test('sends every metric in one beacon when the page hides (#129)', async () => {
    const metrics = await runVitalsScript({
      'paint': [{ name: 'first-contentful-paint', startTime: 900 }],
      'largest-contentful-paint': [{ startTime: 1200 }],
      'layout-shift': [{ startTime: 100, value: 0.02, hadRecentInput: false }],
    })
    expect(Object.keys(metrics)).toEqual(['FCP', 'LCP', 'CLS'])
    expect(beaconCount).toBe(1)
  })

  test('a sample rate keeps a visit whose draw falls under it and drops the others (#129)', async () => {
    const entries = { 'largest-contentful-paint': [{ startTime: 1200 }] }
    expect(Object.keys(await runVitalsScript(entries, { rate: 0.25, random: 0.2 }))).toEqual(['LCP'])
    expect(await runVitalsScript(entries, { rate: 0.25, random: 0.25 })).toEqual({})
    expect(beaconCount).toBe(0)
    expect(buildWebVitalsScript('/v', 1)).toBe(buildWebVitalsScript('/v'))
  })

  test('computes CLS as max session window (<1s gap, <=5s duration) instead of lifetime sum', async () => {
    // Two separate windows split by >= 1s gap: window 1 = 0.08, window 2 = 0.06 (plus ignored recent input)
    const gapSplit = await runVitalsScript({
      'layout-shift': [
        { startTime: 100, value: 0.05, hadRecentInput: false },
        { startTime: 500, value: 0.03, hadRecentInput: false },
        { startTime: 600, value: 0.9, hadRecentInput: true },
        { startTime: 1600, value: 0.06, hadRecentInput: false },
      ],
    })
    expect(gapSplit.CLS).toEqual({ value: 0.08, rating: 'good' })

    // Window capped at 5s total duration: 7 shifts from t=0..4800 (0.35), then t=5600 starts new window (0.05)
    const fiveSecCap = await runVitalsScript({
      'layout-shift': [
        { startTime: 0, value: 0.05, hadRecentInput: false },
        { startTime: 800, value: 0.05, hadRecentInput: false },
        { startTime: 1600, value: 0.05, hadRecentInput: false },
        { startTime: 2400, value: 0.05, hadRecentInput: false },
        { startTime: 3200, value: 0.05, hadRecentInput: false },
        { startTime: 4000, value: 0.05, hadRecentInput: false },
        { startTime: 4800, value: 0.05, hadRecentInput: false },
        { startTime: 5600, value: 0.05, hadRecentInput: false },
      ],
    })
    expect(fiveSecCap.CLS).toEqual({ value: 0.35, rating: 'poor' })
  })

  test('computes INP as p98 over distinct interactions instead of raw max', async () => {
    // 49 fast interactions (48ms) + 1 slow outlier (600ms) with 3 events sharing the same interactionId
    const events: MockEntry[] = [
      { startTime: 10, interactionId: 1, duration: 120 },
      { startTime: 11, interactionId: 1, duration: 600 },
      { startTime: 12, interactionId: 1, duration: 80 },
    ]
    for (let id = 2; id <= 50; id++) {
      events.push({ startTime: id * 100, interactionId: id, duration: 48 })
    }

    const res = await runVitalsScript({ event: events })
    // With 50 distinct interactions, p98 ignores the single 600ms outlier -> 48ms (good)
    expect(res.INP).toEqual({ value: 48, rating: 'good' })
  })
})

describe('@prunellejs/analytics consentCategory, vitals.js ETag, and vital dedupe (#220)', () => {
  test('rejects consentCategory: "essential" upfront directing to requiresConsent: false', () => {
    expect(() => analytics({
      provider: custom({ sendPageview() {} }),
      consentCategory: 'essential',
    })).toThrow(/prunelle:.*requiresConsent: false/)
    expect(() => analytics({
      provider: custom({ sendPageview() {} }),
      consentCategory: ' Essential ',
    })).toThrow(/prunelle:.*requiresConsent: false/)
  })

  test('matches weak W/ and comma-separated If-None-Match headers on vitals.js', async () => {
    const dir = makeAppDir('prunelle-analytics-etag-220-')
    const app = await testApp({
      root: dir,
      consent: { categories: { analytics: 'Audience measurement' } },
      plugins: [
        analytics({
          provider: custom({ requiresConsent: true, sendPageview() {} }),
          webVitals: true,
        }),
      ],
    })
    try {
      const first = await app.get('/_pru/analytics/vitals.js')
      expect(first.status).toBe(200)
      const etag = first.headers.get('etag')!
      expect(etag).toBe('"off"')

      expect((await app.get('/_pru/analytics/vitals.js', { 'if-none-match': `W/${etag}` })).status).toBe(304)
      expect((await app.get('/_pru/analytics/vitals.js', { 'if-none-match': `"other", W/${etag}` })).status).toBe(304)
      expect((await app.get('/_pru/analytics/vitals.js', { 'if-none-match': '*' })).status).toBe(304)
    }
    finally {
      await app.app.dispose?.()
    }
  })

  test('deduplicates repeated WebVitalName entries in a single vitals beacon', async () => {
    const dir = makeAppDir('prunelle-analytics-dedupe-220-')
    const seen: WebVitalMetric[] = []
    const app = await testApp({
      root: dir,
      plugins: [
        analytics({
          provider: custom({ requiresConsent: false, sendPageview() {} }),
          webVitals: { onVital: v => { seen.push(v) } },
        }),
      ],
    })
    try {
      const res = await app.post('/_pru/analytics/vitals', [
        { name: 'LCP', value: 1200, path: '/' },
        { name: 'LCP', value: 1300, path: '/' },
        { name: 'LCP', value: 1400, path: '/' },
        { name: 'LCP', value: 1500, path: '/' },
        { name: 'CLS', value: 0.05, path: '/' },
      ])
      expect(res.status).toBe(202)
      expect(seen.map(v => [v.name, v.value])).toEqual([['LCP', 1200], ['CLS', 0.05]])
    }
    finally {
      await app.app.dispose?.()
    }
  })
})
