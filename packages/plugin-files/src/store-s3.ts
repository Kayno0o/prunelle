// S3-compatible object storage backend for `@prunellejs/files`, built on Bun's native `S3Client`.
//
// Bun's `S3Client` writes no user metadata (`x-amz-meta-*`) and has no `DeleteObjects`, so the metadata lives in the object's own key:
// `blobs/<key>/v1.<updatedAt>.<size>.<flags>.<etag>.<encoded content type>`. One PUT stores bytes and metadata together, so a failed overwrite
// never pairs new bytes with old metadata, `list()` is one listing without a read per file, and a presigned URL points straight at the object.
// An overwrite writes a new version and then removes the lower ones; the highest version is the file.

import type { S3Options } from 'bun'
import type { FileMetadata, FilePutRecord, FileStore, OpenedFile, S3ClientLike, S3FilesOptions, StoredFile } from './types'
import type { S3StoreContext } from './store-s3-shared'
import { S3Client } from 'bun'
import { keyMatchesPrefix, normalizeFileKey, normalizeFilePrefix } from './keys'
import { FilesError } from './types'
import { hasLegacyObjects, legacyDelete, legacyKeys, legacyList, legacyObjectPath, legacyStat } from './store-s3-legacy'
import { deleteS3Path, isS3NotFound, listS3Paths } from './store-s3-shared'
import { runConcurrent } from './store-shared'

const S3_CONCURRENCY = 8
const DEFAULT_REDIRECT_SECONDS = 60
const MAX_S3_KEY_BYTES = 1024

interface Version {
  readonly path: string
  readonly leaf: string
  readonly meta: FileMetadata
}

function buildBunS3Options(options: S3FilesOptions): S3Options {
  const s3Opts: S3Options = {}
  if (options.bucket !== undefined)
    s3Opts.bucket = options.bucket
  if (options.region !== undefined)
    s3Opts.region = options.region
  if (options.endpoint !== undefined)
    s3Opts.endpoint = options.endpoint
  if (options.accessKeyId !== undefined)
    s3Opts.accessKeyId = options.accessKeyId
  if (options.secretAccessKey !== undefined)
    s3Opts.secretAccessKey = options.secretAccessKey
  if (options.sessionToken !== undefined)
    s3Opts.sessionToken = options.sessionToken
  return s3Opts
}

function encodeLeaf(record: FilePutRecord): string {
  const flags = `${record.public ? 'p' : ''}${record.immutable === true ? 'i' : ''}` || '0'
  return `v1.${record.updatedAt}.${record.bytes.byteLength}.${flags}.${record.etag}.${encodeURIComponent(record.contentType)}`
}

function parseVersion(blobBase: string, path: string): Version | undefined {
  if (!path.startsWith(blobBase))
    return undefined
  const rel = path.slice(blobBase.length)
  const slash = rel.lastIndexOf('/')
  if (slash <= 0)
    return undefined
  const leaf = rel.slice(slash + 1)
  const parts = leaf.split('.')
  if (parts.length < 6 || parts[0] !== 'v1')
    return undefined
  const updatedAt = Number(parts[1])
  const size = Number(parts[2])
  if (!Number.isFinite(updatedAt) || !Number.isFinite(size))
    return undefined
  return {
    path,
    leaf,
    meta: {
      key: rel.slice(0, slash),
      contentType: decodeURIComponent(parts.slice(5).join('.')),
      size,
      etag: parts[4]!,
      public: parts[3]!.includes('p'),
      updatedAt,
      ...(parts[3]!.includes('i') ? { immutable: true } : {}),
    },
  }
}

function compareVersions(a: Version, b: Version): number {
  return a.meta.updatedAt - b.meta.updatedAt || (a.leaf < b.leaf ? -1 : a.leaf > b.leaf ? 1 : 0)
}

/** The versions under a key (`exact`) or under every key a prefix matches, grouped by key, lowest version first. */
async function listVersions(ctx: S3StoreContext, search: string, exact: boolean): Promise<Map<string, Version[]>> {
  const blobBase = `${ctx.basePrefix}blobs/`
  const listPrefix = exact ? `${blobBase}${search}/` : `${blobBase}${search}`
  const out = new Map<string, Version[]>()
  for (const path of await listS3Paths(ctx.getClient(), listPrefix)) {
    const version = parseVersion(blobBase, path)
    if (version === undefined || (exact ? version.meta.key !== search : !keyMatchesPrefix(version.meta.key, search)))
      continue
    const group = out.get(version.meta.key)
    if (group === undefined)
      out.set(version.meta.key, [version])
    else
      group.push(version)
  }
  for (const group of out.values())
    group.sort(compareVersions)
  return out
}

/**
 * S3-compatible object storage built directly on Bun's native `S3Client` (zero npm dependencies).
 * Works with AWS S3, Cloudflare R2, MinIO, Scaleway Object Storage, or an injected `client` in tests.
 * Instantiates `S3Client` lazily on the first store operation so importing config or running `prunelle check` stays side-effect-free.
 */
