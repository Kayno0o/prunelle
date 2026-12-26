// What outside clients can call: the app's server actions, file API routes, and plugin routes, with their input, response and security metadata.

import type { AppSurface, SurfaceInput, SurfaceMethod } from '../plugins/types'
import type { RouteResponseSchema, RouteSecurity } from './route-contract'
import { isServerAction } from './action'
import { extractFormSchema } from './form-schema'
import { extractPatternMatchers } from './param-matchers'
import { isRouteHandler, normalizeResponseSchemas } from './route-contract'
import { isStandardSchema } from './route-input'
import { HTTP_METHOD_EXPORTS } from './route-table'

declare const PRUNELLE_SERVER_ACTIONS: boolean | undefined

export interface SurfaceManifest {
  readonly actions: readonly { readonly file: string, readonly exportName: string, readonly url: string }[]
  readonly routes: readonly { readonly path: string, readonly file: string }[]
}

export interface SurfacePluginRouteEntry {
  readonly plugin: string
  readonly schema?: unknown
  readonly response?: RouteResponseSchema | undefined
  readonly security?: readonly RouteSecurity[] | undefined
  readonly rateLimited?: boolean | undefined
}

function inputOf(schema: unknown): SurfaceInput {
  if (!isStandardSchema(schema))
    return { kind: 'none' }
  const extracted = extractFormSchema(schema)
  return extracted.ok ? { kind: 'json', schema: extracted.jsonSchema } : { kind: 'unsupported', vendor: extracted.vendor, reason: extracted.reason }
}

function responsesOf(response: RouteResponseSchema | undefined): Readonly<Record<number, SurfaceInput>> | undefined {
  const normalized = normalizeResponseSchemas(response)
  if (normalized === undefined)
    return undefined
  const out: Record<number, SurfaceInput> = {}
  for (const [status, schema] of normalized)
    out[status] = inputOf(schema)
  return out
}

function paramTypesOf(path: string): Readonly<Record<string, string>> | undefined {
  const matchers = extractPatternMatchers(path)
  if (matchers.length === 0)
    return undefined
  const out: Record<string, string> = {}
  for (const { param, matcher } of matchers)
    out[param] = matcher
  return out
}

/** A route is an API route when it answers methods and renders no page. */
function apiMethods(mod: Record<string, unknown>): string[] {
  if (typeof mod.default === 'function')
    return []
  return [...HTTP_METHOD_EXPORTS].filter(method => typeof mod[method] === 'function')
}

export function appSurface(
  manifest: SurfaceManifest,
  modules: Record<string, unknown>,
  pluginRoutes?: ReadonlyMap<string, ReadonlyMap<string, SurfacePluginRouteEntry>>,
): AppSurface {
  const actions: AppSurface['actions'][number][] = []
  if (typeof PRUNELLE_SERVER_ACTIONS === 'undefined' || PRUNELLE_SERVER_ACTIONS) {
    for (const entry of manifest.actions) {
      const act = (modules[entry.file] as Record<string, unknown> | undefined)?.[entry.exportName]
      if (isServerAction(act)) {
        actions.push({
          name: entry.exportName,
          url: entry.url,
          input: inputOf(act.schema),
          rateLimited: act.rateLimit !== undefined,
          ...(act.response !== undefined ? { response: inputOf(act.response) } : {}),
          ...(act.security !== undefined ? { security: act.security } : {}),
        })
      }
    }
  }
  const routes: AppSurface['routes'][number][] = []
  for (const entry of manifest.routes) {
    const mod = modules[entry.file] as Record<string, unknown> | undefined
    const methods = mod === undefined ? [] : apiMethods(mod)
    if (methods.length === 0)
      continue
    const sharedInput = inputOf(mod!.schema)
    const byMethod: Record<string, SurfaceMethod> = {}
    for (const method of methods) {
      const handler = mod![method]
      if (isRouteHandler(handler)) {
        const responses = responsesOf(handler.response)
        byMethod[method] = {
          input: handler.schema !== undefined ? inputOf(handler.schema) : sharedInput,
          ...(responses !== undefined ? { responses } : {}),
          ...(handler.security !== undefined ? { security: handler.security } : {}),
          ...(handler.schema !== undefined ? { acceptsForm: true } : {}),
        }
      }
      else {
        byMethod[method] = { input: sharedInput }
      }
    }
    const paramTypes = paramTypesOf(entry.path)
    routes.push({
      path: entry.path,
      methods,
      input: sharedInput,
      byMethod,
      ...(paramTypes !== undefined ? { paramTypes } : {}),
      source: 'file',
    })
  }
  if (pluginRoutes !== undefined) {
    for (const [path, methodMap] of pluginRoutes) {
      const methods: string[] = []
      const byMethod: Record<string, SurfaceMethod> = {}
      let pluginName: string | undefined
      for (const [method, def] of methodMap) {
        if (def.plugin.startsWith('pru:'))
          continue
        pluginName ??= def.plugin
        methods.push(method)
        const responses = responsesOf(def.response)
        byMethod[method] = {
          input: inputOf(def.schema),
          ...(responses !== undefined ? { responses } : {}),
          ...(def.security !== undefined ? { security: def.security } : {}),
          ...(def.rateLimited === true ? { rateLimited: true } : {}),
          ...(def.schema !== undefined ? { acceptsForm: true } : {}),
        }
      }
      if (methods.length === 0)
        continue
      const paramTypes = paramTypesOf(path)
      routes.push({
        path,
        methods,
        input: { kind: 'none' },
        byMethod,
        ...(paramTypes !== undefined ? { paramTypes } : {}),
        source: 'plugin',
        ...(pluginName !== undefined ? { plugin: pluginName } : {}),
      })
    }
  }
  return { actions, routes }
}
