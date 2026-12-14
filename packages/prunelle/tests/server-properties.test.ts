// Property tests for the server runtime: each property states an invariant a past fix restored, checked over random and adversarial inputs (#460).
import type { SQL } from 'bun'
import type { RequestContext } from '../src/server/http'
import type { StandardSchemaV1 } from '../src/server/standard-schema'
import { describe, expect, spyOn, test } from 'bun:test'
import fc from 'fast-check'
import { parseFormData } from '../src/server/action'
import { ACTION_ERROR_COOKIE, buildActionErrorFlash, flashAllowlist, hydrateActionErrorFlash } from '../src/server/action-flash'
import { assertActionProtect, FORM_TIMESTAMP_FIELD, MAX_FORM_AGE_MS, signFormTimestamp, verifyActionProtection, verifyFormTimestamp } from '../src/server/action-protect'
import { cacheTargetMatcher } from '../src/server/cache-invalidation'
import { CompressionCache, isCompressibleType, mergeVaryValue, pickEncoding, pickPrecompressedEncoding } from '../src/server/compress'
import { normalizeConsentConfig, parseConsentCookie, serializeConsentCookie } from '../src/server/consent'
import { CookieStore } from '../src/server/cookies'
import { createCors } from '../src/server/cors'
import { registerCspReportRoute } from '../src/server/csp-report'
import { enforceRequestBodyLimit, makeRequestContext } from '../src/server/http'
import { shadowedPages } from '../src/server/plugin-route-shadow'
import { rateLimitAddress } from '../src/server/rate-limit'
import { decodeRequestPath } from '../src/server/request-path'
import { buildRouteCacheSpec, markUrlDerivedLocals, RouteCache, routeCacheKey, routeCacheKeyFromUrl, trackPrivateReads } from '../src/server/route-cache'
import { Router } from '../src/server/router'
import { sanitizeMarkdownHtml } from '../src/server/sanitize-html'
import { expectedOrigin, getClientIp, isHttpsRequest, resolveTrustProxy, safeRedirect, verifyOrigin } from '../src/server/security'
import { createFileServer, servedFile } from '../src/server/served-file'
import { openSharedStore } from '../src/server/shared-store'
import { verifyWebhook } from '../src/server/webhook'

// Shared arbitraries kept compact so the full file runs in a few seconds.
const safeSegment = fc.stringMatching(/^[a-z0-9][a-z0-9_-]{0,8}$/)
const safeHost = fc.tuple(
  fc.stringMatching(/^[a-z][a-z0-9]{0,6}$/),
  fc.constantFrom('example', 'test', 'local'),
  fc.option(fc.integer({ min: 81, max: 9999 }).filter(p => p !== 443), { nil: undefined }),
).map(([sub, tld, port]) => port === undefined ? `${sub}.${tld}` : `${sub}.${tld}:${port}`)

const safeOrigin = fc.tuple(fc.constantFrom('http', 'https'), safeHost).map(([scheme, host]) => `${scheme}://${host}`)

describe('router specificity, percent decoding, and unsafe segments (9816c9a, 4b628f0, 8fdcf10)', () => {
  test('route specificity (static > matched param > param > catch-all) is independent of registration order', () => {
    const numSeg = fc.integer({ min: 1, max: 99999 }).map(String)
    const alphaSeg = fc.stringMatching(/^[a-z]{2,8}$/)

    fc.assert(fc.property(
      alphaSeg,
      alphaSeg,
      numSeg,
      fc.shuffledSubarray(['static', 'intParam', 'slugParam', 'rawParam', 'deepCatchAll', 'rootCatchAll'] as const, { minLength: 6, maxLength: 6 }),
      (prefix, exactLeaf, idStr, order) => {
        const router = new Router<string>()
        const defs: Record<typeof order[number], [string, string]> = {
          static: [`/${prefix}/${exactLeaf}`, 'static'],
          intParam: [`/${prefix}/:id=integer`, 'intParam'],
          slugParam: [`/${prefix}/:slug=slug`, 'slugParam'],
          rawParam: [`/${prefix}/:any`, 'rawParam'],
          deepCatchAll: [`/${prefix}/*rest`, 'deepCatchAll'],
          rootCatchAll: ['/*rest', 'rootCatchAll'],
        }
        for (const key of order)
          router.add(defs[key][0], defs[key][1])

        // Exact static always wins over every dynamic route.
        expect(router.match(`/${prefix}/${exactLeaf}`)?.data).toBe('static')
        // Integer matcher beats slug, raw param, and catch-alls.
        const intHit = router.match(`/${prefix}/${idStr}`)
        expect(intHit?.data).toBe('intParam')
        expect(intHit?.params.id).toBe(idStr)
        // A non-integer slug beats raw param and catch-alls when distinct from exactLeaf.
        const otherSlug = `${exactLeaf}-x`
        const slugHit = router.match(`/${prefix}/${otherSlug}`)
        expect(slugHit?.data).toBe('slugParam')
        expect(slugHit?.params.slug).toBe(otherSlug)
        // A non-slug token (uppercase/underscore) falls through to raw param, never catch-all.
        const rawVal = `Raw_${exactLeaf}`
        const rawHit = router.match(`/${prefix}/${rawVal}`)
        expect(rawHit?.data).toBe('rawParam')
        expect(rawHit?.params.any).toBe(rawVal)
        // Deeper path under prefix hits deepCatchAll, not rootCatchAll.
        const deepHit = router.match(`/${prefix}/a/b`)
        expect(deepHit?.data).toBe('deepCatchAll')
        expect(deepHit?.params.rest).toBe('a/b')
      },
    ))
  })

  test('double slashes, empty segments, dot segments, and encoded separators are refused while valid percent-encoding decodes', () => {
    const nonSepUnicode = fc.string({ minLength: 1, maxLength: 10 }).filter(
      s => s !== '.' && s !== '..' && !s.includes('/') && !s.includes('\\') && !s.includes('\0') && s.toWellFormed() === s,
    )
    const unsafeRaw = fc.constantFrom('.', '..', '%2f', '%2F', '%5c', '%5C', '%00', 'a%2fb', 'a%5cb', 'a%00b')

    fc.assert(fc.property(safeSegment, safeSegment, unsafeRaw, nonSepUnicode, (prefix, suffix, bad, good) => {
      const router = new Router<string>()
      router.add('/', 'home')
      router.add(`/${prefix}`, 'static-prefix')
      router.add(`/${prefix}/:id`, 'param')
      router.add(`/${prefix}/:a/:b`, 'two-params')
      router.add(`/${prefix}/*rest`, 'catchall')

      // Repeated slashes never match home, static, param, or catch-all routes.
      expect(router.match('//')).toBeUndefined()
      expect(router.match(`/${prefix}//`)).toBeUndefined()
      expect(router.match(`/${prefix}//${suffix}`)).toBeUndefined()
      expect(router.match(`/${prefix}/${suffix}//`)).toBeUndefined()

      // Unsafe segments never match a param or standard catch-all.
      expect(router.match(`/${prefix}/${bad}`)).toBeUndefined()
      expect(router.match(`/${prefix}/${bad}/${suffix}`)).toBeUndefined()
      expect(router.match(`/${prefix}/${suffix}/${bad}`)).toBeUndefined()

      // Valid percent-encoded segments decode to their literal value in params.
      const encoded = encodeURIComponent(good)
      const hit = router.match(`/${prefix}/${encoded}`)
      expect(hit?.data).toBe('param')
      expect(hit?.params.id).toBe(good)

      // Malformed escapes fail path decoding cleanly (undefined -> 400).
      expect(decodeRequestPath(`/${prefix}/%ZZ`)).toBeUndefined()
    }))
  })
})