export function s3Files(options: S3FilesOptions = {}): FileStore {
  const basePrefix = options.prefix !== undefined && options.prefix.length > 0
    ? `${normalizeFilePrefix(options.prefix, { allowEmpty: false })}/`
    : ''
  let cachedClient: S3ClientLike | undefined = options.client
  const ctx: S3StoreContext = {
    basePrefix,
    getClient(): S3ClientLike {
      cachedClient ??= new S3Client(buildBunS3Options(options))
      return cachedClient
    },
  }
  const redirectSeconds = options.redirect === true ? DEFAULT_REDIRECT_SECONDS : options.redirect === false ? undefined : options.redirect
  let legacy: Promise<boolean> | undefined
  const hasLegacy = (): Promise<boolean> => {
    legacy ??= hasLegacyObjects(ctx).catch((error: unknown) => {
      legacy = undefined
      throw error
    })
    return legacy
  }

  // The listing a read makes already shows an object a concurrent put left behind, so the read removes every version but the newest.
  const currentVersion = async (key: string): Promise<Version | undefined> => {
    const versions = (await listVersions(ctx, key, true)).get(key) ?? []
    if (versions.length > 1) {
      const client = ctx.getClient()
      await runConcurrent(versions.slice(0, -1), S3_CONCURRENCY, version => deleteS3Path(client, version.path))
    }
    return versions.at(-1)
  }

  const openPath = (path: string, meta: FileMetadata): OpenedFile => {
    const client = ctx.getClient()
    const file = client.file(path)
    const redirect = redirectSeconds !== undefined && client.presign !== undefined ? client.presign(path, { expiresIn: redirectSeconds }) : undefined
    return {
      meta,
      ...(redirect !== undefined ? { redirect } : {}),
      body: () => file.stream !== undefined ? file.stream() : file.arrayBuffer().then(buffer => new Uint8Array(buffer)),
    }
  }

  const open = async (key: string): Promise<OpenedFile | undefined> => {
    const norm = normalizeFileKey(key)
    const version = await currentVersion(norm)
    if (version !== undefined)
      return openPath(version.path, version.meta)
    const meta = await hasLegacy() ? await legacyStat(ctx, norm) : undefined
    return meta === undefined ? undefined : openPath(legacyObjectPath(ctx, norm), meta)
  }

  return {
    kind: 's3',
    async put(record: FilePutRecord): Promise<void> {
      const client = ctx.getClient()
      const key = normalizeFileKey(record.key)
      const before = (await listVersions(ctx, key, true)).get(key) ?? []
      // A rewrite within the same millisecond must still outrank the version it replaces.
      const updatedAt = Math.max(record.updatedAt, (before.at(-1)?.meta.updatedAt ?? -1) + 1)
      const path = `${basePrefix}blobs/${key}/${encodeLeaf({ ...record, updatedAt })}`
      const pathBytes = new TextEncoder().encode(path).byteLength
      if (pathBytes > MAX_S3_KEY_BYTES)
        throw new FilesError('INVALID_KEY', `@prunellejs/files: invalid key: its S3 object key is ${pathBytes} bytes, past the ${MAX_S3_KEY_BYTES} bytes S3 allows (the prefix, "blobs/" and the version name count): use a shorter key.`, 400)
      // The legacy probe runs before the write so a failure of it leaves no version behind.
      const legacyPresent = await hasLegacy()
      await client.file(path, { type: record.contentType }).write(record.bytes, { type: record.contentType })
      await runConcurrent(before, S3_CONCURRENCY, version => deleteS3Path(client, version.path))
      if (legacyPresent)
        await legacyDelete(ctx, key)
    },
    open,
    async get(key: string): Promise<StoredFile | undefined> {
      const opened = await open(key)
      if (opened === undefined)
        return undefined
      try {
        const body = await opened.body()
        const bytes = body instanceof Uint8Array ? body : await Bun.readableStreamToBytes(body)
        return { ...opened.meta, bytes, size: bytes.byteLength }
      }
      catch (error) {
        if (isS3NotFound(error))
          return undefined
        throw error
      }
    },
    async stat(key: string): Promise<FileMetadata | undefined> {
      const norm = normalizeFileKey(key)
      const version = await currentVersion(norm)
      if (version !== undefined)
        return version.meta
      return await hasLegacy() ? await legacyStat(ctx, norm) : undefined
    },
    async delete(key: string): Promise<boolean> {
      const norm = normalizeFileKey(key)
      const client = ctx.getClient()
      const versions = (await listVersions(ctx, norm, true)).get(norm) ?? []
      await runConcurrent(versions, S3_CONCURRENCY, version => deleteS3Path(client, version.path))
      const legacyRemoved = await hasLegacy() ? await legacyDelete(ctx, norm) : false
      return versions.length > 0 || legacyRemoved
    },
    async list(prefix = ''): Promise<readonly FileMetadata[]> {
      const norm = normalizeFilePrefix(prefix, { allowEmpty: true })
      const found = new Map<string, FileMetadata>()
      if (await hasLegacy()) {
        for (const meta of await legacyList(ctx, norm))
          found.set(meta.key, meta)
      }
      for (const [key, versions] of await listVersions(ctx, norm, false))
        found.set(key, versions.at(-1)!.meta)
      return [...found.values()].sort((a, b) => a.key.localeCompare(b.key))
    },
    async deleteWhere(prefix: string): Promise<number> {
      const norm = normalizeFilePrefix(prefix, { allowEmpty: false })
      const client = ctx.getClient()
      const withLegacy = await hasLegacy()
      const [groups, legacyFound] = await Promise.all([listVersions(ctx, norm, false), withLegacy ? legacyKeys(ctx, norm) : []])
      const keys = new Set([...groups.keys(), ...legacyFound])
      const paths = [...groups.values()].flat().map(version => version.path)
      await runConcurrent(paths, S3_CONCURRENCY, path => deleteS3Path(client, path))
      await runConcurrent(legacyFound, S3_CONCURRENCY, async (key) => {
        await legacyDelete(ctx, key, true)
      })
      return keys.size
    },
  }
}
