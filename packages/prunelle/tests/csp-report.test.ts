import type { ServerErrorInfo } from '../src/plugins/index'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { build } from '../src/build/index'
import { netlifyHeaders } from '../src/build/static-headers'
import { createServer } from '../src/server/index'
import { createStaticDirServer } from '../src/server/static-dir'
import { buildSecurityHeaderEntries, toMetaCsp } from '../src/server/security'

describe('security.cspReports sends CSP violations to onError (#353)', () => {
  let dir: string
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'pru-csp-report-'))
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    writeFileSync(join(dir, 'src/routes/index.tsx'), `export default function Home() { return <main><img src="https://images.example.com/cat.png" alt="" /></main> }`)
    await build({ root: dir, prerender: false })
  })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  async function app(cspReports = true) {
    const errors: ServerErrorInfo[] = []
    const server = await createServer({ root: dir, security: { cspReports }, onError: info => void errors.push(info) })
    const post = (body: string, type = 'application/csp-report') => server.handle(new Request('http://localhost/_pru/csp-report', { method: 'POST', headers: { 'content-type': type }, body }))
    return { server, errors, post }
  }

  const legacy = JSON.stringify({ 'csp-report': { 'document-uri': 'http://localhost/notes', 'violated-directive': 'img-src', 'effective-directive': 'img-src', 'blocked-uri': 'https://images.example.com/cat.png', 'source-file': 'http://localhost/notes', 'line-number': 3 } })

  it('adds report-uri when turned on, and report-to with its endpoint header only over https', () => {
    const overHttp = Object.fromEntries(buildSecurityHeaderEntries({ cspReports: true }))
    expect(overHttp['content-security-policy']).toEndWith("'allow-duplicates'; report-uri /_pru/csp-report")
    expect(overHttp['reporting-endpoints']).toBeUndefined()
    expect(Object.fromEntries(buildSecurityHeaderEntries({ cspReports: true }, true))).toMatchObject({
      'content-security-policy': expect.stringMatching(/; report-uri \/_pru\/csp-report; report-to prunelle-csp$/),
      'reporting-endpoints': 'prunelle-csp="/_pru/csp-report"',
    })
    const off = Object.fromEntries(buildSecurityHeaderEntries({}, true))
    expect(off['content-security-policy']).not.toContain('report-')
    expect(off['reporting-endpoints']).toBeUndefined()
    expect(buildSecurityHeaderEntries({ cspReports: true, csp: "default-src 'self'" })).toContainEqual(['content-security-policy', "default-src 'self'; report-uri /_pru/csp-report"])
  })

  it('leaves them out of a static export, which has no endpoint to receive them', async () => {
    expect(toMetaCsp("default-src 'self'; report-uri /_pru/csp-report; report-to prunelle-csp")).toBe("default-src 'self'")
    const headers = netlifyHeaders({ cspReports: true, csp: { 'report-uri': ['https://reports.example.com/csp'] } })
    expect(headers).toContain('report-uri https://reports.example.com/csp')
    expect(headers).not.toContain('/_pru/csp-report')
    expect(headers).not.toContain('Reporting-Endpoints')
    mkdirSync(join(dir, 'static'))
    writeFileSync(join(dir, 'static/index.html'), '<!doctype html><title>Notes</title>')
    const exported = createStaticDirServer(join(dir, 'static'), '/_pru', { cspReports: true }, false, false)
    for (const path of ['/', '/missing'])
      expect((await exported.handle(new Request(`http://localhost${path}`))).headers.get('content-security-policy')).not.toContain('report-uri')
  })

  it('adds report-to to the pages of an app served on an https site', async () => {
    const server = await createServer({ root: dir, site: 'https://notes.example.com', nodeEnv: 'production', dev: false, security: { cspReports: true } })
    const res = await server.handle(new Request('https://notes.example.com/'))
    expect(res.headers.get('content-security-policy')).toMatch(/; report-uri \/_pru\/csp-report; report-to prunelle-csp(;|$)/)
    expect(res.headers.get('reporting-endpoints')).toBe('prunelle-csp="/_pru/csp-report"')
  })

  it('takes a report whose Origin is null, as a sandboxed frame sends it', async () => {
    const { server, errors } = await app()
    const res = await server.handle(new Request('http://localhost/_pru/csp-report', { method: 'POST', headers: { 'content-type': 'application/csp-report', 'origin': 'null', 'sec-fetch-site': 'cross-site' }, body: legacy }))
    expect(res.status).toBe(204)
    expect(errors).toHaveLength(1)
  })

  it('hands a report-uri report to onError with the directive, the blocked URL and the page', async () => {
    const { errors, post } = await app()
    const res = await post(legacy)
    expect(res.status).toBe(204)
    expect(errors.map(e => [e.source, (e.error as Error).message, (e.error as Error).cause])).toEqual([[
      'csp',
      'CSP violation: img-src blocked https://images.example.com/cat.png on http://localhost/notes',
      { directive: 'img-src', blockedUrl: 'https://images.example.com/cat.png', page: 'http://localhost/notes', sourceFile: 'http://localhost/notes', line: 3 },
    ]])
  })

  it('keeps a forged line break and a very long value of any field out of the error message and its cause', async () => {
    const { errors, post } = await app()
    const blocked = `https://a.example/\n[forged] line${'x'.repeat(5000)}`
    const body = JSON.stringify({ 'csp-report': { 'document-uri': 'http://localhost/\r\nfake', 'effective-directive': `script-src\nFAKE LOG LINE ${'x'.repeat(5000)}`, 'blocked-uri': blocked, 'source-file': `http://localhost/\nforged ${'y'.repeat(5000)}` } })
    expect((await post(body)).status).toBe(204)
    const error = errors[0]!.error as Error
    expect(error.message).not.toMatch(/[\r\n]/)
    expect(error.message.length).toBeLessThan(600)
    expect(error.message).toStartWith('CSP violation: script-src FAKE LOG LINE xxx')
    const cause = error.cause as { directive: string, blockedUrl: string, page: string, sourceFile: string }
    for (const field of [cause.directive, cause.blockedUrl, cause.page, cause.sourceFile]) {
      expect(field).not.toMatch(/[\r\n]/)
      expect(field.length).toBeLessThanOrEqual(203)
    }
    expect(cause.blockedUrl).toStartWith('https://a.example/ [forged] line')
  })

  it('keeps U+0085, U+2028 and U+2029 out of every field, as log viewers break lines on them (#372)', async () => {
    const { errors, post } = await app()
    const body = JSON.stringify({ 'csp-report': { 'document-uri': 'http://localhost/\u2029fake', 'effective-directive': 'img-src\u0085FAKE', 'blocked-uri': 'https://a.example/\u2028[forged]', 'source-file': 'http://localhost/\u2028x' } })
    expect((await post(body)).status).toBe(204)
    const error = errors[0]!.error as Error
    expect(error.message).toBe('CSP violation: img-src FAKE blocked https://a.example/ [forged] on http://localhost/ fake')
    const cause = error.cause as { directive: string, blockedUrl: string, page: string, sourceFile: string }
    for (const field of [cause.directive, cause.blockedUrl, cause.page, cause.sourceFile])
      expect(field).not.toMatch(/[\u0085\u2028\u2029]/)
  })

  it('hands each report-to report on, skipping other report types and what browser extensions trip', async () => {
    const { errors, post } = await app()
    const reports = [
      // As Chromium sends it over https.
      { age: 0, body: { blockedURL: 'inline', columnNumber: 47, disposition: 'enforce', documentURL: 'http://localhost/', effectiveDirective: 'script-src-elem', lineNumber: 7, originalPolicy: "script-src 'self'", referrer: '', sample: '', sourceFile: 'http://localhost/', statusCode: 200 }, type: 'csp-violation', url: 'http://localhost/', user_agent: 'HeadlessChrome/156' },
      { type: 'intervention', url: 'http://localhost/', body: { documentURL: 'http://localhost/', effectiveDirective: 'img-src', blockedURL: 'https://ads.example.com/' } },
      { type: 'csp-violation', url: 'http://localhost/', body: { documentURL: 'http://localhost/', effectiveDirective: 'img-src', blockedURL: 'chrome-extension://abc/icon.png' } },
      { type: 'csp-violation', url: 'http://localhost/', body: { documentURL: 'http://localhost/', effectiveDirective: 'script-src-elem', blockedURL: 'inline', sourceFile: 'moz-extension://abc/content.js' } },
    ]
    expect((await post(JSON.stringify(reports), 'application/reports+json')).status).toBe(204)
    expect(errors.map(e => (e.error as Error).cause)).toEqual([{ directive: 'script-src-elem', blockedUrl: 'inline', page: 'http://localhost/', sourceFile: 'http://localhost/', line: 7 }])
  })

  it('refuses a body over 16 KB and one that is not a report', async () => {
    const { errors, post } = await app()
    expect((await post(JSON.stringify({ 'csp-report': { 'document-uri': 'x'.repeat(17_000) } }))).status).toBe(413)
    expect((await post('not json')).status).toBe(400)
    expect((await post('{"hello":1}')).status).toBe(400)
    expect(errors).toEqual([])
  })

  it('refuses a client past 30 reports a minute', async () => {
    const { errors, post } = await app()
    for (let i = 0; i < 29; i++)
      await post(legacy)
    expect((await post(legacy)).status).toBe(204)
    expect((await post(legacy)).status).toBe(429)
    expect(errors).toHaveLength(30)
  })

  it('has no endpoint when turned off', async () => {
    const { errors, post } = await app(false)
    expect((await post(legacy)).status).toBe(404)
    expect(errors).toEqual([])
  })

  it('receives what Chromium sends for a blocked image', async () => {
    const { server, errors } = await app()
    const listening = server.serve(0)
    const browser = await chromium.launch({ headless: true, executablePath: process.env.BUN_CHROME_PATH || chromium.executablePath(), args: ['--short-reporting-delay'] })
    try {
      const page = await browser.newPage()
      await page.goto(`http://localhost:${listening.port}/`)
      for (let tries = 0; tries < 100 && errors.length === 0; tries++)
        await Bun.sleep(50)
      expect(errors.map(e => [e.source, (e.error as Error).message])).toEqual([['csp', `CSP violation: img-src blocked https://images.example.com/cat.png on http://localhost:${listening.port}/`]])
    }
    finally {
      await browser.close()
      listening.stop(true)
    }
  }, 30_000)
})
