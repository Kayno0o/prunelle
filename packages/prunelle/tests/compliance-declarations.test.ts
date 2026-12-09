// #315: the consent, cookie and legal-notice checks that state what prunelle cannot see, and the consent texts and cookies that follow the visitor's choice.

import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkProject } from '../src/cli/check'
import { createRequestConsent, normalizeConsentConfig } from '../src/server/consent'
import { renderConsentBanner, renderConsentPreferences } from '../src/ssr/consent-banner'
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

interface AppOptions {
  /** The `consent` config, as source; `''` leaves consent off. */
  consent?: string
  compliance?: string
  lang?: string
}

function writeApp(routes: Record<string, string>, options: AppOptions = {}): string {
  const dir = makeTemp('prunelle-declarations-')
  mkdirSync(join(dir, 'src/routes'), { recursive: true })
  const consent = options.consent ?? `{ categories: ['analytics'] }`
  const config = [`lang: '${options.lang ?? 'en'}'`, consent === '' ? '' : `consent: ${consent}`, `compliance: ${options.compliance ?? '{ legalNotice: false }'}`]
  writeFileSync(join(dir, 'prunelle.config.ts'), `export default { ${config.filter(Boolean).join(', ')} }`)
  for (const [name, code] of Object.entries(routes))
    writeFileSync(join(dir, 'src/routes', name), code)
  return dir
}

// The pages here have no <title>, which rgaa/page-title reports on its own (#335).
async function warningsOf(routes: Record<string, string>, options: AppOptions = {}): Promise<string[]> {
  return (await checkProject(writeApp(routes, options), { skipTypecheck: true })).warnings.filter(w => !w.includes('[rgaa/page-title]'))
}

// `file:line:col: warning: message` as the message alone.
const messageOf = (warning: string): string => warning.slice(warning.indexOf('warning: ') + 'warning: '.length)

describe('#315 <ConsentBanner> without <ConsentPreferences>', () => {
  const banner = `import { ConsentBanner } from 'prunelle'\nexport default function Home() { return <main><ConsentBanner /></main> }\n`
  const preferences = `import { ConsentPreferences } from 'prunelle'\nexport default function Cookies() { return <main><h1>Cookies</h1><ConsentPreferences /></main> }\n`

  test('warns at the banner when no page lets the visitor change their choice', async () => {
    const warnings = await warningsOf({ 'index.tsx': banner })
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toStartWith('src/routes/index.tsx:2:47: warning: ')
    expect(messageOf(warnings[0]!)).toBe('[rgpd/consent-preferences] <ConsentBanner> asks for consent but no page renders <ConsentPreferences>, so a visitor cannot change or withdraw their choice afterwards, and the CNIL asks withdrawing to be as easy as consenting: add <ConsentPreferences /> to the cookie policy page and link it from the footer.')
  })

  test('stays quiet once a page renders <ConsentPreferences>, when the rule is ignored, or without a banner', async () => {
    expect(await warningsOf({ 'index.tsx': banner, 'cookies.tsx': preferences })).toEqual([])
    expect(await warningsOf({ 'index.tsx': banner }, { compliance: `{ legalNotice: false, ignore: ['rgpd/consent-preferences'] }` })).toEqual([])
    expect(await warningsOf({ 'index.tsx': `import { ConsentBanner } from 'prunelle'\n// prunelle-ignore-file rgpd/consent-preferences\nexport default function Home() { return <main><ConsentBanner /></main> }\n` })).toEqual([])
    expect(await warningsOf({ 'cookies.tsx': preferences })).toEqual([])
  })

  test('reads elements, not text: a comment or a string naming a component is neither a banner nor preferences (#443)', async () => {
    const mention = `// Add <ConsentPreferences /> to the cookie page.\nexport const hint = '<ConsentPreferences />'\n`
    expect(await warningsOf({ 'index.tsx': banner, 'notes.ts': mention })).toHaveLength(1)
    expect(await warningsOf({ 'index.tsx': `// <ConsentBanner /> is not used yet\nexport default function Home() { return <main /> }\n` })).toEqual([])
  })
})

