// S3-compatible object storage backend for `@prunellejs/files`, built on Bun's native `S3Client`.

import type { S3Options } from 'bun'
import type { FileMetadata, FilePutRecord, FileStore, OpenedFile, S3ClientLike, S3FilesOptions, StoredFile } from './types'
import { S3Client } from 'bun'
import { keyMatchesPrefix, normalizeFileKey, normalizeFilePrefix } from './keys'
import { parseMetaJson, runConcurrent, serializeMeta } from './store-shared'

const S3_CONCURRENCY = 8

interface S3StoreContext {
  readonly basePrefix: string
  getClient(): S3ClientLike
  objectKey(normKey: string): string
  metaKey(normKey: string): string
}

function isS3NotFound(error: unknown): boolean {
  if (error === null || typeof error !== 'object')
    return false
  const rec = error as { code?: unknown, status?: unknown, statusCode?: unknown, name?: unknown }
  return rec.code === 'NoSuchKey'
    || rec.code === 'ERR_S3_NOT_FOUND'
    || rec.name === 'NoSuchKey'
    || rec.status === 404
    || rec.statusCode === 404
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

async function readS3Meta(ctx: S3StoreContext, normKey: string): Promise<FileMetadata | undefined> {
  try {
    return parseMetaJson(await ctx.getClient().file(ctx.metaKey(normKey)).text())
  }
  catch (error) {
    if (isS3NotFound(error))
      return undefined
    throw error
  }
}

async function listS3Paths(client: S3ClientLike, searchPrefix: string): Promise<string[]> {
  const paths: string[] = []
  let continuationToken: string | undefined
  for (;;) {
    const input: { prefix?: string, continuationToken?: string } = { prefix: searchPrefix }
    if (continuationToken !== undefined)
      input.continuationToken = continuationToken
    const page = await client.list(input)
    for (const item of page.contents ?? [])
      paths.push(item.key)
    if (page.isTruncated !== true || page.nextContinuationToken === undefined)
      return paths
    continuationToken = page.nextContinuationToken
  }
}

// An object whose metadata never landed has no meta file to be found by, so deleteWhere lists the objects as well.
async function listS3ObjectKeys(ctx: S3StoreContext, normPrefix: string): Promise<string[]> {
  const objectBase = `${ctx.basePrefix}objects/`
  const paths = await listS3Paths(ctx.getClient(), normPrefix.length > 0 ? `${objectBase}${normPrefix}` : objectBase)
  return paths.map(path => path.slice(objectBase.length)).filter(key => keyMatchesPrefix(key, normPrefix))
}

async function listS3Meta(ctx: S3StoreContext, normPrefix: string): Promise<FileMetadata[]> {
  const client = ctx.getClient()
  const metaBase = `${ctx.basePrefix}meta/`
  const metaPaths = (await listS3Paths(client, normPrefix.length > 0 ? `${metaBase}${normPrefix}` : metaBase))
    .filter(path => path.endsWith('.json'))

  const out: FileMetadata[] = []
  await runConcurrent(metaPaths, S3_CONCURRENCY, async (metaPath) => {
    try {
      const meta = parseMetaJson(await client.file(metaPath).text())
      if (meta !== undefined && keyMatchesPrefix(meta.key, normPrefix))
        out.push(meta)
    }
    catch (error) {
      if (!isS3NotFound(error))
        throw error
    }
  })
  out.sort((a, b) => a.key.localeCompare(b.key))
  return out
}

async function deleteS3Path(client: S3ClientLike, path: string): Promise<void> {
  try {
    await client.delete(path)
  }
  catch (error) {
    if (!isS3NotFound(error))
      throw error
  }
}

async function deleteS3Pair(ctx: S3StoreContext, normKey: string): Promise<boolean> {
  const client = ctx.getClient()
  const objPath = ctx.objectKey(normKey)
  const mPath = ctx.metaKey(normKey)
  const [metaExists, objExists] = await Promise.all([
    client.file(mPath).exists(),
    client.file(objPath).exists(),
  ])
  await Promise.all([deleteS3Path(client, objPath), deleteS3Path(client, mPath)])
  return metaExists || objExists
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
    objectKey: (normKey: string): string => `${basePrefix}objects/${normKey}`,
    metaKey: (normKey: string): string => `${basePrefix}meta/${normKey}.json`,
  }

  return {
    kind: 's3',
    async put(record: FilePutRecord): Promise<void> {
      const client = ctx.getClient()
      const key = normalizeFileKey(record.key)
      const existedBefore = await client.file(ctx.objectKey(key)).exists()
      await client.file(ctx.objectKey(key), { type: record.contentType }).write(record.bytes, { type: record.contentType })
      try {
        await client.file(ctx.metaKey(key), { type: 'application/json' }).write(serializeMeta({ ...record, key }), { type: 'application/json' })
      }
      catch (error) {
        if (!existedBefore) {
          await client.delete(ctx.objectKey(key)).catch((cleanupError: unknown) => {
            throw new AggregateError([error, cleanupError], `@prunellejs/files: the metadata of "${key}" was not written and its object could not be removed, so it stays until deleteWhere erases it`)
          })
        }
        throw error
      }
    },
    async open(key: string): Promise<OpenedFile | undefined> {
      const norm = normalizeFileKey(key)
      const file = ctx.getClient().file(ctx.objectKey(norm))
      const [meta, exists] = await Promise.all([readS3Meta(ctx, norm), file.exists()])
      if (meta === undefined || !exists)
        return undefined
      return {
        meta,
        body: () => file.stream !== undefined ? file.stream() : file.arrayBuffer().then(buffer => new Uint8Array(buffer)),
      }
    },
    async get(key: string): Promise<StoredFile | undefined> {
      const norm = normalizeFileKey(key)
      const objFile = ctx.getClient().file(ctx.objectKey(norm))
      const [meta, exists] = await Promise.all([readS3Meta(ctx, norm), objFile.exists()])
      if (meta === undefined || !exists)
        return undefined
      try {
        const bytes = new Uint8Array(await objFile.arrayBuffer())
        return { ...meta, bytes, size: bytes.byteLength }
      }
      catch (error) {
        if (isS3NotFound(error))
          return undefined
        throw error
      }
    },
    async stat(key: string): Promise<FileMetadata | undefined> {
      const norm = normalizeFileKey(key)
      const [meta, exists] = await Promise.all([readS3Meta(ctx, norm), ctx.getClient().file(ctx.objectKey(norm)).exists()])
      return meta !== undefined && exists ? meta : undefined
    },
    async delete(key: string): Promise<boolean> {
      return await deleteS3Pair(ctx, normalizeFileKey(key))
    },
    async list(prefix = ''): Promise<readonly FileMetadata[]> {
      return await listS3Meta(ctx, normalizeFilePrefix(prefix, { allowEmpty: true }))
    },
    async deleteWhere(prefix: string): Promise<number> {
      const norm = normalizeFilePrefix(prefix, { allowEmpty: false })
      const [metas, objectKeys] = await Promise.all([listS3Meta(ctx, norm), listS3ObjectKeys(ctx, norm)])
      const keys = new Set(metas.map(meta => meta.key))
      for (const key of objectKeys)
        keys.add(key)
      let removed = 0
      await runConcurrent([...keys], S3_CONCURRENCY, async (key) => {
        if (await deleteS3Pair(ctx, key))
          removed++
      })
      return removed
    },
  }
}
