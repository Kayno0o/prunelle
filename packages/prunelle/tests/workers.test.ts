// `prunelle start --workers <n>`: several processes on one port, one signing secret, each reloading a new build, stopped together (#339).

import { afterAll, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build } from '../src/build/index'
import { definePlugin } from '../src/plugins/index'
import { createServerFromEmbedded } from '../src/server/index'
import { parseWorkers, perProcessState, superviseWorkers, workerOf } from '../src/server/workers'

const repoRoot = join(import.meta.dir, '../../..')
const prunelleCli = join(repoRoot, 'packages/prunelle/src/cli/index.ts')
const tempDirs: string[] = []
afterAll(() => {
  for (const dir of tempDirs)
    rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'prunelle-workers-'))
  tempDirs.push(dir)
  return dir
}

function write(dir: string, file: string, text: string): void {
  mkdirSync(join(dir, file, '..'), { recursive: true })
  writeFileSync(join(dir, file), text)
}

async function until<T>(what: string, probe: () => Promise<T | undefined>, timeoutMs = 15_000): Promise<T> {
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

describe('#339 --workers: its value and the state each process keeps', () => {
  it('reads a whole number from 1, or auto as one per core', () => {
    expect(parseWorkers('4')).toBe(4)
    expect(parseWorkers('1')).toBe(1)
    expect(parseWorkers('auto', 8)).toBe(8)
    expect(parseWorkers('0')).toBeUndefined()
    expect(parseWorkers('1.5')).toBeUndefined()
    expect(parseWorkers('four')).toBeUndefined()
  })

  it('reads a worker\'s place from its environment', () => {
    expect(workerOf({ PRUNELLE_WORKER: '2/4' })).toEqual({ index: 2, count: 4 })
    expect(workerOf({})).toBeUndefined()
    expect(workerOf({ PRUNELLE_WORKER: '2' })).toBeUndefined()
  })

  it('lists rate limits, cached pages and each plugin\'s own state, and nothing once a store shares them', () => {
    const none = { store: undefined, limiters: 0, actionsRateLimited: false, cachedRoutes: false, plugins: [] }
    expect(perProcessState(none)).toEqual([])
    expect(perProcessState({ ...none, limiters: 1 })).toEqual(['each counts rate limits alone, so a client gets its limit once per process'])
    expect(perProcessState({ ...none, actionsRateLimited: true })).toEqual(['each counts rate limits alone, so a client gets its limit once per process'])
    expect(perProcessState({ ...none, cachedRoutes: true })).toEqual(['invalidateCache() drops a cached page in the process that ran it only'])
    expect(perProcessState({ ...none, plugins: [{}, { perProcess: 'publish() reaches the streams of its own process only' }] })).toEqual(['publish() reaches the streams of its own process only'])
    expect(perProcessState({ store: 'data/app.db', limiters: 0, actionsRateLimited: true, cachedRoutes: true, plugins: [{}] })).toEqual([])
  })

  it('lists a plugin\'s clause under a store too, for what it still keeps per process', () => {
    expect(perProcessState({ store: 'data/app.db', limiters: 0, actionsRateLimited: false, cachedRoutes: false, plugins: [{ perProcess: 'x' }] })).toEqual(['x'])
  })

  it('still lists the rate limits that count in memory when a store shares the rest', () => {
    expect(perProcessState({ store: 'data/app.db', limiters: 1, actionsRateLimited: true, cachedRoutes: true, plugins: [{}] })).toEqual(['each counts rate limits alone, so a client gets its limit once per process'])
  })
})

describe('#373 an app\'s --workers warning counts its own in-memory limiters only', () => {
  it('ignores the limiters of another app in the same process', async () => {
    const emptyApp = { manifest: { runtimeScript: undefined, styles: [], routes: [], actions: [], islands: {}, assets: [], publicFiles: [] }, modules: {}, assets: {}, dev: false }
    const counting = definePlugin({ name: 'counting', server: (api) => { api.rateLimiter({ max: 1, windowMs: 1000 }) } })
    const limited = await createServerFromEmbedded({ ...emptyApp, plugins: [counting] })
    const plain = await createServerFromEmbedded(emptyApp)
    try {
      expect(limited.perProcessState?.()).toEqual(['each counts rate limits alone, so a client gets its limit once per process'])
      expect(plain.perProcessState?.()).toEqual([])
    }
    finally {
      await limited.dispose?.()
      await plain.dispose?.()
    }
  })
})

describe('#339 the supervisor', () => {
  const env = { PATH: process.env.PATH }
  const script = (dir: string, body: string): string[] => {
    const file = join(dir, 'worker.ts')
    writeFileSync(file, body)
    return [process.execPath, file]
  }

  it('gives each worker its place and one secret, none when the app sets its own, and passes a stop signal on', async () => {
    const dir = tempDir()
    const command = script(dir, `import { appendFileSync } from 'node:fs'
process.on('SIGTERM', () => process.exit(Number(process.env.STOP_CODE ?? 0)))
process.send!('prunelle:ready')
setInterval(() => {}, 1000)
appendFileSync(${JSON.stringify(join(dir, 'log'))}, \`\${process.env.PRUNELLE_WORKER} \${process.env.PRUNELLE_WORKERS_SECRET ?? 'none'}\\n\`)`)
    const log = () => readFileSync(join(dir, 'log'), 'utf8').trim().split('\n').sort()

    const supervisor = superviseWorkers({ count: 2, command, env })
    const lines = await until('both workers', async () => existsLines(join(dir, 'log'), 2) ? log() : undefined)
    supervisor.stop()
    expect(await supervisor.exited).toBe(0)
    expect(lines.map(line => line.split(' ')[0])).toEqual(['1/2', '2/2'])
    const secrets = lines.map(line => line.split(' ')[1])
    expect(secrets[0]).toMatch(/^[0-9a-f]{64}$/)
    expect(secrets[1]).toBe(secrets[0])

    writeFileSync(join(dir, 'log'), '')
    const own = superviseWorkers({ count: 1, command, env: { ...env, PRUNELLE_FORM_SECRET: 'set', STOP_CODE: '7' } })
    await until('the worker', async () => existsLines(join(dir, 'log'), 1) ? true : undefined)
    own.stop()
    expect(await own.exited).toBe(7)
    expect(log()).toEqual(['1/1 none'])
  })

  it('starts again a worker that dies after it listened, and stops every worker when one dies before it listens, however late', async () => {
    const dir = tempDir()
    const logFile = join(dir, 'log')
    const command = script(dir, `import { appendFileSync, existsSync, readFileSync } from 'node:fs'
process.on('SIGTERM', () => process.exit(0))
if (process.env.READY === '1')
  process.send!('prunelle:ready')
const starts = existsSync(${JSON.stringify(logFile)}) ? readFileSync(${JSON.stringify(logFile)}, 'utf8').trim().split('\\n').filter(Boolean).length : 0
if (process.env.DIE_ONCE !== '1' || starts === 0)
  setTimeout(() => process.exit(3), Number(process.env.DIE_MS))
else
  setInterval(() => {}, 1000)
appendFileSync(${JSON.stringify(logFile)}, 'start\\n')`)
    const messages: string[] = []

    const served = superviseWorkers({ count: 1, command, env: { ...env, READY: '1', DIE_ONCE: '1', DIE_MS: '100' }, restartDelayMs: 10, log: message => messages.push(message) })
    await until('a restart', async () => existsLines(logFile, 2) ? true : undefined)
    served.stop()
    expect(await served.exited).toBe(0)
    expect(messages).toEqual(['prunelle start: worker 1 exited with code 3; starting it again'])

    messages.length = 0
    writeFileSync(logFile, '')
    // A slow migration or store connection can fail long after the start: the worker never listened, so it is not started again.
    const failing = superviseWorkers({ count: 2, command, env: { ...env, DIE_MS: '300' }, restartDelayMs: 10, log: message => messages.push(message) })
    expect(await failing.exited).toBe(3)
    expect(messages).toEqual(['prunelle start: worker 1 exited with code 3 before it listened, so every worker is stopped: its error is above'])
    expect(readFileSync(logFile, 'utf8')).toBe('start\n')
  })

  it('watches the served build before the worker goes on, so a deploy right after it listens is seen (#512)', async () => {
    const dir = tempDir()
    mkdirSync(join(dir, 'dist'))
    writeFileSync(join(dir, 'dist', 'index.html'), 'v1')
    const workersModule = join(import.meta.dir, '../src/server/workers.ts')
    const command = script(dir, `import { rmSync } from 'node:fs'
import { reportServing } from ${JSON.stringify(workersModule)}
process.on('SIGTERM', () => process.exit(0))
await reportServing({ root: ${JSON.stringify(dir)}, outDir: ${JSON.stringify(join(dir, 'dist'))}, isStatic: true })
process.send!('prunelle:ready')
rmSync(${JSON.stringify(join(dir, 'dist'))}, { recursive: true })
setInterval(() => {}, 1000)`)
    const messages: string[] = []
    const supervisor = superviseWorkers({ count: 1, command, env, log: message => messages.push(message) })
    try {
      await until('the missing build reported', async () => messages.some(m => m.includes('dist/ is missing or empty')) ? true : undefined, 10_000)
    }
    finally {
      supervisor.stop()
      await supervisor.exited
    }
  }, 20_000)

  it('stops every worker once the primary is killed, so none keeps the port', async () => {
    const dir = tempDir()
    const worker = script(dir, `import { appendFileSync } from 'node:fs'
import { followPrimary } from ${JSON.stringify(join(import.meta.dir, '../src/server/workers.ts'))}
const log = (line: string) => appendFileSync(${JSON.stringify(join(dir, 'log'))}, line + '\\n')
process.on('SIGTERM', () => { log('stopped ' + process.pid); process.exit(0) })
followPrimary()
process.send!('prunelle:ready')
setInterval(() => {}, 1000)
log('pid ' + process.pid)`)
    const primaryFile = join(dir, 'primary.ts')
    writeFileSync(primaryFile, `import { superviseWorkers } from ${JSON.stringify(join(import.meta.dir, '../src/server/workers.ts'))}
superviseWorkers({ count: 2, command: ${JSON.stringify(worker)}, env: { PATH: process.env.PATH } })`)
    const primary = Bun.spawn([process.execPath, primaryFile], { env, stdio: ['ignore', 'inherit', 'inherit'] })
    const lines = () => readFileSync(join(dir, 'log'), 'utf8').trim().split('\n')
    try {
      const pids = await until('both workers', async () => existsLines(join(dir, 'log'), 2) ? lines().map(line => line.split(' ')[1]) : undefined)
      primary.kill('SIGKILL')
      const stopped = await until('both workers stopped', async () => existsLines(join(dir, 'log'), 4) ? lines().slice(2) : undefined)
      expect(stopped.sort()).toEqual(pids.map(pid => `stopped ${pid}`).sort())
    }
    finally {
      primary.kill('SIGKILL')
    }
  })

  it('signs with the secret the primary gives only inside a worker, never with one left in a lone process\'s shell', () => {
    const secretOf = (extra: Record<string, string>): string => Bun.spawnSync([process.execPath, '-e', `import { startSecret } from ${JSON.stringify(join(import.meta.dir, '../src/server/app-secret.ts'))}; process.stdout.write(startSecret())`], { env: { ...env, PRUNELLE_WORKERS_SECRET: 'shared', ...extra } }).stdout.toString()
    expect(secretOf({ PRUNELLE_WORKER: '2/4' })).toBe('shared')
    expect(secretOf({})).toMatch(/^[0-9a-f]{64}$/)
  })

  it('refuses to start workers from inside a worker', () => {
    expect(() => superviseWorkers({ count: 2, command: ['false'], env: { ...env, PRUNELLE_WORKER: '1/2' } })).toThrow('prunelle: a worker of prunelle start --workers cannot start workers of its own: unset PRUNELLE_WORKER in the environment that runs prunelle start')
  })

  it('exits with the code of a worker that failed to start, and 0 for one a stop signal reached first, as Ctrl-C does', async () => {
    const command = script(tempDir(), 'process.exit(Number(process.env.EXIT_CODE))')
    expect(await superviseWorkers({ count: 1, command, env: { ...env, EXIT_CODE: '4' }, log: () => {} }).exited).toBe(4)
    const messages: string[] = []
    expect(await superviseWorkers({ count: 1, command, env: { ...env, EXIT_CODE: '0' }, log: message => messages.push(message) }).exited).toBe(0)
    expect(messages).toEqual(['prunelle start: worker 1 stopped before it listened, so every worker is stopped'])
  })
})

function existsLines(file: string, count: number): boolean {
  try {
    return readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).length >= count
  }
  catch {
    return false
  }
}

