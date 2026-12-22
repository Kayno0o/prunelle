// Reads a route file with oxc-parser for `prunelle check`: what it exports, the <title> and <meta> tags in its <Head>, and the components it renders that set a <Head> of their own.

import type { Node, Program } from 'oxc-parser'
import { dirname } from 'node:path'

export type Oxc = typeof import('oxc-parser')

declare const PRUNELLE_COMPILE: boolean | undefined

// Loaded by `prunelle check` only, through a specifier the bundler cannot follow: the server bundle holds this plugin, and `prunelle build --compile` cannot embed the parser's native binding (#538).
export async function loadOxc(): Promise<Oxc> {
  if (typeof PRUNELLE_COMPILE !== 'undefined' && PRUNELLE_COMPILE)
    throw new Error('@prunellejs/seo: AST parser is build-time only')
  const specifier = ['oxc', 'parser'].join('-')
  return await import(specifier) as Oxc
}

export interface TextEntry { value: string | undefined, offset: number }

export interface HeadInfo {
  titles: TextEntry[]
  emptyTitleOffset?: number | undefined
  descriptions: TextEntry[]
  emptyDescriptionOffset?: number | undefined
  hasOgImage: boolean
  noindexOffset?: number | undefined
}

export interface ParsedRoute {
  code: string
  exports: ReadonlySet<string>
  /** `export const prerender = true`. */
  prerender: boolean
  head: HeadInfo
  /** The files of the components this one renders, in source order. */
  components: string[]
}

type Text = { kind: 'static', value: string } | { kind: 'dynamic' }

const NOINDEX_RE = /\bnoindex\b/i
const ENTITY_RE = /&(?:#(\d+)|#x([0-9a-fA-F]+)|([a-zA-Z]+));/g
const NAMED_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: '\'', nbsp: '\u00A0', ndash: '\u2013',
  mdash: '\u2014', hellip: '\u2026', laquo: '\u00AB', raquo: '\u00BB', copy: '\u00A9', reg: '\u00AE', trade: '\u2122',
}

export function decodeEntities(str: string): string {
  if (!str.includes('&'))
    return str
  return str.replace(ENTITY_RE, (m, dec?: string, hex?: string, named?: string) => {
    const cp = dec !== undefined ? Number.parseInt(dec, 10) : hex !== undefined ? Number.parseInt(hex, 16) : -1
    if (cp > 0 && cp <= 0x10FFFF)
      return String.fromCodePoint(cp)
    return named !== undefined && Object.hasOwn(NAMED_ENTITIES, named) ? NAMED_ENTITIES[named]! : m
  })
}

function walk(oxc: Oxc, node: Node, visit: (node: Node) => void): void {
  visit(node)
  const record = node as unknown as Record<string, unknown>
  for (const key of oxc.visitorKeys[node.type] ?? []) {
    const child = record[key]
    for (const item of Array.isArray(child) ? child : [child]) {
      if (item !== null && typeof item === 'object' && typeof (item as Node).type === 'string')
        walk(oxc, item as Node, visit)
    }
  }
}

// A JSX expression that is a plain string, or nothing at all (`null`, `undefined`, `false`, `{}`), which renders no text.
function expressionText(expr: Node): Text {
  if (expr.type === 'JSXEmptyExpression' || (expr.type === 'Identifier' && expr.name === 'undefined'))
    return { kind: 'static', value: '' }
  if (expr.type === 'Literal') {
    if (typeof expr.value === 'string')
      return { kind: 'static', value: expr.value }
    if (expr.value === null || expr.value === false)
      return { kind: 'static', value: '' }
  }
  if (expr.type === 'TemplateLiteral' && expr.expressions.length === 0)
    return { kind: 'static', value: expr.quasis[0]?.value.cooked ?? '' }
  return { kind: 'dynamic' }
}

type ElementNode = Extract<Node, { type: 'JSXElement' }>

function tagName(element: ElementNode): string | undefined {
  const name = element.openingElement.name
  return name.type === 'JSXIdentifier' ? name.name : undefined
}

function titleText(element: ElementNode): Text {
  let out = ''
  for (const child of element.children) {
    if (child.type === 'JSXText') {
      out += decodeEntities(child.value)
    }
    else if (child.type === 'JSXExpressionContainer') {
      const text = expressionText(child.expression)
      if (text.kind === 'dynamic')
        return text
      out += text.value
    }
    else {
      return { kind: 'dynamic' }
    }
  }
  return { kind: 'static', value: out.replace(/\s+/g, ' ').trim() }
}

interface MetaAttrs { values: Map<string, Text>, hasSpread: boolean }

function metaAttrs(element: ElementNode): MetaAttrs {
  const values = new Map<string, Text>()
  let hasSpread = false
  for (const attr of element.openingElement.attributes) {
    if (attr.type === 'JSXSpreadAttribute') {
      hasSpread = true
    }
    else if (attr.name.type === 'JSXIdentifier') {
      const name = attr.name.name.toLowerCase()
      const value = attr.value
      if (value === null)
        values.set(name, { kind: 'static', value: '' })
      else if (value.type === 'Literal')
        values.set(name, { kind: 'static', value: typeof value.value === 'string' ? decodeEntities(value.value) : '' })
      else if (value.type === 'JSXExpressionContainer')
        values.set(name, expressionText(value.expression))
    }
  }
  return { values, hasSpread }
}

