import { afterAll, describe, expect, it, spyOn } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build } from '../src/build/index'
import { devServer } from '../src/dev/index'
import { handleOpenEditorRequest } from '../src/dev/open-editor'
import { makeDevReloadAssets } from '../src/dev/reload'
import { frameLocation, devErrorView } from '../src/server/dev-error'
import { createErrorNotifier } from '../src/server/errors'
import { createServer, definePlugin } from '../src/server/index'
import { testApp } from '../src/test/index'

const PRUNELLE_PKG_DIR = join(import.meta.dir, '..')
const tempDirs: string[] = []
function appWith(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'prunelle-unhandled-'))
  tempDirs.push(dir)
  mkdirSync(join(dir, 'node_modules/@prunellejs'), { recursive: true })
  symlinkSync(PRUNELLE_PKG_DIR, join(dir, 'node_modules/prunelle'), 'dir')
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(join(dir, file, '..'), { recursive: true })
    writeFileSync(join(dir, file), text)
  }
  return dir
}

afterAll(() => {
  for (const d of tempDirs)
    rmSync(d, { recursive: true, force: true })
})

const routes = {
  'src/routes/boom.tsx': `export default function Boom() { throw new Error('prunelle: page exploded') }`,
  'src/routes/api/boom.ts': `export function GET(): Response { throw new Error('api exploded') }`,
}

describe('unhandled runtime errors (#3607)', () => {
  it('testApp records them in app.errors, even without dev', async () => {
    const t = await testApp({ root: appWith(routes) })
    const quiet = spyOn(console, 'error').mockImplementation(() => {})
    try {
      const res = await t.get('/api/boom', { accept: 'application/json' })
      expect(res.status).toBe(500)
      expect(await res.json()).toEqual({ ok: false, status: 500, error: 'Internal Server Error' })
      await t.get('/boom')
      expect(t.errors).toEqual(['route GET /api/boom: api exploded', 'route GET /boom: prunelle: page exploded'])
      expect(quiet).not.toHaveBeenCalled()
    }
    finally {
      quiet.mockRestore()
    }
  })

  it('dev: true logs them and shows the message and stack in the response', async () => {
    const t = await testApp({ root: appWith(routes), dev: true })
    const log = spyOn(console, 'error').mockImplementation(() => {})
    try {
      const json = await t.get('/api/boom', { accept: 'application/json' })
      const body = await json.json() as { ok: boolean, status: number, error: string, stack: string }
      expect(json.status).toBe(500)
      expect(body).toMatchObject({ ok: false, status: 500, error: 'api exploded' })
      expect(body.stack).toContain('api exploded')

      const page = await t.get('/boom')
      expect(page.status).toBe(500)
      expect(page.headers.get('content-type')).toContain('text/plain')
      expect(await page.text()).toContain('prunelle: page exploded')

      expect(log).toHaveBeenCalledTimes(2)
      expect(String(log.mock.calls[0]![0])).toContain('GET /api/boom')
      expect(t.errors).toHaveLength(2)
    }
    finally {
      log.mockRestore()
    }
  })

  it('dev: true stays quiet when an onError hook is configured', async () => {
    const dir = appWith({
      ...routes,
      'prunelle.config.ts': `import { defineConfig } from 'prunelle/config'\nexport default defineConfig({ onError: () => {} })`,
    })
    const t = await testApp({ root: dir, dev: true })
    const log = spyOn(console, 'error').mockImplementation(() => {})
    try {
      await t.get('/api/boom')
      expect(log).not.toHaveBeenCalled()
      expect(t.errors).toHaveLength(1)
    }
    finally {
      log.mockRestore()
    }
  })

  it('prunelle dev answers a build error with JSON when the request asks for it', async () => {
    const dir = appWith({ 'src/routes/index.tsx': `export default function Home() { return <h1>ok</h1> }` })
    const srv = await devServer({ root: dir, port: 0 })
    const log = spyOn(console, 'error').mockImplementation(() => {})
    try {
      writeFileSync(join(dir, 'src/routes/index.tsx'), `export default function Home( { return <h1>broken</h1> }`)
      await srv.rebuild()
      const json = await fetch(`${srv.url}/`, { headers: { accept: 'application/json' } })
      expect(json.status).toBe(500)
      const body = await json.json() as { ok: boolean, status: number, error: string }
      expect(body).toMatchObject({ ok: false, status: 500 })
      expect(body.error.length).toBeGreaterThan(0)

      const text = await fetch(`${srv.url}/`, { headers: { accept: 'text/plain' } })
      expect(text.headers.get('content-type')).toContain('text/plain')
      expect(await text.text()).toMatch(/^prunelle compiler: syntax error: [^\n]+\n  at \S*src\/routes\/index.tsx:1\n[\s\S]+\(\d+ prunelle frames hidden\)$/)

      const html = await fetch(`${srv.url}/`, { headers: { accept: 'text/html' } })
      expect(html.headers.get('content-type')).toContain('text/html')
    }
    finally {
      log.mockRestore()
      srv.stop()
    }
  })

  it('prunelle dev answers a throwing route with its message in JSON', async () => {
    const dir = appWith(routes)
    const srv = await devServer({ root: dir, port: 0 })
    const log = spyOn(console, 'error').mockImplementation(() => {})
    try {
      const res = await fetch(`${srv.url}/api/boom`, { headers: { accept: 'application/json' } })
      expect(res.status).toBe(500)
      expect(await res.json()).toMatchObject({ error: 'api exploded' })
    }
    finally {
      log.mockRestore()
      srv.stop()
    }
  })
})

