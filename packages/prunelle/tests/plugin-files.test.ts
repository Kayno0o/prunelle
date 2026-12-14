import type { FileStore, S3ClientLike, S3FileLike, S3ListResultLike } from '../../plugin-files/src/index'
import type { ProcessingDeclaration } from '../src/plugins/types'
import { afterAll, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createFiles,
  diskFiles,
  FilesError,
  memoryFiles,
  mimeMatchesAllowlist,
  normalizeFileKey,
  normalizeFilePrefix,
  parseTtlSeconds,
  s3Files,
  sniffMime,
} from '../../plugin-files/src/index'
import { formatAttachmentDisposition } from '../../plugin-files/src/keys'
import { build } from '../src/build/index'
import { definePlugin, registerUserDataService, USER_DATA_SERVICE } from '../src/plugins/public'
import { testApp } from '../src/test/index'

const FILES_PKG = join(import.meta.dir, '../../plugin-files/src/index.ts')
const TEST_SECRET = '0123456789abcdef0123456789abcdef-files-test'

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

// Minimal valid magic-byte payloads for each sniffed format.
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D])
const JPEG_BYTES = new Uint8Array([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46])
const GIF_BYTES = new TextEncoder().encode('GIF89a\x01\x00\x01\x00')
const WEBP_BYTES = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20])
const AVIF_BYTES = new Uint8Array([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, // size=24, 'ftyp'
  0x61, 0x76, 0x69, 0x66, 0x00, 0x00, 0x00, 0x00, // 'avif', minor=0
  0x6D, 0x69, 0x66, 0x31, 0x61, 0x76, 0x69, 0x66, // 'mif1', 'avif'
])
const MP4_BYTES = new Uint8Array([
  0x00, 0x00, 0x00, 0x14, 0x66, 0x74, 0x79, 0x70, // size=20, 'ftyp'
  0x69, 0x73, 0x6F, 0x6D, 0x00, 0x00, 0x02, 0x00, // 'isom'
  0x6D, 0x70, 0x34, 0x31, // 'mp41'
])
const PDF_BYTES = new TextEncoder().encode('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n')
const ZIP_BYTES = new Uint8Array([0x50, 0x4B, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00])
const GZIP_BYTES = new Uint8Array([0x1F, 0x8B, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00])
const WEBM_BYTES = new Uint8Array([0x1A, 0x45, 0xDF, 0xA3, 0x42, 0x82, 0x84, 0x77, 0x65, 0x62, 0x6D])
const MP3_ID3_BYTES = new Uint8Array([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00])
const MP3_SYNC_BYTES = new Uint8Array([0xFF, 0xFB, 0x90, 0x00])
const OGG_BYTES = new TextEncoder().encode('OggS\x00\x02\x00\x00')
const WAV_BYTES = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45])
const ICO_BYTES = new Uint8Array([0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x10, 0x10])
const SVG_BYTES = new TextEncoder().encode('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"><circle r="5"/></svg>')
const HTML_BYTES = new TextEncoder().encode('<!doctype html><html><body><script>alert(1)</script></body></html>')
const TEXT_BYTES = new TextEncoder().encode('Hello Prunelle files\n')
const UNKNOWN_BIN = new Uint8Array([0xDE, 0xAD, 0xBE, 0xEF, 0x00, 0xFE, 0xED, 0xFA])

/** In-memory structural mock of `Bun.S3Client` with pagination support (zero network). */
function createMockS3Client(pageSize = 2): S3ClientLike & { objects: Map<string, Uint8Array> } {
  const objects = new Map<string, Uint8Array>()

  const makeFile = (path: string): S3FileLike => ({
    async exists() {
      return objects.has(path)
    },
    async arrayBuffer() {
      const data = objects.get(path)
      if (data === undefined) {
        const err = new Error(`NoSuchKey: ${path}`) as Error & { code: string, status: number }
        err.code = 'NoSuchKey'
        err.status = 404
        throw err
      }
      return data.slice().buffer
    },
    async text() {
      const buf = await this.arrayBuffer()
      return new TextDecoder().decode(buf)
    },
    async write(data: Uint8Array | string) {
      const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : new Uint8Array(data)
      objects.set(path, bytes)
      return bytes.byteLength
    },
    async delete() {
      objects.delete(path)
    },
  })

  return {
    objects,
    file(path: string) {
      return makeFile(path)
    },
    async list(input) {
      const prefix = input?.prefix ?? ''
      const matching = [...objects.keys()].filter(k => k.startsWith(prefix)).sort()
      const startIndex = input?.continuationToken !== undefined ? Number(input.continuationToken) : 0
      const limit = input?.maxKeys ?? pageSize
      const slice = matching.slice(startIndex, startIndex + limit)
      const nextIndex = startIndex + slice.length
      const isTruncated = nextIndex < matching.length
      const result: S3ListResultLike = {
        contents: slice.map(key => ({ key, size: objects.get(key)?.byteLength ?? 0 })),
        isTruncated,
        ...(isTruncated ? { nextContinuationToken: String(nextIndex) } : {}),
      }
      return result
    },
    async delete(path: string) {
      objects.delete(path)
    },
  }
}

const STORE_FACTORIES: Array<{ name: string, create: () => FileStore }> = [
  { name: 'memoryFiles()', create: () => memoryFiles() },
  { name: 'diskFiles(tmpDir)', create: () => diskFiles(makeTemp('prunelle-files-disk-')) },
  { name: 's3Files({ client: mockS3 })', create: () => s3Files({ bucket: 'test-bucket', prefix: 'app-uploads', client: createMockS3Client(2) }) },
]

