// @prunellejs/files — Zero-dependency file upload storage (disk, Bun S3, memory), magic-byte MIME sniffing,
// signed private URLs, active-type hardening, and RGPD prefix erasure for Prunelle.

import type { PublicFilesService } from 'prunelle/config'
import type { RequestContext } from 'prunelle/server'
import type { FileInput, FileMetadata, Files, FilesOptions, FileStore, OpenedFile, PutFileOptions, StoredFile, TtlInput } from './types'
import { definePlugin, PUBLIC_FILES_SERVICE, registerUserDataService } from 'prunelle/config'
import { deriveKey, nodeEnv, startSecret } from 'prunelle/server'
import { ENCODED_FORBIDDEN_RE, encodeKeySegments, formatAttachmentDisposition, normalizeBasePath, normalizeFileKey, normalizeFilePrefix, parseTtlSeconds, sanitizeFilenameStem, signFileUrl, verifyFileSignature } from './keys'
import { parseByteRange, sliceStream } from './range'
import { DEFAULT_ALLOWED_MIMES, extensionForMime, mimeMatchesAllowlist, sniffMime } from './sniff'
import { filesProcessingList } from './processing-list'
import { bindDiskStoreRoot, memoryFiles } from './stores'
import { FilesError } from './types'

export { encodeKeySegments, normalizeFileKey, normalizeFilePrefix, parseTtlSeconds } from './keys'
export { DEFAULT_ALLOWED_MIMES, extensionForMime, mimeMatchesAllowlist, sniffMime } from './sniff'
export { diskFiles, memoryFiles, s3Files } from './stores'
export { FilesError } from './types'
export type {
  FileInput,
  FileMetadata,
  FilePutRecord,
  Files,
  FilesErrorCode,
  FilesOptions,
  FileStore,
  OpenedFile,
  PutFileOptions,
  S3ClientLike,
  S3FileLike,
  S3FilesOptions,
  S3ListResultLike,
  StoredFile,
  TtlInput,
} from './types'

const DEFAULT_MAX_SIZE = 10 * 1024 * 1024 // 10 MiB
const MIN_PROD_SECRET_BYTES = 32
const DEFAULT_PUBLIC_CACHE_CONTROL = 'public, max-age=31536000, immutable'
// A public file under a key the app chose can be overwritten, so it is revalidated by ETag instead of held for a year.
const REVALIDATE_PUBLIC_CACHE_CONTROL = 'public, no-cache'
const DEFAULT_PRIVATE_CACHE_CONTROL = 'private, no-store'

// Types a browser would run script from if it rendered them inline, PDF included through its viewer's JavaScript.
const ACTIVE_CONTENT_TYPES = new Set([
  'application/pdf',
  'image/svg+xml',
  'text/html',
  'application/xhtml+xml',
  'text/xml',
  'application/xml',
])

function formatEtag(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.startsWith('"') && trimmed.endsWith('"'))
    return trimmed
  return `"${trimmed.replaceAll('"', '')}"`
}

function stripWeakTag(tag: string): string {
  const trimmed = tag.trim()
  return trimmed.startsWith('W/') || trimmed.startsWith('w/') ? trimmed.slice(2).trim() : trimmed
}

function etagMatches(ifNoneMatch: string | null, quotedEtag: string): boolean {
  if (ifNoneMatch === null || ifNoneMatch.trim().length === 0)
    return false
  const target = stripWeakTag(quotedEtag)
  const candidates = ifNoneMatch.split(',')
  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i]!.trim()
    if (candidate === '*' || stripWeakTag(candidate) === target)
      return true
  }
  return false
}

async function readInputBytes(input: FileInput, maxSize: number): Promise<{ bytes: Uint8Array, inferredName: string | undefined }> {
  if (input instanceof Blob) {
    if (input.size > maxSize) {
      throw new FilesError(
        'FILE_TOO_LARGE',
        `@prunellejs/files: file size (${input.size} bytes) exceeds maximum allowed size (${maxSize} bytes).`,
        413,
      )
    }
    const bytes = await input.bytes()
    if (bytes.byteLength > maxSize) {
      throw new FilesError(
        'FILE_TOO_LARGE',
        `@prunellejs/files: file size (${bytes.byteLength} bytes) exceeds maximum allowed size (${maxSize} bytes).`,
        413,
      )
    }
    const inferredName = 'name' in input && typeof input.name === 'string' && input.name.length > 0 ? input.name : undefined
    return { bytes, inferredName }
  }

  const bytes = input instanceof Uint8Array
    ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
    : new Uint8Array(input)

  if (bytes.byteLength > maxSize) {
    throw new FilesError(
      'FILE_TOO_LARGE',
      `@prunellejs/files: file size (${bytes.byteLength} bytes) exceeds maximum allowed size (${maxSize} bytes).`,
      413,
    )
  }
  return { bytes, inferredName: undefined }
}

