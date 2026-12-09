// #357: uploaded and remote images resized at runtime, at the declared widths and formats only, through a bounded disk cache.

import { afterAll, describe, expect, it, spyOn } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createFiles } from '../../plugin-files/src/index'
import { images } from '../../plugin-images/src/plugin'
import { pruneCardSources } from '../../plugin-images/src/cache'
import { createVariantCache, isAllowedRemote } from '../../plugin-images/src/remote'
import { build } from '../src/build/index'
import { testApp } from '../src/test/index'

const IMAGES_PKG = join(import.meta.dir, '../../plugin-images/src/index.ts')
const tempDirs: string[] = []
afterAll(() => {
  for (const dir of tempDirs)
    rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'prunelle-images-runtime-'))
  tempDirs.push(dir)
  return dir
}

function png(width: number, height: number): Uint8Array<ArrayBuffer> {
  return new Uint8Array(Bun.spawnSync(['magick', '-size', `${width}x${height}`, 'xc:#c33', 'png:-']).stdout)
}

function widthOf(bytes: Uint8Array): number {
  const out = Bun.spawnSync(['magick', 'identify', '-format', '%w', '-'], { stdin: bytes }).stdout.toString()
  return Number(out)
}

describe('#357 runtime images: allow list', () => {
  const allow = ['https://cms.test/uploads/']

  it('accepts a URL under an allowed prefix only, on the same scheme, host and port', () => {
    expect(isAllowedRemote('https://cms.test/uploads/a.png', allow)).toBe(true)
    expect(isAllowedRemote('https://cms.test/other/a.png', allow)).toBe(false)
    expect(isAllowedRemote('https://evil.test/uploads/a.png', allow)).toBe(false)
    expect(isAllowedRemote('http://cms.test/uploads/a.png', allow)).toBe(false)
    expect(isAllowedRemote('https://cms.test:8443/uploads/a.png', allow)).toBe(false)
  })

  it('refuses a URL that climbs out of the prefix, carries credentials or is not http', () => {
    expect(isAllowedRemote('https://cms.test/uploads/../secret.png', allow)).toBe(false)
    expect(isAllowedRemote('https://user:pw@cms.test/uploads/a.png', allow)).toBe(false)
    expect(isAllowedRemote('ftp://cms.test/uploads/a.png', ['ftp://cms.test/uploads/'])).toBe(false)
  })

  it('refuses a URL with a query or a fragment, which would make one cached image of every variant of the URL', () => {
    expect(isAllowedRemote('https://cms.test/uploads/a.png?1', allow)).toBe(false)
    expect(isAllowedRemote('https://cms.test/uploads/a.png#1', allow)).toBe(false)
  })

  it('enforces / segment boundaries on allowed prefixes (#439)', () => {
    const noSlash = ['https://cms.test/uploads']
    expect(isAllowedRemote('https://cms.test/uploads', noSlash)).toBe(true)
    expect(isAllowedRemote('https://cms.test/uploads/a.png', noSlash)).toBe(true)
    expect(isAllowedRemote('https://cms.test/uploads/sub/a.png', noSlash)).toBe(true)
    expect(isAllowedRemote('https://cms.test/uploads-private/secret.jpg', noSlash)).toBe(false)
    expect(isAllowedRemote('https://cms.test/uploads.jpg', noSlash)).toBe(false)
    expect(isAllowedRemote('https://cms.test/uploads/../uploads-private/secret.jpg', noSlash)).toBe(false)
    expect(isAllowedRemote('https://cms.test/uploads/%2e%2e/secret.jpg', noSlash)).toBe(false)
    expect(isAllowedRemote('https://cms.test/uploads?1', noSlash)).toBe(false)
    expect(isAllowedRemote('https://cms.test/uploads#1', noSlash)).toBe(false)
    expect(isAllowedRemote('https://user:pw@cms.test/uploads/a.png', noSlash)).toBe(false)

    // With trailing slash, exact directory without slash is outside the prefix.
    expect(isAllowedRemote('https://cms.test/uploads', allow)).toBe(false)
    expect(isAllowedRemote('https://cms.test/uploads-private/secret.jpg', allow)).toBe(false)

    // Root prefixes with or without trailing slash allow any path on the same origin.
    for (const rootAllow of [['https://cdn.test'], ['https://cdn.test/']]) {
      expect(isAllowedRemote('https://cdn.test', rootAllow)).toBe(true)
      expect(isAllowedRemote('https://cdn.test/a.png', rootAllow)).toBe(true)
      expect(isAllowedRemote('https://cdn.test/nested/a.png', rootAllow)).toBe(true)
      expect(isAllowedRemote('https://cdn.test-evil.com/a.png', rootAllow)).toBe(false)
    }
  })
})