describe('safe redirects and ctx.redirect (6877885, 4b628f0, 45ddbe8, 3add673, 6bbba72)', () => {
  test('safeRedirect always yields a same-origin printable ASCII path without backslashes or protocol-relative prefixes', () => {
    const adversarial = fc.oneof(
      fc.string({ maxLength: 40 }),
      fc.tuple(
        fc.constantFrom('/', '//', '/\t/', '/\r\n/', '/\0/', '/\\', 'https://evil.test/', 'javascript:alert(1)', '  /'),
        fc.string({ maxLength: 20 }),
      ).map(([head, tail]) => head + tail),
      fc.constantFrom('/café', '/日本語?q=héllo', '/\uD800bad', '/a\\b', '/\x7f', '/a\nb'),
    )

    fc.assert(fc.property(adversarial, (input) => {
      const out = safeRedirect(input, '/fallback')
      expect(out.startsWith('/')).toBe(true)
      expect(out.startsWith('//')).toBe(false)
      expect(out.includes('\\')).toBe(false)
      // Every character must be printable ASCII so Location headers never split or throw.
      for (let i = 0; i < out.length; i++) {
        const code = out.charCodeAt(i)
        expect(code).toBeGreaterThanOrEqual(0x20)
        expect(code).toBeLessThanOrEqual(0x7E)
      }
      // Independent URL oracle: resolving against any site origin stays on that exact origin.
      const resolved = new URL(out, 'https://app.example')
      expect(resolved.origin).toBe('https://app.example')
      // Response header construction must never throw.
      expect(new Response(null, { status: 302, headers: { location: out } }).headers.get('location')).toBe(out)
    }), { numRuns: 200 })
  })

  test('ctx.redirect honors expectedOrigin, percent-encodes Unicode, and refuses cross-origin or non-hierarchical targets', () => {
    const unicodeSlug = fc.tuple(
      fc.stringMatching(/^[a-z0-9éèêàüñ日本_-]{1,10}$/),
      fc.constantFrom('', '🚀', 'café'),
    ).map(([a, b]) => `${a}${b}`)
    const badSchemeKind = fc.constantFrom('javascript', 'JAVASCRIPT', 'data', 'vbscript', 'mailto', 'blob-same-origin')
    const leadingWs = fc.constantFrom('', ' ', '   ')

    fc.assert(fc.property(
      safeHost,
      safeHost,
      unicodeSlug,
      badSchemeKind,
      leadingWs,
      (proxyHost, otherHost, slug, schemeKind, ws) => {
        fc.pre(proxyHost !== otherHost)
        const scheme = schemeKind === 'blob-same-origin'
          ? `blob:https://${proxyHost}/1`
          : schemeKind === 'javascript'
            ? 'javascript:alert(1)'
            : schemeKind === 'JAVASCRIPT'
              ? 'JAVASCRIPT:void(0)'
              : schemeKind === 'data'
                ? 'data:text/html,hi'
                : schemeKind === 'vbscript'
                  ? 'vbscript:msgbox'
                  : 'mailto:a@b.c'
        const req = new Request('http://127.0.0.1:3000/start', {
          headers: {
            'x-forwarded-proto': 'https',
            'x-forwarded-host': proxyHost,
          },
        })
        const { ctx } = makeRequestContext(req, {}, { trustProxy: true })

        // Same-origin absolute URL (resolved via trusted proxy) with Unicode succeeds and encodes to ASCII.
        const sameTarget = `https://${proxyHost}/${slug}`
        const okRes = ctx.redirect(sameTarget, 303)
        expect(okRes.status).toBe(303)
        const loc = okRes.headers.get('location') ?? ''
        expect([...loc].every(ch => ch.charCodeAt(0) <= 0x7F)).toBe(true)
        expect(decodeURI(loc)).toBe(sameTarget)

        // Lone surrogates in a same-origin path are sanitized via toWellFormed() into valid ASCII Location headers.
        const loneRes = ctx.redirect(`/${slug}\uD800`)
        const loneLoc = loneRes.headers.get('location') ?? ''
        expect([...loneLoc].every(ch => ch.charCodeAt(0) <= 0x7F)).toBe(true)

        // Cross-origin, protocol-relative, control-char, and non-hierarchical schemes all throw without { external: true }.
        expect(() => ctx.redirect(`https://${otherHost}/p`)).toThrow()
        expect(() => ctx.redirect(`//${otherHost}/p`)).toThrow()
        expect(() => ctx.redirect(`/${slug}\r\nX-Injected: 1`)).toThrow()
        expect(() => ctx.redirect(`${ws}${scheme}`)).toThrow()
      },
    ))
  })
})

describe('proxy trust, client IP, and CSRF origin checks (922c379, e60d1e9, 8a3602d, 6bbba72)', () => {
  const ipv4 = fc.tuple(fc.integer({ min: 1, max: 254 }), fc.integer({ min: 0, max: 255 }), fc.integer({ min: 0, max: 255 }), fc.integer({ min: 1, max: 254 }))
    .map(([a, b, c, d]) => `${a}.${b}.${c}.${d}`)

  test('getClientIp reads the hop count from the right and never trusts client-prepended entries', () => {
    fc.assert(fc.property(
      fc.integer({ min: 1, max: 4 }),
      fc.array(ipv4, { minLength: 0, maxLength: 4 }),
      fc.array(ipv4, { minLength: 1, maxLength: 4 }),
      ipv4,
      (hops, spoofed, realChain, remoteIp) => {
        const padded = [...spoofed, ...realChain].map((ip, i) => (i % 2 === 0 ? ` ${ip} ` : ip)).join(',')
        const req = new Request('http://app.example/', { headers: { 'x-forwarded-for': padded } })

        // With trustProxy off, forwarded header is ignored completely.
        expect(getClientIp(req, false, remoteIp)).toBe(remoteIp)
        expect(getClientIp(req, 0, remoteIp)).toBe(remoteIp)

        // With trustProxy = hops, the hops-th non-empty entry from the right wins; too few entries fall back to remoteIp.
        const entries = [...spoofed, ...realChain]
        const expected = entries.length >= hops ? entries[entries.length - hops] : remoteIp
        expect(getClientIp(req, hops, remoteIp)).toBe(expected)

        // When enough trusted hops exist in realChain, prepending arbitrary spoofed IPs never changes the result.
        if (realChain.length >= hops) {
          const withoutSpoof = new Request('http://app.example/', { headers: { 'x-forwarded-for': realChain.join(', ') } })
          expect(getClientIp(req, hops, remoteIp)).toBe(getClientIp(withoutSpoof, hops, remoteIp))
        }
      },
    ))
  })

  test('trustProxy host allowlist rejects spoofed X-Forwarded-Host outside site and trustedOrigins', () => {
    fc.assert(fc.property(safeHost, safeHost, safeHost, (siteHost, directHost, evilHost) => {
      fc.pre(evilHost !== siteHost && evilHost !== directHost)
      const trust = resolveTrustProxy(true, `https://${siteHost}`)
      const req = new Request(`http://${directHost}/form`, {
        headers: {
          host: directHost,
          'x-forwarded-proto': 'https',
          'x-forwarded-host': evilHost,
        },
      })
      expect(isHttpsRequest(req, trust)).toBe(true)
      expect(isHttpsRequest(req, false)).toBe(false)
      // Spoofed forwarded host is ignored in favor of direct host under forwarded proto.
      expect(expectedOrigin(req, trust)).toBe(`https://${directHost}`)
    }))
  })

  test('verifyOrigin rejects untrusted Origin, cross-site Sec-Fetch-Site, and cookie-bearing requests without same-site Referer on unsafe methods', () => {
    const unsafeMethod = fc.constantFrom('POST', 'PUT', 'PATCH', 'DELETE')
    const safeMethod = fc.constantFrom('GET', 'HEAD', 'OPTIONS')

    fc.assert(fc.property(safeOrigin, safeOrigin, safeOrigin, unsafeMethod, safeMethod, (serverOrigin, trustedExtra, evilOrigin, unsafe, safe) => {
      fc.pre(evilOrigin !== serverOrigin && evilOrigin !== trustedExtra)
      const trusted = new Set([trustedExtra])

      // Safe methods pass unless alwaysCheck (WebSocket upgrade) is set.
      const safeReq = new Request(`${serverOrigin}/api`, { method: safe, headers: { origin: evilOrigin } })
      expect(verifyOrigin(safeReq, trusted).ok).toBe(true)
      expect(verifyOrigin(safeReq, trusted, false, undefined, true).ok).toBe(false)

      // Matching server origin or trustedOrigins passes on unsafe methods.
      expect(verifyOrigin(new Request(`${serverOrigin}/api`, { method: unsafe, headers: { origin: serverOrigin } }), trusted).ok).toBe(true)
      expect(verifyOrigin(new Request(`${serverOrigin}/api`, { method: unsafe, headers: { origin: trustedExtra } }), trusted).ok).toBe(true)

      // Untrusted Origin and opaque `null` Origin (even if present in trustedOrigins) are always refused.
      expect(verifyOrigin(new Request(`${serverOrigin}/api`, { method: unsafe, headers: { origin: evilOrigin } }), trusted).ok).toBe(false)
      expect(verifyOrigin(new Request(`${serverOrigin}/api`, { method: unsafe, headers: { origin: 'null' } }), new Set([...trusted, 'null'])).ok).toBe(false)

      // Without Origin, cross-site / same-site Sec-Fetch-Site is refused; same-origin passes.
      expect(verifyOrigin(new Request(`${serverOrigin}/api`, { method: unsafe, headers: { 'sec-fetch-site': 'cross-site' } }), trusted).ok).toBe(false)
      expect(verifyOrigin(new Request(`${serverOrigin}/api`, { method: unsafe, headers: { 'sec-fetch-site': 'same-site' } }), trusted).ok).toBe(false)
      expect(verifyOrigin(new Request(`${serverOrigin}/api`, { method: unsafe, headers: { 'sec-fetch-site': 'same-origin' } }), trusted).ok).toBe(true)

      // Cookie with no Origin/Sec-Fetch-Site requires a trusted Referer.
      expect(verifyOrigin(new Request(`${serverOrigin}/api`, { method: unsafe, headers: { cookie: 'sid=1' } }), trusted).ok).toBe(false)
      expect(verifyOrigin(new Request(`${serverOrigin}/api`, { method: unsafe, headers: { cookie: 'sid=1', referer: `${evilOrigin}/p` } }), trusted).ok).toBe(false)
      expect(verifyOrigin(new Request(`${serverOrigin}/api`, { method: unsafe, headers: { cookie: 'sid=1', referer: `${serverOrigin}/p` } }), trusted).ok).toBe(true)
    }))
  })
})

