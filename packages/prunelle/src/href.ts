// `href('/posts/[slug]', { slug }, { page: 2 })`: the path (and optional query string) of a route, built from its pattern; a pattern no route file serves fails to typecheck once prunelle has written `prunelle-routes.d.ts`.

import type { ExtractRouteParams, RoutePattern } from './server/http'

type HrefParams<P extends string> = { [K in keyof ExtractRouteParams<P>]: ExtractRouteParams<P>[K] | number }

export type HrefQueryScalar = string | number | boolean | null | undefined
export type HrefQueryValue = HrefQueryScalar | readonly (string | number | boolean)[]
export type HrefQuery = Record<string, HrefQueryValue>

type HasNoRouteParams<P extends string> = [keyof ExtractRouteParams<P>] extends [never] ? true : false

type HrefArgs<P extends string> =
  HasNoRouteParams<P> extends true
    ? [query?: HrefQuery | undefined, extraQuery?: HrefQuery | undefined]
    : {} extends ExtractRouteParams<P>
      ? [params?: HrefParams<P> | undefined, query?: HrefQuery | undefined]
      : [params: HrefParams<P>, query?: HrefQuery | undefined]

const OPTIONAL_SEG_RE = /^\[\[([^\]=]+)(?:=[^\]]+)?\]\]$/
const REST_SEG_RE = /^\[\.\.\.([^\]=]+)(?:=[^\]]+)?\]$/
const PARAM_RE = /\[([^\]=]+)(?:=[^\]]+)?\]/g

function serializeQuery(query: HrefQuery | undefined): string {
  if (query === undefined)
    return ''
  const search = new URLSearchParams()
  for (const [key, raw] of Object.entries(query)) {
    if (raw === null || raw === undefined || raw === '')
      continue
    if (Array.isArray(raw)) {
      for (const item of raw) {
        const text = String(item)
        if (text !== '')
          search.append(key, text)
      }
    }
    else {
      search.append(key, String(raw))
    }
  }
  const qs = search.toString()
  return qs === '' ? '' : `?${qs}`
}

export function href<P extends RoutePattern>(pattern: P, ...args: HrefArgs<P>): string {
  const hasPathParams = pattern.includes('[')
  const firstArg = args[0]
  const secondArg = args[1]
  const rawParams = hasPathParams || secondArg !== undefined ? firstArg : undefined
  const query = secondArg !== undefined ? secondArg as HrefQuery : (!hasPathParams ? firstArg as HrefQuery | undefined : undefined)
  const values = (rawParams ?? {}) as Record<string, string | number | undefined>
  const value = (name: string): string => {
    const given = values[name]
    if (given === undefined || given === '')
      throw new Error(`prunelle: href("${pattern}") needs \`${name}\` in its params: pass it, or link to a route without it.`)
    return String(given)
  }
  const parts: string[] = []
  for (const segment of pattern.split('/')) {
    const optional = OPTIONAL_SEG_RE.exec(segment)
    const rest = REST_SEG_RE.exec(segment)
    if (optional !== null)
      parts.push(values[optional[1]!] === undefined ? '' : encodeURIComponent(String(values[optional[1]!])))
    else if (rest !== null)
      parts.push(value(rest[1]!).split('/').map(encodeURIComponent).join('/'))
    else
      parts.push(segment.replace(PARAM_RE, (_, name: string) => encodeURIComponent(value(name))))
  }
  return `/${parts.filter(part => part !== '').join('/')}${serializeQuery(query)}`
}
