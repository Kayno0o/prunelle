// @prunellejs/openapi: an OpenAPI 3.1 document of the app's server actions, file API routes and plugin routes, built from the schemas they already declare.

import type { AppSurface, PrunellePlugin, RouteSecurity, SurfaceAction, SurfaceInput, SurfaceMethod, SurfaceRoute } from 'prunelle/config'
import { definePlugin } from 'prunelle/config'

declare module 'prunelle/config' {
  interface PrunellePluginRules {
    'openapi/undescribed': true
  }
}

export interface OpenApiOptions {
  /** Where the document is served (default `'/openapi.json'`). */
  path?: string | undefined
  /** `info.title` (default `'API'`). */
  title?: string | undefined
  /** `info.version` (default `'1.0.0'`). */
  version?: string | undefined
  /** `info.description`. */
  description?: string | undefined
  /** Lists only the API routes whose path is this path or under it, such as `'/api'`. Actions live under `/_pru/action/`, so a prefix never lists them: leave it off for the whole app, or list the ones to hide in `exclude`. */
  prefix?: string | undefined
  /** Leaves out the actions named here (an export's name or its URL) and the routes at these paths, such as an admin action. */
  exclude?: readonly string[] | undefined
  /** Serves the document in a production start too. Without it the route exists under `prunelle dev` only, since the document lists every action with its schema. */
  production?: boolean | undefined
}

type Json = Record<string, unknown>

const NAME = '@prunellejs/openapi'
const COMPONENT_REF = '#/components/schemas/'
/** A component key is limited to these characters. */
const KEY_UNSAFE_RE = /[^\w.-]/g
const BODY_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])
const OPENAPI_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'])
const SCHEMA_MAP_KEYS = new Set(['properties', 'patternProperties', 'dependentSchemas', '$defs', 'definitions'])
const DEF_CONTAINER_KEYS = new Set(['$defs', 'definitions'])
const STRUCTURAL_POINTER_KEYS = new Set(['properties', 'patternProperties', 'dependentSchemas', '$defs', 'definitions', 'items', 'prefixItems', 'allOf', 'anyOf', 'oneOf'])

const ERROR_REF = { content: { 'application/json': { schema: { $ref: '#/components/schemas/ActionError' } } } }

const ERROR_SCHEMA: Json = {
  type: 'object',
  required: ['ok', 'status', 'error'],
  properties: {
    ok: { const: false },
    status: { type: 'integer' },
    error: { type: 'string' },
    fieldErrors: { type: 'object', additionalProperties: { type: 'string' } },
  },
}

const STATUS_DESCRIPTIONS: Record<number, string> = {
  200: 'OK',
  201: 'Created',
  202: 'Accepted',
  204: 'No Content',
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  409: 'Conflict',
  422: 'Unprocessable Entity',
  429: 'Too Many Requests',
  500: 'Internal Server Error',
}

const isRecord = (v: unknown): v is Json => v !== null && typeof v === 'object' && !Array.isArray(v)
const escapePointer = (seg: string): string => seg.replaceAll('~', '~0').replaceAll('/', '~1')
const underPrefix = (path: string, prefix: string | undefined): boolean =>
  prefix === undefined || prefix === '/' || path === prefix || path.startsWith(`${prefix.replace(/\/$/, '')}/`)

const listedAction = (act: SurfaceAction, options: OpenApiOptions): boolean => !(options.exclude ?? []).some(e => e === act.name || e === act.url)
const listedRoute = (route: SurfaceRoute, options: OpenApiOptions): boolean =>
  route.plugin !== NAME && underPrefix(route.path, options.prefix) && !(options.exclude ?? []).includes(route.path)

/** An action's URL ends with a hash of its file and export, so the export's name plus that hash names it across files where the name alone would not. */
const actionId = (act: SurfaceAction): string => `${act.name.replace(KEY_UNSAFE_RE, '_')}_${act.url.slice(act.url.lastIndexOf('-') + 1)}`

interface HoistedDef {
  pointer: string
  key: string
  schema: unknown
}

