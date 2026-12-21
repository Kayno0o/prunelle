// #566: a Worker a server module starts by `new Worker(new URL('./x.ts', import.meta.url))` runs in `prunelle start` and in a `--compile` binary.

import type { Subprocess } from 'bun'
import type { BuildManifest, BuildOptions } from '../src/build/index'
import { afterAll, describe, expect, it, spyOn } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build } from '../src/build/index'

const prunelleDir = join(import.meta.dir, '..')
const tempDirs: string[] = []
afterAll(() => {
  for (const d of tempDirs)
    rmSync(d, { recursive: true, force: true })
})

const SHOUT = 'export const shout = (text: string): string => `${text.toUpperCase()}!`\n'
const HOME = 'export default function Home() { return <p>Home</p> }\n'
const SHOUT_ROUTE = 'import { shoutInWorker } from \'../lib/shouter\'\nexport async function GET(): Promise<Response> { return new Response(await shoutInWorker(\'hi\')) }\n'

function shouter(workerUrl: string): string {
  return `
    export function shoutInWorker(text: string): Promise<string> {
      const worker = new Worker(new URL('${workerUrl}', import.meta.url))
      return new Promise((resolve, reject) => {
        worker.onmessage = (event) => { worker.terminate(); resolve(event.data) }
        worker.onerror = (event) => { worker.terminate(); reject(new Error(event.message)) }
        worker.postMessage(text)
      })
    }
  `
}

// A route that answers from a Worker started in a module outside the routes folder, the worker importing a helper.
const WORKER_APP: Record<string, string> = {
  'src/lib/shout.ts': SHOUT,
  'src/lib/shouter.worker.ts': 'import { shout } from \'./shout\'\nself.onmessage = (event: MessageEvent<string>) => postMessage(shout(event.data))\n',
  'src/lib/shouter.ts': shouter('./shouter.worker.ts'),
  'src/routes/shout.ts': SHOUT_ROUTE,
  'src/routes/index.tsx': HOME,
}

async function builtApp(files: Record<string, string>, options: Partial<BuildOptions> = {}): Promise<{ dir: string, manifest: BuildManifest }> {
  const dir = mkdtempSync(join(tmpdir(), 'prunelle-566-'))
  tempDirs.push(dir)
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(join(dir, file, '..'), { recursive: true })
    writeFileSync(join(dir, file), text)
  }
  // An island imports `prunelle`, which a temp app finds through this link.
  mkdirSync(join(dir, 'node_modules'), { recursive: true })
  symlinkSync(prunelleDir, join(dir, 'node_modules/prunelle'))
  const manifest = await build({ root: dir, ...options, ...(options.compile === undefined ? {} : { compile: join(dir, 'server-bin') }) })
  return { dir, manifest }
}

async function listeningUrl(proc: Subprocess<'ignore', 'pipe', 'pipe'>): Promise<string> {
  const reader = proc.stdout.getReader()
  const decoder = new TextDecoder()
  let out = ''
  for (;;) {
    const { value, done } = await reader.read()
    if (done)
      throw new Error(`server exited before listening: ${out}${await new Response(proc.stderr).text()}`)
    out += decoder.decode(value)
    const match = /http:\/\/\S+:\d+/.exec(out)
    if (match !== null) {
      reader.releaseLock()
      return match[0]
    }
  }
}

async function shoutedBy(command: string[], cwd: string): Promise<string> {
  const proc = Bun.spawn(command, { cwd, env: { ...process.env, PORT: '0', HOST: '127.0.0.1' }, stdout: 'pipe', stderr: 'pipe' })
  try {
    const url = await listeningUrl(proc)
    return await (await fetch(`${url}/shout`)).text()
  }
  finally {
    proc.kill()
    await proc.exited
  }
}

const start = (dir: string): string[] => ['bun', join(prunelleDir, 'src/cli/index.ts'), 'start', dir, '--port', '0']

