// A build writes into a stage folder and swaps it in only once every step passed, so a failure or a running `prunelle start` keeps the last dist/ (#3658).

import type { Subprocess } from 'bun'
import type { PrunellePlugin } from '../src/plugins/types'
import { afterAll, describe, expect, it } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { linkOrCopyFile } from '../src/build/bundle'
import { ASSET_RECORD, carryPreviousAssets } from '../src/build/carry'
import { build } from '../src/build/index'
import { processSuffix } from '../src/build/output'
import { siteConfigPlugin } from '../src/plugins/site-config'
import { startBuiltApp } from '../src/server/loader'
import { createStaticDirServer } from '../src/server/static-dir'
import { testApp } from '../src/test/index'
import { until } from './helpers/until'

const tempDirs: string[] = []
const repoRoot = join(import.meta.dir, '../../..')

const COUNTER = `
  import { signal } from 'prunelle'
  export function Counter() {
    const n = signal(0)
    return <button onClick={() => { n.value++ }}>{n.value}</button>
  }
`

function appWith(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'prunelle-swap-'))
  tempDirs.push(dir)
  mkdirSync(join(dir, 'node_modules/@prunellejs'), { recursive: true })
  symlinkSync(join(repoRoot, 'packages/prunelle'), join(dir, 'node_modules/prunelle'))
  const all: Record<string, string> = {
    'src/components/Counter.tsx': COUNTER,
    'src/routes/index.tsx': `import { Counter } from '../components/Counter'\nexport default function Home() { return <main><h1>v1</h1><Counter /></main> }`,
    ...files,
  }
  for (const [file, text] of Object.entries(all)) {
    mkdirSync(join(dir, file, '..'), { recursive: true })
    writeFileSync(join(dir, file), text)
  }
  return dir
}

function write(dir: string, file: string, text: string): void {
  mkdirSync(join(dir, file, '..'), { recursive: true })
  writeFileSync(join(dir, file), text)
}

/** Every file of a folder by its path from the folder, with its bytes as text. */
function snapshot(dir: string): Record<string, string> {
  const files: Record<string, string> = {}
  for (const ent of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (ent.isFile())
      files[relative(dir, join(ent.parentPath, ent.name))] = readFileSync(join(ent.parentPath, ent.name), 'latin1')
  }
  return files
}

/** What a build leaves beside its output: stage and backup folders. */
function leftovers(dir: string): string[] {
  return readdirSync(dir).filter(name => name.includes('.stage-') || name.includes('.prev-'))
}

afterAll(() => {
  for (const d of tempDirs)
    rmSync(d, { recursive: true, force: true })
})

describe('a failed build leaves the previous dist/ byte-identical (#3658)', () => {
  it('when a plugin build hook throws', async () => {
    const dir = appWith({})
    await build({ root: dir, minify: false })
    const before = snapshot(join(dir, 'dist'))
    write(dir, 'src/routes/about.tsx', 'export default function About() { return <p>about</p> }')
    const failing: PrunellePlugin = { name: 'failing', build: () => { throw new Error('plugin broke') } }

    await expect(build({ root: dir, minify: false, plugins: [failing] })).rejects.toThrow('plugin broke')

    expect(snapshot(join(dir, 'dist'))).toEqual(before)
    expect(leftovers(dir)).toEqual([])
  })

  it('when the leak check finds a server-only import in an island', async () => {
    const dir = appWith({})
    await build({ root: dir, minify: false })
    const before = snapshot(join(dir, 'dist'))
    write(dir, 'src/components/Counter.tsx', `import { Database } from 'bun:sqlite'\n${COUNTER.replace('signal(0)', 'signal(Database.length)')}`)

    await expect(build({ root: dir, minify: false })).rejects.toThrow('imports server-only module "bun:sqlite"')

    expect(snapshot(join(dir, 'dist'))).toEqual(before)
    expect(leftovers(dir)).toEqual([])
  })

  it('when a prerendered page throws', async () => {
    const dir = appWith({})
    await build({ root: dir, minify: false })
    const before = snapshot(join(dir, 'dist'))
    write(dir, 'src/routes/broken.tsx', `export const prerender = true\nexport default function Broken() { throw new Error('render failure') }`)

    await expect(build({ root: dir, minify: false })).rejects.toThrow('prerender route "/broken"')

    expect(snapshot(join(dir, 'dist'))).toEqual(before)
    expect(leftovers(dir)).toEqual([])
  })

  it('when a --static page throws', async () => {
    const dir = appWith({})
    await build({ root: dir, static: true, minify: false })
    const before = snapshot(join(dir, 'dist'))
    write(dir, 'src/routes/broken.tsx', `export default function Broken() { throw new Error('render failure') }`)

    await expect(build({ root: dir, static: true, minify: false })).rejects.toThrow('prerender route "/broken"')

    expect(snapshot(join(dir, 'dist'))).toEqual(before)
    expect(leftovers(dir)).toEqual([])
  })
})

