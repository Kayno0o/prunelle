// File-backed Markdown collection implementation (`defineCollection({ dir, ... })`).

import type { StandardSchemaV1 } from 'prunelle/server'
import type {
  Collection,
  CollectionOptions,
  ContentEntry,
  InternalCollection,
} from './types'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, isAbsolute, join, relative, resolve } from 'node:path'
import { isInside } from 'prunelle/config'
import { formatIssuePath, formatSchemaIssues, validateSchemaSync } from 'prunelle/server'
import { currentApp } from './app'
import {
  buildContentEntry,
  createRenderConfigLoader,
  defaultSort,
  filterByTag,
  formatPaths,
  isDevMode,
  isDraft,
} from './entry'
import { findFrontmatterFieldLine, parseFrontmatter } from './frontmatter'
import { registerFileCollection } from './registry'
import { recordAccessedEntry } from './tracking'
import {
  COLLECTION_DIR_FOR_ROOT_KEY,
  COLLECTION_META_KEY,
  COLLECTION_VALIDATE_KEY,
  COLLECTION_VERSION_KEY,
} from './types'

export function resolveCollectionDir(dir: string, explicitRoot?: string): string {
  if (isAbsolute(dir))
    return dir
  const prunelleRoot = explicitRoot ?? currentApp.root()
  if (typeof prunelleRoot === 'string' && prunelleRoot !== '') {
    const candidate = resolve(prunelleRoot, dir)
    if (existsSync(candidate))
      return candidate
  }
  return resolve(dir)
}

function walkMarkdownFiles(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir))
    return out
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, ent.name)
    if (ent.isDirectory())
      walkMarkdownFiles(full, out)
    else if (ent.isFile() && (ent.name.endsWith('.md') || ent.name.endsWith('.markdown')))
      out.push(full)
  }
  return out
}

function listLocaleDirs(absDir: string): string[] | undefined {
  if (!existsSync(absDir))
    return undefined
  const locales = readdirSync(absDir, { withFileTypes: true })
    .filter(ent => ent.isDirectory() && !ent.name.startsWith('.'))
    .map(ent => ent.name)
    .sort()
  return locales.length > 0 ? locales : undefined
}

function validateCollectionFiles(
  absDir: string,
  root: string,
  schema: StandardSchemaV1 | undefined,
): string[] {
  if (!existsSync(absDir))
    return []
  const errors: string[] = []
  for (const absFile of walkMarkdownFiles(absDir).sort()) {
    const rel = relative(root, absFile).replace(/\\/g, '/')
    const rawSource = readFileSync(absFile, 'utf8')
    let rawData: Record<string, unknown>
    try {
      rawData = parseFrontmatter(rawSource).data
    }
    catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      errors.push(`${rel}:1:1: error: @prunellejs/content: invalid YAML frontmatter: ${msg}`)
      continue
    }
    if (schema === undefined)
      continue
    const checked = validateSchemaSync(
      schema,
      rawData,
      `@prunellejs/content: async frontmatter schema is not supported (${rel})`,
    )
    if (!checked.ok) {
      for (const issue of checked.issues) {
        const path = formatIssuePath(issue)
        const line = findFrontmatterFieldLine(rawSource, path || undefined)
        errors.push(`${rel}:${line}:1: error: @prunellejs/content: ${path ? `${path}: ` : ''}${issue.message}`)
      }
    }
  }
  return errors
}

// Slugs and locales usually come from URL params: a path built from them must stay inside the collection folder.
function localeDir(absDir: string, targetLocale: string | undefined): string | undefined {
  if (targetLocale === undefined)
    return absDir
  const scanDir = resolve(absDir, targetLocale)
  return isInside(absDir, scanDir) ? scanDir : undefined
}

function validateFileFrontmatter<TData>(
  schema: StandardSchemaV1<unknown, TData> | undefined,
  rawData: Record<string, unknown>,
  slug: string,
  absFile: string,
): TData {
  if (schema === undefined)
    return rawData as TData
  const checked = validateSchemaSync(
    schema,
    rawData,
    `@prunellejs/content: async frontmatter schema is not supported (${slug})`,
  )
  if (!checked.ok)
    throw new Error(`@prunellejs/content: invalid frontmatter in "${absFile}": ${formatSchemaIssues(checked.issues)}`)
  return checked.value
}

function parseFileFrontmatter(rawSource: string, absFile: string): ReturnType<typeof parseFrontmatter> {
  try {
    return parseFrontmatter(rawSource)
  }
  catch (err) {
    throw new Error(`@prunellejs/content: invalid YAML frontmatter in "${absFile}": ${err instanceof Error ? err.message : String(err)}`, { cause: err })
  }
}

function findEntryFileCandidate(scanDir: string, clean: string): string | undefined {
  for (const candidate of [
    join(scanDir, `${clean}.md`),
    join(scanDir, `${clean}.markdown`),
    join(scanDir, clean, 'index.md'),
    join(scanDir, clean, 'index.markdown'),
  ]) {
    if (existsSync(candidate))
      return candidate
  }
  return undefined
}

function trackAccessed<TData>(collectionName: string, entry: ContentEntry<TData>, primary: boolean): void {
  recordAccessedEntry({
    collection: collectionName,
    slug: entry.slug,
    ...(entry.locale !== undefined ? { locale: entry.locale } : {}),
  }, primary)
}

