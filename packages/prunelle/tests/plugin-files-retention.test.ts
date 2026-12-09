import type { FileMetadata, FileStore, S3ClientLike, S3FileLike, S3ListResultLike } from '../../plugin-files/src/index'
import { createHmac } from 'node:crypto'
import { afterAll, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createFiles, diskFiles, memoryFiles, s3Files } from '../../plugin-files/src/index'
import { testApp } from '../src/test/index'

// #314: erasure of orphans, cache policy, anonymous probing, signing key and serving cost of `@prunellejs/files`.

const TEST_SECRET = '0123456789abcdef0123456789abcdef-files-test'
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D])
const JPEG_BYTES = new Uint8Array([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46])

const tempDirs: string[] = []
function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}
afterAll(() => {
  for (const d of tempDirs)
    rmSync(d, { recursive: true, force: true })
})

/** A site root with one page, enough for `testApp` to mount the files plugin. */
function makeRoot(): string {
  const dir = makeTemp('prunelle-files-314-')
  mkdirSync(join(dir, 'src/routes'), { recursive: true })
  writeFileSync(join(dir, 'src/routes/index.tsx'), 'export default function Home() { return <main>ok</main> }\n')
  return dir
}

function createMockS3Client(failWrite?: (path: string) => boolean): S3ClientLike & { objects: Map<string, Uint8Array>, requests: string[] } {
  const objects = new Map<string, Uint8Array>()
  const requests: string[] = []
  const makeFile = (path: string): S3FileLike => ({
    async exists() {
      requests.push('exists')
      return objects.has(path)
    },
    async arrayBuffer() {
      requests.push('read')
      const data = objects.get(path)
      if (data === undefined) {
        const err = new Error(`NoSuchKey: ${path}`) as Error & { code: string }
        err.code = 'NoSuchKey'
        throw err
      }
      return data.slice().buffer
    },
    async text() {
      return new TextDecoder().decode(await this.arrayBuffer())
    },
    async write(data: Uint8Array | string) {
      if (failWrite?.(path) === true)
        throw new Error('network down')
      const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : new Uint8Array(data)
      objects.set(path, bytes)
      return bytes.byteLength
    },
    async delete() {
      requests.push('delete')
      objects.delete(path)
    },
  })
  return {
    objects,
    requests,
    file: makeFile,
    async list(input) {
      requests.push('list')
      const prefix = input?.prefix ?? ''
      const keys = [...objects.keys()].filter(k => k.startsWith(prefix)).sort().slice(0, input?.maxKeys)
      const result: S3ListResultLike = { contents: keys.map(key => ({ key })), isTruncated: false }
      return result
    },
    async delete(path: string) {
      requests.push('delete')
      objects.delete(path)
    },
    presign: (path, options) => `https://s3.test/${path}?expires=${options?.expiresIn}`,
  }
}

const sidecar = (key: string, bytes: Uint8Array, contentType: string, extra: Record<string, unknown> = {}): string => JSON.stringify({ key, contentType, size: bytes.byteLength, etag: 'abc', public: true, updatedAt: 1, ...extra })

