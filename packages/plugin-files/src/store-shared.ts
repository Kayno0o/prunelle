// Shared metadata serialization and bounded-concurrency helpers for `@prunellejs/files` stores.

import type { FileMetadata, FilePutRecord } from './types'

export function toMeta(record: FileMetadata): FileMetadata {
  return {
    key: record.key,
    contentType: record.contentType,
    size: record.size,
    etag: record.etag,
    public: record.public,
    updatedAt: record.updatedAt,
    ...(record.immutable === true ? { immutable: true } : {}),
  }
}

export function serializeMeta(record: FilePutRecord): string {
  return JSON.stringify(toMeta({ ...record, size: record.bytes.byteLength }))
}

export function parseMetaJson(raw: string): FileMetadata | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  }
  catch {
    return undefined
  }
  if (parsed === null || typeof parsed !== 'object')
    return undefined
  const obj = parsed as Record<string, unknown>
  if (
    typeof obj.key !== 'string'
    || typeof obj.contentType !== 'string'
    || typeof obj.size !== 'number'
    || typeof obj.etag !== 'string'
    || typeof obj.public !== 'boolean'
    || typeof obj.updatedAt !== 'number'
  ) {
    return undefined
  }
  return toMeta({
    key: obj.key,
    contentType: obj.contentType,
    size: obj.size,
    etag: obj.etag,
    public: obj.public,
    updatedAt: obj.updatedAt,
    immutable: obj.immutable === true,
  })
}

export async function runConcurrent<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0)
    return
  let index = 0
  const workerCount = Math.min(Math.max(1, concurrency), items.length)
  const runners: Promise<void>[] = []
  for (let i = 0; i < workerCount; i++) {
    runners.push((async () => {
      while (index < items.length) {
        const item = items[index++]!
        await worker(item)
      }
    })())
  }
  await Promise.all(runners)
}
