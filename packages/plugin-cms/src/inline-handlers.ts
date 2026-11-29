// Dev-only JSON endpoints and Shadow DOM overlay assets for @prunellejs/cms in-page editing.

import type { ContentCollectionDescriptor, ServerPluginAPI } from 'prunelle/config'
import type { RequestContext } from 'prunelle/server'
import type { CmsHandlerConfig } from './shared'
import { CONTENT_COLLECTIONS_SERVICE } from 'prunelle/config'
import { validateSchema } from 'prunelle/server'
import {
  findLoneSurrogate,
  resolveEntryFilePath,
  serializeFrontmatterYaml,
  serializeMarkdownEntry,
  validateLocale,
} from './form-data'
import { INLINE_CMS_CSS } from './inline-css'
import { INLINE_CMS_JS } from './inline-js'
import { encodeSlugPath, localeQueryString } from './render'
import { renderMarkdownPreview } from './sanitize'
import {
  collectValidationErrors,
  LONE_SURROGATE_MESSAGE,
  loadCollections,
  parseRawFrontmatterYaml,
  resolveSchemaFields,
  wrapGuarded,
} from './shared'
import { readEntrySource, replaceEntryFile } from './write-file'

const FORBIDDEN_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype'])

interface InlinePatchPayload {
  collection?: unknown
  slug?: unknown
  locale?: unknown
  data?: unknown
  patch?: unknown
  rawFrontmatterYaml?: unknown
  body?: unknown
}

function clonePlainData(value: unknown): unknown {
  if (value === null || value === undefined || typeof value !== 'object')
    return value
  if (value instanceof Date)
    return value.toISOString()
  if (Array.isArray(value))
    return value.map(clonePlainData)
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (!FORBIDDEN_SEGMENTS.has(k))
      out[k] = clonePlainData(v)
  }
  return out
}

function applyDottedPatch(target: Record<string, unknown>, patch: Record<string, unknown>): boolean {
  for (const [rawPath, value] of Object.entries(patch)) {
    const segments = rawPath.split('.').filter(Boolean)
    if (segments.length === 0 || segments.some(seg => FORBIDDEN_SEGMENTS.has(seg)))
      return false
    let cur: Record<string, unknown> = target
    for (let i = 0; i < segments.length - 1; i++) {
      const seg = segments[i]!
      const next = Object.hasOwn(cur, seg) ? cur[seg] : undefined
      if (next === null || typeof next !== 'object' || Array.isArray(next)) {
        const created: Record<string, unknown> = {}
        cur[seg] = created
        cur = created
      }
      else {
        cur = next as Record<string, unknown>
      }
    }
    const last = segments[segments.length - 1]!
    if (value === undefined)
      delete cur[last]
    else
      cur[last] = clonePlainData(value)
  }
  return true
}

function resolvePatchedFrontmatter(
  payload: InlinePatchPayload,
  existingData: Record<string, unknown>,
): { ok: true, data: Record<string, unknown> } | { ok: false, status: 400 | 422, errors: Record<string, string> } {
  if (typeof payload.rawFrontmatterYaml === 'string') {
    const parsed = parseRawFrontmatterYaml(payload.rawFrontmatterYaml)
    if (!parsed.ok)
      return { ok: false, status: 422, errors: { __frontmatter_yaml: parsed.message } }
    return { ok: true, data: parsed.data }
  }

  if (payload.data !== undefined) {
    if (payload.data === null || typeof payload.data !== 'object' || Array.isArray(payload.data))
      return { ok: false, status: 400, errors: { '': 'Field "data" must be an object.' } }
    return { ok: true, data: clonePlainData(payload.data) as Record<string, unknown> }
  }

  if (payload.patch !== undefined) {
    if (payload.patch === null || typeof payload.patch !== 'object' || Array.isArray(payload.patch))
      return { ok: false, status: 400, errors: { '': 'Field "patch" must be an object.' } }
    const merged = clonePlainData(existingData) as Record<string, unknown>
    if (!applyDottedPatch(merged, payload.patch as Record<string, unknown>))
      return { ok: false, status: 400, errors: { '': 'Invalid patch field path.' } }
    return { ok: true, data: merged }
  }

  return { ok: true, data: clonePlainData(existingData) as Record<string, unknown> }
}