describe('#357 runtime images: the variant cache', () => {
  it('removes the least recently served variants once past its bound', async () => {
    const dir = tempDir()
    const cache = createVariantCache(dir, 10)
    await cache.put('a', new Uint8Array(4))
    await cache.put('b', new Uint8Array(4))
    expect(await cache.get('a')).toEqual(new Uint8Array(4))
    await cache.put('c', new Uint8Array(4))
    expect(readdirSync(dir).sort()).toEqual(['a', 'c'])
    expect(await cache.get('b')).toBeUndefined()
  })

  it('keeps a variant larger than its bound until the next one, and counts what an earlier process wrote', async () => {
    const dir = tempDir()
    writeFileSync(join(dir, 'old'), new Uint8Array(8))
    const cache = createVariantCache(dir, 10)
    await cache.put('big', new Uint8Array(12))
    expect(readdirSync(dir)).toEqual(['big'])
    await cache.put('next', new Uint8Array(2))
    expect(readdirSync(dir)).toEqual(['next'])
  })

  it('removes the oldest of the files an earlier process wrote first', async () => {
    const dir = tempDir()
    writeFileSync(join(dir, 'newer'), new Uint8Array(4))
    writeFileSync(join(dir, 'older'), new Uint8Array(4))
    utimesSync(join(dir, 'newer'), 2000, 2000)
    utimesSync(join(dir, 'older'), 1000, 1000)
    await createVariantCache(dir, 10).put('fresh', new Uint8Array(4))
    expect(readdirSync(dir).sort()).toEqual(['fresh', 'newer'])
  })
})

describe('#439 images: build state and card sources', () => {
  it('warns of a <Picture src> URL in a --static export, which serves no /_img', async () => {
    const root = tempDir()
    mkdirSync(join(root, 'src/routes'), { recursive: true })
    writeFileSync(join(root, 'src/routes/index.tsx'), `import { Picture } from '${IMAGES_PKG}'\nexport const prerender = true\nexport default function Home() { return <Picture src="/files/hero.png" alt="Hero" sizes="50vw" /> }`)
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await build({ root, plugins: [images({ widths: [320], formats: ['webp'] })], static: true })
      expect(warn.mock.calls.flat().join('\n')).toContain('<Picture src="/files/hero.png"> points at /_img, which a --static export does not serve')
      warn.mockClear()
      await build({ root, plugins: [images({ widths: [320], formats: ['webp'] })] })
      expect(warn.mock.calls.flat().join('\n')).not.toContain('points at /_img')
    }
    finally {
      warn.mockRestore()
    }
  })

  it('waits for the card a prerendered page queued in the prerender bundle, and leaves no state behind', async () => {
    const root = tempDir()
    mkdirSync(join(root, 'src/routes'), { recursive: true })
    writeFileSync(join(root, 'src/routes/index.tsx'), `import { shareCard } from '${IMAGES_PKG.replace(/index\.ts$/, 'plugin.ts')}'\nexport const prerender = true\nexport default function Home() { return <img src={shareCard({ title: 'Build phase card' })} alt="" /> }`)
    const manifest = await build({ root, plugins: [images({ widths: [320], formats: ['webp'] })] })
    const html = readFileSync(join(root, 'dist', manifest.routes[0]!.prerendered!['/']!), 'utf8')
    const url = /\/og\/[^"' >]+/.exec(html)?.[0]
    expect(url).toBeDefined()
    expect(existsSync(join(root, 'dist/public', url!))).toBe(true)
    expect(Object.getOwnPropertySymbols(globalThis).some(symbol => symbol.description === 'pru.images.buildState')).toBe(false)
  })

  it('renders a <Picture src> in a prerendered page and a test app through useService, with no key left on globalThis (#442)', async () => {
    const root = tempDir()
    mkdirSync(join(root, 'src/routes'), { recursive: true })
    writeFileSync(join(root, 'src/routes/index.tsx'), `import { Picture } from '${IMAGES_PKG}'\nexport const prerender = true\nexport default function Home() { return <Picture src="/files/hero.png" alt="Hero" /> }`)
    const plugins = [images({ widths: [320], formats: ['webp'] })]
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const manifest = await build({ root, plugins })
      expect(readFileSync(join(root, 'dist', manifest.routes[0]!.prerendered!['/']!), 'utf8')).toContain('/_img?src=%2Ffiles%2Fhero.png&amp;w=320&amp;f=webp 320w')
    }
    finally {
      warn.mockRestore()
    }
    const app = await testApp({ root, plugins })
    expect(await (await app.get('/')).text()).toContain('/_img?src=%2Ffiles%2Fhero.png&amp;w=320&amp;f=webp 320w')
    expect(Object.getOwnPropertySymbols(globalThis).some(symbol => symbol.description?.startsWith('prunelle.images'))).toBe(false)
  })

  it('keeps no `Symbol.for` or `globalThis` state in the images sources (#442)', async () => {
    const dir = join(import.meta.dir, '../../plugin-images/src')
    for (const file of readdirSync(dir).filter(name => /\.tsx?$/.test(name))) {
      const source = readFileSync(join(dir, file), 'utf8')
      expect(source.includes('Symbol.for('), `${file} holds state on globalThis under a Symbol.for key`).toBe(false)
    }
  })

  it('keeps the newest ogsrc-*.svg files up to the cap, with the PNG cached for the ones removed', () => {
    const dir = tempDir()
    for (const [i, stem] of ['a', 'b', 'c', 'd'].entries()) {
      writeFileSync(join(dir, `ogsrc-${stem}.svg`), '<svg/>')
      writeFileSync(join(dir, `og-${stem}.png`), 'png')
      utimesSync(join(dir, `ogsrc-${stem}.svg`), 1000 + i, 1000 + i)
    }
    writeFileSync(join(dir, 'md-x.json'), '{}')
    pruneCardSources(dir, 'ogsrc-d.svg', 3)
    expect(readdirSync(dir).sort()).toEqual(['md-x.json', 'og-b.png', 'og-c.png', 'og-d.png', 'ogsrc-b.svg', 'ogsrc-c.svg', 'ogsrc-d.svg'])
  })
})

