import { describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { seo } from '../../plugin-seo/src/index'
import { build } from '../src/build/index'
import { testApp } from '../src/test/index'
import { useTempFixtures } from './helpers/fixtures'

const { makeTemp } = useTempFixtures()

function makeApp(prefix: string): string {
  const dir = makeTemp(prefix)
  mkdirSync(join(dir, 'src/routes'), { recursive: true })
  writeFileSync(join(dir, 'src/routes/index.tsx'), 'export default function Home() { return <h1>Home</h1> }\n')
  return dir
}

describe('@prunellejs/seo robots.txt (#465)', () => {
  it('writes a robots.txt that allows every crawler and names the sitemap', async () => {
    const dir = makeApp('prunelle-seo-robots-')
    const manifest = await build({ root: dir, site: 'https://example.test', plugins: [seo({ name: 'Demo' })] })
    expect(manifest.publicFiles).toContain('robots.txt')
    expect(readFileSync(join(dir, 'dist/public/robots.txt'), 'utf8')).toBe('User-agent: *\nAllow: /\n\nSitemap: https://example.test/sitemap.xml\n')
  })

  it('keeps the app\'s own public/robots.txt', async () => {
    const dir = makeApp('prunelle-seo-robots-own-')
    mkdirSync(join(dir, 'public'))
    writeFileSync(join(dir, 'public/robots.txt'), 'User-agent: *\nDisallow: /private\n')
    await build({ root: dir, site: 'https://example.test', plugins: [seo({ name: 'Demo' })] })
    expect(readFileSync(join(dir, 'dist/public/robots.txt'), 'utf8')).toBe('User-agent: *\nDisallow: /private\n')
  })

  for (const prerender of [false, true]) {
    it(`leaves /robots.txt to the app's route (prerender ${prerender})`, async () => {
      const dir = makeApp(`prunelle-seo-robots-route-${prerender}-`)
      writeFileSync(join(dir, 'src/routes/robots.txt.ts'), `
        export const prerender = ${prerender}
        export function GET() { return new Response('from the route', { headers: { 'content-type': 'text/plain' } }) }
      `)
      await using app = await testApp({ root: dir, site: 'https://example.test', plugins: [seo({ name: 'Demo' })] })
      expect(await (await app.get('/robots.txt')).text()).toBe('from the route')
    })
  }

  it('writes no robots.txt when the sitemap is off', async () => {
    const dir = makeApp('prunelle-seo-robots-nositemap-')
    await build({ root: dir, site: 'https://example.test', plugins: [seo({ name: 'Demo', sitemap: false })] })
    expect(existsSync(join(dir, 'dist/public/robots.txt'))).toBe(false)
  })

  it('writes no robots.txt when the app sets no site', async () => {
    const dir = makeApp('prunelle-seo-robots-nosite-')
    await build({ root: dir, plugins: [seo({ name: 'Demo' })] })
    expect(existsSync(join(dir, 'dist/public/robots.txt'))).toBe(false)
  })
})
