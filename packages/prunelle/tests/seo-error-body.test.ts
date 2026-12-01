import { afterAll, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { seo } from '../../plugin-seo/src/index'
import { definePlugin } from '../src/plugins/index'
import { testApp } from '../src/test/index'

const tempDirs: string[] = []
afterAll(() => {
  for (const d of tempDirs)
    rmSync(d, { recursive: true, force: true })
})

describe('@prunellejs/seo on a 4xx page (#321)', () => {
  it('hands back a readable body when the page carries no canonical link to strip', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'prunelle-seo-body-'))
    tempDirs.push(dir)
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    writeFileSync(join(dir, 'src/routes/index.tsx'), 'export default function Home() { return <h1>Hi</h1> }\n')

    // Runs inside seo's middleware and swaps the page for an error page without the canonical link seo injected.
    const swapper = definePlugin({
      name: 'test-swapper',
      after: ['@prunellejs/seo'],
      server(api) {
        api.use(async (_ctx, next) => {
          await next()
          return new Response('<!doctype html><title>gone</title><h1>Gone</h1>', { status: 410, headers: { 'content-type': 'text/html; charset=utf-8' } })
        }, { scope: 'dynamic' })
      },
    })
    const app = await testApp({ root: dir, plugins: [seo({ site: 'https://example.test' }), swapper], dev: false, nodeEnv: 'test' })
    try {
      const res = await app.get('/')
      expect(res.status).toBe(410)
      expect(await res.text()).toContain('<h1>Gone</h1>')
    }
    finally {
      await app.app.dispose?.()
    }
  })
})