// Each throw sits a few lines down, below a multi-line JSX root, so a shifted line shows.
const traced = {
  'src/routes/api/boom.ts': `export function GET(): Response {\n  const reason = 'api exploded'\n  throw new Error(reason)\n}\n`,
  'src/components/Badge.tsx': `export function Badge() {\n  const icon = (\n    <i>\n      x\n    </i>\n  )\n  if (icon)\n    throw new Error('badge exploded')\n  return <span>{icon}</span>\n}\n`,
  'src/routes/list.tsx': `function check(i: number): number {\n  if (i > 1)\n    throw new Error('list exploded')\n  return i\n}\n\nexport default function List() {\n  return (\n    <ul>\n      <li>first</li>\n      {[1, 2].map(i => <li>{check(i)}</li>)}\n    </ul>\n  )\n}\n`,
  'src/routes/index.tsx': `import { Badge } from '../components/Badge'\n\nexport default function Page() {\n  const items = [1, 2]\n  return (\n    <main>\n      <h1>Title</h1>\n      {items.map(i => <p>{i}</p>)}\n      <Badge />\n    </main>\n  )\n}\n`,
}

const tracedPaths = ['/api/boom', '/', '/list']

function expectSourceLines([route, page, list]: string[]): void {
  expect(route).toContain('/src/routes/api/boom.ts:3:')
  expect(page).toContain('/src/components/Badge.tsx:8:')
  expect(page).toContain('/src/routes/index.tsx:9:')
  expect(list).toContain('/src/routes/list.tsx:3:')
  expect(list).toContain('/src/routes/list.tsx:11:')
}

