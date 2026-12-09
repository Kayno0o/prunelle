// @prunellejs/openapi: an OpenAPI 3.1 document of the app's server actions and API routes, built from the schemas they already declare.

import type { AppSurface, PrunellePlugin, SurfaceAction, SurfaceInput, SurfaceRoute } from 'prunelle/config'
import { definePlugin } from 'prunelle/config'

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
const DEF_POINTER_RE = /^#\/(?:\$defs|definitions)\/([^/]+)(\/.*)?$/
const PARAM_SEGMENT_RE = /^[:*](\w+)(\?)?/
const COMPONENT_REF = '#/components/schemas/'
/** A component key is limited to these characters. */
const KEY_UNSAFE_RE = /[^\w.-]/g
const BODY_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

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

const underPrefix = (path: string, prefix: string | undefined): boolean =>
  prefix === undefined || prefix === '/' || path === prefix || path.startsWith(`${prefix.replace(/\/$/, '')}/`)

const listedAction = (act: SurfaceAction, options: OpenApiOptions): boolean => !(options.exclude ?? []).some(e => e === act.name || e === act.url)
const listedRoute = (route: SurfaceRoute, options: OpenApiOptions): boolean => underPrefix(route.path, options.prefix) && !(options.exclude ?? []).includes(route.path)

/** An action's URL ends with a hash of its file and export, so the export's name plus that hash names it across files where the name alone would not. */
const actionId = (act: SurfaceAction): string => `${act.name.replace(KEY_UNSAFE_RE, '_')}_${act.url.slice(act.url.lastIndexOf('-') + 1)}`