describe('files: the S3 layout keeps bytes and metadata in one object (#441)', () => {
  it('writes one object per file and reads metadata from a listing, not from a request per file', async () => {
    const client = createMockS3Client()
    const files = createFiles({ store: s3Files({ prefix: 'app', client }), secret: TEST_SECRET })
    for (let i = 0; i < 5; i++)
      await files.put(PNG_BYTES, { key: `users/42/${i}.png`, public: true })
    expect(client.objects.size).toBe(5)
    expect([...client.objects.keys()].some(path => path.includes('/meta/'))).toBe(false)
    client.requests.length = 0
    const listed = await files.list('users/42')
    expect(listed.map(m => [m.key, m.contentType, m.size, m.public])).toEqual([0, 1, 2, 3, 4].map(i => [`users/42/${i}.png`, 'image/png', PNG_BYTES.byteLength, true]))
    expect(client.requests).toEqual(['list'])
  })

  it('removes the object a concurrent put left behind, on the next read of the key (#441)', async () => {
    const client = createMockS3Client()
    const files = createFiles({ store: s3Files({ prefix: 'app', client }), secret: TEST_SECRET })
    await Promise.all([files.put(PNG_BYTES, { key: 'a/race.png' }), files.put(JPEG_BYTES, { key: 'a/race.png' })])
    expect(client.objects.size).toBe(2)
    const current = await files.stat('a/race.png')
    expect(client.objects.size).toBe(1)
    expect([...client.objects.keys()][0]).toContain(`.${current!.etag}.`)
    expect((await files.get('a/race.png'))!.contentType).toBe(current!.contentType)
  })

  it('erases a prefix with one delete per file and no existence probe', async () => {
    const client = createMockS3Client()
    const files = createFiles({ store: s3Files({ prefix: 'app', client }), secret: TEST_SECRET })
    for (let i = 0; i < 5; i++)
      await files.put(PNG_BYTES, { key: `users/42/${i}.png` })
    await files.put(PNG_BYTES, { key: 'users/420/keep.png' })
    client.requests.length = 0
    expect(await files.deleteWhere('users/42')).toBe(5)
    expect(client.requests.filter(r => r === 'delete')).toHaveLength(5)
    expect(client.requests).not.toContain('exists')
    expect((await files.list('')).map(m => m.key)).toEqual(['users/420/keep.png'])
  })

  it('keeps the old file whole when an overwrite fails, and the new one after it succeeds', async () => {
    let failing = false
    const client = createMockS3Client(() => failing)
    const files = createFiles({ store: s3Files({ prefix: 'app', client }), secret: TEST_SECRET })
    await files.put(PNG_BYTES, { key: 'a/fixed.png', public: true })
    failing = true
    await expect(files.put(JPEG_BYTES, { key: 'a/fixed.png', public: false })).rejects.toThrow('network down')
    failing = false
    const kept = await files.get('a/fixed.png')
    expect([kept!.contentType, kept!.public, Array.from(kept!.bytes)]).toEqual(['image/png', true, Array.from(PNG_BYTES)])
    await files.put(JPEG_BYTES, { key: 'a/fixed.png', public: false })
    const next = await files.get('a/fixed.png')
    expect([next!.contentType, next!.public]).toEqual(['image/jpeg', false])
    expect(client.objects.size).toBe(1)
  })

  it('keeps a key and the keys under it apart', async () => {
    const client = createMockS3Client()
    const files = createFiles({ store: s3Files({ prefix: 'app', client }), secret: TEST_SECRET })
    await files.put(PNG_BYTES, { key: 'a/b.png' })
    await files.put(JPEG_BYTES, { key: 'a/b.png/c.jpg' })
    expect((await files.stat('a/b.png'))!.contentType).toBe('image/png')
    expect((await files.list('')).map(m => m.key)).toEqual(['a/b.png', 'a/b.png/c.jpg'])
    expect(await files.delete('a/b.png')).toBe(true)
    expect((await files.list('')).map(m => m.key)).toEqual(['a/b.png/c.jpg'])
  })

  it('still reads, lists, overwrites and erases what 0.11 wrote with a meta sidecar', async () => {
    const client = createMockS3Client()
    client.objects.set('app/objects/old/a.png', PNG_BYTES)
    client.objects.set('app/meta/old/a.png.json', new TextEncoder().encode(sidecar('old/a.png', PNG_BYTES, 'image/png')))
    client.objects.set('app/objects/old/b.png', PNG_BYTES)
    client.objects.set('app/meta/old/b.png.json', new TextEncoder().encode(sidecar('old/b.png', PNG_BYTES, 'image/png')))
    const files = createFiles({ store: s3Files({ prefix: 'app', client }), secret: TEST_SECRET })
    await files.put(JPEG_BYTES, { key: 'new/c.jpg' })
    expect((await files.get('old/a.png'))!.contentType).toBe('image/png')
    expect((await files.list('')).map(m => m.key)).toEqual(['new/c.jpg', 'old/a.png', 'old/b.png'])
    await files.put(JPEG_BYTES, { key: 'old/a.png' })
    expect((await files.get('old/a.png'))!.contentType).toBe('image/jpeg')
    expect([...client.objects.keys()].filter(path => path.includes('old/a.png') && !path.includes('/blobs/'))).toEqual([])
    expect(await files.delete('old/b.png')).toBe(true)
    expect(await files.deleteWhere('old')).toBe(1)
    expect([...client.objects.keys()].every(path => path.includes('/blobs/new/'))).toBe(true)
  })

  it('redirects to a presigned URL when asked, and keeps proxying what a browser would run', async () => {
    const client = createMockS3Client()
    const files = createFiles({ store: s3Files({ prefix: 'app', client, redirect: 30 }), secret: TEST_SECRET, allow: ['image/png', 'application/pdf'] })
    await files.put(PNG_BYTES, { key: 'a/pic.png', public: true })
    await files.put(new TextEncoder().encode('%PDF-1.7\n'), { key: 'a/doc.pdf', public: true })
    await using app = await testApp({ root: makeRoot(), plugins: [files] })
    const res = await app.fetch(files.url('a/pic.png'), { redirect: 'manual' })
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toMatch(/^https:\/\/s3\.test\/app\/blobs\/a\/pic\.png\/.*\?expires=30$/)
    expect(res.headers.get('cache-control')).toBe('private, no-store')
    const pdf = await app.fetch(files.url('a/doc.pdf'), { redirect: 'manual' })
    expect(pdf.status).toBe(200)
    expect(pdf.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox")
  })
})

describe('files: an object whose metadata write failed is still erased (#314)', () => {
  it('s3: deleteWhere removes an object that has no metadata', async () => {
    const client = createMockS3Client()
    const files = createFiles({ store: s3Files({ prefix: 'app', client }), secret: TEST_SECRET })
    client.objects.set('app/objects/users/42/orphan.png', PNG_BYTES)
    expect(await files.deleteWhere('users/42')).toBe(1)
    expect([...client.objects.keys()]).toEqual([])
  })

  it('disk: deleteWhere removes an object that has no metadata', async () => {
    const dir = makeTemp('prunelle-files-314-disk-')
    const files = createFiles({ store: diskFiles(dir), secret: TEST_SECRET })
    mkdirSync(join(dir, 'objects/users/42'), { recursive: true })
    writeFileSync(join(dir, 'objects/users/42/orphan.png'), PNG_BYTES)
    mkdirSync(join(dir, 'objects/users/420'), { recursive: true })
    writeFileSync(join(dir, 'objects/users/420/other.png'), PNG_BYTES)
    expect(await files.deleteWhere('users/42')).toBe(1)
    expect(await Bun.file(join(dir, 'objects/users/42/orphan.png')).exists()).toBe(false)
    expect(await Bun.file(join(dir, 'objects/users/420/other.png')).exists()).toBe(true)
  })
})

describe('files: public cache policy (#314)', () => {
  it('caches a generated key immutable and revalidates a file under an explicit key', async () => {
    const files = createFiles({ store: memoryFiles(), secret: TEST_SECRET })
    const generated = await files.put(PNG_BYTES, { prefix: 'a', public: true })
    await files.put(PNG_BYTES, { key: 'a/fixed.png', public: true })
    await using app = await testApp({ root: makeRoot(), plugins: [files] })
    expect((await app.get(files.url(generated))).headers.get('cache-control')).toBe('public, max-age=31536000, immutable')
    const fixed = await app.get(files.url('a/fixed.png'))
    expect(fixed.headers.get('cache-control')).toBe('public, no-cache')
    // The same key overwritten keeps being revalidated, so a browser never holds the old bytes for a year.
    await files.put(JPEG_BYTES, { key: 'a/fixed.png', public: true })
    const after = await app.get(files.url('a/fixed.png'))
    expect(after.headers.get('content-type')).toBe('image/jpeg')
    expect(after.headers.get('cache-control')).toBe('public, no-cache')
  })

  it('applies an explicit publicCacheControl to every public file', async () => {
    const files = createFiles({ store: memoryFiles(), secret: TEST_SECRET, publicCacheControl: 'public, max-age=60' })
    await files.put(PNG_BYTES, { key: 'a/fixed.png', public: true })
    await using app = await testApp({ root: makeRoot(), plugins: [files] })
    expect((await app.get(files.url('a/fixed.png'))).headers.get('cache-control')).toBe('public, max-age=60')
  })
})

describe('files: an unsigned request does not reveal whether a private key exists (#314)', () => {
  it('answers a private key and a missing key with the same 403', async () => {
    const files = createFiles({ store: memoryFiles(), secret: TEST_SECRET })
    await files.put(PNG_BYTES, { key: 'users/42/secret.png', public: false })
    await using app = await testApp({ root: makeRoot(), plugins: [files] })
    const present = await app.get(files.url('users/42/secret.png'))
    const absent = await app.get(files.url('users/42/nothing.png'))
    expect(absent.status).toBe(403)
    expect(absent.status).toBe(present.status)
    expect(await absent.text()).toBe(await present.text())
    const headersOf = (res: Response): Array<[string, string]> => [...res.headers].filter(([name]) => name !== 'x-request-id').sort()
    expect(headersOf(absent)).toEqual(headersOf(present))
  })

  it('still answers 404 to a valid signature on a missing key', async () => {
    const files = createFiles({ store: memoryFiles(), secret: TEST_SECRET })
    await using app = await testApp({ root: makeRoot(), plugins: [files] })
    expect((await app.get(files.signedUrl('users/42/nothing.png', '5m'))).status).toBe(404)
  })
})

describe('files: signed URLs use a key derived for that purpose (#314)', () => {
  it('rejects a signature made with the raw secret and accepts its own', () => {
    const files = createFiles({ store: memoryFiles(), secret: TEST_SECRET })
    const url = new URL(files.signedUrl('users/42/a.png', '5m'), 'http://x')
    const exp = url.searchParams.get('exp')!
    const sig = url.searchParams.get('sig')!
    expect(files.verifySignedUrl('users/42/a.png', exp, sig)).toBe(true)
    const raw = createHmac('sha256', TEST_SECRET).update(`${exp}\nusers/42/a.png`).digest('base64url')
    expect(sig).not.toBe(raw)
    expect(files.verifySignedUrl('users/42/a.png', exp, raw)).toBe(false)
  })
})

describe('files: serving costs one store lookup and streams the body (#314)', () => {
  it('opens the file once, never calls stat or get, and streams what open hands back', async () => {
    const inner = memoryFiles()
    const calls: string[] = []
    const store: FileStore = {
      kind: 'memory',
      put: r => inner.put(r),
      get: (k) => { calls.push('get'); return inner.get(k) },
      stat: (k) => { calls.push('stat'); return inner.stat(k) },
      delete: k => inner.delete(k),
      list: p => inner.list(p),
      open: async (k) => {
        calls.push('open')
        const meta = await inner.stat(k) as FileMetadata | undefined
        if (meta === undefined)
          return undefined
        return {
          meta,
          body: () => new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(PNG_BYTES.slice(0, 4))
              controller.enqueue(PNG_BYTES.slice(4))
              controller.close()
            },
          }),
        }
      },
    }
    // `stat` above is the inner store's own; only the wrapper's counts.
    const files = createFiles({ store, secret: TEST_SECRET })
    await files.put(PNG_BYTES, { key: 'a/pic.png', public: true })
    await using app = await testApp({ root: makeRoot(), plugins: [files] })
    calls.length = 0
    const res = await app.get(files.url('a/pic.png'))
    expect(res.status).toBe(200)
    expect(res.headers.get('content-length')).toBe(String(PNG_BYTES.byteLength))
    expect(Array.from(new Uint8Array(await res.arrayBuffer()))).toEqual(Array.from(PNG_BYTES))
    expect(calls).toEqual(['open'])

    calls.length = 0
    const etag = res.headers.get('etag')!
    expect((await app.get(files.url('a/pic.png'), { 'if-none-match': etag })).status).toBe(304)
    expect(calls).toEqual(['open'])
  })

  it('looks a store without open() up once with get()', async () => {
    const inner = memoryFiles()
    const calls: string[] = []
    const store: FileStore = {
      kind: 'memory',
      put: r => inner.put(r),
      get: (k) => { calls.push('get'); return inner.get(k) },
      stat: (k) => { calls.push('stat'); return inner.stat(k) },
      delete: k => inner.delete(k),
      list: p => inner.list(p),
    }
    const files = createFiles({ store, secret: TEST_SECRET })
    await files.put(PNG_BYTES, { key: 'a/pic.png', public: true })
    await using app = await testApp({ root: makeRoot(), plugins: [files] })
    calls.length = 0
    expect((await app.get(files.url('a/pic.png'))).status).toBe(200)
    expect(calls).toEqual(['get'])
  })

  it('streams a disk file and a missing disk file is a 404 for a signer', async () => {
    const files = createFiles({ store: diskFiles(makeTemp('prunelle-files-314-serve-')), secret: TEST_SECRET })
    await files.put(PNG_BYTES, { key: 'a/pic.png', public: true })
    await using app = await testApp({ root: makeRoot(), plugins: [files] })
    const res = await app.get(files.url('a/pic.png'))
    expect(res.status).toBe(200)
    expect(Array.from(new Uint8Array(await res.arrayBuffer()))).toEqual(Array.from(PNG_BYTES))
    expect((await app.get(files.signedUrl('a/none.png', '5m'))).status).toBe(404)
  })

  it('serves HEAD via stat() alone without opening a stream or reading bytes (#387)', async () => {
    const inner = memoryFiles()
    const calls: string[] = []
    const store: FileStore = {
      kind: 'memory',
      put: r => inner.put(r),
      get: (k) => { calls.push('get'); return inner.get(k) },
      stat: (k) => { calls.push('stat'); return inner.stat(k) },
      delete: k => inner.delete(k),
      list: p => inner.list(p),
      open: async (k) => {
        calls.push('open')
        const meta = await inner.stat(k) as FileMetadata | undefined
        return meta === undefined ? undefined : { meta, body: () => { calls.push('body'); return PNG_BYTES } }
      },
    }
    const files = createFiles({ store, secret: TEST_SECRET, allow: ['image/png', 'application/pdf'] })
    await files.put(PNG_BYTES, { key: 'a/pic.png', public: true })
    await files.put(new TextEncoder().encode('%PDF-1.7\n'), { key: 'a/doc.pdf', public: false })
    await using app = await testApp({ root: makeRoot(), plugins: [files] })

    calls.length = 0
    const headPub = await app.fetch(files.url('a/pic.png'), { method: 'HEAD' })
    expect(headPub.status).toBe(200)
    expect(headPub.headers.get('content-type')).toBe('image/png')
    expect(headPub.headers.get('content-length')).toBe(String(PNG_BYTES.byteLength))
    expect(headPub.headers.get('x-content-type-options')).toBe('nosniff')
    expect(headPub.headers.get('cache-control')).toBe('public, no-cache')
    expect((await headPub.arrayBuffer()).byteLength).toBe(0)
    expect(calls).toEqual(['stat'])

    // Conditional HEAD 304
    calls.length = 0
    const etag = headPub.headers.get('etag')!
    const head304 = await app.fetch(files.url('a/pic.png'), { method: 'HEAD', headers: { 'if-none-match': etag } })
    expect(head304.status).toBe(304)
    expect(calls).toEqual(['stat'])

    // Private active-type HEAD with signed URL keeps attachment & sandbox CSP, still uses stat() only
    calls.length = 0
    const headPriv = await app.fetch(files.signedUrl('a/doc.pdf', '5m'), { method: 'HEAD' })
    expect(headPriv.status).toBe(200)
    expect(headPriv.headers.get('content-type')).toBe('application/pdf')
    expect(headPriv.headers.get('content-disposition')).toContain('attachment;')
    expect(headPriv.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox")
    expect(headPriv.headers.get('cache-control')).toBe('private, no-store')
    expect(calls).toEqual(['stat'])

    // Unsigned private or missing HEAD -> 403, signed missing HEAD -> 404
    expect((await app.fetch(files.url('a/doc.pdf'), { method: 'HEAD' })).status).toBe(403)
    expect((await app.fetch(files.url('a/missing.png'), { method: 'HEAD' })).status).toBe(403)
    expect((await app.fetch(files.signedUrl('a/missing.png', '5m'), { method: 'HEAD' })).status).toBe(404)
  })
})
