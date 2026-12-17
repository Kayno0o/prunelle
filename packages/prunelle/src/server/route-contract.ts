// Unified route contract shared by file-based API routes (`route()`) and plugin routes (`api.route()`).

import type { Cors, CorsConfig } from './cors'
import type { RequestContext } from './http'
import type { TrustProxy } from './security'
import type { InferOutput, StandardSchemaV1 } from './standard-schema'
import { createCors } from './cors'

export interface RouteSecurityObject {
  readonly type: 'bearer' | 'cookie' | 'apiKey' | 'http'
  /** Optional scheme key under `components.securitySchemes`. */
  readonly id?: string | undefined
  /** Header, query, or cookie name (for `'apiKey'` or `'cookie'`). */
  readonly name?: string | undefined
  /** Location for `'apiKey'` (`'header'`, `'query'`, or `'cookie'`, default `'header'`). */
  readonly in?: 'header' | 'query' | 'cookie' | undefined
  /** HTTP auth scheme for `'http'` or `'bearer'` (e.g. `'bearer'`, `'basic'`). */
  readonly scheme?: string | undefined
  /** Format hint for bearer tokens (e.g. `'JWT'`). */
  readonly bearerFormat?: string | undefined
  /** Optional scopes required by this security scheme. */
  readonly scopes?: readonly string[] | undefined
}

/** Auth/security requirement declared on a route or action for `api.surface()` and `@prunellejs/openapi`. */
export type RouteSecurity = 'bearer' | 'cookie' | 'apiKey' | 'none' | RouteSecurityObject

/** Either a single Standard Schema (describing status `200`) or a map of HTTP status codes to Standard Schemas. */
export type RouteResponseSchema = StandardSchemaV1 | Readonly<Record<number, StandardSchemaV1>>

/** `RequestContext` with `input` narrowed to the parsed output of a route's Standard Schema. */
export type RouteHandlerContext<TInput = unknown, Params = Record<string, string>> =
  Omit<RequestContext<Params>, 'input'> & { input: TInput }

export interface RouteOptions<
  S extends StandardSchemaV1 | undefined = undefined,
  Params = Record<string, string>,
> {
  /** Standard Schema validating the request body (JSON or form) or query (`GET`/`HEAD`) before `handle` runs; parsed output lands in `ctx.input`. */
  schema?: S | undefined
  /** Standard Schema (for `200`) or status-to-schema map describing the route's response for `api.surface()` and `@prunellejs/openapi`. */
  response?: RouteResponseSchema | undefined
  /** Auth/security requirement metadata for `api.surface()` and `@prunellejs/openapi`. */
  security?: RouteSecurity | readonly RouteSecurity[] | undefined
  /** Maximum request body size in bytes for this method, above or below `maxRequestBodySize`. */
  maxBodySize?: number | undefined
  /** Per-route CORS policy: answers matching `OPTIONS` preflights with `204` and decorates responses for this route only. */
  cors?: CorsConfig | undefined
  /** Enable CSRF Origin/Sec-Fetch-Site verification on unsafe methods (default: true). */
  csrf?: boolean | undefined
  /** Additional trusted origins merged with `PrunelleConfig.trustedOrigins` for this method's CSRF check. */
  trustedOrigins?: readonly string[] | undefined
  /** Override `PrunelleConfig.trustProxy` for this method's CSRF check. */
  trustProxy?: TrustProxy | undefined
  /** Request handler; `ctx.input` is typed from `schema` when provided. */
  handle: (ctx: RouteHandlerContext<NoInfer<S> extends StandardSchemaV1 ? InferOutput<NoInfer<S>> : unknown, Params>) => Response | Promise<Response>
}

export interface RouteHandler<TInput = unknown, Params = Record<string, string>> {
  (ctx: RouteHandlerContext<TInput, Params>): Response | Promise<Response>
  readonly __pruRoute: true
  readonly schema: StandardSchemaV1 | undefined
  readonly response: RouteResponseSchema | undefined
  readonly security: readonly RouteSecurity[] | undefined
  readonly maxBodySize: number | undefined
  readonly cors: CorsConfig | undefined
  /** @internal Precompiled CORS handler created when `cors` is declared. */
  readonly __pruCors: Cors | undefined
  readonly csrf: boolean | undefined
  readonly trustedOrigins: readonly string[] | undefined
  readonly trustProxy: TrustProxy | undefined
}

