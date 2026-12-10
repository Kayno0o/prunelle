// `prunelle start` serves a new build from new worker processes: no module of an old build stays loaded, and a request held across the reload is answered (#437).

import { afterAll, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build } from '../src/build/index'

const repoRoot = join(import.meta.dir, '../../..')
const prunelleCli = join(repoRoot, 'packages/prunelle/src/cli/index.ts')
const tempDirs: string[] = []
afterAll(() => {
  for (const dir of tempDirs)
    rmSync(dir, { recursive: true, force: true })
})

function write(dir: string, file: string, text: string): void {
  mkdirSync(join(dir, file, '..'), { recursive: true })
  writeFileSync(join(dir, file), text)
}

// 3 MB of text in the route's module, different in each version, so a module kept loaded shows in the process's memory.
const BIG = 3_000_000
const who = (version: string): string => `export const BIG = '${version}${'x'.repeat(BIG)}'
export function GET() {
  return new Response([process.pid, '${version}', process.memoryUsage.rss(), BIG.length].join(' '))
}`

function app(): string {
  const dir = mkdtempSync(join(tmpdir(), 'prunelle-start-reload-'))
  tempDirs.push(dir)
  mkdirSync(join(dir, 'node_modules'), { recursive: true })
  symlinkSync(join(repoRoot, 'packages/prunelle'), join(dir, 'node_modules/prunelle'))
  write(dir, 'prunelle.config.ts', 'import { defineConfig } from \'prunelle/config\'\nexport default defineConfig({ lang: \'en\', compliance: { legalNotice: false } })\n')
  write(dir, 'src/routes/api/who.ts', who('v0'))
  write(dir, 'src/routes/index.tsx', 'import { Head } from \'prunelle\'\nexport default function Home() { return <><Head><title>Home</title></Head><h1>Home</h1></> }')
  return dir
}

function freePort(): number {
  using probe = Bun.serve({ port: 0, fetch: () => new Response() })
  return probe.port!
}

function start(dir: string, port: number, host?: string): Bun.Subprocess<'ignore', 'pipe', 'pipe'> {
  const env: Record<string, string | undefined> = { ...process.env, NODE_ENV: 'production' }
  delete env.PRUNELLE_FORM_SECRET
  delete env.AUTH_SECRET
  return Bun.spawn([process.execPath, prunelleCli, 'start', dir, '--port', String(port), ...(host === undefined ? [] : ['--host', host])], { env, stdout: 'pipe', stderr: 'pipe' })
}

async function until<T>(what: string, probe: () => Promise<T | undefined>, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await probe().catch(() => undefined)
    if (value !== undefined)
      return value
    if (Date.now() > deadline)
      throw new Error(`timed out waiting for ${what}`)
    await Bun.sleep(25)
  }
}

const ask = async (url: string): Promise<{ pid: number, version: string, rss: number }> => {
  const [pid, version, rss] = (await (await fetch(`${url}/api/who`, { headers: { connection: 'close' } })).text()).split(' ')
  return { pid: Number(pid), version: version!, rss: Number(rss) }
}

// A GET sent from 127.0.0.2: `fetch` cannot pick its source address, which a forwarded request would otherwise share with its client.
const getFrom = async (path: string, port: number, headers: Record<string, string> = {}): Promise<string> => new Promise((resolve, reject) => {
  request({ host: '127.0.0.1', port, path, localAddress: '127.0.0.2', headers: { connection: 'close', ...headers } }, (res) => {
    let text = ''
    res.on('data', (chunk: Buffer) => text += chunk)
    res.on('end', () => resolve(text))
  }).on('error', reject).end()
})

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  }
  catch {
    return false
  }
}

async function deploy(dir: string, url: string, version: string): Promise<{ pid: number, version: string, rss: number }> {
  write(dir, 'src/routes/api/who.ts', who(version))
  await build({ root: dir })
  return until(`${version} served`, async () => {
    const seen = await ask(url)
    return seen.version === version ? seen : undefined
  })
}