function buildDefKey(rootName: string, pathSegments: readonly string[], used: Set<string>): string {
  const meaningful = pathSegments.filter(s => !STRUCTURAL_POINTER_KEYS.has(s)).map(s => s.replace(KEY_UNSAFE_RE, '_'))
  const base = `${rootName}.${meaningful.join('.') || 'def'}`
  if (!used.has(base)) {
    used.add(base)
    return base
  }
  let n = 2
  while (used.has(`${base}_${n}`))
    n++
  const unique = `${base}_${n}`
  used.add(unique)
  return unique
}

/** Recursively hoists `$defs` / `definitions` at any depth into `components.schemas` and rewrites every internal JSON Pointer `$ref` while preserving literal property names like `properties.definitions`. */
function hoist(name: string, schema: Json, components: Json): { schema: Json, referencedRoot: boolean } {
  const defs: HoistedDef[] = []
  const usedKeys = new Set<string>(Object.keys(components))

  const collect = (node: unknown, segments: readonly string[], isSchemaNode: boolean): void => {
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++)
        collect(node[i], [...segments, String(i)], true)
      return
    }
    if (!isRecord(node))
      return
    for (const [key, value] of Object.entries(node)) {
      const next = [...segments, key]
      if (isSchemaNode && DEF_CONTAINER_KEYS.has(key) && isRecord(value)) {
        for (const [defName, defSchema] of Object.entries(value)) {
          const defSegs = [...next, defName]
          const pointer = `#/${defSegs.map(escapePointer).join('/')}`
          defs.push({ pointer, key: buildDefKey(name, defSegs, usedKeys), schema: defSchema })
          collect(defSchema, defSegs, true)
        }
        continue
      }
      if (isSchemaNode && SCHEMA_MAP_KEYS.has(key))
        collect(value, next, false)
      else
        collect(value, next, !isSchemaNode ? true : key !== 'const' && key !== 'enum' && key !== 'examples' && key !== 'default')
    }
  }
  collect(schema, [], true)

  // Longest pointer first so `#/$defs/Outer/$defs/Inner` matches before `#/$defs/Outer`.
  const sortedDefs = [...defs].sort((a, b) => b.pointer.length - a.pointer.length)
  let referencedRoot = false

  const rewriteRef = (target: string): string => {
    for (const def of sortedDefs) {
      if (target === def.pointer || target.startsWith(`${def.pointer}/`))
        return `${COMPONENT_REF}${def.key}${target.slice(def.pointer.length)}`
    }
    referencedRoot = true
    return `${COMPONENT_REF}${name}${target.slice(1)}`
  }

  const rewrite = (node: unknown, isSchemaNode: boolean): unknown => {
    if (Array.isArray(node))
      return node.map(item => rewrite(item, true))
    if (!isRecord(node))
      return node
    const out: Json = {}
    for (const [key, value] of Object.entries(node)) {
      if (isSchemaNode && (key === '$schema' || key === '$defs' || key === 'definitions'))
        continue
      if (isSchemaNode && key === '$ref' && typeof value === 'string' && (value === '#' || value.startsWith('#/'))) {
        out[key] = rewriteRef(value)
      }
      else if (isSchemaNode && SCHEMA_MAP_KEYS.has(key)) {
        out[key] = rewrite(value, false)
      }
      else {
        out[key] = rewrite(value, !isSchemaNode ? true : key !== 'const' && key !== 'enum' && key !== 'examples' && key !== 'default')
      }
    }
    return out
  }

  for (const def of defs)
    components[def.key] = rewrite(def.schema, true)
  return { schema: rewrite(schema, true) as Json, referencedRoot }
}

/** The properties and required names of an object schema, following `allOf` members and the `$ref`s that `hoist` pointed at `components`. */
function objectShape(schema: Json, components: Json, seen = new Set<unknown>()): { properties: Record<string, unknown>, required: Set<unknown> } {
  const shape = { properties: { ...(schema.properties as Record<string, unknown> | undefined) }, required: new Set<unknown>(Array.isArray(schema.required) ? schema.required : []) }
  if (seen.has(schema))
    return shape
  seen.add(schema)
  for (const member of Array.isArray(schema.allOf) ? schema.allOf as Json[] : []) {
    const target = typeof member.$ref === 'string' && member.$ref.startsWith(COMPONENT_REF) ? components[member.$ref.slice(COMPONENT_REF.length)] as Json | undefined : member
    if (target === undefined)
      continue
    const inner = objectShape(target, components, seen)
    Object.assign(shape.properties, inner.properties)
    for (const name of inner.required)
      shape.required.add(name)
  }
  return shape
}

