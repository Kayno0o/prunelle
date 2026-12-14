import { afterAll, describe, expect, it, spyOn } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { formatDate, formatNumber, i18n, translate } from '../../plugin-i18n/src/index'
import { extractExportedLang } from '../../plugin-i18n/src/routes'
import { search } from '../../plugin-search/src/index'
import { build } from '../src/build/index'
import { runCli } from '../src/cli/index'
import { definePlugin } from '../src/plugins/index'
import { createServer } from '../src/server/index'
import { testApp } from '../src/test/index'

const I18N_ENTRY = resolve(import.meta.dir, '../../plugin-i18n/src/index.ts')
const tempDirs: string[] = []

function appWith(prefix: string, files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel)
    mkdirSync(join(abs, '..'), { recursive: true })
    writeFileSync(abs, content)
  }
  return dir
}

afterAll(() => {
  for (const dir of tempDirs)
    rmSync(dir, { recursive: true, force: true })
})

describe('#388 @prunellejs/i18n route-level export const lang', () => {
  it('extracts top-level export const lang while ignoring comments, strings, and JSX apostrophes', () => {
    expect(extractExportedLang(`export const lang = 'fr'\nexport default function P() { return <p>hi</p> }`)).toBe('fr')
    expect(extractExportedLang(`export const lang: string = "en-GB"`)).toBe('en-GB')
    expect(extractExportedLang(`export const prerender = true, lang = 'fr-CA'`)).toBe('fr-CA')
    expect(extractExportedLang(`export default function P() {\n  return <p>Don't panic</p>\n}\nexport const lang = 'fr'`)).toBe('fr')
    expect(extractExportedLang(`// export const lang = 'fr'\nexport default function P() { return <p>hi</p> }`)).toBeUndefined()
    expect(extractExportedLang(`/*\nexport const lang = 'fr'\n*/\nexport default function P() { return <p>hi</p> }`)).toBeUndefined()
    expect(extractExportedLang(`const code = "export const lang = 'fr'"\nexport default function P() { return <p>{code}</p> }`)).toBeUndefined()
    expect(extractExportedLang('const code = `\nexport const lang = \'fr\'\n`\nexport default function P() { return <p>{code}</p> }')).toBeUndefined()
  })

  it('skips locale duplication in prerenderPaths and suppresses multi-locale hreflang alternates in head()', async () => {
    const dir = appWith('prunelle-i18n-388-lang-', {
      'src/routes/index.tsx': `
        export const prerender = true
        export default function Home() { return <main><h1>Home</h1></main> }
      `,
      'src/routes/accessibilite.tsx': `
        export const prerender = true
        export const lang = 'fr'
        export default function Accessibilite() { return <main><h1>Accessibilité</h1></main> }
      `,
      'src/routes/ar-notice.tsx': `
        export const prerender = true
        export const lang = 'ar'
        export default function ArNotice() { return <main><h1>إشعار</h1></main> }
      `,
      'src/routes/notices/[id].tsx': `
        export const prerender = true
        export const lang = 'fr'
        export function paths() { return ['/notices/1'] }
        export default function Notice({ params }: { params: { id: string } }) { return <main><p>Notice {params.id}</p></main> }
      `,
    })

    const app = await testApp({
      root: dir,
      site: 'https://example.com',
      plugins: [i18n({ locales: ['en', 'fr', 'ar'], defaultLocale: 'en' })],
    })
    try {
      const routes = app.manifest!.routes
      const homeRoute = routes.find(r => r.path === '/')!
      const a11yRoute = routes.find(r => r.path === '/accessibilite')!
      const arRoute = routes.find(r => r.path === '/ar-notice')!
      const noticeRoute = routes.find(r => r.path === '/notices/:id')!

      // Normal multilingual route is duplicated across all locales
      expect(Object.keys(homeRoute.prerendered ?? {}).sort()).toEqual(['/', '/ar', '/fr'])
      // Single-language routes are prerendered only once without locale duplicates
      expect(Object.keys(a11yRoute.prerendered ?? {})).toEqual(['/accessibilite'])
      expect(Object.keys(arRoute.prerendered ?? {})).toEqual(['/ar-notice'])
      expect(Object.keys(noticeRoute.prerendered ?? {})).toEqual(['/notices/1'])

      // Normal page emits multi-locale hreflang + x-default
      const homeHtml = await (await app.get('/')).text()
      expect(homeHtml).toContain('<link rel="alternate" hreflang="en" href="https://example.com/">')
      expect(homeHtml).toContain('<link rel="alternate" hreflang="fr" href="https://example.com/fr">')
      expect(homeHtml).toContain('<link rel="alternate" hreflang="x-default" href="https://example.com/">')

      // Single-language French page keeps lang="fr", no dir="rtl", and no hreflang alternates
      const a11yHtml = await (await app.get('/accessibilite')).text()
      expect(a11yHtml).toContain('<html lang="fr"')
      expect(a11yHtml).not.toContain('dir="rtl"')
      expect(a11yHtml).not.toContain('hreflang=')

      // The single-language French page has no copy under an RTL locale prefix (#553)
      expect((await app.get('/ar/accessibilite', { redirect: 'manual' })).status).toBe(308)

      // Single-language Arabic page gets lang="ar" dir="rtl" without multi-locale hreflang alternates
      const arHtml = await (await app.get('/ar-notice')).text()
      expect(arHtml).toContain('<html lang="ar" dir="rtl"')
      expect(arHtml).not.toContain('hreflang=')

      // Dynamic single-language route omits multi-locale hreflang alternates
      const noticeHtml = await (await app.get('/notices/1')).text()
      expect(noticeHtml).toContain('<html lang="fr"')
      expect(noticeHtml).not.toContain('hreflang=')
    }
    finally {
      await app.dispose()
    }
  })

  it('does not redirect a single-language page when prefixDefault is true', async () => {
    const dir = appWith('prunelle-i18n-388-lang-prefix-', {
      'src/routes/index.tsx': `export default function Home() { return <main><p>Home</p></main> }`,
      'src/routes/about.tsx': `export default function About() { return <main><p>About</p></main> }`,
      'src/routes/accessibilite.tsx': `
        export const lang = 'fr'
        export default function Accessibilite() { return <main><h1>Accessibilité</h1></main> }
      `,
    })

    const app = await testApp({
      root: dir,
      site: 'https://example.com',
      plugins: [i18n({ locales: ['en', 'fr'], defaultLocale: 'en', prefixDefault: true })],
    })
    try {
      const about = await app.get('/about')
      expect(about.status).toBe(302)
      expect(about.headers.get('location')).toBe('/en/about')

      const a11y = await app.get('/accessibilite')
      expect(a11y.status).toBe(200)
      const html = await a11y.text()
      expect(html).toContain('<html lang="fr"')
      expect(html).not.toContain('hreflang=')
    }
    finally {
      await app.dispose()
    }
  })
})

