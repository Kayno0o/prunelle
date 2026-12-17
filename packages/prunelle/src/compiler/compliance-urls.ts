// The third-party URLs a JSX element makes the browser load, for the rgpd/third-party-url rule.

import type { Expression, JSXAttribute, JSXAttributeItem, JSXElement, Node } from 'oxc-parser'
import { findAttr } from './compliance-rgaa'
import { collectPatternNames, unwrapTsExpr } from './shared'

export type ConstScope = Map<string, Expression | undefined>
export type ConstResolver = (name: string) => Expression | undefined

function bindConstStatements(scope: ConstScope, statements: readonly Node[]): void {
  for (const stmt of statements) {
    const decl = (stmt.type === 'ExportNamedDeclaration' || stmt.type === 'ExportDefaultDeclaration') ? stmt.declaration : stmt
    if (decl?.type === 'VariableDeclaration') {
      const isConst = decl.kind === 'const'
      for (const d of decl.declarations) {
        if (isConst && d.id.type === 'Identifier' && d.init !== null) {
          scope.set(d.id.name, d.init)
        }
        else {
          const names = new Set<string>()
          collectPatternNames(d.id, names)
          for (const n of names)
            scope.set(n, undefined)
        }
      }
    }
    else if ((decl?.type === 'FunctionDeclaration' || decl?.type === 'ClassDeclaration') && decl.id !== null) {
      scope.set(decl.id.name, undefined)
    }
    else if (decl?.type === 'ImportDeclaration') {
      for (const spec of decl.specifiers)
        scope.set(spec.local.name, undefined)
    }
  }
}

/** Single-assignment `const` initializers declared directly in `node`'s lexical scope; non-const bindings shadow outer `const`s with `undefined`. */
export function constScopeOf(node: Node): ConstScope | undefined {
  const scope: ConstScope = new Map()
  switch (node.type) {
    case 'Program':
    case 'BlockStatement':
    case 'StaticBlock':
      bindConstStatements(scope, node.body)
      return scope
    case 'FunctionDeclaration':
    case 'FunctionExpression':
    case 'ArrowFunctionExpression': {
      if (node.type === 'FunctionExpression' && node.id !== null)
        scope.set(node.id.name, undefined)
      const names = new Set<string>()
      for (const param of node.params)
        collectPatternNames(param, names)
      for (const n of names)
        scope.set(n, undefined)
      return scope
    }
    case 'ForStatement': {
      if (node.init?.type === 'VariableDeclaration')
        bindConstStatements(scope, [node.init])
      return scope
    }
    case 'ForInStatement':
    case 'ForOfStatement': {
      if (node.left.type === 'VariableDeclaration') {
        const names = new Set<string>()
        for (const d of node.left.declarations)
          collectPatternNames(d.id, names)
        for (const n of names)
          scope.set(n, undefined)
      }
      return scope
    }
    case 'CatchClause': {
      const names = new Set<string>()
      collectPatternNames(node.param, names)
      for (const n of names)
        scope.set(n, undefined)
      return scope
    }
    case 'SwitchStatement':
      for (const c of node.cases)
        bindConstStatements(scope, c.consequent)
      return scope
    default:
      return undefined
  }
}

export function resolveInScopes(scopes: readonly ConstScope[], name: string): Expression | undefined {
  for (let i = scopes.length - 1; i >= 0; i--) {
    if (scopes[i]!.has(name))
      return scopes[i]!.get(name)
  }
  return undefined
}

// Hosts that only ever mean this machine, never a third party.
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]', '0.0.0.0'])
const EXPR_PLACEHOLDER = '__prunelle_expr__'
const LOADING_LINK_RELS = new Set(['stylesheet', 'preload', 'preconnect', 'dns-prefetch', 'modulepreload', 'prefetch', 'prerender', 'icon', 'apple-touch-icon', 'manifest'])
export const SRC_TAGS = new Set(['script', 'iframe', 'img', 'video', 'audio', 'source', 'embed', 'track'])
const SRCSET_TAGS = new Set(['img', 'source'])
// SVG elements whose href fetches a resource.
const SVG_HREF_TAGS = new Set(['image', 'use', 'feImage'])
export const CSS_IMPORT_RE = /@import\s+(?:url\(\s*)?(?:'([^']+)'|"([^"]+)"|([^'"\s);]+))/gi
export const CSS_URL_RE = /url\(\s*(?:'([^']+)'|"([^"]+)"|([^'"\s)]+))\s*\)/gi

export interface ThirdPartyLoad {
  attr: string
  url: string
  origin: string
  start: number
}