describe('#439 runtime images: variants shared between workers', () => {
  it('serves a variant another process wrote after this cache listed its folder', async () => {
    const dir = tempDir()
    const mine = createVariantCache(dir, 100)
    expect(await mine.get('late')).toBeUndefined()
    await createVariantCache(dir, 100).put('late', new Uint8Array([1, 2, 3]))
    expect(await mine.get('late')).toEqual(new Uint8Array([1, 2, 3]))
  })
})

describe('#357 runtime images: <Picture> and /_img', () => {
  const widths = [320, 640]

  async function appWith(options: { remote?: string[] } = {}, page = `import { Picture } from '${IMAGES_PKG}'\nexport default function Home() { return <Picture src="/files/hero.png" alt="Hero" sizes="50vw" /> }`) {
    const root = tempDir()
    mkdirSync(join(root, 'src/routes'), { recursive: true })
    writeFileSync(join(root, 'src/routes/index.tsx'), page)
    const files = createFiles()
    const app = await testApp({ root, plugins: [files, images({ widths, formats: ['avif', 'webp'], ...options })] })
    return { app, files, root }
  }

  it('writes a srcset per format at the declared widths, and an image served from this site as the fallback', async () => {
    const { app } = await appWith()
    const html = await (await app.get('/')).text()
    expect(html).toContain('<source type="image/avif" srcset="/_img?src=%2Ffiles%2Fhero.png&amp;w=320&amp;f=avif 320w, /_img?src=%2Ffiles%2Fhero.png&amp;w=640&amp;f=avif 640w" sizes="50vw">')
    expect(html).toContain('<source type="image/webp" srcset="/_img?src=%2Ffiles%2Fhero.png&amp;w=320&amp;f=webp 320w, /_img?src=%2Ffiles%2Fhero.png&amp;w=640&amp;f=webp 640w" sizes="50vw">')
    expect(html).toContain('src="/_img?src=%2Ffiles%2Fhero.png&amp;w=640&amp;f=webp"')
  })

  it('caps runtime <Picture> fallback width at <= 1280 when larger widths are configured (#386)', async () => {
    const root = tempDir()
    mkdirSync(join(root, 'src/routes'), { recursive: true })
    writeFileSync(join(root, 'src/routes/index.tsx'), `import { Picture } from '${IMAGES_PKG}'\nexport default function Home() { return <Picture src="/files/hero.png" alt="Hero" sizes="100vw" /> }`)
    const app = await testApp({ root, plugins: [createFiles(), images({ widths: [320, 1280, 2560], formats: ['avif', 'webp'] })] })
    const html = await (await app.get('/')).text()
    expect(html).toContain('src="/_img?src=%2Ffiles%2Fhero.png&amp;w=1280&amp;f=webp"')
    expect(html).not.toContain('src="/_img?src=%2Ffiles%2Fhero.png&amp;w=2560&amp;f=webp"')
  })

  it('refuses to render a remote image that is not on the allow list', async () => {
    const { app } = await appWith({ remote: ['https://cms.test/uploads/'] }, `import { Picture } from '${IMAGES_PKG}'\nexport default function Home() { return <Picture src="https://evil.test/a.png" alt="A" /> }`)
    expect((await app.get('/')).status).toBe(500)
  })

  it('refuses a width or a format the app did not declare, and a missing source', async () => {
    const { app } = await appWith()
    expect((await app.get('/_img?src=%2Ffiles%2Fhero.png&w=321&f=webp')).status).toBe(400)
    expect((await app.get('/_img?src=%2Ffiles%2Fhero.png&w=320&f=png')).status).toBe(400)
    expect((await app.get('/_img?w=320&f=webp')).status).toBe(400)
  })

  it('resizes a public upload once, answers 304 to its etag, and makes new variants when the upload is replaced', async () => {
    const { app, files, root } = await appWith()
    await files.put(png(1000, 500), { key: 'hero.png', public: true })
    const first = await app.get('/_img?src=%2Ffiles%2Fhero.png&w=320&f=webp')
    expect(first.status).toBe(200)
    expect(first.headers.get('content-type')).toBe('image/webp')
    expect(widthOf(new Uint8Array(await first.arrayBuffer()))).toBe(320)
    expect(readdirSync(join(root, '.prunelle-cache/images/runtime'))).toHaveLength(1)
    const etag = first.headers.get('etag')!
    expect((await app.fetch('/_img?src=%2Ffiles%2Fhero.png&w=320&f=webp', { headers: { 'if-none-match': etag } })).status).toBe(304)

    await files.put(png(200, 100), { key: 'hero.png', public: true })
    const replaced = await app.get('/_img?src=%2Ffiles%2Fhero.png&w=320&f=webp')
    expect(replaced.headers.get('etag')).not.toBe(etag)
    expect(widthOf(new Uint8Array(await replaced.arrayBuffer()))).toBe(200)
  })

  it('answers 404 for a private upload, a path no plugin serves and an upload that is not an image', async () => {
    const { app, files } = await appWith()
    await files.put(png(100, 100), { key: 'hero.png', public: true })
    await files.put(png(100, 100), { key: 'secret.png', public: false })
    await files.put(new TextEncoder().encode('%PDF-1.4\n'), { key: 'doc.pdf', public: true, allow: ['application/pdf'] })
    expect((await app.get('/_img?src=%2Ffiles%2Fsecret.png&w=320&f=webp')).status).toBe(404)
    // As long as "/files/", so a key read past the wrong prefix would find hero.png.
    expect((await app.get('/_img?src=%2Fother%2Fhero.png&w=320&f=webp')).status).toBe(404)
    expect((await app.get('/_img?src=%2Ffiles%2Fdoc.pdf&w=320&f=webp')).status).toBe(404)
  })

  it('fetches an allowed remote image once, and never one off the list, redirected or not an image', async () => {
    const hits: string[] = []
    const image = png(800, 400)
    using cms = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch(req): Response {
        const url = new URL(req.url)
        const path = url.pathname
        hits.push(path)
        if (path === '/ok/a.png' || path === '/private/a.png')
          return new Response(image, { headers: { 'content-type': 'image/png' } })
        if (path === '/ok/gone.png')
          return new Response(image, { status: 404, headers: { 'content-type': 'image/png' } })
        if (path === '/ok/moved.png')
          return Response.redirect(`${url.origin}/private/a.png`, 302)
        return new Response('<html>', { headers: { 'content-type': 'text/html' } })
      },
    })
    const base = `http://127.0.0.1:${cms.port}`
    const { app } = await appWith({ remote: [`${base}/ok/`] })
    const url = (path: string) => `/_img?src=${encodeURIComponent(`${base}${path}`)}&w=320&f=webp`

    const first = await app.get(url('/ok/a.png'))
    expect(first.status).toBe(200)
    expect(widthOf(new Uint8Array(await first.arrayBuffer()))).toBe(320)
    expect((await app.get(url('/ok/a.png'))).status).toBe(200)
    expect(hits).toEqual(['/ok/a.png'])
    const wider = await app.get(url('/ok/a.png').replace('w=320', 'w=640'))
    expect(widthOf(new Uint8Array(await wider.arrayBuffer()))).toBe(640)
    hits.length = 0

    expect((await app.get(url('/private/a.png'))).status).toBe(404)
    expect(hits).toEqual([])
    expect((await app.get(url('/ok/gone.png'))).status).toBe(502)
    expect((await app.get(url('/ok/moved.png'))).status).toBe(502)
    expect((await app.get(url('/ok/page.html'))).status).toBe(502)
  })

  it('fetches the source once for two widths asked together (#439)', async () => {
    const image = png(800, 400)
    const hits: string[] = []
    let release = (): void => {}
    const gate = new Promise<void>((resolve) => { release = resolve })
    using cms = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req): Promise<Response> {
        hits.push(new URL(req.url).pathname)
        await gate
        return new Response(image, { headers: { 'content-type': 'image/png' } })
      },
    })
    const base = `http://127.0.0.1:${cms.port}`
    const { app } = await appWith({ remote: [`${base}/`] })
    const url = (w: number) => `/_img?src=${encodeURIComponent(`${base}/a.png`)}&w=${w}&f=webp`
    const both = [app.get(url(320)), app.get(url(640))]
    while (hits.length < 1)
      await Bun.sleep(5)
    await Bun.sleep(50)
    release()
    expect((await Promise.all(both)).map(res => res.status)).toEqual([200, 200])
    expect(hits).toEqual(['/a.png'])
  })

  it('answers HEAD to /_img with the headers of the GET and no body (#439)', async () => {
    const { app, files } = await appWith()
    await files.put(png(1000, 500), { key: 'hero.png', public: true })
    const res = await app.fetch('/_img?src=%2Ffiles%2Fhero.png&w=320&f=webp', { method: 'HEAD' })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('image/webp')
    expect(await res.text()).toBe('')
  })

  it('refuses bytes that are not the raster format they are labelled with, whatever the Content-Type says', async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="900" height="900"><rect width="900" height="900" fill="red"/></svg>'
    using cms = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: (): Response => new Response(svg, { headers: { 'content-type': 'image/png' } }),
    })
    const base = `http://127.0.0.1:${cms.port}`
    const { app } = await appWith({ remote: [`${base}/`] })
    expect((await app.get(`/_img?src=${encodeURIComponent(`${base}/a.png`)}&w=320&f=webp`)).status).toBe(502)
  })

  it('serves at most 8 remote encodes at a time and answers 503 to the rest', async () => {
    const image = png(100, 100)
    const hits: string[] = []
    let release = (): void => {}
    const gate = new Promise<void>((resolve) => { release = resolve })
    using cms = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req): Promise<Response> {
        hits.push(new URL(req.url).pathname)
        await gate
        return new Response(image, { headers: { 'content-type': 'image/png' } })
      },
    })
    const base = `http://127.0.0.1:${cms.port}`
    const { app } = await appWith({ remote: [`${base}/`] })
    const requests = Array.from({ length: 12 }, (_, i) => app.get(`/_img?src=${encodeURIComponent(`${base}/${i}.png`)}&w=320&f=webp`))
    while (hits.length < 8)
      await Bun.sleep(5)
    release()
    const statuses = (await Promise.all(requests)).map(res => res.status)
    expect(statuses.filter(status => status === 200)).toHaveLength(8)
    expect(statuses.filter(status => status === 503)).toHaveLength(4)
  })

  it('answers 429 to a client that asks for more than 600 images in a minute', async () => {
    const { app } = await appWith()
    let last = 0
    for (let i = 0; i < 601; i++)
      last = (await app.get('/_img?w=1&f=webp')).status
    expect(last).toBe(429)
  })
})