function generateKey(prefix: string | undefined, filename: string | undefined, contentType: string): string {
  const normPrefix = prefix !== undefined && prefix.length > 0
    ? normalizeFilePrefix(prefix, { allowEmpty: false })
    : ''
  const stem = sanitizeFilenameStem(filename)
  const id = crypto.getRandomValues(new Uint8Array(16)).toHex()
  const ext = extensionForMime(contentType)
  const leaf = stem.length > 0 ? `${stem}-${id}.${ext}` : `${id}.${ext}`
  return normPrefix.length > 0 ? `${normPrefix}/${leaf}` : leaf
}

function detectAndValidateMime(bytes: Uint8Array, allow: readonly string[], allowEmpty: boolean): string {
  if (bytes.byteLength === 0) {
    if (!allowEmpty)
      throw new FilesError('EMPTY_FILE', '@prunellejs/files: empty (0-byte) files are not allowed; pass `allowEmpty: true` to permit them.', 400)
    return 'application/octet-stream'
  }

  const detected = sniffMime(bytes)
  if (detected === undefined) {
    throw new FilesError(
      'UNKNOWN_MIME',
      '@prunellejs/files: could not detect a recognized MIME type from file bytes; refusing unverified binary content.',
      415,
    )
  }

  if (!mimeMatchesAllowlist(detected, allow)) {
    throw new FilesError(
      'DISALLOWED_MIME',
      `@prunellejs/files: detected MIME type "${detected}" is not allowed (allowed: ${allow.join(', ')}).`,
      415,
    )
  }

  return detected
}

function readServerMaxBodySize(config: Readonly<Record<string, unknown>> | undefined): number | undefined {
  const raw = config?.maxRequestBodySize
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : undefined
}

/** The store's one lookup for serving: `open()` when it has one, else `get()` whose bytes are already in hand. */
async function lookup(store: FileStore, key: string): Promise<OpenedFile | undefined> {
  if (store.open !== undefined)
    return await store.open(key)
  const file = await store.get(key)
  return file === undefined ? undefined : { meta: file, body: () => file.bytes }
}

/** The public files this plugin serves, by path, for a plugin that transforms them (`@prunellejs/images` resizing an upload). */
function publicFilesService(store: FileStore, basePath: string): PublicFilesService {
  const prefix = `${basePath}/`
  return {
    async find(path) {
      if (!path.startsWith(prefix))
        return undefined
      const raw = path.slice(prefix.length)
      // Checked before decoding: `a%2Fb` would otherwise turn into the key `a/b`.
      if (ENCODED_FORBIDDEN_RE.test(raw))
        return undefined
      let key: string
      try {
        key = normalizeFileKey(raw.split('/').map(decodeURIComponent).join('/'))
      }
      catch {
        return undefined
      }
      const opened = await lookup(store, key)
      if (opened === undefined || !opened.meta.public)
        return undefined
      return {
        contentType: opened.meta.contentType,
        etag: opened.meta.etag,
        bytes: async () => {
          const body = await opened.body()
          return body instanceof Uint8Array ? new Uint8Array(body) : await Bun.readableStreamToBytes(body)
        },
      }
    },
  }
}

function buildFileHeaders(key: string, meta: FileMetadata, cacheControl: string): { headers: Headers, quotedEtag: string } {
  const quotedEtag = formatEtag(meta.etag)
  const headers = new Headers({
    'content-type': meta.contentType,
    'content-length': String(meta.size),
    'etag': quotedEtag,
    'cache-control': cacheControl,
    'x-content-type-options': 'nosniff',
    'accept-ranges': 'bytes',
  })

  if (ACTIVE_CONTENT_TYPES.has(meta.contentType.toLowerCase())) {
    headers.set('content-disposition', formatAttachmentDisposition(key))
    headers.set('content-security-policy', "default-src 'none'; sandbox")
  }

  return { headers, quotedEtag }
}