describe('a successful build replaces dist/ only once every step has passed (#3658)', () => {
  // The last hook of a build sees the previous dist/ still in place, then the new one lands whole.
  const watcher = (dir: string, outDir: string, seen: string[]): PrunellePlugin => ({
    name: 'watcher',
    afterPrerender: () => {
      seen.push(readFileSync(join(dir, outDir, 'manifest.json'), 'utf8').includes('"/about"') ? 'new' : 'old')
    },
  })

  it('into the default dist/', async () => {
    const dir = appWith({ 'src/routes/kept.tsx': 'export const prerender = true\nexport default function Kept() { return <p>kept</p> }' })
    await build({ root: dir, minify: false })
    write(dir, 'src/routes/about.tsx', 'export default function About() { return <p>about</p> }')
    const seen: string[] = []

    await build({ root: dir, minify: false, plugins: [watcher(dir, 'dist', seen)] })

    expect(seen).toEqual(['old'])
    expect(readFileSync(join(dir, 'dist/manifest.json'), 'utf8')).toContain('"/about"')
    expect(existsSync(join(dir, 'dist/prerendered/kept/index.html'))).toBe(true)
    expect(leftovers(dir)).toEqual([])
  })

  it('into a custom outDir', async () => {
    const dir = appWith({ 'src/routes/kept.tsx': 'export const prerender = true\nexport default function Kept() { return <p>kept</p> }' })
    await build({ root: dir, outDir: 'out/site', minify: false })
    write(dir, 'src/routes/about.tsx', 'export default function About() { return <p>about</p> }')
    const seen: string[] = []

    await build({ root: dir, outDir: 'out/site', minify: false, plugins: [watcher(dir, 'out/site', seen)] })

    expect(seen).toEqual(['old'])
    expect(readFileSync(join(dir, 'out/site/manifest.json'), 'utf8')).toContain('"/about"')
    expect(leftovers(join(dir, 'out'))).toEqual([])
  })

  it('under --static, where the previous export stays until the swap', async () => {
    const dir = appWith({})
    await build({ root: dir, static: true, minify: false })
    write(dir, 'src/routes/about.tsx', 'export default function About() { return <p>about</p> }')
    const seen: string[] = []
    const staticWatcher: PrunellePlugin = { name: 'watcher', afterPrerender: () => { seen.push(readdirSync(join(dir, 'dist')).filter(name => !name.startsWith('.')).sort().join(' ')) } }

    await build({ root: dir, static: true, minify: false, plugins: [staticWatcher] })

    expect(seen).toEqual(['_headers _pru index.html index.html.br index.html.gz prunelle.caddy prunelle.nginx.conf'])
    expect(existsSync(join(dir, 'dist/about/index.html'))).toBe(true)
  })
})