for (const { name, create } of STORE_FACTORIES) {
  describe(`@prunellejs/files contract suite — ${name}`, () => {
    it('supports put/get/stat/list/delete/deleteWhere across all input types and segment-safe prefixes', async () => {
      const store = create()
      const files = createFiles({ store, secret: TEST_SECRET, allow: ['image/*', 'application/pdf'] })

      // 1. Put with File, Blob, Uint8Array, ArrayBuffer
      const k1 = await files.put(new File([PNG_BYTES], 'My Avatar!.jpg', { type: 'application/octet-stream' }), {
        prefix: 'users/4',
        public: true,
      })
      expect(k1.startsWith('users/4/my-avatar-')).toBe(true)
      expect(k1.endsWith('.png')).toBe(true)

      const k2 = await files.put(new Blob([PDF_BYTES]), { key: 'users/4/invoices/2026.pdf', public: false })
      expect(k2).toBe('users/4/invoices/2026.pdf')

      const k3 = await files.put(JPEG_BYTES, { key: 'users/42/photo.jpg', public: true })
      const k4 = await files.put(WEBP_BYTES.slice().buffer, { key: 'users/42/banner.webp', public: false })
      expect(k3).toBe('users/42/photo.jpg')
      expect(k4).toBe('users/42/banner.webp')

      // 2. get() and stat()
      const got1 = await files.get(k1)
      expect(got1).toBeDefined()
      expect(got1!.contentType).toBe('image/png')
      expect(got1!.public).toBe(true)
      expect(got1!.size).toBe(PNG_BYTES.byteLength)
      expect(Array.from(got1!.bytes)).toEqual(Array.from(PNG_BYTES))

      const stat2 = await files.stat(k2)
      expect(stat2).toBeDefined()
      expect(stat2!.contentType).toBe('application/pdf')
      expect(stat2!.public).toBe(false)
      expect(stat2!.size).toBe(PDF_BYTES.byteLength)

      expect(await files.get('missing/file.png')).toBeUndefined()
      expect(await files.stat('missing/file.png')).toBeUndefined()

      // 3. list() with and without prefix — segment-boundary isolation (`users/4` != `users/42`)
      const all = await files.list()
      expect(all.map(m => m.key)).toEqual([k1, k2, k3, k4].sort())

      const user4 = await files.list('users/4')
      expect(user4.map(m => m.key)).toEqual([k1, k2].sort())

      const user4TrailingSlash = await files.list('users/4/')
      expect(user4TrailingSlash.map(m => m.key)).toEqual([k1, k2].sort())

      // 4. Overwrite explicit key updates content and visibility
      await files.put(GIF_BYTES, { key: 'users/42/photo.jpg', public: false })
      const overwritten = await files.get('users/42/photo.jpg')
      expect(overwritten!.contentType).toBe('image/gif')
      expect(overwritten!.public).toBe(false)
      expect(Array.from(overwritten!.bytes)).toEqual(Array.from(GIF_BYTES))

      // 5. Idempotent delete(key)
      expect(await files.delete(k1)).toBe(true)
      expect(await files.delete(k1)).toBe(false)
      expect(await files.get(k1)).toBeUndefined()

      // 6. RGPD deleteWhere(prefix) removes only user 4's remaining files and never touches user 42
      const deletedCount = await files.deleteWhere('users/4')
      expect(deletedCount).toBe(1)
      expect(await files.list('users/4')).toEqual([])
      expect((await files.list('users/42')).map(m => m.key)).toEqual([k4, k3].sort())
      expect(await files.deleteWhere('users/4')).toBe(0)
    })

    it('rejects traversal keys on every operation', async () => {
      const files = createFiles({ store: create(), secret: TEST_SECRET })
      const badTraversalInputs = [
        '../secret.png',
        'a/../../secret.png',
        '..\\secret.png',
        '/etc/passwd',
        'foo/./bar.png',
        'foo//bar.png',
        'foo\0bar.png',
        '%2e%2e/secret.png',
        '%252e%252e/secret.png',
        'a/%2e%2e/b.png',
        'a%2fb.png',
        'a%5cb.png',
        'a%00b.png',
        'a%252fb.png',
      ]

      for (const bad of badTraversalInputs) {
        await expect(files.put(PNG_BYTES, { key: bad })).rejects.toThrow(FilesError)
        await expect(files.get(bad)).rejects.toThrow(FilesError)
        await expect(files.stat(bad)).rejects.toThrow(FilesError)
        await expect(files.delete(bad)).rejects.toThrow(FilesError)
        await expect(files.deleteWhere(bad)).rejects.toThrow(FilesError)
        expect(() => files.url(bad)).toThrow(FilesError)
        expect(() => files.signedUrl(bad, '5m')).toThrow(FilesError)
      }

      // Trailing slash is invalid for a file key (though allowed as a prefix separator)
      await expect(files.put(PNG_BYTES, { key: 'foo/bar.png/' })).rejects.toThrow(FilesError)
      await expect(files.get('foo/bar.png/')).rejects.toThrow(FilesError)
      await expect(files.deleteWhere('')).rejects.toThrow(FilesError)
    })
  })
}

describe('@prunellejs/files MIME sniffing, validation & key normalization', () => {
  it('sniffs all supported magic-byte and text formats accurately', () => {
    expect(sniffMime(PNG_BYTES)).toBe('image/png')
    expect(sniffMime(JPEG_BYTES)).toBe('image/jpeg')
    expect(sniffMime(GIF_BYTES)).toBe('image/gif')
    expect(sniffMime(WEBP_BYTES)).toBe('image/webp')
    expect(sniffMime(AVIF_BYTES)).toBe('image/avif')
    expect(sniffMime(MP4_BYTES)).toBe('video/mp4')
    expect(sniffMime(PDF_BYTES)).toBe('application/pdf')
    expect(sniffMime(ZIP_BYTES)).toBe('application/zip')
    expect(sniffMime(GZIP_BYTES)).toBe('application/gzip')
    expect(sniffMime(WEBM_BYTES)).toBe('video/webm')
    expect(sniffMime(MP3_ID3_BYTES)).toBe('audio/mpeg')
    expect(sniffMime(MP3_SYNC_BYTES)).toBe('audio/mpeg')
    expect(sniffMime(OGG_BYTES)).toBe('audio/ogg')
    expect(sniffMime(WAV_BYTES)).toBe('audio/wav')
    expect(sniffMime(ICO_BYTES)).toBe('image/x-icon')
    expect(sniffMime(SVG_BYTES)).toBe('image/svg+xml')
    expect(sniffMime(HTML_BYTES)).toBe('text/html')
    expect(sniffMime(TEXT_BYTES)).toBe('text/plain')
    expect(sniffMime(UNKNOWN_BIN)).toBeUndefined()
    expect(sniffMime(new Uint8Array(0))).toBeUndefined()
  })

  it('rejects spoofed extensions/MIME types, 0-byte files, and oversized uploads', async () => {
    const files = createFiles({ store: memoryFiles(), maxSize: 100, secret: TEST_SECRET })

    // Spoofed HTML claiming to be PNG
    const spoofedHtml = new File([HTML_BYTES], 'avatar.png', { type: 'image/png' })
    let caught: unknown
    try {
      await files.put(spoofedHtml)
    }
    catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(FilesError)
    expect((caught as FilesError).status).toBe(415)
    expect((caught as FilesError).code).toBe('DISALLOWED_MIME')

    // Spoofed unknown binary claiming to be JPEG
    const spoofedBin = new File([UNKNOWN_BIN], 'photo.jpg', { type: 'image/jpeg' })
    try {
      await files.put(spoofedBin)
      expect.unreachable('should have rejected unrecognized binary')
    }
    catch (err) {
      expect(err).toBeInstanceOf(FilesError)
      expect((err as FilesError).status).toBe(415)
      expect((err as FilesError).code).toBe('UNKNOWN_MIME')
    }

    // 0-byte refusal (400) unless allowEmpty: true
    try {
      await files.put(new Uint8Array(0))
      expect.unreachable('should have rejected 0-byte file')
    }
    catch (err) {
      expect(err).toBeInstanceOf(FilesError)
      expect((err as FilesError).status).toBe(400)
      expect((err as FilesError).code).toBe('EMPTY_FILE')
    }

    const emptyKey = await files.put(new Uint8Array(0), { key: 'empty.bin', allowEmpty: true })
    const emptyFile = await files.get(emptyKey)
    expect(emptyFile?.size).toBe(0)
    expect(emptyFile?.contentType).toBe('application/octet-stream')

    // Oversized file refusal (413)
    const bigPng = new Uint8Array(128)
    bigPng.set(PNG_BYTES, 0)
    try {
      await files.put(bigPng)
      expect.unreachable('should have rejected oversized file')
    }
    catch (err) {
      expect(err).toBeInstanceOf(FilesError)
      expect((err as FilesError).status).toBe(413)
      expect((err as FilesError).code).toBe('FILE_TOO_LARGE')
    }

    // Wildcard allowlist helper
    expect(mimeMatchesAllowlist('image/avif', ['image/*'])).toBe(true)
    expect(mimeMatchesAllowlist('application/pdf', ['image/*'])).toBe(false)
    expect(mimeMatchesAllowlist('application/pdf', ['image/*', 'application/pdf'])).toBe(true)
  })

  it('parses TTL formats and normalizes valid keys/prefixes', () => {
    expect(parseTtlSeconds(45)).toBe(45)
    expect(parseTtlSeconds('30s')).toBe(30)
    expect(parseTtlSeconds('10m')).toBe(600)
    expect(parseTtlSeconds('1h')).toBe(3600)
    expect(parseTtlSeconds('7d')).toBe(604_800)
    expect(() => parseTtlSeconds(0)).toThrow(FilesError)
    expect(() => parseTtlSeconds(-10)).toThrow(FilesError)
    expect(() => parseTtlSeconds('5w')).toThrow(FilesError)

    expect(normalizeFileKey('users/42/avatar.png')).toBe('users/42/avatar.png')
    expect(normalizeFilePrefix('users/42/')).toBe('users/42')
    expect(normalizeFilePrefix('', { allowEmpty: true })).toBe('')
  })
})