describe('#315 a cookie set without a category while consent is configured', () => {
  const route = (call: string, setup = '') => `import type { RouteContext } from 'prunelle'\n${setup}\nexport function load(ctx: RouteContext) {\n  ${call}\n  return {}\n}\nexport default function Home() { return <p>home</p> }\n`
  // These cookies have no purpose either, which rgpd/cookie-purpose reports on its own.
  const categoryWarningsOf = async (routes: Record<string, string>, options: AppOptions = {}) => (await warningsOf(routes, options)).filter(w => w.includes('[rgpd/cookie-category]'))
  const missing = (name: string) => `[rgpd/cookie-category] cookie "${name}" is set without a category while consent is configured, so it is set before the visitor chose anything: pass { category: 'essential' } when the site cannot work without it, or its consent category (such as 'analytics') so it waits for the visitor's consent.`

  test('warns at the call, with or without options', async () => {
    const bare = await categoryWarningsOf({ 'index.tsx': route(`ctx.cookies.set('theme', 'dark')`) })
    expect(bare).toHaveLength(1)
    expect(bare[0]).toStartWith('src/routes/index.tsx:4:3: warning: ')
    expect(messageOf(bare[0]!)).toBe(missing('theme'))
    expect((await categoryWarningsOf({ 'index.tsx': route(`ctx.cookies.set('theme', 'dark', { httpOnly: true })`) })).map(messageOf)).toEqual([missing('theme')])
    expect((await categoryWarningsOf({ 'index.tsx': route(`ctx.cookies.set(name, 'dark')`, `const name = 'theme'`) })).map(messageOf)).toEqual([missing('theme').replace('cookie "theme"', 'a cookie')])
  })

  test('accepts a category, options it cannot read, another object\'s set, no consent config, and an ignore', async () => {
    const ok = async (call: string, setup = '', options: AppOptions = {}) => expect(await categoryWarningsOf({ 'index.tsx': route(call, setup) }, options)).toEqual([])
    await ok(`ctx.cookies.set('theme', 'dark', { category: 'essential' })`)
    await ok(`ctx.cookies.set('ga', '1', { category: 'analytics', maxAge: 60 })`)
    await ok(`ctx.cookies.set('theme', 'dark', opts)`, 'const opts = { category: \'essential\' as const }')
    await ok(`ctx.cookies.set('theme', 'dark', { ...opts })`, 'const opts = { category: \'essential\' as const }')
    await ok(`seen.set('theme', 'dark')`, 'const seen = new Map<string, string>()')
    await ok(`ctx.cookies.set('theme', 'dark')`, '', { consent: '' })
    await ok(`ctx.cookies.set('theme', 'dark') // prunelle-ignore rgpd/cookie-category`)
    await ok(`ctx.cookies.set('theme', 'dark')`, '', { compliance: `{ legalNotice: false, ignore: ['rgpd/cookie-category'] }` })
  })
})

describe('#315 an empty legal notice', () => {
  const page = (jsx: string, setup = '') => `${setup}\nexport default function Legal() { return ${jsx} }\n`
  const notice = (relFile: string) => `[lcen/legal-notice] The legal notice page ${relFile} renders no text: French law (LCEN art. 1-1) requires the publisher's identity, address and phone, the publication director and the host's name, address and phone; write it in the page.`

  test('does not pass lcen/legal-notice', async () => {
    const withLegal = (jsx: string, setup?: string) => warningsOf({ 'legal.tsx': page(jsx, setup) }, { compliance: '{}' })
    expect((await withLegal('<main></main>')).map(messageOf)).toEqual([notice('src/routes/legal.tsx')])
    expect((await withLegal('<main><p>  </p><p>{/* later */}</p></main>')).map(messageOf)).toEqual([notice('src/routes/legal.tsx')])
    expect(await withLegal('<main><h1>Legal notice</h1></main>')).toEqual([])
    expect(await withLegal('<main>{text}</main>', 'const text = "Acme SAS"')).toEqual([])
    expect(await withLegal('<main><Notice /></main>', 'import { Notice } from "./notice"')).toEqual([])
    expect(await withLegal('<main></main>', '// prunelle-ignore-file lcen/legal-notice')).toEqual([])
  })

  test('is not reported when the notice rule is off', async () => {
    expect(await warningsOf({ 'legal.tsx': page('<main></main>') }, { compliance: '{ legalNotice: false }' })).toEqual([])
  })
})

describe('#315 prunelle check says how many RGAA criteria its rules partly cover', () => {
  test('counts each criterion once across the rules', async () => {
    const { rgaaCriteriaCovered, RGAA_CRITERIA_TOTAL } = await import('../src/compiler/compliance-rgaa-criteria')
    expect(RGAA_CRITERIA_TOTAL).toBe(106)
    expect(rgaaCriteriaCovered()).toBe(23)
  })
})

