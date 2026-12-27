import type { PrunelleLocals, ServerAction } from '../src/server/index'
import { afterAll, afterEach, describe, expect, it, setSystemTime, spyOn } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Window } from 'happy-dom'
import { isUnsafeUrlAttr } from '../src/attrs'
import { build } from '../src/build/index'
import { defineIslandElement } from '../src/dom/island'
import { definePlugin } from '../src/plugins/index'
import { createServer, createServerFromEmbedded } from '../src/server/index'
import { ACTION_ERROR_COOKIE, action, hydrateActionErrorFlash } from '../src/server/action'
import { signPayload } from '../src/server/app-secret'
import { CSRF_FIELD, CSRF_HEADER, createCsrfToken, readCsrfToken, verifyCsrfToken } from '../src/server/csrf'
import { signFormTimestamp, verifyActionProtection, verifyFormTimestamp } from '../src/server/action-protect'
import { CookieStore } from '../src/server/cookies'
import { acceptsHtml, wantsJson } from '../src/server/http'
import { createRateLimitStore, hitFor, rateLimitAddress, rateLimitKey } from '../src/server/rate-limit'
import { readStringFields } from '../src/server/request-body'
import { inlineStyleHashes, injectMetaCsp, isTrustedOrigin, verifyOrigin } from '../src/server/security'
import { testApp } from '../src/test/index'

const tempDirs: string[] = []
function appWith(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'prunelle-sec-v051-'))
  tempDirs.push(dir)
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(join(dir, file, '..'), { recursive: true })
    writeFileSync(join(dir, file), text)
  }
  return dir
}

afterAll(() => {
  for (const d of tempDirs)
    rmSync(d, { recursive: true, force: true })
})