describe('prunelle only replaces a folder it marked as its own output (#3658)', () => {
  it('refuses an outDir holding files prunelle did not build, naming it, and leaves them alone', async () => {
    const dir = appWith({ 'site/notes.txt': 'mine', 'site/manifest.json': '{}' })

    await expect(build({ root: dir, outDir: 'site', minify: false })).rejects.toThrow('prunelle build: refusing to replace "site": it holds files prunelle did not build. Delete it, or set `outDir` in prunelle.config.ts to a folder of its own.')

    expect(snapshot(join(dir, 'site'))).toEqual({ 'notes.txt': 'mine', 'manifest.json': '{}' })
    expect(leftovers(dir)).toEqual([])
  })

  it('refuses the same under --static', async () => {
    const dir = appWith({ 'site/server/notes.txt': 'mine' })

    await expect(build({ root: dir, outDir: 'site', static: true, minify: false })).rejects.toThrow('prunelle build: refusing to replace "site"')

    expect(snapshot(join(dir, 'site'))).toEqual({ 'server/notes.txt': 'mine' })
  })

  it('removes the stage a killed build left, and keeps one a running build owns', async () => {
    const dir = appWith({})
    const dead = [join(dir, '.dist.stage-999999999-1-a'), join(dir, '.dist.prev-999999999-1-a'), join(dir, '.prunelle-cache/.static-stage-999999999-1-a')]
    const live = join(dir, `.dist.prev-${process.ppid}-1-a`)
    for (const folder of [...dead, live])
      mkdirSync(folder, { recursive: true })

    await build({ root: dir, minify: false })

    expect(dead.filter(folder => existsSync(folder))).toEqual([])
    expect(existsSync(live)).toBe(true)
  })

  it('removes a stage whose pid another process took since, and keeps those of running builds (#488)', async () => {
    const dir = appWith({})
    const stat = readFileSync(`/proc/${process.ppid}/stat`, 'utf8')
    const parentStart = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]
    const dead = [
      // The pid of a live process of this user, which started at another time.
      join(dir, `.dist.stage-${process.ppid}.1-1-a`),
      // This build's own pid, seen from the pid namespace of a build run in a sandbox.
      join(dir, `.dist.prev-${process.pid}.1-1-a`),
      // A root process's pid, from a build made before names held the start time.
      ...process.getuid?.() === 0 ? [] : [join(dir, '.dist.stage-1-1-a')],
    ]
    const live = [join(dir, `.dist.stage-${processSuffix()}`), join(dir, `.dist.prev-${process.ppid}.${parentStart}-1-a`), join(dir, '.dist.stage-unnamed')]
    // A dead build's stage this user may not delete, as one a build run with sudo left.
    const locked = join(dir, '.dist.stage-999999999-1-b/server')
    for (const folder of [...dead, ...live, locked])
      mkdirSync(folder, { recursive: true })
    writeFileSync(join(locked, 'index.js'), '')
    chmodSync(locked, 0o555)

    try {
      await build({ root: dir, minify: false })
    }
    finally {
      // Root, as in CI, deletes it all the same.
      if (existsSync(locked))
        chmodSync(locked, 0o755)
    }

    expect(dead.filter(folder => existsSync(folder))).toEqual([])
    expect(live.filter(folder => existsSync(folder))).toEqual(live)
    expect(readFileSync(join(dir, 'dist/.prunelle-output'), 'utf8')).toContain('Built by prunelle')
  })

  it('names a build\'s folders after its pid and the time its process started (#488)', () => {
    const stat = readFileSync('/proc/self/stat', 'utf8')
    const ownStart = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]
    expect(processSuffix()).toStartWith(`${process.pid}.${ownStart}-`)
  })

  it('replaces its own static export of pages that ship no asset at all', async () => {
    const dir = appWith({ 'src/routes/index.tsx': 'export default function Home() { return <p>plain</p> }' })
    await build({ root: dir, static: true, minify: false })
    write(dir, 'src/routes/index.tsx', 'export default function Home() { return <p>plain again</p> }')

    await build({ root: dir, static: true, minify: false })

    expect(readFileSync(join(dir, 'dist/index.html'), 'utf8')).toContain('plain again')
  })

  it('marks what it builds, and replaces an empty folder or an earlier prunelle build that has no mark', async () => {
    const dir = appWith({})
    mkdirSync(join(dir, 'dist'))
    await build({ root: dir, minify: false })
    expect(existsSync(join(dir, 'dist/.prunelle-output'))).toBe(true)

    rmSync(join(dir, 'dist/.prunelle-output'))
    await build({ root: dir, minify: false })
    expect(existsSync(join(dir, 'dist/.prunelle-output'))).toBe(true)

    await build({ root: dir, static: true, minify: false })
    expect(existsSync(join(dir, 'dist/.prunelle-output'))).toBe(true)
    rmSync(join(dir, 'dist/.prunelle-output'))
    await build({ root: dir, static: true, minify: false })
    expect(existsSync(join(dir, 'dist/index.html'))).toBe(true)
  })

  it('replaces a kay v2 static export dist/ holding _kay/, while still refusing unrelated files (#45)', async () => {
    const dir = appWith({
      'dist/_kay/app.js': 'console.log("kay")',
      'dist/index.html': '<!doctype html><p>kay</p>',
      'unrelated/index.html': '<!doctype html><p>mine</p>',
      'unrelated/assets/app.js': 'console.log("mine")',
    })

    await build({ root: dir, static: true, minify: false })

    expect(existsSync(join(dir, 'dist/.prunelle-output'))).toBe(true)
    expect(existsSync(join(dir, 'dist/_kay'))).toBe(false)
    expect(readFileSync(join(dir, 'dist/index.html'), 'utf8')).toContain('<h1>v1</h1>')

    await expect(build({ root: dir, outDir: 'unrelated', static: true, minify: false })).rejects.toThrow('prunelle build: refusing to replace "unrelated"')
    expect(readFileSync(join(dir, 'unrelated/index.html'), 'utf8')).toBe('<!doctype html><p>mine</p>')
  })

  it('refuses a hand-written outDir holding a subfolder matching a custom assetPrefix without .prunelle-output (#161)', async () => {
    const dir = appWith({
      'prunelle.config.ts': `export default { lang: 'en', assetPrefix: '/assets', outDir: 'docs' }`,
      'docs/assets/mine.txt': 'precious',
      'docs/README.md': '# Hand-written docs',
    })

    await expect(build({ root: dir, minify: false })).rejects.toThrow('prunelle build: refusing to replace "docs"')
    expect(snapshot(join(dir, 'docs'))).toEqual({
      'assets/mine.txt': 'precious',
      'README.md': '# Hand-written docs',
    })

    await expect(build({ root: dir, static: true, minify: false })).rejects.toThrow('prunelle build: refusing to replace "docs"')
    expect(snapshot(join(dir, 'docs'))).toEqual({
      'assets/mine.txt': 'precious',
      'README.md': '# Hand-written docs',
    })
  })
})

describe('prunelle start keeps answering while prunelle build writes the same dist/ (#3658)', () => {
  it('serves the page and its island script from the previous build until the swap', async () => {
    const dir = appWith({})
    const first = await build({ root: dir, minify: false })
    const { app } = await startBuiltApp({ root: dir, outDir: 'dist' })
    write(dir, 'src/components/Counter.tsx', COUNTER.replace('signal(0)', 'signal(1)'))
    // A file served from disk answers 200 before its body is read, so each probe reads the body too.
    const failures: string[] = []
    const probe: PrunellePlugin = {
      name: 'probe',
      build: async () => {
        for (const path of ['/', ...first.assets.map(rel => `/_pru/${rel}`)]) {
          const res = await app.handle(new Request(`http://localhost${path}`))
          const body = await res.text().catch((err: Error) => err.message)
          if (res.status !== 200 || body.startsWith('ENOENT'))
            failures.push(`${path}: ${res.status} ${body.slice(0, 80)}`)
        }
      },
    }

    try {
      await build({ root: dir, minify: false, plugins: [probe] })
    }
    finally {
      await app.dispose?.()
    }

    expect(first.assets.length).toBeGreaterThan(1)
    expect(failures).toEqual([])
  })
})

