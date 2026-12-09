// Async local disk storage backend for `@prunellejs/files`.

import type { Stats } from 'node:fs'
import type { FileMetadata, FilePutRecord, FileStore, OpenedFile, StoredFile } from './types'
import { constants as fsConstants } from 'node:fs'
import { lstat, mkdir, open, readdir, realpath, rename, rmdir, unlink, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { isInside } from 'prunelle/config'
import { keyMatchesPrefix, normalizeFileKey, normalizeFilePrefix } from './keys'
import { parseMetaJson, serializeMeta } from './store-shared'
import { FilesError } from './types'

const BIND_DISK_ROOT = Symbol.for('prunelle.files.bindDiskRoot')
const NOFOLLOW_READ_FLAGS = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0)
const UTF8_DECODER = new TextDecoder()

interface DiskRootBindable {
  [BIND_DISK_ROOT]?: (root: string) => void
}

/** Binds a relative `diskFiles(dir)` store to the server's `api.root`; no-op for absolute paths or other stores. */
export function bindDiskStoreRoot(store: FileStore, root: string): void {
  const bind = (store as DiskRootBindable)[BIND_DISK_ROOT]
  if (typeof bind === 'function')
    bind(root)
}

function errorCode(error: unknown): unknown {
  if (error === null || typeof error !== 'object')
    return undefined
  return (error as { code?: unknown }).code
}

function isEnoent(error: unknown): boolean {
  const code = errorCode(error)
  return code === 'ENOENT' || code === 'ENOTDIR'
}

function isMissingOrDir(error: unknown): boolean {
  return isEnoent(error) || errorCode(error) === 'EISDIR'
}

async function statRegularFile(path: string): Promise<Stats | undefined> {
  try {
    const info = await lstat(path)
    return info.isFile() ? info : undefined
  }
  catch (error) {
    if (isMissingOrDir(error))
      return undefined
    throw error
  }
}

async function readNoFollowBytes(path: string): Promise<Uint8Array | undefined> {
  let handle
  try {
    handle = await open(path, NOFOLLOW_READ_FLAGS)
  }
  catch (error) {
    if (isMissingOrDir(error))
      return undefined
    if (errorCode(error) === 'ELOOP')
      throw new FilesError('INVALID_KEY', '@prunellejs/files: symlinks are not permitted inside diskFiles storage.', 400)
    throw error
  }
  try {
    const buf = await handle.readFile()
    return new Uint8Array(buf)
  }
  catch (error) {
    if (isMissingOrDir(error))
      return undefined
    throw error
  }
  finally {
    await handle.close()
  }
}

async function readNoFollowUtf8(path: string): Promise<string | undefined> {
  const bytes = await readNoFollowBytes(path)
  return bytes === undefined ? undefined : UTF8_DECODER.decode(bytes)
}

async function assertNoSymlinkChain(baseDir: string, targetPath: string): Promise<void> {
  if (!isInside(baseDir, targetPath))
    throw new FilesError('INVALID_KEY', '@prunellejs/files: resolved path escapes storage directory.', 400)

  let realBase: string
  try {
    realBase = await realpath(baseDir)
  }
  catch (error) {
    if (isEnoent(error))
      return
    throw error
  }

  const relParts = targetPath.slice(baseDir.length).replace(/^[/\\]+/, '').split(/[/\\]+/).filter(Boolean)
  let current = baseDir
  for (let i = 0; i < relParts.length; i++) {
    current = join(current, relParts[i]!)
    let info: Stats
    try {
      info = await lstat(current)
    }
    catch (error) {
      if (isEnoent(error))
        break
      throw error
    }
    if (info.isSymbolicLink())
      throw new FilesError('INVALID_KEY', '@prunellejs/files: symlinks are not permitted inside diskFiles storage.', 400)
    const realCurrent = await realpath(current)
    if (!isInside(realBase, realCurrent, { orSame: true }))
      throw new FilesError('INVALID_KEY', '@prunellejs/files: canonical path escapes storage directory.', 400)
  }
}

async function resolveDiskPath(baseDir: string, relKey: string): Promise<string> {
  const target = resolve(baseDir, relKey)
  await assertNoSymlinkChain(baseDir, target)
  return target
}

async function assertNoDiskConflict(baseDir: string, relPath: string, key: string): Promise<void> {
  try {
    await lstat(baseDir)
  }
  catch (error) {
    if (isEnoent(error))
      return
    throw error
  }

  const parts = relPath.split('/')
  let current = baseDir
  for (let i = 0; i < parts.length - 1; i++) {
    current = join(current, parts[i]!)
    let st: Stats
    try {
      st = await lstat(current)
    }
    catch (error) {
      if (isEnoent(error))
        return
      throw error
    }
    if (!st.isDirectory()) {
      throw new FilesError(
        'INVALID_KEY',
        `@prunellejs/files: key "${key}" conflicts with an existing key at "${parts.slice(0, i + 1).join('/')}".`,
        409,
      )
    }
  }

  const target = join(current, parts[parts.length - 1]!)
  try {
    const targetStat = await lstat(target)
    if (targetStat.isDirectory()) {
      throw new FilesError(
        'INVALID_KEY',
        `@prunellejs/files: key "${key}" conflicts with existing keys under "${relPath}/".`,
        409,
      )
    }
  }
  catch (error) {
    if (isEnoent(error))
      return
    throw error
  }
}