const VALID_SECURITY_STRINGS = new Set<string>(['bearer', 'cookie', 'apiKey', 'none'])
const VALID_SECURITY_TYPES = new Set<string>(['bearer', 'cookie', 'apiKey', 'http'])

function isStdSchema(value: unknown): value is StandardSchemaV1 {
  return typeof value === 'object' && value !== null && typeof (value as { '~standard'?: { validate?: unknown } })['~standard']?.validate === 'function'
}

export function assertMaxBodySize(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0)
    throw new Error(`prunelle: ${label} maxBodySize must be a positive whole number of bytes, got ${String(value)}: pass for example 10 * 1024 * 1024.`)
  return value
}

export function assertStandardSchemaOption(value: unknown, label: string): StandardSchemaV1 {
  if (!isStdSchema(value))
    throw new Error(`prunelle: ${label} is not a Standard Schema: pass a Zod, Valibot or ArkType schema, or any object with a '~standard' validate function.`)
  return value
}

export function assertResponseSchema(value: unknown, label: string): void {
  if (isStdSchema(value))
    return
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new Error(`prunelle: ${label} response must be a Standard Schema or an object mapping HTTP status codes (such as 200 or 201) to Standard Schemas.`)
  const entries = Object.entries(value)
  if (entries.length === 0)
    throw new Error(`prunelle: ${label} response map cannot be empty: map at least one HTTP status code (such as 200) to a Standard Schema.`)
  for (const [key, schema] of entries) {
    const code = Number(key)
    if (!Number.isInteger(code) || code < 100 || code > 599 || String(code) !== key)
      throw new Error(`prunelle: ${label} response key "${key}" is not an HTTP status code: use an integer from 100 to 599 (such as 200 or 201).`)
    assertStandardSchemaOption(schema, `${label} response[${key}]`)
  }
}

export function normalizeSecurity(
  value: RouteSecurity | readonly RouteSecurity[] | undefined,
  label: string,
): readonly RouteSecurity[] | undefined {
  if (value === undefined)
    return undefined
  const list = Array.isArray(value) ? value : [value]
  if (list.length === 0)
    return undefined
  for (const entry of list) {
    if (typeof entry === 'string') {
      if (!VALID_SECURITY_STRINGS.has(entry))
        throw new Error(`prunelle: ${label} security "${entry}" is unknown: use 'bearer', 'cookie', 'apiKey', 'none', or a security object.`)
      continue
    }
    if (typeof entry !== 'object' || entry === null || !VALID_SECURITY_TYPES.has((entry as { type?: unknown }).type as string))
      throw new Error(`prunelle: ${label} security entry must be 'bearer', 'cookie', 'apiKey', 'none', or an object with type 'bearer' | 'cookie' | 'apiKey' | 'http'.`)
  }
  return [...list]
}

export function normalizeResponseSchemas(response: RouteResponseSchema | undefined): ReadonlyMap<number, StandardSchemaV1> | undefined {
  if (response === undefined)
    return undefined
  if (isStdSchema(response))
    return new Map([[200, response]])
  const out = new Map<number, StandardSchemaV1>()
  for (const [key, schema] of Object.entries(response)) {
    const code = Number(key)
    if (Number.isInteger(code) && code >= 100 && code <= 599 && isStdSchema(schema))
      out.set(code, schema)
  }
  return out.size > 0 ? out : undefined
}

export function isRouteHandler(value: unknown): value is RouteHandler {
  return typeof value === 'function' && (value as { __pruRoute?: unknown }).__pruRoute === true
}

const METHOD_NAMES = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] as const

export interface ResolvedFileMethod {
  readonly handler: ((ctx: RequestContext) => Response | Promise<Response>) | undefined
  readonly schema: unknown
  readonly allowForm: boolean
  readonly csrf: boolean
  readonly trustedOrigins: readonly string[] | undefined
  readonly trustProxy: TrustProxy | undefined
  readonly maxBodySize: number | undefined
  readonly cors: Cors | undefined
}

