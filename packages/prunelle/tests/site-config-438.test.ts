import { describe, expect, it } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { build } from '../src/build/index'
import { checkProject } from '../src/cli/check'
import { testApp } from '../src/test/index'
import { linkWorkspacePackages, useTempFixtures } from './helpers/fixtures'

const { makeApp } = useTempFixtures()

const PAGE = 'export default function Home() { return <h1>Home</h1> }\n'
const FONT = new Uint8Array([0x77, 0x4F, 0x46, 0x32, 0x01])

function configApp(config: string, files: Record<string, string> = {}): string {
  const dir = makeApp({
    'src/routes/index.tsx': PAGE,
    'src/routes/new.tsx': 'export default function New() { return <h1>New</h1> }\n',
    'prunelle.config.ts': `import { defineConfig } from 'prunelle/config'\nexport default defineConfig(${config})\n`,
    ...files,
  })
  linkWorkspacePackages(dir)
  return dir
}

describe('redirects, favicon and fonts are core config keys (#438)', () => {
  it('serves redirects from defineConfig({ redirects }) with no site and no plugin, GET and HEAD', async () => {
    const dir = configApp(`{ redirects: { '/old': '/new', '/temp': { to: '/new', status: 302 } } }`)
    const app = await testApp({ root: dir })
    try {
      const get = await app.fetch('/old')
      expect(get.status).toBe(301)
      expect(get.headers.get('location')).toBe('/new')
      const head = await app.fetch('/temp', { method: 'HEAD' })
      expect(head.status).toBe(302)
      expect(head.headers.get('location')).toBe('/new')
    }
    finally {
      await app.app.dispose?.()
    }
  })

  it('writes _redirects to a static export from defineConfig({ redirects })', async () => {
    const dir = configApp(`{ redirects: { '/old': '/new', '/blog/:slug': '/posts/:slug' } }`)
    await build({ root: dir, static: true, minify: false })
    expect(readFileSync(join(dir, 'dist/_redirects'), 'utf8')).toBe('/old /new 301\n')
  })

  it('emits favicon and fonts from defineConfig and links them in every page', async () => {
    const dir = configApp(`{ favicon: 'src/assets/icon.svg', fonts: [{ family: 'Body', src: 'src/assets/body.woff2' }] }`, {
      'src/assets/icon.svg': '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
    })
    await Bun.write(join(dir, 'src/assets/body.woff2'), FONT)
    const manifest = await build({ root: dir, minify: false })
    expect(manifest.publicFiles).toContain('favicon.svg')
    expect(manifest.styles.some(s => s.includes('fonts-'))).toBe(true)
    const app = await testApp({ root: dir })
    try {
      const html = await (await app.fetch('/')).text()
      expect(html).toContain('<link rel="icon" href="/favicon.svg" type="image/svg+xml">')
      expect(html).toContain('<link rel="preload" href="/_pru/fonts/body-')
    }
    finally {
      await app.app.dispose?.()
    }
  })

  it('keeps the rules of public/_redirects beside the config redirects in a static export (#551)', async () => {
    const dir = configApp(`{ redirects: { '/old': '/new' } }`, { 'public/_redirects': '/legacy /new 301\n' })
    await build({ root: dir, static: true, minify: false })
    expect(readFileSync(join(dir, 'dist/_redirects'), 'utf8')).toBe('/old /new 301\n/legacy /new 301\n')
  })

  it('reads the own _redirects from the publicDir the build is given, not only public/ (#552)', async () => {
    const dir = configApp(`{ redirects: { '/old': '/new' } }`, { 'static-files/_redirects': '/legacy /new 301\n', 'public/_redirects': '/wrong /new 301\n' })
    await build({ root: dir, static: true, minify: false, publicDir: 'static-files' })
    expect(readFileSync(join(dir, 'dist/_redirects'), 'utf8')).toBe('/old /new 301\n/legacy /new 301\n')
  })

  it('keeps the config redirects and favicon when testApp() overrides the plugins (#556)', async () => {
    const dir = configApp(`{ redirects: { '/old': '/new' }, favicon: 'src/assets/icon.svg' }`, { 'src/assets/icon.svg': '<svg xmlns="http://www.w3.org/2000/svg"></svg>' })
    const app = await testApp({ root: dir, plugins: [] })
    try {
      const res = await app.fetch('/old')
      expect(res.status).toBe(301)
      expect(await (await app.fetch('/')).text()).toContain('<link rel="icon" href="/favicon.svg"')
    }
    finally {
      await app.app.dispose?.()
    }
  })

  it('keeps the config redirects, favicon and fonts in build() output when its plugins are overridden (#556)', async () => {
    const dir = configApp(`{ redirects: { '/old': '/new' }, favicon: 'src/assets/icon.svg', fonts: [{ family: 'Body', src: 'src/assets/body.woff2' }] }`, { 'src/assets/icon.svg': '<svg xmlns="http://www.w3.org/2000/svg"></svg>' })
    await Bun.write(join(dir, 'src/assets/body.woff2'), FONT)
    const manifest = await build({ root: dir, minify: false, plugins: [] })
    expect(manifest.publicFiles).toContain('favicon.svg')
    expect(manifest.styles.some(s => s.includes('fonts-'))).toBe(true)
    await build({ root: dir, static: true, minify: false, plugins: [] })
    expect(readFileSync(join(dir, 'dist/_redirects'), 'utf8')).toBe('/old /new 301\n')
  })

  it('keeps the config fonts when testApp() overrides the plugins (#556)', async () => {
    const dir = configApp(`{ fonts: [{ family: 'Body', src: 'src/assets/body.woff2' }] }`)
    await Bun.write(join(dir, 'src/assets/body.woff2'), FONT)
    const app = await testApp({ root: dir, plugins: [] })
    try {
      expect(await (await app.fetch('/')).text()).toContain('<link rel="preload" href="/_pru/fonts/body-')
    }
    finally {
      await app.app.dispose?.()
    }
  })

  it('keeps the request query on a redirect and merges it after the target own (#556)', async () => {
    const dir = configApp(`{ redirects: { '/old': '/new', '/q': '/new?a=1#top' } }`)
    const app = await testApp({ root: dir })
    try {
      expect((await app.fetch('/old?x=1&y=2')).headers.get('location')).toBe('/new?x=1&y=2')
      expect((await app.fetch('/q?x=1')).headers.get('location')).toBe('/new?a=1&x=1#top')
      expect((await app.fetch('/old')).headers.get('location')).toBe('/new')
    }
    finally {
      await app.app.dispose?.()
    }
  })

  it('refuses redirects that loop, are empty, have a bad status or a source without a slash (#556)', async () => {
    const bad = `{ redirects: { '/self': '/self', '/ping': '/pong', '/pong': '/ping', '/empty': '', '/s': { to: '/new', status: 300 as never }, 'nolead': '/new' } }`
    const dir = configApp(bad)
    const err = await testApp({ root: dir }).then(() => '', (e: Error) => e.message)
    expect(err).toStartWith('prunelle: ')
    for (const part of ['"/self" redirects to itself', '"/ping" and "/pong" redirect to each other', '"/empty" has an empty target', '"/s" has status 300', '"nolead" does not start with "/"'])
      expect(err).toContain(part)
  })

  it('refuses a redirect cycle of three, reports it once and leaves a chain that ends alone (#556)', async () => {
    const dir = configApp(`{ redirects: { '/a': '/b', '/b': '/c', '/c': '/a', '/x': '/a', '/y': '/new' } }`)
    const err = await testApp({ root: dir }).then(() => '', (e: Error) => e.message)
    expect(err).toContain('"/a", "/b" and "/c" redirect to each other')
    expect(err.split('redirect to each other')).toHaveLength(2)
    expect(err).not.toContain('"/y"')
  })

  it('adds no plugin and no _redirects when the config sets none of the three keys', async () => {
    const dir = configApp('{}')
    await build({ root: dir, static: true, minify: false })
    expect(existsSync(join(dir, 'dist/_redirects'))).toBe(false)
  })

  it('names the config key in prunelle check when seo() still gets redirects, favicon or fonts', async () => {
    const dir = makeApp({
      'src/routes/index.tsx': PAGE,
      'prunelle.config.ts': `import { defineConfig } from 'prunelle/config'\nimport { seo } from '@prunellejs/seo'\nexport default defineConfig({ site: 'https://example.test', plugins: [seo({ redirects: { '/a': '/b' }, favicon: 'x.svg', fonts: [] } as never)] })\n`,
    })
    linkWorkspacePackages(dir)
    const { warnings } = await checkProject(dir, { skipTypecheck: true })
    for (const key of ['redirects', 'favicon', 'fonts'])
      expect(warnings.some(w => w.includes('[seo/moved-option]') && w.includes(`defineConfig({ ${key} })`))).toBe(true)
  })

  it('lists no check-links error for a link to a configured redirect', async () => {
    const dir = configApp(`{ redirects: { '/old': '/new' } }`, {
      'src/routes/links.tsx': 'export default function Links() { return <a href="/old">Old</a> }\n',
    })
    const { warnings } = await checkProject(dir, { skipTypecheck: true })
    expect(warnings.filter(w => w.includes('[link/broken]'))).toEqual([])
  })
})

