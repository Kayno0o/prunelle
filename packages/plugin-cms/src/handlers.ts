// HTTP route handlers and CRUD lifecycle for @prunellejs/cms (dev-only).

import type { ContentCollectionDescriptor, ContentCollectionEntrySummary, ServerPluginAPI } from 'prunelle/config'
import type { RequestContext } from 'prunelle/server'
import type { CmsField } from './schema'
import type { CmsHandlerConfig } from './shared'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { CONTENT_COLLECTIONS_SERVICE } from 'prunelle/config'
import { safeRedirect, validateSchema } from 'prunelle/server'
import { CMS_CSS, CMS_JS } from './assets'
import {
  applyRowAction,
  parseFormSubmission,
  parseRowAction,
  resolveEntryFilePath,
  serializeMarkdownEntry,
  validateLocale,
} from './form-data'
import {
  encodeSlugPath,
  localeQueryString,
  renderCollectionsPage,
  renderEditorPage,
  renderEntriesPage,
} from './render'
import { renderMarkdownPreview } from './sanitize'
import {
  collectValidationErrors,
  htmlResponse,
  loadCollections,
  parseRawFrontmatterYaml,
  resolveSchemaFields,
  textResponse,
  wrapGuarded,
} from './shared'

export type { CmsGuard, CmsHandlerConfig } from './shared'

function collectionLocales(col: ContentCollectionDescriptor): readonly string[] {
  if (!col.localized)
    return []
  if (col.locales !== undefined && col.locales.length > 0)
    return col.locales
  return [col.defaultLocale]
}

async function countCollectionEntries(col: ContentCollectionDescriptor): Promise<number> {
  if (!col.localized)
    return (await col.all()).length
  const locales = collectionLocales(col)
  let total = 0
  for (const loc of locales)
    total += (await col.all(loc)).length
  return total
}

function buildDefaultData(fields: readonly CmsField[] | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (fields === undefined)
    return out
  for (const field of fields) {
    if (field.defaultValue !== undefined) {
      out[field.key] = field.defaultValue
    }
    else if (field.kind === 'object') {
      const nested = buildDefaultData(field.fields)
      if (Object.keys(nested).length > 0)
        out[field.key] = nested
    }
  }
  return out
}

function matchesSearchQuery(entry: ContentCollectionEntrySummary, needle: string): boolean {
  if (entry.slug.toLowerCase().includes(needle))
    return true
  for (const val of Object.values(entry.data)) {
    if (typeof val === 'string' && val.toLowerCase().includes(needle))
      return true
    if (Array.isArray(val) && val.some(item => typeof item === 'string' && item.toLowerCase().includes(needle)))
      return true
  }
  return false
}

async function readPreviewMarkdown(request: Request): Promise<string> {
  const ct = request.headers.get('content-type')?.toLowerCase() ?? ''
  if (ct.includes('application/json')) {
    const parsed = await request.json() as { markdown?: unknown }
    return typeof parsed?.markdown === 'string' ? parsed.markdown : ''
  }
  if (ct.includes('multipart/form-data') || ct.includes('application/x-www-form-urlencoded')) {
    const form = await request.formData()
    const raw = form.get('markdown')
    return typeof raw === 'string' ? raw : ''
  }
  return await request.text()
}