describe('@prunellejs/files diskFiles symlink defense & metadata isolation', () => {
  it('blocks symlinks planted inside storage and isolates metadata from objects', async () => {
    const storageDir = makeTemp('prunelle-files-symlink-')
    const outsideDir = makeTemp('prunelle-files-outside-')
    writeFileSync(join(outsideDir, 'secret.txt'), 'TOP SECRET')

    const store = diskFiles(storageDir)
    const files = createFiles({ store, secret: TEST_SECRET, allow: ['text/plain', 'image/png'] })

    // Storing a .json-named key must not collide with metadata sidecar
    const key = await files.put(TEXT_BYTES, { key: 'config.json', public: false })
    expect(existsSync(join(storageDir, 'objects', 'config.json'))).toBe(true)
    expect(existsSync(join(storageDir, 'meta', 'config.json.json'))).toBe(true)
    const loaded = await files.get(key)
    expect(new TextDecoder().decode(loaded!.bytes)).toBe('Hello Prunelle files\n')

    // Plant a symlink inside objects/ pointing outside storageDir
    symlinkSync(outsideDir, join(storageDir, 'objects', 'escape'))
    symlinkSync(outsideDir, join(storageDir, 'meta', 'escape'))

    await expect(files.get('escape/secret.txt')).rejects.toThrow(FilesError)
    await expect(files.stat('escape/secret.txt')).rejects.toThrow(FilesError)
    await expect(files.put(PNG_BYTES, { key: 'escape/pwned.png' })).rejects.toThrow(FilesError)
    await expect(files.delete('escape/secret.txt')).rejects.toThrow(FilesError)
    expect(existsSync(join(outsideDir, 'pwned.png'))).toBe(false)
    expect(existsSync(join(outsideDir, 'secret.txt'))).toBe(true)
  })

  it('writes each stored object and its metadata readable by the owner alone (#319)', async () => {
    const storageDir = makeTemp('prunelle-files-mode-')
    const files = createFiles({ store: diskFiles(storageDir), secret: TEST_SECRET, allow: ['text/plain'] })
    await files.put(TEXT_BYTES, { key: 'users/alice/notes.txt', public: false })
    expect(statSync(join(storageDir, 'objects', 'users/alice/notes.txt')).mode & 0o777).toBe(0o600)
    expect(statSync(join(storageDir, 'meta', 'users/alice/notes.txt.json')).mode & 0o777).toBe(0o600)
  })
})

describe('@prunellejs/files production requirements & --static refusal', () => {
  it('reports memoryFiles() and missing/short secret in requires()', async () => {
    const prevFilesSecret = process.env.FILES_SECRET
    const prevAuthSecret = process.env.AUTH_SECRET
    delete process.env.FILES_SECRET
    delete process.env.AUTH_SECRET

    try {
      const memDefault = createFiles()
      const unmet = await memDefault.requires!({ root: '/tmp', site: undefined, consentCategories: [] })
      expect(unmet.length).toBe(2)
      expect(unmet.some(m => m.includes('memoryFiles()'))).toBe(true)
      expect(unmet.some(m => m.includes('FILES_SECRET'))).toBe(true)

      const memOptIn = createFiles({ allowMemoryInProd: true, secret: TEST_SECRET })
      expect(await memOptIn.requires!({ root: '/tmp', site: undefined, consentCategories: [] })).toEqual([])

      const diskReady = createFiles({ store: diskFiles(makeTemp('prunelle-files-req-')), secret: TEST_SECRET })
      expect(await diskReady.requires!({ root: '/tmp', site: undefined, consentCategories: [] })).toEqual([])

      const shortSecret = createFiles({ store: diskFiles(makeTemp('prunelle-files-short-')), secret: 'too-short' })
      const shortUnmet = await shortSecret.requires!({ root: '/tmp', site: undefined, consentCategories: [] })
      expect(shortUnmet.length).toBe(1)
      expect(shortUnmet[0]).toContain('32 bytes')
    }
    finally {
      if (prevFilesSecret !== undefined)
        process.env.FILES_SECRET = prevFilesSecret
      if (prevAuthSecret !== undefined)
        process.env.AUTH_SECRET = prevAuthSecret
    }
  })

  it('refuses `prunelle build --static` with a clear explanation naming @prunellejs/files', async () => {
    const dir = makeTemp('prunelle-files-static-')
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    mkdirSync(join(dir, 'src/actions'), { recursive: true })
    writeFileSync(join(dir, 'src/routes/index.tsx'), 'export default function Home() { return <h1>Hi</h1> }\n')

    const files = createFiles({ store: diskFiles(makeTemp('prunelle-files-static-store-')), secret: TEST_SECRET })
    let caught: unknown
    try {
      await build({ root: dir, static: true, plugins: [files] })
    }
    catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(Error)
    const msg = (caught as Error).message
    expect(msg).toContain('@prunellejs/files')
    expect(msg).toContain('--static')
  })
})