describe('testApp() leaves the app\'s dist/ alone (#3658)', () => {
  it('builds into a folder of its own when no outDir is given', async () => {
    const dir = appWith({})
    await build({ root: dir, minify: false })
    const before = snapshot(join(dir, 'dist'))
    write(dir, 'src/routes/about.tsx', 'export default function About() { return <p>about</p> }')

    const t = await testApp({ root: dir })

    expect((await t.get('/about')).status).toBe(200)
    expect(snapshot(join(dir, 'dist'))).toEqual(before)
  })

  it('removes its folder when the test process exits, leaving only the brotli cache builds share (#3684, #265)', async () => {
    const dir = appWith({})
    write(dir, 'run.ts', `import { testApp } from 'prunelle/test'\nconst t = await testApp({ root: import.meta.dir, precompress: true })\nif ((await t.get('/')).status !== 200) process.exit(3)\n`)

    const proc = Bun.spawnSync(['bun', 'run.ts'], { cwd: dir, stderr: 'pipe' })

    expect(proc.exitCode).toBe(0)
    expect(readdirSync(join(dir, '.prunelle-cache')).sort()).toEqual(['.gitignore', 'brotli-11'])
    expect(readFileSync(join(dir, '.prunelle-cache/.gitignore'), 'utf8')).toBe('*\n')
    expect(existsSync(join(dir, 'dist'))).toBe(false)
  })

  it('reads the app\'s dist/ with prebuilt: true', async () => {
    const dir = appWith({})
    await build({ root: dir, minify: false })
    const before = snapshot(join(dir, 'dist'))

    const t = await testApp({ root: dir, prebuilt: true })

    expect((await t.get('/')).status).toBe(200)
    expect(snapshot(join(dir, 'dist'))).toEqual(before)
  })

  it('reuses the latest testApp() build of the same app with prebuilt: true', async () => {
    const dir = appWith({})
    await testApp({ root: dir })
    write(dir, 'src/routes/index.tsx', 'export default function Home() { return <p>changed, not rebuilt</p> }')

    const t = await testApp({ root: dir, prebuilt: true })

    expect(await (await t.get('/')).text()).toContain('<h1>v1</h1>')
    expect(existsSync(join(dir, 'dist'))).toBe(false)
  })

  it('builds into an explicit outDir', async () => {
    const dir = appWith({})

    const t = await testApp({ root: dir, outDir: 'test-dist' })

    expect((await t.get('/')).status).toBe(200)
    expect(existsSync(join(dir, 'test-dist/manifest.json'))).toBe(true)
    expect(existsSync(join(dir, 'dist'))).toBe(false)
  })
})

const prunelleCli = join(repoRoot, 'packages/prunelle/src/cli/index.ts')

/** A `prunelle start` process on a free port (port 0 serves from one process that never reloads), and its URL once it listens. */
async function prunelleStart(dir: string): Promise<{ url: string, proc: Subprocess<'ignore', 'pipe', 'pipe'> }> {
  using probe = Bun.serve({ port: 0, fetch: () => new Response() })
  const port = probe.port!
  probe.stop(true)
  const proc = Bun.spawn(['bun', prunelleCli, 'start', dir, '--port', String(port)], { stdout: 'pipe', stderr: 'pipe' })
  const reader = proc.stdout.getReader()
  let out = ''
  for (;;) {
    const { value, done } = await reader.read()
    if (done)
      throw new Error(`prunelle start exited before listening: ${out}${await new Response(proc.stderr).text()}`)
    out += new TextDecoder().decode(value)
    const match = /http:\/\/\S+:\d+/.exec(out)
    if (match !== null) {
      reader.releaseLock()
      return { url: match[0], proc }
    }
  }
}

async function get(url: string): Promise<{ status: number, cache: string | null, body: string }> {
  const res = await fetch(url, { headers: { 'accept-encoding': 'br, gzip' } })
  return { status: res.status, cache: res.headers.get('cache-control'), body: await res.text() }
}

const PAGES = (version: string): Record<string, string> => ({
  'src/routes/index.tsx': `import { Counter } from '../components/Counter'\nexport default function Home() { return <main><h1>${version}</h1><Counter /></main> }`,
  'src/routes/about.tsx': `export const prerender = true\nexport default function About() { return <p>about ${version}</p> }`,
  'public/robots.txt': `robots ${version}`,
})