async function buildServeResponse(
  ctx: RequestContext,
  key: string,
  opened: OpenedFile,
  cacheControl: string,
): Promise<Response> {
  const { headers, quotedEtag } = buildFileHeaders(key, opened.meta, cacheControl)
  if (etagMatches(ctx.request.headers.get('if-none-match'), quotedEtag))
    return new Response(null, { status: 304, headers })

  if (opened.redirect !== undefined && !ACTIVE_CONTENT_TYPES.has(opened.meta.contentType.toLowerCase()))
    return new Response(null, { status: 302, headers: { 'location': opened.redirect, 'cache-control': 'private, no-store' } })

  // A validator that is not this file's means the client holds another version, which gets the whole file.
  const ifRange = ctx.request.headers.get('if-range')
  const range = ifRange === null || etagMatches(ifRange, quotedEtag) ? parseByteRange(ctx.request.headers.get('range'), opened.meta.size) : undefined
  if (range === 'unsatisfiable') {
    headers.set('content-range', `bytes */${opened.meta.size}`)
    headers.delete('content-length')
    return new Response(null, { status: 416, headers })
  }

  if (range === undefined) {
    const body = await opened.body()
    return new Response(body instanceof Uint8Array ? new Uint8Array(body) : body, { status: 200, headers })
  }

  headers.set('content-range', `bytes ${range.start}-${range.end}/${opened.meta.size}`)
  headers.set('content-length', String(range.end - range.start + 1))
  if (opened.slice !== undefined) {
    const part = await opened.slice(range)
    return new Response(part instanceof Uint8Array ? new Uint8Array(part) : part, { status: 206, headers })
  }
  const body = await opened.body()
  const part = body instanceof Uint8Array ? new Uint8Array(body.subarray(range.start, range.end + 1)) : sliceStream(body, range.start, range.end)
  return new Response(part, { status: 206, headers })
}

function buildHeadResponse(
  ctx: RequestContext,
  key: string,
  meta: FileMetadata,
  cacheControl: string,
): Response {
  const { headers, quotedEtag } = buildFileHeaders(key, meta, cacheControl)
  if (etagMatches(ctx.request.headers.get('if-none-match'), quotedEtag))
    return new Response(null, { status: 304, headers })
  return new Response(null, { status: 200, headers })
}

function createSecretResolver(explicitSecret: string | undefined): {
  configured: () => string | undefined
  resolve: () => string
} {
  const configured = (): string | undefined =>
    explicitSecret ?? process.env.FILES_SECRET ?? process.env.AUTH_SECRET

  const resolve = (): string => {
    const raw = configured()
    if (raw !== undefined && raw.length > 0) {
      if (nodeEnv() === 'production' && Buffer.byteLength(raw, 'utf8') < MIN_PROD_SECRET_BYTES) {
        throw new FilesError(
          'INVALID_CONFIG',
          `@prunellejs/files: signing secret must be at least ${MIN_PROD_SECRET_BYTES} UTF-8 bytes in production.`,
          500,
        )
      }
      return raw
    }
    if (nodeEnv() === 'production') {
      throw new FilesError(
        'INVALID_CONFIG',
        `@prunellejs/files: set FILES_SECRET (or AUTH_SECRET, or createFiles({ secret })) to at least ${MIN_PROD_SECRET_BYTES} bytes in production.`,
        500,
      )
    }
    return deriveKey('files-secret', startSecret()).toString('hex')
  }

  return { configured, resolve }
}

interface ServeRouteDeps {
  store: FileStore
  /** Set when the app chose one `Cache-Control` for every public file. */
  publicCacheControl: string | undefined
  privateCacheControl: string
  verifySignedUrl: (key: string, exp: string | number | null | undefined, sig: string | null | undefined) => boolean
}

function createServeHandler(deps: ServeRouteDeps): (ctx: RequestContext) => Promise<Response> {
  return async (ctx: RequestContext): Promise<Response> => {
    const isHead = ctx.request.method === 'HEAD'
    const rawKey = ctx.params.key
    if (rawKey === undefined || rawKey.length === 0)
      return new Response(isHead ? null : 'Invalid file key', { status: 400, headers: { 'cache-control': 'no-store' } })

    let key: string
    try {
      key = normalizeFileKey(rawKey)
    }
    catch {
      return new Response(isHead ? null : 'Invalid file key', { status: 400, headers: { 'cache-control': 'no-store' } })
    }

    const expParam = ctx.url.searchParams.get('exp')
    const sigParam = ctx.url.searchParams.get('sig')
    const isSignedRequest = expParam !== null || sigParam !== null
    const signatureValid = isSignedRequest && deps.verifySignedUrl(key, expParam, sigParam)

    if (isHead) {
      const meta = await deps.store.stat(key)
      if (meta === undefined)
        return signatureValid ? new Response(null, { status: 404, headers: { 'cache-control': 'no-store' } }) : forbidden(deps, true)
      if (!meta.public && !signatureValid)
        return forbidden(deps, true)

      const publicCache = deps.publicCacheControl ?? (meta.immutable === true ? DEFAULT_PUBLIC_CACHE_CONTROL : REVALIDATE_PUBLIC_CACHE_CONTROL)
      return buildHeadResponse(ctx, key, meta, isSignedRequest || !meta.public ? deps.privateCacheControl : publicCache)
    }

    const opened = await lookup(deps.store, key)
    // Without a valid signature a missing key and a private one answer alike, so a probe learns nothing about which keys exist.
    if (opened === undefined)
      return signatureValid ? new Response('Not Found', { status: 404, headers: { 'cache-control': 'no-store' } }) : forbidden(deps, false)
    if (!opened.meta.public && !signatureValid)
      return forbidden(deps, false)

    const publicCache = deps.publicCacheControl ?? (opened.meta.immutable === true ? DEFAULT_PUBLIC_CACHE_CONTROL : REVALIDATE_PUBLIC_CACHE_CONTROL)
    return await buildServeResponse(ctx, key, opened, isSignedRequest || !opened.meta.public ? deps.privateCacheControl : publicCache)
  }
}