/** Extracts the highest declared `maxBodySize` across a file route's `route()` exports (and optional file-level `maxBodySize`). */
export function fileRouteMaxBodySize(mod: Record<string, unknown>, file: string): number | undefined {
  let max: number | undefined
  if (mod.maxBodySize !== undefined)
    max = assertMaxBodySize(mod.maxBodySize, `route ${file}`)
  for (const m of METHOD_NAMES) {
    const fn = mod[m]
    if (isRouteHandler(fn) && fn.maxBodySize !== undefined && (max === undefined || fn.maxBodySize > max))
      max = fn.maxBodySize
  }
  return max
}

/** Resolves the effective contract for one HTTP method on a compiled file route (`HEAD` falls back to `GET`). */
export function resolveFileMethodContract(
  mod: Record<string, unknown>,
  method: string,
  fileCors?: Cors | undefined,
  fileMaxBodySize?: number | undefined,
): ResolvedFileMethod {
  const upper = method.toUpperCase()
  const direct = (METHOD_NAMES as readonly string[]).includes(upper) && typeof mod[upper] === 'function'
    ? mod[upper] as (ctx: RequestContext) => Response | Promise<Response>
    : undefined
  const fallbackGet = direct === undefined && upper === 'HEAD' && typeof mod.GET === 'function'
    ? mod.GET as (ctx: RequestContext) => Response | Promise<Response>
    : undefined
  const target = direct ?? fallbackGet
  const contract = isRouteHandler(target) ? target : undefined
  const cors = contract?.__pruCors ?? fileCors
  return {
    handler: direct,
    schema: contract?.schema ?? mod.schema,
    allowForm: contract?.schema !== undefined,
    csrf: contract?.csrf ?? (mod.csrf !== false),
    trustedOrigins: contract?.trustedOrigins,
    trustProxy: contract?.trustProxy,
    maxBodySize: contract?.maxBodySize ?? fileMaxBodySize,
    cors,
  }
}

/** Finds the per-route `Cors` policy that applies to an automatic `OPTIONS` preflight on a file route. */
export function fileRoutePreflightCors(
  mod: Record<string, unknown>,
  requestedMethod: string,
  fileCors?: Cors | undefined,
): Cors | undefined {
  const upper = requestedMethod.toUpperCase()
  const direct = (METHOD_NAMES as readonly string[]).includes(upper) ? mod[upper] : undefined
  const target = direct ?? (upper === 'HEAD' ? mod.GET : undefined)
  if (isRouteHandler(target) && target.__pruCors !== undefined)
    return target.__pruCors
  return fileCors
}

/** Declares a typed file-based API route method (`export const POST = route({ schema, response, security, maxBodySize, cors, handle })`). */
export function route<
  S extends StandardSchemaV1 | undefined = undefined,
  Params = Record<string, string>,
>(
  options: RouteOptions<S, Params>,
): RouteHandler<S extends StandardSchemaV1 ? InferOutput<S> : unknown, Params> {
  if (typeof options !== 'object' || options === null || typeof options.handle !== 'function')
    throw new Error('prunelle: route() requires an options object with a `handle(ctx)` function.')
  if (options.schema !== undefined)
    assertStandardSchemaOption(options.schema, 'route() schema')
  if (options.response !== undefined)
    assertResponseSchema(options.response, 'route()')
  const security = normalizeSecurity(options.security, 'route()')
  const maxBodySize = options.maxBodySize === undefined ? undefined : assertMaxBodySize(options.maxBodySize, 'route()')
  const compiledCors = createCors(options.cors)
  const { handle } = options
  const fn = ((ctx: RouteHandlerContext<S extends StandardSchemaV1 ? InferOutput<S> : unknown, Params>) => handle(ctx)) as unknown as RouteHandler<
    S extends StandardSchemaV1 ? InferOutput<S> : unknown,
    Params
  >
  Object.defineProperties(fn, {
    __pruRoute: { value: true, enumerable: false },
    schema: { value: options.schema, enumerable: false },
    response: { value: options.response, enumerable: false },
    security: { value: security, enumerable: false },
    maxBodySize: { value: maxBodySize, enumerable: false },
    cors: { value: options.cors, enumerable: false },
    __pruCors: { value: compiledCors, enumerable: false },
    csrf: { value: options.csrf, enumerable: false },
    trustedOrigins: { value: options.trustedOrigins, enumerable: false },
    trustProxy: { value: options.trustProxy, enumerable: false },
  })
  return fn
}