describe('prunelle start rolls its worker onto each new build (#437)', () => {
  it('keeps no module of an old build loaded: each deploy is a new process, and the old one is gone', async () => {
    const dir = app()
    await build({ root: dir })
    const port = freePort()
    const url = `http://127.0.0.1:${port}`
    const proc = start(dir, port)
    try {
      const first = await until('the server', async () => ask(url))
      const pids = [first.pid]
      let last = first
      for (let version = 1; version <= 6; version++) {
        last = await deploy(dir, url, `v${version}`)
        pids.push(last.pid)
      }
      expect(new Set(pids).size).toBe(pids.length)
      // Old workers drain their requests then stop.
      await until('the old workers gone', async () => pids.slice(0, -1).some(alive) ? undefined : true)
      // Loaded in one process, the six modules of 3 MB each would add 18 MB or more; a fresh worker holds one.
      expect(last.rss - first.rss).toBeLessThan(9_000_000)

      proc.kill('SIGTERM')
      expect(await proc.exited).toBe(0)
      expect(alive(last.pid)).toBe(false)
    }
    finally {
      proc.kill('SIGKILL')
    }
  }, 120_000)

  it('keeps the previous build answering when the new one fails to load, and rolls onto the next one that loads', async () => {
    const dir = app()
    const broken = join(dir, 'broken')
    write(dir, 'prunelle.config.ts', `import { existsSync } from 'node:fs'
import { defineConfig } from 'prunelle/config'
export default defineConfig({ lang: 'en', compliance: { legalNotice: false }, plugins: [{ name: 'maybe-broken', server() { if (existsSync(${JSON.stringify(broken)})) throw new Error('prunelle: this build is broken on purpose') } }] })
`)
    await build({ root: dir })
    const port = freePort()
    const url = `http://127.0.0.1:${port}`
    const proc = start(dir, port)
    const stderr = new Response(proc.stderr).text()
    try {
      const first = await until('the server', async () => ask(url))
      writeFileSync(broken, '')
      write(dir, 'src/routes/api/who.ts', who('v1'))
      await build({ root: dir })
      await Bun.sleep(1500)
      const during = await ask(url)
      expect([during.pid, during.version]).toEqual([first.pid, 'v0'])

      rmSync(broken)
      const next = await deploy(dir, url, 'v2')
      expect(next.pid).not.toBe(first.pid)
      proc.kill('SIGTERM')
      expect(await proc.exited).toBe(0)
      const errors = await stderr
      expect(errors).toContain('this build is broken on purpose')
      expect(errors).toContain('prunelle start: the build in dist/ failed to load, so the previous one keeps answering')
    }
    finally {
      proc.kill('SIGKILL')
    }
  }, 120_000)

  it('answers a request held open across the reload from the build that took it, and drops no other request', async () => {
    const dir = app()
    const started = join(dir, 'started')
    const release = join(dir, 'release')
    write(dir, 'src/routes/api/slow.ts', `import { existsSync, writeFileSync } from 'node:fs'
export async function GET() {
  writeFileSync(${JSON.stringify(started)}, '')
  while (!existsSync(${JSON.stringify(release)}))
    await Bun.sleep(10)
  return new Response('slow from v0')
}`)
    await build({ root: dir })
    const port = freePort()
    const url = `http://127.0.0.1:${port}`
    const proc = start(dir, port)
    try {
      await until('the server', async () => ask(url))
      const slow = fetch(`${url}/api/slow`, { headers: { connection: 'close' } })
      await until('the slow request taken', async () => existsSync(started) ? true : undefined)

      // Requests keep coming while the build is swapped in and the workers roll.
      const statuses: number[] = []
      let deploying = true
      // Half of them keep their connection alive, as browsers do: a request sent on to a new worker must leave the old one's connection.
      const loop = async (keepAlive: boolean): Promise<void> => {
        while (deploying) {
          const res = await fetch(`${url}/`, keepAlive ? {} : { headers: { connection: 'close' } })
          statuses.push(res.status)
          await res.text()
        }
      }
      const traffic = Promise.all(Array.from({ length: 8 }, async (_, i) => loop(i % 2 === 0)))
      write(dir, 'src/routes/api/who.ts', who('v1'))
      await build({ root: dir })
      await until('v1 served', async () => (await ask(url)).version === 'v1' ? true : undefined)
      deploying = false
      await traffic
      expect(statuses.length).toBeGreaterThan(0)
      expect(new Set(statuses)).toEqual(new Set([200]))

      writeFileSync(release, '')
      const res = await slow
      expect(res.status).toBe(200)
      expect(await res.text()).toBe('slow from v0')
    }
    finally {
      proc.kill('SIGKILL')
    }
  }, 120_000)

  it('answers a POST of a client that follows no redirect with the app\'s own answer across the reload, never a 3xx', async () => {
    const dir = app()
    write(dir, 'src/routes/api/hook.ts', 'export async function POST(ctx: { request: Request }) {\n  return new Response(`got ${await ctx.request.text()}`)\n}')
    await build({ root: dir })
    const port = freePort()
    const url = `http://127.0.0.1:${port}`
    const proc = start(dir, port)
    try {
      await until('the server', async () => ask(url))
      const answers: string[] = []
      let deploying = true
      const loop = async (keepAlive: boolean): Promise<void> => {
        while (deploying) {
          // A connection the kernel queued on the retired worker's socket at the instant it closes is reset, as with any listener that closes: the client sends the request again.
          const res = await fetch(`${url}/api/hook`, { method: 'POST', body: 'payload', redirect: 'manual', ...(keepAlive ? {} : { headers: { connection: 'close' } }) }).catch(() => undefined)
          if (res === undefined)
            continue
          answers.push(`${res.status} ${await res.text()}`)
          await Bun.sleep(5)
        }
      }
      const traffic = Promise.all(Array.from({ length: 8 }, async (_, i) => loop(i % 2 === 0)))
      write(dir, 'src/routes/api/who.ts', who('v1'))
      await build({ root: dir })
      await until('v1 served', async () => (await ask(url)).version === 'v1' ? true : undefined)
      // Past the retire grace, in which a request sent again may still reach the old worker.
      await Bun.sleep(1000)
      deploying = false
      await traffic
      expect(answers.length).toBeGreaterThan(0)
      expect(new Set(answers)).toEqual(new Set(['200 got payload']))
    }
    finally {
      proc.kill('SIGKILL')
    }
  }, 120_000)

  it('hands a held request to the new build with the client address it came from, and believes no one who sends the forward headers', async () => {
    const dir = app()
    write(dir, 'src/routes/api/ip.ts', 'export function GET(ctx: { ip?: string, request: Request }) {\n  return new Response([ctx.ip, ctx.request.headers.get(\'x-pru-forward-ip\'), ctx.request.headers.get(\'x-pru-forward-token\')].join(\' \'))\n}')
    await build({ root: dir })
    const port = freePort()
    const url = `http://127.0.0.1:${port}`
    // The client comes from 127.0.0.2, while a forwarded request reaches the new workers from 127.0.0.1: the answer shows the header was read.
    const proc = start(dir, port, '127.0.0.1')
    try {
      await until('the server', async () => ask(url))
      write(dir, 'src/routes/api/who.ts', who('v1'))
      await build({ root: dir })
      // Let the worker drain the inotify event for the rename before the request: the hold starts there.
      await Bun.sleep(20)
      expect(await getFrom('/api/ip', port)).toBe('127.0.0.2  ')
      await until('v1 served', async () => (await ask(url)).version === 'v1' ? true : undefined)

      // A connection the kernel queued on the retired worker's socket at the instant it closes is reset: the client sends the request again.
      const again = async (headers: Record<string, string>): Promise<string> => until('an answer', async () => getFrom('/api/ip', port, headers))
      expect(await again({ 'x-pru-forward-ip': '203.0.113.7', 'x-pru-forward-token': 'guess' })).toBe('127.0.0.2  ')
      expect(await again({ 'x-pru-forward-ip': '203.0.113.7' })).toBe('127.0.0.2  ')
    }
    finally {
      proc.kill('SIGKILL')
    }
  }, 120_000)
})