describe('stack traces name the source line (#3666)', () => {
  it('testApp', async () => {
    const t = await testApp({ root: appWith(traced), dev: true })
    const log = spyOn(console, 'error').mockImplementation(() => {})
    try {
      const stacks: string[] = []
      for (const path of tracedPaths)
        stacks.push((await (await t.get(path, { accept: 'application/json' })).json() as { stack: string }).stack)
      expectSourceLines(stacks)
    }
    finally {
      log.mockRestore()
    }
  })

  it('prunelle dev', async () => {
    const srv = await devServer({ root: appWith(traced), port: 0 })
    const log = spyOn(console, 'error').mockImplementation(() => {})
    try {
      const stacks: string[] = []
      for (const path of tracedPaths)
        stacks.push((await (await fetch(`${srv.url}${path}`, { headers: { accept: 'application/json' } })).json() as { stack: string }).stack)
      expectSourceLines(stacks)
    }
    finally {
      log.mockRestore()
      srv.stop()
    }
  })

  it('a built app under prunelle start', async () => {
    const dir = appWith(traced)
    await build({ root: dir })
    const stacks: string[] = []
    const app = await createServer({ root: dir, errorSink: info => stacks.push((info.error as Error).stack ?? '') })
    const quiet = spyOn(console, 'error').mockImplementation(() => {})
    try {
      for (const path of tracedPaths)
        await app.handle(new Request(`http://localhost${path}`))
      expect(stacks.length).toBe(3)
      expectSourceLines(stacks)
    }
    finally {
      quiet.mockRestore()
      await app.dispose?.()
    }
  })
})

describe('production stderr logging when no onError is set (#30)', () => {
  it('logs route, load, action, plugin route, and streamed Suspense errors with method, path and stack', async () => {
    const dir = appWith({
      'src/actions/fail.ts': `import { action } from 'prunelle/server'\nexport const failAction = action(async () => { throw new Error('action exploded') })\n`,
      'src/routes/index.tsx': `import { failAction } from '../actions/fail'\nexport default function Home() { return <form action={failAction} method="post"><button type="submit">go</button></form> }\n`,
      'src/routes/boom.tsx': `export default function Boom() { throw new Error('route exploded') }\n`,
      'src/routes/load-boom.tsx': `export function load() { throw new Error('load exploded') }\nexport default function LoadBoom() { return <p>ok</p> }\n`,
      'src/routes/stream-boom.tsx': `import { Suspense } from 'prunelle'\nasync function Broken(): Promise<string> { throw new Error('suspense exploded') }\nexport default function StreamBoom() { return <main><Suspense fallback={<p>wait</p>}><Broken /></Suspense></main> }\n`,
    })
    const plugin = definePlugin({
      name: 'boom-plugin',
      server(api) {
        api.route('GET', '/plugin-boom', () => {
          throw new Error('plugin exploded')
        })
      },
    })
    const manifest = await build({ root: dir, plugins: [plugin] })
    const actionUrl = manifest.actions[0]!.url
    const app = await createServer({ root: dir, plugins: [plugin] })
    const log = spyOn(console, 'error').mockImplementation(() => {})
    try {
      const routeRes = await app.handle(new Request('http://localhost/boom'))
      expect(routeRes.status).toBe(500)

      const loadRes = await app.handle(new Request('http://localhost/load-boom'))
      expect(loadRes.status).toBe(500)

      const actionRes = await app.handle(new Request(`http://localhost${actionUrl}`, {
        method: 'POST',
        headers: { origin: 'http://localhost', accept: 'application/json' },
      }))
      expect(actionRes.status).toBe(500)

      const pluginRes = await app.handle(new Request('http://localhost/plugin-boom'))
      expect(pluginRes.status).toBe(500)

      const streamRes = await app.handle(new Request('http://localhost/stream-boom'))
      await streamRes.text()

      expect(log).toHaveBeenCalledTimes(5)
      const entries = log.mock.calls.map(([msg, err]) => ({
        msg: String(msg),
        stack: err instanceof Error ? err.stack ?? '' : String(err),
      }))
      expect(entries[0]!.msg).toContain('route GET /boom')
      expect(entries[0]!.stack).toContain('route exploded')
      expect(entries[1]!.msg).toContain('route GET /load-boom')
      expect(entries[1]!.stack).toContain('load exploded')
      expect(entries[2]!.msg).toContain(`action POST ${actionUrl}`)
      expect(entries[2]!.stack).toContain('action exploded')
      expect(entries[3]!.msg).toContain('plugin GET /plugin-boom')
      expect(entries[3]!.stack).toContain('plugin exploded')
      expect(entries[4]!.msg).toContain('route GET /stream-boom')
      expect(entries[4]!.stack).toContain('suspense exploded')
    }
    finally {
      log.mockRestore()
      await app.dispose?.()
    }
  })

  it('delivers every error to a configured onError hook without doubling it on stderr', async () => {
    const dir = appWith({
      'src/routes/boom.tsx': `export default function Boom() { throw new Error('handled exploded') }\n`,
    })
    await build({ root: dir })
    const seen: string[] = []
    const app = await createServer({
      root: dir,
      onError: ({ error, request, source }) => {
        seen.push(`${source} ${request.method} ${new URL(request.url).pathname}: ${(error as Error).message}`)
      },
    })
    const log = spyOn(console, 'error').mockImplementation(() => {})
    try {
      const res = await app.handle(new Request('http://localhost/boom'))
      expect(res.status).toBe(500)
      expect(seen).toEqual(['route GET /boom: handled exploded'])
      expect(log).not.toHaveBeenCalled()
    }
    finally {
      log.mockRestore()
      await app.dispose?.()
    }
  })
})