export function createFileCollection<TData = Record<string, unknown>>(
  options: CollectionOptions<TData>,
): Collection<TData> {
  const getDir = () => resolveCollectionDir(options.dir)
  const getName = (absDir?: string) => options.name ?? (basename(absDir ?? getDir()) || 'collection')
  const allowsDrafts = (): boolean => options.includeDrafts ?? isDevMode()
  const localized = options.localized ?? false
  const getDefaultLocale = (): string => options.defaultLocale ?? currentApp.defaultLocale() ?? 'en'
  const renderLoader = createRenderConfigLoader(options.dir, options)

  const cache = new Map<string, { mtimeMs: number, entry: ContentEntry<TData> }>()
  const allCache = new Map<string, ContentEntry<TData>[]>()
  const slugCache = new Map<string, Map<string, ContentEntry<TData>>>()
  let cacheVersion = 0

  const visible = (entry: ContentEntry<TData>): ContentEntry<TData> | null =>
    !allowsDrafts() && isDraft(entry.data) ? null : entry

  function loadFile(absFile: string, baseDir: string, collectionName: string, entryLocale?: string): ContentEntry<TData> | null {
    const dev = isDevMode()
    const cached = cache.get(absFile)
    if (!dev && cached !== undefined)
      return visible(cached.entry)

    const mtimeMs = statSync(absFile).mtimeMs
    if (cached !== undefined && cached.mtimeMs === mtimeMs)
      return visible(cached.entry)

    const rawSource = readFileSync(absFile, 'utf8')
    const { data: rawData, body } = parseFileFrontmatter(rawSource, absFile)
    const slug = relative(baseDir, absFile)
      .replace(/\\/g, '/')
      .replace(/\.(?:md|markdown)$/, '')
      .replace(/\/index$/, '')

    const data = validateFileFrontmatter(options.schema, rawData, slug, absFile)
    const entry = buildContentEntry({ slug, locale: entryLocale, file: absFile, data, body, renderLoader, collectionName })
    cache.set(absFile, { mtimeMs, entry })
    return visible(entry)
  }

  function scanAllEntries(locale?: string): { entries: ContentEntry<TData>[], collectionName: string } {
    const absDir = getDir()
    const collectionName = getName(absDir)
    const targetLocale = localized ? (locale ?? getDefaultLocale()) : undefined
    const scanDir = localeDir(absDir, targetLocale)
    if (scanDir === undefined)
      return { entries: [], collectionName }
    const dev = isDevMode()
    if (!dev) {
      const hit = allCache.get(scanDir)
      if (hit !== undefined)
        return { entries: hit.slice(), collectionName }
    }
    const entries: ContentEntry<TData>[] = []
    const bySlug = new Map<string, ContentEntry<TData>>()
    for (const f of walkMarkdownFiles(scanDir)) {
      const entry = loadFile(f, scanDir, collectionName, targetLocale)
      if (entry === null)
        continue
      entries.push(entry)
      bySlug.set(entry.slug, entry)
    }
    entries.sort(options.sort ?? defaultSort)
    if (!dev) {
      allCache.set(scanDir, entries)
      slugCache.set(scanDir, bySlug)
    }
    return { entries: entries.slice(), collectionName }
  }

  function all(locale?: string): ContentEntry<TData>[] {
    const { entries, collectionName } = scanAllEntries(locale)
    for (const entry of entries)
      trackAccessed(collectionName, entry, false)
    return entries
  }

  function get(slug: string, locale?: string): ContentEntry<TData> | undefined {
    const absDir = getDir()
    const collectionName = getName(absDir)
    const clean = slug.replace(/^\/+|\/+$/g, '')
    const targetLocale = localized ? (locale ?? getDefaultLocale()) : undefined
    const scanDir = localeDir(absDir, targetLocale)
    if (scanDir === undefined || !isInside(scanDir, resolve(scanDir, clean), { orSame: true }))
      return undefined
    const dev = isDevMode()
    if (!dev) {
      const cachedSlug = slugCache.get(scanDir)?.get(clean)
      if (cachedSlug !== undefined)
        return cachedSlug
      // The scan listed every entry: a slug absent from it has no file, so there is nothing to probe.
      if (allCache.has(scanDir))
        return undefined
    }
    const candidate = findEntryFileCandidate(scanDir, clean)
    let found: ContentEntry<TData> | undefined
    if (candidate !== undefined) {
      found = loadFile(candidate, scanDir, collectionName, targetLocale) ?? undefined
      if (!dev && found !== undefined) {
        let map = slugCache.get(scanDir)
        if (map === undefined) {
          map = new Map()
          slugCache.set(scanDir, map)
        }
        map.set(clean, found)
      }
    }
    found ??= scanAllEntries(locale).entries.find(e => e.slug === clean)
    if (found !== undefined)
      trackAccessed(collectionName, found, true)
    return found
  }

  const col: Collection<TData> & InternalCollection = {
    get dir() {
      return getDir()
    },
    get name() {
      return getName()
    },
    all,
    get,
    byTag: (tag, locale) => filterByTag(all(locale), tag),
    paths: (prefix = '', locale) => formatPaths(all(locale), prefix),
    clearCache() {
      cache.clear()
      allCache.clear()
      slugCache.clear()
      cacheVersion++
    },
    [COLLECTION_VERSION_KEY]: () => cacheVersion,
    [COLLECTION_VALIDATE_KEY]: (root: string) => validateCollectionFiles(resolveCollectionDir(options.dir, root), root, options.schema),
    [COLLECTION_DIR_FOR_ROOT_KEY]: (root?: string) => resolveCollectionDir(options.dir, root),
    [COLLECTION_META_KEY]: (root?: string) => {
      const absDir = resolveCollectionDir(options.dir, root)
      return {
        name: getName(absDir),
        dir: absDir,
        localized,
        defaultLocale: getDefaultLocale(),
        locales: options.locales ?? (localized ? listLocaleDirs(absDir) : undefined),
        schema: options.schema,
        isAsync: false,
      }
    },
  }
  registerFileCollection(col, options.dir, localized)
  return col
}