async function writeFileAtomic(tmpDir: string, targetPath: string, data: Uint8Array | string): Promise<void> {
  const parent = dirname(targetPath)
  await mkdir(parent, { recursive: true })
  await mkdir(tmpDir, { recursive: true })
  const tmpPath = join(tmpDir, `${crypto.getRandomValues(new Uint8Array(12)).toHex()}.tmp`)
  await writeFile(tmpPath, data, { mode: 0o600 })
  try {
    await rename(tmpPath, targetPath)
  }
  catch (error) {
    try {
      await unlink(tmpPath)
    }
    catch (cleanupError) {
      if (!isEnoent(cleanupError))
        throw cleanupError
    }
    throw error
  }
}

async function removeFileIfExists(path: string): Promise<boolean> {
  try {
    if ((await lstat(path)).isDirectory())
      return false
    await unlink(path)
    return true
  }
  catch (error) {
    if (isEnoent(error))
      return false
    throw error
  }
}

async function pruneEmptyDirs(startDir: string, stopAt: string): Promise<void> {
  let current = startDir
  while (isInside(stopAt, current)) {
    try {
      const entries = await readdir(current)
      if (entries.length > 0)
        break
      await rmdir(current)
    }
    catch (error) {
      if (isEnoent(error))
        break
      return
    }
    current = dirname(current)
  }
}

async function collectDiskMeta(dir: string, realMetaRoot: string, normalizedPrefix: string, out: FileMetadata[]): Promise<void> {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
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
    let realFull: string
    try {
      realFull = await realpath(full)
    }
    catch (error) {
      if (isEnoent(error))
        continue
      throw error
    }
    if (!isInside(realMetaRoot, realFull))
      continue

    if (entry.isDirectory()) {
      await collectDiskMeta(full, realMetaRoot, normalizedPrefix, out)
    }
    else if (entry.isFile() && entry.name.endsWith('.json')) {
      const raw = await readNoFollowUtf8(full)
      if (raw === undefined)
        continue
      const meta = parseMetaJson(raw)
      if (meta !== undefined && keyMatchesPrefix(meta.key, normalizedPrefix))
        out.push(meta)
    }
  }
}

async function collectDiskObjectKeys(root: string, dir: string, normalizedPrefix: string, out: Set<string>): Promise<void> {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  }
  catch (error) {
    if (isEnoent(error))
      return
    throw error
  }

  for (const entry of entries) {
    if (entry.isSymbolicLink())
      continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      await collectDiskObjectKeys(root, full, normalizedPrefix, out)
      continue
    }
    const key = full.slice(root.length + 1).split(/[/\\]/).join('/')
    if (entry.isFile() && keyMatchesPrefix(key, normalizedPrefix))
      out.add(key)
  }
}

/**
 * Local disk storage under `dir` (async I/O).
 * Relative paths resolve against the app root (`api.root`) once mounted in `createFiles()`, or `process.cwd()` standalone.
 * Stores objects under `<dir>/objects/<key>` and metadata under `<dir>/meta/<key>.json` so metadata
 * can never collide with or be directly served as an object, and enforces `isInside` + symlink checks on every operation.
 */