describe('#388 @prunellejs/i18n unified dev vs prod prefixDefault: true behavior for plugin HTML routes', () => {
  const pages = {
    'src/routes/index.tsx': `export const prerender = true\nexport default function Home() { return <main><h1>Home</h1></main> }`,
    'src/routes/about.tsx': `export default function About() { return <main><h1>About</h1></main> }`,
  }

  it('serves /search HTML route without redirecting under prefixDefault: true in both prod and dev', async () => {
    const prodDir = appWith('prunelle-i18n-388-search-prod-', pages)
    const prodApp = await testApp({
      root: prodDir,
      dev: false,
      plugins: [i18n({ locales: ['en', 'fr'], defaultLocale: 'en', prefixDefault: true }), search()],
    })
    try {
      const prodSearch = await prodApp.get('/search?q=home')
      expect(prodSearch.status).toBe(200)
      expect(prodSearch.headers.get('content-type')).toContain('text/html')

      expect((await prodApp.get('/en/search?q=home')).status).toBe(200)
      expect((await prodApp.get('/fr/search?q=home')).status).toBe(200)

      const prodAbout = await prodApp.get('/about?tab=1')
      expect(prodAbout.status).toBe(302)
      expect(prodAbout.headers.get('location')).toBe('/en/about?tab=1')
    }
    finally {
      await prodApp.dispose()
    }

    const devDir = appWith('prunelle-i18n-388-search-dev-', pages)
    const devApp = await testApp({
      root: devDir,
      dev: true,
      prerender: false,
      plugins: [i18n({ locales: ['en', 'fr'], defaultLocale: 'en', prefixDefault: true }), search()],
    })
    try {
      const devSearch = await devApp.get('/search?q=home')
      expect(devSearch.status).toBe(200)
      expect(devSearch.headers.get('content-type')).toContain('text/html')

      expect((await devApp.get('/en/search?q=home')).status).toBe(200)
      expect((await devApp.get('/fr/search?q=home')).status).toBe(200)

      const devAbout = await devApp.get('/about?tab=1')
      expect(devAbout.status).toBe(302)
      expect(devAbout.headers.get('location')).toBe('/en/about?tab=1')
    }
    finally {
      await devApp.dispose()
    }
  })

  it('keeps plugin HTML routes unredirected even when server runs without i18n build data', async () => {
    const dir = appWith('prunelle-i18n-388-nodata-', pages)
    // Build without i18n so manifest.pluginData has no @prunellejs/i18n entry
    await build({ root: dir, prerender: false, dev: true })

    const htmlRoute = definePlugin({
      name: 'custom-search-html',
      server(api) {
        api.route('GET', '/search', () => new Response('<!DOCTYPE html><html><body>Search</body></html>', {
          headers: { 'content-type': 'text/html; charset=utf-8' },
        }))
      },
    })
    const app = await createServer({
      root: dir,
      dev: true,
      plugins: [i18n({ locales: ['en', 'fr'], defaultLocale: 'en', prefixDefault: true }), htmlRoute],
    })
    try {
      const searchRes = await app.handle(new Request('http://localhost/search?q=test'))
      expect(searchRes.status).toBe(200)
      expect(await searchRes.text()).toContain('Search')

      const aboutRes = await app.handle(new Request('http://localhost/about?x=1'))
      expect(aboutRes.status).toBe(302)
      expect(aboutRes.headers.get('location')).toBe('/en/about?x=1')

      const headAbout = await app.handle(new Request('http://localhost/about', { method: 'HEAD' }))
      expect(headAbout.status).toBe(302)
      expect(headAbout.headers.get('location')).toBe('/en/about')
    }
    finally {
      await app.dispose?.()
    }
  })
})