async function handleEditorPost(options: {
  ctx: RequestContext
  basePath: string
  collection: ContentCollectionDescriptor
  mode: 'new' | 'edit'
  routeSlug?: string | undefined
}): Promise<Response> {
  const { ctx, basePath, collection, mode, routeSlug } = options
  if (collection.dir === undefined)
    return textResponse(`Collection "${collection.name}" is read-only.`, 403)

  const formData = await ctx.request.formData()
  const rawLocaleField = formData.get('__locale')
  const rawLocale = typeof rawLocaleField === 'string'
    ? rawLocaleField
    : (ctx.url.searchParams.get('locale') ?? undefined)
  const localeCheck = validateLocale(collection, rawLocale)
  if (!localeCheck.ok)
    return textResponse(localeCheck.message, 400)

  const rawSlugField = formData.get('__slug')
  const slug = mode === 'new'
    ? (typeof rawSlugField === 'string' ? rawSlugField : '')
    : (routeSlug ?? '')
  const rawBody = formData.get('__body')
  const body = typeof rawBody === 'string' ? rawBody : ''

  const { fields, warning } = resolveSchemaFields(collection)
  let data: Record<string, unknown>
  let rawFrontmatterYaml: string | undefined

  if (fields !== undefined) {
    data = parseFormSubmission(formData, fields)
  }
  else {
    const rawYamlField = formData.get('__frontmatter_yaml')
    rawFrontmatterYaml = typeof rawYamlField === 'string' ? rawYamlField : ''
    const yamlRes = parseRawFrontmatterYaml(rawFrontmatterYaml)
    if (!yamlRes.ok) {
      return htmlResponse(renderEditorPage({
        basePath,
        collection,
        mode,
        slug,
        locale: localeCheck.locale,
        fields,
        data: {},
        rawFrontmatterYaml,
        body,
        errors: { __frontmatter_yaml: yamlRes.message },
        schemaWarning: warning,
      }), 422)
    }
    data = yamlRes.data
  }

  const rawAction = formData.get('__cms_action')
  const rowAction = parseRowAction(typeof rawAction === 'string' ? rawAction : null)
  if (rowAction !== undefined && fields !== undefined) {
    applyRowAction(data, rowAction)
    return htmlResponse(renderEditorPage({
      basePath,
      collection,
      mode,
      slug,
      locale: localeCheck.locale,
      fields,
      data,
      body,
      errors: {},
      schemaWarning: warning,
    }), 200)
  }

  if (mode === 'new' && slug.trim().length === 0) {
    return htmlResponse(renderEditorPage({
      basePath,
      collection,
      mode,
      slug,
      locale: localeCheck.locale,
      fields,
      data,
      rawFrontmatterYaml,
      body,
      errors: { __slug: 'Slug is required.' },
      schemaWarning: warning,
    }), 422)
  }

  const existingEntry = mode === 'edit'
    ? await collection.get(slug, localeCheck.locale)
    : undefined
  if (mode === 'edit' && existingEntry === undefined)
    return textResponse(`Entry "${slug}" not found in collection "${collection.name}".`, 404)

  const pathRes = resolveEntryFilePath(collection, slug, localeCheck.locale, existingEntry?.file)
  if (!pathRes.ok)
    return textResponse(pathRes.message, pathRes.status)

  if (mode === 'new' && existsSync(pathRes.filePath)) {
    return htmlResponse(renderEditorPage({
      basePath,
      collection,
      mode,
      slug,
      locale: localeCheck.locale,
      fields,
      data,
      rawFrontmatterYaml,
      body,
      errors: { __slug: 'An entry with this slug already exists.' },
      schemaWarning: warning,
    }), 422)
  }

  let dataToWrite = data
  if (collection.schema !== undefined) {
    const validated = await validateSchema(collection.schema, data)
    if (!validated.ok) {
      return htmlResponse(renderEditorPage({
        basePath,
        collection,
        mode,
        slug,
        locale: localeCheck.locale,
        fields,
        data,
        rawFrontmatterYaml,
        body,
        errors: collectValidationErrors(validated.issues),
        schemaWarning: warning,
      }), 422)
    }
    if (validated.value !== null && typeof validated.value === 'object' && !Array.isArray(validated.value))
      dataToWrite = validated.value as Record<string, unknown>
  }

  mkdirSync(dirname(pathRes.filePath), { recursive: true })
  writeFileSync(pathRes.filePath, serializeMarkdownEntry(dataToWrite, body), 'utf8')
  collection.clearCache()

  const target = safeRedirect(
    `${basePath}/${encodeURIComponent(collection.name)}/${encodeSlugPath(pathRes.slug)}${localeQueryString(pathRes.locale, 'saved=1')}`,
    basePath,
  )
  return new Response(null, { status: 303, headers: { location: target } })
}