describe('@prunellejs/files end-to-end testApp() upload action, signed URLs, caching & hardening', () => {
  it('handles action uploads, maxRequestBodySize inheritance, public/private URLs, expiry, ETags, active-type attachments, traversal, and erasure', async () => {
    const dir = makeTemp('prunelle-files-e2e-')
    const storeDir = makeTemp('prunelle-files-e2e-store-')
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    mkdirSync(join(dir, 'src/actions'), { recursive: true })

    // Shared controllable clock via globalThis so bundled config/routes and test assertions use the exact same clock.
    const clockKey = `__pru_files_clock_${Date.now()}`
    const g = globalThis as unknown as Record<string, number>
    g[clockKey] = 1_750_000_000_000

    writeFileSync(join(dir, 'src/files.ts'), `
      import { createFiles, diskFiles } from ${JSON.stringify(FILES_PKG)}
      export const files = createFiles({
        store: diskFiles(${JSON.stringify(storeDir)}),
        secret: ${JSON.stringify(TEST_SECRET)},
        allow: ['image/*', 'application/pdf'],
        now: () => (globalThis as unknown as Record<string, number>)[${JSON.stringify(clockKey)}]!,
      })
    `)

    writeFileSync(join(dir, 'prunelle.config.ts'), `
      import { files } from './src/files'
      export default {
        maxRequestBodySize: 1024,
        compliance: { legalNotice: false },
        plugins: [files],
      }
    `)

    writeFileSync(join(dir, 'src/actions/upload.ts'), `
      import { action } from 'prunelle/server'
      import { FilesError } from ${JSON.stringify(FILES_PKG)}
      import { files } from '../files'

      export const uploadAvatar = action(async (ctx) => {
        const form = await ctx.request.formData()
        const uploaded = form.get('file')
        if (!(uploaded instanceof File))
          return { ok: false as const, status: 400, code: 'MISSING' }
        try {
          const key = await files.put(uploaded, { prefix: 'avatars', public: true })
          return { ok: true as const, key, url: files.url(key) }
        }
        catch (err) {
          if (err instanceof FilesError)
            return { ok: false as const, status: err.status, code: err.code }
          throw err
        }
      })
    `)

    writeFileSync(join(dir, 'src/routes/upload.ts'), `
      import type { RequestContext } from 'prunelle/server'
      import { FilesError } from ${JSON.stringify(FILES_PKG)}
      import { files } from '../files'

      export async function GET(ctx: RequestContext): Promise<Response> {
        if (ctx.url.searchParams.get('checkMaxSize') === '1') {
          const oversized = new Uint8Array(1200)
          oversized.set([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A], 0)
          try {
            await files.put(oversized)
            return ctx.json({ ok: true })
          }
          catch (err) {
            if (err instanceof FilesError)
              return ctx.json({ code: err.code, status: err.status }, { status: err.status })
            throw err
          }
        }
        return ctx.json({ ok: true })
      }

      export async function POST(ctx: RequestContext): Promise<Response> {
        try {
          const form = await ctx.request.formData()
          const uploaded = form.get('file')
          const prefix = String(form.get('prefix') ?? 'uploads')
          const isPublic = form.get('public') === 'true'
          if (!(uploaded instanceof File))
            return ctx.json({ error: 'missing file' }, { status: 400 })
          const key = await files.put(uploaded, { prefix, public: isPublic })
          return ctx.json({
            key,
            url: files.url(key),
            signedUrl: files.signedUrl(key, '10m'),
          }, { status: 201 })
        }
        catch (err) {
          if (err instanceof FilesError)
            return ctx.json({ code: err.code, error: err.message }, { status: err.status })
          throw err
        }
      }

      export async function DELETE(ctx: RequestContext): Promise<Response> {
        const prefix = ctx.url.searchParams.get('prefix')
        const key = ctx.url.searchParams.get('key')
        if (prefix !== null)
          return ctx.json({ deleted: await files.deleteWhere(prefix) })
        if (key !== null)
          return ctx.json({ deleted: await files.delete(key) })
        return ctx.json({ error: 'specify key or prefix' }, { status: 400 })
      }
    `)

    writeFileSync(join(dir, 'src/routes/index.tsx'), `
      import { uploadAvatar } from '../actions/upload'
      export default function Home() {
        return <form method="post" action={uploadAvatar.url}><label>Avatar<input type="file" name="file" /></label></form>
      }
    `)

    await using app = await testApp({ root: dir })

    const uploadFile = async (bytes: Uint8Array, filename: string, mime: string, prefix: string, isPublic: boolean): Promise<Response> => {
      const form = new FormData()
      form.set('file', new File([new Uint8Array(bytes)], filename, { type: mime }))
      form.set('prefix', prefix)
      form.set('public', isPublic ? 'true' : 'false')
      return await app.fetch('/upload', {
        method: 'POST',
        body: form,
        headers: { origin: 'http://localhost' },
      })
    }

    // 1. Public PNG upload + download + ETag 304 + HEAD
    const pubRes = await uploadFile(PNG_BYTES, 'avatar.png', 'image/png', 'users/alice', true)
    expect(pubRes.status).toBe(201)
    const pubData = await pubRes.json() as { key: string, url: string, signedUrl: string }
    expect(pubData.url.startsWith('/files/users/alice/')).toBe(true)

    const getPub = await app.get(pubData.url)
    expect(getPub.status).toBe(200)
    expect(getPub.headers.get('content-type')).toBe('image/png')
    expect(getPub.headers.get('x-content-type-options')).toBe('nosniff')
    expect(getPub.headers.get('cache-control')).toBe('public, max-age=31536000, immutable')
    expect(getPub.headers.get('content-disposition')).toBeNull()
    const etag = getPub.headers.get('etag')
    expect(etag).toBeTruthy()
    expect(Array.from(new Uint8Array(await getPub.arrayBuffer()))).toEqual(Array.from(PNG_BYTES))

    const notModified = await app.get(pubData.url, { 'if-none-match': etag! })
    expect(notModified.status).toBe(304)

    const headPub = await app.fetch(pubData.url, { method: 'HEAD' })
    expect(headPub.status).toBe(200)
    expect(headPub.headers.get('etag')).toBe(etag)
    expect((await headPub.arrayBuffer()).byteLength).toBe(0)

    // 2. Private PDF upload -> unsigned 403, valid signedUrl 200 (private, no-store), tampered 403, expired 403
    const privRes = await uploadFile(PDF_BYTES, 'tax.pdf', 'application/pdf', 'users/alice', false)
    expect(privRes.status).toBe(201)
    const privData = await privRes.json() as { key: string, url: string, signedUrl: string }

    const unsigned = await app.get(privData.url)
    expect(unsigned.status).toBe(403)

    const signedOk = await app.get(privData.signedUrl)
    expect(signedOk.status).toBe(200)
    expect(signedOk.headers.get('content-type')).toBe('application/pdf')
    expect(signedOk.headers.get('cache-control')).toBe('private, no-store')
    expect(signedOk.headers.get('x-content-type-options')).toBe('nosniff')
    expect(signedOk.headers.get('content-disposition')).toContain('attachment;')
    expect(signedOk.headers.get('content-security-policy')).toBe('default-src \'none\'; sandbox')
    expect(Array.from(new Uint8Array(await signedOk.arrayBuffer()))).toEqual(Array.from(PDF_BYTES))

    // Tampered signature -> 403
    const tampered = `${privData.signedUrl}X`
    expect((await app.get(tampered)).status).toBe(403)

    // Tampered expiry -> 403
    const tamperedExp = privData.signedUrl.replace(/exp=\d+/, 'exp=9999999999')
    expect((await app.get(tamperedExp)).status).toBe(403)

    // Advance clock past 10m TTL -> 403
    g[clockKey] = 1_750_000_000_000 + 10 * 60 * 1000
    expect((await app.get(privData.signedUrl)).status).toBe(403)

    // Reset clock for subsequent checks
    g[clockKey] = 1_750_000_000_000

    // 3. Active content type (SVG) forced to Content-Disposition: attachment + sandbox CSP
    const svgRes = await uploadFile(SVG_BYTES, 'logo.svg', 'image/svg+xml', 'users/bob', true)
    expect(svgRes.status).toBe(201)
    const svgData = await svgRes.json() as { key: string, url: string }
    const getSvg = await app.get(svgData.url)
    expect(getSvg.status).toBe(200)
    expect(getSvg.headers.get('content-type')).toBe('image/svg+xml')
    expect(getSvg.headers.get('content-disposition')).toContain('attachment;')
    expect(getSvg.headers.get('content-security-policy')).toContain('sandbox')

    // 4. Spoofed upload rejected through HTTP route
    const spoofRes = await uploadFile(HTML_BYTES, 'innocent.png', 'image/png', 'users/bob', true)
    expect(spoofRes.status).toBe(415)
    expect((await spoofRes.json() as { code: string }).code).toBe('DISALLOWED_MIME')

    // 5. Server `maxRequestBodySize` (1024) inherited directly by `files.put()` (413 FILE_TOO_LARGE)
    const inheritedLimitRes = await app.get('/upload?checkMaxSize=1')
    expect(inheritedLimitRes.status).toBe(413)
    expect((await inheritedLimitRes.json() as { code: string }).code).toBe('FILE_TOO_LARGE')

    // 5b. End-to-end Prunelle server action upload -> download flow
    const uploadActionUrl = app.manifest!.actions.find(a => a.exportName === 'uploadAvatar')!.url
    const actionForm = new FormData()
    actionForm.set('file', new File([new Uint8Array(WEBP_BYTES)], 'profile.webp', { type: 'image/webp' }))
    const actionRes = await app.fetch(uploadActionUrl, {
      method: 'POST',
      body: actionForm,
      headers: { origin: 'http://localhost', accept: 'application/json' },
    })
    expect(actionRes.status).toBe(200)
    const actionBody = await actionRes.json() as { ok: boolean, data: { ok: boolean, key: string, url: string } }
    expect(actionBody.ok).toBe(true)
    expect(actionBody.data.ok).toBe(true)
    const downloadedAvatar = await app.get(actionBody.data.url)
    expect(downloadedAvatar.status).toBe(200)
    expect(downloadedAvatar.headers.get('content-type')).toBe('image/webp')
    expect(Array.from(new Uint8Array(await downloadedAvatar.arrayBuffer()))).toEqual(Array.from(WEBP_BYTES))

    // 6. HTTP traversal attempts rejected (double-encoded rejected with 400 by plugin; encoded slash refused by router with 404/400)
    const trav1 = await app.get('/files/%252e%252e/secret.txt')
    expect(trav1.status).toBe(400)
    const trav2 = await app.get('/files/..%2fsecret.txt')
    expect([400, 404]).toContain(trav2.status)

    // 7. RGPD prefix erasure via deleteWhere removes Alice's files and preserves Bob's
    const eraseAlice = await app.fetch('/upload?prefix=users/alice', {
      method: 'DELETE',
      headers: { origin: 'http://localhost' },
    })
    expect(eraseAlice.status).toBe(200)
    expect((await eraseAlice.json() as { deleted: number }).deleted).toBe(2)

    // Unsigned, an erased key answers like a private one (#314); a valid signature still gets the 404.
    expect((await app.get(pubData.url)).status).toBe(403)
    expect((await app.get(privData.signedUrl)).status).toBe(404)
    expect((await app.get(svgData.url)).status).toBe(200)
  })

  it('encodes Content-Disposition with RFC 6266/5987 for non-latin, punctuation, and emoji filenames (#152)', async () => {
    const dir = makeTemp('prunelle-files-disp-')
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    writeFileSync(join(dir, 'src/routes/index.tsx'), 'export default function Home() { return <main>ok</main> }\n')

    const files = createFiles({
      store: memoryFiles(),
      secret: TEST_SECRET,
      allow: ['image/svg+xml', 'text/html'],
    })

    const cases: Array<{ key: string, bytes: Uint8Array, expected: string }> = [
      { key: 'x/logo.svg', bytes: SVG_BYTES, expected: 'attachment; filename="logo.svg"' },
      { key: 'x/日本語.svg', bytes: SVG_BYTES, expected: `attachment; filename="download.svg"; filename*=UTF-8''%E6%97%A5%E6%9C%AC%E8%AA%9E.svg` },
      { key: 'x/ö.svg', bytes: SVG_BYTES, expected: `attachment; filename="o.svg"; filename*=UTF-8''%C3%B6.svg` },
      { key: 'x/café.html', bytes: HTML_BYTES, expected: `attachment; filename="cafe.html"; filename*=UTF-8''caf%C3%A9.html` },
      { key: 'x/a"b.svg', bytes: SVG_BYTES, expected: `attachment; filename="a_b.svg"; filename*=UTF-8''a%22b.svg` },
      { key: 'x/a;b.svg', bytes: SVG_BYTES, expected: `attachment; filename="a_b.svg"; filename*=UTF-8''a%3Bb.svg` },
      { key: 'x/🚀.svg', bytes: SVG_BYTES, expected: `attachment; filename="download.svg"; filename*=UTF-8''%F0%9F%9A%80.svg` },
    ]

    for (const c of cases)
      await files.put(c.bytes, { key: c.key, public: true })

    await using app = await testApp({ root: dir, plugins: [files] })
    for (const c of cases) {
      const res = await app.get(files.url(c.key))
      expect(res.status).toBe(200)
      const disp = res.headers.get('content-disposition')
      expect(disp).toBe(c.expected)
      // Every byte of the header value must be printable ASCII (0x20-0x7E)
      // eslint-disable-next-line no-control-regex
      expect(/^[\x20-\x7E]+$/.test(disp!)).toBe(true)
    }

    // Backslash (refused by normalizeFileKey, still hardened in header formatter) and RFC 5987 non-attr-chars
    expect(formatAttachmentDisposition('x/a\\b.svg')).toBe(`attachment; filename="a_b.svg"; filename*=UTF-8''a%5Cb.svg`)
    expect(formatAttachmentDisposition(`x/café (1)*'.svg`)).toBe(`attachment; filename="cafe (1)*'.svg"; filename*=UTF-8''caf%C3%A9%20%281%29%2A%27.svg`)
  })
})