describe('#388 @prunellejs/i18n rewriteLinkAttrs unquoted attrs & formaction', () => {
  const plugin = i18n({ locales: ['en', 'fr'], defaultLocale: 'en' })
  const rewrite = async (html: string): Promise<string> => plugin.transformHtml!(html, { locals: { locale: 'fr' } } as never)

  it('localizes unquoted href on <a> and action on <form>', async () => {
    expect(await rewrite('<a href=/about>About</a>')).toBe('<a href=/fr/about>About</a>')
    expect(await rewrite('<a href=/>Home</a>')).toBe('<a href=/fr>Home</a>')
    expect(await rewrite('<a href=/?x=1>Q</a>')).toBe('<a href=/fr?x=1>Q</a>')
    expect(await rewrite('<a class=nav href=/about?a=1&amp;b=2>About</a>')).toBe('<a class=nav href=/fr/about?a=1&amp;b=2>About</a>')
    expect(await rewrite('<a href=/about data-no-localize>Skip</a>')).toBe('<a href=/about data-no-localize>Skip</a>')
    expect(await rewrite('<a href=/fr/about>Already</a>')).toBe('<a href=/fr/about>Already</a>')
    expect(await rewrite('<a href=https://example.com/about>Ext</a>')).toBe('<a href=https://example.com/about>Ext</a>')
    expect(await rewrite('<a href=//cdn.example.com/x>Proto</a>')).toBe('<a href=//cdn.example.com/x>Proto</a>')
    expect(await rewrite('<a href=/_pru/app.js>Asset</a>')).toBe('<a href=/_pru/app.js>Asset</a>')
    expect(await rewrite('<form method=post action=/contact></form>')).toBe('<form method=post action=/fr/contact></form>')
    expect(await rewrite('<form action=/_pru/action/x></form>')).toBe('<form action=/_pru/action/x></form>')
  })

  it('localizes quoted and unquoted formaction on <button> and <input>', async () => {
    expect(await rewrite('<button formaction="/save">Save</button>')).toBe('<button formaction="/fr/save">Save</button>')
    expect(await rewrite(`<button formaction='/save'>Save</button>`)).toBe(`<button formaction='/fr/save'>Save</button>`)
    expect(await rewrite('<button formaction=/save>Save</button>')).toBe('<button formaction=/fr/save>Save</button>')
    expect(await rewrite('<button FORMACTION="/save?draft=1">Draft</button>')).toBe('<button FORMACTION="/fr/save?draft=1">Draft</button>')
    expect(await rewrite('<button data-formaction="/x" formaction="/y">Go</button>')).toBe('<button data-formaction="/x" formaction="/fr/y">Go</button>')
    expect(await rewrite('<input type="submit" formaction="/save" value="Save">')).toBe('<input type="submit" formaction="/fr/save" value="Save">')
    expect(await rewrite(`<input type='submit' formaction='/save' value='Save'>`)).toBe(`<input type='submit' formaction='/fr/save' value='Save'>`)
    expect(await rewrite('<input type=submit formaction=/save />')).toBe('<input type=submit formaction=/fr/save />')

    const untouched = [
      '<button data-no-localize formaction="/save">Skip</button>',
      '<button formaction="/_pru/action/save">Act</button>',
      '<button formaction=/_pru/action/save>Act</button>',
      '<button formaction="/fr/save">Already</button>',
      '<input formaction="https://example.com/save">',
      '<input data-no-localize formaction=/save>',
      '<pre><button formaction="/save">Code</button></pre>',
      '<script>const s = "<button formaction=/save>"</script>',
    ]
    for (const html of untouched)
      expect(await rewrite(html)).toBe(html)
  })
})