export function parseOrigin(url: string | undefined): string | undefined {
  if (url === undefined || url.trim() === '')
    return undefined
  try {
    return new URL(url.trim()).origin
  }
  catch {
    return undefined
  }
}

/** Returns the external origin when `rawUrl` points to a non-localhost third-party URL, or `undefined` otherwise. */
export function thirdPartyOrigin(rawUrl: string): string | undefined {
  const trimmed = rawUrl.trim()
  if (!/^(?:https?:)?\/\//i.test(trimmed))
    return undefined
  try {
    const parsed = new URL(trimmed.startsWith('//') ? `https:${trimmed}` : trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
      return undefined
    const host = parsed.hostname.toLowerCase()
    if (LOCAL_HOSTS.has(host) || host.endsWith('.localhost'))
      return undefined
    return parsed.origin
  }
  catch {
    return undefined
  }
}

// Every string an expression can evaluate to, as far as the source shows it: template quasis are joined with a placeholder so CSS url(...) and multi-URL attributes stay intact across interpolations.
function expressionStrings(expr: Expression, resolveConst?: ConstResolver, seen = new Set<string>()): string[] {
  const node = unwrapTsExpr(expr)
  if (node.type === 'Identifier' && resolveConst !== undefined && !seen.has(node.name)) {
    const init = resolveConst(node.name)
    if (init === undefined)
      return []
    seen.add(node.name)
    const out = expressionStrings(init, resolveConst, seen)
    seen.delete(node.name)
    return out
  }
  if (node.type === 'Literal')
    return typeof node.value === 'string' ? [node.value] : []
  if (node.type === 'TemplateLiteral')
    return [node.quasis.map(q => q.value.cooked ?? '').join(EXPR_PLACEHOLDER)]
  if (node.type === 'ConditionalExpression')
    return [...expressionStrings(node.consequent, resolveConst, seen), ...expressionStrings(node.alternate, resolveConst, seen)]
  if (node.type === 'LogicalExpression')
    return [...expressionStrings(node.left, resolveConst, seen), ...expressionStrings(node.right, resolveConst, seen)]
  if (node.type === 'ObjectExpression') {
    return node.properties.flatMap(prop => prop.type === 'Property' ? expressionStrings(prop.value, resolveConst, seen) : [])
  }
  return []
}

function attrStrings(attr: JSXAttribute, resolveConst?: ConstResolver): string[] {
  const value = attr.value
  if (value === null)
    return []
  if (value.type === 'Literal')
    return typeof value.value === 'string' ? [value.value] : []
  if (value.type === 'JSXExpressionContainer' && value.expression.type !== 'JSXEmptyExpression')
    return expressionStrings(value.expression, resolveConst)
  return []
}

function matches(re: RegExp, text: string): string[] {
  const out: string[] = []
  re.lastIndex = 0
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    const url = m[1] ?? m[2] ?? m[3]
    if (url !== undefined)
      out.push(url)
  }
  return out
}

type UrlsOf = (text: string) => string[]
const whole: UrlsOf = text => [text]
const srcsetUrls: UrlsOf = text => text.split(',').map(part => part.trim().split(/\s+/, 1)[0] ?? '').filter(Boolean)
const cssUrls: UrlsOf = text => matches(CSS_URL_RE, text)

// `xlink:href`, the only namespaced href there is.
function findXlinkHref(attributes: readonly JSXAttributeItem[]): JSXAttribute | undefined {
  for (const attr of attributes) {
    if (attr.type === 'JSXAttribute' && attr.name.type === 'JSXNamespacedName' && attr.name.name.name === 'href')
      return attr
  }
  return undefined
}

// The attributes of `tag` that load a resource, each with how its value lists URLs.
function loadingAttrs(element: JSXElement, tag: string): Array<[string, JSXAttribute | undefined, UrlsOf]> {
  const attrs = element.openingElement.attributes
  const out: Array<[string, JSXAttribute | undefined, UrlsOf]> = [['style', findAttr(attrs, 'style'), cssUrls]]
  if (SRC_TAGS.has(tag))
    out.push(['src', findAttr(attrs, 'src'), whole])
  if (SRCSET_TAGS.has(tag))
    out.push(['srcset', findAttr(attrs, 'srcset'), srcsetUrls])
  if (tag === 'video')
    out.push(['poster', findAttr(attrs, 'poster'), whole])
  if (tag === 'object')
    out.push(['data', findAttr(attrs, 'data'), whole])
  if (SVG_HREF_TAGS.has(tag))
    out.push(['href', findAttr(attrs, 'href'), whole], ['xlink:href', findXlinkHref(attrs), whole])
  if (tag === 'link') {
    const rel = findAttr(attrs, 'rel')
    const loads = rel !== undefined && attrStrings(rel).some(value => value.toLowerCase().split(/\s+/).some(r => LOADING_LINK_RELS.has(r)))
    if (loads)
      out.push(['href', findAttr(attrs, 'href'), whole])
  }
  return out
}

// What a template literal's static head says about where its URL points: a path on this site, a complete host, or a scheme with no URL to read.
const DECIDED_HEAD_RES = [/^\/(?!\/)./s, /^(?:https?:)?\/\/[^/?#]+[/?#]/i, /^(?:data|blob|mailto|tel):/i, /^[^:/?#]+\//, /^[#?]/]

// Whether an expression gives a URL the source does not show: a name, a call, a member, or a template whose start does not tell where it points.
function isUnreadableUrl(expr: Expression, resolveConst?: ConstResolver, seen = new Set<string>()): boolean {
  const node = unwrapTsExpr(expr)
  switch (node.type) {
    case 'Identifier': {
      if (resolveConst === undefined || seen.has(node.name))
        return true
      const init = resolveConst(node.name)
      if (init === undefined)
        return true
      seen.add(node.name)
      const unreadable = isUnreadableUrl(init, resolveConst, seen)
      seen.delete(node.name)
      return unreadable
    }
    case 'Literal':
    case 'ObjectExpression':
      return false
    case 'TemplateLiteral':
      return node.expressions.length > 0 && !DECIDED_HEAD_RES.some(re => re.test(node.quasis[0]?.value.cooked ?? ''))
    case 'ConditionalExpression':
      return isUnreadableUrl(node.consequent, resolveConst, seen) || isUnreadableUrl(node.alternate, resolveConst, seen)
    case 'LogicalExpression':
      return isUnreadableUrl(node.left, resolveConst, seen) || isUnreadableUrl(node.right, resolveConst, seen)
    default:
      return true
  }
}

/** The loading attributes of a plain element whose URL the source does not show, so prunelle cannot tell if it leaves the site. */
export function unreadableLoads(element: JSXElement, tag: string, resolveConst?: ConstResolver): Array<{ attr: string, start: number }> {
  const out: Array<{ attr: string, start: number }> = []
  for (const [name, attr] of loadingAttrs(element, tag)) {
    const value = attr?.value
    if (name !== 'style' && attr !== undefined && value?.type === 'JSXExpressionContainer' && value.expression.type !== 'JSXEmptyExpression' && isUnreadableUrl(value.expression, resolveConst))
      out.push({ attr: name, start: attr.start })
  }
  return out
}

// A link component takes the visitor somewhere else, it does not load anything.
const LINK_COMPONENT_RE = /(?:^|\.)(?:\w*Link|A|Anchor)$/

/** Third-party origins an element receives as literal values of the props `names`. */
export function thirdPartyPropLoads(element: JSXElement, names: Iterable<string>, skipHref = false, resolveConst?: ConstResolver): ThirdPartyLoad[] {
  const out: ThirdPartyLoad[] = []
  const attrs = element.openingElement.attributes
  for (const name of names) {
    const attr = findAttr(attrs, name)
    if (attr === undefined || (skipHref && name === 'href'))
      continue
    for (const url of attrStrings(attr, resolveConst)) {
      const origin = thirdPartyOrigin(url.split(EXPR_PLACEHOLDER, 1)[0]!)
      if (origin !== undefined)
        out.push({ attr: name, url, origin, start: attr.start })
    }
  }
  return out
}

/** Third-party origins a component receives as a literal `src`, `href` or `url` prop, which it may well load. */
export function thirdPartyComponentLoads(element: JSXElement, tag: string, resolveConst?: ConstResolver): ThirdPartyLoad[] {
  return thirdPartyPropLoads(element, ['src', 'href', 'url'], LINK_COMPONENT_RE.test(tag), resolveConst)
}

/** Distinct third-party origins each loading attribute of a plain element points at. */
export function thirdPartyLoads(element: JSXElement, tag: string, resolveConst?: ConstResolver): ThirdPartyLoad[] {
  const out: ThirdPartyLoad[] = []
  for (const [name, attr, urlsOf] of loadingAttrs(element, tag)) {
    if (attr === undefined)
      continue
    const seen = new Set<string>()
    for (const rawUrl of attrStrings(attr, resolveConst).flatMap(urlsOf)) {
      const url = rawUrl.split(EXPR_PLACEHOLDER, 1)[0]!
      const origin = thirdPartyOrigin(url)
      if (origin !== undefined && !seen.has(origin)) {
        seen.add(origin)
        out.push({ attr: name, url, origin, start: attr.start })
      }
    }
  }
  return out
}