describe('@prunellejs/files key limits, collision parity & .tmp- keys (#185)', () => {
  for (const kind of ['memory', 'disk'] as const) {
    it(`${kind}: refuses overlong segments and colliding keys with FilesError before writing anything`, async () => {
      const storageDir = kind === 'disk' ? makeTemp('prunelle-files-185-col-') : undefined
      const store = kind === 'disk' ? diskFiles(storageDir!) : memoryFiles()
      const files = createFiles({ store, secret: TEST_SECRET, allow: ['image/png', 'text/plain'] })

      // Last segment of 250..255 bytes must fail with FilesError before anything hits storage
      for (const len of [250, 251, 255]) {
        const longSeg = 'a'.repeat(len)
        await expect(files.put(PNG_BYTES, { key: `dir/${longSeg}` })).rejects.toThrow(FilesError)
        if (storageDir !== undefined)
          expect(existsSync(join(storageDir, 'objects', 'dir', longSeg))).toBe(false)
      }
      // Multibyte UTF-8 segment exceeding byte cap must also fail
      const utf8Long = 'é'.repeat(130) // 260 UTF-8 bytes
      await expect(files.put(PNG_BYTES, { key: utf8Long })).rejects.toThrow(FilesError)

      // Hierarchy collision: put('col') then put('col/b')
      await files.put(PNG_BYTES, { key: 'col' })
      await expect(files.put(PNG_BYTES, { key: 'col/b' })).rejects.toThrow(FilesError)
      expect(await files.stat('col')).toBeDefined()
      expect(await files.stat('col/b')).toBeUndefined()

      // Reverse hierarchy collision: put('tree/leaf') then put('tree')
      await files.put(PNG_BYTES, { key: 'tree/leaf' })
      await expect(files.put(PNG_BYTES, { key: 'tree' })).rejects.toThrow(FilesError)
      expect(await files.stat('tree/leaf')).toBeDefined()
      expect(await files.stat('tree')).toBeUndefined()
      expect(await files.delete('tree')).toBe(false)

      // Metadata-suffix collision: put('m') then put('m.json/x')
      await files.put(PNG_BYTES, { key: 'm' })
      await expect(files.put(PNG_BYTES, { key: 'm.json/x' })).rejects.toThrow(FilesError)
      if (storageDir !== undefined)
        expect(existsSync(join(storageDir, 'objects', 'm.json', 'x'))).toBe(false)
      expect(await files.stat('m')).toBeDefined()
      expect(await files.stat('m.json/x')).toBeUndefined()

      // Reverse metadata-suffix collision: put('n.json/x') then put('n')
      await files.put(PNG_BYTES, { key: 'n.json/x' })
      await expect(files.put(PNG_BYTES, { key: 'n' })).rejects.toThrow(FilesError)
      if (storageDir !== undefined)
        expect(existsSync(join(storageDir, 'objects', 'n'))).toBe(false)
      expect(await files.stat('n.json/x')).toBeDefined()
      expect(await files.stat('n')).toBeUndefined()
      expect(await files.get('n')).toBeUndefined()
      expect(await files.delete('n')).toBe(false)

      // Non-colliding sibling keys like 'm' and 'm.json' still coexist cleanly
      await files.put(TEXT_BYTES, { key: 'm.json' })
      expect(await files.stat('m')).toBeDefined()
      expect(await files.stat('m.json')).toBeDefined()
    })

    it(`${kind}: keys with .tmp- segments are visible to list() and erased by deleteWhere()`, async () => {
      const store = kind === 'disk' ? diskFiles(makeTemp('prunelle-files-185-tmp-')) : memoryFiles()
      const files = createFiles({ store, secret: TEST_SECRET, allow: ['image/png'] })

      await files.put(PNG_BYTES, { key: 'users/42/.tmp-x' })
      await files.put(PNG_BYTES, { key: 'users/42/.tmp-dir/nested.png' })

      const listed = await files.list('users/42')
      expect(listed.map(m => m.key)).toEqual(['users/42/.tmp-dir/nested.png', 'users/42/.tmp-x'])

      const deleted = await files.deleteWhere('users/42')
      expect(deleted).toBe(2)
      expect(await files.list('users/42')).toEqual([])
      expect(await files.get('users/42/.tmp-x')).toBeUndefined()
    })
  }
})

