// Storage backends for `@prunellejs/files`: `memoryFiles`, `diskFiles`, and `s3Files` (built on Bun's native S3Client).

import type { S3Options } from 'bun'
import type { FileMetadata, FilePutRecord, FileStore, S3ClientLike, S3FilesOptions, StoredFile } from './types'
import { randomBytes } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { S3Client } from 'bun'
import { isInside } from 'prunelle/config'
import { keyMatchesPrefix, keysConflict, normalizeFileKey, normalizeFilePrefix } from './keys'
import { FilesError } from './types'

interface SerializedMeta {
  key: string
  contentType: string
  size: number
  etag: string
  public: boolean
  updatedAt: number
}

function toMeta(record: FileMetadata): FileMetadata {
  return {
    key: record.key,
    contentType: record.contentType,
    size: record.size,
    etag: record.etag,
    public: record.public,
    updatedAt: record.updatedAt,
  }
}

function parseMetaJson(raw: string): FileMetadata | undefined {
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
  return {
    key: obj.key,
    contentType: obj.contentType,
    size: obj.size,
    etag: obj.etag,
    public: obj.public,
    updatedAt: obj.updatedAt,
  }
}

function isEnoent(error: unknown): boolean {
  if (error === null || typeof error !== 'object')
    return false
  const code = (error as { code?: unknown }).code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

function isMissingOrDir(error: unknown): boolean {
  if (isEnoent(error))
    return true
  if (error === null || typeof error !== 'object')
    return false
  return (error as { code?: unknown }).code === 'EISDIR'
}

function isRegularFile(path: string): boolean {
  try {
    return lstatSync(path).isFile()
  }
  catch (error) {
    if (isEnoent(error))
      return false
    throw error
  }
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
      entries.set(key, {
        key,
        bytes,
        contentType: record.contentType,
        size: bytes.byteLength,
        etag: record.etag,
        public: record.public,
        updatedAt: record.updatedAt,
      })
    },
    get(key: string): StoredFile | undefined {
      const norm = normalizeFileKey(key)
      const found = entries.get(norm)
      if (found === undefined)
        return undefined
      return { ...found, bytes: new Uint8Array(found.bytes) }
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

function assertNoSymlinkChain(baseDir: string, targetPath: string): void {
  if (!isInside(baseDir, targetPath))
    throw new FilesError('INVALID_KEY', '@prunellejs/files: resolved path escapes storage directory.', 400)

  if (!existsSync(baseDir))
    return

  const realBase = realpathSync(baseDir)
  const relParts = targetPath.slice(baseDir.length).replace(/^[/\\]+/, '').split(/[/\\]+/).filter(Boolean)
  let current = baseDir
  for (let i = 0; i < relParts.length; i++) {
    current = join(current, relParts[i]!)
    if (!existsSync(current))
      break
    const stat = lstatSync(current)
    if (stat.isSymbolicLink())
      throw new FilesError('INVALID_KEY', '@prunellejs/files: symlinks are not permitted inside diskFiles storage.', 400)
    const realCurrent = realpathSync(current)
    if (!isInside(realBase, realCurrent, { orSame: true }))
      throw new FilesError('INVALID_KEY', '@prunellejs/files: canonical path escapes storage directory.', 400)
  }
}

function resolveDiskPath(baseDir: string, relKey: string): string {
  const target = resolve(baseDir, relKey)
  assertNoSymlinkChain(baseDir, target)
  return target
}

function assertNoDiskConflict(baseDir: string, relPath: string, key: string): void {
  if (!existsSync(baseDir))
    return
  const parts = relPath.split('/')
  let current = baseDir
  for (let i = 0; i < parts.length - 1; i++) {
    current = join(current, parts[i]!)
    if (!existsSync(current))
      return
    const st = lstatSync(current)
    if (!st.isDirectory()) {
      throw new FilesError(
        'INVALID_KEY',
        `@prunellejs/files: key "${key}" conflicts with an existing key at "${parts.slice(0, i + 1).join('/')}".`,
        409,
      )
    }
  }
  const target = join(current, parts[parts.length - 1]!)
  if (existsSync(target) && lstatSync(target).isDirectory()) {
    throw new FilesError(
      'INVALID_KEY',
      `@prunellejs/files: key "${key}" conflicts with existing keys under "${relPath}/".`,
      409,
    )
  }
}

function writeFileAtomic(tmpDir: string, targetPath: string, data: Uint8Array | string): void {
  const parent = dirname(targetPath)
  mkdirSync(parent, { recursive: true })
  mkdirSync(tmpDir, { recursive: true })
  const tmpPath = join(tmpDir, `${randomBytes(12).toString('hex')}.tmp`)
  writeFileSync(tmpPath, data, { mode: 0o600 })
  try {
    renameSync(tmpPath, targetPath)
  }
  catch (error) {
    try {
      unlinkSync(tmpPath)
    }
    catch (cleanupError) {
      if (!isEnoent(cleanupError))
        throw cleanupError
    }
    throw error
  }
}

function removeFileIfExists(path: string): boolean {
  try {
    if (lstatSync(path).isDirectory())
      return false
    unlinkSync(path)
    return true
  }
  catch (error) {
    if (isEnoent(error))
      return false
    throw error
  }
}

function pruneEmptyDirs(startDir: string, stopAt: string): void {
  let current = startDir
  while (isInside(stopAt, current)) {
    try {
      const entries = readdirSync(current)
      if (entries.length > 0)
        break
      rmdirSync(current)
    }
    catch (error) {
      if (isEnoent(error))
        break
      return
    }
    current = dirname(current)
  }
}

function collectDiskMeta(dir: string, realMetaRoot: string, normalizedPrefix: string, out: FileMetadata[]): void {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  }
  catch (error) {
    if (isEnoent(error))
      return
    throw error
  }

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!
    if (entry.isSymbolicLink())
      continue
    const full = join(dir, entry.name)
    const realFull = realpathSync(full)
    if (!isInside(realMetaRoot, realFull))
      continue

    if (entry.isDirectory()) {
      collectDiskMeta(full, realMetaRoot, normalizedPrefix, out)
    }
    else if (entry.isFile() && entry.name.endsWith('.json')) {
      const meta = parseMetaJson(readFileSync(full, 'utf8'))
      if (meta !== undefined && keyMatchesPrefix(meta.key, normalizedPrefix))
        out.push(meta)
    }
  }
}