describe('Issue #55 — server, CSP, URL attribute, island & flash hardening', () => {
  it('55.1: restricts file-based route dispatch to standard HTTP method exports (never invokes arbitrary exports like SEARCH/FAQ)', async () => {
    const dir = appWith({
      'src/routes/index.tsx': `
        let called = 0
        export function getCalled() { return called }
        export function SEARCH() {
          called++
          return new Response('should-never-run')
        }
        export function FAQ() {
          called++
          return new Response('should-never-run')
        }
        export default function Home() { return <main>Home</main> }
      `,
      'src/routes/api/items.ts': `
        import type { RequestContext } from 'prunelle/server'
        let helperCalled = 0
        export function getHelperCalled() { return helperCalled }
        export function COPY() {
          helperCalled++
          return new Response('helper-leaked')
        }
        export function POST(ctx: RequestContext) { return ctx.json({ ok: true }) }
      `,
    })

    const app = await testApp({ root: dir })
    try {
      const homeMod = await app.import('src/routes/index.tsx') as { getCalled: () => number }
      const apiMod = await app.import('src/routes/api/items.ts') as { getHelperCalled: () => number }

      // Real HTTP extension method matching an exported helper/component name must return 405, never invoke it.
      const searchRes = await app.fetch('/', { method: 'SEARCH' })
      expect(searchRes.status).toBe(405)
      expect(searchRes.headers.get('allow')).not.toContain('SEARCH')
      expect(homeMod.getCalled()).toBe(0)

      // Arbitrary custom method token (e.g. FAQ via raw HTTP) passed directly to app.handle must also return 405.
      const faqReq = new Request('http://localhost/')
      Object.defineProperty(faqReq, 'method', { value: 'FAQ' })
      const faqRes = await app.app.handle(faqReq)
      expect(faqRes.status).toBe(405)
      expect(faqRes.headers.get('allow')).not.toContain('FAQ')
      expect(homeMod.getCalled()).toBe(0)

      const copyRes = await app.fetch('/api/items', { method: 'COPY', headers: { origin: 'http://localhost' } })
      expect(copyRes.status).toBe(405)
      expect(copyRes.headers.get('allow')).toBe('POST')
      expect(apiMod.getHelperCalled()).toBe(0)

      const validPost = await app.post('/api/items', {})
      expect(validPost.status).toBe(200)
    }
    finally {
      await app.app.dispose?.()
    }
  })

  it('55.2: rejects downgraded HTTP origin when trustProxy resolves forwarded HTTPS origin, and CSRF-checks custom methods', async () => {
    const proxiedReq = new Request('http://app.example.com/api', {
      method: 'POST',
      headers: {
        'x-forwarded-proto': 'https',
        'x-forwarded-host': 'app.example.com',
      },
    })
    expect(isTrustedOrigin('https://app.example.com', proxiedReq, undefined, true)).toBe(true)
    expect(isTrustedOrigin('http://app.example.com', proxiedReq, undefined, true)).toBe(false)

    // Falls back to direct requestUrl.origin when no forwarded origin is present.
    const directReq = new Request('http://localhost/api', { method: 'POST' })
    expect(isTrustedOrigin('http://localhost', directReq, undefined, true)).toBe(true)

    // Custom HTTP methods are checked by verifyOrigin (SAFE_METHODS allowlist).
    for (const method of ['PROPFIND', 'MKCOL', 'PURGE', 'LOCK', 'SEARCH']) {
      const crossOrigin = new Request('https://app.example.com/dav', {
        method,
        headers: { origin: 'https://evil.example' },
      })
      expect(verifyOrigin(crossOrigin).ok).toBe(false)

      const crossSite = new Request('https://app.example.com/dav', {
        method,
        headers: { 'sec-fetch-site': 'cross-site' },
      })
      expect(verifyOrigin(crossSite).ok).toBe(false)

      const sameOrigin = new Request('https://app.example.com/dav', {
        method,
        headers: { origin: 'https://app.example.com' },
      })
      expect(verifyOrigin(sameOrigin).ok).toBe(true)
    }

    // Safe methods stay allowed.
    for (const method of ['GET', 'HEAD', 'OPTIONS']) {
      const crossOrigin = new Request('https://app.example.com/dav', {
        method,
        headers: { origin: 'https://evil.example' },
      })
      expect(verifyOrigin(crossOrigin).ok).toBe(true)
    }

    // End-to-end ALL plugin route enforces CSRF on custom HTTP methods.
    const dir = appWith({
      'src/routes/index.tsx': 'export default function Home() { return <main>ok</main> }',
    })
    const allPlugin = definePlugin({
      name: 'all-method-csrf',
      server(api) {
        api.route('ALL', '/dav', ctx => ctx.json({ method: ctx.request.method }))
      },
    })
    const app = await testApp({ root: dir, plugins: [allPlugin] })
    try {
      const blocked = await app.fetch('/dav', { method: 'PURGE', headers: { origin: 'https://evil.example' } })
      expect(blocked.status).toBe(403)
      const allowed = await app.fetch('/dav', { method: 'PURGE', headers: { origin: 'http://localhost' } })
      expect(allowed.status).toBe(200)
    }
    finally {
      await app.app.dispose?.()
    }
  })

  it('55.3: restricts data:image/svg+xml to img/source src and link href, blocking active tags', () => {
    const svg = 'data:image/svg+xml,<svg onload=alert(1)/>'
    const png = 'data:image/png;base64,iVBORw0KGgo='

    // Allowed non-interactive image contexts
    expect(isUnsafeUrlAttr('src', svg, 'img')).toBe(false)
    expect(isUnsafeUrlAttr('src', svg, 'IMG')).toBe(false)
    expect(isUnsafeUrlAttr('src', svg, 'source')).toBe(false)
    expect(isUnsafeUrlAttr('href', svg, 'link')).toBe(false)
    expect(isUnsafeUrlAttr('href', svg, 'LINK')).toBe(false)
    expect(isUnsafeUrlAttr('src', png, 'img')).toBe(false)
    expect(isUnsafeUrlAttr('href', png, 'link')).toBe(false)

    // Blocked active / unknown contexts
    expect(isUnsafeUrlAttr('src', svg, 'iframe')).toBe(true)
    expect(isUnsafeUrlAttr('src', svg, 'IFRAME')).toBe(true)
    expect(isUnsafeUrlAttr('src', svg, 'embed')).toBe(true)
    expect(isUnsafeUrlAttr('data', svg, 'object')).toBe(true)
    expect(isUnsafeUrlAttr('src', svg, 'script')).toBe(true)
    expect(isUnsafeUrlAttr('href', svg, 'a')).toBe(true)
    expect(isUnsafeUrlAttr('src', svg)).toBe(true)
  })

  it('55.4: rejects control characters and whitespace in <pru-island c="..."> URLs', async () => {
    const win = new Window({ url: 'https://app.example.com/' })
    const g = globalThis as Record<string, unknown>
    const saved = {
      window: g.window,
      document: g.document,
      HTMLElement: g.HTMLElement,
      customElements: g.customElements,
      location: g.location,
    }
    const errSpy = spyOn(console, 'error').mockImplementation(() => {})
    try {
      g.window = win
      g.document = win.document
      g.HTMLElement = win.HTMLElement
      g.customElements = win.customElements
      g.location = win.location
      defineIslandElement()

      const badUrls = [
        '/\t/evil.example/x.js',
        '/\n/evil.example/x.js',
        '/\r/evil.example/x.js',
        ' //evil.example/x.js',
        '//evil.example/x.js',
        '/\\evil.example/x.js',
        'https://evil.example/x.js',
      ]
      for (const bad of badUrls) {
        const el = win.document.createElement('pru-island')
        el.setAttribute('c', bad)
        win.document.body.appendChild(el)
      }
      // A path from one '/', which is what prunelle writes, goes through without a URL being built.
      const good = win.document.createElement('pru-island')
      good.setAttribute('c', '/_pru/missing-chunk.js')
      win.document.body.appendChild(good)
      await Bun.sleep(20)
      // Each disallowed URL is refused by name before dynamic import(), so none logs a hydration error.
      expect(errSpy.mock.calls.slice(0, badUrls.length)).toEqual(badUrls.map(bad => [`[pru-island] refused chunk URL ${bad}: it must be on this origin.`]))
      expect(errSpy.mock.calls.flat().join('\n')).not.toContain('refused chunk URL /_pru/missing-chunk.js')
    }
    finally {
      errSpy.mockRestore()
      Object.assign(g, saved)
      await win.happyDOM.close()
    }
  })

  it('55.5: inlineStyleHashes handles quoted ">" and self-closing <style/>; injectMetaCsp scopes check to <head>', () => {
    const expectedRed = inlineStyleHashes('<style>body{color:red}</style>')
    expect(inlineStyleHashes('<style data-x="a>b">body{color:red}</style>')).toEqual(expectedRed)
    expect(inlineStyleHashes("<style data-x='a>b'>body{color:red}</style>")).toEqual(expectedRed)

    const expectedMargin = inlineStyleHashes('<style>p{margin:0}</style>')
    expect(inlineStyleHashes('<style/><div>text</div><style>p{margin:0}</style>')).toEqual(expectedMargin)
    expect(inlineStyleHashes('<style data-k="1" /><style>p{margin:0}</style>')).toEqual(expectedMargin)

    // <meta http-equiv="Content-Security-Policy"> inside <body> must NOT suppress <head> CSP injection.
    const bodyHasMeta = '<!doctype html><html><head><meta charset="utf-8"></head><body><meta http-equiv="Content-Security-Policy" content="default-src *"></body></html>'
    const injected = injectMetaCsp(bodyHasMeta, "default-src 'self'")
    const headPart = injected.slice(0, injected.indexOf('</head>'))
    expect(headPart).toContain('<meta http-equiv="Content-Security-Policy" content="default-src \'self\'">')

    // Existing meta CSP inside <head> still prevents duplicate injection.
    expect(injectMetaCsp(injected, "default-src 'self'")).toBe(injected)
  })

  it('55.6: hydrateActionErrorFlash validates cookie shape and uses null-prototype maps', () => {
    const malformed = [
      JSON.stringify({ action: 123, error: 'bad' }),
      JSON.stringify({ action: '/a', error: { obj: true } }),
      JSON.stringify({ action: '/a', error: 'bad', fieldErrors: ['nope'] }),
      JSON.stringify({ action: '/a', error: 'bad', fieldErrors: { email: 42 } }),
      JSON.stringify({ action: '/a', error: 'bad', values: 'not-an-object' }),
      JSON.stringify({ action: '/a', error: 'bad', values: { email: ['arr'] } }),
      'not-json',
    ]
    for (const raw of malformed) {
      const cookies = new CookieStore(`${ACTION_ERROR_COOKIE}=${encodeURIComponent(signPayload('action-flash', raw))}`)
      const locals: PrunelleLocals = {}
      expect(hydrateActionErrorFlash({ cookies, locals })).toBe(true)
      expect(locals.actionError).toBeUndefined()
    }

    const validRaw = JSON.stringify({
      action: '/_pru/action/save-1',
      error: 'Validation failed',
      fieldErrors: { email: 'Required' },
      values: { email: 'a@b.c' },
    })
    const cookies = new CookieStore(`${ACTION_ERROR_COOKIE}=${encodeURIComponent(signPayload('action-flash', validRaw))}`)
    const locals: PrunelleLocals = {}
    expect(hydrateActionErrorFlash({ cookies, locals })).toBe(true)
    expect(locals.actionError?.action).toBe('/_pru/action/save-1')
    expect(locals.actionError?.values?.email).toBe('a@b.c')
    expect(Object.getPrototypeOf(locals.actionError?.values)).toBeNull()
    expect(Object.getPrototypeOf(locals.actionError?.fieldErrors)).toBeNull()
  })

  it('hydrateActionErrorFlash ignores a flash cookie that is unsigned, forged or signed for another purpose', () => {
    const payload = JSON.stringify({ action: '/_pru/action/save-1', error: 'Forged' })
    const signed = signPayload('action-flash', payload)
    const dot = signed.indexOf('.')
    const forged = `${signed.slice(0, dot - 1)}${signed[dot - 1] === 'A' ? 'B' : 'A'}${signed.slice(dot)}`
    for (const raw of [payload, forged, signPayload('form-timestamp', payload), `.${payload}`]) {
      const cookies = new CookieStore(`${ACTION_ERROR_COOKIE}=${encodeURIComponent(raw)}`)
      const locals: PrunelleLocals = {}
      expect(hydrateActionErrorFlash({ cookies, locals })).toBe(true)
      expect(locals.actionError).toBeUndefined()
    }
    const cookies = new CookieStore(`${ACTION_ERROR_COOKIE}=${encodeURIComponent(signed)}`)
    const locals: PrunelleLocals = {}
    hydrateActionErrorFlash({ cookies, locals })
    expect(locals.actionError?.error).toBe('Forged')
  })
})

