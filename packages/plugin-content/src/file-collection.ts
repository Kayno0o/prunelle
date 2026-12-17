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
  normalizeLinkPrefix,
} from './entry'
import { findFrontmatterFieldLine, parseFrontmatter } from './frontmatter'
import { registerFileCollection } from './registry'
import {
  COLLECTION_DIR_FOR_ROOT_KEY,
  COLLECTION_META_KEY,
  COLLECTION_VALIDATE_KEY,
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

export function createFileCollection<TData = Record<string, unknown>>(
  options: CollectionOptions<TData>,
): Collection<TData> {
  const getDir = () => resolveCollectionDir(options.dir)
  const getName = (absDir?: string) => options.name ?? (basename(absDir ?? getDir()) || 'collection')
  const linkPrefix = options.linkPrefix !== undefined ? normalizeLinkPrefix(options.linkPrefix) : undefined
  const allowsDrafts = (): boolean => options.includeDrafts ?? isDevMode()
  const localized = options.localized ?? false
  const getDefaultLocale = (): string => options.defaultLocale ?? currentApp.defaultLocale() ?? 'en'
  const renderLoader = createRenderConfigLoader(options.dir, options)

  const cache = new Map<string, { mtimeMs: number, entry: ContentEntry<TData> }>()
  const allCache = new Map<string, ContentEntry<TData>[]>()
  const slugCache = new Map<string, Map<string, ContentEntry<TData>>>()

  const visible = (entry: ContentEntry<TData>): ContentEntry<TData> | null =>
    !allowsDrafts() && isDraft(entry.data) ? null : entry

  function loadFile(absFile: string, baseDir: string, entryLocale?: string): ContentEntry<TData> | null {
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
    const entry = buildContentEntry({ slug, linkPrefix, locale: entryLocale, file: absFile, data, body, renderLoader })
    cache.set(absFile, { mtimeMs, entry })
    return visible(entry)
  }

  function scanAllEntries(locale?: string): ContentEntry<TData>[] {
    const absDir = getDir()
    const targetLocale = localized ? (locale ?? getDefaultLocale()) : undefined
    const scanDir = localeDir(absDir, targetLocale)
    if (scanDir === undefined)
      return []
    const dev = isDevMode()
    if (!dev) {
      const hit = allCache.get(scanDir)
      if (hit !== undefined)
        return hit.slice()
    }
    const entries: ContentEntry<TData>[] = []
    const bySlug = new Map<string, ContentEntry<TData>>()
    for (const f of walkMarkdownFiles(scanDir)) {
      const entry = loadFile(f, scanDir, targetLocale)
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
    return entries.slice()
  }

  function all(locale?: string): ContentEntry<TData>[] {
    return scanAllEntries(locale)
  }

  function get(slug: string, locale?: string): ContentEntry<TData> | undefined {
    const absDir = getDir()
    const clean = slug.replace(/^\/+|\/+$/g, '')
    if (clean === '')
      return undefined
    const targetLocale = localized ? (locale ?? getDefaultLocale()) : undefined
    const scanDir = localeDir(absDir, targetLocale)
    if (scanDir === undefined || !isInside(scanDir, resolve(scanDir, clean)))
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
      const loaded = loadFile(candidate, scanDir, targetLocale) ?? undefined
      if (loaded !== undefined && loaded.slug === clean) {
        found = loaded
        if (!dev) {
          let map = slugCache.get(scanDir)
          if (map === undefined) {
            map = new Map()
            slugCache.set(scanDir, map)
          }
          map.set(clean, found)
        }
      }
    }
    found ??= scanAllEntries(locale).find(e => e.slug === clean)
    return found
  }

  const col: Collection<TData> & InternalCollection = {
    get dir() {
      return getDir()
    },
    get name() {
      return getName()
    },
    ...(linkPrefix !== undefined ? { linkPrefix } : {}),
    all,
    get,
    byTag: (tag, locale) => filterByTag(all(locale), tag),
    paths: (prefix = linkPrefix ?? '', locale) => formatPaths(all(locale), prefix),
    clearCache() {
      cache.clear()
      allCache.clear()
      slugCache.clear()
    },
    [COLLECTION_VALIDATE_KEY]: (root: string) => validateCollectionFiles(resolveCollectionDir(options.dir, root), root, options.schema),
    [COLLECTION_DIR_FOR_ROOT_KEY]: (root?: string) => resolveCollectionDir(options.dir, root),
    [COLLECTION_META_KEY]: (root?: string) => {
      const absDir = resolveCollectionDir(options.dir, root)
      return {
        name: getName(absDir),
        dir: absDir,
        ...(linkPrefix !== undefined ? { linkPrefix } : {}),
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