describe('#332 files declares what it keeps for prunelle rgpd --draft', () => {
  it('names an S3 store among the recipients, and says which files are private by default', () => {
    const local = createFiles({}).processing as ProcessingDeclaration[]
    expect(local[0]!.recipients).toEqual([])
    expect(local[0]!.security![0]).toBe('fichiers privés par défaut, servis par des liens signés (HMAC-SHA256) qui expirent')
    const s3 = createFiles({ store: { ...memoryFiles(), kind: 's3' }, defaultPublic: true }).processing as ProcessingDeclaration[]
    expect(s3[0]!.recipients).toEqual(['le service de stockage compatible S3 qui garde les fichiers'])
    expect(s3[0]!.security![0]).toBe('fichiers publics par défaut, les fichiers privés servis par des liens signés (HMAC-SHA256) qui expirent')
  })
})

describe('#387 @prunellejs/files hardening, async disk, S3 concurrency, sniffMime & USER_DATA_SERVICE', () => {
  it('resolves relative diskFiles(dir) against api.root while keeping absolute paths unchanged', async () => {
    const appDir = makeTemp('prunelle-files-387-root-')
    mkdirSync(join(appDir, 'src/routes'), { recursive: true })
    writeFileSync(join(appDir, 'src/routes/index.tsx'), 'export default function Home() { return <main>ok</main> }\n')

    const relFiles = createFiles({ store: diskFiles('./data/uploads'), secret: TEST_SECRET, allow: ['image/png'] })
    await using relApp = await testApp({ root: appDir, plugins: [relFiles] })

    await relFiles.put(PNG_BYTES, { key: 'a/rel.png', public: true })
    expect(existsSync(join(appDir, 'data/uploads/objects/a/rel.png'))).toBe(true)
    expect((await relApp.get(relFiles.url('a/rel.png'))).status).toBe(200)

    const absDir = makeTemp('prunelle-files-387-abs-')
    const absFiles = createFiles({ store: diskFiles(absDir), secret: TEST_SECRET, allow: ['image/png'] })
    await using absApp = await testApp({ root: appDir, plugins: [absFiles] })

    await absFiles.put(PNG_BYTES, { key: 'a/abs.png', public: true })
    expect(existsSync(join(absDir, 'objects/a/abs.png'))).toBe(true)
    expect((await absApp.get(absFiles.url('a/abs.png'))).status).toBe(200)
  })

  it('rejects UTF-16 BOMs as audio/mpeg, strips arbitrary leading comments, detects HTML tags like <iframe>, and decodes only 4096 bytes', () => {
    // UTF-16LE BOM (0xFF 0xFE) and UTF-16BE BOM (0xFE 0xFF) must never match MP3 frame sync
    expect(sniffMime(new Uint8Array([0xFF, 0xFE, 0x48, 0x00, 0x69, 0x00]))).toBeUndefined()
    expect(sniffMime(new Uint8Array([0xFF, 0xFE, 0x00, 0x00]))).toBeUndefined()
    expect(sniffMime(new Uint8Array([0xFF, 0xFE]))).toBeUndefined()
    expect(sniffMime(new Uint8Array([0xFE, 0xFF, 0x00, 0x48, 0x00, 0x69]))).toBeUndefined()

    // Valid MP3 frame sync headers still sniff as audio/mpeg
    expect(sniffMime(new Uint8Array([0xFF, 0xFB, 0x90, 0x00]))).toBe('audio/mpeg')
    expect(sniffMime(new Uint8Array([0xFF, 0xFA, 0x90, 0x00]))).toBe('audio/mpeg')
    expect(sniffMime(new Uint8Array([0xFF, 0xF3, 0x48, 0x00]))).toBe('audio/mpeg')

    // Leading comments before HTML/SVG (including >8 comments) and active tags like <iframe>
    const enc = new TextEncoder()
    expect(sniffMime(enc.encode('<!-- comment --><html><body>hi</body></html>'))).toBe('text/html')
    expect(sniffMime(enc.encode(`${'<!-- c -->'.repeat(20)}<html><body>hi</body></html>`))).toBe('text/html')
    expect(sniffMime(enc.encode(`${'<!-- c -->'.repeat(20)}<svg xmlns="http://www.w3.org/2000/svg"/>`))).toBe('image/svg+xml')
    expect(sniffMime(enc.encode('<iframe src="https://evil.example"></iframe>'))).toBe('text/html')
    expect(sniffMime(enc.encode('  <!-- note --><iframe src="x"></iframe>'))).toBe('text/html')
    expect(sniffMime(enc.encode('<img src=x onerror=alert(1)>'))).toBe('text/html')
    expect(sniffMime(enc.encode(`<!-- ${'a'.repeat(5000)} --><script>alert(1)</script>`))).toBe('text/html')

    // Multi-byte UTF-8 character straddling byte 4096 must still sniff cleanly as text/plain
    const straddle = new Uint8Array(4200)
    straddle.fill(0x61) // 'a'
    straddle[4095] = 0xC3 // leading byte of 'é'
    straddle[4096] = 0xA9 // trailing byte of 'é'
    expect(sniffMime(straddle)).toBe('text/plain')

    // Invalid UTF-8 bytes past byte 4096 (and non-control) are not decoded by UTF8_DECODER
    const tailInvalid = new Uint8Array(5000)
    tailInvalid.fill(0x61)
    tailInvalid[4500] = 0xFF
    expect(sniffMime(tailInvalid)).toBe('text/plain')

    // Invalid UTF-8 inside the first 4096 bytes is still rejected
    const headInvalid = new Uint8Array(5000)
    headInvalid.fill(0x61)
    headInvalid[100] = 0xFF
    expect(sniffMime(headInvalid)).toBeUndefined()
  })

  it('instantiates S3Client lazily, runs list/deleteWhere with bounded parallelism, and returns undefined on orphaned S3 meta in open()', async () => {
    // Lazy instantiation: creating s3Files() without credentials or client must not throw eagerly
    const lazyStore = s3Files({ prefix: 'uploads' })
    expect(lazyStore.kind).toBe('s3')
    const lazyFiles = createFiles({ store: lazyStore, secret: TEST_SECRET })
    expect(lazyFiles.store).toBe(lazyStore)

    // Concurrency-tracking mock S3 client
    const objects = new Map<string, Uint8Array>()
    let inFlight = 0
    let maxInFlight = 0
    const track = async <T>(fn: () => T): Promise<T> => {
      inFlight++
      if (inFlight > maxInFlight)
        maxInFlight = inFlight
      await new Promise(resolve => setTimeout(resolve, 5))
      try {
        return fn()
      }
      finally {
        inFlight--
      }
    }

    const mockClient: S3ClientLike = {
      file(path: string): S3FileLike {
        return {
          async exists() { return await track(() => objects.has(path)) },
          async arrayBuffer() {
            return await track(() => {
              const data = objects.get(path)
              if (data === undefined) {
                const err = new Error(`NoSuchKey: ${path}`) as Error & { code: string }
                err.code = 'NoSuchKey'
                throw err
              }
              return data.slice().buffer
            })
          },
          async text() {
            const buf = await this.arrayBuffer()
            return new TextDecoder().decode(buf)
          },
          async write(data: Uint8Array | string) {
            const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : new Uint8Array(data)
            objects.set(path, bytes)
            return bytes.byteLength
          },
          async delete() {
            await track(() => { objects.delete(path) })
          },
        }
      },
      async list(input) {
        const prefix = input?.prefix ?? ''
        const keys = [...objects.keys()].filter(k => k.startsWith(prefix)).sort()
        return { contents: keys.map(key => ({ key })), isTruncated: false }
      },
      async delete(path: string) {
        await track(() => { objects.delete(path) })
      },
    }

    const store = s3Files({ prefix: 'app', client: mockClient })
    const files = createFiles({ store, secret: TEST_SECRET, allow: ['image/png'] })

    for (let i = 0; i < 16; i++)
      await files.put(PNG_BYTES, { key: `users/42/f-${String(i).padStart(2, '0')}.png`, public: true })
    await files.put(PNG_BYTES, { key: 'users/420/keep.png', public: true })

    const listed = await files.list('users/42')
    expect(listed.length).toBe(16)

    // An object removed behind the store's back -> open() returns undefined & signed GET returns 404
    for (const path of objects.keys()) {
      if (path.startsWith('app/blobs/users/42/f-00.png/'))
        objects.delete(path)
    }
    expect(await store.open!('users/42/f-00.png')).toBeUndefined()
    const appDir = makeTemp('prunelle-files-387-s3open-')
    mkdirSync(join(appDir, 'src/routes'), { recursive: true })
    writeFileSync(join(appDir, 'src/routes/index.tsx'), 'export default function Home() { return <main>ok</main> }\n')
    await using app = await testApp({ root: appDir, plugins: [files] })
    expect((await app.get(files.signedUrl('users/42/f-00.png', '5m'))).status).toBe(404)

    // Bounded-concurrency deleteWhere()
    maxInFlight = 0
    const removed = await files.deleteWhere('users/42')
    expect(removed).toBe(15)
    expect(maxInFlight).toBeGreaterThan(1)
    expect(maxInFlight).toBeLessThanOrEqual(8)
    expect((await files.list('users/42')).length).toBe(0)
    expect((await files.list('users/420')).map(m => m.key)).toEqual(['users/420/keep.png'])
  })

  it('registers USER_DATA_SERVICE when userPrefix is configured, merges with other providers, and rejects unsafe userIds', async () => {
    expect(() => createFiles({ userPrefix: '', secret: TEST_SECRET })).toThrow(FilesError)
    expect(() => createFiles({ userPrefix: '../users', secret: TEST_SECRET })).toThrow(FilesError)

    const appDir = makeTemp('prunelle-files-387-rgpd-')
    mkdirSync(join(appDir, 'src/routes'), { recursive: true })
    writeFileSync(join(appDir, 'src/routes/index.tsx'), 'export default function Home() { return <main>ok</main> }\n')

    const files = createFiles({
      store: memoryFiles(),
      secret: TEST_SECRET,
      userPrefix: 'users',
      allow: ['image/png', 'application/pdf'],
    })

    const deletedOther: string[] = []
    let capturedService: { exportUser(id: string): Promise<Record<string, unknown>>, deleteUser(id: string): Promise<void> } | undefined

    const otherPlugin = definePlugin({
      name: 'test-other-user-data',
      server(api) {
        registerUserDataService(api, {
          async exportUser(userId) { return { notes: [{ owner: userId }] } },
          async deleteUser(userId) { deletedOther.push(userId) },
        })
      },
    })
    const inspectorPlugin = definePlugin({
      name: 'test-user-data-inspector',
      server(api) {
        capturedService = api.inject(USER_DATA_SERVICE)
      },
    })

    await files.put(PNG_BYTES, { key: 'users/42/avatar.png', public: true })
    await files.put(PDF_BYTES, { key: 'users/42/docs/invoice.pdf', public: false })
    await files.put(PNG_BYTES, { key: 'users/420/avatar.png', public: true })

    await using _app = await testApp({ root: appDir, plugins: [otherPlugin, files, inspectorPlugin] })
    expect(capturedService).toBeDefined()

    // Export merges both providers and includes only user 42's files
    const exported = await capturedService!.exportUser('42')
    expect(exported.notes).toEqual([{ owner: '42' }])
    const exportedFiles = exported.files as Array<{ key: string }>
    expect(exportedFiles.map(f => f.key)).toEqual(['users/42/avatar.png', 'users/42/docs/invoice.pdf'])

    // Unsafe userIds must throw and never delete unrelated files
    for (const badId of ['', '.', '..', '../420', '42/sub', '%2e%2e']) {
      await expect(capturedService!.exportUser(badId)).rejects.toThrow(FilesError)
      await expect(capturedService!.deleteUser(badId)).rejects.toThrow(FilesError)
    }
    expect((await files.list('users/42')).length).toBe(2)
    expect((await files.list('users/420')).length).toBe(1)

    // Delete erases both providers and leaves user 420 untouched
    deletedOther.length = 0
    await capturedService!.deleteUser('42')
    expect(deletedOther).toEqual(['42'])
    expect(await files.list('users/42')).toEqual([])
    expect((await files.list('users/420')).map(m => m.key)).toEqual(['users/420/avatar.png'])

    // Function form of userPrefix
    const fnFiles = createFiles({
      store: memoryFiles(),
      secret: TEST_SECRET,
      userPrefix: id => `tenants/acme/users/${id}`,
      allow: ['image/png'],
    })
    let fnService: { exportUser(id: string): Promise<Record<string, unknown>>, deleteUser(id: string): Promise<void> } | undefined
    const fnInspector = definePlugin({
      name: 'test-fn-inspector',
      server(api) { fnService = api.inject(USER_DATA_SERVICE) },
    })
    await fnFiles.put(PNG_BYTES, { key: 'tenants/acme/users/alice/pic.png', public: false })
    await fnFiles.put(PNG_BYTES, { key: 'tenants/acme/users/bob/pic.png', public: false })
    await using _app2 = await testApp({ root: appDir, plugins: [fnFiles, fnInspector] })
    const aliceExport = await fnService!.exportUser('alice')
    expect((aliceExport.files as Array<{ key: string }>).map(f => f.key)).toEqual(['tenants/acme/users/alice/pic.png'])
    await fnService!.deleteUser('alice')
    expect(await fnFiles.list('tenants/acme/users/alice')).toEqual([])
    expect((await fnFiles.list('tenants/acme/users/bob')).length).toBe(1)
  })
})