describe('Issue #56 — action rate-limit ordering, URL-bound _pru_ts, header casing & store isolation', () => {
  afterEach(() => setSystemTime())

  it('56.1: enforces act.rateLimit before body parsing, protection, and schema validation', async () => {
    const dir = appWith({
      'src/actions/limited.ts': `
        import { action } from 'prunelle/server'
        let validates = 0
        export function getValidates() { return validates }
        const countingSchema = {
          '~standard': {
            version: 1 as const,
            vendor: 'test',
            validate(raw: unknown) {
              validates++
              const obj = raw as Record<string, unknown> | null
              if (!obj || typeof obj.name !== 'string' || obj.name.length < 3)
                return { issues: [{ message: 'Invalid name', path: ['name'] }] }
              return { value: { name: obj.name } }
            },
          },
        }
        export const submitItem = action(countingSchema, input => ({ ok: input.name }), {
          rateLimit: { max: 2, windowMs: 60_000 },
        })
      `,
      'src/routes/index.tsx': `
        import { submitItem } from '../actions/limited'
        export default function Page() { return <form action={submitItem} method="post"><button>Go</button></form> }
      `,
    })

    const app = await testApp({ root: dir, trustProxy: true })
    try {
      const mod = await app.import('src/actions/limited.ts') as {
        submitItem: ServerAction<{ name: string }, { ok: string }>
        getValidates: () => number
      }
      const headers = { 'origin': 'http://localhost', 'x-forwarded-for': '198.51.100.5', 'content-type': 'application/json', 'accept': 'application/json' }

      // 1. Malformed JSON counts against rate limit (400, schema not reached).
      const r1 = await app.fetch(mod.submitItem.url, { method: 'POST', headers, body: '{broken' })
      expect(r1.status).toBe(400)
      expect(mod.getValidates()).toBe(0)

      // 2. Schema-invalid JSON counts against rate limit (400, schema runs once).
      const r2 = await app.fetch(mod.submitItem.url, { method: 'POST', headers, body: JSON.stringify({ name: 'x' }) })
      expect(r2.status).toBe(400)
      expect(mod.getValidates()).toBe(1)

      // 3. Third request is rejected immediately with 429 BEFORE body parse or schema validation!
      const r3 = await app.fetch(mod.submitItem.url, { method: 'POST', headers, body: '{broken' })
      expect(r3.status).toBe(429)
      expect(Number(r3.headers.get('retry-after'))).toBeGreaterThan(0)
      expect(mod.getValidates()).toBe(1)
    }
    finally {
      await app.app.dispose?.()
    }
  })

  it('56.2: binds _pru_ts HMAC to action URL and warns in prod, when a minTime action is defined, that no secret is configured', async () => {
    const now = 1_700_000_000_000
    // Unit check: URL binding rejects cross-action replay, preserves 1-arg backward compat.
    const tokA = signFormTimestamp(now - 2000, '/_pru/action/a')
    expect(verifyFormTimestamp(tokA, 1000, now, '/_pru/action/a')).toEqual({ ok: true })
    expect(verifyFormTimestamp(tokA, 1000, now, '/_pru/action/b').ok).toBe(false)
    expect(verifyFormTimestamp(tokA, 1000, now, '').ok).toBe(false)

    const unbound = signFormTimestamp(now - 2000)
    expect(verifyFormTimestamp(unbound, 1000, now)).toEqual({ ok: true })
    expect(verifyFormTimestamp(unbound, 1000, now, '/_pru/action/a').ok).toBe(false)

    expect(verifyActionProtection({ minTime: 1000 }, { _pru_ts: tokA }, now, '/_pru/action/b').ok).toBe(false)
    expect(verifyActionProtection({ minTime: 1000 }, { _pru_ts: tokA }, now, '/_pru/action/a').ok).toBe(true)

    // End-to-end: SSR token from form A cannot be replayed against action B.
    const dir = appWith({
      'src/actions/forms.ts': `
        import { action } from 'prunelle/server'
        export const actionA = action(async () => ({ which: 'A' }), { protect: { minTime: 0 } })
        export const actionB = action(async () => ({ which: 'B' }), { protect: { minTime: 0 } })
      `,
      'src/routes/index.tsx': `
        import { actionA, actionB } from '../actions/forms'
        export default function Page() {
          return (
            <main>
              <form id="a" action={actionA} method="post"><button>A</button></form>
              <form id="b" action={actionB} method="post"><button>B</button></form>
            </main>
          )
        }
      `,
    })
    const app = await testApp({ root: dir })
    try {
      const html = await (await app.get('/')).text()
      const tokens = [...html.matchAll(/name="_pru_ts" value="(\d+\.[0-9a-f]+)"/g)].map(m => m[1]!)
      expect(tokens).toHaveLength(2)

      const mod = await app.import('src/actions/forms.ts') as {
        actionA: ServerAction<void, { which: string }>
        actionB: ServerAction<void, { which: string }>
      }

      // Token A works on A, fails on B.
      const okA = await app.submit(mod.actionA, { _pru_ts: tokens[0]! }, { accept: 'application/json' })
      expect(okA.status).toBe(200)
      const replayOnB = await app.submit(mod.actionB, { _pru_ts: tokens[0]! }, { accept: 'application/json' })
      expect(replayOnB.status).toBe(400)
    }
    finally {
      await app.app.dispose?.()
    }

    // Production warning, at each minTime action's definition, when PRUNELLE_FORM_SECRET and AUTH_SECRET are unset; signing a timestamp says nothing.
    const prevNodeEnv = process.env.NODE_ENV
    const prevFormSecret = process.env.PRUNELLE_FORM_SECRET
    const prevAuthSecret = process.env.AUTH_SECRET
    const warnSpy = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      process.env.NODE_ENV = 'production'
      delete process.env.PRUNELLE_FORM_SECRET
      delete process.env.AUTH_SECRET
      signFormTimestamp(now, '/_pru/action/warn-test')
      const secretWarnings = () => warnSpy.mock.calls.filter(c => String(c[0]).includes('PRUNELLE_FORM_SECRET'))
      expect(secretWarnings()).toHaveLength(0)
      action(() => 'ok', { protect: { minTime: 1 } })
      action(() => 'ok', { protect: { minTime: 1 } })
      expect(secretWarnings()).toHaveLength(2)
    }
    finally {
      warnSpy.mockRestore()
      if (prevNodeEnv === undefined)
        delete process.env.NODE_ENV
      else
        process.env.NODE_ENV = prevNodeEnv
      if (prevFormSecret !== undefined)
        process.env.PRUNELLE_FORM_SECRET = prevFormSecret
      if (prevAuthSecret !== undefined)
        process.env.AUTH_SECRET = prevAuthSecret
    }
  })

  it('56.3: normalizes Content-Type and Accept headers case-insensitively across action, request-body, and http helpers', async () => {
    expect({ ...await readStringFields(new Request('http://app.test/', { method: 'POST', body: '{"email":"a@b.c"}', headers: { 'content-type': 'Application/JSON; Charset=UTF-8' } })) }).toEqual({ email: 'a@b.c' })
    expect({ ...await readStringFields(new Request('http://app.test/', { method: 'POST', body: 'email=a%40b.c', headers: { 'content-type': 'Application/X-WWW-Form-Urlencoded' } })) }).toEqual({ email: 'a@b.c' })

    expect(wantsJson(new Request('http://app.test/', { headers: { accept: 'Application/JSON' } }))).toBe(true)
    expect(wantsJson(new Request('http://app.test/', { headers: { 'content-type': 'Application/Json' } }))).toBe(true)
    expect(acceptsHtml(new Request('http://app.test/', { headers: { accept: 'Text/HTML' } }))).toBe(true)
    expect(acceptsHtml(new Request('http://app.test/', { headers: { accept: 'Text/HTML, Application/JSON' } }))).toBe(false)

    // Mixed-case Content-Type cannot bypass honeypot on a protected action.
    const dir = appWith({
      'src/actions/hp.ts': `
        import { action } from 'prunelle/server'
        let calls = 0
        export function getCalls() { return calls }
        export const send = action(async () => { calls++; return { ok: true } }, {
          protect: { honeypot: true },
        })
      `,
      'src/routes/index.tsx': `
        import { send } from '../actions/hp'
        export default function Page() { return <form action={send} method="post"><button>Go</button></form> }
      `,
    })
    const app = await testApp({ root: dir })
    try {
      const mod = await app.import('src/actions/hp.ts') as {
        send: ServerAction<void, { ok: boolean }>
        getCalls: () => number
      }
      const res = await app.fetch(mod.send.url, {
        method: 'POST',
        headers: {
          'origin': 'http://localhost',
          'content-type': 'Application/X-WWW-Form-Urlencoded',
          'accept': 'Application/JSON',
        },
        body: '_pru_hp=bot-filled',
      })
      expect(res.status).toBe(400)
      expect(mod.getCalls()).toBe(0)
    }
    finally {
      await app.app.dispose?.()
    }
  })

  it.each([
    ['an IPv4 address', '203.0.113.9', '203.0.113.9'],
    ['an IPv4 address with its port', '203.0.113.9:51234', '203.0.113.9'],
    ['an IPv4-mapped IPv6 address', '::ffff:203.0.113.9', '203.0.113.9'],
    ['a full IPv6 address', '2001:0db8:0001:0002:aaaa:bbbb:cccc:dddd', '2001:db8:1:2::/64'],
    ['a compressed IPv6 address', '2001:db8::5', '2001:db8:0:0::/64'],
    ['a compressed IPv6 address with a long tail', '2001:db8:1::2:3:4:5', '2001:db8:1:0::/64'],
    ['an address that is all tail', '::1', '0:0:0:0::/64'],
    ['a bracketed IPv6 address with a port and a zone', '[fe80::1%eth0]:8080', 'fe80:0:0:0::/64'],
    ['a NAT64 address with a dotted ending', '64:ff9b::203.0.113.9', '64:ff9b:0:0::/64'],
    ['a dotted ending that pulls the tail into the network', '1::2:3:4:5:6.7.8.9', '1:0:2:3::/64'],
    ['an address with two ::', 'a:b:c:d::e::f', 'a:b:c:d::e::f'],
    ['too few groups and no ::', '1:2:3', '1:2:3'],
    ['something that is not an address', 'a:b::c::d', 'a:b::c::d'],
    ['a group that is not hexadecimal', '2001:zz::1', '2001:zz::1'],
  ])('rateLimitAddress counts %s as one client', (_, ip, expected) => {
    expect(rateLimitAddress(ip)).toBe(expected)
  })

  it('counts every address of one IPv6 /64 against the same limit', async () => {
    const store = createRateLimitStore()
    try {
      const limiter = store.limiter({ max: 1, windowMs: 60_000 })
      const limit = { max: 1, windowMs: 60_000 }
      expect(await hitFor(limiter, limit, { ip: '2001:db8:1:2::a' })).toBe(0)
      expect(await hitFor(limiter, limit, { ip: '2001:db8:1:2:ffff::b' })).toBeGreaterThan(0)
      expect(await hitFor(limiter, limit, { ip: '2001:db8:1:3::a' })).toBe(0)
      expect(rateLimitKey(limit, { ip: '203.0.113.9:443' })).toBe('ip:203.0.113.9')
    }
    finally {
      store.close()
    }
  })

  it('56.4: isolates RateLimitStore eviction per limiter, namespaces hitFor keys, and warns once in prod without IP', async () => {
    const T0 = Date.UTC(2026, 10, 28, 12)
    setSystemTime(T0)
    const store = createRateLimitStore({ maxKeys: 3 })
    try {
      const authLimiter = store.limiter({ max: 1, windowMs: 60_000 })
      const searchLimiter = store.limiter({ max: 100, windowMs: 60_000 })

      expect(authLimiter.hit('ip:203.0.113.9')).toBe(0)
      expect(authLimiter.hit('ip:203.0.113.9')).toBe(60)

      // Flooding searchLimiter with 50 distinct keys must NOT evict authLimiter's entry.
      for (let i = 0; i < 50; i++)
        expect(searchLimiter.hit(`q-${i}`)).toBe(0)

      expect(authLimiter.hit('ip:203.0.113.9')).toBe(60)
      expect(store.size).toBe(4) // 1 in authLimiter + 3 capped in searchLimiter

      // hitFor namespaces custom keys separately from IP and missing-IP fallback.
      const nsLimiter = store.limiter({ max: 1, windowMs: 60_000 })
      const customLimit = { max: 1, windowMs: 60_000, key: (ctx: { ip?: string, acct?: string }) => ctx.acct }
      expect(await hitFor(nsLimiter, customLimit, { acct: 'unknown' })).toBe(0)
      expect(await hitFor(nsLimiter, customLimit, { acct: '' })).toBe(0)
      expect(await hitFor(nsLimiter, customLimit, {})).toBe(0) // ip:unknown does not collide with k:unknown or k:
      expect(await hitFor(nsLimiter, customLimit, {})).toBe(60)

      // One-time production warning when ctx.ip is undefined and no custom key is provided.
      const prevNodeEnv = process.env.NODE_ENV
      const warnSpy = spyOn(console, 'warn').mockImplementation(() => {})
      try {
        process.env.NODE_ENV = 'production'
        const ipLimit = { max: 10, windowMs: 60_000 }
        hitFor(nsLimiter, ipLimit, {})
        hitFor(nsLimiter, ipLimit, {})
        const ipWarnings = warnSpy.mock.calls.filter(c => String(c[0]).includes('ctx.ip is undefined'))
        expect(ipWarnings).toHaveLength(1)
      }
      finally {
        warnSpy.mockRestore()
        if (prevNodeEnv === undefined)
          delete process.env.NODE_ENV
        else
          process.env.NODE_ENV = prevNodeEnv
      }
    }
    finally {
      store.close()
    }
  })
})

