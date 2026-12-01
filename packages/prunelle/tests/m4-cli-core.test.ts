import { describe, expect, test } from 'bun:test'
import { externalRedirectWarnings, proxyWithoutSiteWarnings, securityConfigWarnings } from '../src/cli/check-security'
import { createRequestConsent, normalizeConsentConfig, parseConsentCookie } from '../src/server/consent'
import { verifyOrigin } from '../src/server/security'
import { renderConsentBanner } from '../src/ssr/consent-banner'

describe('#303 check-security', () => {
  const checkRedirects = (code: string) =>
    externalRedirectWarnings(['src/routes/pay.ts'], () => code, (file, offset) => `${file}:1:${offset + 1}`)

  test('ignores Response.redirect and nested ) inside template expressions with { external: true }', () => {
    const code = [
      'export function GET(ctx: any) {',
      '  const a = Response.redirect("https://pay.example/ok", 303)',
      '  const b = globalThis.Response.redirect("https://pay.example/ok", 303)',
      '  const c = ctx.redirect(`https://pay.example/${encodeURIComponent("a")}`, 303, { external: true })',
      '  return a || b || c',
      '}',
    ].join('\n')
    expect(checkRedirects(code)).toEqual([])
  })

  test('flags { external: false }, URLs containing "external", and template expressions without { external: true }', () => {
    const code = [
      'export function GET(ctx: any) {',
      '  if (1) return ctx.redirect("https://external.example/checkout")',
      '  if (2) return ctx.redirect("https://pay.example/a", 303, { external: false })',
      '  return ctx.redirect(`https://pay.example/${fn()}`, 303)',
      '}',
    ].join('\n')
    const warnings = checkRedirects(code)
    expect(warnings).toHaveLength(3)
    for (const w of warnings)
      expect(w).toContain('[security/external-redirect]')
  })

  test('flags uppercase \'UNSAFE-INLINE\' in CSP directives', () => {
    const warnings = securityConfigWarnings({ csp: { 'script-src': ['\'UNSAFE-INLINE\''] } })
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('[security/unsafe-inline]')
    expect(warnings[0]).toContain('script-src')
  })

  test('warns when trustProxy is on without site, which leaves X-Forwarded-Host unchecked (#319)', () => {
    const [warning, ...rest] = proxyWithoutSiteWarnings(true, undefined)
    expect(rest).toEqual([])
    expect(warning).toContain('[security/proxy-no-site]')
    expect(warning).toContain('site: \'https://')
    expect(proxyWithoutSiteWarnings(2, 'https://app.example')).toEqual([])
    expect(proxyWithoutSiteWarnings(false, undefined)).toEqual([])
    expect(proxyWithoutSiteWarnings(true, undefined, { ignore: ['security/proxy-no-site'] })).toEqual([])
  })
})

describe('#303 isSchemeMismatch', () => {
  test('only reports https-vs-http mismatch when Origin is actually https:', () => {
    const ftpReq = new Request('http://example.com/submit', {
      method: 'POST',
      headers: { origin: 'ftp://example.com' },
    })
    const ftpRes = verifyOrigin(ftpReq, undefined, false)
    expect(ftpRes.ok).toBe(false)
    if (!ftpRes.ok)
      expect(ftpRes.hint).not.toContain('The page is served over https')

    const httpsReq = new Request('http://example.com/submit', {
      method: 'POST',
      headers: { origin: 'https://example.com' },
    })
    const httpsRes = verifyOrigin(httpsReq, undefined, false)
    expect(httpsRes.ok).toBe(false)
    if (!httpsRes.ok)
      expect(httpsRes.hint).toContain('The page is served over https')
  })
})

describe('#219 consent banner & cookie parsing', () => {
  test('renders custom policyLabel when provided and falls back to "Cookie policy"', () => {
    const cfg = normalizeConsentConfig({ categories: { analytics: 'Audience' } })
    const consent = createRequestConsent(undefined, cfg)
    const fr = renderConsentBanner(consent, { policyHref: '/cookies', policyLabel: 'Politique de cookies' })
    expect(fr).toContain('<a href="/cookies">Politique de cookies</a>')
    const escaped = renderConsentBanner(consent, { policyHref: '/cookies', policyLabel: 'A & <B>' })
    expect(escaped).toContain('<a href="/cookies">A &amp; &lt;B&gt;</a>')
    const fallback = renderConsentBanner(consent, { policyHref: '/cookies' })
    expect(fallback).toContain('<a href="/cookies">Cookie policy</a>')
  })

  test('rejects malformed v2: consent cookies with extra ":" segments', () => {
    const declared = new Set(['analytics', 'media'])
    expect(parseConsentCookie('v2:1700000000:1:analytics:extra', declared, '1').decided).toBe(false)
    expect(parseConsentCookie('v2:1700000000:1', declared, '1').decided).toBe(false)
    const valid = parseConsentCookie('v2:1700000000:1:analytics', declared, '1')
    expect(valid.decided).toBe(true)
    expect([...valid.granted]).toEqual(['analytics'])
  })
})