describe('#315 consent texts follow lang', () => {
  const french = (categories: Record<string, string>) => createRequestConsent(undefined, normalizeConsentConfig({ categories }, 'fr'))

  test('French when lang is fr, English otherwise, and a prop still wins', () => {
    const banner = renderConsentBanner(french({ analytics: 'Mesure d\'audience' }), { policyHref: '/cookies' })
    expect(banner).toContain('<h2 id="pru-consent-title" data-part="title">Cookies</h2>')
    expect(banner).toContain('<p>Ce site souhaite déposer des cookies pour : Mesure d&#x27;audience. Vous pouvez les accepter ou les refuser, et changer d\'avis à tout moment.</p>')
    expect(banner).toContain('<a href="/cookies">Politique de cookies</a>')
    expect(banner).toContain('data-ui="button">Tout refuser</button><button type="submit" name="action" value="accept-all" data-ui="button">Tout accepter</button>')
    expect(banner).toContain('<summary>Choisir</summary>')
    expect(banner).toContain('<legend>Cookies par finalité</legend>')
    expect(banner).toContain('data-ui="button">Enregistrer mes choix</button>')
    expect(renderConsentBanner(french({ analytics: 'Audience' }), { accept: 'OK' })).toContain('data-ui="button">OK</button>')

    const preferences = renderConsentPreferences(french({ analytics: 'Audience' }), {})
    expect(preferences).toContain('<legend>Cookies par finalité</legend>')
    expect(preferences).toContain('data-ui="button">Enregistrer mes choix</button><button type="submit" name="action" value="reject-all" data-ui="button">Tout refuser</button>')

    for (const lang of ['fr-CA', 'FR'])
      expect(renderConsentBanner(createRequestConsent(undefined, normalizeConsentConfig({ categories: ['analytics'] }, lang)), {})).toContain('Tout refuser')
    for (const lang of [undefined, 'en', 'de'])
      expect(renderConsentBanner(createRequestConsent(undefined, normalizeConsentConfig({ categories: ['analytics'] }, lang)), {})).toContain('Refuse all')
  })

  test('a second banner in one request gets its own title id, the first keeps the default (#443)', () => {
    const consent = french({ analytics: 'Audience' })
    const first = renderConsentBanner(consent, {})
    const second = renderConsentBanner(consent, {})
    expect(first).toContain('aria-labelledby="pru-consent-title"')
    expect(first).toContain('<h2 id="pru-consent-title"')
    expect(second).toContain('aria-labelledby="pru-consent-title-2"')
    expect(second).toContain('<h2 id="pru-consent-title-2"')
    expect(renderConsentBanner(french({ analytics: 'Audience' }), {})).toContain('<h2 id="pru-consent-title"')
  })

  test('a page of an app with lang fr shows the French banner', async () => {
    const dir = writeApp({ 'index.tsx': `import { ConsentBanner } from 'prunelle'\nexport default function Home() { return <main><ConsentBanner /></main> }\n` }, { lang: 'fr' })
    const html = await (await (await testApp({ root: dir })).get('/')).text()
    expect(html).toContain('Tout accepter')
    expect(html).not.toContain('Accept all')
  })
})

describe('#315 withdrawing consent expires the cookies set under each refused category', () => {
  const route = `import type { RouteContext } from 'prunelle'
export function load(ctx: RouteContext) {
  ctx.cookies.set('session_id', 'ok', { category: 'essential' })
  ctx.cookies.set('ga_id', '1', { category: 'analytics' })
  ctx.cookies.set('yt_pref', 'hd', { category: 'media' })
  return {}
}
export default function Home() { return <p>home</p> }
`

  test('a refused category loses its cookies, a kept one and an essential one keep theirs', async () => {
    const app = await testApp({ root: writeApp({ 'index.tsx': route }, { consent: `{ categories: { analytics: 'Audience', media: 'Video' } }` }) })
    expect((await app.post('/_pru/consent', { acceptAll: true })).status).toBe(200)
    await app.get('/')
    expect(app.cookies.get('ga_id')).toBe('1')
    expect(app.cookies.get('yt_pref')).toBe('hd')

    const withdrawn = await app.post('/_pru/consent', { categories: ['analytics'] })
    expect(withdrawn.headers.getSetCookie().filter(c => !c.startsWith('pru_consent='))).toEqual([expect.stringMatching(/^yt_pref=; Path=\/; Max-Age=0; Expires=/)])
    expect(app.cookies.get('yt_pref')).toBeUndefined()
    expect(app.cookies.get('ga_id')).toBe('1')
    expect(app.cookies.get('session_id')).toBe('ok')

    const rejected = await app.post('/_pru/consent', { rejectAll: true })
    expect(rejected.headers.getSetCookie().filter(c => !c.startsWith('pru_consent=')).map(c => c.split('=')[0])).toEqual(['ga_id'])
    expect(app.cookies.get('ga_id')).toBeUndefined()
    expect(app.cookies.get('session_id')).toBe('ok')
  })

  test('only a cookie the request carries is expired, and a consent still granted expires nothing', async () => {
    const app = await testApp({ root: writeApp({ 'index.tsx': route }, { consent: `{ categories: { analytics: 'Audience', media: 'Video' } }` }) })
    await app.post('/_pru/consent', { acceptAll: true })
    await app.get('/')
    const same = await app.post('/_pru/consent', { acceptAll: true })
    expect(same.headers.getSetCookie().filter(c => !c.startsWith('pru_consent='))).toEqual([])
    app.clearCookies()
    const fresh = await app.post('/_pru/consent', { rejectAll: true })
    expect(fresh.headers.getSetCookie().filter(c => !c.startsWith('pru_consent='))).toEqual([])
  })
})
