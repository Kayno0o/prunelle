import { afterAll, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { seo } from '../../plugin-seo/src/index'
import { testApp } from '../src/test/index'

const tempDirs: string[] = []
afterAll(() => {
  for (const d of tempDirs)
    rmSync(d, { recursive: true, force: true })
})

describe('@prunellejs/seo on a 4xx page (#438)', () => {
  it('leaves the canonical link off a status page, and on the pages that answer 200', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'prunelle-seo-body-'))
    tempDirs.push(dir)
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    writeFileSync(join(dir, 'src/routes/index.tsx'), 'export default function Home() { return <h1>Hi</h1> }\n')
    writeFileSync(join(dir, 'src/routes/_404.tsx'), 'export default function Gone() { return <h1>Gone</h1> }\n')
    writeFileSync(join(dir, 'src/routes/post.tsx'), 'import { notFound } from \'prunelle/server\'\nexport function load() { return notFound() }\nexport default function Post() { return <h1>Post</h1> }\n')

    const app = await testApp({ root: dir, plugins: [seo({ site: 'https://example.test' })], dev: false, nodeEnv: 'test' })
    try {
      expect(await (await app.get('/')).text()).toContain('<link rel="canonical" href="https://example.test/">')
      for (const path of ['/missing', '/post']) {
        const res = await app.get(path)
        expect(res.status).toBe(404)
        const html = await res.text()
        expect(html).toContain('<h1>Gone</h1>')
        expect(html).not.toContain('rel="canonical"')
      }
    }
    finally {
      await app.app.dispose?.()
    }
  })

  it('leaves the canonical link off a page that sets its own 4xx status (#552)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'prunelle-seo-status-'))
    tempDirs.push(dir)
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    writeFileSync(join(dir, 'src/routes/gone.tsx'), 'import type { RequestContext } from \'prunelle/server\'\nexport function load(ctx: RequestContext) { ctx.status(410); return {} }\nexport default function Gone() { return <h1>Gone</h1> }\n')

    const app = await testApp({ root: dir, plugins: [seo({ site: 'https://example.test' })], dev: false, nodeEnv: 'test' })
    try {
      const res = await app.get('/gone')
      expect(res.status).toBe(410)
      expect(await res.text()).not.toContain('rel="canonical"')
    }
    finally {
      await app.app.dispose?.()
    }
  })
})