function queryParameters(name: string, schema: Json, components: Json): Json[] {
  const { schema: hoisted, referencedRoot } = hoist(name, schema, components)
  if (referencedRoot)
    components[name] = hoisted
  const { properties, required } = objectShape(hoisted, components)
  return Object.entries(properties).map(([key, value]) => ({ name: key, in: 'query', required: required.has(key), schema: value }))
}

interface PathVariant {
  /** The route path with the optional segments this variant keeps. */
  raw: string
  template: string
  parameters: Json[]
}

function paramSchemaFor(matcher: string | undefined): Json {
  if (matcher === 'integer')
    return { type: 'integer' }
  if (matcher === 'uuid')
    return { type: 'string', format: 'uuid' }
  return { type: 'string' }
}

function parseRouteSegment(segment: string): { prefix: ':' | '*', name: string, matcher?: string | undefined, optional: boolean } | undefined {
  if (segment.startsWith('*')) {
    const body = segment.slice(1)
    const eq = body.indexOf('=')
    const name = (eq === -1 ? body : body.slice(0, eq)) || 'rest'
    const matcher = eq === -1 ? undefined : (body.slice(eq + 1) || undefined)
    return { prefix: '*', name, matcher, optional: false }
  }
  if (segment.startsWith(':')) {
    const optional = segment.endsWith('?')
    const body = optional ? segment.slice(1, -1) : segment.slice(1)
    const eq = body.indexOf('=')
    const name = eq === -1 ? body : body.slice(0, eq)
    const matcher = eq === -1 ? undefined : (body.slice(eq + 1) || undefined)
    if (name === '')
      return undefined
    return { prefix: ':', name, matcher, optional }
  }
  return undefined
}

/** OpenAPI cannot mark a path parameter optional, so a route with `:lang?` segments gives one path per way of writing it, the longest first. */
function pathVariants(path: string, paramTypes?: Readonly<Record<string, string>>): PathVariant[] {
  let variants: { raw: string[], template: string[], parameters: Json[] }[] = [{ raw: [], template: [], parameters: [] }]
  for (const segment of path.split('/')) {
    const parsed = parseRouteSegment(segment)
    if (parsed === undefined) {
      variants = variants.map(v => ({ ...v, raw: [...v.raw, segment], template: [...v.template, segment] }))
      continue
    }
    const { prefix, name, matcher, optional } = parsed
    const schema = paramSchemaFor(matcher ?? paramTypes?.[name])
    variants = variants.flatMap(v => [
      { raw: [...v.raw, `${prefix}${name}`], template: [...v.template, `{${name}}`], parameters: [...v.parameters, { name, in: 'path', required: true, schema }] },
      ...(optional ? [v] : []),
    ])
  }
  return variants.map(v => ({ raw: v.raw.join('/') || '/', template: v.template.join('/') || '/', parameters: v.parameters }))
}