describe('#388 @prunellejs/i18n i18n-check CLI exit code and orphan keys', () => {
  function writeConfigApp(prefix: string, messagesExpr: string): string {
    return appWith(prefix, {
      'src/routes/index.tsx': `export default function Home() { return <p>Hi</p> }`,
      'prunelle.config.ts': `
        import { i18n } from ${JSON.stringify(I18N_ENTRY)}
        export default {
          plugins: [i18n({
            locales: ['en', 'fr'],
            defaultLocale: 'en',
            messages: ${messagesExpr},
          })],
        }
      `,
    })
  }

  it('exits non-zero on missing keys and reports them', async () => {
    const dir = writeConfigApp('prunelle-i18n-388-cli-missing-', `{ en: { hello: 'Hello', bye: 'Bye' }, fr: { hello: 'Bonjour' } }`)
    const logs: string[] = []
    const logSpy = spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '))
    })
    try {
      const code = await runCli(['i18n-check'], { cwd: dir })
      expect(code).toBe(1)
      expect(logs.some(line => line.includes('[i18n] fr: missing "bye"'))).toBe(true)
    }
    finally {
      logSpy.mockRestore()
    }
  })

  it('reports orphan keys in non-default locales in both i18n-check and check()', async () => {
    const dir = writeConfigApp('prunelle-i18n-388-cli-orphan-', `{ en: { hello: 'Hello' }, fr: { hello: 'Bonjour', legacy: 'Ancien' } }`)
    const logs: string[] = []
    const logSpy = spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '))
    })
    try {
      const code = await runCli(['i18n-check'], { cwd: dir })
      expect(code).toBe(0)
      expect(logs.some(line => line.includes('[i18n] fr: orphan "legacy" (not in en)'))).toBe(true)
      expect(logs.some(line => line.includes('all locales complete'))).toBe(false)

      const strictCode = await runCli(['i18n-check', '--strict'], { cwd: dir })
      expect(strictCode).toBe(1)
    }
    finally {
      logSpy.mockRestore()
    }

    const plugin = i18n({
      locales: ['en', 'fr'],
      defaultLocale: 'en',
      messages: { en: { hello: 'Hello' }, fr: { hello: 'Bonjour', legacy: 'Ancien' } },
    })
    const errors: string[] = []
    const warnings: string[] = []
    await plugin.check!({ root: dir, routesDir: join(dir, 'src/routes'), publicDir: join(dir, 'public'), site: undefined, error: m => errors.push(m), warn: m => warnings.push(m) })
    expect(errors).toEqual([])
    expect(warnings).toEqual(['[i18n] fr: orphan translation key "legacy" (not in en)'])
  })

  it('exits 0 when all locales are complete with no orphans', async () => {
    const dir = writeConfigApp('prunelle-i18n-388-cli-ok-', `{ en: { hello: 'Hello' }, fr: { hello: 'Bonjour' } }`)
    const logs: string[] = []
    const logSpy = spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '))
    })
    try {
      const code = await runCli(['i18n-check'], { cwd: dir })
      expect(code).toBe(0)
      expect(logs).toContain('[i18n] all locales complete')
    }
    finally {
      logSpy.mockRestore()
    }
  })
})