describe('rate-limit IP address canonicalization (4b628f0)', () => {
  test('all IPv4 and IPv4-mapped IPv6 encodings (dotted, hex, bracketed, with port or zone) collapse to the same canonical IPv4', () => {
    const octet = fc.integer({ min: 0, max: 255 })
    const port = fc.integer({ min: 1, max: 65535 })

    fc.assert(fc.property(octet, octet, octet, octet, port, fc.boolean(), (a, b, c, d, p, upper) => {
      const canonical = `${a}.${b}.${c}.${d}`
      const hi = ((a << 8) | b).toString(16)
      const lo = ((c << 8) | d).toString(16)
      const hiPad = hi.padStart(4, '0')
      const loPad = lo.padStart(4, '0')
      const fmt = (s: string) => upper ? s.toUpperCase() : s

      const variants = [
        canonical,
        `${canonical}:${p}`,
        fmt(`::ffff:${canonical}`),
        fmt(`[::ffff:${canonical}]:${p}`),
        fmt(`0:0:0:0:0:ffff:${canonical}`),
        fmt(`::ffff:${hi}:${lo}`),
        fmt(`::ffff:${hiPad}:${loPad}`),
        fmt(`0:0:0:0:0:ffff:${hi}:${lo}`),
        fmt(`[::ffff:${hi}:${lo}]:${p}`),
        fmt(`::ffff:${hi}:${lo}%eth0`),
      ]
      for (const variant of variants)
        expect(rateLimitAddress(variant)).toBe(canonical)
    }))
  })

  test('IPv6 addresses in the same /64 share one bucket regardless of interface ID, zero compression, case, brackets, or zone', () => {
    const nonZeroPrefixFirst = fc.integer({ min: 1, max: 0xFFFF })
    const hextet = fc.integer({ min: 0, max: 0xFFFF })

    fc.assert(fc.property(
      nonZeroPrefixFirst,
      hextet,
      hextet,
      hextet,
      fc.tuple(hextet, hextet, hextet, hextet),
      fc.tuple(hextet, hextet, hextet, hextet),
      fc.integer({ min: 1, max: 65535 }),
      (p0, p1, p2, p3, iidA, iidB, port) => {
        const expected = `${p0.toString(16)}:${p1.toString(16)}:${p2.toString(16)}:${p3.toString(16)}::/64`
        const fullA = [p0, p1, p2, p3, ...iidA].map(n => n.toString(16).padStart(4, '0')).join(':')
        const fullB = [p0, p1, p2, p3, ...iidB].map(n => n.toString(16).toUpperCase()).join(':')
        const compressed = `${p0.toString(16)}:${p1.toString(16)}:${p2.toString(16)}:${p3.toString(16)}::${iidA[3].toString(16)}`

        expect(rateLimitAddress(fullA)).toBe(expected)
        expect(rateLimitAddress(`[${fullB}]:${port}`)).toBe(expected)
        expect(rateLimitAddress(`${compressed}%en0`)).toBe(expected)

        // A distinct /64 prefix never collides.
        const other = `${(p0 ^ 1).toString(16)}:${p1.toString(16)}:${p2.toString(16)}:${p3.toString(16)}::1`
        expect(rateLimitAddress(other)).not.toBe(expected)
      },
    ))
  })
})