function resolveSecurity(entries: readonly RouteSecurity[], schemes: Json): Json[] {
  if (entries.length === 1 && entries[0] === 'none')
    return []
  const out: Json[] = []
  for (const entry of entries) {
    if (entry === 'none') {
      out.push({})
      continue
    }
    if (entry === 'bearer') {
      schemes.bearerAuth ??= { type: 'http', scheme: 'bearer' }
      out.push({ bearerAuth: [] })
      continue
    }
    if (entry === 'cookie') {
      schemes.cookieAuth ??= { type: 'apiKey', in: 'cookie', name: 'session' }
      out.push({ cookieAuth: [] })
      continue
    }
    if (entry === 'apiKey') {
      schemes.apiKeyAuth ??= { type: 'apiKey', in: 'header', name: 'x-api-key' }
      out.push({ apiKeyAuth: [] })
      continue
    }
    const scopes = [...(entry.scopes ?? [])]
    if (entry.type === 'bearer' || entry.type === 'http') {
      const httpScheme = entry.scheme ?? (entry.type === 'bearer' ? 'bearer' : 'basic')
      const key = (entry.id ?? (entry.type === 'bearer' ? 'bearerAuth' : `${httpScheme}Auth`)).replace(KEY_UNSAFE_RE, '_')
      schemes[key] ??= { type: 'http', scheme: httpScheme, ...(entry.bearerFormat !== undefined ? { bearerFormat: entry.bearerFormat } : {}) }
      out.push({ [key]: scopes })
    }
    else if (entry.type === 'cookie') {
      const cookieName = entry.name ?? 'session'
      const key = (entry.id ?? (cookieName === 'session' ? 'cookieAuth' : `cookie_${cookieName}`)).replace(KEY_UNSAFE_RE, '_')
      schemes[key] ??= { type: 'apiKey', in: 'cookie', name: cookieName }
      out.push({ [key]: scopes })
    }
    else {
      const keyName = entry.name ?? 'x-api-key'
      const loc = entry.in ?? 'header'
      const key = (entry.id ?? (keyName === 'x-api-key' && loc === 'header' ? 'apiKeyAuth' : `apiKey_${keyName}`)).replace(KEY_UNSAFE_RE, '_')
      schemes[key] ??= { type: 'apiKey', in: loc, name: keyName }
      out.push({ [key]: scopes })
    }
  }
  return out
}

interface RouteOperation extends PathVariant {
  route: SurfaceRoute
  method: string
  base: string
}

/** One operation per method of each variant of each route, with an `operationId` that is unique: two paths that differ in punctuation only (`/foo-bar`, `/foo/bar`) share their readable form and take a hash of the path as well. */
function routeOperations(routes: readonly SurfaceRoute[]): (RouteOperation & { id: string })[] {
  const operations: RouteOperation[] = routes.flatMap(route =>
    pathVariants(route.path, route.paramTypes).flatMap(variant =>
      route.methods
        .filter(method => OPENAPI_METHODS.has(method.toUpperCase()))
        .map(method => ({ ...variant, route, method: method.toUpperCase(), base: `${method.toLowerCase()}${variant.raw.replace(/\W+/g, '_')}` })),
    ),
  )
  const uses = new Map<string, number>()
  for (const op of operations)
    uses.set(op.base, (uses.get(op.base) ?? 0) + 1)
  return operations.map(op => ({ ...op, id: uses.get(op.base)! > 1 ? `${op.base}_${Bun.hash(`${op.method} ${op.raw}`).toString(36)}` : op.base }))
}

const noInputNote = (input: SurfaceInput & { kind: 'unsupported' }, what = 'input'): string => `The ${what} is not described: ${whyUndescribed(input)}`

function buildActionOperation(act: SurfaceAction, components: Json, securitySchemes: Json): Json {
  const id = actionId(act)
  const notes: string[] = []
  let dataSchema: Json = {}
  if (act.response?.kind === 'json') {
    components[`${id}Output`] = hoist(`${id}Output`, act.response.schema as Json, components).schema
    dataSchema = { $ref: `${COMPONENT_REF}${id}Output` }
  }
  else if (act.response?.kind === 'unsupported') {
    notes.push(noInputNote(act.response, 'response'))
  }
  const operation: Json = {
    operationId: id,
    summary: `Server action ${act.name}`,
    responses: {
      200: { description: 'The action ran: `{ ok: true, data }`, `data` being what it returned.', content: { 'application/json': { schema: { type: 'object', required: ['ok', 'data'], properties: { ok: { const: true }, data: dataSchema } } } } },
      204: { description: 'The action redirected and the call sent `x-pru-action: 1`: the target is in the `x-pru-redirect` header.' },
      400: { description: 'The input failed validation, or the body is too malformed to read.', ...ERROR_REF },
      403: { description: 'The request came from another origin: `{ ok: false, status: 403, error }`.', ...ERROR_REF },
      413: { description: 'The body is over the server\'s request body limit.', ...ERROR_REF },
      ...(act.rateLimited ? { 429: { description: 'Too many requests: retry after the `Retry-After` seconds.' } } : {}),
    },
  }
  if (act.input.kind === 'json') {
    components[`${id}Input`] = hoist(`${id}Input`, act.input.schema as Json, components).schema
    // A form post reaches the same input as a JSON one: its fields are read into the schema's shape.
    const body = { schema: { $ref: `${COMPONENT_REF}${id}Input` } }
    operation.requestBody = { required: true, content: { 'application/json': body, 'application/x-www-form-urlencoded': body, 'multipart/form-data': body } }
  }
  else if (act.input.kind === 'unsupported') {
    notes.push(noInputNote(act.input))
  }
  if (act.security !== undefined)
    operation.security = resolveSecurity(act.security, securitySchemes)
  if (notes.length > 0)
    operation.description = notes.join(' ')
  return operation
}

