// #566: a Worker a server module starts by `new Worker(new URL('./x.ts', import.meta.url))` runs in `prunelle start` and in a `--compile` binary.

import type { Subprocess } from 'bun'
import { afterAll, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build } from '../src/build/index'

const prunelleDir = join(import.meta.dir, '..')
const tempDirs: string[] = []
afterAll(() => {
  for (const d of tempDirs)
    rmSync(d, { recursive: true, force: true })
})

// A route that answers from a Worker started in a module outside the routes folder, the worker importing a helper.
async function builtApp(compile?: string): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'prunelle-566-'))
  tempDirs.push(dir)
  const files: Record<string, string> = {
    'src/lib/shout.ts': 'export const shout = (text: string): string => `${text.toUpperCase()}!`\n',
    'src/lib/shouter.worker.ts': 'import { shout } from \'./shout\'\nself.onmessage = (event: MessageEvent<string>) => postMessage(shout(event.data))\n',
    'src/lib/shouter.ts': `
      export function shoutInWorker(text: string): Promise<string> {
        const worker = new Worker(new URL('./shouter.worker.ts', import.meta.url))
        return new Promise((resolve, reject) => {
          worker.onmessage = (event) => { worker.terminate(); resolve(event.data) }
          worker.onerror = (event) => { worker.terminate(); reject(new Error(event.message)) }
          worker.postMessage(text)
        })
      }
    `,
    'src/routes/shout.ts': 'import { shoutInWorker } from \'../lib/shouter\'\nexport async function GET(): Promise<Response> { return new Response(await shoutInWorker(\'hi\')) }\n',
    'src/routes/index.tsx': 'export default function Home() { return <p>Home</p> }\n',
  }
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(join(dir, file, '..'), { recursive: true })
    writeFileSync(join(dir, file), text)
  }
  await build({ root: dir, ...(compile !== undefined ? { compile: join(dir, compile) } : {}) })
  return dir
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

describe('a server module starting a Worker by URL (#566)', () => {
  it('answers from the Worker under prunelle start', async () => {
    const dir = await builtApp()
    const proc = Bun.spawn(['bun', join(prunelleDir, 'src/cli/index.ts'), 'start', dir, '--port', '0'], { stdout: 'pipe', stderr: 'pipe' })
    try {
      const url = await listeningUrl(proc)
      expect(await (await fetch(`${url}/shout`)).text()).toBe('HI!')
    }
    finally {
      proc.kill()
      await proc.exited
    }
  }, 30_000)

  it('answers from the Worker in a --compile binary', async () => {
    const dir = await builtApp('server-bin')
    const proc = Bun.spawn([join(dir, 'server-bin')], { cwd: dir, env: { ...process.env, PORT: '0', HOST: '127.0.0.1' }, stdout: 'pipe', stderr: 'pipe' })
    try {
      const url = await listeningUrl(proc)
      expect(await (await fetch(`${url}/shout`)).text()).toBe('HI!')
    }
    finally {
      proc.kill()
      await proc.exited
    }
  }, 60_000)
})