function serverFiles(dir: string): string[] {
  return (readdirSync(join(dir, 'dist/server'), { recursive: true }) as string[]).map(file => file.replaceAll('\\', '/')).sort()
}

describe('a server module starting a Worker by URL (#566)', () => {
  it('answers from the Worker under prunelle start', async () => {
    const { dir } = await builtApp(WORKER_APP)
    expect(await shoutedBy(start(dir), dir)).toBe('HI!')
  }, 30_000)

  it('answers from the Worker in a --compile binary', async () => {
    const { dir } = await builtApp(WORKER_APP, { compile: true })
    expect(await shoutedBy([join(dir, 'server-bin')], dir)).toBe('HI!')
  }, 60_000)

  it('takes a ./x.worker.js URL for the x.worker.ts file, as a TypeScript import does', async () => {
    const { dir, manifest } = await builtApp({ ...WORKER_APP, 'src/lib/shouter.ts': shouter('./shouter.worker.js') })
    expect(manifest.workers).toEqual(['server/src/lib/shouter.worker.js'])
    expect(await shoutedBy(start(dir), dir)).toBe('HI!')
  }, 30_000)

  it('embeds a worker that starts a worker of its own, under prunelle start and --compile (#570)', async () => {
    const nestedFiles: Record<string, string> = {
      'src/lib/shout.ts': SHOUT,
      'src/lib/inner.worker.ts': 'import { shout } from \'./shout\'\nself.onmessage = (event: MessageEvent<string>) => postMessage(shout(event.data))\n',
      'src/lib/outer.worker.ts': `
        const inner = new Worker(new URL('./inner.worker.ts', import.meta.url))
        inner.onmessage = event => postMessage(event.data)
        self.onmessage = (event: MessageEvent<string>) => inner.postMessage(event.data)
      `,
      'src/lib/shouter.ts': shouter('./outer.worker.ts'),
      'src/routes/shout.ts': SHOUT_ROUTE,
      'src/routes/index.tsx': HOME,
    }
    const started = await builtApp(nestedFiles)
    expect(await shoutedBy(start(started.dir), started.dir)).toBe('HI!')

    const compiled = await builtApp(nestedFiles, { compile: true })
    expect(await shoutedBy([join(compiled.dir, 'server-bin')], compiled.dir)).toBe('HI!')
  }, 60_000)

  it('warns, naming the file and the fix, for a Worker it cannot embed', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await builtApp({
        'src/routes/index.tsx': HOME,
        'src/lib/dynamic.ts': 'const file = \'./w.ts\'\nexport const a = (): Worker => new Worker(new URL(file, import.meta.url))\nexport const b = (): Worker => new Worker(\'./w.ts\')\nexport const c = (): Worker => new Worker(new URL(\'./missing.worker.ts\', import.meta.url))\n',
        'src/routes/api.ts': 'import { a, b, c } from \'../lib/dynamic\'\nexport function GET(): Response { return new Response(String([a, b, c].length)) }\n',
        'src/lib/commented.ts': '// new Worker(new URL(\'./gone.ts\', import.meta.url))\nexport const text = "new Worker(x)"\n',
        'src/routes/other.ts': 'import { text } from \'../lib/commented\'\nexport function GET(): Response { return new Response(text) }\n',
      })
      const lines = warn.mock.calls.map(call => String(call[0])).filter(line => line.includes('[build/worker-url]'))
      expect(lines).toHaveLength(3)
      expect(lines[0]).toContain('src/lib/dynamic.ts:2:')
      expect(lines[1]).toContain('src/lib/dynamic.ts:3:')
      expect(lines[2]).toContain('src/lib/dynamic.ts:4:')
      expect(lines[2]).toContain('./missing.worker.ts does not exist')
      expect(lines[0]).toContain('new Worker(new URL(\'./x.worker.ts\', import.meta.url))')
    }
    finally {
      warn.mockRestore()
    }
  }, 30_000)

  it('leaves the build as it is without a worker: the routes folder stays the server root', async () => {
    const { dir, manifest } = await builtApp({ 'src/routes/index.tsx': HOME, 'src/routes/hello.ts': 'export function GET(): Response { return new Response(\'hello\') }\n' })
    expect(manifest.workers).toBeUndefined()
    expect(serverFiles(dir).filter(file => file.endsWith('.js'))).toEqual(['_entry.js'])
    expect(existsSync(join(dir, 'dist/server/src'))).toBe(false)
  }, 30_000)

  it('ignores a browser worker an island starts', async () => {
    const files: Record<string, string> = {
      'src/routes/index.tsx': 'import Counter from \'../components/Counter\'\nexport default function Home() { return <Counter /> }\n',
      'src/components/count.worker.ts': 'self.onmessage = () => postMessage(1)\n',
      'src/components/Counter.tsx': `
        import { onMount, signal } from 'prunelle'
        export default function Counter() {
          const n = signal(0)
          onMount(() => { new Worker(new URL('./count.worker.ts', import.meta.url)) })
          return <button type="button" onClick={() => n.value++}>{n.value}</button>
        }
      `,
    }
    const withIsland = await builtApp(files, {})
    const without = await builtApp({ ...files, 'src/components/Counter.tsx': files['src/components/Counter.tsx']!.replace('new Worker(new URL(\'./count.worker.ts\', import.meta.url))', 'console.log(1)') })
    expect(withIsland.manifest.workers).toBeUndefined()
    expect(serverFiles(withIsland.dir)).toEqual(serverFiles(without.dir))
    expect(existsSync(join(withIsland.dir, 'dist/server/src'))).toBe(false)
  }, 60_000)

  it('points a split (dev-style) server build at the worker source, and a --compile binary at the built file', async () => {
    const split = await builtApp(WORKER_APP, { splitServer: true })
    const bundled = serverFiles(split.dir).filter(file => file.endsWith('.js')).map(file => readFileSync(join(split.dir, 'dist/server', file), 'utf8')).join('\n')
    expect(bundled).toContain(`file://${join(split.dir, 'src/lib/shouter.worker.ts')}`)

    const compiled = await builtApp(WORKER_APP, { splitServer: true, compile: true })
    rmSync(join(compiled.dir, 'src/lib/shouter.worker.ts'))
    expect(await shoutedBy([join(compiled.dir, 'server-bin')], compiled.dir)).toBe('HI!')
  }, 90_000)

  it('embeds a server worker started from a module an island also imports (#570)', async () => {
    const files: Record<string, string> = {
      'src/lib/shout.ts': SHOUT,
      'src/lib/shouter.worker.ts': 'import { shout } from \'./shout\'\nself.onmessage = (event: MessageEvent<string>) => postMessage(shout(event.data))\n',
      'src/lib/shared.ts': `
        export const label = (n: number): string => \`count:\${n}\`
        export function startBrowserOnly(): Worker | undefined {
          if (typeof window !== 'undefined')
            return new Worker(new URL('./browser-only.worker.ts', import.meta.url))
          return undefined
        }
        ${shouter('./shouter.worker.ts')}
      `,
      'src/components/Counter.tsx': `
        import { signal } from 'prunelle'
        import { label } from '../lib/shared'
        export default function Counter() {
          const n = signal(0)
          return <button type="button" onClick={() => n.value++}>{label(n.value)}</button>
        }
      `,
      'src/routes/shout.ts': 'import { shoutInWorker } from \'../lib/shared\'\nexport async function GET(): Promise<Response> { return new Response(await shoutInWorker(\'hi\')) }\n',
      'src/routes/index.tsx': 'import Counter from \'../components/Counter\'\nexport default function Home() { return <Counter /> }\n',
    }
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const { dir, manifest } = await builtApp(files)
      expect(manifest.workers).toEqual(['server/src/lib/shouter.worker.js'])
      const workerWarnings = warn.mock.calls.map(c => String(c[0])).filter(l => l.includes('[build/worker-url]'))
      expect(workerWarnings).toEqual([])
      expect(await shoutedBy(start(dir), dir)).toBe('HI!')
    }
    finally {
      warn.mockRestore()
    }
  }, 60_000)

  it('ignores a browser-only worker helper imported exclusively by an island (#570)', async () => {
    const files: Record<string, string> = {
      'src/routes/index.tsx': 'import Counter from \'../components/Counter\'\nexport default function Home() { return <Counter /> }\n',
      'src/components/browser-helper.ts': 'export const start = () => new Worker(new URL(\'./count.worker.ts\', import.meta.url))\n',
      'src/components/Counter.tsx': `
        import { onMount, signal } from 'prunelle'
        import { start } from './browser-helper'
        export default function Counter() {
          const n = signal(0)
          onMount(() => { start() })
          return <button type="button" onClick={() => n.value++}>{n.value}</button>
        }
      `,
    }
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const { manifest } = await builtApp(files)
      expect(manifest.workers).toBeUndefined()
      expect(warn.mock.calls.map(c => String(c[0])).filter(l => l.includes('[build/worker-url]'))).toEqual([])
    }
    finally {
      warn.mockRestore()
    }
  }, 30_000)

  it('rewrites only real Worker AST spans, leaving matching comments and string literals untouched (#570)', async () => {
    const files: Record<string, string> = {
      ...WORKER_APP,
      'src/lib/shouter.ts': `
        // new Worker(new URL('./shouter.worker.ts', import.meta.url))
        export const EXAMPLE = "new Worker(new URL('./shouter.worker.ts', import.meta.url))"
        ${shouter('./shouter.worker.ts')}
      `,
      'src/routes/shout.ts': `
        import { EXAMPLE, shoutInWorker } from '../lib/shouter'
        export async function GET(): Promise<Response> { return new Response(\`\${await shoutInWorker('hi')}|example=\${EXAMPLE}\`) }
      `,
    }
    const { dir } = await builtApp(files)
    expect(await shoutedBy(start(dir), dir)).toBe('HI!|example=new Worker(new URL(\'./shouter.worker.ts\', import.meta.url))')
  }, 30_000)

  it('keeps a sibling workspace worker inside dist/server under prunelle start and --compile (#602)', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'prunelle-602-'))
    tempDirs.push(workspace)
    const appDir = join(workspace, 'apps/web')
    const pkgDir = join(workspace, 'packages/shared')
    mkdirSync(join(appDir, 'src/routes'), { recursive: true })
    mkdirSync(join(appDir, 'node_modules'), { recursive: true })
    mkdirSync(pkgDir, { recursive: true })
    symlinkSync(prunelleDir, join(appDir, 'node_modules/prunelle'))
    writeFileSync(join(pkgDir, 'shout.ts'), SHOUT)
    writeFileSync(join(pkgDir, 'math.worker.ts'), 'import { shout } from \'./shout\'\nself.onmessage = (event: MessageEvent<string>) => postMessage(shout(event.data))\n')
    writeFileSync(join(pkgDir, 'pool.ts'), shouter('./math.worker.ts'))
    writeFileSync(join(appDir, 'src/routes/shout.ts'), 'import { shoutInWorker } from \'../../../../packages/shared/pool\'\nexport async function GET(): Promise<Response> { return new Response(await shoutInWorker(\'hi\')) }\n')
    writeFileSync(join(appDir, 'src/routes/index.tsx'), HOME)

    const manifest = await build({ root: appDir })
    expect(manifest.workers).toBeDefined()
    expect(manifest.workers!.every(w => w.startsWith('server/') && !w.includes('..'))).toBe(true)
    expect(await shoutedBy(start(appDir), appDir)).toBe('HI!')

    const binPath = join(appDir, 'server-bin')
    await build({ root: appDir, compile: binPath })
    expect(await shoutedBy([binPath], appDir)).toBe('HI!')
  }, 90_000)
})