describe('#494 prunelle dev shows a build error and a page that throws on one page, with the code frame of the app\'s file and prunelle\'s frames folded', () => {
  it('a page that throws and a build error get the same page and terminal form, and JSON still gets the whole stack', async () => {
    const dir = realpathSync(appWith({ 'src/routes/index.tsx': 'export default function Home() {\n  const items: string[] = []\n  return <p>{items[0]!.toUpperCase()}</p>\n}\n' }))
    const srv = await devServer({ root: dir, port: 0 })
    const log = spyOn(console, 'error').mockImplementation(() => {})
    const shown = (html: string): string => html.slice(0, html.indexOf('<details>'))
    try {
      const thrownRes = await fetch(`${srv.url}/`, { headers: { accept: 'text/html' } })
      const thrown = await thrownRes.text()
      // The browser runs the page's <style> and the reload script only when the CSP names their hashes.
      const style = /<style>([^<]*)<\/style>/.exec(thrown)![1]!
      expect(thrownRes.headers.get('content-security-policy')).toBe(`default-src 'self'; script-src 'self' ${makeDevReloadAssets('/_pru').hash}; style-src 'sha256-${new Bun.CryptoHasher('sha256').update(style).digest('base64')}'`)
      expect(thrown).toContain('<h1>Error in GET /</h1><p class="msg">TypeError: undefined is not an object (evaluating &#x27;items[0].toUpperCase&#x27;)</p>')
      expect(thrown).toContain(`<button type="button" data-pru-open data-pru-src="${dir}/src/routes/index.tsx:3:`)
      // Bun's column counts in the compiled module, past the end of this line, so the whole line is underlined.
      expect(thrown).toContain('<pre class="frame">  2 |   const items: string[] = []\n  3 |   return &lt;p&gt;{items[0]!.toUpperCase()}&lt;/p&gt;\n    |   ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^\n  4 | }</pre>')
      expect(thrown).toMatch(/<details><summary>\d+ prunelle frames<\/summary><pre>at renderPage \(/)
      expect(shown(thrown)).not.toContain('routing.ts')
      const thrownLog = String(log.mock.calls[0]![0])
      expect(thrownLog).toStartWith('prunelle: unhandled error in route GET /')
      expect(thrownLog).toContain('  3 |   return <p>{items[0]!.toUpperCase()}</p>\n')
      expect(thrownLog).toMatch(/\(\d+ prunelle frames hidden\)$/)
      expect(thrownLog).not.toContain('routing.ts')
      const json = await (await fetch(`${srv.url}/`, { headers: { accept: 'application/json' } })).json() as { error: string, stack: string }
      expect(json.error).toBe('undefined is not an object (evaluating \'items[0].toUpperCase\')')
      expect(json.stack).toContain('routing.ts')

      writeFileSync(join(dir, 'src/routes/index.tsx'), 'export default function Home( {\n  return <p>x</p>\n}\n')
      await srv.rebuild()
      const broken = await (await fetch(`${srv.url}/`, { headers: { accept: 'text/html' } })).text()
      expect(broken).toContain('<h1>Build failed</h1><p class="msg">prunelle compiler: syntax error: Expected `:` but found `&lt;`</p>')
      expect(broken).toContain(`<button type="button" data-pru-open data-pru-src="${dir}/src/routes/index.tsx:2:10">Open in editor</button>`)
      expect(broken).toContain('<pre class="frame">  1 | export default function Home( {\n  2 |   return &lt;p&gt;x&lt;/p&gt;\n    |          ^\n')
      expect(broken).toMatch(/<details><summary>\d+ prunelle frames<\/summary><pre>at parseTsx \(/)
      expect(shown(broken)).not.toContain('analyze.ts')
      const brokenLog = String(log.mock.calls.at(-1)![0])
      expect(brokenLog).toStartWith('[prunelle dev] build error:\nprunelle compiler: syntax error: Expected `:` but found `<`\n')
      expect(brokenLog).toMatch(/\(\d+ prunelle frames hidden\)$/)
      expect(brokenLog).not.toContain('analyze.ts')
    }
    finally {
      log.mockRestore()
      srv.stop()
    }
  })

  it('the page\'s editor button names the app\'s line, not a dependency\'s, as /_pru/open-editor opens it, on a plain click', async () => {
    const dir = realpathSync(appWith({
      'node_modules/explode/package.json': '{ "name": "explode", "type": "module", "main": "index.js" }',
      'node_modules/explode/index.js': 'export function explode() {\n  throw new Error(\'boom\')\n}\n',
      'src/routes/index.tsx': 'import { explode } from \'explode\'\nexport default function Home() {\n  explode()\n  return <p>never</p>\n}\n',
    }))
    const srv = await devServer({ root: dir, port: 0 })
    const quiet = spyOn(console, 'error').mockImplementation(() => {})
    try {
      const page = await (await fetch(`${srv.url}/`, { headers: { accept: 'text/html' } })).text()
      const src = /data-pru-open data-pru-src="([^"]+)"/.exec(page)![1]!
      expect(page).toContain('<pre class="frame">  2 | export default function Home() {\n  3 |   explode()\n    |   ^\n  4 |   return &lt;p&gt;never&lt;/p&gt;</pre>')
      const spawned: string[][] = []
      const opened = await handleOpenEditorRequest(
        new Request('http://localhost/_pru/open-editor', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ src }) }),
        dir,
        { env: { PRUNELLE_EDITOR: 'zed' }, spawn: cmd => spawned.push(cmd) },
      )
      expect(opened.status).toBe(200)
      expect(spawned).toEqual([['zed', src]])
      expect(src).toStartWith(`${dir}/src/routes/index.tsx:3:`)
      expect(page).toContain(`<pre class="stack">at explode (${dir}/node_modules/explode/index.js:2:`)
      expect(page).toContain('.closest(e.altKey?\'[data-pru-src]\':\'[data-pru-open]\')')
      // A refusal (no editor set, a file outside the app) shows on the button instead of nothing happening.
      expect(page).toContain('if(!r.ok&&t.tagName===\'BUTTON\')r.json().then(j=>{t.textContent=j.error||\'Could not open the file\'}')
    }
    finally {
      quiet.mockRestore()
      srv.stop()
    }
  })
})