describe('CORS Vary: Origin, allowlist enforcement, and wildcard preflight limits (c2cfde8)', () => {
  test('listed origins always vary on Origin and reflect only allowed origins; wildcard preflight allows reads only and runs seal', async () => {
    await fc.assert(fc.asyncProperty(
      fc.uniqueArray(safeOrigin, { minLength: 1, maxLength: 4 }),
      safeOrigin,
      fc.constantFrom('GET', 'POST', 'DELETE'),
      fc.constantFrom(undefined, 'Accept-Encoding', 'Origin, Accept-Encoding'),
      async (allowedList, probeOrigin, method, existingVary) => {
        const isAllowed = allowedList.includes(probeOrigin)
        const cors = createCors({ origins: allowedList, credentials: true })!
        const seal = (res: Response): Response => {
          res.headers.set('x-sealed', '1')
          return res
        }
        const handler = cors.wrapWith(seal)(() => new Response('ok', existingVary ? { headers: { vary: existingVary } } : undefined))

        // Normal request with probeOrigin.
        const res = await handler(new Request('https://api.example/data', { method, headers: { origin: probeOrigin } }))
        const varyTokens = (res.headers.get('vary') ?? '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean)
        expect(varyTokens.filter(t => t === 'origin')).toHaveLength(1)
        expect(res.headers.get('access-control-allow-origin')).toBe(isAllowed ? probeOrigin : null)
        expect(res.headers.get('access-control-allow-credentials')).toBe(isAllowed ? 'true' : null)

        // Request with NO Origin header still varies on Origin so caches do not mix responses.
        const noOriginRes = await handler(new Request('https://api.example/data', { method: 'GET' }))
        expect((noOriginRes.headers.get('vary') ?? '').toLowerCase()).toContain('origin')
        expect(noOriginRes.headers.get('access-control-allow-origin')).toBeNull()

        // Wildcard CORS preflight allows read methods only and passes through seal.
        const wild = createCors({ origins: '*' })!
        expect(wild.trusted).toEqual([])
        const wildHandler = wild.wrapWith(seal)(() => new Response('inner'))
        const preflightRes = await wildHandler(new Request('https://api.example/data', {
          method: 'OPTIONS',
          headers: { origin: probeOrigin, 'access-control-request-method': 'POST' },
        }))
        expect(preflightRes.status).toBe(204)
        expect(preflightRes.headers.get('x-sealed')).toBe('1')
        expect(preflightRes.headers.get('access-control-allow-origin')).toBe('*')
        const allowedMethods = (preflightRes.headers.get('access-control-allow-methods') ?? '').split(',').map(s => s.trim())
        expect(allowedMethods.every(m => m === 'GET' || m === 'HEAD')).toBe(true)
      },
    ), { numRuns: 50 })
  })
})

describe('cookies serialization, validation, and HTTPS Secure default (4b628f0, 8fdcf10, e60d1e9, 84f2e6b)', () => {
  const cookieName = fc.stringMatching(/^[A-Za-z0-9_.-]{1,16}$/)

  test('valid cookies round-trip; lone surrogates, invalid expires, and non-finite maxAge throw; fractional positive maxAge rounds up', () => {
    const wellFormedValue = fc.string({ maxLength: 40 }).map(s => s.toWellFormed())
    const loneSurrogate = fc.tuple(
      fc.string({ maxLength: 5 }).map(s => s.toWellFormed()),
      fc.integer({ min: 0xD800, max: 0xDFFF }),
      fc.string({ maxLength: 5 }).map(s => s.toWellFormed()),
    ).map(([a, code, b]) => `${a}${String.fromCharCode(code)}${b}`)

    fc.assert(fc.property(
      cookieName,
      wellFormedValue,
      loneSurrogate,
      fc.double({ min: 0.0001, max: 0.9999, noNaN: true }),
      fc.boolean(),
      (name, value, broken, fracAge, httpsSite) => {
        const req = new Request('http://app.example/')
        const store = CookieStore.fromRequest(req, false, httpsSite)
        store.set(name, value, { category: 'essential', maxAge: fracAge })

        const headers = new Headers()
        store.applyTo(headers)
        const setCookie = headers.getSetCookie()[0]!
        // Fractional positive maxAge never floors to 0 (which would delete the cookie).
        expect(setCookie).toContain('; Max-Age=1')
        // httpsSite forces Secure even over plain http without trustProxy.
        expect(setCookie.includes('; Secure')).toBe(httpsSite)

        // Round-trip the serialized `name=encoded` pair through a fresh CookieStore.
        const pair = setCookie.slice(0, setCookie.indexOf(';'))
        const parsed = new CookieStore(pair)
        expect(parsed.get(name)).toBe(value)

        // Lone surrogates, invalid Date, and non-finite maxAge always throw TypeError.
        expect(() => store.set(name, broken, { category: 'essential' })).toThrow(TypeError)
        expect(() => store.set(name, value, { category: 'essential', expires: new Date(Number.NaN) })).toThrow(TypeError)
        expect(() => store.set(name, value, { category: 'essential', maxAge: Number.NaN })).toThrow(TypeError)
        expect(() => store.set(name, value, { category: 'essential', maxAge: Number.POSITIVE_INFINITY })).toThrow(TypeError)
      },
    ))
  })
})

describe('consent cookie expiry, legacy compatibility, and reserved categories (eebfa29, e40f2dc)', () => {
  const catName = fc.stringMatching(/^[a-z][a-z0-9_-]{1,10}$/).filter(
    c => c !== 'essential' && c !== 'action' && c !== 'redirect' && c !== 'categories',
  )
  const policyVersion = fc.stringMatching(/^[a-z0-9._-]{0,10}$/)

  test('serialized consent round-trips while within maxAge, expires strictly after maxAge, and preserves legacy v1 cookies', () => {
    fc.assert(fc.property(
      fc.uniqueArray(catName, { minLength: 1, maxLength: 5 }),
      fc.array(fc.boolean(), { minLength: 5, maxLength: 5 }),
      policyVersion,
      fc.integer({ min: 1_700_000_000, max: 1_900_000_000 }),
      fc.integer({ min: 1, max: 86_400 }),
      fc.integer({ min: 1, max: 86_400 }),
      (declared, flags, version, decidedSec, maxAge, extraSec) => {
        const declaredSet = new Set(declared)
        const granted = new Set(declared.filter((_, i) => flags[i % flags.length]))
        const raw = serializeConsentCookie(granted, declared, version, new Date(decidedSec * 1000))

        // At exact expiry boundary and before it, consent holds.
        const atBoundary = parseConsentCookie(raw, declaredSet, version, maxAge, (decidedSec + maxAge) * 1000)
        expect(atBoundary.decided).toBe(true)
        expect([...atBoundary.granted].sort()).toEqual([...granted].sort())

        // Strictly past maxAge, consent counts as undecided even if the browser still sent the cookie.
        const expired = parseConsentCookie(raw, declaredSet, version, maxAge, (decidedSec + maxAge) * 1000 + extraSec)
        expect(expired.decided).toBe(false)
        expect(expired.granted.size).toBe(0)

        // A different policy version invalidates the stored choice.
        const mismatch = parseConsentCookie(raw, declaredSet, `${version}x`, maxAge, decidedSec * 1000)
        expect(mismatch.decided).toBe(false)

        // Legacy v1 cookies (no timestamp) still hold when no policy version is set, regardless of maxAge.
        const legacyRaw = `v1:${[...granted].join(',')}`
        const legacyUnversioned = parseConsentCookie(legacyRaw, declaredSet, '', maxAge, (decidedSec + maxAge * 10) * 1000)
        expect(legacyUnversioned.decided).toBe(true)
        expect([...legacyUnversioned.granted].sort()).toEqual([...granted].sort())
        if (version !== '')
          expect(parseConsentCookie(legacyRaw, declaredSet, version, maxAge, decidedSec * 1000).decided).toBe(false)
      },
    ))
  })

  test('normalizeConsentConfig rejects reserved form field names and delimiter characters', () => {
    const reserved = fc.constantFrom('action', 'redirect', 'categories')
    const pad = fc.constantFrom('', ' ', '  ')
    const badDelimiter = fc.tuple(catName, fc.constantFrom(',', ':'), catName).map(([a, sep, b]) => `${a}${sep}${b}`)

    fc.assert(fc.property(fc.array(catName, { maxLength: 3 }), reserved, pad, badDelimiter, (valid, res, ws, delim) => {
      expect(() => normalizeConsentConfig({ categories: [...valid, `${ws}${res}${ws}`] })).toThrow()
      expect(() => normalizeConsentConfig({ categories: [...valid, delim] })).toThrow()
    }))
  })
})

describe('HTML sanitizer idempotence, tag/attribute/URL stripping, and balance (e40f2dc)', () => {
  test('sanitized HTML removes dangerous tags, event handlers, comments, and unsafe URL schemes, balances tags, and is idempotent', () => {
    const badTag = fc.constantFrom('script', 'style', 'iframe', 'object', 'applet', 'noscript', 'template')
    const safeTag = fc.constantFrom('p', 'div', 'span', 'strong', 'em', 'blockquote', 'ul', 'li')
    const badUrl = fc.constantFrom(
      'javascript:alert(1)',
      'JavaScript:alert(1)',
      'java&#x09;script:alert(1)',
      'java&#10;script:alert(1)',
      'javascript&colon;alert(1)',
      '  \x01javascript:alert(1)',
      'vbscript:msgbox(1)',
      'data:text/html,<script>alert(1)</script>',
      'data:image/svg+xml;base64,PHN2Zz4=',
    )
    const fragment = fc.oneof(
      fc.tuple(badTag, fc.stringMatching(/^[a-z0-9()= ]{0,10}$/)).map(([t, body]) => `<${t}>DROP_CANARY_${body}</${t}>`),
      fc.tuple(badTag, fc.stringMatching(/^[a-z0-9]{1,8}$/)).map(([t, body]) => `<${t} src="x">${body}`),
      fc.tuple(fc.constantFrom('<!--', '<!-- '), fc.stringMatching(/^[a-z0-9 ]{0,10}$/), fc.constantFrom('-->', '--!>')).map(([a, b, c]) => `${a}${b}${c}`),
      fc.tuple(safeTag, fc.constantFrom('onclick', 'onerror', 'onload', 'style', 'id', 'name', 'data-pru-island')).map(([t, attr]) => `<${t} ${attr}="x">hi</${t}>`),
      badUrl.map(u => `<a href="${u}">click</a>`),
      badUrl.map(u => `<img src="${u}" srcset="${u} 1x, https://ok.example/a.png 2x">`),
      safeTag.map(t => `<${t} class="ok">unclosed`),
      fc.constant('<input type="text" value="x"><input type="checkbox" checked onclick="bad()">'),
      fc.stringMatching(/^[a-zA-Z0-9 .,!?]{1,12}$/),
    )

    fc.assert(fc.property(fc.array(fragment, { minLength: 1, maxLength: 8 }).map(parts => parts.join('')), safeSegment, (html, keep) => {
      const out = sanitizeMarkdownHtml(html)

      // Idempotence: a second pass changes nothing.
      expect(sanitizeMarkdownHtml(out)).toBe(out)

      // No comments or content of dropped tags (script/style/iframe/etc.) survive.
      expect(out).not.toContain('<!--')
      expect(out).not.toContain('DROP_CANARY_')

      // HTML5 `--!>` comment closer ends the comment so following safe content is kept.
      const afterBang = sanitizeMarkdownHtml(`<!-- hidden --!><p>${keep}</p>`)
      expect(afterBang).toBe(`<p>${keep}</p>`)

      // Inspect every surviving tag: no forbidden tags, no event handlers, no unsafe URL attrs, balanced stack.
      const forbiddenTags = new Set(['script', 'style', 'iframe', 'object', 'applet', 'noscript', 'template'])
      const voidTags = new Set(['br', 'hr', 'img', 'source', 'col', 'wbr', 'input'])
      const stack: string[] = []
      for (const m of out.matchAll(/<(\/?)([a-z0-9-]+)([^>]*)>/gi)) {
        const closing = m[1] === '/'
        const name = m[2]!.toLowerCase()
        const attrs = m[3]!
        const selfClosing = attrs.trimEnd().endsWith('/')
        expect(forbiddenTags.has(name)).toBe(false)
        if (!closing) {
          expect(attrs).not.toMatch(/\son[a-z]+\s*=/i)
          expect(attrs).not.toMatch(/\b(?:href|src|srcset|cite)\s*=\s*"[^"]*(?:javascript|vbscript|data:text\/html|data:image\/svg)/i)
          if (name === 'input')
            expect(attrs).toContain('type="checkbox"')
        }
        if (voidTags.has(name) || selfClosing)
          continue
        if (closing)
          expect(stack.pop()).toBe(name)
        else
          stack.push(name)
      }
      expect(stack).toEqual([])
    }), { numRuns: 150 })
  })
})

describe('CSP report log sanitization (bcf271a, 2093503)', () => {
  test('every violation field and error message strips C0 controls, DEL, U+0085, U+2028, and U+2029 and bounds length', async () => {
    const lineBreakers = fc.constantFrom('\n', '\r', '\t', '\x00', '\x1F', '\x7F', '\u0085', '\u2028', '\u2029')
    const dirtyString = fc.tuple(
      fc.stringMatching(/^[a-z0-9:/. -]{1,20}$/),
      lineBreakers,
      fc.stringMatching(/^[a-z0-9:/. -]{0,240}$/),
    ).map(([a, br, b]) => `${a}${br}${b}`)

    let handler: ((ctx: RequestContext) => Response | Promise<Response>) | undefined
    const recorded: Error[] = []
    registerCspReportRoute(
      (_method, _path, fn) => { handler = fn },
      (err) => { recorded.push(err as Error) },
    )

    const FORBIDDEN_RE = /[\x00-\x1F\x7F\x85\u2028\u2029]/

    await fc.assert(fc.asyncProperty(
      dirtyString,
      dirtyString,
      dirtyString,
      dirtyString,
      fc.boolean(),
      async (directive, blocked, page, sourceFile, useReportTo) => {
        recorded.length = 0
        const body = useReportTo
          ? JSON.stringify([{
              type: 'csp-violation',
              body: { effectiveDirective: directive, blockedURL: blocked, documentURL: page, sourceFile, lineNumber: 4 },
            }])
          : JSON.stringify({
              'csp-report': { 'effective-directive': directive, 'blocked-uri': blocked, 'document-uri': page, 'source-file': sourceFile, 'line-number': 4 },
            })
        const req = new Request('https://app.example/_pru/csp-report', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body,
        })
        const { ctx } = makeRequestContext(req, {})
        const res = await handler!(ctx)
        expect(res.status).toBe(204)
        expect(recorded).toHaveLength(1)

        const err = recorded[0]!
        expect(FORBIDDEN_RE.test(err.message)).toBe(false)
        const cause = err.cause as { directive: string, blockedUrl: string, page: string, sourceFile?: string }
        for (const field of [cause.directive, cause.blockedUrl, cause.page, cause.sourceFile ?? '']) {
          expect(FORBIDDEN_RE.test(field)).toBe(false)
          expect(field.length).toBeLessThanOrEqual(203)
        }
      },
    ), { numRuns: 80 })
  })
})