function addMeta(info: HeadInfo, element: ElementNode): void {
  const { values, hasSpread } = metaAttrs(element)
  const staticOf = (name: string): string | undefined => {
    const text = values.get(name)
    return text?.kind === 'static' ? text.value.trim() : undefined
  }
  const name = staticOf('name')?.toLowerCase()
  const property = staticOf('property')?.toLowerCase()
  const content = values.get('content')
  const contentValue = staticOf('content')
  if (name === 'description') {
    if (content?.kind === 'dynamic' || hasSpread)
      info.descriptions.push({ value: undefined, offset: element.start })
    else if (contentValue)
      info.descriptions.push({ value: contentValue, offset: element.start })
    else
      info.emptyDescriptionOffset ??= element.start
  }
  else if (name === 'robots' && contentValue && NOINDEX_RE.test(contentValue)) {
    info.noindexOffset ??= element.start
  }
  else if ((property === 'og:image' || name === 'og:image') && (hasSpread || content?.kind === 'dynamic' || Boolean(contentValue))) {
    info.hasOgImage = true
  }
}

function addHead(oxc: Oxc, info: HeadInfo, head: ElementNode): void {
  walk(oxc, head, (node) => {
    if (node.type !== 'JSXElement')
      return
    const tag = tagName(node)
    if (tag === 'title') {
      const text = titleText(node)
      if (text.kind === 'static' && text.value === '')
        info.emptyTitleOffset ??= node.start
      else
        info.titles.push({ value: text.kind === 'static' ? text.value : undefined, offset: node.start })
    }
    else if (tag === 'meta') {
      addMeta(info, node)
    }
  })
}

function exportedNames(program: Program): { names: Set<string>, prerender: boolean } {
  const names = new Set<string>()
  let prerender = false
  for (const stmt of program.body) {
    if (stmt.type === 'ExportDefaultDeclaration') {
      names.add('default')
    }
    else if (stmt.type === 'ExportNamedDeclaration') {
      const decl = stmt.declaration
      if ((decl?.type === 'FunctionDeclaration' || decl?.type === 'ClassDeclaration') && decl.id !== null)
        names.add(decl.id.name)
      for (const d of decl?.type === 'VariableDeclaration' ? decl.declarations : []) {
        if (d.id.type !== 'Identifier')
          continue
        names.add(d.id.name)
        if (d.id.name === 'prerender' && d.init?.type === 'Literal' && d.init.value === true)
          prerender = true
      }
      for (const spec of stmt.specifiers)
        names.add(spec.exported.type === 'Identifier' ? spec.exported.name : String(spec.exported.value))
    }
  }
  return { names, prerender }
}

// Each local name an import binds, with the module it comes from.
function importedModules(program: Program): Map<string, string> {
  const modules = new Map<string, string>()
  for (const stmt of program.body) {
    if (stmt.type === 'ImportDeclaration' && stmt.importKind !== 'type') {
      for (const spec of stmt.specifiers)
        modules.set(spec.local.name, stmt.source.value)
    }
  }
  return modules
}

function resolveComponent(from: string, specifier: string): string | undefined {
  try {
    const resolved = Bun.resolveSync(specifier, dirname(from))
    return resolved.endsWith('.tsx') && !resolved.includes('/node_modules/') ? resolved : undefined
  }
  catch {
    return undefined
  }
}

/** The routes file read as the check needs it, or `undefined` when it does not parse (the compiler reports that). */
export function parseRoute(oxc: Oxc, file: string, code: string): ParsedRoute | undefined {
  const { program } = oxc.parseSync(file, code, { lang: file.endsWith('.tsx') ? 'tsx' : 'ts' })
  const modules = importedModules(program)
  const head: HeadInfo = { titles: [], descriptions: [], hasOgImage: false }
  const components: string[] = []
  walk(oxc, program, (node) => {
    if (node.type !== 'JSXElement')
      return
    const name = node.openingElement.name
    const tag = tagName(node)
    if (tag === 'Head' && !node.openingElement.selfClosing)
      addHead(oxc, head, node)
    // `<Name />` and `<ns.Name />` both render the file their root name was imported from.
    const root = name.type === 'JSXMemberExpression' ? rootName(name) : tag
    const specifier = root !== undefined ? modules.get(root) : undefined
    const target = specifier !== undefined ? resolveComponent(file, specifier) : undefined
    if (target !== undefined && target !== file && !components.includes(target))
      components.push(target)
  })
  const { names, prerender } = exportedNames(program)
  return { code, exports: names, prerender, head, components }
}

/** Where the first `seo(...)` call of `code` starts, and where each top-level key of its options object does; `undefined` when there is no call. */
export function seoCallOffsets(oxc: Oxc, file: string, code: string): { call: number, keys: Map<string, number> } | undefined {
  const { program } = oxc.parseSync(file, code, { lang: 'ts' })
  let found: { call: number, keys: Map<string, number> } | undefined
  walk(oxc, program, (node) => {
    if (found !== undefined || node.type !== 'CallExpression' || node.callee.type !== 'Identifier' || node.callee.name !== 'seo')
      return
    const keys = new Map<string, number>()
    const options = node.arguments[0]
    for (const prop of options?.type === 'ObjectExpression' ? options.properties : []) {
      const key = prop.type === 'Property' && !prop.computed ? (prop.key.type === 'Identifier' ? prop.key.name : prop.key.type === 'Literal' ? String(prop.key.value) : undefined) : undefined
      if (key !== undefined)
        keys.set(key, prop.start)
    }
    found = { call: node.start, keys }
  })
  return found
}

function rootName(name: Extract<Node, { type: 'JSXMemberExpression' }>): string | undefined {
  let object = name.object
  while (object.type === 'JSXMemberExpression')
    object = object.object
  return object.type === 'JSXIdentifier' ? object.name : undefined
}