describe('#339 prunelle start --workers', () => {
  const WHO = (version: string) => `import { deriveKey, signPayload, startSecret } from 'prunelle/server'
export function GET() {
  return new Response([process.pid, '${version}', signPayload('test', 'x'), deriveKey('test', startSecret()).toString('hex'), (globalThis as { preloaded?: string }).preloaded ?? 'none'].join(' '))
}`

  function app(): string {
    const dir = tempDir()
    mkdirSync(join(dir, 'node_modules'), { recursive: true })
    symlinkSync(join(repoRoot, 'packages/prunelle'), join(dir, 'node_modules/prunelle'))
    write(dir, 'prunelle.config.ts', `import { defineConfig } from 'prunelle/config'\nexport default defineConfig({ lang: 'en', compliance: { legalNotice: false } })\n`)
    write(dir, 'src/routes/api/who.ts', WHO('v1'))
    write(dir, 'src/routes/index.tsx', `import { Head } from 'prunelle'\nexport const cache = '60s'\nexport default function Home() { return <><Head><title>Home</title></Head><h1>Home</h1></> }`)
    return dir
  }

  function freePort(): number {
    using probe = Bun.serve({ port: 0, fetch: () => new Response() })
    return probe.port!
  }

  function start(dir: string, args: string[], bunFlags: string[] = []) {
    const env: Record<string, string | undefined> = { ...process.env, NODE_ENV: 'production' }
    delete env.PRUNELLE_FORM_SECRET
    delete env.AUTH_SECRET
    return Bun.spawn([process.execPath, ...bunFlags, prunelleCli, 'start', dir, ...args], { env, stdout: 'pipe', stderr: 'pipe' })
  }

  // A new connection each time, so the kernel picks a process for each.
  async function who(url: string): Promise<string[]> {
    const res = await fetch(`${url}/api/who`, { headers: { connection: 'close' } })
    return (await res.text()).split(' ')
  }

  it('serves one port from several processes signing alike, each reloading a new build, all stopped by one SIGTERM', async () => {
    const dir = app()
    await build({ root: dir })
    const port = freePort()
    const url = `http://127.0.0.1:${port}`
    write(dir, 'preload.ts', `Object.assign(globalThis, { preloaded: 'yes' })\n`)
    const proc = start(dir, ['--port', String(port), '--workers', '2'], ['--preload', join(dir, 'preload.ts')])
    try {
      const answers = await until('both workers', async () => {
        const seen = await Promise.all(Array.from({ length: 40 }, () => who(url)))
        return new Set(seen.map(answer => answer[0])).size === 2 ? seen : undefined
      })
      expect(new Set(answers.map(answer => answer[2])).size).toBe(1)
      expect(new Set(answers.map(answer => answer[3])).size).toBe(1)
      // Bun's own flags reach every worker.
      expect(new Set(answers.map(answer => answer[4]))).toEqual(new Set(['yes']))
      const health = await Promise.all(Array.from({ length: 8 }, () => fetch(`${url}/_pru/health`, { headers: { connection: 'close' } })))
      expect(health.map(res => res.status)).toEqual([200, 200, 200, 200, 200, 200, 200, 200])

      write(dir, 'src/routes/api/who.ts', WHO('v2'))
      await build({ root: dir })
      await until('both workers on the new build', async () => {
        const seen = await Promise.all(Array.from({ length: 40 }, () => who(url)))
        return seen.every(answer => answer[1] === 'v2') && new Set(seen.map(answer => answer[0])).size === 2 ? true : undefined
      })

      proc.kill('SIGTERM')
      expect(await proc.exited).toBe(0)
      expect(await new Response(proc.stdout).text()).toBe(`prunelle server listening on http://127.0.0.1:${port} with 2 workers\nprunelle start: serving the new build in dist/\n`)
      // The first worker warns for both.
      expect((await new Response(proc.stderr).text()).split('\n').filter(line => line.includes('processes serve this app'))).toEqual(['prunelle start: 2 processes serve this app with no `store`, so invalidateCache() drops a cached page in the process that ran it only: set `store: \'data/app.db\'` in prunelle.config.ts to share them.'])
      // Every worker let go of the port.
      using again = Bun.serve({ port, hostname: '127.0.0.1', fetch: () => new Response() })
      expect(again.port).toBe(port)
    }
    finally {
      proc.kill('SIGKILL')
    }
  }, 60_000)

  it('refuses a port another prunelle start already serves, naming it (#548)', async () => {
    const dir = app()
    await build({ root: dir })
    const port = freePort()
    const first = start(dir, ['--port', String(port)])
    try {
      await until('the first server', async () => (await fetch(`http://127.0.0.1:${port}/_pru/health`)).ok ? true : undefined)
      const second = start(dir, ['--port', String(port)])
      expect(await second.exited).toBe(1)
      expect(await new Response(second.stderr).text()).toContain(`prunelle start: port ${port} is already in use`)
      expect((await fetch(`http://127.0.0.1:${port}/_pru/health`)).status).toBe(200)
    }
    finally {
      first.kill('SIGKILL')
    }
  }, 60_000)

  it('refuses a count that is not one, and port 0 with several workers', async () => {
    const dir = app()
    const bad = start(dir, ['--workers', '0'])
    expect(await bad.exited).toBe(2)
    expect(await new Response(bad.stderr).text()).toContain('invalid --workers "0"')

    const anyPort = start(dir, ['--port', '0', '--workers', '2'])
    expect(await anyPort.exited).toBe(1)
    expect(await new Response(anyPort.stderr).text()).toContain('--workers needs a fixed port')
  })
})