describe('form parsing, error flash filtering, and action protection (f96080c, f083fbe, 26898ab, 8fdcf10, c464d13)', () => {
  test('parseFormData maps [] arrays, dotted objects, and Object.prototype field names without prototype pollution', () => {
    const flatKey = fc.constantFrom('name', 'email', '__proto__', 'constructor', 'toString', 'valueOf', 'hasOwnProperty')
    const nestedSeg = fc.stringMatching(/^[a-z]{1,6}$/)
    const unsafeSeg = fc.constantFrom('__proto__', 'constructor', 'prototype')

    fc.assert(fc.property(
      fc.array(fc.tuple(flatKey, fc.string({ maxLength: 10 })), { minLength: 1, maxLength: 6 }),
      fc.array(fc.string({ maxLength: 10 }), { minLength: 1, maxLength: 4 }),
      nestedSeg,
      nestedSeg,
      fc.string({ maxLength: 10 }),
      unsafeSeg,
      (flatPairs, arrValues, parent, child, leafVal, unsafe) => {
        fc.pre(parent !== 'name' && parent !== 'email' && parent !== 'items' && parent !== 'constructor' && parent !== 'toString' && parent !== 'valueOf' && parent !== 'hasOwnProperty')
        const fd = new FormData()
        const flatOracle = new Map<string, string[]>()
        for (const [k, v] of flatPairs) {
          fd.append(k, v)
          const list = flatOracle.get(k) ?? []
          list.push(v)
          flatOracle.set(k, list)
        }
        for (const v of arrValues)
          fd.append('items[]', v)
        fd.append(`${parent}.${child}`, leafVal)
        fd.append(`${unsafe}.polluted`, 'evil')
        fd.append(`${parent}.${unsafe}.polluted`, 'evil')

        const parsed = parseFormData(fd)

        // Prototype is never polluted.
        expect(({} as Record<string, unknown>).polluted).toBeUndefined()
        expect(Object.getPrototypeOf(parsed)).toBe(Object.prototype)

        // Every flat key (including __proto__ and constructor) is an OWN property with the expected scalar or array.
        for (const [k, vals] of flatOracle) {
          expect(Object.hasOwn(parsed, k)).toBe(true)
          expect(parsed[k]).toEqual(vals.length === 1 ? vals[0] : vals)
        }

        // Trailing [] always yields an array even for a single entry.
        expect(Array.isArray(parsed.items)).toBe(true)
        expect(parsed.items).toEqual(arrValues)

        // Valid dotted path nests cleanly; unsafe dotted paths are dropped.
        const nested = parsed[parent] as Record<string, unknown>
        expect(nested[child]).toBe(leafVal)
        expect(Object.hasOwn(nested, unsafe)).toBe(false)

        // Scalar + dotted conflict always throws.
        const conflict = new FormData()
        conflict.append(parent, 'scalar')
        conflict.append(`${parent}.${child}`, 'nested')
        expect(() => parseFormData(conflict)).toThrow()
      },
    ))
  })

  test('error flash allowlist keeps address/locale code fields, excludes secrets, and caps cookie size under 4 KB', () => {
    const safeCodeField = fc.constantFrom('postalCode', 'zip_code', 'countryCode', 'code_postal', 'codePays', 'lang_code', 'currencyCode', 'regionCode', 'area_code', 'dialCode')
    const secretField = fc.constantFrom('password', 'secret', 'token', 'otp', 'pin', 'cvv', 'authCode', 'resetCode', 'code', 'verification_code', 'iban', 'creditCard')

    fc.assert(fc.property(
      fc.uniqueArray(safeCodeField, { minLength: 1, maxLength: 4 }),
      fc.uniqueArray(secretField, { minLength: 1, maxLength: 4 }),
      fc.string({ minLength: 1, maxLength: 40 }),
      fc.string({ minLength: 250, maxLength: 350 }),
      (safeFields, secrets, val, longVal) => {
        const properties: Record<string, { type: string }> = {}
        for (const f of [...safeFields, ...secrets])
          properties[f] = { type: 'string' }

        const schema: StandardSchemaV1 = {
          '~standard': {
            version: 1,
            vendor: 'test',
            validate: v => ({ value: v }),
            jsonSchema: {
              input: () => ({ type: 'object', properties }),
              output: () => ({ type: 'object', properties }),
            },
          },
        }

        const allow = flashAllowlist({ schema, flashFields: undefined })
        for (const f of safeFields)
          expect(allow.has(f)).toBe(true)
        for (const f of secrets)
          expect(allow.has(f)).toBe(false)

        // Build a flash cookie with oversized values and secrets; verify hydration only returns allowed fields and respects byte cap.
        const rawBody: Record<string, string> = {}
        for (const f of safeFields)
          rawBody[f] = val
        for (const f of secrets)
          rawBody[f] = 'top-secret'
        for (let i = 0; i < 20; i++)
          rawBody[`extra${i}`] = longVal
        const wideAllow = new Set([...allow, ...Array.from({ length: 20 }, (_, i) => `extra${i}`)])
        const signed = buildActionErrorFlash('/_action/test', 'Bad input', undefined, rawBody, wideAllow)
        expect(Buffer.byteLength(encodeURIComponent(signed), 'utf8')).toBeLessThan(4096)

        const cookies = new CookieStore(`${ACTION_ERROR_COOKIE}=${encodeURIComponent(signed)}`)
        const locals: Record<string, unknown> = {}
        expect(hydrateActionErrorFlash({ cookies, locals })).toBe(true)
        const flash = locals.actionError as { values?: Record<string, string> }
        for (const f of secrets)
          expect(flash.values?.[f]).toBeUndefined()
      },
    ))
  })

  test('form protection refuses nestable honeypots, enforces [minTime, MAX_FORM_AGE_MS], and emits one opaque error message', () => {
    const nestableName = fc.tuple(safeSegment, fc.constantFrom('.', '[', ']'), safeSegment).map(([a, ch, b]) => `${a}${ch}${b}`)
    const actionUrl = safeSegment.map(s => `/_pru/a/${s}`)

    fc.assert(fc.property(
      nestableName,
      fc.integer({ min: 1_700_000_000_000, max: 1_800_000_000_000 }),
      fc.integer({ min: 0, max: 10_000 }),
      fc.integer({ min: -5_000, max: MAX_FORM_AGE_MS + 10_000 }),
      actionUrl,
      (badHp, issuedAt, minTime, elapsed, url) => {
        expect(() => assertActionProtect({ honeypot: badHp })).toThrow()

        const token = signFormTimestamp(issuedAt, url)
        const now = issuedAt + elapsed
        const shouldPass = elapsed >= minTime && elapsed <= MAX_FORM_AGE_MS
        expect(verifyFormTimestamp(token, minTime, now, url).ok).toBe(shouldPass)

        // Bound actionUrl must match; tampering fails.
        expect(verifyFormTimestamp(token, minTime, issuedAt + minTime, `${url}-other`).ok).toBe(false)
        expect(verifyFormTimestamp(`${token}0`, minTime, issuedAt + minTime, url).ok).toBe(false)

        // All failure causes (honeypot filled, missing token, too fast, expired) return the same opaque error string.
        const protect = { honeypot: 'website_url', minTime: 1000 }
        const reasons = [
          verifyActionProtection(protect, { website_url: 'bot', [FORM_TIMESTAMP_FIELD]: token }, issuedAt + 2000, url),
          verifyActionProtection(protect, {}, issuedAt + 2000, url),
          verifyActionProtection(protect, { [FORM_TIMESTAMP_FIELD]: token }, issuedAt + 500, url),
          verifyActionProtection(protect, { [FORM_TIMESTAMP_FIELD]: token }, issuedAt + MAX_FORM_AGE_MS + 1, url),
        ]
        for (const r of reasons) {
          expect(r.ok).toBe(false)
          if (!r.ok)
            expect(r.error).toBe('Submission rejected')
        }
      },
    ))
  })
})

