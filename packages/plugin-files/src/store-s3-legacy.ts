// Reads the 0.11 S3 layout (`objects/<key>` plus a `meta/<key>.json` sidecar), so uploads made before 0.12 still serve, list and erase.

import type { FileMetadata } from './types'
import type { S3StoreContext } from './store-s3-shared'
import { keyMatchesPrefix } from './keys'
import { parseMetaJson, runConcurrent } from './store-shared'
import { deleteS3Path, isS3NotFound, listS3Paths } from './store-s3-shared'

const CONCURRENCY = 8

export const legacyObjectPath = (ctx: S3StoreContext, key: string): string => `${ctx.basePrefix}objects/${key}`
export const legacyMetaPath = (ctx: S3StoreContext, key: string): string => `${ctx.basePrefix}meta/${key}.json`

/** Whether the bucket holds any object written by 0.11: asked once per store, so a migrated bucket costs one request. */
export async function hasLegacyObjects(ctx: S3StoreContext): Promise<boolean> {
  return (await listS3Paths(ctx.getClient(), `${ctx.basePrefix}objects/`, 1)).length > 0
}

async function readMeta(ctx: S3StoreContext, key: string): Promise<FileMetadata | undefined> {
  try {
    return parseMetaJson(await ctx.getClient().file(legacyMetaPath(ctx, key)).text())
  }
  catch (error) {
    if (isS3NotFound(error))
      return undefined
    throw error
  }
}

/** The metadata of a 0.11 file whose object is still there. */
export async function legacyStat(ctx: S3StoreContext, key: string): Promise<FileMetadata | undefined> {
  const [meta, exists] = await Promise.all([readMeta(ctx, key), ctx.getClient().file(legacyObjectPath(ctx, key)).exists()])
  return meta !== undefined && exists ? meta : undefined
}

export async function legacyList(ctx: S3StoreContext, normPrefix: string): Promise<FileMetadata[]> {
  const client = ctx.getClient()
  const metaBase = `${ctx.basePrefix}meta/`
  const paths = (await listS3Paths(client, normPrefix.length > 0 ? `${metaBase}${normPrefix}` : metaBase)).filter(path => path.endsWith('.json'))
  const out: FileMetadata[] = []
  await runConcurrent(paths, CONCURRENCY, async (path) => {
    try {
      const meta = parseMetaJson(await client.file(path).text())
      if (meta !== undefined && keyMatchesPrefix(meta.key, normPrefix))
        out.push(meta)
    }
    catch (error) {
      if (!isS3NotFound(error))
        throw error
    }
  })
  return out
}

/** Every key a 0.11 layout holds under a prefix, an object whose sidecar never landed included. */
export async function legacyKeys(ctx: S3StoreContext, normPrefix: string): Promise<string[]> {
  const client = ctx.getClient()
  const metaBase = `${ctx.basePrefix}meta/`
  const objectBase = `${ctx.basePrefix}objects/`
  const [metas, objects] = await Promise.all([
    listS3Paths(client, `${metaBase}${normPrefix}`),
    listS3Paths(client, `${objectBase}${normPrefix}`),
  ])
  const keys = new Set<string>()
  for (const path of metas) {
    if (path.endsWith('.json'))
      keys.add(path.slice(metaBase.length, -'.json'.length))
  }
  for (const path of objects)
    keys.add(path.slice(objectBase.length))
  return [...keys].filter(key => keyMatchesPrefix(key, normPrefix))
}

/** Removes both objects of a 0.11 file and says whether any existed. */
export async function legacyDelete(ctx: S3StoreContext, key: string, knownToExist = false): Promise<boolean> {
  const client = ctx.getClient()
  const existed = knownToExist || await client.file(legacyObjectPath(ctx, key)).exists() || await client.file(legacyMetaPath(ctx, key)).exists()
  await Promise.all([deleteS3Path(client, legacyObjectPath(ctx, key)), deleteS3Path(client, legacyMetaPath(ctx, key))])
  return existed
}