describe('#199 httpsSite in dev, config.nodeEnv proxyChecked, and serveStaticDir HSTS', () => {
  const emptyManifest = { runtimeScript: undefined, styles: [], routes: [], actions: [], islands: {}, assets: [], publicFiles: [] }

  it('does not force Secure cookies from httpsSite in dev', async () => {
    const plugin = definePlugin({
      name: 'cookie-setter',
      server(api) {
        api.route('GET', '/set', (ctx) => {
          ctx.cookies.set('session', 'abc')
          return new Response('ok')
        })
      },
    })
    const devApp = await createServerFromEmbedded({
      manifest: emptyManifest,
      modules: {},
      assets: {},
      dev: true,
      site: 'https://example.com',
      plugins: [plugin],
    })
    const prodApp = await createServerFromEmbedded({
      manifest: emptyManifest,
      modules: {},
      assets: {},
      dev: false,
      nodeEnv: 'production',
      site: 'https://example.com',
      plugins: [plugin],
    })
    try {
      const devRes = await devApp.handle(new Request('http://192.168.1.10:3000/set'))
      expect(devRes.headers.getSetCookie()[0]).not.toContain('Secure')

      const prodRes = await prodApp.handle(new Request('http://example.com/set'))
      expect(prodRes.headers.getSetCookie()[0]).toContain('; Secure')
    }
    finally {
      await devApp.dispose?.()
      await prodApp.dispose?.()
    }
  })

  it('uses config.nodeEnv before computing proxyChecked even when process.env.NODE_ENV is not production', async () => {
    const prevNodeEnv = process.env.NODE_ENV
    const warnSpy = spyOn(console, 'warn').mockImplementation(() => {})
    process.env.NODE_ENV = 'test'
    const app = await createServerFromEmbedded({
      manifest: emptyManifest,
      modules: {},
      assets: {},
      dev: false,
      nodeEnv: 'production',
      site: 'https://example.com',
      trustProxy: false,
    })
    try {
      const res = await app.handle(new Request('http://example.com/', {
        headers: { 'x-forwarded-proto': 'https' },
      }))
      await app.handle(new Request('http://example.com/', {
        headers: { 'x-forwarded-proto': 'https' },
      }))
      const proxyWarnings = warnSpy.mock.calls.filter(c => String(c[0]).startsWith('prunelle: a request came through a proxy'))
      expect(proxyWarnings).toHaveLength(1)
      expect(res.headers.get('strict-transport-security')).toStartWith('max-age=')
    }
    finally {
      warnSpy.mockRestore()
      if (prevNodeEnv === undefined)
        delete process.env.NODE_ENV
      else
        process.env.NODE_ENV = prevNodeEnv
      await app.dispose?.()
    }
  })

  it('sends HSTS in serveStaticDir when site is https even without trustProxy', async () => {
    const dir = appWith({
      'prunelle.config.ts': `export default { site: 'https://example.com' }\n`,
      'src/routes/index.tsx': `export const prerender = true\nexport default function Home() { return <main>static</main> }\n`,
    })
    await build({ root: dir, static: true })
    const app = await createServer({ root: dir, dev: false, nodeEnv: 'production' })
    const devApp = await createServer({ root: dir, dev: true })
    try {
      const res = await app.handle(new Request('http://example.com/'))
      expect(res.status).toBe(200)
      expect(res.headers.get('strict-transport-security')).toStartWith('max-age=')

      const devRes = await devApp.handle(new Request('http://localhost/'))
      expect(devRes.status).toBe(200)
      expect(devRes.headers.get('strict-transport-security')).toBeNull()
    }
    finally {
      await app.dispose?.()
      await devApp.dispose?.()
    }
  })
})