describe('webhook HMAC verification over raw bytes (8fdcf10)', () => {
  test('all three schemes verify exact raw bytes (including non-UTF-8 bytes) and reject single-byte flips or stale timestamps', async () => {
    const schemeArb = fc.constantFrom('github' as const, 'stripe' as const, 'standard' as const)
    // Include high bytes (0x80..0xFF) so invalid UTF-8 sequences are guaranteed to appear.
    const rawBytesArb = fc.uint8Array({ minLength: 1, maxLength: 64 }).filter(arr => arr.some(b => b >= 0x80))
    const rawSecretArb = fc.stringMatching(/^[A-Za-z0-9]{16,32}$/)

    await fc.assert(fc.asyncProperty(
      schemeArb,
      rawBytesArb,
      rawSecretArb,
      fc.integer({ min: 0, max: 63 }),
      async (scheme, bytes, rawSecret, flipIdx) => {
        const secret = scheme === 'standard' ? `whsec_${Buffer.from(rawSecret).toString('base64')}` : rawSecret
        const nowSec = Math.floor(Date.now() / 1000)

        const signHeaders = (payload: Uint8Array<ArrayBuffer>, tsSec: number): Record<string, string> => {
          if (scheme === 'github') {
            const mac = new Bun.CryptoHasher('sha256', secret).update(payload).digest('hex')
            return { 'x-hub-signature-256': `sha256=${mac}` }
          }
          if (scheme === 'stripe') {
            const mac = new Bun.CryptoHasher('sha256', secret).update(`${tsSec}.`).update(payload).digest('hex')
            return { 'stripe-signature': `t=${tsSec},v1=${mac}` }
          }
          const key = Buffer.from(secret.slice('whsec_'.length), 'base64')
          const id = 'msg_prop'
          const mac = new Bun.CryptoHasher('sha256', key).update(`${id}.${tsSec}.`).update(payload).digest('base64')
          return { 'webhook-id': id, 'webhook-timestamp': String(tsSec), 'webhook-signature': `v1,${mac}` }
        }

        const buf = new Uint8Array(bytes)
        const okReq = new Request('https://app.example/hook', { method: 'POST', headers: signHeaders(buf, nowSec), body: buf })
        const verified = await verifyWebhook(okReq, scheme, secret)
        expect(verified).toBe(new TextDecoder().decode(buf))

        // Flipping any single byte must invalidate the signature.
        const flipped = new Uint8Array(buf)
        flipped[flipIdx % flipped.length]! ^= 0x01
        const badReq = new Request('https://app.example/hook', { method: 'POST', headers: signHeaders(buf, nowSec), body: flipped })
        expect(await verifyWebhook(badReq, scheme, secret)).toBeUndefined()

        // Stale timestamp outside tolerance fails for timestamped schemes.
        if (scheme !== 'github') {
          const staleReq = new Request('https://app.example/hook', { method: 'POST', headers: signHeaders(buf, nowSec - 600), body: buf })
          expect(await verifyWebhook(staleReq, scheme, secret, { toleranceSeconds: 300 })).toBeUndefined()
        }
      },
    ), { numRuns: 60 })
  })
})

describe('route cache byte accounting, tracking keys, 304 Vary, invalidation, and private read tracking (e7b20cb, 6699eec, 230b8d6, 2093503, 7188257, fbbbc52)', () => {
  test('RouteCache.bytes stays exact across replacements, compression of replaced entries, deletions, invalidations, and evictions', () => {
    type CacheOp =
      | { t: 'set', k: number, big: boolean, tag: string }
      | { t: 'hit', k: number, enc: 'gzip' | 'zstd' | '' }
      | { t: 'compressStale', k: number, enc: 'gzip' | 'zstd' }
      | { t: 'delete', k: number }
      | { t: 'invalidate', tag: string }
      | { t: 'clear' }

    const opArb: fc.Arbitrary<CacheOp> = fc.oneof(
      fc.record({ t: fc.constant('set' as const), k: fc.integer({ min: 0, max: 3 }), big: fc.boolean(), tag: fc.constantFrom('a', 'b') }),
      fc.record({ t: fc.constant('hit' as const), k: fc.integer({ min: 0, max: 3 }), enc: fc.constantFrom('gzip' as const, 'zstd' as const, '' as const) }),
      fc.record({ t: fc.constant('compressStale' as const), k: fc.integer({ min: 0, max: 3 }), enc: fc.constantFrom('gzip' as const, 'zstd' as const) }),
      fc.record({ t: fc.constant('delete' as const), k: fc.integer({ min: 0, max: 3 }) }),
      fc.record({ t: fc.constant('invalidate' as const), tag: fc.constantFrom('a', 'b') }),
      fc.record({ t: fc.constant('clear' as const) }),
    )

    const compressCache = new CompressionCache()
    const bigHtml = `<html><body>${'hello prunelle '.repeat(40)}</body></html>`
    const smallHtml = '<p>hi</p>'

    fc.assert(fc.property(fc.array(opArb, { minLength: 1, maxLength: 30 }), (ops) => {
      const cache = new RouteCache({ maxEntries: 3, maxBytes: 4096 })
      const keys = [0, 1, 2, 3].map(i => `app.example/p/${i}`)
      const held = new Map<number, ReturnType<RouteCache['set']>>()

      for (const op of ops) {
        if (op.t === 'set') {
          const entry = cache.set(keys[op.k]!, op.big ? bigHtml : smallHtml, { 'content-type': 'text/html' }, buildRouteCacheSpec(60_000, 60_000, [op.tag]))
          held.set(op.k, entry)
        }
        else if (op.t === 'hit') {
          const hit = cache.lookup(keys[op.k]!)
          if (hit !== undefined) {
            const req = new Request(`https://${keys[op.k]!}`, op.enc ? { headers: { 'accept-encoding': op.enc } } : undefined)
            cache.respondHit(hit.entry, req, 'req-1', compressCache)
          }
        }
        else if (op.t === 'compressStale') {
          // Hold a reference to an entry, replace it with a newer set, then compress the old replaced entry (6699eec).
          const oldEntry = held.get(op.k)
          if (oldEntry !== undefined) {
            cache.set(keys[op.k]!, bigHtml, { 'content-type': 'text/html' }, buildRouteCacheSpec(60_000))
            const req = new Request(`https://${keys[op.k]!}`, { headers: { 'accept-encoding': op.enc } })
            cache.respondHit(oldEntry, req, 'req-old', compressCache)
          }
        }
        else if (op.t === 'delete') {
          cache.delete(keys[op.k]!)
        }
        else if (op.t === 'invalidate') {
          cache.invalidate((_path, tags) => tags.includes(op.tag))
        }
        else {
          cache.clear()
        }

        expect(cache.bytes).toBeGreaterThanOrEqual(0)
        expect(cache.size).toBeLessThanOrEqual(3)
        expect(cache.bytes).toBeLessThanOrEqual(4096)
        if (cache.size === 0)
          expect(cache.bytes).toBe(0)
      }

      // Deleting every remaining key must bring byte count back to exactly 0 (zero byte-count drift).
      for (const k of keys)
        cache.delete(k)
      expect(cache.size).toBe(0)
      expect(cache.bytes).toBe(0)
    }), { numRuns: 100 })
  })

  test('tracking params never split cache keys, routeCacheKeyFromUrl matches routeCacheKey, and 304 repeats Vary: Accept-Encoding', () => {
    const trackingKey = fc.constantFrom('utm_source', 'utm_medium', 'utm_campaign', 'gclid', 'gbraid', 'wbraid', 'dclid', 'fbclid', 'msclkid', 'mc_cid', 'mc_eid')
    const realKey = fc.constantFrom('page', 'sort', 'q', 'tag')
    const valArb = fc.stringMatching(/^[a-z0-9_-]{1,8}$/)
    const compressCache = new CompressionCache()

    fc.assert(fc.property(
      fc.constantFrom('http', 'https'),
      safeHost,
      safeSegment,
      fc.array(fc.tuple(realKey, valArb), { maxLength: 3 }),
      fc.array(fc.tuple(trackingKey, valArb), { minLength: 1, maxLength: 3 }),
      (scheme, host, seg, realParams, trackParams) => {
        const bareUrl = `${scheme}://${host}/${seg}`
        const baseQs = realParams.map(([k, v]) => `${k}=${v}`).join('&')
        const baseUrl = `${bareUrl}${baseQs ? `?${baseQs}` : ''}`
        const mixedQs = [...realParams, ...trackParams].map(([k, v]) => `${k}=${v}`).join('&')
        const trackedUrl = `${bareUrl}?${mixedQs}`
        const trackOnlyUrl = `${bareUrl}?${trackParams.map(([k, v]) => `${k}=${v}`).join('&')}`
        const loneQueryUrl = `${bareUrl}?`
        const loneQueryFragUrl = `${bareUrl}?#frag`
        const rootLoneQueryFragUrl = `${scheme}://${host}/?#frag`

        expect(routeCacheKeyFromUrl(baseUrl)).toBe(routeCacheKey(new URL(baseUrl)))
        expect(routeCacheKeyFromUrl(trackedUrl)).toBe(routeCacheKey(new URL(trackedUrl)))
        expect(routeCacheKeyFromUrl(trackedUrl)).toBe(routeCacheKeyFromUrl(baseUrl))
        expect(routeCacheKeyFromUrl(trackOnlyUrl)).toBe(routeCacheKey(new URL(trackOnlyUrl)))
        expect(routeCacheKeyFromUrl(trackOnlyUrl)).toBe(routeCacheKeyFromUrl(bareUrl))
        expect(routeCacheKeyFromUrl(loneQueryUrl)).toBe(routeCacheKey(new URL(loneQueryUrl)))
        expect(routeCacheKeyFromUrl(loneQueryUrl)).toBe(routeCacheKeyFromUrl(bareUrl))
        expect(routeCacheKeyFromUrl(loneQueryFragUrl)).toBe(routeCacheKey(new URL(loneQueryFragUrl)))
        expect(routeCacheKeyFromUrl(loneQueryFragUrl)).toBe(routeCacheKeyFromUrl(bareUrl))
        expect(routeCacheKeyFromUrl(rootLoneQueryFragUrl)).toBe(routeCacheKey(new URL(rootLoneQueryFragUrl)))

        // 304 response on a cached entry repeats Vary: Accept-Encoding when compression is enabled.
        const cache = new RouteCache()
        const entry = cache.set(routeCacheKeyFromUrl(baseUrl), '<p>body</p>', { 'content-type': 'text/html' }, buildRouteCacheSpec(60_000))!
        const res304 = cache.respondHit(entry, new Request(baseUrl, { headers: { 'if-none-match': entry.etag } }), 'req-304', compressCache)
        expect(res304.status).toBe(304)
        expect((res304.headers.get('vary') ?? '').toLowerCase()).toContain('accept-encoding')
      },
    ))
  })

  test('cacheTargetMatcher rejects ?, handles literal % and # slugs, and scopes prefixes cleanly', () => {
    fc.assert(fc.property(safeSegment, safeSegment, safeSegment, (a, b, tag) => {
      fc.pre(a !== b)
      // Any ? target is rejected.
      expect(() => cacheTargetMatcher([`/${a}?x=1`])).toThrow()
      expect(() => cacheTargetMatcher([`/${a}?`])).toThrow()
      // Wildcards anywhere except trailing /* are rejected.
      expect(() => cacheTargetMatcher([`/${a}/*/end`])).toThrow()
      expect(() => cacheTargetMatcher([`/${a}*`])).toThrow()

      // Literal % (not a valid hex escape) and # match their encoded slug path.
      const percentMatch = cacheTargetMatcher([`/${a}/100%`])
      expect(percentMatch(`/${a}/100%25`, [])).toBe(true)
      expect(percentMatch(`/${a}/100`, [])).toBe(false)

      const hashMatch = cacheTargetMatcher([`/${a}/${b}#sec`])
      expect(hashMatch(`/${a}/${b}%23sec`, [])).toBe(true)
      expect(hashMatch(`/${a}/${b}`, [])).toBe(false)

      // Prefix /a/* matches /a and /a/b (with or without trailing slash), never /ab.
      const prefixMatch = cacheTargetMatcher([`/${a}/*`, { tag }])
      expect(prefixMatch(`/${a}`, [])).toBe(true)
      expect(prefixMatch(`/${a}/`, [])).toBe(true)
      expect(prefixMatch(`/${a}/${b}`, [])).toBe(true)
      expect(prefixMatch(`/${a}${b}`, [])).toBe(false)
      expect(prefixMatch(`/${b}`, [tag])).toBe(true)
      expect(prefixMatch(`/${b}`, [])).toBe(false)
    }))
  })

  test('trackPrivateReads flags every private access while allowing URL-derived locals and safe headers', () => {
    const privateTrigger = fc.constantFrom('cookies', 'consent', 'ip', 'cookieHeader', 'authHeader', 'headerEntries', 'otherLocal')

    fc.assert(fc.property(safeSegment, safeSegment, privateTrigger, (urlKey, privateKey, trigger) => {
      fc.pre(urlKey !== privateKey)
      const req = new Request('https://app.example/page', { headers: { cookie: 'a=1', authorization: 'Bearer x', accept: 'text/html' } })
      const { ctx } = makeRequestContext(req, {})
      ;(ctx.locals as Record<string, unknown>)[urlKey] = 'fr'
      markUrlDerivedLocals(ctx.locals)
      ;(ctx.locals as Record<string, unknown>)[privateKey] = 'secret-user'

      const tracker = trackPrivateReads(ctx)
      // Safe reads do not taint the cache entry.
      expect((tracker.locals as Record<string, unknown>)[urlKey]).toBe('fr')
      expect(tracker.ctx.request.headers.get('accept')).toBe('text/html')
      expect(tracker.didReadPrivate()).toBe(false)

      // Any private read flips didReadPrivate() to true.
      if (trigger === 'cookies')
        void tracker.ctx.cookies
      else if (trigger === 'consent')
        void tracker.consent.decided
      else if (trigger === 'ip')
        void tracker.ctx.ip
      else if (trigger === 'cookieHeader')
        tracker.ctx.request.headers.get('Cookie')
      else if (trigger === 'authHeader')
        tracker.ctx.request.headers.has('AUTHORIZATION')
      else if (trigger === 'headerEntries')
        void [...tracker.ctx.request.headers.entries()]
      else
        void (tracker.locals as Record<string, unknown>)[privateKey]

      expect(tracker.didReadPrivate()).toBe(true)
    }))
  })
})

