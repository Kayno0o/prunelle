import { describe, expect, it } from 'bun:test'
import { connect as connectHttp2 } from 'node:http2'
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { build } from '../src/build/index'
import { createServer } from '../src/server/index'
import { startCompiled } from './helpers/compiled'
import { linkWorkspacePackages, useTempFixtures } from './helpers/fixtures'

const { makeTemp } = useTempFixtures()

// @prunellejs/tailwind is left out: it needs bun-plugin-tailwind and tailwindcss, which the workspace does not install.
// @prunellejs/upgrade is a CLI, not a plugin.
const CONFIG = (dataDir: string): string => `
import { defineConfig } from 'prunelle/config'
import { analytics, custom } from '@prunellejs/analytics'
import { createAuth } from '@prunellejs/auth'
import { sqliteAuthStore } from '@prunellejs/auth/sqlite'
import { content } from '@prunellejs/content'
import { createDb } from '@prunellejs/db'
import { createFiles, diskFiles } from '@prunellejs/files'
import { i18n } from '@prunellejs/i18n'
import { icons } from '@prunellejs/icons/plugin'
import { images } from '@prunellejs/images/plugin'
import { createJobs } from '@prunellejs/jobs'
import { createRooms } from '@prunellejs/live'
import { createMailer } from '@prunellejs/mail'
import { mcp, mcpTool } from '@prunellejs/mcp'
import { openapi } from '@prunellejs/openapi'
import { otel } from '@prunellejs/otel'
import { pwa } from '@prunellejs/pwa'
import { search } from '@prunellejs/search'
import { seo } from '@prunellejs/seo'
import { spa } from '@prunellejs/spa'
import { ui } from '@prunellejs/ui/plugin'

const data = ${JSON.stringify(dataDir)}
const secret = 'compile-all-plugins-secret-0123456789'

export default defineConfig({
  site: 'https://example.com',
  lang: 'en',
  compliance: { legalNotice: false },
  plugins: [
    analytics({ provider: custom({ sendPageview: () => {}, requiresConsent: false }), secret }),
    createAuth({ secret, store: sqliteAuthStore(data + '/auth.db') }),
    content(),
    createDb({ url: data + '/app.db' }),
    createFiles({ store: diskFiles(data + '/files'), secret }),
    i18n({ locales: ['en'], defaultLocale: 'en' }),
    icons({ sets: { demo: { prefix: 'demo', width: 24, height: 24, icons: { arrow: { body: '<path d="M5 12h14"/>' } } } } }),
    images(),
    createJobs({ db: data + '/jobs.db' }),
    createRooms<string>(),
    createMailer({ optional: true }),
    mcp({ token: 'compile-all-plugins-token', tools: { ping: mcpTool({ description: 'Ping.', handler: () => 'pong' }) } }),
    openapi(),
    otel(),
    pwa(),
    search(),
    seo(),
    spa(),
    ui(),
  ],
})
`