describe('the three keys work in a bare object config too (#438)', () => {
  function bareApp(config: string, files: Record<string, string> = {}): string {
    const dir = makeApp({
      'src/routes/index.tsx': PAGE,
      'src/routes/new.tsx': 'export default function New() { return <h1>New</h1> }\n',
      'prunelle.config.ts': `export default ${config}\n`,
      ...files,
    })
    linkWorkspacePackages(dir)
    return dir
  }

  it('serves redirects through testApp()', async () => {
    const app = await testApp({ root: bareApp(`{ redirects: { '/old': '/new' } }`) })
    try {
      const res = await app.fetch('/old')
      expect(res.status).toBe(301)
      expect(res.headers.get('location')).toBe('/new')
    }
    finally {
      await app.app.dispose?.()
    }
  })

  it('writes _redirects from a real static build()', async () => {
    const dir = bareApp(`{ redirects: { '/old': '/new' } }`)
    await build({ root: dir, static: true, minify: false })
    expect(readFileSync(join(dir, 'dist/_redirects'), 'utf8')).toBe('/old /new 301\n')
  })

  it('emits favicon and fonts through build() and links them through testApp()', async () => {
    const dir = bareApp(`{ favicon: 'src/assets/icon.svg', fonts: [{ family: 'Body', src: 'src/assets/body.woff2' }] }`, {
      'src/assets/icon.svg': '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
    })
    await Bun.write(join(dir, 'src/assets/body.woff2'), FONT)
    const manifest = await build({ root: dir, minify: false })
    expect(manifest.publicFiles).toContain('favicon.svg')
    expect(manifest.styles.some(s => s.includes('fonts-'))).toBe(true)
    const app = await testApp({ root: dir })
    try {
      const html = await (await app.fetch('/')).text()
      expect(html).toContain('<link rel="icon" href="/favicon.svg"')
      expect(html).toContain('<link rel="preload" href="/_pru/fonts/body-')
    }
    finally {
      await app.app.dispose?.()
    }
  })
})
