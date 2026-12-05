// Bounded byte-budget LRU caches for compressed HTTP responses, build files, and precompressed sidecars.

export type CompressionEncoding = 'zstd' | 'gzip'

export const MIN_COMPRESS_BYTES = 256
const DEFAULT_MAX_CACHE_BYTES = 2 * 1024 * 1024
const DEFAULT_MAX_FILE_CACHE_BYTES = 8 * 1024 * 1024

// A variant compressed once and served many times takes gzip 6; one compressed for a single response takes gzip 3, about a quarter of the CPU for some 9% more bytes.
const GZIP_KEPT = 6
export const GZIP_PER_RESPONSE = 3
type GzipLevel = typeof GZIP_KEPT | typeof GZIP_PER_RESPONSE

// `undefined` when the input is too small to be worth compressing or does not shrink. A string goes to the compressor as is: encoding it first costs more than compressing it.
function shrink(input: Uint8Array<ArrayBuffer> | string, encoding: CompressionEncoding, gzipLevel: GzipLevel): Uint8Array<ArrayBuffer> | undefined {
  const size = typeof input === 'string' ? Buffer.byteLength(input) : input.byteLength
  if (size < MIN_COMPRESS_BYTES)
    return undefined
  const compressed = (encoding === 'zstd' ? Bun.zstdCompressSync(input, { level: 3 }) : Bun.gzipSync(input, { level: gzipLevel })) as Uint8Array<ArrayBuffer>
  return compressed.byteLength < size ? compressed : undefined
}

export class CompressionCache {
  // Path-keyed build files (assets, public, prerendered pages): bounded byte-budget LRU + in-flight dedup. `null` marks a file that does not shrink.
  readonly #files = new Map<string, Uint8Array<ArrayBuffer> | null>()
  readonly #fileInflight = new Map<string, Promise<Uint8Array<ArrayBuffer> | undefined>>()
  readonly #maxFileBytes: number
  readonly #maxFileEntryBytes: number
  #fileBytes = 0
  // Content-hashed HTML of routes rendered per request: a byte-budget LRU.
  readonly #map = new Map<string, { compressed: Uint8Array<ArrayBuffer>, source?: string }>()
  readonly #maxBytes: number
  readonly #maxEntryBytes: number
  #totalBytes = 0

  constructor(maxBytes = DEFAULT_MAX_CACHE_BYTES, maxFileBytes = DEFAULT_MAX_FILE_CACHE_BYTES) {
    this.#maxBytes = maxBytes
    this.#maxEntryBytes = Math.floor(maxBytes / 4)
    this.#maxFileBytes = maxFileBytes
    this.#maxFileEntryBytes = Math.floor(maxFileBytes / 4)
  }

  get(key: string): Uint8Array<ArrayBuffer> | undefined {
    const hit = this.#map.get(key)
    if (hit === undefined)
      return undefined
    if (this.#map.size > 1) {
      this.#map.delete(key)
      this.#map.set(key, hit)
    }
    return hit.compressed
  }

  #setEntry(key: string, entry: { compressed: Uint8Array<ArrayBuffer>, source?: string }): void {
    const size = entry.compressed.byteLength
    if (size > this.#maxEntryBytes)
      return
    const prev = this.#map.get(key)
    if (prev !== undefined) {
      this.#totalBytes -= prev.compressed.byteLength
      this.#map.delete(key)
    }
    this.#map.set(key, entry)
    this.#totalBytes += size
    while (this.#totalBytes > this.#maxBytes) {
      const oldest = this.#map.keys().next()
      if (oldest.done)
        break
      const evicted = this.#map.get(oldest.value)!
      this.#map.delete(oldest.value)
      this.#totalBytes -= evicted.compressed.byteLength
    }
  }

  set(key: string, value: Uint8Array<ArrayBuffer>): void {
    this.#setEntry(key, { compressed: value })
  }

  /** Compresses `input`, kept in the LRU under `staticKey` when given; without one nothing is stored. */
  compress(input: Uint8Array<ArrayBuffer> | string, encoding: CompressionEncoding, staticKey?: string): Uint8Array<ArrayBuffer> | undefined {
    const cacheKey = staticKey !== undefined ? `${encoding}:${staticKey}` : undefined
    const cached = cacheKey !== undefined ? this.get(cacheKey) : undefined
    if (cached !== undefined)
      return cached
    const compressed = shrink(input, encoding, cacheKey !== undefined ? GZIP_KEPT : GZIP_PER_RESPONSE)
    if (compressed !== undefined && cacheKey !== undefined)
      this.set(cacheKey, compressed)
    return compressed
  }

