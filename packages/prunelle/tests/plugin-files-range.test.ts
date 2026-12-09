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

describe('@prunellejs/files Range seeks and If-Range (#441)', () => {
  it('asks the disk store for the slice of a range near the end of a large file instead of streaming from the start', async () => {
    const root = appRoot()
    const inner = diskFiles(join(root, 'storage'))
    const asked: Array<[number, number]> = []
    let wholeBodies = 0
    const store = {
      ...inner,
      async open(key: string) {
        const opened = await inner.open!(key)
        if (opened === undefined)
          return undefined
        return {
          meta: opened.meta,
          body: () => {
            wholeBodies++
            return opened.body()
          },
          slice: (range: { start: number, end: number }) => {
            asked.push([range.start, range.end])
            return opened.slice!(range)
          },
        }
      },
    }
    const files = createFiles({ store, secret: SECRET, allow: ['text/plain'] })
    const size = 4 * 1024 * 1024
    const bytes = new TextEncoder().encode('x'.repeat(size))
    bytes.set(new TextEncoder().encode('0123456789'), size - 20)
    const key = await files.put(bytes, { key: 'big.txt', public: true })
    await using app = await testApp({ root, plugins: [files] })

    const res = await app.fetch(files.url(key), { headers: { range: `bytes=${size - 20}-${size - 11}` } })
    expect(res.status).toBe(206)
    expect(await res.text()).toBe('0123456789')
    expect(asked).toEqual([[size - 20, size - 11]])
    expect(wholeBodies).toBe(0)
  })

  it('honours Range only when If-Range holds this file\'s etag, and sends the whole file otherwise', async () => {
    const root = appRoot()
    const files = createFiles({ store: diskFiles(join(root, 'storage')), secret: SECRET, allow: ['text/plain'] })
    const key = await files.put(new TextEncoder().encode(TEXT), { key: 'notes.txt', public: true })
    const etag = `"${(await files.stat(key))!.etag}"`
    await using app = await testApp({ root, plugins: [files] })

    const same = await app.fetch(files.url(key), { headers: { 'range': 'bytes=2-5', 'if-range': etag } })
    expect(same.status).toBe(206)
    expect(await same.text()).toBe('2345')

    const other = await app.fetch(files.url(key), { headers: { 'range': 'bytes=2-5', 'if-range': '"another-version"' } })
    expect(other.status).toBe(200)
    expect(await other.text()).toBe(TEXT)
  })
})

describe('@prunellejs/files Range on a streamed body (#441)', () => {
  it('reads a streamed file only up to the end of the range, never the whole file', async () => {
    const root = appRoot()
    const inner = memoryFiles()
    const size = 4 * 1024 * 1024
    const chunk = 64 * 1024
    let pulled = 0
    // A store that streams, like the disk and S3 ones, counting what the server pulls.
    const store = {
      ...inner,
      async open(key: string) {
        const found = await inner.get(key)
        if (found === undefined)
          return undefined
        let at = 0
        return {
          meta: found,
          body: () => new ReadableStream<Uint8Array>({
            pull(controller) {
              if (at >= found.bytes.byteLength)
                return controller.close()
              const next = found.bytes.subarray(at, at + chunk)
              at += next.byteLength
              pulled += next.byteLength
              controller.enqueue(next)
            },
          }, { highWaterMark: 0 }),
        }
      },
    }
    const files = createFiles({ store, secret: SECRET, allow: ['text/plain'] })
    const bytes = new TextEncoder().encode('x'.repeat(size))
    bytes.set(new TextEncoder().encode('0123456789'), 100_000)
    const key = await files.put(bytes, { key: 'big.txt', public: true })
    await using app = await testApp({ root, plugins: [files] })

    const res = await app.fetch(files.url(key), { headers: { range: 'bytes=100000-100009' } })
    expect(res.status).toBe(206)
    expect(await res.text()).toBe('0123456789')
    expect(pulled).toBeLessThan(size / 4)
  })
})