/** Moves the `$defs` of one input schema into `components.schemas` under `<name>.<def>` and points its `$ref`s there, since `#/$defs/x` means nothing inside the whole document. */
function hoist(name: string, schema: Json, components: Json): Json {
  const defKey = (def: string): string => `${name}.${def.replace(KEY_UNSAFE_RE, '_')}`
  // A pointer into a definition keeps the path past its name (`#/$defs/x/properties/y`), which is valid inside the component; one into the root schema keeps its whole path.
  const ref = (target: string): string => {
    const inDef = DEF_POINTER_RE.exec(target)
    return inDef === null ? `${COMPONENT_REF}${name}${target.slice(1)}` : `${COMPONENT_REF}${defKey(inDef[1]!.replaceAll('~1', '/').replaceAll('~0', '~'))}${inDef[2] ?? ''}`
  }
  const rewrite = (node: unknown): unknown => {
    if (Array.isArray(node))
      return node.map(rewrite)
    if (node === null || typeof node !== 'object')
      return node
    const out: Json = {}
    for (const [key, value] of Object.entries(node)) {
      if (key === '$schema' || key === '$defs' || key === 'definitions')
        continue
      out[key] = key === '$ref' && typeof value === 'string' && (value === '#' || value.startsWith('#/')) ? ref(value) : rewrite(value)
    }
    return out
  }
  for (const key of ['$defs', 'definitions']) {
    const defs = schema[key]
    if (defs !== null && typeof defs === 'object') {
      for (const [def, value] of Object.entries(defs))
        components[defKey(def)] = rewrite(value)
    }
  }
  return rewrite(schema) as Json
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
  const hoisted = hoist(name, schema, components)
  const text = JSON.stringify(hoisted)
  if (text.includes(`"${COMPONENT_REF}${name}"`) || text.includes(`"${COMPONENT_REF}${name}/`))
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

/** OpenAPI cannot mark a path parameter optional, so a route with `:lang?` segments gives one path per way of writing it, the longest first. */
function pathVariants(path: string): PathVariant[] {
  let variants: { raw: string[], template: string[], parameters: Json[] }[] = [{ raw: [], template: [], parameters: [] }]
  for (const segment of path.split('/')) {
    const m = PARAM_SEGMENT_RE.exec(segment)
    if (m === null) {
      variants = variants.map(v => ({ ...v, raw: [...v.raw, segment], template: [...v.template, segment] }))
      continue
    }
    const name = m[1]!
    variants = variants.flatMap(v => [
      { raw: [...v.raw, `${segment[0]}${name}`], template: [...v.template, `{${name}}`], parameters: [...v.parameters, { name, in: 'path', required: true, schema: { type: 'string' } }] },
      ...(m[2] === '?' ? [v] : []),
    ])
  }
  return variants.map(v => ({ raw: v.raw.join('/') || '/', template: v.template.join('/') || '/', parameters: v.parameters }))
}

interface RouteOperation extends PathVariant {
  route: SurfaceRoute
  method: string
  base: string
}

/** One operation per method of each variant of each route, with an `operationId` that is unique: two paths that differ in punctuation only (`/foo-bar`, `/foo/bar`) share their readable form and take a hash of the path as well. */
function routeOperations(routes: readonly SurfaceRoute[]): (RouteOperation & { id: string })[] {
  const operations: RouteOperation[] = routes.flatMap(route => pathVariants(route.path).flatMap(variant => route.methods.map(method => ({ ...variant, route, method, base: `${method.toLowerCase()}${variant.raw.replace(/\W+/g, '_')}` }))))
  const uses = new Map<string, number>()
  for (const op of operations)
    uses.set(op.base, (uses.get(op.base) ?? 0) + 1)
  return operations.map(op => ({ ...op, id: uses.get(op.base)! > 1 ? `${op.base}_${Bun.hash(`${op.method} ${op.raw}`).toString(36)}` : op.base }))
}

const noInputNote = (input: SurfaceInput & { kind: 'unsupported' }): string => `The input is not described: ${whyUndescribed(input)}`

/** The OpenAPI document of `surface`: one `POST` per action with its input and the `{ ok, data }` / `{ ok: false, error }` envelope, one operation per method of each API route. */
export function openApiDocument(surface: AppSurface, options: OpenApiOptions = {}, server?: string): Json {
  const paths: Record<string, Json> = {}
  const components: Json = { ActionError: ERROR_SCHEMA }
  for (const act of surface.actions.filter(a => listedAction(a, options))) {
    const id = actionId(act)
    const operation: Json = {
      operationId: id,
      summary: `Server action ${act.name}`,
      responses: {
        200: { description: 'The action ran: `{ ok: true, data }`, `data` being what it returned.', content: { 'application/json': { schema: { type: 'object', required: ['ok', 'data'], properties: { ok: { const: true }, data: {} } } } } },
        204: { description: 'The action redirected and the call sent `x-pru-action: 1`: the target is in the `x-pru-redirect` header.' },
        400: { description: 'The input failed validation, or the body is too malformed to read.', ...ERROR_REF },
        403: { description: 'The request came from another origin: `{ ok: false, status: 403, error }`.', ...ERROR_REF },
        413: { description: 'The body is over the server\'s request body limit.', ...ERROR_REF },
        ...(act.rateLimited ? { 429: { description: 'Too many requests: retry after the `Retry-After` seconds.' } } : {}),
      },
    }
    if (act.input.kind === 'json') {
      components[`${id}Input`] = hoist(`${id}Input`, act.input.schema as Json, components)
      // A form post reaches the same input as a JSON one: its fields are read into the schema's shape.
      const body = { schema: { $ref: `${COMPONENT_REF}${id}Input` } }
      operation.requestBody = { required: true, content: { 'application/json': body, 'application/x-www-form-urlencoded': body, 'multipart/form-data': body } }
    }
    else if (act.input.kind === 'unsupported') {
      operation.description = noInputNote(act.input)
    }
    paths[act.url] = { post: operation }
  }
  // A route with optional segments is several paths sharing one input component per method.
  const inputNames = new Map<string, string>()
  for (const { id, template, parameters, route, method } of routeOperations(surface.routes.filter(r => listedRoute(r, options)))) {
    const lower = method.toLowerCase()
    const item: Json = paths[template] ?? {}
    const operation: Json = { operationId: id, parameters: [...parameters], responses: { ...(route.input.kind === 'json' ? { 400: { description: 'The input failed validation: `{ ok: false, status: 400, error, fieldErrors? }`.', ...ERROR_REF } } : {}), default: { description: 'The route answers with a `Response` whose shape the app does not declare.' } } }
    if (route.input.kind === 'json' && BODY_METHODS.has(method)) {
      const key = `${method} ${route.path}`
      const name = inputNames.get(key) ?? `${id}Input`
      if (!inputNames.has(key)) {
        inputNames.set(key, name)
        components[name] = hoist(name, route.input.schema as Json, components)
      }
      operation.requestBody = { required: true, content: { 'application/json': { schema: { $ref: `${COMPONENT_REF}${name}` } } } }
    }
    else if (route.input.kind === 'json' && (method === 'GET' || method === 'HEAD')) {
      ;(operation.parameters as Json[]).push(...queryParameters(`${id}Query`, route.input.schema as Json, components))
    }
    else if (route.input.kind === 'unsupported') {
      operation.description = noInputNote(route.input)
    }
    item[lower] = operation
    paths[template] = item
  }
  return {
    openapi: '3.1.0',
    info: { title: options.title ?? 'API', version: options.version ?? '1.0.0', ...(options.description === undefined ? {} : { description: options.description }) },
    ...(server === undefined ? {} : { servers: [{ url: server }] }),
    paths,
    components: { schemas: components },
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
    if (act.input.kind === 'unsupported' && listedAction(act, options))
      lines.push(`${NAME} lists action "${act.name}" without its input: ${whyUndescribed(act.input)}`)
  }
  for (const route of surface.routes) {
    if (route.input.kind === 'unsupported' && listedRoute(route, options))
      lines.push(`${NAME} lists route ${route.path} without its input: ${whyUndescribed(route.input)}`)
  }
  return lines
}

export function openapi(options: OpenApiOptions = {}): PrunellePlugin {
  const path = options.path ?? '/openapi.json'
  if (!path.startsWith('/'))
    throw new Error(`prunelle: ${NAME} path "${path}" must start with "/", such as "/openapi.json".`)
  return definePlugin({
    name: NAME,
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
