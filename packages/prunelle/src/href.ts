// `href('/posts/[slug]', { slug })`: the path of a route, built from its pattern; a pattern no route file serves fails to typecheck once prunelle has written `prunelle-routes.d.ts`.

import type { ExtractRouteParams, RoutePattern } from './server/http'

type HrefParams<P extends string> = { [K in keyof ExtractRouteParams<P>]: ExtractRouteParams<P>[K] | number }

const OPTIONAL_SEG_RE = /^\[\[([^\]=]+)(?:=[^\]]+)?\]\]$/
const REST_SEG_RE = /^\[\.\.\.([^\]=]+)(?:=[^\]]+)?\]$/
const PARAM_RE = /\[([^\]=]+)(?:=[^\]]+)?\]/g

export function href<P extends RoutePattern>(pattern: P, ...[params]: {} extends ExtractRouteParams<P> ? [params?: HrefParams<P>] : [params: HrefParams<P>]): string {
  const values = (params ?? {}) as Record<string, string | number | undefined>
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
  return `/${parts.filter(part => part !== '').join('/')}`
}