describe('@prunellejs/files server lifecycle and public lookups (#437, #441)', () => {
  function fakeApi(config: Record<string, unknown>) {
    const hooks: Array<() => void> = []
    const provided = new Map<unknown, unknown>()
    const api = {
      root: tmpdir(),
      config,
      route: () => {},
      provide: (key: unknown, value: unknown) => provided.set(key, value),
      inject: () => undefined,
      onShutdown: (fn: () => void) => hooks.push(fn),
    } as unknown as Parameters<NonNullable<ReturnType<typeof createFiles>['server']>>[0]
    return { api, provided, shutdown: () => hooks.forEach(fn => fn()) }
  }

  it('keeps the newer server\'s body limit when an older server stops (#437)', async () => {
    const files = createFiles({ store: memoryFiles(), secret: TEST_SECRET })
    const older = fakeApi({ maxRequestBodySize: 5 })
    const newer = fakeApi({ maxRequestBodySize: 5 })
    files.server!(older.api)
    files.server!(newer.api)
    older.shutdown()
    await expect(files.put(PNG_BYTES)).rejects.toThrow(FilesError)
  })

  it('does not find a public file through an encoded slash (#441)', async () => {
    const files = createFiles({ store: memoryFiles(), secret: TEST_SECRET, basePath: '/f' })
    await files.put(PNG_BYTES, { key: 'a/b.png', public: true })
    const server = fakeApi({})
    files.server!(server.api)
    const service = [...server.provided.values()][0] as { find: (path: string) => Promise<unknown> }
    expect(await service.find('/f/a/b.png')).toBeDefined()
    expect(await service.find('/f/a%2Fb.png')).toBeUndefined()
    expect(await service.find('/f/a%2fb.png')).toBeUndefined()
  })
})