function forbidden(deps: ServeRouteDeps, isHead: boolean): Response {
  return new Response(isHead ? null : 'Forbidden', { status: 403, headers: { 'cache-control': deps.privateCacheControl } })
}

function assertSafeUserId(userId: string): string {
  if (typeof userId !== 'string' || userId.length === 0 || userId.includes('/'))
    throw new FilesError('INVALID_KEY', '@prunellejs/files: userId must be a non-empty single path segment.', 400)
  return normalizeFileKey(userId)
}

function createUserPrefixResolver(
  userPrefix: string | ((userId: string) => string) | undefined,
): ((userId: string) => string) | undefined {
  if (userPrefix === undefined)
    return undefined
  if (typeof userPrefix === 'string') {
    const base = normalizeFilePrefix(userPrefix, { allowEmpty: false })
    return (userId: string): string => {
      const safeId = assertSafeUserId(userId)
      const resolved = normalizeFilePrefix(`${base}/${safeId}`, { allowEmpty: false })
      if (!resolved.startsWith(`${base}/`) || resolved.length <= base.length + 1)
        throw new FilesError('INVALID_KEY', '@prunellejs/files: resolved user prefix escapes configured userPrefix.', 400)
      return resolved
    }
  }
  return (userId: string): string => {
    const safeId = assertSafeUserId(userId)
    return normalizeFilePrefix(userPrefix(safeId), { allowEmpty: false })
  }
}

/**
 * Creates a `@prunellejs/files` plugin and storage handle.
 * Register the returned object in `prunelle.config.ts` (`plugins: [files]`) and import it in routes/actions
 * to call `files.put()`, `files.url()`, `files.signedUrl()`, `files.delete()`, and `files.deleteWhere()`.
 */
