// Storage backends for `@prunellejs/files`: `memoryFiles`, `diskFiles`, and `s3Files` (built on Bun's native S3Client).

import type { FileMetadata, FilePutRecord, FileStore, OpenedFile, StoredFile } from './types'
import { keyMatchesPrefix, keysConflict, normalizeFileKey, normalizeFilePrefix } from './keys'
import { toMeta } from './store-shared'
import { FilesError } from './types'

export { bindDiskStoreRoot, diskFiles } from './store-disk'
export { s3Files } from './store-s3'

/** In-memory store for development and tests. Warned/refused in production unless `allowMemoryInProd: true`. */
export function memoryFiles(): FileStore {
  const entries = new Map<string, StoredFile>()

  return {
    kind: 'memory',
    put(record: FilePutRecord): void {
      const key = normalizeFileKey(record.key)
      for (const existing of entries.keys()) {
        if (keysConflict(existing, key))
          throw new FilesError('INVALID_KEY', `@prunellejs/files: key "${key}" conflicts with existing key "${existing}".`, 409)
      }
      const bytes = new Uint8Array(record.bytes)
      entries.set(key, { ...toMeta({ ...record, key, size: bytes.byteLength }), bytes })
    },
    get(key: string): StoredFile | undefined {
      const norm = normalizeFileKey(key)
      const found = entries.get(norm)
      if (found === undefined)
        return undefined
      return { ...found, bytes: new Uint8Array(found.bytes) }
    },
    open(key: string): OpenedFile | undefined {
      const found = entries.get(normalizeFileKey(key))
      return found === undefined ? undefined : { meta: toMeta(found), body: () => found.bytes }
    },
    stat(key: string): FileMetadata | undefined {
      const norm = normalizeFileKey(key)
      const found = entries.get(norm)
      return found === undefined ? undefined : toMeta(found)
    },
    delete(key: string): boolean {
      return entries.delete(normalizeFileKey(key))
    },
    list(prefix = ''): readonly FileMetadata[] {
      const norm = normalizeFilePrefix(prefix, { allowEmpty: true })
      const out: FileMetadata[] = []
      for (const item of entries.values()) {
        if (keyMatchesPrefix(item.key, norm))
          out.push(toMeta(item))
      }
      out.sort((a, b) => a.key.localeCompare(b.key))
      return out
    },
    deleteWhere(prefix: string): number {
      const norm = normalizeFilePrefix(prefix, { allowEmpty: false })
      let removed = 0
      for (const key of [...entries.keys()]) {
        if (keyMatchesPrefix(key, norm)) {
          entries.delete(key)
          removed++
        }
      }
      return removed
    },
  }
}
