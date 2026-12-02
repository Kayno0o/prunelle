// The cookies an app sets with `cookies.set(...)`, read from its source for `<CookieTable>` and `prunelle check`.

import type { Argument, Expression, Node, ObjectExpression, Program } from 'oxc-parser'
import { parseSync } from 'oxc-parser'
import { walk } from './ast'
import { unwrapTsExpr } from './shared'
import { staticLiteralOrTemplate } from './ssr-helpers'

/** One cookie the app sets; a field left out could not be read from the source. `lifetime` is in seconds, or `'session'` for a cookie that ends with the browser session. */
export interface AppCookie {
  name?: string | undefined
  purpose?: string | undefined
  category?: string | undefined
  lifetime?: number | 'session' | undefined
}

export interface ScannedCookie extends AppCookie {
  file: string
  /** Offset of the first `cookies.set` call for this cookie. */
  start: number
}

/** `ctx.cookies.set(...)` and `cookies.set(...)`, but not `map.set(...)`. */
export function isCookieSet(callee: Expression): boolean {
  const member = unwrapTsExpr(callee)
  if (member.type !== 'MemberExpression' || member.computed || member.property.type !== 'Identifier' || member.property.name !== 'set')
    return false
  const owner = unwrapTsExpr(member.object)
  if (owner.type === 'Identifier')
    return owner.name === 'cookies'
  return owner.type === 'MemberExpression' && !owner.computed && owner.property.type === 'Identifier' && owner.property.name === 'cookies'
}

function staticString(node: Node | undefined): string | undefined {
  if (node === undefined)
    return undefined
  const literal = staticLiteralOrTemplate(node)
  return literal.ok && typeof literal.value === 'string' ? literal.value : undefined
}

// `31536000` and `60 * 60 * 24 * 365`.
function staticSeconds(node: Node): number | undefined {
  const n = unwrapTsExpr(node)
  if (n.type === 'Literal')
    return typeof n.value === 'number' ? n.value : undefined
  if (n.type !== 'BinaryExpression' || (n.operator !== '*' && n.operator !== '+'))
    return undefined
  const left = staticSeconds(n.left)
  const right = staticSeconds(n.right)
  if (left === undefined || right === undefined)
    return undefined
  return n.operator === '*' ? left * right : left + right
}

function propertiesOf(options: ObjectExpression): { props: Map<string, Node>, open: boolean } {
  const props = new Map<string, Node>()
  let open = false
  for (const prop of options.properties) {
    const key = prop.type === 'Property' && !prop.computed && prop.key.type === 'Identifier' ? prop.key.name : undefined
    if (key === undefined || prop.type !== 'Property')
      open = true
    else
      props.set(key, prop.value)
  }
  return { props, open }
}

// A spread or computed key may hold any option, so an option it could hold is unreadable rather than absent.
function readOptions(options: Argument | undefined): Omit<AppCookie, 'name'> {
  if (options === undefined)
    return { category: 'essential', lifetime: 'session' }
  if (options.type !== 'ObjectExpression')
    return {}
  const { props, open } = propertiesOf(options)
  const maxAge = props.get('maxAge')
  return {
    purpose: staticString(props.get('purpose')),
    category: props.has('category') ? staticString(props.get('category')) : open ? undefined : 'essential',
    lifetime: maxAge !== undefined ? staticSeconds(maxAge) : props.has('expires') || open ? undefined : 'session',
  }
}

/** Each `cookies.set(...)` call of a module, in source order. */
export function scanCookieSets(file: string, code: string, program?: Program): ScannedCookie[] {
  if (!code.includes('cookies'))
    return []
  const found: ScannedCookie[] = []
  walk(program ?? parseSync(file, code, { lang: file.endsWith('x') ? 'tsx' : 'ts' }).program, (node): undefined => {
    if (node.type === 'CallExpression' && isCookieSet(node.callee))
      found.push({ file, start: node.start, name: staticString(node.arguments[0]), ...readOptions(node.arguments[2]) })
    return undefined
  })
  return found
}

/** One entry per cookie name, each field from the first call that sets it readably; a cookie whose name cannot be read keeps an entry of its own. */
export function mergeCookies(scanned: readonly ScannedCookie[]): ScannedCookie[] {
  const byName = new Map<string, ScannedCookie>()
  const merged: ScannedCookie[] = []
  for (const cookie of scanned) {
    const seen = cookie.name === undefined ? undefined : byName.get(cookie.name)
    if (seen !== undefined) {
      seen.purpose ??= cookie.purpose
      seen.category ??= cookie.category
      seen.lifetime ??= cookie.lifetime
      continue
    }
    const entry = { ...cookie }
    merged.push(entry)
    if (cookie.name !== undefined)
      byName.set(cookie.name, entry)
  }
  return merged
}

/** The fields `<CookieTable>` cannot show, in the order of its columns. */
export function unreadableFields(cookie: AppCookie): ('name' | 'purpose' | 'category' | 'lifetime')[] {
  return (['name', 'purpose', 'category', 'lifetime'] as const).filter(field => cookie[field] === undefined)
}
