// Helpers shared by the S3 store and its reader of the 0.11 sidecar layout.

import type { S3ClientLike } from './types'

export interface S3StoreContext {
  readonly basePrefix: string
  getClient(): S3ClientLike
}

export function isS3NotFound(error: unknown): boolean {
  if (error === null || typeof error !== 'object')
    return false
  const rec = error as { code?: unknown, status?: unknown, statusCode?: unknown, name?: unknown }
  return rec.code === 'NoSuchKey'
    || rec.code === 'ERR_S3_NOT_FOUND'
    || rec.name === 'NoSuchKey'
    || rec.status === 404
    || rec.statusCode === 404
}

export async function listS3Paths(client: S3ClientLike, searchPrefix: string, maxKeys?: number): Promise<string[]> {
  const paths: string[] = []
  let continuationToken: string | undefined
  for (;;) {
    const input: { prefix?: string, continuationToken?: string, maxKeys?: number } = { prefix: searchPrefix }
    if (continuationToken !== undefined)
      input.continuationToken = continuationToken
    if (maxKeys !== undefined)
      input.maxKeys = maxKeys
    const page = await client.list(input)
    for (const item of page.contents ?? [])
      paths.push(item.key)
    if (maxKeys !== undefined || page.isTruncated !== true || page.nextContinuationToken === undefined)
      return paths
    continuationToken = page.nextContinuationToken
  }
}

export async function deleteS3Path(client: S3ClientLike, path: string): Promise<void> {
  try {
    await client.delete(path)
  }
  catch (error) {
    if (!isS3NotFound(error))
      throw error
  }
}