describe('every first-party plugin in a compiled binary', () => {
  it('builds with --compile without oxc-parser installed in the app, boots and serves a route', async () => {
    const root = makeTemp('prunelle-compile-all-')
    linkWorkspacePackages(root)
    const runDir = makeTemp('prunelle-compile-all-run-')
    const dataDir = join(runDir, 'data')
    mkdirSync(dataDir, { recursive: true })
    writeFileSync(join(root, 'prunelle.config.ts'), CONFIG(dataDir))
    mkdirSync(join(root, 'src/routes'), { recursive: true })
    writeFileSync(join(root, 'src/routes/index.tsx'), `export default function Home() { return <main><h1>Home</h1></main> }\n`)
    const binPath = join(runDir, 'server-bin')

    await build({ root, compile: binPath })

    expect(readFileSync(join(root, 'dist/server/_entry.js'), 'utf8')).not.toContain('oxc-parser')
    const server = await startCompiled(binPath, runDir)
    try {
      const res = await fetch(`${server.url}/`)
      expect(res.status).toBe(200)
    }
    finally {
      await server.stop()
    }
  }, 120_000)

  it('builds a trimmed AOT binary smaller than JIT by default and supports { aot: false, trim: false } fallback', async () => {
    const root = makeTemp('prunelle-compile-aot-')
    linkWorkspacePackages(root)
    const runDir = makeTemp('prunelle-compile-aot-run-')
    mkdirSync(join(root, 'src/routes'), { recursive: true })
    writeFileSync(join(root, 'prunelle.config.ts'), `import { defineConfig } from 'prunelle/config'\nexport default defineConfig({ lang: 'en', compliance: { legalNotice: false } })\n`)
    writeFileSync(join(root, 'src/routes/index.tsx'), `export function load() { return { ok: true } }\nexport default function Home({ data }: { data: { ok: boolean } }) { return <main><h1>{data.ok ? 'AOT OK' : 'NO'}</h1></main> }\n`)
    writeFileSync(join(root, 'src/routes/about.tsx'), `export const prerender = true\nexport default function About() { return <main><h1>Static About</h1></main> }\n`)
    const aotBin = join(runDir, 'server-aot')
    const jitBin = join(runDir, 'server-jit')

    await build({ root, compile: aotBin, warnings: false })
    await build({ root, compile: { outfile: jitBin, aot: false, trim: false }, warnings: false })

    expect(statSync(aotBin).size).toBeLessThan(statSync(jitBin).size)

    for (const bin of [aotBin, jitBin]) {
      const server = await startCompiled(bin, runDir)
      try {
        const dyn = await fetch(`${server.url}/`)
        expect(dyn.status).toBe(200)
        expect(await dyn.text()).toContain('AOT OK')
        const stat = await fetch(`${server.url}/about`)
        expect(stat.status).toBe(200)
        expect(await stat.text()).toContain('Static About')
      }
      finally {
        await server.stop()
      }
    }
  }, 120_000)

  it('serves HTTP/2 (h2c) alongside HTTP/1.1 when http2: true is configured', async () => {
    const root = makeTemp('prunelle-http2-')
    linkWorkspacePackages(root)
    mkdirSync(join(root, 'src/routes'), { recursive: true })
    writeFileSync(join(root, 'prunelle.config.ts'), `import { defineConfig } from 'prunelle/config'\nexport default defineConfig({ lang: 'en', http2: true, compliance: { legalNotice: false } })\n`)
    writeFileSync(join(root, 'src/routes/index.tsx'), `export default function Home() { return <main><h1>H2 Ready</h1></main> }\n`)
    await build({ root, warnings: false })

    const app = await createServer({ root })
    const server = app.serve(0, '127.0.0.1')
    try {
      const h1 = await fetch(`http://127.0.0.1:${server.port}/`)
      expect(h1.status).toBe(200)
      expect(await h1.text()).toContain('H2 Ready')

      const h2Result = await new Promise<{ status: number, body: string }>((resolve, reject) => {
        const client = connectHttp2(`http://127.0.0.1:${server.port}`)
        client.on('error', reject)
        const req = client.request({ ':path': '/' })
        let status = 0
        let body = ''
        req.on('response', (headers) => {
          status = Number(headers[':status'] ?? 0)
        })
        req.setEncoding('utf8')
        req.on('data', (chunk: string) => {
          body += chunk
        })
        req.on('end', () => {
          client.close()
          resolve({ status, body })
        })
        req.on('error', (err) => {
          client.close()
          reject(err)
        })
        req.end()
      })
      expect(h2Result.status).toBe(200)
      expect(h2Result.body).toContain('H2 Ready')
    }
    finally {
      server.stop(true)
      await app.dispose?.()
    }
  }, 30_000)

  it('blocks code generation from strings by default in AOT binaries and allows opting out with allowEval', async () => {
    const root = makeTemp('prunelle-compile-no-eval-')
    linkWorkspacePackages(root)
    const runDir = makeTemp('prunelle-compile-no-eval-run-')
    mkdirSync(join(root, 'src/routes'), { recursive: true })
    writeFileSync(join(root, 'prunelle.config.ts'), `import { defineConfig } from 'prunelle/config'\nexport default defineConfig({ lang: 'en', compliance: { legalNotice: false } })\n`)
    writeFileSync(join(root, 'src/routes/eval-check.ts'), [
      'export function GET() {',
      '  try {',
      '    const fn = new Function("return 42")',
      '    return new Response(String(fn()))',
      '  }',
      '  catch (err) {',
      '    return new Response(err instanceof Error ? err.name : String(err), { status: 403 })',
      '  }',
      '}',
      '',
    ].join('\n'))
    const strictBin = join(runDir, 'server-strict')
    const allowBin = join(runDir, 'server-allow-eval')

    await build({ root, compile: strictBin, warnings: false })
    await build({ root, compile: { outfile: allowBin, allowEval: true }, warnings: false })

    expect(statSync(strictBin).size).toBeLessThan(statSync(allowBin).size)

    const strictServer = await startCompiled(strictBin, runDir)
    try {
      const res = await fetch(`${strictServer.url}/eval-check`)
      expect(res.status).toBe(403)
      expect(await res.text()).toBe('EvalError')
    }
    finally {
      await strictServer.stop()
    }

    const allowServer = await startCompiled(allowBin, runDir)
    try {
      const res = await fetch(`${allowServer.url}/eval-check`)
      expect(res.status).toBe(200)
      expect(await res.text()).toBe('42')
    }
    finally {
      await allowServer.stop()
    }
  }, 120_000)

  it('registers each plugin bunPlugins only once during AOT --compile and skips tailwind CSS plugin on compile', async () => {
    const root = makeTemp('prunelle-compile-dedup-')
    linkWorkspacePackages(root)
    const runDir = makeTemp('prunelle-compile-dedup-run-')
    mkdirSync(join(root, 'src/routes'), { recursive: true })
    writeFileSync(join(root, 'src/app.css'), 'body { color: #123456; }\n')
    writeFileSync(join(root, 'src/routes/index.tsx'), 'export default function Home() { return <main><h1>Styled</h1></main> }\n')
    writeFileSync(join(root, 'prunelle.config.ts'), `
      import { defineConfig, definePlugin } from 'prunelle/config'
      import { tailwind } from '@prunellejs/tailwind'
      let compileBuildCalls = 0
      const oncePlugin = definePlugin({
        name: 'once-css-check',
        bunPlugins: ({ target }) => target === 'client' ? [] : [{
          name: 'once-virtual',
          setup(b) {
            if (target === 'compile')
              compileBuildCalls++
            b.onResolve({ filter: /^virtual:once$/ }, () => ({ path: 'virtual:once', namespace: 'once' }))
            b.onLoad({ filter: /.*/, namespace: 'once' }, () => {
              if (target === 'compile' && compileBuildCalls > 1)
                throw new Error('bunPlugin registered twice in one Bun.build()')
              return { contents: 'export const ok = true', loader: 'ts' }
            })
          },
        }],
      })
      const mockTwPlugin = {
        name: 'mock-tailwind-defer',
        setup(b: import('bun').PluginBuilder) {
          b.onLoad({ filter: /\\.css$/ }, async (args) => {
            if (args.path.includes('/client/'))
              throw new Error("Can't call .defer() more than once within an onLoad plugin")
            return { contents: await Bun.file(args.path).text(), loader: 'css' as const }
          })
        },
      }
      export default defineConfig({
        lang: 'en',
        compliance: { legalNotice: false },
        plugins: [tailwind({ bunPlugin: mockTwPlugin }), oncePlugin],
      })
    `)
    writeFileSync(join(root, 'src/routes/once.ts'), `
      // @ts-expect-error virtual test module
      import { ok } from 'virtual:once'
      export function GET() { return new Response(ok ? 'once-ok' : 'no') }
    `)
    const binPath = join(runDir, 'server-dedup')

    await build({ root, compile: binPath, warnings: false })
    const server = await startCompiled(binPath, runDir)
    try {
      expect(await (await fetch(`${server.url}/once`)).text()).toBe('once-ok')
      const html = await (await fetch(`${server.url}/`)).text()
      expect(html).toContain('Styled')
    }
    finally {
      await server.stop()
    }
  }, 120_000)

  it('compiles strict TS routes with as-const tuple maps, literal-union island props, narrowed lazy children, and tailwind/icons/seo under AOT', async () => {
    const root = makeTemp('prunelle-compile-strict-aot-')
    linkWorkspacePackages(root)
    const runDir = makeTemp('prunelle-compile-strict-aot-run-')
    mkdirSync(join(root, 'src/routes'), { recursive: true })
    mkdirSync(join(root, 'src/components'), { recursive: true })
    writeFileSync(join(root, 'tsconfig.json'), JSON.stringify({
      compilerOptions: {
        strict: true,
        noUnusedLocals: true,
        noUnusedParameters: true,
        jsx: 'react-jsx',
        jsxImportSource: 'prunelle',
        noEmit: true,
      },
    }))
    writeFileSync(join(root, 'src/app.css'), 'body { color: #222; }\n')
    writeFileSync(join(root, 'prunelle.config.ts'), `
      import { defineConfig } from 'prunelle/config'
      import { icons } from '@prunellejs/icons/plugin'
      import { seo } from '@prunellejs/seo'
      import { tailwind } from '@prunellejs/tailwind'
      const mockTw = { name: 'mock-tw', setup(b: import('bun').PluginBuilder) { b.onLoad({ filter: /\\.css$/ }, async a => ({ contents: await Bun.file(a.path).text(), loader: 'css' as const })) } }
      export default defineConfig({
        site: 'https://example.com',
        lang: 'en',
        compliance: { legalNotice: false },
        plugins: [
          tailwind({ bunPlugin: mockTw }),
          icons({ sets: { demo: { prefix: 'demo', width: 24, height: 24, icons: { star: { body: '<path d="M12 2l3 7h7"/>' } } } } }),
          seo(),
        ],
      })
    `)
    writeFileSync(join(root, 'src/components/Panel.tsx'), `
      import { signal } from 'prunelle'
      export default function Panel(props: { mode: 'page' | 'pane', count: number }) {
        const n = signal(props.count)
        return <button type="button" onClick={() => n.value++}>{props.mode}:{n.value}</button>
      }
    `)
    writeFileSync(join(root, 'src/components/Box.tsx'), `
      export default function Box(props: { children?: unknown }) {
        return <section>{props.children}</section>
      }
    `)
    writeFileSync(join(root, 'src/routes/index.tsx'), `
      import Box from '../components/Box'
      import Panel from '../components/Panel'
      const TABS = ['alpha', 'beta'] as const
      export function load() {
        const item: { title: string } | null = { title: 'Narrowed' }
        const tabs: typeof TABS = TABS
        const rows: { id: number, label: string }[] = [{ id: 1, label: 'One' }, { id: 2, label: 'Two' }]
        return { item, tabs, rows, count: 3 }
      }
      export default function Home({ data }: { data: ReturnType<typeof load> }) {
        return (
          <main>
            <ul>{data.tabs.map((tab, i) => <li key={i}>{tab}</li>)}</ul>
            <ol>{data.rows.slice(0).map(row => <li key={row.id}>{row.id}:{row.label}</li>)}</ol>
            <Panel mode="page" count={data.count} />
            {data.item && <Box><span>{data.item.title}</span></Box>}
          </main>
        )
      }
    `)
    const binPath = join(runDir, 'server-strict-aot')

    await build({ root, compile: binPath, warnings: false })
    const server = await startCompiled(binPath, runDir)
    try {
      const html = (await (await fetch(`${server.url}/`)).text()).replace(/<!--[\s\S]*?-->/g, '')
      expect(html).toContain('<li>alpha</li><li>beta</li>')
      expect(html).toContain('<li>1:One</li><li>2:Two</li>')
      expect(html).toContain('page:3')
      expect(html).toContain('Narrowed')
    }
    finally {
      await server.stop()
    }
  }, 120_000)

  it('supports shared-runtime .aot artifacts, explain callbacks, PGO order round-trip, trim.locales, and rejects invalid option pairs', async () => {
    const root = makeTemp('prunelle-compile-modes-')
    linkWorkspacePackages(root)
    const runDir = makeTemp('prunelle-compile-modes-run-')
    mkdirSync(join(root, 'src/routes'), { recursive: true })
    writeFileSync(join(root, 'prunelle.config.ts'), `import { defineConfig } from 'prunelle/config'\nexport default defineConfig({ lang: 'en', compliance: { legalNotice: false } })\n`)
    writeFileSync(join(root, 'src/routes/index.tsx'), `export default function Home() { return <main><h1>Modes OK</h1></main> }\n`)

    await expect(build({ root, warnings: false, compile: { outfile: join(runDir, 'bad1'), aot: false, runtime: false } })).rejects.toThrow('--shared-runtime')
    await expect(build({ root, warnings: false, compile: { outfile: join(runDir, 'bad2'), runtime: false, trim: true } })).rejects.toThrow('runtime-less .aot')
    await expect(build({ root, warnings: false, compile: { outfile: join(runDir, 'bad3'), aotRecordOrder: true, aotOrder: 'a.order' } })).rejects.toThrow('--pgo-record and --pgo')
    await expect(build({ root, warnings: false, compile: { outfile: join(runDir, 'bad4'), aot: false, explain: 'text' } })).rejects.toThrow('--explain')

    const sharedOut = join(runDir, 'server.aot')
    let explained: readonly string[] = []
    await build({
      root,
      warnings: false,
      compile: {
        outfile: sharedOut,
        runtime: false,
        explain: 'text',
        onExplain(lines) { explained = lines },
      },
    })
    expect(statSync(sharedOut).size).toBeLessThan(15 * 1024 * 1024)
    expect(explained.some(line => line.includes('property accesses'))).toBe(true)

    const sharedProc = Bun.spawn([process.execPath, '--aot-program-file', sharedOut], {
      cwd: runDir,
      env: { ...process.env, PORT: '0', HOST: '127.0.0.1' },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    try {
      const reader = sharedProc.stdout.getReader()
      const dec = new TextDecoder()
      let out = ''
      while (!/http:\/\/\S+/.test(out)) {
        const { done, value } = await reader.read()
        if (done)
          throw new Error(`shared-runtime server exited: ${out}${await new Response(sharedProc.stderr).text()}`)
        out += dec.decode(value)
      }
      reader.releaseLock()
      const url = /http:\/\/\S+/.exec(out)![0]
      const res = await fetch(`${url}/`)
      expect(res.status).toBe(200)
      expect(await res.text()).toContain('Modes OK')
    }
    finally {
      sharedProc.kill()
      await sharedProc.exited
    }

    const recBin = join(runDir, 'server-rec')
    const pgoBin = join(runDir, 'server-pgo')
    const orderFile = join(runDir, 'app.order')
    await build({ root, warnings: false, compile: { outfile: recBin, aotRecordOrder: true } })
    const recProc = Bun.spawn([recBin], {
      cwd: runDir,
      env: { ...process.env, PORT: '0', HOST: '127.0.0.1', BUN_AOT_ORDER_OUT: orderFile },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    try {
      const reader = recProc.stdout.getReader()
      const dec = new TextDecoder()
      let out = ''
      while (!/http:\/\/\S+/.test(out)) {
        const { done, value } = await reader.read()
        if (done)
          throw new Error(`pgo-record server exited: ${out}${await new Response(recProc.stderr).text()}`)
        out += dec.decode(value)
      }
      reader.releaseLock()
      const url = /http:\/\/\S+/.exec(out)![0]
      expect((await fetch(`${url}/`)).status).toBe(200)
    }
    finally {
      recProc.kill('SIGTERM')
      await recProc.exited
    }
    expect(statSync(orderFile).size).toBeGreaterThan(0)

    await build({ root, warnings: false, compile: { outfile: pgoBin, aotOrder: orderFile, trim: { locales: ['en'] } } })
    const pgoServer = await startCompiled(pgoBin, runDir)
    try {
      const res = await fetch(`${pgoServer.url}/`)
      expect(res.status).toBe(200)
      expect(await res.text()).toContain('Modes OK')
    }
    finally {
      await pgoServer.stop()
    }
  }, 120_000)

  it('rejects http3: true without tls and serves TLS + HTTP/3 when tls is configured', async () => {
    const root = makeTemp('prunelle-http3-')
    linkWorkspacePackages(root)
    mkdirSync(join(root, 'src/routes'), { recursive: true })
    writeFileSync(join(root, 'prunelle.config.ts'), `import { defineConfig } from 'prunelle/config'\nexport default defineConfig({ lang: 'en', http3: true, compliance: { legalNotice: false } })\n`)
    writeFileSync(join(root, 'src/routes/index.tsx'), `export default function Home() { return <main><h1>H3 Ready</h1></main> }\n`)
    await build({ root, warnings: false })

    const appNoTls = await createServer({ root })
    try {
      expect(() => appNoTls.serve(0, '127.0.0.1')).toThrow(/^prunelle: http3: true requires tls/)
    }
    finally {
      await appNoTls.dispose?.()
    }

    // Self-signed ECDSA P-256 test-only cert for 127.0.0.1 (no external `openssl` binary required in Alpine CI).
    const key = [
      '-----BEGIN PRIVATE KEY-----',
      'MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgga4PGQp41uAyvQqT',
      'mxLSEJ5reLkjtovT2G1LrylPOCKhRANCAASIOmvBPrFhs81558AZU1YxcT11g0M9',
      'XjcNDt48AWwM1sCGqPbj31eGPt/W8vQmefhRFIQCYndlK/KoF0PnLBiu',
      '-----END PRIVATE KEY-----',
    ].join('\n')
    const cert = [
      '-----BEGIN CERTIFICATE-----',
      'MIIBXjCCAQSgAwIBAgIUN1JHBz9V7COz0JW+jxncJIeVJmIwCgYIKoZIzj0EAwIw',
      'FDESMBAGA1UEAwwJMTI3LjAuMC4xMCAXDTI2MTIyNzE4MDQxM1oYDzIwNTYxMjE5',
      'MTgwNDEzWjAUMRIwEAYDVQQDDAkxMjcuMC4wLjEwWTATBgcqhkjOPQIBBggqhkjO',
      'PQMBBwNCAASIOmvBPrFhs81558AZU1YxcT11g0M9XjcNDt48AWwM1sCGqPbj31eG',
      'Pt/W8vQmefhRFIQCYndlK/KoF0PnLBiuozIwMDAdBgNVHQ4EFgQUgosaTWHWRsbB',
      'dR9lE5GGyIebqNwwDwYDVR0TAQH/BAUwAwEB/zAKBggqhkjOPQQDAgNIADBFAiEA',
      'xpO/nHARmCASwsctE8pmjP2Xt/zYzx3DIlOT+ezMIiMCIGN5XYxGVHpDXQAZsHRv',
      'UFnrqH3il2KFbJa+CybwKw5k',
      '-----END CERTIFICATE-----',
    ].join('\n')

    const appTls = await createServer({ root })
    const server = appTls.serve(0, '127.0.0.1', { tls: { key, cert }, http3: true })
    try {
      expect(server.url.protocol).toBe('https:')
      const res = await fetch(`https://127.0.0.1:${server.port}/`, { tls: { rejectUnauthorized: false } })
      expect(res.status).toBe(200)
      expect(await res.text()).toContain('H3 Ready')
    }
    finally {
      server.stop(true)
      await appTls.dispose?.()
    }
  }, 30_000)
})