function buildRouteResponses(
  id: string,
  route: SurfaceRoute,
  method: string,
  input: SurfaceInput,
  methodInfo: SurfaceMethod | undefined,
  components: Json,
  responseNames: Map<string, string>,
  notes: string[],
): Record<string, Json> {
  const responses: Record<string, Json> = {}
  const declared = methodInfo?.responses
  if (declared !== undefined && Object.keys(declared).length > 0) {
    for (const [statusStr, respSchema] of Object.entries(declared)) {
      const code = Number(statusStr)
      if (respSchema.kind === 'json') {
        const key = `${method} ${route.path} ${statusStr}`
        const compName = responseNames.get(key) ?? (statusStr === '200' ? `${id}Response` : `${id}Response${statusStr}`)
        if (!responseNames.has(key)) {
          responseNames.set(key, compName)
          components[compName] = hoist(compName, respSchema.schema as Json, components).schema
        }
        responses[statusStr] = {
          description: STATUS_DESCRIPTIONS[code] ?? `HTTP ${statusStr}`,
          content: { 'application/json': { schema: { $ref: `${COMPONENT_REF}${compName}` } } },
        }
      }
      else if (respSchema.kind === 'unsupported') {
        notes.push(noInputNote(respSchema, `HTTP ${statusStr} response`))
        responses[statusStr] = { description: STATUS_DESCRIPTIONS[code] ?? `HTTP ${statusStr}` }
      }
    }
  }
  else {
    responses.default = { description: 'The route answers with a `Response` whose shape the app does not declare.' }
  }
  if (input.kind === 'json' && responses['400'] === undefined)
    responses['400'] = { description: 'The input failed validation: `{ ok: false, status: 400, error, fieldErrors? }`.', ...ERROR_REF }
  if (methodInfo?.rateLimited === true && responses['429'] === undefined)
    responses['429'] = { description: 'Too many requests: retry after the `Retry-After` seconds.' }
  return responses
}

/** The OpenAPI document of `surface`: one `POST` per action with its input and result envelope, one operation per method of each API or plugin route. */
export function openApiDocument(surface: AppSurface, options: OpenApiOptions = {}, server?: string): Json {
  const paths: Record<string, Json> = {}
  const components: Json = { ActionError: ERROR_SCHEMA }
  const securitySchemes: Json = {}
  for (const act of surface.actions.filter(a => listedAction(a, options)))
    paths[act.url] = { post: buildActionOperation(act, components, securitySchemes) }

  // A route with optional segments is several paths sharing one input/response component per method.
  const inputNames = new Map<string, string>()
  const responseNames = new Map<string, string>()
  for (const { id, template, parameters, route, method } of routeOperations(surface.routes.filter(r => listedRoute(r, options)))) {
    const lower = method.toLowerCase()
    const item: Json = paths[template] ?? {}
    const methodInfo = route.byMethod?.[method]
    const input = methodInfo?.input ?? route.input
    const notes: string[] = []
    const responses = buildRouteResponses(id, route, method, input, methodInfo, components, responseNames, notes)
    const operation: Json = { operationId: id, parameters: [...parameters], responses }
    if (input.kind === 'json' && BODY_METHODS.has(method)) {
      const key = `${method} ${route.path}`
      const name = inputNames.get(key) ?? `${id}Input`
      if (!inputNames.has(key)) {
        inputNames.set(key, name)
        components[name] = hoist(name, input.schema as Json, components).schema
      }
      operation.requestBody = { required: true, content: { 'application/json': { schema: { $ref: `${COMPONENT_REF}${name}` } } } }
    }
    else if (input.kind === 'json' && (method === 'GET' || method === 'HEAD')) {
      ;(operation.parameters as Json[]).push(...queryParameters(`${id}Query`, input.schema as Json, components))
    }
    else if (input.kind === 'unsupported') {
      notes.push(noInputNote(input))
    }
    if (methodInfo?.security !== undefined)
      operation.security = resolveSecurity(methodInfo.security, securitySchemes)
    if (notes.length > 0)
      operation.description = notes.join(' ')
    item[lower] = operation
    paths[template] = item
  }
  return {
    openapi: '3.1.0',
    info: { title: options.title ?? 'API', version: options.version ?? '1.0.0', ...(options.description === undefined ? {} : { description: options.description }) },
    ...(server === undefined ? {} : { servers: [{ url: server }] }),
    paths,
    components: {
      schemas: components,
      ...(Object.keys(securitySchemes).length > 0 ? { securitySchemes } : {}),
    },
  }
}