export function diskFiles(dir: string): FileStore {
  if (typeof dir !== 'string' || dir.trim().length === 0)
    throw new FilesError('INVALID_CONFIG', '@prunellejs/files: diskFiles(dir) requires a non-empty directory path.', 500)

  const rawDir = dir
  const fixedRoot = isAbsolute(rawDir) ? resolve(rawDir) : undefined
  let boundRoot: string | undefined

  const resolveDirs = (): { rootDir: string, objectsDir: string, metaDir: string, tmpDir: string } => {
    const rootDir = fixedRoot ?? (boundRoot !== undefined ? resolve(boundRoot, rawDir) : resolve(rawDir))
    return {
      rootDir,
      objectsDir: join(rootDir, 'objects'),
      metaDir: join(rootDir, 'meta'),
      tmpDir: join(rootDir, '.tmp'),
    }
  }

  const readDiskMeta = async (metaDir: string, normKey: string): Promise<FileMetadata | undefined> => {
    const metaPath = await resolveDiskPath(metaDir, `${normKey}.json`)
    const raw = await readNoFollowUtf8(metaPath)
    return raw === undefined ? undefined : parseMetaJson(raw)
  }

  const removeOne = async (objectsDir: string, metaDir: string, normKey: string): Promise<boolean> => {
    const objectPath = await resolveDiskPath(objectsDir, normKey)
    const metaPath = await resolveDiskPath(metaDir, `${normKey}.json`)
    const [removedObj, removedMeta] = await Promise.all([
      removeFileIfExists(objectPath),
      removeFileIfExists(metaPath),
    ])
    if (removedObj)
      await pruneEmptyDirs(dirname(objectPath), objectsDir)
    if (removedMeta)
      await pruneEmptyDirs(dirname(metaPath), metaDir)
    return removedObj || removedMeta
  }

  const store: FileStore & DiskRootBindable = {
    kind: 'disk',
    [BIND_DISK_ROOT](root: string): void {
      boundRoot = root
    },
    async put(record: FilePutRecord): Promise<void> {
      const { rootDir, objectsDir, metaDir, tmpDir } = resolveDirs()
      const key = normalizeFileKey(record.key)
      const objectPath = await resolveDiskPath(objectsDir, key)
      const metaPath = await resolveDiskPath(metaDir, `${key}.json`)
      await resolveDiskPath(rootDir, '.tmp')
      await assertNoDiskConflict(objectsDir, key, key)
      await assertNoDiskConflict(metaDir, `${key}.json`, key)

      await mkdir(objectsDir, { recursive: true })
      await mkdir(metaDir, { recursive: true })

      const existedBefore = (await statRegularFile(objectPath)) !== undefined
      await writeFileAtomic(tmpDir, objectPath, record.bytes)
      try {
        await writeFileAtomic(tmpDir, metaPath, serializeMeta({ ...record, key }))
      }
      catch (error) {
        if (!existedBefore) {
          await removeFileIfExists(objectPath)
          await pruneEmptyDirs(dirname(objectPath), objectsDir)
        }
        throw error
      }
    },
    async get(key: string): Promise<StoredFile | undefined> {
      const { objectsDir, metaDir } = resolveDirs()
      const norm = normalizeFileKey(key)
      const meta = await readDiskMeta(metaDir, norm)
      if (meta === undefined)
        return undefined
      const objectPath = await resolveDiskPath(objectsDir, norm)
      const bytes = await readNoFollowBytes(objectPath)
      if (bytes === undefined)
        return undefined
      return { ...meta, bytes, size: bytes.byteLength }
    },
    async open(key: string): Promise<OpenedFile | undefined> {
      const { objectsDir, metaDir } = resolveDirs()
      const norm = normalizeFileKey(key)
      const meta = await readDiskMeta(metaDir, norm)
      if (meta === undefined)
        return undefined
      const objectPath = await resolveDiskPath(objectsDir, norm)
      const info = await statRegularFile(objectPath)
      if (info === undefined)
        return undefined
      return {
        meta: { ...meta, size: info.size },
        body: () => Bun.file(objectPath).stream(),
        slice: ({ start, end }) => Bun.file(objectPath).slice(start, end + 1).stream(),
      }
    },
    async stat(key: string): Promise<FileMetadata | undefined> {
      const { objectsDir, metaDir } = resolveDirs()
      const norm = normalizeFileKey(key)
      const meta = await readDiskMeta(metaDir, norm)
      if (meta === undefined)
        return undefined
      const objectPath = await resolveDiskPath(objectsDir, norm)
      const info = await statRegularFile(objectPath)
      return info === undefined ? undefined : { ...meta, size: info.size }
    },
    async delete(key: string): Promise<boolean> {
      const { objectsDir, metaDir } = resolveDirs()
      return await removeOne(objectsDir, metaDir, normalizeFileKey(key))
    },
    async list(prefix = ''): Promise<readonly FileMetadata[]> {
      const { metaDir } = resolveDirs()
      const norm = normalizeFilePrefix(prefix, { allowEmpty: true })
      let realMetaRoot: string
      try {
        realMetaRoot = await realpath(metaDir)
      }
      catch (error) {
        if (isEnoent(error))
          return []
        throw error
      }
      const out: FileMetadata[] = []
      await collectDiskMeta(metaDir, realMetaRoot, norm, out)
      out.sort((a, b) => a.key.localeCompare(b.key))
      return out
    },
    async deleteWhere(prefix: string): Promise<number> {
      const { objectsDir, metaDir } = resolveDirs()
      const norm = normalizeFilePrefix(prefix, { allowEmpty: false })
      // An object whose metadata never landed (a crash between the two writes) has no meta file to find it by, so the objects are walked too.
      const keys = new Set<string>()
      try {
        const realMetaRoot = await realpath(metaDir)
        const matching: FileMetadata[] = []
        await collectDiskMeta(metaDir, realMetaRoot, norm, matching)
        for (const meta of matching)
          keys.add(meta.key)
      }
      catch (error) {
        if (!isEnoent(error))
          throw error
      }
      await collectDiskObjectKeys(objectsDir, objectsDir, norm, keys)
      let removed = 0
      for (const key of keys) {
        if (await removeOne(objectsDir, metaDir, key))
          removed++
      }
      return removed
    },
  }

  return store
}