describe('a running prunelle start serves the build prunelle build swaps in (#3660)', () => {
  it('reloads the new build in-process: its pages, island chunks and public files, and the old chunks for one more deploy (#3663)', async () => {
    const dir = appWith(PAGES('v1'))
    const first = await build({ root: dir, minify: false, precompress: false })
    const { url, proc } = await prunelleStart(dir)
    try {
      for (const [file, text] of Object.entries(PAGES('v2')))
        write(dir, file, text)
      write(dir, 'src/components/Counter.tsx', COUNTER.replace('signal(0)', 'signal(1)'))
      const second = await build({ root: dir, minify: false, precompress: false })

      await untilServes(url, '<h1>v2</h1>')
      const gone = first.assets.filter(rel => !second.assets.includes(rel))
      const answers: Record<string, string> = {}
      for (const path of ['/', '/about', '/robots.txt', ...second.assets.map(rel => `/_pru/${rel}`), ...gone.map(rel => `/_pru/${rel}`)]) {
        const res = await get(`${url}${path}`)
        answers[path] = `${res.status} ${res.body.includes('v2') ? 'v2' : res.body.includes('v1') ? 'v1' : ''}`.trim()
      }

      expect(gone.length).toBeGreaterThan(0)
      expect(answers['/']).toBe('200 v2')
      expect(answers['/about']).toBe('200 v2')
      expect(answers['/robots.txt']).toBe('200 v2')
      for (const rel of second.assets)
        expect(answers[`/_pru/${rel}`]).toStartWith('200')
      for (const rel of gone)
        expect(answers[`/_pru/${rel}`]).toStartWith('200')
    }
    finally {
      proc.kill('SIGTERM')
      await proc.exited
    }
  })

  it('serves the new export once prunelle build --static swaps one in under a running prunelle start (#3667)', { timeout: 30_000 }, async () => {
    const dir = appWith(PAGES('v1'))
    await build({ root: dir, static: true, minify: false, precompress: false })
    const { url, proc } = await prunelleStart(dir)
    try {
      for (const [file, text] of Object.entries(PAGES('v2')))
        write(dir, file, text)
      await build({ root: dir, static: true, minify: false, precompress: false })

      await untilServes(url, '<h1>v2</h1>')
      expect((await get(`${url}/about`)).body).toContain('about v2')
      expect((await get(`${url}/robots.txt`)).body).toBe('robots v2')
    }
    finally {
      proc.kill('SIGTERM')
      await proc.exited
    }
    let out = ''
    for await (const chunk of proc.stdout)
      out += new TextDecoder().decode(chunk)
    expect(out).toContain('prunelle start: serving the new build in dist/')
  })

  it('holds a request sent once the swap landed until the new build answers it', async () => {
    const dir = appWith(PAGES('v1'))
    await build({ root: dir, minify: false, precompress: false })
    const { url, proc } = await prunelleStart(dir)
    try {
      for (const [file, text] of Object.entries(PAGES('v2')))
        write(dir, file, text)
      await build({ root: dir, minify: false, precompress: false })
      // Let the child process drain the inotify event for the rename before the HTTP request hits loopback: the hold starts there. No bound on how long the request waits, as a loaded machine stretches the load of the new build (#512).
      await Bun.sleep(20)

      const html = await (await fetch(`${url}/`)).text()

      expect(html).toContain('<h1>v2</h1>')
    }
    finally {
      proc.kill('SIGTERM')
      await proc.exited
    }
  })

  it('answers 404 with no-store, never 200, for an asset whose file is gone, before and after a reload', async () => {
    const dir = appWith({})
    const first = await build({ root: dir, minify: false })
    const { url, proc } = await prunelleStart(dir)
    const removeAsset = (rel: string): void => {
      for (const ext of ['', '.br', '.gz'])
        rmSync(join(dir, 'dist/client', `${rel}${ext}`), { force: true })
    }
    try {
      const before = first.assets.find(rel => rel.endsWith('.js'))!
      removeAsset(before)
      const startup = await get(`${url}/_pru/${before}`)
      write(dir, 'src/routes/index.tsx', PAGES('v2')['src/routes/index.tsx']!)
      write(dir, 'src/components/Counter.tsx', COUNTER.replace('signal(0)', 'signal(1)'))
      const second = await build({ root: dir, minify: false })
      await untilServes(url, '<h1>v2</h1>')
      const after = second.assets.find(rel => rel.endsWith('.js') && !first.assets.includes(rel))!
      removeAsset(after)
      const reloaded = await get(`${url}/_pru/${after}`)

      expect([startup.status, startup.cache]).toEqual([404, 'no-store'])
      expect([reloaded.status, reloaded.cache]).toEqual([404, 'no-store'])
    }
    finally {
      proc.kill('SIGTERM')
      await proc.exited
    }
  })

  it('reloads for a swap of dist/ only, not for another file beside it', async () => {
    const dir = appWith({})
    const ran = join(dir, 'server-hook-ran')
    write(dir, 'prunelle.config.ts', `import { appendFileSync } from 'node:fs'\nexport default { plugins: [{ name: 'probe', server() { appendFileSync(${JSON.stringify(ran)}, 'x') } }] }`)
    await build({ root: dir, minify: false, precompress: false })
    const { url, proc } = await prunelleStart(dir)
    try {
      write(dir, 'notes.txt', 'beside dist/')
      write(dir, 'src/routes/index.tsx', PAGES('v2')['src/routes/index.tsx']!)
      await build({ root: dir, minify: false, precompress: false })
      await untilServes(url, '<h1>v2</h1>')

      expect(readFileSync(ran, 'utf8')).toBe('xx')
    }
    finally {
      proc.kill('SIGTERM')
      await proc.exited
    }
  })

  it('loads a build once however many times its folder is renamed in, as a loaded machine reads the swap\'s two renames late (#512)', async () => {
    const dir = appWith({})
    const ran = join(dir, 'server-hook-ran')
    write(dir, 'prunelle.config.ts', `import { appendFileSync } from 'node:fs'\nexport default { plugins: [{ name: 'probe', server() { appendFileSync(${JSON.stringify(ran)}, 'x') } }] }`)
    await build({ root: dir, minify: false, precompress: false })
    const { url, proc } = await prunelleStart(dir)
    // Spaced out so the watcher reads each rename apart, as it does on a loaded machine.
    const renameInPlace = async (): Promise<void> => {
      for (let i = 0; i < 3; i++) {
        renameSync(join(dir, 'dist'), join(dir, 'dist-moved'))
        renameSync(join(dir, 'dist-moved'), join(dir, 'dist'))
        await Bun.sleep(30)
      }
    }
    try {
      await renameInPlace()
      write(dir, 'src/routes/index.tsx', PAGES('v2')['src/routes/index.tsx']!)
      await build({ root: dir, minify: false, precompress: false })
      await untilServes(url, '<h1>v2</h1>')
      await renameInPlace()
      write(dir, 'src/routes/index.tsx', PAGES('v3')['src/routes/index.tsx']!)
      await build({ root: dir, minify: false, precompress: false })
      await untilServes(url, '<h1>v3</h1>')

      expect(readFileSync(ran, 'utf8')).toBe('xxx')
    }
    finally {
      proc.kill('SIGTERM')
      await proc.exited
    }
  })

  it('loads a build that lands after dist/ went missing, even in a folder carrying the served one\'s inode (#512)', async () => {
    const dir = appWith({})
    const ran = join(dir, 'server-hook-ran')
    write(dir, 'prunelle.config.ts', `import { appendFileSync } from 'node:fs'\nexport default { plugins: [{ name: 'probe', server() { appendFileSync(${JSON.stringify(ran)}, 'x') } }] }`)
    await build({ root: dir, minify: false, precompress: false })
    const { proc } = await prunelleStart(dir)
    try {
      renameSync(join(dir, 'dist'), join(dir, 'dist-away'))
      const stderr = proc.stderr.getReader()
      let said = ''
      while (!said.includes('dist/manifest.json is missing'))
        said += new TextDecoder().decode((await stderr.read()).value)
      stderr.releaseLock()
      renameSync(join(dir, 'dist-away'), join(dir, 'dist'))
      await until(() => readFileSync(ran, 'utf8') === 'xx')

      expect(readFileSync(ran, 'utf8')).toBe('xx')
    }
    finally {
      proc.kill('SIGTERM')
      await proc.exited
    }
  }, 20_000)

  it('keeps answering from the build it had when dist/ is deleted, and says so', async () => {
    const dir = appWith({})
    await build({ root: dir, minify: false, precompress: false })
    const { url, proc } = await prunelleStart(dir)
    rmSync(join(dir, 'dist'), { recursive: true })

    let said = ''
    for await (const chunk of proc.stderr) {
      said += new TextDecoder().decode(chunk)
      if (said.includes('manifest.json is missing'))
        break
    }
    const page = await get(`${url}/`)
    proc.kill('SIGTERM')
    await proc.exited

    expect([page.status, page.body.includes('<h1>v1</h1>')]).toEqual([200, true])
    expect(said).toContain('prunelle start: the build in dist/ failed to load, so the previous one keeps answering: dist/manifest.json is missing')
    // Starting a primary and its worker takes about 2 s alone, past the 5 s default while the whole suite runs.
  }, 20_000)
})

