import { afterAll, describe, expect, it, spyOn } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build } from '../src/build/index'
import { assertKnownConfigKeys } from '../src/plugins/config'
import { createServer } from '../src/server/index'

const dirs: string[] = []
afterAll(() => {
  for (const dir of dirs)
    rmSync(dir, { recursive: true, force: true })
  delete process.env.PUBLIC_SITE_NAME
})

function makeApp(config: string, islandReadsEnv: boolean): string {
  const dir = mkdtempSync(join(tmpdir(), 'prunelle-public-env-'))
  dirs.push(dir)
  mkdirSync(join(dir, 'src/routes'), { recursive: true })
  writeFileSync(join(dir, 'prunelle.config.ts'), config)
  writeFileSync(join(dir, 'src/routes/index.tsx'), `
    import { Widget } from '../widget'
    export default function Home() { return <main><title>Home</title><Widget /></main> }
  `)
  writeFileSync(join(dir, 'src/routes/about.tsx'), `export default function About() { return <main><title>About</title><p>No JS here</p></main> }`)
  writeFileSync(join(dir, 'src/widget.tsx'), `
    import { signal } from 'prunelle'
    const count = signal(0)
    export function Widget() { return <button onClick={() => { count.value++ }}>{${islandReadsEnv ? 'process.env.PUBLIC_SITE_NAME' : '\'plain\''}}:{count.value}</button> }
  `)
  return dir
}

const clientJs = (dir: string): string => {
  const files = readdirSync(join(dir, 'dist/client')).filter(f => f.endsWith('.js') && f !== 'env.js')
  return files.map(f => readFileSync(join(dir, 'dist/client', f), 'utf8')).join('\n')
}

describe('a declared public variable is read at server start (#484)', () => {
  it('serves the value of the running server, not the build, and keeps a page with no island at 0 B of JS', async () => {
    const dir = makeApp(`export default { publicEnv: ['PUBLIC_SITE_NAME'] }`, true)
    process.env.PUBLIC_SITE_NAME = 'built-value'
    await build({ root: dir })
    expect(clientJs(dir)).not.toContain('built-value')

    process.env.PUBLIC_SITE_NAME = 'started-value'
    const app = await createServer({ root: dir })
    const server = app.serve(0, '127.0.0.1')
    try {
      const origin = `http://127.0.0.1:${server.port}`
      const env = await fetch(`${origin}/_pru/env.js`)
      expect(env.status).toBe(200)
      expect(env.headers.get('content-type')).toContain('text/javascript')
      expect(env.headers.get('cache-control')).toBe('no-cache')
      const text = await env.text()
      expect(text).toContain('started-value')
      expect(text).not.toContain('built-value')

      const home = await fetch(origin)
      const html = await home.text()
      expect(home.headers.get('content-security-policy')!.split(';').find(d => d.trim().startsWith('script-src'))).not.toContain('unsafe-inline')
      // The server renders the island with the same value the browser will read.
      expect(html).toContain('started-value')
      const entry = [...html.matchAll(/\/_pru\/[\w-]+\.js/g)].map(m => m[0])
      expect(entry.length).toBeGreaterThan(0)
      const entries = await Promise.all(entry.map(async url => (await fetch(origin + url)).text()))
      expect(entries.join('\n')).toContain('/_pru/env.js')

      const about = await (await fetch(`${origin}/about`)).text()
      expect(about).not.toContain('src=')
    }
    finally {
      server.stop(true)
      await app.dispose?.()
    }
  })

  it('leaves the client untouched when no island reads a declared variable', async () => {
    const dir = makeApp(`export default { publicEnv: ['PUBLIC_SITE_NAME'] }`, false)
    await build({ root: dir })
    expect(clientJs(dir)).not.toContain('__pruEnv')
    expect(existsSync(join(dir, 'dist/client/env.js'))).toBe(false)
  })

  it('exports build-time values with a warning under --static', async () => {
    const dir = makeApp(`export default { publicEnv: ['PUBLIC_SITE_NAME'] }`, true)
    process.env.PUBLIC_SITE_NAME = 'export-time'
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await build({ root: dir, static: true })
      const warned = warn.mock.calls.map(c => String(c[0])).join('\n')
      expect(warned).toContain('--static')
      expect(warned).toContain('PUBLIC_SITE_NAME')
    }
    finally {
      warn.mockRestore()
    }
    expect(readFileSync(join(dir, 'dist/_pru/env.js'), 'utf8')).toContain('export-time')
  })

  it('refuses a declared name without the PUBLIC_ prefix', () => {
    expect(() => assertKnownConfigKeys({ publicEnv: ['SITE_NAME'] })).toThrow('prunelle: publicEnv in prunelle.config.ts lists "SITE_NAME"')
  })
})