/** Registers dev-only in-page CMS overlay assets and JSON endpoints (`/_entry`, `/_inline`). */
export function registerInlineCmsRoutes(api: ServerPluginAPI, config: CmsHandlerConfig): void {
  const { basePath, guard } = config
  const guarded = (
    handler: (ctx: RequestContext) => Response | Promise<Response>,
  ): ((ctx: RequestContext) => Promise<Response>) => wrapGuarded(guard, handler)

  const findCollection = async (name: string): Promise<ContentCollectionDescriptor | undefined> => {
    const cols = await loadCollections(api.inject(CONTENT_COLLECTIONS_SERVICE), api.root)
    return cols.find(c => c.name === name)
  }

  api.route('GET', `${basePath}/_assets/inline.css`, guarded(() => new Response(INLINE_CMS_CSS, {
    headers: {
      'content-type': 'text/css; charset=utf-8',
      'cache-control': 'no-store',
    },
  })))

  api.route('GET', `${basePath}/_assets/inline.js`, guarded(() => new Response(INLINE_CMS_JS, {
    headers: {
      'content-type': 'application/javascript; charset=utf-8',
      'cache-control': 'no-store',
    },
  })))

  api.route('GET', `${basePath}/_entry`, guarded(async (ctx) => {
    const colName = (ctx.url.searchParams.get('collection') ?? '').trim()
    const slug = (ctx.url.searchParams.get('slug') ?? '').trim()
    if (colName.length === 0 || slug.length === 0)
      return ctx.json({ ok: false, error: 'Missing collection or slug.' }, { status: 400 })

    const col = await findCollection(colName)
    if (col === undefined)
      return ctx.json({ ok: false, error: `Collection "${colName}" not found.` }, { status: 404 })
    if (col.dir === undefined)
      return ctx.json({ ok: false, error: `Collection "${col.name}" is read-only.` }, { status: 403 })

    const localeCheck = validateLocale(col, ctx.url.searchParams.get('locale') ?? undefined)
    if (!localeCheck.ok)
      return ctx.json({ ok: false, error: localeCheck.message }, { status: 400 })

    const entry = await col.get(slug, localeCheck.locale)
    if (entry === undefined)
      return ctx.json({ ok: false, error: `Entry "${slug}" not found in collection "${col.name}".` }, { status: 404 })
    if (entry.file !== undefined) {
      const pathRes = resolveEntryFilePath(col, slug, localeCheck.locale, entry.file)
      if (!pathRes.ok)
        return ctx.json({ ok: false, error: pathRes.message }, { status: pathRes.status })
    }

    const { fields, warning } = resolveSchemaFields(col)
    const plainData = clonePlainData(entry.data) as Record<string, unknown>
    const editUrl = `${basePath}/${encodeURIComponent(col.name)}/${encodeSlugPath(entry.slug)}${localeQueryString(localeCheck.locale)}`
    return ctx.json({
      ok: true,
      collection: col.name,
      slug: entry.slug,
      ...(localeCheck.locale !== undefined ? { locale: localeCheck.locale } : {}),
      editable: true,
      editUrl,
      ...(fields !== undefined ? { fields } : {}),
      ...(warning !== undefined ? { schemaWarning: warning } : {}),
      data: plainData,
      rawFrontmatterYaml: serializeFrontmatterYaml(plainData),
      body: entry.body,
    })
  }))

  api.route('PATCH', `${basePath}/_inline`, guarded(async (ctx) => {
    let payload: InlinePatchPayload
    try {
      payload = await ctx.request.json() as InlinePatchPayload
    }
    catch {
      return ctx.json({ ok: false, error: 'Expected JSON request body.' }, { status: 400 })
    }

    const colName = typeof payload.collection === 'string' ? payload.collection.trim() : ''
    const slug = typeof payload.slug === 'string' ? payload.slug.trim() : ''
    const rawLocale = typeof payload.locale === 'string' ? payload.locale : undefined
    if (colName.length === 0 || slug.length === 0)
      return ctx.json({ ok: false, error: 'Missing collection or slug.' }, { status: 400 })

    const col = await findCollection(colName)
    if (col === undefined)
      return ctx.json({ ok: false, error: `Collection "${colName}" not found.` }, { status: 404 })
    if (col.dir === undefined)
      return ctx.json({ ok: false, error: `Collection "${col.name}" is read-only.` }, { status: 403 })

    const localeCheck = validateLocale(col, rawLocale)
    if (!localeCheck.ok)
      return ctx.json({ ok: false, error: localeCheck.message }, { status: 400 })

    const existingEntry = await col.get(slug, localeCheck.locale)
    if (existingEntry === undefined)
      return ctx.json({ ok: false, error: `Entry "${slug}" not found in collection "${col.name}".` }, { status: 404 })

    const pathRes = resolveEntryFilePath(col, slug, localeCheck.locale, existingEntry.file)
    if (!pathRes.ok)
      return ctx.json({ ok: false, error: pathRes.message }, { status: pathRes.status })

    const patched = resolvePatchedFrontmatter(payload, existingEntry.data)
    if (!patched.ok)
      return ctx.json({ ok: false, errors: patched.errors }, { status: patched.status })

    const badPath = findLoneSurrogate(patched.data)
    if (badPath !== undefined)
      return ctx.json({ ok: false, errors: { [badPath]: LONE_SURROGATE_MESSAGE } }, { status: 422 })

    let dataToWrite = patched.data
    if (col.schema !== undefined) {
      const validated = await validateSchema(col.schema, patched.data)
      if (!validated.ok)
        return ctx.json({ ok: false, errors: collectValidationErrors(validated.issues) }, { status: 422 })
      if (validated.value !== null && typeof validated.value === 'object' && !Array.isArray(validated.value))
        dataToWrite = validated.value as Record<string, unknown>
    }

    const nextBody = typeof payload.body === 'string' ? payload.body : existingEntry.body
    const source = readEntrySource(pathRes.filePath)
    replaceEntryFile(pathRes.filePath, serializeMarkdownEntry(dataToWrite, nextBody, source === undefined ? undefined : { source }))
    col.clearCache()

    const plainData = clonePlainData(dataToWrite) as Record<string, unknown>
    return ctx.json({
      ok: true,
      collection: col.name,
      slug: pathRes.slug,
      ...(pathRes.locale !== undefined ? { locale: pathRes.locale } : {}),
      data: plainData,
      rawFrontmatterYaml: serializeFrontmatterYaml(plainData),
      body: nextBody,
      previewHtml: renderMarkdownPreview(nextBody),
    })
  }), { csrf: true })
}