async function untilServes(url: string, text: string): Promise<void> {
  const deadline = Date.now() + 5000
  while (!(await get(`${url}/`)).body.includes(text)) {
    if (Date.now() > deadline)
      throw new Error(`${url}/ never served ${text}`)
    await Bun.sleep(20)
  }
}

describe('a page loaded before a deploy still finds the client files it links (#3663)', () => {
  const counterV = (n: number) => COUNTER.replace('signal(0)', `signal(${n})`)
  const hashedBytes = (dir: string, rel: string) => readFileSync(join(dir, rel), 'latin1')

  it('serves the previous build\'s dropped files from prunelle start for one deploy, then drops them', async () => {
    const dir = appWith({})
    const first = await build({ root: dir, minify: false })
    const before = Object.fromEntries(first.assets.map(rel => [rel, hashedBytes(join(dir, 'dist/client'), rel)]))
    const inode = Object.fromEntries(first.assets.map(rel => [rel, statSync(join(dir, 'dist/client', rel)).ino]))

    write(dir, 'src/components/Counter.tsx', counterV(1))
    const second = await build({ root: dir, minify: false })
    const droppedBySecond = first.assets.filter(rel => !second.assets.includes(rel))
    expect(droppedBySecond.length).toBeGreaterThan(0)
    expect(second.carriedAssets).toEqual(droppedBySecond)
    // Routes and preloads name only the new build's files.
    expect(JSON.stringify(second.routes)).not.toContain(droppedBySecond[0]!)

    const { app } = await startBuiltApp({ root: dir, outDir: 'dist' })
    try {
      for (const rel of droppedBySecond) {
        const res = await app.handle(new Request(`http://localhost/_pru/${rel}`))
        expect(res.status).toBe(200)
        expect(res.headers.get('cache-control')).toContain('immutable')
        expect(await res.text()).toBe(Buffer.from(before[rel]!, 'latin1').toString())
        // A hard link, not a copy.
        expect(statSync(join(dir, 'dist/client', rel)).ino).toBe(inode[rel]!)
      }
    }
    finally {
      await app.dispose?.()
    }

    write(dir, 'src/components/Counter.tsx', counterV(2))
    const third = await build({ root: dir, minify: false })
    const droppedByThird = second.assets.filter(rel => !third.assets.includes(rel))
    expect(third.carriedAssets).toEqual(droppedByThird)
    const { app: next } = await startBuiltApp({ root: dir, outDir: 'dist' })
    try {
      for (const rel of droppedBySecond)
        expect((await next.handle(new Request(`http://localhost/_pru/${rel}`))).status).toBe(404)
      for (const rel of droppedByThird)
        expect((await next.handle(new Request(`http://localhost/_pru/${rel}`))).status).toBe(200)
    }
    finally {
      await next.dispose?.()
    }
  })

  // Compiling two binaries takes past bun's 5 s default when CI runs share the host.
  it('embeds them in a compiled binary for one deploy', async () => {
    const dir = appWith({})
    const binPath = join(dir, 'server-bin')
    const first = await build({ root: dir, minify: false, compile: binPath })
    write(dir, 'src/components/Counter.tsx', counterV(1))
    const second = await build({ root: dir, minify: false, compile: binPath })
    const dropped = first.assets.filter(rel => !second.assets.includes(rel))
    expect(dropped.length).toBeGreaterThan(0)

    const proc = Bun.spawn([binPath], { cwd: dir, env: { ...process.env, PORT: '0' }, stdout: 'pipe', stderr: 'pipe' })
    try {
      const reader = proc.stdout.getReader()
      let out = ''
      while (!/http:\/\/\S+/.test(out)) {
        const { value, done } = await reader.read()
        if (done)
          break
        out += new TextDecoder().decode(value)
      }
      reader.releaseLock()
      const origin = /http:\/\/\S+/.exec(out)![0]
      for (const rel of dropped)
        expect((await fetch(`${origin}/_pru/${rel}`)).status).toBe(200)
    }
    finally {
      proc.kill()
      await proc.exited
    }
  }, 30_000)

  it('keeps them in a --static export for one deploy', async () => {
    const dir = appWith({})
    const first = await build({ root: dir, minify: false, static: true })
    write(dir, 'src/components/Counter.tsx', counterV(1))
    const second = await build({ root: dir, minify: false, static: true })
    const dropped = first.assets.filter(rel => !second.assets.includes(rel))
    expect(dropped.length).toBeGreaterThan(0)

    const served = createStaticDirServer(join(dir, 'dist'), '/_pru', undefined, true, false)
    for (const rel of dropped) {
      const res = await served.handle(new Request(`http://localhost/_pru/${rel}`))
      expect(res.status).toBe(200)
      expect(res.headers.get('cache-control')).toContain('immutable')
    }

    write(dir, 'src/components/Counter.tsx', counterV(2))
    await build({ root: dir, minify: false, static: true })
    for (const rel of dropped)
      expect(existsSync(join(dir, 'dist/_pru', rel))).toBe(false)
  })
})