describe('#388 @prunellejs/i18n active locale resolution on action requests without Referer', () => {
  it('resolves locale from x-pru-locale header, pru-locale cookie, or _pru_locale form field when Referer is stripped', async () => {
    const dir = appWith('prunelle-i18n-388-action-', {
      'src/routes/index.tsx': `
        import { action } from 'prunelle/server'

        const nameSchema = {
          '~standard': {
            version: 1 as const,
            vendor: 'test',
            validate(value: unknown) {
              const rec = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>
              return { value: { name: typeof rec.name === 'string' ? rec.name : 'anon' } }
            },
          },
        }

        export const greet = action(nameSchema, async (input, ctx) => ({
          name: input.name,
          locale: ctx.locals.locale ?? 'missing',
          hello: ctx.locals.t ? ctx.locals.t('hello') : 'no-t',
        }))

        export default function Home() {
          return <form action={greet} method="post"><input name="name" /><button type="submit">Send</button></form>
        }
      `,
    })

    const app = await testApp({
      root: dir,
      plugins: [i18n({
        locales: ['en', 'fr'],
        defaultLocale: 'en',
        messages: { en: { hello: 'Hello' }, fr: { hello: 'Bonjour' } },
      })],
    })
    try {
      const actionUrl = app.manifest!.actions[0]!.url

      // 1. x-pru-locale header resolves locale without Referer
      const byHeader = await app.fetch(actionUrl, {
        method: 'POST',
        headers: { 'accept': 'application/json', 'content-type': 'application/json', 'x-pru-locale': 'fr' },
        body: JSON.stringify({ name: 'Ada' }),
      })
      expect(byHeader.status).toBe(200)
      expect(await byHeader.json()).toEqual({ ok: true, data: { name: 'Ada', locale: 'fr', hello: 'Bonjour' } })

      // 2. pru-locale cookie resolves locale when Referer is stripped (e.g. Referrer-Policy: no-referrer)
      const byCookie = await app.fetch(actionUrl, {
        method: 'POST',
        headers: { 'accept': 'application/json', 'content-type': 'application/json', 'origin': 'http://localhost', 'cookie': 'pru-locale=fr' },
        body: JSON.stringify({ name: 'Grace' }),
      })
      expect(byCookie.status).toBe(200)
      expect(await byCookie.json()).toEqual({ ok: true, data: { name: 'Grace', locale: 'fr', hello: 'Bonjour' } })

      // 3. Trusted default-locale Referer is NOT overridden by a stale pru-locale cookie
      const trustedDefaultRef = await app.fetch(actionUrl, {
        method: 'POST',
        headers: {
          'accept': 'application/json',
          'content-type': 'application/json',
          'origin': 'http://localhost',
          'referer': 'http://localhost/about',
          'cookie': 'pru-locale=fr',
        },
        body: JSON.stringify({ name: 'Linus' }),
      })
      expect(trustedDefaultRef.status).toBe(200)
      expect(await trustedDefaultRef.json()).toEqual({ ok: true, data: { name: 'Linus', locale: 'en', hello: 'Hello' } })

      // 4. URL-encoded form field _pru_locale resolves locale without Referer or cookie while keeping form fields intact
      const urlEncoded = await app.fetch(actionUrl, {
        method: 'POST',
        headers: { 'accept': 'application/json', 'content-type': 'application/x-www-form-urlencoded', 'origin': 'http://localhost' },
        body: new URLSearchParams({ name: 'Marie', _pru_locale: 'fr' }).toString(),
      })
      expect(urlEncoded.status).toBe(200)
      expect(await urlEncoded.json()).toEqual({ ok: true, data: { name: 'Marie', locale: 'fr', hello: 'Bonjour' } })

      // 5. Multipart form field _pru_locale resolves locale without Referer or cookie while keeping form fields intact
      const formData = new FormData()
      formData.set('name', 'Pierre')
      formData.set('_pru_locale', 'fr')
      const multipart = await app.fetch(actionUrl, {
        method: 'POST',
        headers: { accept: 'application/json', origin: 'http://localhost' },
        body: formData,
      })
      expect(multipart.status).toBe(200)
      expect(await multipart.json()).toEqual({ ok: true, data: { name: 'Pierre', locale: 'fr', hello: 'Bonjour' } })

      // 6. Invalid header/cookie/form values are ignored and fall back to defaultLocale
      const invalid = await app.fetch(actionUrl, {
        method: 'POST',
        headers: {
          'accept': 'application/json',
          'content-type': 'application/x-www-form-urlencoded',
          'origin': 'http://localhost',
          'x-pru-locale': 'xx',
          'cookie': 'pru-locale=zz',
        },
        body: new URLSearchParams({ name: 'Bob', _pru_locale: 'yy' }).toString(),
      })
      expect(invalid.status).toBe(200)
      expect(await invalid.json()).toEqual({ ok: true, data: { name: 'Bob', locale: 'en', hello: 'Hello' } })

      // 7. End-to-end switchLocale cookie flow followed by no-Referer action submit
      const switched = await app.fetch('/_i18n/switch?locale=fr&to=/', { redirect: 'manual' })
      expect(switched.status).toBe(303)
      const afterSwitch = await app.post(actionUrl, { name: 'Camille' })
      expect(afterSwitch.status).toBe(200)
      expect(await afterSwitch.json()).toEqual({ ok: true, data: { name: 'Camille', locale: 'fr', hello: 'Bonjour' } })
    }
    finally {
      await app.dispose()
    }
  })
})

