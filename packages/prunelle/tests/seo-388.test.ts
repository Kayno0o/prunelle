import { describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { i18n } from '../../plugin-i18n/src/index'
import { seo } from '../../plugin-seo/src/index'
import type { FontEntry } from '../src/plugins/site-assets'
import { build } from '../src/build/index'
import { siteConfigPlugin } from '../src/plugins/site-config'
import { checkProject } from '../src/cli/check'
import { createServer } from '../src/server/index'
import { testApp } from '../src/test/index'
import { linkWorkspacePackages, useTempFixtures } from './helpers/fixtures'

const { makeTemp } = useTempFixtures()

describe('@prunellejs/seo issue #388', () => {
  describe('1. dynamic per-request og:locale and og:locale:alternate', () => {
    it('emits per-request og:locale and og:locale:alternate in multilingual apps without baking one static tag', async () => {
      const dir = makeTemp('prunelle-seo-388-oglocale-')
      mkdirSync(join(dir, 'src/routes'), { recursive: true })
      writeFileSync(join(dir, 'src/routes/index.tsx'), `
        import { Head } from 'prunelle'
        export default function Home() {
          return <><Head><title>Home</title></Head><h1>Home</h1></>
        }
      `)
      writeFileSync(join(dir, 'src/routes/override.tsx'), `
        import { Head } from 'prunelle'
        export default function Override() {
          return (
            <>
              <Head>
                <title>Override</title>
                <meta property="og:locale" content="de_AT" />
              </Head>
              <h1>Override</h1>
            </>
          )
        }
      `)

      // Case A: default BCP 47 -> ll_CC mapping (no explicit locale option)
      const appAuto = await testApp({
        root: dir,
        site: 'https://example.test',
        plugins: [
          i18n({ locales: ['en', 'fr'], defaultLocale: 'en', detectLocale: false }),
          seo({ name: 'Demo' }),
        ],
      })
      try {
        const enHtml = await (await appAuto.get('/')).text()
        expect(enHtml).toContain('<meta property="og:locale" content="en_US">')
        expect(enHtml).toContain('<meta property="og:locale:alternate" content="fr_FR">')
        expect(enHtml.match(/property="og:locale"/g)).toHaveLength(1)

        const frHtml = await (await appAuto.get('/fr')).text()
        expect(frHtml).toContain('<meta property="og:locale" content="fr_FR">')
        expect(frHtml).toContain('<meta property="og:locale:alternate" content="en_US">')
        expect(frHtml.match(/property="og:locale"/g)).toHaveLength(1)

        // Page with manual og:locale must not get a duplicate
        const overrideHtml = await (await appAuto.get('/override')).text()
        expect(overrideHtml.match(/property="og:locale"/g)).toHaveLength(1)
        expect(overrideHtml).toContain('content="de_AT"')
      }
      finally {
        await appAuto.app.dispose?.()
      }

      // Case B: string locale option preserves territory for matching language, derives for others
      const appStr = await testApp({
        root: dir,
        site: 'https://example.test',
        plugins: [
          i18n({ locales: ['en', 'fr'], defaultLocale: 'en', detectLocale: false }),
          seo({ name: 'Demo', locale: 'en_GB' }),
        ],
      })
      try {
        const enHtml = await (await appStr.get('/')).text()
        expect(enHtml).toContain('<meta property="og:locale" content="en_GB">')
        expect(enHtml).toContain('<meta property="og:locale:alternate" content="fr_FR">')

        const frHtml = await (await appStr.get('/fr')).text()
        expect(frHtml).toContain('<meta property="og:locale" content="fr_FR">')
        expect(frHtml).toContain('<meta property="og:locale:alternate" content="en_GB">')
      }
      finally {
        await appStr.app.dispose?.()
      }

      // Case C: Record<locale, string> locale map
      const appMap = await testApp({
        root: dir,
        site: 'https://example.test',
        plugins: [
          i18n({ locales: ['en', 'fr'], defaultLocale: 'en', detectLocale: false }),
          seo({ name: 'Demo', locale: { en: 'en_GB', fr: 'fr_CA' } }),
        ],
      })
      try {
        const enHtml = await (await appMap.get('/')).text()
        expect(enHtml).toContain('<meta property="og:locale" content="en_GB">')
        expect(enHtml).toContain('<meta property="og:locale:alternate" content="fr_CA">')

        const frHtml = await (await appMap.get('/fr')).text()
        expect(frHtml).toContain('<meta property="og:locale" content="fr_CA">')
        expect(frHtml).toContain('<meta property="og:locale:alternate" content="en_GB">')
      }
      finally {
        await appMap.app.dispose?.()
      }

      // Case D: regional BCP 47 locales (fr-CA, en-GB) + monolingual fallback
      const appRegional = await testApp({
        root: dir,
        site: 'https://example.test',
        plugins: [
          i18n({ locales: ['fr-CA', 'en-GB'], defaultLocale: 'fr-CA', detectLocale: false }),
          seo({ name: 'Demo' }),
        ],
      })
      try {
        const frCaHtml = await (await appRegional.get('/')).text()
        expect(frCaHtml).toContain('<meta property="og:locale" content="fr_CA">')
        expect(frCaHtml).toContain('<meta property="og:locale:alternate" content="en_GB">')

        const enGbHtml = await (await appRegional.get('/en-GB')).text()
        expect(enGbHtml).toContain('<meta property="og:locale" content="en_GB">')
        expect(enGbHtml).toContain('<meta property="og:locale:alternate" content="fr_CA">')
      }
      finally {
        await appRegional.app.dispose?.()
      }

      const appMono = await testApp({
        root: dir,
        site: 'https://example.test',
        plugins: [seo({ name: 'Demo', locale: 'fr_FR' })],
      })
      try {
        const html = await (await appMono.get('/')).text()
        expect(html).toContain('<meta property="og:locale" content="fr_FR">')
        expect(html).not.toContain('og:locale:alternate')
      }
      finally {
        await appMono.app.dispose?.()
      }
    })

    it('takes og:locale of a single-language page from its own `lang`, with no alternate (#553)', async () => {
      const dir = makeTemp('prunelle-seo-553-')
      mkdirSync(join(dir, 'src/routes'), { recursive: true })
      for (const [file, lang] of [['salut', 'fr'], ['hola', 'es']]) {
        writeFileSync(join(dir, `src/routes/${file}.tsx`), `
          import { Head } from 'prunelle'
          export const lang = '${lang}'
          export default function Page() {
            return <><Head><title>Page</title></Head><h1>Page</h1></>
          }
        `)
      }
      const app = await testApp({
        root: dir,
        site: 'https://example.test',
        plugins: [i18n({ locales: ['en', 'fr'], defaultLocale: 'en', detectLocale: false }), seo({ name: 'Demo' })],
      })
      try {
        const salut = await (await app.get('/salut')).text()
        expect(salut).toContain('<html lang="fr"')
        expect(salut).toContain('<meta property="og:locale" content="fr_FR">')
        expect(salut).not.toContain('og:locale:alternate')
        const hola = await (await app.get('/hola')).text()
        expect(hola).toContain('<meta property="og:locale" content="es_ES">')
        expect(hola).not.toContain('og:locale:alternate')
      }
      finally {
        await app.app.dispose?.()
      }
    })

    for (const [title, path, lang, locale] of [
      ['at the default locale', '/hello', 'en', 'en_US'],
      ['under its own locale prefix', '/fr/salut', 'fr', 'fr_FR'],
    ] as const) {
      it(`gives a page with \`export const lang = '${lang}'\` no alternate, ${title} (#553)`, async () => {
        const dir = makeTemp('prunelle-seo-553-edges-')
        mkdirSync(join(dir, 'src/routes'), { recursive: true })
        writeFileSync(join(dir, `src/routes/${path.split('/').pop()}.tsx`), `
          import { Head } from 'prunelle'
          export const lang = '${lang}'
          export default function Page() {
            return <><Head><title>Page</title></Head><h1>Page</h1></>
          }
        `)
        const app = await testApp({
          root: dir,
          site: 'https://example.test',
          plugins: [i18n({ locales: ['en', 'fr'], defaultLocale: 'en', detectLocale: false }), seo({ name: 'Demo' })],
        })
        try {
          const html = await (await app.get(path)).text()
          expect(html).toContain(`<meta property="og:locale" content="${locale}">`)
          expect(html).not.toContain('og:locale:alternate')
        }
        finally {
          await app.app.dispose?.()
        }
      })
    }
  })

  describe('2. sitemap hreflang="x-default" and async/static extraUrls', () => {
    it('emits hreflang="x-default" matching @prunellejs/i18n head for both prefixDefault false and true', async () => {
      const dir = makeTemp('prunelle-seo-388-xdefault-')
      mkdirSync(join(dir, 'src/routes'), { recursive: true })
      writeFileSync(join(dir, 'src/routes/index.tsx'), 'export default function Home() { return <h1>Home</h1> }\n')
      writeFileSync(join(dir, 'src/routes/about.tsx'), 'export default function About() { return <h1>About</h1> }\n')

      // prefixDefault: false -> x-default points to unprefixed default locale URL
      const pluginsUnprefixed = [
        i18n({ locales: ['en', 'fr'], defaultLocale: 'en', prefixDefault: false, detectLocale: false }),
        seo({ name: 'Demo', extraUrls: async () => ['/fr/only-fr'] }),
      ]
      await build({ root: dir, site: 'https://example.test', plugins: pluginsUnprefixed })
      const sitemapUnprefixed = readFileSync(join(dir, 'dist/public/sitemap.xml'), 'utf8')
      expect(sitemapUnprefixed).toContain(
        '<url><loc>https://example.test/</loc><xhtml:link rel="alternate" hreflang="en" href="https://example.test/"/><xhtml:link rel="alternate" hreflang="fr" href="https://example.test/fr"/><xhtml:link rel="alternate" hreflang="x-default" href="https://example.test/"/></url>',
      )
      expect(sitemapUnprefixed).toContain(
        '<url><loc>https://example.test/fr/about</loc><xhtml:link rel="alternate" hreflang="en" href="https://example.test/about"/><xhtml:link rel="alternate" hreflang="fr" href="https://example.test/fr/about"/><xhtml:link rel="alternate" hreflang="x-default" href="https://example.test/about"/></url>',
      )
      // A URL present only in a non-default locale does not invent a broken x-default
      expect(sitemapUnprefixed).toContain(
        '<url><loc>https://example.test/fr/only-fr</loc><xhtml:link rel="alternate" hreflang="fr" href="https://example.test/fr/only-fr"/></url>',
      )

      // Matches @prunellejs/i18n <head> x-default exactly
      const appUnprefixed = await createServer({ root: dir, site: 'https://example.test', plugins: pluginsUnprefixed })
      try {
        const html = await (await appUnprefixed.handle(new Request('http://localhost/fr/about'))).text()
        expect(html).toContain('<link rel="alternate" hreflang="x-default" href="https://example.test/about">')
      }
      finally {
        await appUnprefixed.dispose?.()
      }

      // prefixDefault: true -> x-default points to prefixed default locale URL
      const pluginsPrefixed = [
        i18n({ locales: ['en', 'fr'], defaultLocale: 'en', prefixDefault: true, detectLocale: false }),
        seo({ name: 'Demo' }),
      ]
      await build({ root: dir, site: 'https://example.test', plugins: pluginsPrefixed })
      const sitemapPrefixed = readFileSync(join(dir, 'dist/public/sitemap.xml'), 'utf8')
      expect(sitemapPrefixed).toContain(
        '<url><loc>https://example.test/en/about</loc><xhtml:link rel="alternate" hreflang="en" href="https://example.test/en/about"/><xhtml:link rel="alternate" hreflang="fr" href="https://example.test/fr/about"/><xhtml:link rel="alternate" hreflang="x-default" href="https://example.test/en/about"/></url>',
      )

      const appPrefixed = await createServer({ root: dir, site: 'https://example.test', plugins: pluginsPrefixed })
      try {
        const html = await (await appPrefixed.handle(new Request('http://localhost/fr/about'))).text()
        expect(html).toContain('<link rel="alternate" hreflang="x-default" href="https://example.test/en/about">')
      }
      finally {
        await appPrefixed.dispose?.()
      }
    })

    it('supports async extraUrls functions and static extraUrls arrays', async () => {
      const dir = makeTemp('prunelle-seo-388-extraurls-')
      mkdirSync(join(dir, 'src/routes'), { recursive: true })
      writeFileSync(join(dir, 'src/routes/index.tsx'), 'export default function Home() { return <h1>Home</h1> }\n')

      await build({
        root: dir,
        site: 'https://example.test',
        plugins: [
          seo({
            extraUrls: async () => {
              await Bun.sleep(5)
              return ['/async-a', '/async-b']
            },
          }),
        ],
      })
      const asyncXml = readFileSync(join(dir, 'dist/public/sitemap.xml'), 'utf8')
      expect(asyncXml).toContain('<loc>https://example.test/async-a</loc>')
      expect(asyncXml).toContain('<loc>https://example.test/async-b</loc>')

      await build({
        root: dir,
        site: 'https://example.test',
        plugins: [
          seo({
            extraUrls: ['/static-x', '/static-y'],
          }),
        ],
      })
      const staticXml = readFileSync(join(dir, 'dist/public/sitemap.xml'), 'utf8')
      expect(staticXml).toContain('<loc>https://example.test/static-x</loc>')
      expect(staticXml).toContain('<loc>https://example.test/static-y</loc>')
    })
  })

  describe('3. redirect fixes: HEAD on unprefixed redirects and i18n/pattern handling in _redirects', () => {
    it('registers HEAD on unprefixed redirects (monolingual and multilingual)', async () => {
      const dir = makeTemp('prunelle-seo-388-head-redir-')
      mkdirSync(join(dir, 'src/routes'), { recursive: true })
      writeFileSync(join(dir, 'src/routes/index.tsx'), 'export default function Home() { return <h1>Home</h1> }\n')
      writeFileSync(join(dir, 'src/routes/new.tsx'), 'export default function New() { return <h1>New</h1> }\n')

      const app = await testApp({
        root: dir,
        site: 'https://example.test',
        plugins: [
          i18n({ locales: ['en', 'fr'], defaultLocale: 'en', detectLocale: false }),
          siteConfigPlugin({
            redirects: {
              '/old': '/new',
              '/temp': { to: '/new', status: 302 },
              '/fr/ancien': '/fr/new',
            },
          })!,
        ],
      })
      try {
        const headEn = await app.fetch('/old', { method: 'HEAD' })
        expect(headEn.status).toBe(301)
        expect(headEn.headers.get('location')).toBe('/new')
        expect(await headEn.text()).toBe('')

        const headFr = await app.fetch('/fr/old', { method: 'HEAD' })
        expect(headFr.status).toBe(301)
        expect(headFr.headers.get('location')).toBe('/fr/new')
        expect(await headFr.text()).toBe('')

        const headTemp = await app.fetch('/temp', { method: 'HEAD' })
        expect(headTemp.status).toBe(302)
        expect(headTemp.headers.get('location')).toBe('/new')

        const headPrefixed = await app.fetch('/fr/ancien', { method: 'HEAD' })
        expect(headPrefixed.status).toBe(301)
        expect(headPrefixed.headers.get('location')).toBe('/fr/new')
      }
      finally {
        await app.app.dispose?.()
      }
    })

    it('expands all locales in static _redirects export, preserves explicit prefixed overrides, and filters out patterns', async () => {
      const dir = makeTemp('prunelle-seo-388-static-redir-')
      mkdirSync(join(dir, 'src/routes'), { recursive: true })
      writeFileSync(join(dir, 'src/routes/index.tsx'), 'export default function Home() { return <h1>Home</h1> }\n')

      const redirects = {
        '/old': '/new',
        '/fr/old': '/fr/custom-old',
        '/promo': { to: 'https://other.example/promo', status: 302 as const },
        '/fr/only-fr': '/fr/target',
        '/blog/:slug': '/posts/:slug',
        '/docs/*rest': '/guides/*rest',
      }

      // prefixDefault: false
      await build({
        root: dir,
        static: true,
        minify: false,
        plugins: [
          i18n({ locales: ['en', 'fr', 'de'], defaultLocale: 'en', prefixDefault: false, detectLocale: false }),
          siteConfigPlugin({ redirects })!,
        ],
      })
      const unprefixed = readFileSync(join(dir, 'dist/_redirects'), 'utf8')
      expect(unprefixed).toBe([
        '/old /new 301',
        '/de/old /de/new 301',
        '/fr/old /fr/custom-old 301',
        '/promo https://other.example/promo 302',
        '/fr/promo https://other.example/promo 302',
        '/de/promo https://other.example/promo 302',
        '/fr/only-fr /fr/target 301',
      ].join('\n') + '\n')
      expect(unprefixed).not.toContain(':slug')
      expect(unprefixed).not.toContain('*rest')

      // prefixDefault: true
      await build({
        root: dir,
        static: true,
        minify: false,
        plugins: [
          i18n({ locales: ['en', 'fr'], defaultLocale: 'en', prefixDefault: true, detectLocale: false }),
          siteConfigPlugin({ redirects: { '/old': '/new', '/blog/:slug': '/posts/:slug' } })!,
        ],
      })
      const prefixed = readFileSync(join(dir, 'dist/_redirects'), 'utf8')
      expect(prefixed).toBe('/en/old /en/new 301\n/fr/old /fr/new 301\n')

      // Only pattern redirects -> no _redirects file emitted
      const onlyPatternsDir = makeTemp('prunelle-seo-388-only-patterns-')
      mkdirSync(join(onlyPatternsDir, 'src/routes'), { recursive: true })
      writeFileSync(join(onlyPatternsDir, 'src/routes/index.tsx'), 'export default function Home() { return <h1>Home</h1> }\n')
      await build({
        root: onlyPatternsDir,
        static: true,
        minify: false,
        plugins: [siteConfigPlugin({ redirects: { '/blog/:slug': '/posts/:slug', '/legacy/*path': '/archive/*path' } })!],
      })
      expect(existsSync(join(onlyPatternsDir, 'dist/_redirects'))).toBe(false)
    })
  })

  describe('4. font fixes: unicodeRange, .otf format("opentype"), and preload behavior/warning', () => {
    it('emits unicode-range, format("opentype") for .otf, and skips auto-preload on unicodeRange subsets unless explicit', async () => {
      const dir = makeTemp('prunelle-seo-388-fonts-')
      mkdirSync(join(dir, 'src/routes'), { recursive: true })
      mkdirSync(join(dir, 'src/assets'), { recursive: true })
      writeFileSync(join(dir, 'src/routes/index.tsx'), 'export default function Home() { return <h1>Fonts</h1> }\n')
      writeFileSync(join(dir, 'src/assets/body-latin.woff2'), new Uint8Array([0x77, 0x4F, 0x46, 0x32, 0x01]))
      writeFileSync(join(dir, 'src/assets/body-cyrillic.woff2'), new Uint8Array([0x77, 0x4F, 0x46, 0x32, 0x02]))
      writeFileSync(join(dir, 'src/assets/body-explicit.woff2'), new Uint8Array([0x77, 0x4F, 0x46, 0x32, 0x03]))
      writeFileSync(join(dir, 'src/assets/display.otf'), new Uint8Array([0x4F, 0x54, 0x54, 0x4F, 0x01]))
      writeFileSync(join(dir, 'src/assets/mono.ttf'), new Uint8Array([0x00, 0x01, 0x00, 0x00, 0x01]))

      const plugins = [
        siteConfigPlugin({
          fonts: [
            { family: 'Body', src: 'src/assets/body-latin.woff2', weight: 400 },
            { family: 'Body', src: 'src/assets/body-cyrillic.woff2', weight: 400, unicodeRange: 'U+0400-045F, U+0490-0491' },
            { family: 'Body', src: 'src/assets/body-explicit.woff2', weight: 700, unicodeRange: 'U+0000-00FF;', preload: true },
            { family: 'Display', src: 'src/assets/display.otf', weight: 600 },
            { family: 'Mono', src: 'src/assets/mono.ttf', weight: 400 },
          ],
        })!,
      ]

      const manifest = await build({ root: dir, plugins, minify: false })
      const fontCssRel = manifest.styles.find(s => s.includes('fonts-'))!
      expect(fontCssRel).toBeDefined()
      const cssFile = fontCssRel.replace(/^\/_pru\//, '')
      const css = readFileSync(join(dir, 'dist/client', cssFile), 'utf8')

      expect(css).toContain('unicode-range:U+0400-045F, U+0490-0491;')
      expect(css).toContain('unicode-range:U+0000-00FF;src:')
      expect(css).not.toContain(';;')
      expect(css).toContain('format("opentype")')
      expect(css).toContain('format("truetype")')
      expect(css).toContain('format("woff2")')

      const app = await createServer({ root: dir, plugins })
      try {
        const html = await (await app.handle(new Request('http://localhost/'))).text()
        const preloads = [...html.matchAll(/<link rel="preload" href="([^"]+)" as="font"[^>]*>/g)].map(m => m[1]!)
        // body-latin (no unicodeRange) and body-explicit (explicit preload: true) are preloaded;
        // body-cyrillic (unicodeRange without preload: true), display.otf, and mono.ttf are NOT preloaded.
        expect(preloads.some(p => p.includes('body-latin-'))).toBe(true)
        expect(preloads.some(p => p.includes('body-explicit-'))).toBe(true)
        expect(preloads.some(p => p.includes('body-cyrillic-'))).toBe(false)
        expect(preloads.some(p => p.includes('display-'))).toBe(false)
        expect(preloads.some(p => p.includes('mono-'))).toBe(false)
        expect(preloads).toHaveLength(2)
      }
      finally {
        await app.dispose?.()
      }
    })

    it('warns in prunelle check when more than 2 fonts are preloaded', () => {
      const dir = makeTemp('prunelle-seo-388-font-warn-')
      mkdirSync(join(dir, 'src/routes'), { recursive: true })
      writeFileSync(join(dir, 'src/routes/index.tsx'), `
        import { Head } from 'prunelle'
        export default function Home() {
          return <Head><title>Home</title><meta name="description" content="Home page." /></Head>
        }
      `)

      const runCheck = (fonts: FontEntry[]) => {
        const warnings: string[] = []
        siteConfigPlugin({ fonts })!.check!({
          root: dir,
          routesDir: join(dir, 'src/routes'),
          error: () => {},
          warn: msg => warnings.push(msg),
        })
        return warnings
      }

      const tooMany = runCheck([
        { family: 'Inter', src: 'a.woff2', weight: 400 },
        { family: 'Inter', src: 'b.woff2', weight: 500 },
        { family: 'Inter', src: 'c.woff2', weight: 700 },
      ])
      expect(tooMany.some(w => w.includes('[fonts/excessive-preload]') && w.includes('preloads 3 fonts'))).toBe(true)

      const trimmed = runCheck([
        { family: 'Inter', src: 'a.woff2', weight: 400 },
        { family: 'Inter', src: 'b.woff2', weight: 500 },
        { family: 'Inter', src: 'c.woff2', weight: 700, preload: false },
        { family: 'Inter', src: 'd.woff2', weight: 400, unicodeRange: 'U+0400-045F' },
      ])
      expect(trimmed.some(w => w.includes('[fonts/excessive-preload]'))).toBe(false)
    })
  })

  describe('5. check.ts noindex self-contradiction fix and zero mutable closure state', () => {
    it('does not warn [seo/noindex-in-sitemap] on prerendered noindex pages (static or built HTML), while still warning on non-prerendered SSR routes', async () => {
      const dir = makeTemp('prunelle-seo-388-noindex-')
      linkWorkspacePackages(dir)
      mkdirSync(join(dir, 'src/routes'), { recursive: true })
      mkdirSync(join(dir, 'public'), { recursive: true })
      writeFileSync(join(dir, 'public/og.png'), 'png')
      writeFileSync(join(dir, 'prunelle.config.ts'), `
        import { defineConfig } from 'prunelle/config'
        import { seo } from '@prunellejs/seo'
        export default defineConfig({
          site: 'https://example.test',
          compliance: { legalNotice: false },
          plugins: [seo({ name: 'Demo', image: '/og.png' })],
        })
      `)
      writeFileSync(join(dir, 'src/routes/index.tsx'), `
        import { Head } from 'prunelle'
        export const prerender = true
        export default function Home() {
          return <Head><title>Home</title><meta name="description" content="Home page." /></Head>
        }
      `)
      writeFileSync(join(dir, 'src/routes/prerendered-secret.tsx'), `
        import { Head } from 'prunelle'
        export const prerender = true
        export default function PrerenderedSecret() {
          return (
            <Head>
              <title>Prerendered Secret</title>
              <meta name="description" content="Hidden prerendered page." />
              <meta name="robots" content="noindex, nofollow" />
            </Head>
          )
        }
      `)
      writeFileSync(join(dir, 'src/routes/ssr-secret.tsx'), `
        import { Head } from 'prunelle'
        export default function SsrSecret() {
          return (
            <Head>
              <title>SSR Secret</title>
              <meta name="description" content="Hidden SSR page." />
              <meta name="robots" content="noindex" />
            </Head>
          )
        }
      `)

      const before = await checkProject(dir, { skipTypecheck: true })
      const beforeNoindex = before.warnings.filter(w => w.includes('[seo/noindex-in-sitemap]'))
      expect(beforeNoindex).toHaveLength(1)
      expect(beforeNoindex[0]).toContain('ssr-secret.tsx')

      await build({ root: dir })
      const sitemap = readFileSync(join(dir, 'dist/public/sitemap.xml'), 'utf8')
      expect(sitemap).toContain('<loc>https://example.test/</loc>')
      expect(sitemap).not.toContain('prerendered-secret')
      expect(sitemap).toContain('ssr-secret')

      // Post-build check against prerendered HTML also stays silent on prerendered-secret
      const after = await checkProject(dir, { skipTypecheck: true })
      const afterNoindex = after.warnings.filter(w => w.includes('[seo/noindex-in-sitemap]'))
      expect(afterNoindex).toHaveLength(1)
      expect(afterNoindex[0]).toContain('ssr-secret.tsx')
    })

    it('isolates a shared seo() plugin instance across apps with different sites and i18n configs', async () => {
      const dirA = makeTemp('prunelle-seo-388-iso-a-')
      const dirB = makeTemp('prunelle-seo-388-iso-b-')
      for (const d of [dirA, dirB]) {
        mkdirSync(join(d, 'src/routes'), { recursive: true })
        writeFileSync(join(d, 'src/routes/index.tsx'), `
          import { Head } from 'prunelle'
          export default function Home() {
            return <><Head><title>Home</title></Head><h1>Home</h1></>
          }
        `)
      }

      const sharedSeo = seo({ name: 'Shared' })
      const appA = await testApp({
        root: dirA,
        site: 'https://alpha.example',
        plugins: [
          i18n({ locales: ['en', 'fr'], defaultLocale: 'en', detectLocale: false }),
          sharedSeo,
        ],
      })
      const appB = await testApp({
        root: dirB,
        site: 'https://beta.example',
        plugins: [sharedSeo],
      })

      try {
        // Querying appA after appB started must still see alpha.example and i18n!
        const htmlA = await (await appA.get('/fr')).text()
        expect(htmlA).toContain('<link rel="canonical" href="https://alpha.example/fr">')
        expect(htmlA).toContain('<meta property="og:locale" content="fr_FR">')
        expect(htmlA).toContain('<meta property="og:locale:alternate" content="en_US">')

        // Querying appB must see beta.example and NO leaked i18n alternates!
        const htmlB = await (await appB.get('/')).text()
        expect(htmlB).toContain('<link rel="canonical" href="https://beta.example/">')
        expect(htmlB).not.toContain('og:locale')

        // requires() on the shared plugin with no site must still report missing site (no leaked activeSite)
        const unmet = await sharedSeo.requires!({ root: dirB, site: undefined, consentCategories: [] })
        expect(unmet.length).toBe(1)
      }
      finally {
        await appA.app.dispose?.()
        await appB.app.dispose?.()
      }
    })
  })
})