describe('linkOrCopyFile copies where a hard link is refused (#3663)', () => {
  it('copies across filesystems', () => {
    const shm = '/dev/shm'
    const dst = join(mkdtempSync(join(repoRoot, 'node_modules/.prunelle-3663-')), 'chunk.js')
    tempDirs.push(join(dst, '..'))
    const src = join(mkdtempSync(join(shm, 'prunelle-3663-')), 'chunk.js')
    tempDirs.push(join(src, '..'))
    writeFileSync(src, 'export {}')
    if (statSync(shm).dev === statSync(join(dst, '..')).dev)
      return
    linkOrCopyFile(src, dst)
    expect(readFileSync(dst, 'utf8')).toBe('export {}')
    expect(statSync(dst).ino).not.toBe(statSync(src).ino)
  })
})

describe('carryPreviousAssets reads only inside the previous output (#3663)', () => {
  it('carries nothing a record names outside its folder or outside the stage', () => {
    const base = mkdtempSync(join(tmpdir(), 'prunelle-3663-carry-'))
    tempDirs.push(base)
    write(base, 'secret.txt', 'secret')
    write(base, 'prev/client/a.js', 'a')
    writeFileSync(join(base, 'prev', ASSET_RECORD), JSON.stringify({ dir: 'client', assets: ['a.js', '../../secret.txt', '../stage-out.txt'], carried: [] }))
    write(base, 'prev/stage-out.txt', 'out')
    mkdirSync(join(base, 'stage/client'), { recursive: true })

    expect(carryPreviousAssets(join(base, 'prev'), join(base, 'stage'), 'client', [])).toEqual(['a.js'])
    expect(existsSync(join(base, 'secret.txt'))).toBe(true)
    expect(readdirSync(join(base, 'stage/client'))).toEqual(['a.js'])
    expect(readdirSync(join(base, 'stage')).sort()).toEqual([ASSET_RECORD, 'client'])
    mkdirSync(join(base, 'stage2'))

    writeFileSync(join(base, 'prev', ASSET_RECORD), JSON.stringify({ dir: '..', assets: ['secret.txt'], carried: [] }))
    expect(carryPreviousAssets(join(base, 'prev'), join(base, 'stage2'), 'client', [])).toEqual([])
  })
})