describe('#443 Intl formatters are built once per locale and options', () => {
  function countConstructions(name: 'NumberFormat' | 'PluralRules' | 'DateTimeFormat', run: () => void): number {
    const Original = Intl[name]
    let count = 0
    const Counting = new Proxy(Original, { construct(target, args) { count++; return Reflect.construct(target, args) } })
    Object.defineProperty(Intl, name, { value: Counting, configurable: true, writable: true })
    try {
      run()
    }
    finally {
      Object.defineProperty(Intl, name, { value: Original, configurable: true, writable: true })
    }
    return count
  }

  it('translate reuses its plural rules and number format across calls', () => {
    const messages = { 'en-GB': { n: { one: '{count} note', other: '{count} notes' } } }
    const run = (): void => {
      for (let i = 0; i < 5; i++)
        translate(messages, 'en-GB', 'en-GB', 'n', { count: 1234 + i })
    }
    run()
    expect(countConstructions('PluralRules', run)).toBe(0)
    expect(countConstructions('NumberFormat', run)).toBe(0)
  })

  it('formatDate and formatNumber reuse a formatter per locale and options', () => {
    const run = (): void => {
      for (let i = 0; i < 5; i++) {
        formatNumber(i, 'de-DE', { style: 'percent' })
        formatDate('2026-01-02', 'de-DE')
      }
    }
    run()
    expect(countConstructions('NumberFormat', run)).toBe(0)
    expect(countConstructions('DateTimeFormat', run)).toBe(0)
  })
})

describe('#553 a single-language page has one URL', () => {
  const routes = {
    'src/routes/salut.tsx': 'export const lang = \'fr\'\nexport default function Salut() { return <h1>Salut</h1> }\n',
    'src/routes/about.tsx': 'export default function About() { return <h1>About</h1> }\n',
  }

  for (const prefixDefault of [false, true]) {
    it(`redirects /fr/salut to /salut with a 308 and keeps the query (prefixDefault ${prefixDefault})`, async () => {
      const root = appWith('prunelle-i18n-553-', routes)
      const t = await testApp({ root, plugins: [i18n({ locales: ['en', 'fr'], defaultLocale: 'en', detectLocale: false, prefixDefault })] })
      try {
        const res = await t.get('/fr/salut?a=1', { redirect: 'manual' })
        expect(res.status).toBe(308)
        expect(res.headers.get('location')).toBe('/salut?a=1')
        expect((await t.get('/salut')).status).toBe(200)
        // A translated page keeps its locale copy.
        expect((await t.get('/fr/about', { redirect: 'manual' })).status).toBe(200)
      }
      finally {
        await t.app.dispose?.()
      }
    })
  }
})