/** Registers all dev-only CMS routes on `api`. */
export function registerCmsRoutes(api: ServerPluginAPI, config: CmsHandlerConfig): void {
  const { basePath, guard } = config

  const guarded = (
    handler: (ctx: RequestContext) => Response | Promise<Response>,
  ): ((ctx: RequestContext) => Promise<Response>) => wrapGuarded(guard, handler)

  const findCollection = async (name: string): Promise<ContentCollectionDescriptor | undefined> => {
    const cols = await loadCollections(api.inject(CONTENT_COLLECTIONS_SERVICE), api.root)
    return cols.find(c => c.name === name)
  }

  api.route('GET', `${basePath}/_assets/cms.css`, guarded(() => new Response(CMS_CSS, {
    headers: {
      'content-type': 'text/css; charset=utf-8',
      'cache-control': 'no-store',
    },
  })))

  api.route('GET', `${basePath}/_assets/cms.js`, guarded(() => new Response(CMS_JS, {
    headers: {
      'content-type': 'application/javascript; charset=utf-8',
      'cache-control': 'no-store',
    },
  })))

  api.route('POST', `${basePath}/_preview`, guarded(async (ctx) => {
    const markdown = await readPreviewMarkdown(ctx.request)
    const html = renderMarkdownPreview(markdown)
    const accept = ctx.request.headers.get('accept') ?? ''
    if (accept.includes('application/json'))
      return ctx.json({ html })
    return htmlResponse(html)
  }), { csrf: true })

  api.route('GET', basePath, guarded(async () => {
    const service = api.inject(CONTENT_COLLECTIONS_SERVICE)
    const cols = await loadCollections(service, api.root)
    const cards = await Promise.all(cols.map(async col => ({
      name: col.name,
      entryCount: await countCollectionEntries(col),
      editable: col.dir !== undefined,
      localized: col.localized,
      defaultLocale: col.defaultLocale,
      hasSchema: col.schema !== undefined,
    })))
    return htmlResponse(renderCollectionsPage(basePath, cards, service === undefined))
  }))

  api.route('GET', `${basePath}/:collection`, guarded(async (ctx) => {
    const col = await findCollection(ctx.params.collection ?? '')
    if (col === undefined)
      return textResponse(`Collection "${ctx.params.collection ?? ''}" not found.`, 404)
    const localeCheck = validateLocale(col, ctx.url.searchParams.get('locale') ?? undefined)
    if (!localeCheck.ok)
      return textResponse(localeCheck.message, 400)
    const query = (ctx.url.searchParams.get('q') ?? '').trim()
    const allEntries = await col.all(localeCheck.locale)
    const needle = query.toLowerCase()
    const entries = needle.length > 0
      ? allEntries.filter(entry => matchesSearchQuery(entry, needle))
      : allEntries
    return htmlResponse(renderEntriesPage({
      basePath,
      collection: col,
      entries,
      activeLocale: localeCheck.locale,
      locales: collectionLocales(col),
      query,
    }))
  }))

  api.route('GET', `${basePath}/:collection/new`, guarded(async (ctx) => {
    const col = await findCollection(ctx.params.collection ?? '')
    if (col === undefined)
      return textResponse(`Collection "${ctx.params.collection ?? ''}" not found.`, 404)
    if (col.dir === undefined)
      return textResponse(`Collection "${col.name}" is read-only.`, 403)
    const localeCheck = validateLocale(col, ctx.url.searchParams.get('locale') ?? undefined)
    if (!localeCheck.ok)
      return textResponse(localeCheck.message, 400)
    const { fields, warning } = resolveSchemaFields(col)
    return htmlResponse(renderEditorPage({
      basePath,
      collection: col,
      mode: 'new',
      slug: '',
      locale: localeCheck.locale,
      fields,
      data: buildDefaultData(fields),
      body: '',
      errors: {},
      schemaWarning: warning,
    }))
  }))

  api.route('POST', `${basePath}/:collection/new`, guarded(async (ctx) => {
    const col = await findCollection(ctx.params.collection ?? '')
    if (col === undefined)
      return textResponse(`Collection "${ctx.params.collection ?? ''}" not found.`, 404)
    return await handleEditorPost({ ctx, basePath, collection: col, mode: 'new' })
  }), { csrf: true })

  api.route('GET', `${basePath}/:collection/*slug`, guarded(async (ctx) => {
    const col = await findCollection(ctx.params.collection ?? '')
    if (col === undefined)
      return textResponse(`Collection "${ctx.params.collection ?? ''}" not found.`, 404)
    const slug = ctx.params.slug ?? ''
    if (slug.length === 0)
      return textResponse('Missing entry slug.', 400)
    const localeCheck = validateLocale(col, ctx.url.searchParams.get('locale') ?? undefined)
    if (!localeCheck.ok)
      return textResponse(localeCheck.message, 400)
    const entry = await col.get(slug, localeCheck.locale)
    if (entry === undefined)
      return textResponse(`Entry "${slug}" not found in collection "${col.name}".`, 404)
    if (col.dir !== undefined && entry.file !== undefined) {
      const pathRes = resolveEntryFilePath(col, slug, localeCheck.locale, entry.file)
      if (!pathRes.ok)
        return textResponse(pathRes.message, pathRes.status)
    }
    const { fields, warning } = resolveSchemaFields(col)
    return htmlResponse(renderEditorPage({
      basePath,
      collection: col,
      mode: 'edit',
      slug: entry.slug,
      locale: localeCheck.locale,
      fields,
      data: entry.data,
      body: entry.body,
      errors: {},
      saved: ctx.url.searchParams.get('saved') === '1',
      schemaWarning: warning,
    }))
  }))

  api.route('POST', `${basePath}/:collection/*slug`, guarded(async (ctx) => {
    const col = await findCollection(ctx.params.collection ?? '')
    if (col === undefined)
      return textResponse(`Collection "${ctx.params.collection ?? ''}" not found.`, 404)
    const slug = ctx.params.slug ?? ''
    if (slug.length === 0)
      return textResponse('Missing entry slug.', 400)
    return await handleEditorPost({ ctx, basePath, collection: col, mode: 'edit', routeSlug: slug })
  }), { csrf: true })
}