describe('#494 the dev error view reads any stack prunelle dev meets', () => {
  const own = (file: string): string => join(realpathSync(PRUNELLE_PKG_DIR), 'src', file)

  it('keeps a path holding a space or a route group whole, folds prunelle\'s frames, file URLs and native ones, and keeps a message line opening with "at" and ending in a parenthesis', () => {
    const dir = realpathSync(appWith({ 'My App/src/routes/(admin)/x.tsx': 'export default function X() {\n  return check()\n}\n' }))
    const file = join(dir, 'My App/src/routes/(admin)/x.tsx')
    const view = devErrorView([
      'Error: the form is missing fields:',
      '  at least one of name, email (see the form docs)',
      `    at X (${file}:2:10)`,
      `    at renderPage (${own('server/routing.ts')}:520:22)`,
      `    at file://${own('ssr/context.ts')}:486:11`,
      '    at map (native:1:11)',
      '    at eval (unknown)',
      '    at async Promise.all (index 0)',
      '    at processTicksAndRejections (native)',
      '    at <anonymous> (<anonymous>)',
    ].join('\n'))
    expect(view).toMatchObject({
      message: 'Error: the form is missing fields:\n  at least one of name, email (see the form docs)',
      at: { file, line: 2, src: `${file}:2:10` },
      frame: '  1 | export default function X() {\n  2 |   return check()\n    |          ^\n  3 | }',
      frames: [`at X (${file}:2:10)`],
    })
    expect(view.hidden).toHaveLength(7)
  })

  it('reads a frame\'s location from a Windows path, a file URL and a bare frame, and keeps a file URL with a host as printed', () => {
    expect(frameLocation('    at f (C:\\app\\src\\x.ts:3:4)')).toEqual({ path: 'C:\\app\\src\\x.ts', line: 3, col: 4 })
    expect(frameLocation('    at file:///tmp/a%20b/x.ts:3:4')).toEqual({ path: '/tmp/a b/x.ts', line: 3, col: 4 })
    expect(frameLocation('    at async /tmp/x.ts:7:1')).toEqual({ path: '/tmp/x.ts', line: 7, col: 1 })
    expect(frameLocation('    at processTicksAndRejections (native)')).toBeUndefined()
    expect(frameLocation('    at f (file://host/x.ts:3:4)')).toEqual({ path: 'file://host/x.ts', line: 3, col: 4 })
  })

  it('shortens the path in a frame\'s location only, leaving a function named after its file whole', () => {
    const file = join(process.cwd(), 'x.ts')
    expect(devErrorView(`Error: x\n    at ${file}.default (${file}:1:1)`).frames).toEqual([`at ${file}.default (x.ts:1:1)`])
  })

  it('folds prunelle\'s source only, so an app or a fixture inside its package keeps its frames', () => {
    const fixture = join(realpathSync(PRUNELLE_PKG_DIR), 'tests/fixtures/app/src/x.ts')
    expect(devErrorView(`Error: x\n    at f (${fixture}:1:1)`).frames).toHaveLength(1)
  })

  it('reads a build error\'s header in a folder holding a space', () => {
    const view = devErrorView('Error: src/routes/my page.tsx:2:10: error: prunelle compiler: syntax error\n  2 | <p\n    | ^', '/tmp/My App')
    expect(view.message).toBe('prunelle compiler: syntax error')
    expect(view.at).toEqual({ file: '/tmp/My App/src/routes/my page.tsx', line: 2, src: '/tmp/My App/src/routes/my page.tsx:2:10' })
    expect(view.frame).toBe('  2 | <p\n    | ^')
  })

  it('prints an error\'s cause and an AggregateError\'s errors in the dev log', () => {
    const log = spyOn(console, 'error').mockImplementation(() => {})
    try {
      const notify = createErrorNotifier(undefined, [], { dev: true })
      notify(new Error('save failed', { cause: new AggregateError([new Error('disk full')], 'writes failed') }), new Request('http://localhost/save'), 'route')
      const printed = String(log.mock.calls[0]![0])
      expect(printed).toStartWith('prunelle: unhandled error in route GET /save\nError: save failed\n')
      expect(printed).toContain('\nCaused by: AggregateError: writes failed\n')
      expect(printed).toContain('\nHolds: Error: disk full\n')
    }
    finally {
      log.mockRestore()
    }
  })
})