const FIX = 'Use a schema library that has one (Zod 4, Valibot with its JSON Schema package, ArkType).'

function whyUndescribed(input: SurfaceInput & { kind: 'unsupported' }): string {
  return input.reason === undefined
    ? `its "${input.vendor}" schema has no JSON Schema output. ${FIX}`
    : `its "${input.vendor}" schema failed converting to JSON Schema (${input.reason}). Change what the message names, such as a type JSON has no form for.`
}

/** What the document leaves out because the schema's library gives no JSON Schema, one line each with its fix. */
export function undescribed(surface: AppSurface, options: OpenApiOptions = {}): string[] {
  const lines: string[] = []
  for (const act of surface.actions) {
    if (!listedAction(act, options))
      continue
    if (act.input.kind === 'unsupported')
      lines.push(`${NAME} lists action "${act.name}" without its input: ${whyUndescribed(act.input)}`)
    if (act.response?.kind === 'unsupported')
      lines.push(`${NAME} lists action "${act.name}" without its response: ${whyUndescribed(act.response)}`)
  }
  for (const route of surface.routes) {
    if (!listedRoute(route, options))
      continue
    const sharedUnsupported = route.input.kind === 'unsupported'
    if (sharedUnsupported)
      lines.push(`${NAME} lists route ${route.path} without its input: ${whyUndescribed(route.input)}`)
    if (route.byMethod !== undefined) {
      for (const [method, info] of Object.entries(route.byMethod)) {
        if (info.input.kind === 'unsupported' && (!sharedUnsupported || info.input !== route.input))
          lines.push(`${NAME} lists route ${method} ${route.path} without its input: ${whyUndescribed(info.input)}`)
        if (info.responses !== undefined) {
          for (const [status, resp] of Object.entries(info.responses)) {
            if (resp.kind === 'unsupported')
              lines.push(`${NAME} lists route ${method} ${route.path} HTTP ${status} without its response: ${whyUndescribed(resp)}`)
          }
        }
      }
    }
  }
  return lines
}

export function openapi(options: OpenApiOptions = {}): PrunellePlugin {
  const path = options.path ?? '/openapi.json'
  if (!path.startsWith('/'))
    throw new Error(`prunelle: ${NAME} path "${path}" must start with "/", such as "/openapi.json".`)
  return definePlugin({
    name: NAME,
    enforce: 'post',
    async check(ctx) {
      const surface = await ctx.surface?.()
      if (surface === undefined)
        return
      for (const line of undescribed(surface, options))
        ctx.warn(`[openapi/undescribed] ${line}`)
    },
    server(api) {
      if (!api.dev && options.production !== true)
        return
      for (const line of undescribed(api.surface(), options))
        console.warn(`prunelle: ${line}`)
      // A production server's actions and routes never change, so the document is built once; `prunelle dev` rebuilds it as modules change.
      let built: Response | undefined
      api.route('GET', path, () => {
        if (api.dev)
          return Response.json(openApiDocument(api.surface(), options, api.site))
        built ??= Response.json(openApiDocument(api.surface(), options, api.site))
        return built.clone()
      })
    },
  })
}
