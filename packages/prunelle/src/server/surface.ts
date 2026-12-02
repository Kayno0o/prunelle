// What outside clients can call: the app's server actions and API routes, each with the JSON Schema of its input.

import type { BuildManifest } from '../build/index'
import type { AppSurface, SurfaceInput } from '../plugins/types'
import { isServerAction } from './action'
import { extractFormSchema } from './form-schema'
import { isStandardSchema } from './route-input'
import { HTTP_METHOD_EXPORTS } from './route-table'

function inputOf(schema: unknown): SurfaceInput {
  if (!isStandardSchema(schema))
    return { kind: 'none' }
  const extracted = extractFormSchema(schema)
  return extracted.ok ? { kind: 'json', schema: extracted.jsonSchema } : { kind: 'unsupported', vendor: extracted.vendor, reason: extracted.reason }
}

/** A route is an API route when it answers methods and renders no page. */
function apiMethods(mod: Record<string, unknown>): string[] {
  if (typeof mod.default === 'function')
    return []
  return [...HTTP_METHOD_EXPORTS].filter(method => typeof mod[method] === 'function')
}

export function appSurface(manifest: BuildManifest, modules: Record<string, unknown>): AppSurface {
  const actions: AppSurface['actions'][number][] = []
  for (const entry of manifest.actions) {
    const act = (modules[entry.file] as Record<string, unknown> | undefined)?.[entry.exportName]
    if (isServerAction(act))
      actions.push({ name: entry.exportName, url: entry.url, input: inputOf(act.schema), rateLimited: act.rateLimit !== undefined })
  }
  const routes: AppSurface['routes'][number][] = []
  for (const entry of manifest.routes) {
    const mod = modules[entry.file] as Record<string, unknown> | undefined
    const methods = mod === undefined ? [] : apiMethods(mod)
    if (methods.length > 0)
      routes.push({ path: entry.path, methods, input: inputOf(mod!.schema) })
  }
  return { actions, routes }
}