describe('compression negotiation, MIME compressibility, and HEAD sidecar parity (e60d1e9, 27edf4f, 2093503, 7188257)', () => {
  test('pickEncoding matches an independent RFC 9110 q-value oracle and isCompressibleType covers fonts, ico, text, +json/+xml', () => {
    const tokenArb = fc.constantFrom('zstd', 'gzip', 'br', 'deflate', 'x-gzip', 'myzstd', 'identity')
    const qArb = fc.option(fc.constantFrom(0, 0.1, 0.5, 0.8, 1), { nil: undefined })
    const entryArb = fc.tuple(tokenArb, qArb, fc.boolean())

    // Independent oracle for Accept-Encoding negotiation between zstd (preferred on tie) and gzip.
    const oraclePick = (entries: readonly [string, number | undefined, boolean][]): 'zstd' | 'gzip' | undefined => {
      const scores = new Map<string, number>()
      for (const [tok, q] of entries)
        scores.set(tok.toLowerCase(), q ?? 1)
      const z = scores.get('zstd') ?? -1
      const g = scores.get('gzip') ?? -1
      if (z <= 0 && g <= 0)
        return undefined
      return z >= g ? 'zstd' : 'gzip'
    }

    fc.assert(fc.property(fc.array(entryArb, { minLength: 1, maxLength: 5 }), (entries) => {
      const header = entries
        .map(([tok, q, upper]) => {
          const name = upper ? tok.toUpperCase() : tok
          return q === undefined ? name : `${name};q=${q}`
        })
        .join(', ')
      expect(pickEncoding(header)).toBe(oraclePick(entries))
      // mergeVaryValue never duplicates a token regardless of case.
      const merged = mergeVaryValue('accept-encoding, Origin', 'Accept-Encoding')
      expect(merged.toLowerCase().split(',').map(s => s.trim()).filter(s => s === 'accept-encoding')).toHaveLength(1)
    }))

    // Font and icon MIME types (27edf4f) are compressible regardless of parameters or casing; SSE is never compressed.
    const compressibleMime = fc.constantFrom('font/ttf', 'font/otf', 'image/x-icon', 'text/html', 'application/ld+json', 'image/svg+xml')
    fc.assert(fc.property(compressibleMime, fc.boolean(), (mime, withCharset) => {
      expect(isCompressibleType(withCharset ? `${mime.toUpperCase()}; charset=utf-8` : mime)).toBe(true)
      expect(isCompressibleType('text/event-stream')).toBe(false)
      expect(isCompressibleType('image/png')).toBe(false)
    }))
  })

  test('serveFile HEAD matches GET encoding, ETag, Vary, and exact byte length for identity and precompressed sidecars', async () => {
    const serveFile = createFileServer({
      compressEnabled: true,
      compressCache: new CompressionCache(),
      withHsts: res => res,
    })

    await fc.assert(fc.asyncProperty(
      fc.uint8Array({ minLength: 10, maxLength: 80 }),
      fc.uint8Array({ minLength: 4, maxLength: 30 }),
      fc.uint8Array({ minLength: 5, maxLength: 35 }),
      fc.boolean(),
      fc.boolean(),
      fc.constantFrom('', 'gzip', 'br', 'br, gzip', 'gzip;q=1, br;q=0.5', 'br;q=0, gzip'),
      async (raw, brBytes, gzBytes, hasBr, hasGz, acceptEnc) => {
        const file = servedFile({
          key: 'asset.js',
          source: { bytes: new Uint8Array(raw) },
          headers: { 'content-type': 'text/javascript; charset=utf-8' },
          compressible: false,
          br: hasBr ? { bytes: new Uint8Array(brBytes) } : undefined,
          gz: hasGz ? { bytes: new Uint8Array(gzBytes) } : undefined,
        })
        const expectedPre = pickPrecompressedEncoding(acceptEnc || null, { br: hasBr, gz: hasGz })
        const getReq = new Request('https://app.example/asset.js', acceptEnc ? { headers: { 'accept-encoding': acceptEnc } } : undefined)
        const headReq = new Request('https://app.example/asset.js', acceptEnc ? { method: 'HEAD', headers: { 'accept-encoding': acceptEnc } } : { method: 'HEAD' })

        const getRes = await serveFile(getReq, file)
        const headRes = await serveFile(headReq, file)
        const getBody = await getRes.bytes()

        expect(headRes.status).toBe(getRes.status)
        expect((await headRes.bytes()).byteLength).toBe(0)
        expect(headRes.headers.get('content-encoding')).toBe(expectedPre ?? null)
        expect(headRes.headers.get('content-encoding')).toBe(getRes.headers.get('content-encoding'))
        expect(headRes.headers.get('content-length')).toBe(String(getBody.byteLength))
        expect(headRes.headers.get('etag')).toBe(getRes.headers.get('etag'))
        expect(headRes.headers.get('vary')).toBe(getRes.headers.get('vary'))

        // 304 repeats Vary when any sidecar exists.
        if (hasBr || hasGz) {
          const res304 = await serveFile(new Request('https://app.example/asset.js', { headers: { 'if-none-match': file.etag! } }), file)
          expect(res304.status).toBe(304)
          expect((res304.headers.get('vary') ?? '').toLowerCase()).toContain('accept-encoding')
        }
      },
    ), { numRuns: 50 })
  })
})