describe('a --static export tells its host the security headers and redirects', () => {
  const read = (dir: string, file: string): string => readFileSync(join(dir, 'dist', file), 'utf8')
  const staticApp = (files: Record<string, string> = {}): string => appWith({ 'src/routes/index.tsx': 'export default function Home() { return <p>v1</p> }', ...files })

  it('writes _headers, a Caddy snippet and an nginx snippet with the default headers', async () => {
    const dir = staticApp()
    await build({ root: dir, static: true, minify: false, precompress: false })

    const headers = read(dir, '_headers')
    expect(headers.startsWith('/*\n  X-Content-Type-Options: nosniff\n  X-Frame-Options: SAMEORIGIN\n')).toBe(true)
    expect(headers).toContain('  Referrer-Policy: strict-origin-when-cross-origin\n')
    expect(headers).toContain('  Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=()')
    expect(headers).toContain('  Cross-Origin-Opener-Policy: same-origin\n  Cross-Origin-Resource-Policy: same-origin\n')
    expect(headers).toContain('  Content-Security-Policy: object-src \'none\'; base-uri \'self\'; form-action \'self\'; frame-ancestors \'self\'\n')
    expect(headers).toContain('  Strict-Transport-Security: max-age=31536000; includeSubDomains\n')
    expect(headers).not.toContain('script-src')

    const caddy = read(dir, 'prunelle.caddy')
    expect(caddy).toContain('header {\n\tX-Content-Type-Options "nosniff"\n')
    expect(caddy).toContain('\tCross-Origin-Opener-Policy "same-origin"\n')
    expect(caddy).toContain('\tContent-Security-Policy "object-src \'none\'; base-uri \'self\'; form-action \'self\'; frame-ancestors \'self\'"\n\tStrict-Transport-Security "max-age=31536000; includeSubDomains"\n}\n')

    const nginx = read(dir, 'prunelle.nginx.conf')
    expect(nginx).toContain('add_header X-Content-Type-Options "nosniff" always;\n')
    expect(nginx).toContain('add_header Cross-Origin-Resource-Policy "same-origin" always;\n')
  })

  it('follows the app\'s security options, and writes nothing for security: false', async () => {
    const tuned = staticApp({ 'prunelle.config.ts': `export default { security: { frameOptions: 'DENY', hsts: false, crossOriginOpenerPolicy: false, csp: "default-src 'self'; frame-ancestors 'none'" } }` })
    await build({ root: tuned, static: true, minify: false, precompress: false })
    const headers = read(tuned, '_headers')
    expect(headers).toContain('  X-Frame-Options: DENY\n')
    expect(headers).toContain('  Content-Security-Policy: frame-ancestors \'none\'\n')
    expect(headers).not.toContain('Strict-Transport-Security')
    expect(headers).not.toContain('Cross-Origin-Opener-Policy')
    expect(read(tuned, 'prunelle.caddy')).not.toContain('Strict-Transport-Security')

    const off = staticApp({ 'prunelle.config.ts': 'export default { security: false }' })
    await build({ root: off, static: true, minify: false, precompress: false })
    expect(existsSync(join(off, 'dist/_headers'))).toBe(false)
    expect(read(off, 'prunelle.caddy')).toBe('# Written by `prunelle build --static`. Inside a site block: `import /path/to/dist/prunelle.caddy`.\n')
  })

  it('states the rules of a _redirects the app ships, skips its comments, and sends no CSP header when the policy has no static directive', async () => {
    const dir = staticApp({ 'public/_redirects': '# moved 302\n/a /b\n/c /d 308!\n', 'prunelle.config.ts': "export default { security: { csp: \"default-src 'self'\" } }" })
    await build({ root: dir, static: true, minify: false, precompress: false })
    expect(read(dir, 'prunelle.caddy')).toContain('\nredir /a /b 301\nredir /c /d 308\n')
    expect(read(dir, 'prunelle.caddy')).not.toContain('redir #')
    expect(read(dir, 'prunelle.nginx.conf')).not.toContain('location = #')
    expect(read(dir, '_headers')).not.toContain('Content-Security-Policy')
  })

  it('keeps a _headers file the app ships in public/', async () => {
    const dir = staticApp({ 'public/_headers': '/*\n  X-Mine: 1\n' })
    await build({ root: dir, static: true, minify: false, precompress: false })
    expect(read(dir, '_headers')).toBe('/*\n  X-Mine: 1\n')
  })

  it('writes the configured redirects to _redirects and both snippets, leaving patterns out, only in a static export', async () => {
    const redirects = { '/old': '/new', '/promo': { to: 'https://example.com/promo', status: 302 as const }, '/blog/:slug': '/posts/:slug' }
    const dir = staticApp()
    await build({ root: dir, static: true, minify: false, precompress: false, plugins: [siteConfigPlugin({ redirects })!] })
    expect(read(dir, '_redirects')).toBe('/old /new 301\n/promo https://example.com/promo 302\n')
    const caddy = read(dir, 'prunelle.caddy')
    expect(caddy).toContain('\nredir /old /new 301\nredir /promo https://example.com/promo 302\n')
    expect(caddy).not.toContain(':slug')
    const nginx = read(dir, 'prunelle.nginx.conf')
    expect(nginx).toContain('location = /old { return 301 /new; }\nlocation = /promo { return 302 https://example.com/promo; }\n')
    expect(nginx).not.toContain(':slug')

    const server = staticApp()
    await build({ root: server, minify: false, precompress: false, plugins: [siteConfigPlugin({ redirects })!] })
    expect(existsSync(join(server, 'dist/public/_redirects'))).toBe(false)
  })

  it('skips non-3xx _redirects, keeps report-uri and sandbox CSP, and rejects unsafe redirect tokens (#293)', async () => {
    const dir = staticApp({
      'public/_redirects': [
        '/app /index.html 200',
        '/gone /410.html 410',
        '/ok /target 307',
        '/temp /dest 303!',
        '/semi /bad;evil 301',
        '/brace/{x} /b 301',
        '/close /b}c 301',
        '/quote /"evil" 301',
        '/var /$uri 301',
      ].join('\n'),
      'prunelle.config.ts': `export default { security: { csp: "default-src 'self'; frame-ancestors 'none'; report-uri /csp-report; sandbox allow-scripts" } }`,
    })
    await build({ root: dir, static: true, minify: false, precompress: false })

    const headers = read(dir, '_headers')
    const caddy = read(dir, 'prunelle.caddy')
    const nginx = read(dir, 'prunelle.nginx.conf')

    for (const file of [headers, caddy, nginx]) {
      expect(file).toContain('frame-ancestors \'none\'')
      expect(file).toContain('report-uri /csp-report')
      expect(file).toContain('sandbox allow-scripts')
    }

    expect(caddy).toContain('redir /ok /target 307\n')
    expect(caddy).toContain('redir /temp /dest 303\n')
    expect(nginx).toContain('location = /ok { return 307 /target; }\n')
    expect(nginx).toContain('location = /temp { return 303 /dest; }\n')

    for (const forbidden of ['/app', '/gone', '200', '410', '/semi', '/brace', '/close', '/quote', '/var', '$uri']) {
      expect(caddy).not.toContain(forbidden)
      expect(nginx).not.toContain(forbidden)
    }
  })
})