describe('@prunellejs/files S3 store failures (#555, #560)', () => {
  const record = { key: 'a', bytes: PNG_BYTES, contentType: 'image/png', public: false, updatedAt: 1000, etag: 'e' }

  it('retries a failed legacy probe and leaves no version behind a failed put (#555)', async () => {
    const mock = createMockS3Client(2)
    const list = mock.list.bind(mock)
    let failures = 1
    mock.list = async (input) => {
      if (input?.prefix === 'objects/' && failures-- > 0)
        throw new Error('503 Slow Down')
      return list(input)
    }
    const store = s3Files({ bucket: 'b', client: mock })
    await expect(store.put(record)).rejects.toThrow('503')
    expect([...mock.objects.keys()]).toEqual([])
    await store.put(record)
    await store.put({ ...record, updatedAt: 2000 })
    expect(mock.objects.size).toBe(1)
    expect((await store.list()).map(m => m.key)).toEqual(['a'])
  })

  it('refuses a key whose S3 object key passes 1024 bytes before any request (#560)', async () => {
    const mock = createMockS3Client(2)
    const store = s3Files({ bucket: 'b', prefix: 'app', client: mock })
    const key = Array.from({ length: 5 }, () => 'x'.repeat(200)).join('/')
    const error = await Promise.resolve(store.put({ ...record, key })).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(FilesError)
    expect((error as FilesError).code).toBe('INVALID_KEY')
    expect((error as FilesError).message).toContain('1024')
    expect(mock.objects.size).toBe(0)
  })
})