/**
 * Local disk storage under `dir`.
 * Stores objects under `<dir>/objects/<key>` and metadata under `<dir>/meta/<key>.json` so metadata
 * can never collide with or be directly served as an object, and enforces `isInside` + symlink checks on every operation.
 */
export function diskFiles(dir: string): FileStore {
  if (typeof dir !== 'string' || dir.trim().length === 0)
    throw new FilesError('INVALID_CONFIG', '@prunellejs/files: diskFiles(dir) requires a non-empty directory path.', 500)

  const rootDir = resolve(dir)
  const objectsDir = join(rootDir, 'objects')
  const metaDir = join(rootDir, 'meta')
  const tmpDir = join(rootDir, '.tmp')

  const readDiskMeta = (normKey: string): FileMetadata | undefined => {
    const metaPath = resolveDiskPath(metaDir, `${normKey}.json`)
    try {
      return parseMetaJson(readFileSync(metaPath, 'utf8'))
    }
    catch (error) {
      if (isMissingOrDir(error))
        return undefined
      throw error
    }
  }

  const removeOne = (normKey: string): boolean => {
    const objectPath = resolveDiskPath(objectsDir, normKey)
    const metaPath = resolveDiskPath(metaDir, `${normKey}.json`)
    const removedObj = removeFileIfExists(objectPath)
    const removedMeta = removeFileIfExists(metaPath)
    if (removedObj)
      pruneEmptyDirs(dirname(objectPath), objectsDir)
    if (removedMeta)
      pruneEmptyDirs(dirname(metaPath), metaDir)
    return removedObj || removedMeta
  }

  return {
    kind: 'disk',
    put(record: FilePutRecord): void {
      const key = normalizeFileKey(record.key)
      const objectPath = resolveDiskPath(objectsDir, key)
      const metaPath = resolveDiskPath(metaDir, `${key}.json`)
      resolveDiskPath(rootDir, '.tmp')
      assertNoDiskConflict(objectsDir, key, key)
      assertNoDiskConflict(metaDir, `${key}.json`, key)

      mkdirSync(objectsDir, { recursive: true })
      mkdirSync(metaDir, { recursive: true })

      const existedBefore = isRegularFile(objectPath)
      writeFileAtomic(tmpDir, objectPath, record.bytes)
      const serialized: SerializedMeta = {
        key,
        contentType: record.contentType,
        size: record.bytes.byteLength,
        etag: record.etag,
        public: record.public,
        updatedAt: record.updatedAt,
      }
      try {
        writeFileAtomic(tmpDir, metaPath, JSON.stringify(serialized))
      }
      catch (error) {
        if (!existedBefore) {
          removeFileIfExists(objectPath)
          pruneEmptyDirs(dirname(objectPath), objectsDir)
        }
        throw error
      }
    },
    get(key: string): StoredFile | undefined {
      const norm = normalizeFileKey(key)
      const meta = readDiskMeta(norm)
      if (meta === undefined)
        return undefined
      const objectPath = resolveDiskPath(objectsDir, norm)
      try {
        const bytes = new Uint8Array(readFileSync(objectPath))
        return { ...meta, bytes, size: bytes.byteLength }
      }
      catch (error) {
        if (isMissingOrDir(error))
          return undefined
        throw error
      }
    },
    stat(key: string): FileMetadata | undefined {
      const norm = normalizeFileKey(key)
      const meta = readDiskMeta(norm)
      if (meta === undefined)
        return undefined
      const objectPath = resolveDiskPath(objectsDir, norm)
      return isRegularFile(objectPath) ? meta : undefined
    },
    delete(key: string): boolean {
      return removeOne(normalizeFileKey(key))
    },
    list(prefix = ''): readonly FileMetadata[] {
      const norm = normalizeFilePrefix(prefix, { allowEmpty: true })
      if (!existsSync(metaDir))
        return []
      const realMetaRoot = realpathSync(metaDir)
      const out: FileMetadata[] = []
      collectDiskMeta(metaDir, realMetaRoot, norm, out)
      out.sort((a, b) => a.key.localeCompare(b.key))
      return out
    },
    deleteWhere(prefix: string): number {
      const norm = normalizeFilePrefix(prefix, { allowEmpty: false })
      if (!existsSync(metaDir))
        return 0
      const realMetaRoot = realpathSync(metaDir)
      const matching: FileMetadata[] = []
      collectDiskMeta(metaDir, realMetaRoot, norm, matching)
      let removed = 0
      for (let i = 0; i < matching.length; i++) {
        if (removeOne(matching[i]!.key))
          removed++
      }
      return removed
    },
  }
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

/**
 * S3-compatible object storage built directly on Bun's native `S3Client` (zero npm dependencies).
 * Works with AWS S3, Cloudflare R2, MinIO, Scaleway Object Storage, or an injected `client` in tests.
 */
export function s3Files(options: S3FilesOptions = {}): FileStore {
  const basePrefix = options.prefix !== undefined && options.prefix.length > 0
    ? `${normalizeFilePrefix(options.prefix, { allowEmpty: false })}/`
    : ''
  const client: S3ClientLike = options.client ?? new S3Client(buildBunS3Options(options))

  const objectKey = (normKey: string): string => `${basePrefix}objects/${normKey}`
  const metaKey = (normKey: string): string => `${basePrefix}meta/${normKey}.json`

  const readS3Meta = async (normKey: string): Promise<FileMetadata | undefined> => {
    const file = client.file(metaKey(normKey))
    if (!(await file.exists()))
      return undefined
    try {
      return parseMetaJson(await file.text())
    }
    catch (error) {
      if (isS3NotFound(error))
        return undefined
      throw error
    }
  }

  const listS3Meta = async (normPrefix: string): Promise<FileMetadata[]> => {
    const metaBase = `${basePrefix}meta/`
    const searchPrefix = normPrefix.length > 0 ? `${metaBase}${normPrefix}` : metaBase
    const metaPaths: string[] = []
    let continuationToken: string | undefined

    for (;;) {
      const input: { prefix?: string, continuationToken?: string } = { prefix: searchPrefix }
      if (continuationToken !== undefined)
        input.continuationToken = continuationToken
      const page = await client.list(input)
      for (const item of page.contents ?? []) {
        if (item.key.endsWith('.json'))
          metaPaths.push(item.key)
      }
      if (page.isTruncated !== true || page.nextContinuationToken === undefined)
        break
      continuationToken = page.nextContinuationToken
    }

    const out: FileMetadata[] = []
    for (let i = 0; i < metaPaths.length; i++) {
      try {
        const meta = parseMetaJson(await client.file(metaPaths[i]!).text())
        if (meta !== undefined && keyMatchesPrefix(meta.key, normPrefix))
          out.push(meta)
      }
      catch (error) {
        if (!isS3NotFound(error))
          throw error
      }
    }
    out.sort((a, b) => a.key.localeCompare(b.key))
    return out
  }

  const deleteS3Pair = async (normKey: string): Promise<boolean> => {
    const objPath = objectKey(normKey)
    const mPath = metaKey(normKey)
    const existed = (await client.file(mPath).exists()) || (await client.file(objPath).exists())
    for (const path of [objPath, mPath]) {
      try {
        await client.delete(path)
      }
      catch (error) {
        if (!isS3NotFound(error))
          throw error
      }
    }
    return existed
  }

  return {
    kind: 's3',
    async put(record: FilePutRecord): Promise<void> {
      const key = normalizeFileKey(record.key)
      await client.file(objectKey(key), { type: record.contentType }).write(record.bytes, { type: record.contentType })
      const serialized: SerializedMeta = {
        key,
        contentType: record.contentType,
        size: record.bytes.byteLength,
        etag: record.etag,
        public: record.public,
        updatedAt: record.updatedAt,
      }
      await client.file(metaKey(key), { type: 'application/json' }).write(JSON.stringify(serialized), { type: 'application/json' })
    },
    async get(key: string): Promise<StoredFile | undefined> {
      const norm = normalizeFileKey(key)
      const meta = await readS3Meta(norm)
      if (meta === undefined)
        return undefined
      const objFile = client.file(objectKey(norm))
      if (!(await objFile.exists()))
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
      const meta = await readS3Meta(norm)
      if (meta === undefined)
        return undefined
      return (await client.file(objectKey(norm)).exists()) ? meta : undefined
    },
    async delete(key: string): Promise<boolean> {
      return await deleteS3Pair(normalizeFileKey(key))
    },
    async list(prefix = ''): Promise<readonly FileMetadata[]> {
      return await listS3Meta(normalizeFilePrefix(prefix, { allowEmpty: true }))
    },
    async deleteWhere(prefix: string): Promise<number> {
      const items = await listS3Meta(normalizeFilePrefix(prefix, { allowEmpty: false }))
      let removed = 0
      for (let i = 0; i < items.length; i++) {
        if (await deleteS3Pair(items[i]!.key))
          removed++
      }
      return removed
    },
  }
}