describe('request body limits and plugin route shadowing (e60d1e9, 8fdcf10)', () => {
  test('enforceRequestBodyLimit accepts iff body length <= maxBytes across arbitrary chunk splits and preserves exact bytes', async () => {
    await fc.assert(fc.asyncProperty(
      fc.array(fc.uint8Array({ minLength: 1, maxLength: 24 }), { minLength: 1, maxLength: 6 }),
      fc.integer({ min: 1, max: 120 }),
      fc.boolean(),
      async (chunks, maxBytes, lieLowContentLength) => {
        const total = chunks.reduce((sum, c) => sum + c.byteLength, 0)
        const expected = new Uint8Array(total)
        let off = 0
        for (const c of chunks) {
          expected.set(c, off)
          off += c.byteLength
        }
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            for (const c of chunks)
              controller.enqueue(c)
            controller.close()
          },
        })
        const headers = new Headers()
        if (lieLowContentLength)
          headers.set('content-length', '1')
        const req = new Request('https://app.example/upload', { method: 'POST', headers, body: stream })
        const result = await enforceRequestBodyLimit(req, maxBytes)

        expect(result.ok).toBe(total <= maxBytes)
        if (result.ok) {
          const actual = await result.request.bytes()
          expect(actual).toEqual(expected)
        }
      },
    ), { numRuns: 60 })
  })

  test('shadowedPages reports every GET/HEAD/ALL plugin route colliding with a page path up to a trailing slash', () => {
    const pathArb = fc.oneof(
      fc.constant('/'),
      fc.array(safeSegment, { minLength: 1, maxLength: 3 }).map(segs => `/${segs.join('/')}`),
    )
    const methodArb = fc.constantFrom('GET', 'HEAD', 'ALL', 'POST', 'PUT', 'DELETE', 'get', 'all')

    fc.assert(fc.property(
      fc.array(fc.tuple(pathArb, fc.boolean()), { minLength: 1, maxLength: 5 }),
      fc.array(fc.tuple(methodArb, pathArb, fc.boolean()), { minLength: 1, maxLength: 5 }),
      (pageSpecs, claimSpecs) => {
        const norm = (p: string) => p.length > 1 && p.endsWith('/') ? p.slice(0, -1) : p
        const pages = pageSpecs.map(([p, slash], i) => ({ path: slash && p !== '/' ? `${p}/` : p, file: `p${i}.tsx` }))
        const claims = claimSpecs.map(([m, p, slash], i) => ({ plugin: `pl${i}`, method: m, path: slash && p !== '/' ? `${p}/` : p }))

        const found = shadowedPages(pages, claims)
        // Independent oracle: Cartesian check over GET/HEAD/ALL and normalized paths.
        const expectedCount = claims.reduce((acc, c) => {
          const upper = c.method.toUpperCase()
          if (upper !== 'GET' && upper !== 'HEAD' && upper !== 'ALL')
            return acc
          return acc + pages.filter(p => norm(p.path) === norm(c.path)).length
        }, 0)
        expect(found).toHaveLength(expectedCount)
      },
    ))
  })
})

describe('shared-store listener isolation and LISTEN catch-up (2f70641, b25d10c, e7b20cb, 8caf0a1)', () => {
  interface PgRow { id: number, channel: string, payload: string, origin: string }

  function fakePgSql(initialRows: PgRow[], raceRows: PgRow[], fireOnListen: boolean) {
    const rows: PgRow[] = [...initialRows]
    let onNotify: ((payload: string) => void) | undefined

    const exec = (strings: TemplateStringsArray, ...values: unknown[]): Promise<unknown> => {
      const text = strings.join('?')
      if (text.includes('as now'))
        return Promise.resolve([{ now: String(Date.now()) }])
      if (text.includes('coalesce(max(id), 0)')) {
        const maxId = rows.reduce((m, r) => Math.max(m, r.id), 0)
        return Promise.resolve([{ id: String(maxId) }])
      }
      if (text.includes('from prunelle_messages where id >')) {
        const cursor = Number(values[0])
        return Promise.resolve(rows.filter(r => r.id > cursor).sort((a, b) => a.id - b.id))
      }
      return Promise.resolve([])
    }

    const sql = Object.assign(exec, {
      unsafe: () => Promise.resolve([]),
      begin: async <T>(fn: (tx: SQL) => Promise<T>): Promise<T> => fn(sql as unknown as SQL),
      listen: async (channel: string, notify: (payload: string) => void, onlisten?: () => void) => {
        onNotify = notify
        // Simulate messages published after cursor init while LISTEN was establishing (8caf0a1).
        for (const r of raceRows)
          rows.push(r)
        if (fireOnListen)
          onlisten?.()
        return { channel, unlisten: async () => { onNotify = undefined } }
      },
      notify: async () => undefined,
      close: async () => undefined,
    })

    return {
      sql: sql as unknown as SQL,
      push(row: PgRow) {
        rows.push(row)
        onNotify?.('')
      },
    }
  }

  test('throwing listeners never block healthy siblings and messages published during LISTEN startup are delivered in order', async () => {
    const errSpy = spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      await fc.assert(fc.asyncProperty(
        fc.array(fc.boolean(), { minLength: 2, maxLength: 6 }).filter(flags => flags.includes(true) && flags.includes(false)),
        fc.array(fc.stringMatching(/^[a-z0-9]{1,8}$/), { minLength: 1, maxLength: 4 }),
        fc.array(fc.stringMatching(/^[a-z0-9]{1,8}$/), { minLength: 1, maxLength: 4 }),
        fc.boolean(),
        async (throwsFlags, racePayloads, livePayloads, fireOnListen) => {
          const raceRows: PgRow[] = racePayloads.map((p, i) => ({ id: i + 1, channel: 'ch', payload: p, origin: 'peer' }))
          const fake = fakePgSql([], raceRows, fireOnListen)
          const store = openSharedStore('postgres://local/test', '/app', { sql: fake.sql, retryBaseMs: 5 })
          try {
            const received = throwsFlags.map(() => [] as string[])
            for (let i = 0; i < throwsFlags.length; i++) {
              const shouldThrow = throwsFlags[i]!
              const bucket = received[i]!
              store.subscribe('ch', (payload) => {
                if (shouldThrow)
                  throw new Error('listener boom')
                bucket.push(payload)
              })
            }

            // Let schema + LISTEN + catch-up drain settle: messages published during LISTEN startup must arrive WITHOUT waiting for another NOTIFY (8caf0a1).
            await Bun.sleep(5)
            for (let i = 0; i < throwsFlags.length; i++) {
              if (!throwsFlags[i])
                expect(received[i]).toEqual(racePayloads)
            }
            // Publish live messages after LISTEN is established.
            let nextId = raceRows.length + 1
            for (const p of livePayloads)
              fake.push({ id: nextId++, channel: 'ch', payload: p, origin: 'peer' })
            await Bun.sleep(5)

            const expected = [...racePayloads, ...livePayloads]
            for (let i = 0; i < throwsFlags.length; i++) {
              if (!throwsFlags[i])
                expect(received[i]).toEqual(expected)
            }
          }
          finally {
            await store.close()
          }
        },
      ), { numRuns: 20 })
    }
    finally {
      errSpy.mockRestore()
    }
  })
})
