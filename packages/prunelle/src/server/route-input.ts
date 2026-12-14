// An API route that exports a Standard Schema as `schema`, or a page that exports one as `query`, has its input checked before the handler or `load()` runs, with the same 400 envelope actions answer.

import type { RequestContext } from './http'
import type { LoadedPageModule } from './page'
import type { StandardSchemaV1 } from './standard-schema'
import { isTrackingParam } from './route-cache'
import { validateSchema } from './standard-schema'

const QUERY_METHODS = new Set(['GET', 'HEAD'])

export function isStandardSchema(value: unknown): value is StandardSchemaV1 {
  return typeof value === 'object' && value !== null && typeof (value as { '~standard'?: { validate?: unknown } })['~standard']?.validate === 'function'
}

// A key repeated in the query becomes an array, the way a form's repeated field does.
function queryObject(url: URL, skipTracking = false): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {}
  for (const key of new Set(url.searchParams.keys())) {
    if (skipTracking && isTrackingParam(key))
      continue
    const values = url.searchParams.getAll(key)
    Object.defineProperty(out, key, { value: values.length === 1 ? values[0]! : values, enumerable: true, writable: true, configurable: true })
  }
  return out
}

const invalid = (error: string): Response => Response.json({ ok: false, status: 400, error }, { status: 400 })

/** A page module whose `load()` first checks the URL's query against the module's `export const query`: an invalid one answers 400 like an action's, a valid one reaches `load()` as `ctx.query`. A module with no `query` comes back as it is. */
export function withQuerySchema(mod: LoadedPageModule, file: string): LoadedPageModule {
  const { query, load } = mod
  if (query === undefined)
    return mod
  if (!isStandardSchema(query))
    throw new Error(`prunelle: export const query in ${file} is not a Standard Schema: export a Zod, Valibot or ArkType schema, or any object with a '~standard' validate function.`)
  if (typeof load !== 'function')
    return mod
  return {
    ...mod,
    async load(ctx) {
      const checked = await validateSchema(query, queryObject(ctx.url, true))
      if (!checked.ok)
        return ctx.deny(400, 'Validation failed', checked.fieldErrors)
      Object.defineProperty(ctx, 'query', { value: checked.value, enumerable: true, configurable: true })
      return load(ctx)
    },
  }
}

/** Checks `ctx` against the module's `schema` and sets `ctx.input` to the parsed value; answers the 400 when the input is invalid, and nothing when the module declares no schema. The handler's body stays readable: the check reads a clone. */
export async function validateRouteInput(schema: unknown, ctx: RequestContext): Promise<Response | undefined> {
  if (!isStandardSchema(schema))
    return undefined
  const { request } = ctx
  let raw: unknown
  if (QUERY_METHODS.has(request.method.toUpperCase())) {
    raw = queryObject(ctx.url)
  }
  else {
    const text = await request.clone().text().catch(() => undefined)
    if (text === undefined)
      return invalid('Invalid request body')
    if (text.trim() !== '') {
      if (!(request.headers.get('content-type') ?? '').toLowerCase().includes('application/json'))
        return invalid('Expected a JSON body')
      try {
        raw = JSON.parse(text)
      }
      catch {
        return invalid('Invalid request body')
      }
    }
  }
  const checked = await validateSchema(schema, raw)
  if (!checked.ok)
    return Response.json({ ok: false, status: 400, error: 'Validation failed', fieldErrors: checked.fieldErrors, issues: checked.issues }, { status: 400 })
  ctx.input = checked.value
  return undefined
}