export function createFiles(options: FilesOptions = {}): Files {
  const store: FileStore = options.store ?? memoryFiles()
  const basePath = normalizeBasePath(options.basePath)
  const defaultAllow = options.allow ?? DEFAULT_ALLOWED_MIMES
  const defaultPublic = options.defaultPublic ?? false
  const publicCacheControl = options.publicCacheControl
  const privateCacheControl = options.privateCacheControl ?? DEFAULT_PRIVATE_CACHE_CONTROL
  const allowMemoryInProd = options.allowMemoryInProd === true
  const now = options.now ?? (() => Date.now())
  const resolveUserPrefix = createUserPrefixResolver(options.userPrefix)

  if (options.maxSize !== undefined && (!Number.isFinite(options.maxSize) || options.maxSize <= 0))
    throw new FilesError('INVALID_CONFIG', '@prunellejs/files: maxSize must be a positive finite number of bytes.', 500)

  let serverMaxBodySize: number | undefined
  // `prunelle dev` starts a server before it stops the one it replaces: only the latest one may clear the limit.
  let serverGeneration = 0
  const secret = createSecretResolver(options.secret)

  const effectiveMaxSize = (override?: number): number => {
    const limit = override ?? options.maxSize ?? serverMaxBodySize ?? DEFAULT_MAX_SIZE
    if (!Number.isFinite(limit) || limit <= 0)
      throw new FilesError('INVALID_CONFIG', '@prunellejs/files: maxSize must be a positive finite number of bytes.', 400)
    return limit
  }

  const verifySignedUrl = (
    key: string,
    exp: string | number | null | undefined,
    sig: string | null | undefined,
  ): boolean => {
    let normalized: string
    try {
      normalized = normalizeFileKey(key)
    }
    catch {
      return false
    }
    return verifyFileSignature(normalized, exp, sig, secret.resolve(), now())
  }

  const deleteWherePrefix = async (prefix: string): Promise<number> => {
    const norm = normalizeFilePrefix(prefix, { allowEmpty: false })
    if (store.deleteWhere !== undefined)
      return await store.deleteWhere(norm)
    const matching = await store.list(norm)
    let removed = 0
    for (let i = 0; i < matching.length; i++) {
      if (await store.delete(matching[i]!.key))
        removed++
    }
    return removed
  }

  const serveFileRoute = createServeHandler({ store, publicCacheControl, privateCacheControl, verifySignedUrl })

  const plugin = definePlugin({
    name: '@prunellejs/files',
    processing: filesProcessingList({ storeKind: store.kind, defaultPublic }),
    requires() {
      const unmet: string[] = []
      if (store.kind === 'memory' && !allowMemoryInProd) {
        unmet.push(
          'store is memoryFiles(), which loses uploads on restart: pass `diskFiles(dir)` or `s3Files(...)` to `createFiles({ store })`, or set `allowMemoryInProd: true`.',
        )
      }
      const configured = secret.configured()
      if (configured === undefined || Buffer.byteLength(configured, 'utf8') < MIN_PROD_SECRET_BYTES) {
        unmet.push(
          `no signing secret of at least ${MIN_PROD_SECRET_BYTES} bytes: set \`FILES_SECRET\` (or \`AUTH_SECRET\`), or pass \`secret\` to \`createFiles()\`.`,
        )
      }
      return unmet
    },
    build(ctx) {
      if (ctx.isStatic) {
        throw new Error(
          '@prunellejs/files cannot run with `prunelle build --static`: file uploads, private signed URLs, and deletions require a running server. Build without `--static` or remove `@prunellejs/files`.',
        )
      }
    },
    server(api) {
      bindDiskStoreRoot(store, api.root)
      const mine = ++serverGeneration
      serverMaxBodySize = readServerMaxBodySize(api.config)
      api.route('GET', `${basePath}/*key`, serveFileRoute)
      api.provide(PUBLIC_FILES_SERVICE, publicFilesService(store, basePath))
      if (resolveUserPrefix !== undefined) {
        registerUserDataService(api, {
          exportUser: async userId => ({ files: await store.list(resolveUserPrefix(userId)) }),
          async deleteUser(userId) {
            await deleteWherePrefix(resolveUserPrefix(userId))
          },
        })
      }
      api.onShutdown(() => {
        if (serverGeneration === mine)
          serverMaxBodySize = undefined
      })
    },
  })

  return {
    ...plugin,
    store,
    basePath,
    async put(input: FileInput, putOpts: PutFileOptions = {}): Promise<string> {
      const maxSize = effectiveMaxSize(putOpts.maxSize)
      const allow = putOpts.allow ?? defaultAllow
      const allowEmpty = putOpts.allowEmpty === true

      const { bytes, inferredName } = await readInputBytes(input, maxSize)
      const contentType = detectAndValidateMime(bytes, allow, allowEmpty)

      const key = putOpts.key !== undefined
        ? normalizeFileKey(putOpts.key)
        : generateKey(putOpts.prefix, putOpts.filename ?? inferredName, contentType)

      const etag = new Bun.CryptoHasher('sha256').update(bytes).digest('hex').slice(0, 32)
      const isPublic = putOpts.public ?? defaultPublic

      await store.put({
        key,
        bytes,
        contentType,
        etag,
        public: isPublic,
        updatedAt: now(),
        immutable: putOpts.key === undefined,
      })

      return key
    },
    async get(key: string): Promise<StoredFile | undefined> {
      return await store.get(normalizeFileKey(key))
    },
    async stat(key: string): Promise<FileMetadata | undefined> {
      return await store.stat(normalizeFileKey(key))
    },
    async list(prefix = ''): Promise<readonly FileMetadata[]> {
      return await store.list(normalizeFilePrefix(prefix, { allowEmpty: true }))
    },
    async delete(key: string): Promise<boolean> {
      return await store.delete(normalizeFileKey(key))
    },
    async deleteWhere(prefix: string): Promise<number> {
      return await deleteWherePrefix(prefix)
    },
    url(key: string): string {
      return `${basePath}/${encodeKeySegments(key)}`
    },
    signedUrl(key: string, ttl: TtlInput): string {
      const normalized = normalizeFileKey(key)
      const ttlSeconds = parseTtlSeconds(ttl)
      const exp = Math.floor(now() / 1000) + ttlSeconds
      const sig = signFileUrl(normalized, exp, secret.resolve())
      return `${basePath}/${encodeKeySegments(normalized)}?exp=${exp}&sig=${encodeURIComponent(sig)}`
    },
    verifySignedUrl,
  }
}
