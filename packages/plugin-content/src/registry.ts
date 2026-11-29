// Process-level collection registry and `src/` file discovery for `prunelle check` and `CONTENT_COLLECTIONS_SERVICE`.

import type { InternalCollection } from './types'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { currentApp } from './app'
import { COLLECTION_OWNER_ROOT_KEY, COLLECTION_VALIDATE_KEY } from './types'

// Keyed by (ownerRoot, resolved dir or loader identity, localized) so dev reloads replace the prior instance instead of leaking.
export const registeredCollections = new Map<string, InternalCollection>()

let discoverRoot: string | undefined
let discoverFile: string | undefined
let discoverIndex = 0
let anonLoaderSeq = 0

export function currentDiscoverFile(): string | undefined {
  return discoverFile
}

function resolveOwnerRoot(rawDir?: string): string | undefined {
  const owner = discoverRoot ?? currentApp.root()
  const explicitOwner = owner !== undefined && owner !== '' ? resolve(owner) : undefined
  if (explicitOwner !== undefined)
    return explicitOwner
  if (rawDir !== undefined && !isAbsolute(rawDir))
    return resolve(process.cwd())
  return undefined
}

export function registerFileCollection(col: InternalCollection, rawDir: string, localized: boolean): void {
  const absOwner = resolveOwnerRoot(rawDir)
  col[COLLECTION_OWNER_ROOT_KEY] = absOwner
  const resolvedKey = isAbsolute(rawDir)
    ? resolve(rawDir)
    : (absOwner !== undefined ? resolve(absOwner, rawDir) : rawDir)
  registeredCollections.set(`${absOwner ?? ''}\0${resolvedKey}\0${localized ? '1' : '0'}`, col)
}

export function registerLoadedCollection(
  col: InternalCollection,
  explicitName: string | undefined,
  localized: boolean,
): void {
  const absOwner = resolveOwnerRoot()
  col[COLLECTION_OWNER_ROOT_KEY] = absOwner
  const identity = explicitName !== undefined && explicitName !== ''
    ? `load:name:${explicitName}`
    : discoverFile !== undefined
      ? `load:file:${discoverFile}#${discoverIndex++}`
      : `load:anon:${++anonLoaderSeq}`
  registeredCollections.set(`${absOwner ?? ''}\0${identity}\0${localized ? '1' : '0'}`, col)
}

export function walkCollectionDefFiles(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir))
    return out
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === 'node_modules' || ent.name === 'dist' || ent.name.startsWith('.'))
      continue
    const full = join(dir, ent.name)
    if (ent.isDirectory())
      walkCollectionDefFiles(full, out)
    else if (ent.isFile() && (ent.name.endsWith('.ts') || ent.name.endsWith('.tsx')) && !ent.name.endsWith('.d.ts') && !/\.(?:test|spec)\.tsx?$/.test(ent.name))
      out.push(full)
  }
  return out
}

export const DEFINE_COLLECTION_RE = /\bdefineCollection\s*(?:<[^>]*>)?\s*\(/
const REGEXP_SPECIAL_RE = /[.*+?^${}()|[\]\\]/g

const prunelleJsxRoots = new Set<string>()

// Bun gives a runtime import the JSX source of the working directory's tsconfig, not the app's, so `prunelle check <dir>` run elsewhere would import its routes as React.
function importAppTsxWithPrunelleJsx(root: string): void {
  if (prunelleJsxRoots.has(root))
    return
  prunelleJsxRoots.add(root)
  const filter = new RegExp(`^${`${root}/`.replace(REGEXP_SPECIAL_RE, '\\$&')}.*\\.tsx$`)
  Bun.plugin({
    name: `@prunellejs/content: prunelle JSX under ${root}`,
    setup(build) {
      // The pragma goes last, where it moves no line of a stack trace.
      build.onLoad({ filter }, async ({ path }) => ({ contents: `${await Bun.file(path).text()}\n/** @jsxImportSource prunelle */\n`, loader: 'tsx' }))
    },
  })
}

// Per app root and file: the mtime it was last read at, and whether its import failed, so discovery reads only what changed.
const seenFiles = new Map<string, { mtimeMs: number, failed: boolean }>()

export async function discoverAppCollections(root: string): Promise<void> {
  const absRoot = resolve(root)
  const prevDiscoverRoot = discoverRoot
  const prevDiscoverFile = discoverFile
  const prevDiscoverIndex = discoverIndex
  discoverRoot = absRoot
  try {
    importAppTsxWithPrunelleJsx(absRoot)
    const srcDir = resolve(absRoot, 'src')
    for (const file of walkCollectionDefFiles(srcDir)) {
      const seenKey = `${absRoot}\0${file}`
      let text: string
      let mtimeMs: number
      try {
        mtimeMs = statSync(file).mtimeMs
        if (seenFiles.get(seenKey)?.mtimeMs === mtimeMs)
          continue
        text = readFileSync(file, 'utf8')
      }
      catch {
        continue
      }
      const failedBefore = seenFiles.get(seenKey)?.failed === true
      seenFiles.set(seenKey, { mtimeMs, failed: false })
      if (!DEFINE_COLLECTION_RE.test(text))
        continue
      discoverFile = file
      discoverIndex = 0
      try {
        // Bun keeps a failed import's error: a file fixed since is imported under a new URL so it runs again.
        const mod = await import(failedBefore ? `${file}?v=${mtimeMs}` : file) as Record<string, unknown>
        for (const val of Object.values(mod)) {
          if (val !== null && typeof val === 'object' && COLLECTION_VALIDATE_KEY in val) {
            const col = val as InternalCollection
            if (col[COLLECTION_OWNER_ROOT_KEY] === undefined) {
              col[COLLECTION_OWNER_ROOT_KEY] = absRoot
              const label = col.name ?? `file:${file}#${discoverIndex++}`
              registeredCollections.set(`${absRoot}\0adopted:${file}:${label}`, col)
            }
          }
        }
      }
      catch (err) {
        seenFiles.set(seenKey, { mtimeMs, failed: true })
        const reason = err instanceof Error ? err.message : String(err)
        console.warn(`@prunellejs/content: ${relative(absRoot, file)} calls defineCollection but could not be imported, so its collections are left out: ${reason}`)
      }
    }
  }
  finally {
    discoverRoot = prevDiscoverRoot
    discoverFile = prevDiscoverFile
    discoverIndex = prevDiscoverIndex
  }
}
