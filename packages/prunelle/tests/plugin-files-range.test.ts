import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'bun:test'
import { createFiles, diskFiles, memoryFiles } from '../../plugin-files/src/index'
import { testApp } from '../src/test/index'

const SECRET = 'a-test-secret-that-is-long-enough-for-files'
const TEXT = '0123456789abcdefghij\n'
const dirs: string[] = []

afterAll(() => {
  for (const dir of dirs)
    rmSync(dir, { recursive: true, force: true })
})

function appRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'prunelle-files-range-'))
  dirs.push(dir)
  mkdirSync(join(dir, 'src/routes'), { recursive: true })
  writeFileSync(join(dir, 'src/routes/index.tsx'), 'export default function Home() { return <main>ok</main> }\n')
  return dir
}

describe('@prunellejs/files Range requests (#441)', () => {
  for (const kind of ['memory', 'disk'] as const) {
    it(`${kind}: answers one byte range with 206, an unsatisfiable one with 416, and serves everything else whole`, async () => {
      const root = appRoot()
      const files = createFiles({ store: kind === 'disk' ? diskFiles(join(root, 'storage')) : memoryFiles(), secret: SECRET, allow: ['text/plain'] })
      const key = await files.put(new TextEncoder().encode(TEXT), { key: 'notes.txt', public: true })
      await using app = await testApp({ root, plugins: [files] })
      const ask = async (range?: string, method = 'GET') => app.fetch(files.url(key), { method, headers: range === undefined ? {} : { range } })

      const whole = await ask()
      expect(whole.status).toBe(200)
      expect(whole.headers.get('accept-ranges')).toBe('bytes')

      const middle = await ask('bytes=2-5')
      expect(middle.status).toBe(206)
      expect(middle.headers.get('content-range')).toBe(`bytes 2-5/${TEXT.length}`)
      expect(middle.headers.get('content-length')).toBe('4')
      expect(await middle.text()).toBe('2345')

      expect(await (await ask('bytes=10-')).text()).toBe(TEXT.slice(10))
      expect(await (await ask('bytes=-4')).text()).toBe(TEXT.slice(-4))
      expect(await (await ask('bytes=18-9999')).text()).toBe(TEXT.slice(18))

      const past = await ask(`bytes=${TEXT.length}-`)
      expect(past.status).toBe(416)
      expect(past.headers.get('content-range')).toBe(`bytes */${TEXT.length}`)
      expect((await ask('bytes=5-2')).status).toBe(200)

      for (const range of ['bytes=0-1,4-5', 'items=0-1', 'bytes=a-b', 'bytes=']) {
        const res = await ask(range)
        expect(res.status).toBe(200)
        expect(await res.text()).toBe(TEXT)
      }

      const head = await ask('bytes=2-5', 'HEAD')
      expect(head.status).toBe(200)
      expect(head.headers.get('accept-ranges')).toBe('bytes')
    })
  }
})