  /** Fast-path static HTML cache keyed by xxHash3 + length and verified by exact source equality (zero collision risk, zero SHA-256). */
  compressStaticHtml(html: string, encoding: CompressionEncoding): Uint8Array<ArrayBuffer> | undefined {
    const key = `${encoding}:h:${Bun.hash.xxHash3(html)}:${html.length}`
    const hit = this.#map.get(key)
    if (hit !== undefined && hit.source === html) {
      if (this.#map.size > 1) {
        this.#map.delete(key)
        this.#map.set(key, hit)
      }
      return hit.compressed
    }
    const compressed = shrink(html, encoding, GZIP_KEPT)
    if (compressed !== undefined)
      this.#setEntry(key, { compressed, source: html })
    return compressed
  }

  /** Synchronous cache probe for a kept build file (`undefined` = not loaded yet, `null` = did not shrink). */
  getFileSync(key: string, encoding: CompressionEncoding): Uint8Array<ArrayBuffer> | null | undefined {
    return this.#getKeptSync(`${encoding}:${key}`)
  }

  /** Synchronous cache probe for a kept precompressed sidecar (`undefined` = not loaded yet). */
  getSidecarSync(key: string): Uint8Array<ArrayBuffer> | null | undefined {
    return this.#getKeptSync(`sidecar:${key}`)
  }

  #getKeptSync(variantKey: string): Uint8Array<ArrayBuffer> | null | undefined {
    const hit = this.#files.get(variantKey)
    if (hit === undefined)
      return undefined
    if (this.#files.size > 1) {
      this.#files.delete(variantKey)
      this.#files.set(variantKey, hit)
    }
    return hit
  }

  /** The compressed variant of a build file, read and compressed on its first request only (deduped + bounded LRU); `undefined` when it does not shrink. */
  file(key: string, encoding: CompressionEncoding, read: () => Uint8Array<ArrayBuffer> | Promise<Uint8Array<ArrayBuffer>>): Promise<Uint8Array<ArrayBuffer> | undefined> {
    return this.#kept(`${encoding}:${key}`, async () => shrink(await read(), encoding, GZIP_KEPT))
  }

  /** Whether a file of `bytes` fits in the build-file LRU, so a request for it is answered from memory once read. */
  keeps(bytes: number): boolean {
    return bytes <= this.#maxFileEntryBytes
  }

  /** A `.br` or `.gz` file the build wrote, read on its first request only and kept in the same LRU, so a hot one is not opened per request. */
  sidecar(key: string, read: () => Promise<Uint8Array<ArrayBuffer>>): Promise<Uint8Array<ArrayBuffer> | undefined> {
    return this.#kept(`sidecar:${key}`, read)
  }

  async #kept(variantKey: string, produce: () => Promise<Uint8Array<ArrayBuffer> | undefined>): Promise<Uint8Array<ArrayBuffer> | undefined> {
    if (this.#files.has(variantKey)) {
      const hit = this.#files.get(variantKey)!
      if (this.#files.size > 1) {
        this.#files.delete(variantKey)
        this.#files.set(variantKey, hit)
      }
      return hit ?? undefined
    }
    const inflight = this.#fileInflight.get(variantKey)
    if (inflight !== undefined)
      return inflight

    const task = (async () => {
      const variant = (await produce()) ?? null
      if (variant === null) {
        this.#files.set(variantKey, null)
        return undefined
      }
      if (variant.byteLength <= this.#maxFileEntryBytes) {
        this.#files.set(variantKey, variant)
        this.#fileBytes += variant.byteLength
        while (this.#fileBytes > this.#maxFileBytes) {
          const oldest = this.#files.keys().next()
          if (oldest.done)
            break
          const evicted = this.#files.get(oldest.value)
          this.#files.delete(oldest.value)
          if (evicted !== null && evicted !== undefined)
            this.#fileBytes -= evicted.byteLength
        }
      }
      return variant
    })()

    this.#fileInflight.set(variantKey, task)
    try {
      return await task
    }
    finally {
      this.#fileInflight.delete(variantKey)
    }
  }
}
