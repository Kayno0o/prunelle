// Shared helpers for @prunellejs/cms HTTP routes (full-page CMS and dev in-page editing API).

import type { ContentCollectionDescriptor, ContentCollectionsService } from 'prunelle/config'
import type { RequestContext } from 'prunelle/server'
import type { CmsField } from './schema'
import { formatIssuePath } from 'prunelle/server'
import { normalizeFieldErrorPath } from './form-data'
import { extractJsonSchema, parseJsonSchemaFields } from './schema'

export const LONE_SURROGATE_MESSAGE = 'Contains an unpaired UTF-16 surrogate character; remove it.'

export type CmsGuard = (ctx: RequestContext) => boolean | Response | Promise<boolean | Response>

export interface CmsHandlerConfig {
  readonly basePath: string
  readonly guard?: CmsGuard | undefined
}

export function htmlResponse(html: string, status = 200): Response {
  return new Response(html, {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8' },
  })
}

export function textResponse(text: string, status: number): Response {
  return new Response(text, {
    status,
    headers: { 'content-type': 'text/plain; charset=utf-8' },
  })
}

export async function runGuard(guard: CmsGuard | undefined, ctx: RequestContext): Promise<Response | undefined> {
  if (guard === undefined)
    return undefined
  const decision = await guard(ctx)
  if (decision instanceof Response)
    return decision
  if (decision === false)
    return textResponse('Forbidden', 403)
  return undefined
}

export function wrapGuarded(
  guard: CmsGuard | undefined,
  handler: (ctx: RequestContext) => Response | Promise<Response>,
): (ctx: RequestContext) => Promise<Response> {
  return async (ctx) => {
    const blocked = await runGuard(guard, ctx)
    if (blocked !== undefined)
      return blocked
    return await handler(ctx)
  }
}

export async function loadCollections(
  service: ContentCollectionsService | undefined,
  root: string,
): Promise<readonly ContentCollectionDescriptor[]> {
  if (service === undefined)
    return []
  return service.discover !== undefined
    ? await service.discover(root)
    : await service.list(root)
}

export function resolveSchemaFields(col: ContentCollectionDescriptor): {
  fields?: readonly CmsField[] | undefined
  warning?: string | undefined
} {
  if (col.schema === undefined)
    return {}
  const jsonSchema = extractJsonSchema(col.schema)
  if (jsonSchema === undefined) {
    return {
      warning: `Collection "${col.name}" schema does not expose JSON Schema output; editing raw YAML frontmatter (schema validation still runs on save).`,
    }
  }
  const parsed = parseJsonSchemaFields(jsonSchema)
  if (parsed.issues.length > 0) {
    const details = parsed.issues.map(i => `${i.path}: ${i.message}`).join('; ')
    return {
      fields: parsed.fields,
      warning: `Some schema fields are unsupported by the CMS: ${details}`,
    }
  }
  return { fields: parsed.fields }
}

export function parseRawFrontmatterYaml(
  rawYaml: string,
): { ok: true, data: Record<string, unknown> } | { ok: false, message: string } {
  if (rawYaml.trim().length === 0)
    return { ok: true, data: {} }
  let parsed: unknown
  try {
    parsed = Bun.YAML.parse(rawYaml)
  }
  catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : 'Invalid YAML frontmatter.' }
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed))
    return { ok: false, message: 'Frontmatter YAML must be a mapping (key: value object).' }
  return { ok: true, data: parsed as Record<string, unknown> }
}

export function collectValidationErrors(
  issues: ReadonlyArray<{
    readonly message: string
    readonly path?: ReadonlyArray<PropertyKey | { readonly key: PropertyKey }> | undefined
  }>,
): Record<string, string> {
  const errors: Record<string, string> = {}
  for (const issue of issues) {
    const rawPath = formatIssuePath(issue)
    const key = normalizeFieldErrorPath(rawPath)
    if (!Object.hasOwn(errors, key))
      errors[key] = issue.message
  }
  return errors
}