describe('a cross-site unsafe request is refused before any middleware (#319)', () => {
  const cross = { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' }
  const files = {
    'src/routes/_middleware.ts': `export default async function mw(ctx: { request: Request }, next: () => Promise<Response>) {
  if (ctx.request.method !== 'GET')
    return new Response('middleware wrote', { status: 200 })
  return next()
}
`,
    'src/routes/index.tsx': 'export default function Home() { return <main>ok</main> }',
    'src/routes/hook.ts': 'export const csrf = false\nexport function GET() { return new Response(\'hook\') }\n',
  }

  it('on a page route, an unmatched path and a plugin path with no handler for the method, but not on a route with csrf = false', async () => {
    const plugin = definePlugin({ name: 'p319', server(api) { api.route('GET', '/plug', ctx => ctx.text('plug')) } })
    const app = await testApp({ root: appWith(files), plugins: [plugin] })
    try {
      const status = async (path: string, method: string, headers: Record<string, string>) => (await app.fetch(path, { method, headers })).status
      expect(await status('/', 'POST', cross)).toBe(403)
      expect(await status('/nope', 'POST', cross)).toBe(403)
      expect(await status('/plug', 'POST', cross)).toBe(403)
      expect(await status('/', 'DELETE', { origin: 'https://evil.example' })).toBe(403)
      expect(await status('/hook', 'POST', cross)).toBe(200)
      expect(await status('/', 'POST', { origin: 'http://localhost' })).toBe(200)
      expect(await status('/nope', 'POST', { 'sec-fetch-site': 'same-origin' })).toBe(200)
    }
    finally {
      await app.app.dispose?.()
    }
  })

  it('behind a proxy, trusts an X-Forwarded-Host only when it names the site or a trusted origin', async () => {
    const app = await testApp({
      root: appWith({ ...files, 'src/routes/go.ts': 'import type { RequestContext } from \'prunelle\'\nexport function GET(ctx: RequestContext) { return ctx.redirect(ctx.url.searchParams.get(\'to\') ?? \'/\') }\n' }),
      trustProxy: true,
      site: 'https://app.example',
      trustedOrigins: ['https://admin.example'],
    })
    try {
      const fromProxy = (host: string, forwardedHost?: string) => ({ 'host': host, 'x-forwarded-proto': 'https', ...(forwardedHost === undefined ? {} : { 'x-forwarded-host': forwardedHost }) })
      const post = async (origin: string, headers: Record<string, string>) => (await app.fetch('/', { method: 'POST', headers: { ...headers, origin } })).status
      expect(await post('https://evil.example', fromProxy('app.example', 'evil.example'))).toBe(403)
      expect(await post('https://app.example', fromProxy('app.example', 'evil.example'))).toBe(200)
      expect(await post('https://app.example', fromProxy('internal:3000', 'app.example'))).toBe(200)
      expect(await post('https://admin.example', fromProxy('internal:3000', 'admin.example'))).toBe(200)
      expect(await post('https://app.example', fromProxy('app.example'))).toBe(200)

      const redirect = await app.fetch('/go?to=https://evil.example/x', { headers: fromProxy('app.example', 'evil.example') })
      expect(redirect.status).toBe(500)
      expect((await app.fetch('/go?to=https://app.example/x', { headers: fromProxy('app.example', 'evil.example') })).status).toBe(302)
    }
    finally {
      await app.app.dispose?.()
    }
  })

  it('checks a cookie-bearing request with neither Origin nor Sec-Fetch-Site against its Referer, and refuses it with none', async () => {
    const app = await testApp({ root: appWith(files) })
    try {
      const status = async (headers: Record<string, string>) => (await app.fetch('/', { method: 'POST', headers })).status
      const cookie = 'sid=abc'
      expect(await status({ cookie })).toBe(403)
      expect(await status({ cookie, referer: 'https://evil.example/form' })).toBe(403)
      expect(await status({ cookie, referer: 'http://localhost/form' })).toBe(200)
      expect(await status({})).toBe(200)
    }
    finally {
      await app.app.dispose?.()
    }
  })

  it('generates and verifies stateless Bun.CSRF tokens bound to secret and optional sessionId, and reads header before form field', async () => {
    const secret = 'csrf-test-secret-at-least-32-bytes-long!'
    const otherSecret = 'other-csrf-secret-at-least-32-bytes-long!'
    const token = createCsrfToken({ secret, sessionId: 'sess-1' })
    expect(token.length).toBeGreaterThan(20)
    expect(verifyCsrfToken(token, { secret, sessionId: 'sess-1' })).toBe(true)
    expect(verifyCsrfToken(token, { secret, sessionId: 'sess-2' })).toBe(false)
    expect(verifyCsrfToken(token, { secret })).toBe(false)
    expect(verifyCsrfToken(token, { secret: otherSecret, sessionId: 'sess-1' })).toBe(false)
    expect(verifyCsrfToken(`${token.slice(0, 5)}${token[5] === 'A' ? 'B' : 'A'}${token.slice(6)}`, { secret, sessionId: 'sess-1' })).toBe(false)
    expect(verifyCsrfToken('', { secret, sessionId: 'sess-1' })).toBe(false)
    expect(verifyCsrfToken(null, { secret, sessionId: 'sess-1' })).toBe(false)
    expect(verifyCsrfToken(undefined, { secret, sessionId: 'sess-1' })).toBe(false)

    // Unbound token works without sessionId and is rejected when verified against a sessionId.
    const unbound = createCsrfToken({ secret })
    expect(verifyCsrfToken(unbound, { secret })).toBe(true)
    expect(verifyCsrfToken(unbound, { secret, sessionId: 'sess-1' })).toBe(false)

    // Expired token is rejected by maxAge.
    const shortLived = createCsrfToken({ secret, expiresIn: 10 })
    await Bun.sleep(25)
    expect(verifyCsrfToken(shortLived, { secret, maxAge: 10 })).toBe(false)

    // Header takes precedence over form field; form field works when header is absent.
    const body = new URLSearchParams({ [CSRF_FIELD]: 'from-form' })
    const bothReq = new Request('http://localhost/submit', {
      method: 'POST',
      headers: { [CSRF_HEADER]: 'from-header', 'content-type': 'application/x-www-form-urlencoded' },
      body,
    })
    expect(await readCsrfToken(bothReq)).toBe('from-header')

    const formOnlyReq = new Request('http://localhost/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ [CSRF_FIELD]: 'from-form' }),
    })
    expect(await readCsrfToken(formOnlyReq)).toBe('from-form')

    const jsonReq = new Request('http://localhost/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ [CSRF_FIELD]: 'ignored-json' }),
    })
    expect(await readCsrfToken(jsonReq)).toBeUndefined()
  })
})
